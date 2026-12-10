#!/usr/bin/env node
/**
 * rubric-ab.cjs — A/B harness for the rubric (scripts/quality/rubric.cjs), with a placebo arm.
 *
 * Nobody may claim the rubric helps until this has been run on a corpus big enough to say so.
 * Three arms, same task, same fixture, same hidden grader; the prompt differs only in its
 * "Done means" block:
 *   rubric   the items rubric.cjs builds for the task in the fixture repo
 *   placebo  the same block shape filled with generic items (controls for "any checklist at all")
 *   none     the bare task
 *
 * DEFAULT IS A DRY RUN: it prints the plan, the number of model calls and a token estimate,
 * and calls nothing. --run executes the agent command once per task × arm × rep in a fresh
 * temp copy of the fixture, then runs the task's grader there (exit 0 = solved).
 *
 * Usage: rubric-ab.cjs [--corpus <file>] [--reps <n>] [--run] [--agent-cmd "<argv>"]
 *                      [--usd-per-mtok <price>] [--check-corpus] [--json]
 *   --agent-cmd     split on whitespace (no shell); the prompt is appended as the last argument.
 *                   Default: "claude -p".
 *   --check-corpus  verify each grader FAILS on its untouched fixture (zero model calls).
 * Exit: 0 ok | 2 usage error
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { buildRubric } = require('./rubric.cjs');

const ARMS = ['rubric', 'placebo', 'none'];
const DEFAULT_CORPUS = path.join(__dirname, 'rubric-ab-corpus.json');
const DEFAULT_AGENT_CMD = 'claude -p';
// An assumption for the dry-run estimate only, not a measurement: one small agentic fix.
const ASSUMED_TOKENS_PER_RUN = 40000;
const AGENT_TIMEOUT_MS = 15 * 60 * 1000;
const GRADER_TIMEOUT_MS = 60 * 1000;

const PLACEBO_ITEMS = [
  'The code is clean and readable.',
  'The change is correct.',
  'Edge cases are handled well.',
];

function doneBlock(lines) {
  return `\n\nDone means every item below holds (each is pass/fail):\n${lines.map((l) => `- ${l}`).join('\n')}`;
}

function promptFor(arm, task, dir) {
  if (arm === 'none') return task;
  if (arm === 'placebo') return task + doneBlock(PLACEBO_ITEMS);
  const { items } = buildRubric({ root: dir, task });
  return task + doneBlock(items.map((i) => (i.check ? `\`${i.check}\` exits 0` : i.judged)));
}

function materialize(fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-ab-'));
  for (const [rel, body] of Object.entries(fixture)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.email=ab@example.invalid', '-c', 'user.name=ab', 'add', '-A');
  git('-c', 'user.email=ab@example.invalid', '-c', 'user.name=ab', 'commit', '-q', '-m', 'fixture');
  return dir;
}

function grade(dir, grader) {
  return spawnSync('sh', ['-c', grader], { cwd: dir, stdio: 'ignore', timeout: GRADER_TIMEOUT_MS }).status === 0;
}

function loadCorpus(file) {
  let corpus;
  try { corpus = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  return corpus && Array.isArray(corpus.tasks) ? corpus.tasks : null;
}

function table(tasks, results) {
  const out = {};
  for (const t of tasks) {
    out[t.id] = {};
    for (const arm of ARMS) {
      const rs = results.filter((r) => r.task === t.id && r.arm === arm);
      out[t.id][arm] = rs.length ? `${rs.filter((r) => r.passed).length}/${rs.length}` : 'not run';
    }
  }
  return out;
}

function renderTable(tab) {
  const rows = Object.entries(tab).map(([id, c]) => `| ${id} | ${ARMS.map((a) => c[a]).join(' | ')} |`);
  return ['| task | rubric | placebo | none |', '|---|---|---|---|', ...rows].join('\n');
}

function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const json = args.includes('--json');
  const tasks = loadCorpus(flag('--corpus') || DEFAULT_CORPUS);
  const reps = Number(flag('--reps') || 1);
  if (!tasks || !Number.isInteger(reps) || reps < 1) {
    console.error('rubric-ab: need a corpus file with a "tasks" array and --reps >= 1');
    return 2;
  }

  if (args.includes('--check-corpus')) {
    const checked = tasks.map((t) => {
      const dir = materialize(t.fixture);
      try { return { id: t.id, grader_fails_on_fixture: !grade(dir, t.grader) }; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    console.log(json ? JSON.stringify({ tasks: checked }) : checked.map((c) => `${c.id}: ${c.grader_fails_on_fixture ? 'ok' : 'GRADER PASSES ON FIXTURE'}`).join('\n'));
    return 0;
  }

  const runs = tasks.length * ARMS.length * reps;
  const usdPerMtok = flag('--usd-per-mtok') === undefined ? null : Number(flag('--usd-per-mtok'));
  const estimate = {
    model_calls: runs,
    assumed_tokens_per_run: ASSUMED_TOKENS_PER_RUN,
    tokens: runs * ASSUMED_TOKENS_PER_RUN,
    usd: usdPerMtok === null ? null : Number(((runs * ASSUMED_TOKENS_PER_RUN / 1e6) * usdPerMtok).toFixed(2)),
  };

  const results = [];
  const mode = args.includes('--run') ? 'run' : 'dry-run';
  if (mode === 'run') {
    const [bin, ...base] = (flag('--agent-cmd') || DEFAULT_AGENT_CMD).split(/\s+/).filter(Boolean);
    for (const t of tasks) {
      for (const arm of ARMS) {
        for (let rep = 0; rep < reps; rep++) {
          const dir = materialize(t.fixture);
          try {
            const started = Date.now();
            const agent = spawnSync(bin, [...base, promptFor(arm, t.task, dir)], { cwd: dir, stdio: 'ignore', timeout: AGENT_TIMEOUT_MS });
            results.push({ task: t.id, arm, rep, agent_exit: agent.status, passed: grade(dir, t.grader), seconds: (Date.now() - started) / 1000 });
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    }
  }

  const tab = table(tasks, results);
  if (json) {
    console.log(JSON.stringify({ mode, arms: ARMS, reps, tasks: tasks.map((t) => t.id), estimate, results, table: tab }));
  } else {
    const head = mode === 'dry-run'
      ? `Dry run — no model called. Plan: ${tasks.length} tasks × ${ARMS.length} arms × ${reps} rep(s) = ${runs} agent runs, ~${estimate.tokens} tokens (assumed ${ASSUMED_TOKENS_PER_RUN}/run)${estimate.usd === null ? '' : `, ~$${estimate.usd}`}. Add --run to execute.`
      : `Ran ${results.length} agent runs. Too few to claim an effect; this table is data, not a verdict.`;
    console.log(`${head}\n\n${renderTable(tab)}`);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}
