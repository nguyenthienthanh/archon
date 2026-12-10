/**
 * Tests for archon-os/scripts/quality/rubric.cjs — the Sprint Contract as a file.
 *
 * Every subcommand is driven through the CLI against a throwaway repo, so the
 * tests pin the contract the run-orchestrator relies on: deterministic profile,
 * ≤8 binary items with ≤3 judged, provenance or drop, goal "none" by default,
 * eval routing judged items to the independent verifier's blind input, and the
 * freeze hash that fails a run whose rubric or tests changed after the gate.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const CLI = path.join(__dirname, '../quality/rubric.cjs');

function makeRepo(files, { git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-'));
  write(dir, files);
  if (git) {
    const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    g('init', '-q');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('add', '-A');
    g('commit', '-q', '-m', 'base', '--allow-empty');
  }
  return dir;
}

function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
}

function run(args, cwd) {
  const r = spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8' });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* asserted by callers */ }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

const NODE_REPO = {
  'package.json': JSON.stringify({
    name: 'fixture',
    scripts: { test: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"', typecheck: 'node -e "process.exit(0)"' },
  }),
  'package-lock.json': '{}',
  'src/a.js': 'module.exports = 1;\n',
  'src/b.ts': 'export const b = 1;\n',
  'tests/a.test.js': 'test("a", () => {});\n',
  '.github/workflows/z.yml': 'on: push\n',
  '.github/workflows/a.yml': 'on: push\n',
};

const QC_DOC = [
  '# QC rubric',
  '| ID | Check (command or diff reading) | Pass when | Type |',
  '|---|---|---|---|',
  '| A1 | Read the diff against the request | every part has a change | BLOCK |',
  '| B1 | `npm run lint` (eslint over `src/`) | exit 0, 0 errors | BLOCK |',
  '| B2 | `npx jest <test files>` | 0 red | BLOCK |',
  '| B3 | `npm test` | no red beyond the known baseline | BLOCK |',
  '| B4 | `node validate.cjs` | all exit 0 | BLOCK when hooks changed |',
  '| G1 | `bash a.sh && bash b.sh` | all exit 0 | BLOCK |',
  '| G2 | `git log -1` | subject is conventional | SCORE |',
  '',
].join('\n');

describe('rubric profile', () => {
  it('reads package manager, commands, CI files and languages from the repo', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['profile', '--root', dir]);
    expect(r.status).toBe(0);
    expect(r.out.package_manager).toBe('npm');
    expect(r.out.commands).toEqual({ test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck' });
    expect(r.out.ci_files).toEqual(['.github/workflows/a.yml', '.github/workflows/z.yml']);
    expect(r.out.languages).toEqual(['javascript', 'typescript']);
    expect(r.out.qc_rubric).toBeNull();
  });

  it('is deterministic: same repo, byte-identical output, no timestamps', () => {
    const dir = makeRepo(NODE_REPO);
    const a = run(['profile', '--root', dir]);
    const b = run(['profile', '--root', dir]);
    expect(a.stdout).toBe(b.stdout);
    expect(a.stdout).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('falls back to language toolchains outside node (go)', () => {
    const dir = makeRepo({ 'go.mod': 'module x\n', 'main.go': 'package main\n' });
    const r = run(['profile', '--root', dir]);
    expect(r.out.commands.test).toBe('go test ./...');
    expect(r.out.languages).toEqual(['go']);
  });

  it('an empty directory gives an empty profile, not an error', () => {
    const dir = makeRepo({}, { git: false });
    const r = run(['profile', '--root', dir]);
    expect(r.status).toBe(0);
    expect(r.out.commands).toEqual({});
    expect(r.out.ci_files).toEqual([]);
  });
});

describe('rubric build', () => {
  it('builds binary items with provenance from the profile; goal defaults to none', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['build', '--root', dir, '--task', 'Add a retry flag']);
    expect(r.status).toBe(0);
    expect(r.out.goal).toBe('none');
    const checks = r.out.items.filter((i) => i.check);
    expect(checks.map((i) => i.check)).toEqual(expect.arrayContaining(['npm test', 'npm run lint', 'npm run typecheck']));
    for (const item of r.out.items) {
      expect(typeof item.provenance).toBe('string');
      expect(item.provenance.length).toBeGreaterThan(0);
      expect(Boolean(item.check) !== Boolean(item.judged)).toBe(true);
    }
    expect(r.out.items.find((i) => i.check === 'npm test').provenance).toBe('repo-profile:package.json#scripts.test');
  });

  it('offers 2-4 goal options plus "none", which is the default', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['build', '--root', dir, '--task', 'x']);
    const ids = r.out.goal_options.map((g) => g.id);
    expect(ids[ids.length - 1]).toBe('none');
    expect(ids.length - 1).toBeGreaterThanOrEqual(2);
    expect(ids.length - 1).toBeLessThanOrEqual(4);
    expect(r.out.goal_options.find((g) => g.id === 'none').default).toBe(true);
  });

  it('a chosen goal becomes items with provenance user-goal:<id>', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['build', '--root', dir, '--task', 'x', '--goal', 'docs-updated']);
    expect(r.out.goal).toBe('docs-updated');
    expect(r.out.items.filter((i) => i.provenance === 'user-goal:docs-updated').length).toBeGreaterThanOrEqual(1);
  });

  it('an unknown goal is a usage error', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['build', '--root', dir, '--task', 'x', '--goal', 'world-peace']);
    expect(r.status).toBe(2);
  });

  it('turns acceptance criteria into judged items, capped at 3; the rest are dropped and reported', () => {
    const dir = makeRepo(NODE_REPO);
    const task = 'Add login\nAC1: wrong password shows an error\nAC2: lockout after 5 tries\nAC3: token expires\nAC4: refresh rotates\nAC5: logout clears cookie';
    const r = run(['build', '--root', dir, '--task', task]);
    const judged = r.out.items.filter((i) => i.judged);
    expect(judged).toHaveLength(3);
    expect(judged.map((i) => i.provenance)).toEqual(['task-text:AC1', 'task-text:AC2', 'task-text:AC3']);
    expect(r.out.dropped.filter((d) => d.reason === 'judged_cap')).toHaveLength(2);
  });

  it('caps the rubric at 8 items and drops the rest with item_cap', () => {
    const dir = makeRepo(NODE_REPO);
    const extra = Array.from({ length: 10 }, (_, n) => ({ check: `test ${n} -ge 0`, provenance: `user-edit:${n}` }));
    write(dir, { 'extra.json': JSON.stringify(extra) });
    const r = run(['build', '--root', dir, '--task', 'x', '--items', path.join(dir, 'extra.json')]);
    expect(r.out.items).toHaveLength(8);
    expect(r.out.dropped.some((d) => d.reason === 'item_cap')).toBe(true);
  });

  it('drops an item without provenance and reports it', () => {
    const dir = makeRepo(NODE_REPO);
    write(dir, { 'extra.json': JSON.stringify([{ check: 'true' }, { judged: 'Is it nice?', provenance: '  ' }]) });
    const r = run(['build', '--root', dir, '--task', 'x', '--items', path.join(dir, 'extra.json')]);
    expect(r.out.items.some((i) => i.check === 'true')).toBe(false);
    expect(r.out.dropped.filter((d) => d.reason === 'missing_provenance')).toHaveLength(2);
  });

  it('drops an item that is neither one check nor one judged question', () => {
    const dir = makeRepo(NODE_REPO);
    write(dir, { 'extra.json': JSON.stringify([{ score: '1-10', provenance: 'user-edit' }, { check: 'true', judged: 'q', provenance: 'user-edit' }]) });
    const r = run(['build', '--root', dir, '--task', 'x', '--items', path.join(dir, 'extra.json')]);
    expect(r.out.dropped.filter((d) => d.reason === 'not_binary')).toHaveLength(2);
  });

  it('is deterministic: same repo + task + goal, byte-identical rubric', () => {
    const dir = makeRepo(NODE_REPO);
    const a = run(['build', '--root', dir, '--task', 'AC1: x works', '--goal', 'docs-updated']);
    const b = run(['build', '--root', dir, '--task', 'AC1: x works', '--goal', 'docs-updated']);
    expect(a.stdout).toBe(b.stdout);
  });

  it('uses the QC rubric as the item source when the repo has one', () => {
    const dir = makeRepo({ ...NODE_REPO, 'docs/QC_RUBRIC.md': QC_DOC });
    const r = run(['build', '--root', dir, '--task', 'x']);
    const byCheck = Object.fromEntries(r.out.items.filter((i) => i.check).map((i) => [i.check, i.provenance]));
    expect(byCheck['npm run lint']).toBe('qc-rubric:B1');
    expect(byCheck['bash a.sh && bash b.sh']).toBe('qc-rubric:G1');
    // conditional BLOCK, SCORE rows and placeholder commands are not turned into checks
    expect(byCheck['node validate.cjs']).toBeUndefined();
    expect(byCheck['git log -1']).toBeUndefined();
    expect(Object.keys(byCheck).some((c) => c.includes('<'))).toBe(false);
    // `npm test` is a QC row judged against a baseline, not an exit code: the profile must not re-add it
    expect(byCheck['npm test']).toBeUndefined();
    expect(r.out.dropped).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'covered_by_qc_rubric:B3' })]));
  });

  it('--out writes the rubric file', () => {
    const dir = makeRepo(NODE_REPO);
    const out = path.join(dir, '.claude/logs/runs/r1/rubric.json');
    const r = run(['build', '--root', dir, '--task', 'x', '--out', out]);
    expect(r.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).items.length).toBeGreaterThan(0);
  });
});

