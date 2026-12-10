#!/usr/bin/env node
/**
 * hook-bench.cjs — what does hooks.json cost per event?
 *
 * Two numbers per scenario, both derived from hooks.json itself (nothing here
 * lists hooks by hand, so it cannot go stale):
 *
 *   processes  how many commands Claude Code would launch for that event —
 *              the fan-out. Each `node` launch is ~90 ms of interpreter boot
 *              before the hook does anything, so this is the number to keep
 *              down. Static: counted from the matchers, no hook is run.
 *   median ms  wall time of the BLOCKING commands (launched together, the way
 *              Claude Code does, waiting for the slowest), and separately of
 *              the async ones. Measured against a throwaway fixture project
 *              with a fake HOME, so no real project or user state is touched.
 *
 * Wall time depends on machine load; the process count does not. Compare
 * timings only between runs taken back to back on the same machine.
 *
 * It replaced baseline-hook-fanout.sh (serial per-hook latency of ten
 * hand-picked hooks), which went stale as hooks.json changed: this measures
 * whole events as registered.
 *
 * USAGE
 *   node archon-os/scripts/perf/hook-bench.cjs [--runs 9] [--json] [--count-only]
 *
 * The process-count ratchet is the `hook-fanout` jest suite, which uses
 * countProcesses() from this file.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const PLUGIN_ROOT = path.join(__dirname, '..', '..');
const HOOKS_JSON = path.join(PLUGIN_ROOT, 'hooks', 'hooks.json');

/**
 * Representative events. `tool` is matched against hooks.json matchers;
 * `payload` is merged over the common fields and piped to each command.
 */
const SCENARIOS = [
  { id: 'Edit', events: ['PreToolUse', 'PostToolUse'], tool: 'Edit',
    payload: (cwd) => ({ tool_input: { file_path: path.join(cwd, 'src', 'index.js'), old_string: 'a = 1', new_string: 'a = 2' }, tool_response: { success: true } }) },
  { id: 'Bash', events: ['PreToolUse', 'PostToolUse'], tool: 'Bash',
    payload: () => ({ tool_input: { command: 'ls src', description: 'List files' }, tool_response: { stdout: 'index.js', exit_code: 0 } }) },
  { id: 'Read', events: ['PreToolUse', 'PostToolUse'], tool: 'Read',
    payload: (cwd) => ({ tool_input: { file_path: path.join(cwd, 'src', 'index.js') }, tool_response: { content: 'const a = 1;' } }) },
  { id: 'Grep', events: ['PreToolUse', 'PostToolUse'], tool: 'Grep',
    payload: () => ({ tool_input: { pattern: 'const' }, tool_response: { matches: 1 } }) },
  { id: 'UserPrompt', events: ['UserPromptSubmit'], tool: '',
    payload: () => ({ prompt: 'implement a small helper function' }) },
  // The async SessionStart chain includes update-check, which calls the
  // network; timing it would measure the network, so only the blocking part is
  // timed here.
  { id: 'SessionStart', events: ['SessionStart'], tool: '', timeAsync: false,
    payload: () => ({ source: 'startup' }) },
  { id: 'Stop', events: ['Stop'], tool: '', payload: () => ({}) },
];

// One definition of "does this matcher select this tool", shared with the
// dispatcher's own per-spec matchers.
const { matcherSelects } = require('../../hooks/dispatch.cjs');

/** Every command hooks.json would launch for one event + tool. */
function commandsFor(hooksJson, event, tool) {
  const out = [];
  for (const group of (hooksJson.hooks && hooksJson.hooks[event]) || []) {
    if (!matcherSelects(group.matcher, tool)) continue;
    for (const h of group.hooks || []) {
      if (h.type !== 'command') continue;
      out.push({ event, command: h.command, async: h.async === true, node: /^\s*node\s/.test(h.command) });
    }
  }
  return out;
}

/** Fan-out for a scenario: { node, shell, sync, async } process counts. */
function countProcesses(hooksJson, events, tool) {
  const cmds = events.flatMap((e) => commandsFor(hooksJson, e, tool));
  return {
    node: cmds.filter((c) => c.node).length,
    shell: cmds.filter((c) => !c.node).length,
    sync: cmds.filter((c) => !c.async).length,
    async: cmds.filter((c) => c.async).length,
    // The worst single event, which is what "one sync + one async process per
    // event" is a statement about.
    maxSyncPerEvent: Math.max(0, ...events.map((e) => commandsFor(hooksJson, e, tool).filter((c) => !c.async).length)),
    maxAsyncPerEvent: Math.max(0, ...events.map((e) => commandsFor(hooksJson, e, tool).filter((c) => c.async).length)),
  };
}

