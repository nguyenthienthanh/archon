/**
 * Tests for archon-os/scripts/quality/rubric-ab.cjs — the A/B harness that must
 * exist before anyone claims the rubric helps. Three arms (rubric / placebo /
 * none). The default is a dry run that calls no model; only --run executes the
 * agent command, and a fake agent stands in for it here.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '../quality/rubric-ab.cjs');
const CORPUS = path.join(__dirname, '../quality/rubric-ab-corpus.json');

function run(args) {
  const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* text mode */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-ab-'));
}

/** A fake agent: records the prompt it got, then solves the task by creating done.txt. */
function fakeAgent(dir, { solve = true } = {}) {
  const log = path.join(dir, 'prompts.log');
  const script = path.join(dir, 'agent.sh');
  fs.writeFileSync(script, `printf '%s\\n=====\\n' "$1" >> '${log}'\n${solve ? 'touch done.txt\n' : ''}`);
  return { cmd: `bash ${script}`, log };
}

function miniCorpus(dir) {
  const file = path.join(dir, 'corpus.json');
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 't1', task: 'Create done.txt\nAC1: done.txt exists', fixture: { 'README.md': 'x\n' }, grader: 'test -f done.txt' }] }));
  return file;
}

describe('rubric-ab corpus', () => {
  it('ships 3-5 tasks, each with a task, fixture files and a grader command', () => {
    const corpus = JSON.parse(fs.readFileSync(CORPUS, 'utf8'));
    expect(corpus.tasks.length).toBeGreaterThanOrEqual(3);
    expect(corpus.tasks.length).toBeLessThanOrEqual(5);
    for (const t of corpus.tasks) {
      expect(typeof t.id).toBe('string');
      expect(typeof t.task).toBe('string');
      expect(Object.keys(t.fixture).length).toBeGreaterThan(0);
      expect(typeof t.grader).toBe('string');
    }
  });

  it('every shipped grader fails on the untouched fixture (a task that is already solved measures nothing)', () => {
    const r = run(['--check-corpus', '--json']);
    expect(r.status).toBe(0);
    expect(r.out.tasks.every((t) => t.grader_fails_on_fixture)).toBe(true);
  });
});

describe('rubric-ab dry run (default)', () => {
  it('prints the plan and estimate for 3 arms and calls no model', () => {
    const dir = tmp();
    const agent = fakeAgent(dir);
    const r = run(['--json', '--agent-cmd', agent.cmd]);
    expect(r.status).toBe(0);
    expect(r.out.mode).toBe('dry-run');
    expect(r.out.arms).toEqual(['rubric', 'placebo', 'none']);
    const tasks = JSON.parse(fs.readFileSync(CORPUS, 'utf8')).tasks.length;
    expect(r.out.estimate.model_calls).toBe(tasks * 3);
    expect(fs.existsSync(agent.log)).toBe(false);
  });

  it('--reps multiplies the plan', () => {
    const r = run(['--json', '--reps', '2']);
    const tasks = JSON.parse(fs.readFileSync(CORPUS, 'utf8')).tasks.length;
    expect(r.out.estimate.model_calls).toBe(tasks * 3 * 2);
  });

  it('the text output is a results table with every cell "not run"', () => {
    const r = run([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\| task \| rubric \| placebo \| none \|/);
    expect(r.stdout).toMatch(/not run/);
    expect(r.stdout).toMatch(/dry run/i);
  });
});

describe('rubric-ab --run', () => {
  it('runs each arm once per task, grades with the task grader, and fills the table', () => {
    const dir = tmp();
    const agent = fakeAgent(dir);
    const r = run(['--run', '--json', '--corpus', miniCorpus(dir), '--agent-cmd', agent.cmd]);
    expect(r.status).toBe(0);
    expect(r.out.mode).toBe('run');
    expect(r.out.results).toHaveLength(3);
    expect(r.out.results.every((x) => x.passed === true)).toBe(true);
    expect(r.out.table.t1).toEqual({ rubric: '1/1', placebo: '1/1', none: '1/1' });
  });

  it('the arms differ only in the done-criteria block of the prompt', () => {
    const dir = tmp();
    const agent = fakeAgent(dir);
    run(['--run', '--json', '--corpus', miniCorpus(dir), '--agent-cmd', agent.cmd]);
    const prompts = fs.readFileSync(agent.log, 'utf8').split('\n=====\n').filter(Boolean);
    expect(prompts).toHaveLength(3);
    const [rubric, placebo, none] = prompts;
    expect(none.trim()).toBe('Create done.txt\nAC1: done.txt exists');
    expect(rubric).toMatch(/done\.txt exists/);
    expect(rubric).toMatch(/Done means/);
    expect(placebo).toMatch(/Done means/);
    expect(placebo).not.toBe(rubric);
  });

  it('a failed attempt is recorded as 0/1, not hidden', () => {
    const dir = tmp();
    const agent = fakeAgent(dir, { solve: false });
    const r = run(['--run', '--json', '--corpus', miniCorpus(dir), '--agent-cmd', agent.cmd]);
    expect(r.out.table.t1).toEqual({ rubric: '0/1', placebo: '0/1', none: '0/1' });
  });
});