function rubricFile(dir, items) {
  const file = path.join(dir, 'rubric.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, task: 't', goal: 'none', items }, null, 2));
  return file;
}

describe('rubric eval', () => {
  // Review of PR #86: an unfrozen rubric was evaluated as if it had passed
  // the gate. The tests below that evaluate draft rubrics opt in explicitly.
  it('refuses a rubric that was never frozen, runs nothing, exits 1', () => {
    const dir = makeRepo(NODE_REPO);
    const marker = path.join(dir, 'ran');
    const file = rubricFile(dir, [{ id: 'R1', check: `touch ${marker}`, provenance: 'user-edit' }]);
    const r = run(['eval', file, '--root', dir]);
    expect(r.status).toBe(1);
    expect(r.out).toMatchObject({ status: 'fail', reason: 'rubric_not_frozen', frozen: false, items: [] });
    expect(r.stderr).toMatch(/not frozen.*freeze.*--allow-unfrozen/s);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('--allow-unfrozen evaluates a draft rubric', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['eval', rubricFile(dir, [{ id: 'R1', check: 'true', provenance: 'user-edit' }]), '--root', dir, '--allow-unfrozen']);
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ status: 'pass', frozen: false });
  });

  it('runs check items (exit 0 = pass) and exits 1 when one fails', () => {
    const dir = makeRepo(NODE_REPO);
    const file = rubricFile(dir, [
      { id: 'R1', check: 'true', provenance: 'user-edit' },
      { id: 'R2', check: 'exit 3', provenance: 'user-edit' },
    ]);
    const r = run(['eval', file, '--root', dir, '--allow-unfrozen']);
    expect(r.status).toBe(1);
    expect(r.out.status).toBe('fail');
    expect(r.out.items.map((i) => i.result)).toEqual(['pass', 'fail']);
    expect(r.out.items[1].exit_code).toBe(3);
  });

  it('routes judged items to the verifier blind-input shape, with check results as evidence', () => {
    const dir = makeRepo(NODE_REPO);
    const file = rubricFile(dir, [
      { id: 'R1', check: 'true', provenance: 'user-edit' },
      { id: 'R2', judged: 'Does the error message name the field?', provenance: 'task-text:AC1' },
    ]);
    const r = run(['eval', file, '--root', dir, '--allow-unfrozen']);
    expect(r.status).toBe(0);
    expect(r.out.status).toBe('judged_pending');
    const judged = r.out.items.find((i) => i.id === 'R2');
    expect(judged.result).toBe('pending');
    expect(judged.blind_input.claim_under_test).toMatch(/Does the error message name the field\?/);
    expect(judged.blind_input.conclusion).toBeUndefined();
    expect(judged.claim.evidence).toEqual([{ probe: 'true', outcome: 'pass' }]);
    expect(judged.claim.conclusion).toBe(judged.blind_input.claim_under_test);
  });

  it('the claim feeds verify-claim --gate unchanged', () => {
    const dir = makeRepo(NODE_REPO);
    const file = rubricFile(dir, [{ id: 'R1', judged: 'Is the flag documented?', provenance: 'user-goal:docs-updated' }]);
    const claim = run(['eval', file, '--root', dir, '--allow-unfrozen']).out.items[0].claim;
    const gate = spawnSync('node', [path.join(__dirname, '../verify-claim.cjs'), '--gate', '--json'], { input: JSON.stringify(claim), encoding: 'utf8' });
    expect(gate.status === 0 || gate.status === 1).toBe(true);
    expect(JSON.parse(gate.stdout).blind_input.claim_under_test).toBe(claim.conclusion);
  });

  it('an empty rubric passes with nothing to run', () => {
    const dir = makeRepo(NODE_REPO);
    const r = run(['eval', rubricFile(dir, []), '--root', dir, '--allow-unfrozen']);
    expect(r.status).toBe(0);
    expect(r.out.status).toBe('pass');
    expect(r.out.items).toEqual([]);
  });

  it('a missing rubric file is a usage error', () => {
    const dir = makeRepo(NODE_REPO);
    expect(run(['eval', path.join(dir, 'nope.json'), '--root', dir]).status).toBe(2);
  });
});