function loadHooksJson(file = HOOKS_JSON) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-hook-bench-'));
  const project = path.join(base, 'project');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"bench-fixture","version":"0.0.0"}\n');
  fs.writeFileSync(path.join(project, 'src', 'index.js'), 'const a = 1;\nmodule.exports = a;\n');
  spawnSync('git', ['init', '-q'], { cwd: project });
  return { base, project, home };
}

/** Launch a set of commands together and resolve with the wall time in ms. */
function timeTogether(cmds, stdin, fx) {
  if (cmds.length === 0) return Promise.resolve(0);
  const env = {
    PATH: process.env.PATH,
    HOME: fx.home,
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG || 'en_US.UTF-8',
    CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
    CLAUDE_PROJECT_DIR: fx.project,
    // Time a profile: ARCHON_HOOK_PROFILE=minimal node hook-bench.cjs
    ...(process.env.ARCHON_HOOK_PROFILE ? { ARCHON_HOOK_PROFILE: process.env.ARCHON_HOOK_PROFILE } : {}),
    // Compare packs: ARCHON_PACKS=all node hook-bench.cjs (unset = auto-detect;
    // the fixture is a plain Node project, so every optional pack is off).
    ...(process.env.ARCHON_PACKS ? { ARCHON_PACKS: process.env.ARCHON_PACKS } : {}),
  };
  const start = process.hrtime.bigint();
  return Promise.all(cmds.map((c) => new Promise((resolve) => {
    const child = spawn('bash', ['-c', c.command], { cwd: fx.project, env, stdio: ['pipe', 'ignore', 'ignore'] });
    const kill = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('error', () => { clearTimeout(kill); resolve(); });
    child.on('close', () => { clearTimeout(kill); resolve(); });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  }))).then(() => Number(process.hrtime.bigint() - start) / 1e6);
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.floor((s.length - 1) / 2)] * 10) / 10;
}

async function timeScenario(hooksJson, sc, fx, runs) {
  const sync = [];
  const async_ = [];
  for (let i = 0; i < runs; i++) {
    let s = 0;
    let a = 0;
    // Events of one tool call happen one after the other (Pre, then Post).
    for (const event of sc.events) {
      const cmds = commandsFor(hooksJson, event, sc.tool);
      const stdin = JSON.stringify({
        session_id: 'hook-bench', hook_event_name: event, cwd: fx.project,
        ...(sc.tool ? { tool_name: sc.tool } : {}), ...sc.payload(fx.project),
      });
      s += await timeTogether(cmds.filter((c) => !c.async), stdin, fx);
      if (sc.timeAsync !== false) a += await timeTogether(cmds.filter((c) => c.async), stdin, fx);
    }
    sync.push(s);
    async_.push(a);
  }
  return { syncMs: median(sync), asyncMs: sc.timeAsync === false ? null : median(async_) };
}

async function main() {
  const argv = process.argv.slice(2);
  const runsAt = argv.indexOf('--runs');
  const runs = Math.max(7, runsAt >= 0 ? Number(argv[runsAt + 1]) || 9 : 9);
  const hooksJson = loadHooksJson();

  const rows = SCENARIOS.map((sc) => ({ id: sc.id, ...countProcesses(hooksJson, sc.events, sc.tool) }));

  if (!argv.includes('--count-only')) {
    const fx = makeFixture();
    try {
      for (const sc of SCENARIOS) {
        Object.assign(rows.find((r) => r.id === sc.id), await timeScenario(hooksJson, sc, fx, runs));
      }
    } finally {
      fs.rmSync(fx.base, { recursive: true, force: true });
    }
  }

  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ runs, rows }, null, 2) + '\n');
    return;
  }
  const cell = (v, w) => String(v === undefined || v === null ? '-' : v).padStart(w);
  process.stdout.write(`scenario       node  shell  sync  async  sync ms  async ms   (median of ${runs})\n`);
  for (const r of rows) {
    process.stdout.write(`${r.id.padEnd(13)}${cell(r.node, 6)}${cell(r.shell, 7)}${cell(r.sync, 6)}${cell(r.async, 7)}${cell(r.syncMs, 9)}${cell(r.asyncMs, 10)}\n`);
  }
}

if (require.main === module) {
  main().catch((err) => { process.stderr.write(`hook-bench: ${err.stack || err}\n`); process.exit(1); });
}

module.exports = { SCENARIOS, commandsFor, countProcesses, loadHooksJson };
