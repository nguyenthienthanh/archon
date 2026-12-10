/**
 * A hook that has nothing to say prints nothing, and no hook echoes its input.
 *
 * Every command hooks.json registers is run, the way Claude Code runs it, with a
 * payload carrying a marker in every free-text field, inside a throwaway
 * project with a fake HOME. The marker must never come back. The population is
 * hooks.json itself, so a hook added later is covered without editing this.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..', 'archon-os');
const { commandsFor, loadHooksJson } = require(path.join(ROOT, 'scripts', 'perf', 'hook-bench.cjs'));

const MARKER = 'ZQX-ECHO-MARKER-7731';
const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Task'];

let base;
let project;
let home;
beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-quiet-'));
  project = path.join(base, 'p');
  home = path.join(base, 'h');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(project, 'src', 'a.js'), 'const a = 1;\n');
  spawnSync('git', ['init', '-q'], { cwd: project });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

function cases() {
  const hooksJson = loadHooksJson();
  const out = [];
  for (const event of Object.keys(hooksJson.hooks)) {
    for (const tool of /ToolUse$/.test(event) ? TOOLS : ['']) {
      for (const c of commandsFor(hooksJson, event, tool)) {
        // The async SessionStart chain runs update-check, which calls the
        // network; a unit test must not.
        if (event === 'SessionStart' && c.async) continue;
        out.push({ event, tool, command: c.command });
      }
    }
  }
  return out;
}

function payload(event, tool) {
  const file = path.join(project, 'src', 'a.js');
  const inputs = {
    Bash: { command: `echo ${MARKER}`, description: MARKER },
    Read: { file_path: file },
    Edit: { file_path: file, old_string: MARKER, new_string: `${MARKER}2` },
    Write: { file_path: file, content: MARKER },
    Grep: { pattern: MARKER },
    Task: { prompt: MARKER, description: MARKER },
  };
  return JSON.stringify({
    session_id: 'quiet', hook_event_name: event, cwd: project, prompt: MARKER, source: 'startup',
    ...(tool ? { tool_name: tool, tool_input: inputs[tool], tool_response: { output: MARKER } } : {}),
  });
}

describe('no hook echoes its input', () => {
  it.each(cases().map((c) => [`${c.event} ${c.tool}`.trim(), c.command.replace(/.*\/(hooks|scripts)\//, '').slice(0, 60), c]))(
    '%s :: %s', (_label, _cmd, c) => {
      const r = spawnSync('bash', ['-c', c.command], {
        cwd: project, input: payload(c.event, c.tool), encoding: 'utf-8', timeout: 30000,
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: project, ARCHON_PROJECT_ROOT: project },
      });
      expect(`${r.stdout}${r.stderr}`).not.toContain(MARKER);
    }, 40000);
});

describe('the Stop event', () => {
  it('prints nothing when there is nothing to hand off', () => {
    for (const c of commandsFor(loadHooksJson(), 'Stop', '')) {
      const r = spawnSync('bash', ['-c', c.command], {
        cwd: project, input: payload('Stop', ''), encoding: 'utf-8', timeout: 30000,
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: project, ARCHON_PROJECT_ROOT: project },
      });
      expect({ command: c.command, out: r.stdout + r.stderr }).toEqual({ command: c.command, out: '' });
    }
  }, 60000);
});