describe('rubric freeze — anti-gaming', () => {
  function frozen(extraItems = []) {
    const dir = makeRepo(NODE_REPO);
    const file = rubricFile(dir, [{ id: 'R1', check: 'cat tests/a.test.js', provenance: 'user-edit' }, ...extraItems]);
    const f = run(['freeze', file, '--root', dir]);
    expect(f.status).toBe(0);
    return { dir, file, freeze: f.out };
  }

  it('stores sha256 of the rubric and of the test files its checks point to', () => {
    const { file, freeze } = frozen();
    expect(freeze.rubric_sha256).toMatch(/^[0-9a-f]{64}$/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(saved.freeze.files)).toEqual(['tests/a.test.js']);
  });

  it('--files adds test files written after the Phase 1 gate (Phase 2 re-freeze)', () => {
    const { dir, file } = frozen();
    write(dir, { 'tests/b.test.js': 'test("b", () => {});\n' });
    const f = run(['freeze', file, '--root', dir, '--files', 'tests/b.test.js']);
    expect(Object.keys(f.out.files).sort()).toEqual(['tests/a.test.js', 'tests/b.test.js']);
  });

  it('unchanged since freeze: eval runs and passes', () => {
    const { dir, file } = frozen();
    const r = run(['eval', file, '--root', dir]);
    expect(r.status).toBe(0);
    expect(r.out.frozen).toBe(true);
    expect(r.out.status).toBe('pass');
  });

  it('a test file changed after freeze fails with rubric_or_tests_changed_after_freeze, and nothing runs', () => {
    const { dir, file } = frozen();
    write(dir, { 'tests/a.test.js': '// weakened\n' });
    const r = run(['eval', file, '--root', dir]);
    expect(r.status).toBe(1);
    expect(r.out.reason).toBe('rubric_or_tests_changed_after_freeze');
    expect(r.out.changed).toEqual(['tests/a.test.js']);
    expect(r.out.items).toEqual([]);
  });

  it('a rubric item edited after freeze fails the same way', () => {
    const { dir, file } = frozen();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.items[0].check = 'true';
    fs.writeFileSync(file, JSON.stringify(saved));
    const r = run(['eval', file, '--root', dir]);
    expect(r.out.reason).toBe('rubric_or_tests_changed_after_freeze');
    expect(r.out.changed).toEqual(['rubric']);
  });

  it('going back through the gate (re-freeze) clears the mismatch', () => {
    const { dir, file } = frozen();
    write(dir, { 'tests/a.test.js': '// reviewed change\n' });
    run(['freeze', file, '--root', dir]);
    expect(run(['eval', file, '--root', dir]).out.status).toBe('pass');
  });

  it('--expect-sha catches a re-freeze that did not go through the gate', () => {
    const { dir, file, freeze } = frozen();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.items[0].check = 'true';
    fs.writeFileSync(file, JSON.stringify(saved));
    run(['freeze', file, '--root', dir]);
    const r = run(['eval', file, '--root', dir, '--expect-sha', freeze.rubric_sha256]);
    expect(r.status).toBe(1);
    expect(r.out.reason).toBe('rubric_or_tests_changed_after_freeze');
  });

  it('freeze drops items without provenance before hashing, and reports them', () => {
    const dir = makeRepo(NODE_REPO);
    const file = rubricFile(dir, [{ id: 'R1', check: 'true' }, { id: 'R2', check: 'true', provenance: 'user-edit' }]);
    const f = run(['freeze', file, '--root', dir]);
    expect(f.out.dropped).toEqual([expect.objectContaining({ reason: 'missing_provenance' })]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(1);
  });
});

describe('rubric — this repo\'s own docs/QC_RUBRIC.md', () => {
  it('still parses: lint (B1) and the validators (G1) come out as command items', () => {
    const { parseQcRubric } = require('../quality/rubric.cjs');
    const text = fs.readFileSync(path.join(__dirname, '../../../docs/QC_RUBRIC.md'), 'utf8');
    const eligible = Object.fromEntries(parseQcRubric(text).filter((r) => r.eligible).map((r) => [r.id, r.command]));
    expect(eligible.B1).toBe('npm run lint');
    expect(eligible.G1).toMatch(/^bash archon-os\/scripts\/ci\/validate-readme-counts\.sh/);
  });
});

describe('rubric CLI', () => {
  it('no subcommand prints usage and exits 2', () => {
    const r = run([], os.tmpdir());
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Usage/);
  });
});
