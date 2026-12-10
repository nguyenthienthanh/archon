#!/usr/bin/env node
/**
 * rubric.cjs — the Sprint Contract of a /run as a file. ZERO model calls.
 *
 * A rubric is at most MAX_ITEMS binary items. Each item is either
 *   { check: "<shell command>" }   exit 0 = pass
 *   { judged: "<question>" }       graded by skills/independent-verifier (at most MAX_JUDGED)
 * and carries `provenance` (where it came from). An item without provenance is dropped and reported.
 *
 * Item sources, in priority order (the caps cut from the bottom):
 *   user-goal:<id>      the goal the user picked at Phase 1 ("none" is the default)
 *   <user's own>        items the user added while negotiating (--items), with their own provenance
 *   qc-rubric:<row id>  docs/QC_RUBRIC.md of the target repo, when it has one: its unconditional BLOCK
 *                       rows whose check is one command and whose pass condition is an exit code
 *   repo-profile:<src>  test / lint / typecheck commands and the preflight secret scan
 *   task-text:<ref>     the task's acceptance criteria, as judged questions
 * A profile command that the QC rubric grades another way (e.g. "no red beyond the baseline") is not
 * re-added: the QC rubric is the source for that command, and the drop says so.
 *
 * Usage
 *   rubric.cjs profile [--root <dir>]
 *   rubric.cjs build --task <text> [--goal <id>] [--items <file>] [--out <file>] [--root <dir>]
 *   rubric.cjs freeze <rubric.json> [--files a,b] [--root <dir>]
 *   rubric.cjs eval <rubric.json> [--observation-file <f>] [--expect-sha <sha>] [--allow-unfrozen] [--root <dir>]
 *
 * freeze stores sha256 of the rubric and of the test files it points to. eval refuses to run a
 * rubric whose hash moved since: status fail, reason rubric_or_tests_changed_after_freeze. It
 * also refuses a rubric that was never frozen (reason rubric_not_frozen, exit 1) unless
 * --allow-unfrozen is passed — for evaluating a draft before the gate.
 * Going back through the gate = freeze again.
 *
 * Exit: 0 ok | 1 eval failed | 2 usage error
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');
const { detectPackageManager, detectProjectType } = require('../../hooks/lib/config-utils.cjs');
const { detectTestInfra } = require('../../hooks/lib/project-cache.cjs');
const { buildBlindInput } = require('../../hooks/lib/claim-scope-gate.cjs');
const { MAX_BUFFER_LARGE } = require('../../hooks/lib/exec.cjs');
const { TEST_PATH } = require('./diff-smells.cjs');

const SCHEMA = 1;
const MAX_ITEMS = 8;
const MAX_JUDGED = 3;
const QC_RUBRIC_PATH = 'docs/QC_RUBRIC.md';
const SECRET_SCAN = path.join(__dirname, '..', 'preflight', 'check-secret-patterns.sh');
// A check is a whole test suite or lint run, not a hook probe: minutes, not seconds.
const CHECK_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 2000;
const CHANGED_REASON = 'rubric_or_tests_changed_after_freeze';
const NOT_FROZEN_REASON = 'rubric_not_frozen';

const LANGUAGE_BY_EXT = {
  '.js': 'javascript', '.cjs': 'javascript', '.mjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.py': 'python', '.go': 'go', '.rs': 'rust',
  '.rb': 'ruby', '.php': 'php', '.java': 'java', '.kt': 'kotlin', '.swift': 'swift',
  '.dart': 'dart', '.cs': 'csharp', '.sh': 'shell', '.bash': 'shell',
};
const CI_FILES = ['.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', 'Jenkinsfile', 'bitbucket-pipelines.yml'];
const COVERAGE_FILES = ['.nycrc', '.nycrc.json', '.c8rc', '.c8rc.json', 'codecov.yml', '.codecov.yml'];
const DEPENDENCY_MANIFESTS = ['package.json', 'requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'composer.json', 'Gemfile'];
const WALK_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'vendor', '.claude']);
const WALK_MAX_DEPTH = 4;

const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/** JSON with sorted keys, so the same rubric always hashes the same. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// ── profile ──────────────────────────────────────────────────────────────────

function isGitRepo(root) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() === 'true';
  } catch { return false; }
}

function listFiles(root, git) {
  if (git) {
    try {
      return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: MAX_BUFFER_LARGE })
        .toString().split('\n').filter(Boolean);
    } catch { /* fall through to the walk */ }
  }
  const out = [];
  const walk = (rel, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!WALK_SKIP.has(e.name) && depth < WALK_MAX_DEPTH) walk(child, depth + 1); } else out.push(child);
    }
  };
  walk('', 0);
  return out;
}

function readPackageJson(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { return null; }
}

/** Run a cwd-relative detector from config-utils / project-cache against `root`. */
function inRoot(root, fn) {
  const prev = process.cwd();
  process.chdir(root);
  try { return fn(); } finally { process.chdir(prev); }
}

function detectCommands(root, pm, pkg, testFramework) {
  const commands = {};
  const sources = {};
  const set = (kind, cmd, source) => { if (!commands[kind]) { commands[kind] = cmd; sources[kind] = source; } };
  const scripts = (pkg && pkg.scripts) || {};
  if (pkg) {
    const runner = pm && ['npm', 'pnpm', 'yarn', 'bun'].includes(pm) ? pm : 'npm';
    if (scripts.test) set('test', `${runner} test`, 'package.json#scripts.test');
    if (scripts.lint) set('lint', `${runner} run lint`, 'package.json#scripts.lint');
    const tc = ['typecheck', 'type-check', 'check-types', 'tsc'].find((s) => scripts[s]);
    if (tc) set('typecheck', `${runner} run ${tc}`, `package.json#scripts.${tc}`);
    else if (exists(root, 'tsconfig.json')) set('typecheck', 'npx tsc --noEmit', 'tsconfig.json');
  }
  if (exists(root, 'go.mod')) { set('test', 'go test ./...', 'go.mod'); set('lint', 'go vet ./...', 'go.mod'); }
  if (exists(root, 'Cargo.toml')) { set('test', 'cargo test', 'Cargo.toml'); set('lint', 'cargo clippy -- -D warnings', 'Cargo.toml'); }
  if (testFramework === 'pytest') set('test', 'python -m pytest', 'pytest config');
  const makefile = readText(path.join(root, 'Makefile'));
  if (makefile && /^test:/m.test(makefile)) set('test', 'make test', 'Makefile#test');
  if (makefile && /^lint:/m.test(makefile)) set('lint', 'make lint', 'Makefile#lint');
  return { commands, sources };
}

function detectCoverage(root, files, pkg) {
  const found = COVERAGE_FILES.filter((f) => exists(root, f));
  for (const f of files) {
    if (!/^(jest|vitest)\.config\.[a-z]+$/.test(f)) continue;
    if (/coverageThreshold|thresholds/.test(readText(path.join(root, f)) || '')) found.push(f);
  }
  if (pkg && pkg.jest && pkg.jest.coverageThreshold) found.push('package.json#jest.coverageThreshold');
  return [...new Set(found)].sort();
}

function profileRepo(root) {
  const git = isGitRepo(root);
  const files = listFiles(root, git);
  const pkg = readPackageJson(root);
  const pm = inRoot(root, () => detectPackageManager()) || (pkg ? 'npm' : null);
  const testInfra = inRoot(root, () => detectTestInfra());
  const { commands, sources } = detectCommands(root, pm, pkg, testInfra.framework);
  const ciFiles = [
    ...files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)),
    ...CI_FILES.filter((f) => exists(root, f)),
  ];
  const languages = new Set(files.map((f) => LANGUAGE_BY_EXT[path.extname(f).toLowerCase()]).filter(Boolean));
  return {
    schema: SCHEMA,
    git,
    package_manager: pm,
    project_type: inRoot(root, () => detectProjectType()),
    test_framework: testInfra.framework,
    commands,
    command_sources: sources,
    ci_files: [...new Set(ciFiles)].sort(),
    coverage_config: detectCoverage(root, files, pkg),
    dependency_manifests: DEPENDENCY_MANIFESTS.filter((f) => exists(root, f)),
    languages: [...languages].sort(),
    qc_rubric: exists(root, QC_RUBRIC_PATH) ? QC_RUBRIC_PATH : null,
  };
}

// ── QC rubric (docs/QC_RUBRIC.md) as an item source ─────────────────────────

/** Rows of the QC rubric tables: { id, commands[], eligible, command }. */
function parseQcRubric(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (cells.length < 4 || !/^[A-Z]\d+$/.test(cells[0])) continue;
    const [id, check, passWhen, type] = cells;
    const commands = [...check.matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\\\|/g, '|').trim());
    // One command, optionally followed by a parenthetical note ("`npm run lint` (eslint over `hooks/`)").
    const single = /^`[^`]+`\s*(\([^()]*\))?$/.test(check) && !commands[0].includes('<');
    const eligible = single && type === 'BLOCK' && /^(all )?exit 0\b/i.test(passWhen);
    rows.push({ id, commands: eligible ? [commands[0]] : commands, eligible, command: eligible ? commands[0] : null });
  }
  return rows;
}

// ── goals ────────────────────────────────────────────────────────────────────

/** 2–4 goal options derived from the profile; "none" is always last and the default. */
function goalOptions(profile) {
  const options = [
    { id: 'docs-updated', label: 'Docs describe every user-facing change',
      items: [{ judged: 'Is every user-facing behaviour change described in the docs or README?' }] },
    { id: 'public-api-stable', label: 'Public names and flags stay compatible',
      items: [{ judged: 'Are exported names, CLI flags and commands unchanged, or is each change listed with a migration note?' }] },
  ];
  if (profile.git && profile.dependency_manifests.length) {
    options.push({ id: 'no-new-dependencies', label: 'Leave dependency manifests untouched',
      items: [{ check: `git diff --quiet HEAD -- ${profile.dependency_manifests.map(shellQuote).join(' ')}` }] });
  }
  if (profile.coverage_config.length && profile.commands.test && ['jest', 'vitest'].includes(profile.test_framework)) {
    options.push({ id: 'coverage-kept', label: 'Keep coverage at or above the configured thresholds',
      items: [{ check: `${profile.commands.test} -- --coverage` }] });
  }
  return [...options, { id: 'none', label: 'No extra goal', default: true, items: [] }];
}

// ── items ────────────────────────────────────────────────────────────────────

function taskItems(task) {
  const lines = String(task || '').split('\n');
  const items = [];
  lines.forEach((line, n) => {
    const ac = line.match(/^\s*(AC\d+)\s*[:.)-]\s*(.+)$/i);
    const bullet = !ac && line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)$/);
    if (ac) items.push({ judged: `Does the change meet this acceptance criterion: "${ac[2].trim()}"?`, provenance: `task-text:${ac[1].toUpperCase()}` });
    else if (bullet) items.push({ judged: `Does the change meet this acceptance criterion: "${bullet[1].trim()}"?`, provenance: `task-text:line${n + 1}` });
  });
  if (items.length || !String(task || '').trim()) return items;
  return [{ judged: `Does the change do what the task asks: "${String(task).trim()}"?`, provenance: 'task-text' }];
}

/**
 * Validate and cap. Returns { items, dropped }. An item needs a non-empty provenance and exactly one of
 * check / judged; duplicates are dropped; judged items stop at MAX_JUDGED, all items at MAX_ITEMS.
 */
function normalizeItems(candidates) {
  const items = [];
  const dropped = [];
  const seen = new Set();
  let judgedCount = 0;
  for (const raw of candidates) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const prov = typeof item.provenance === 'string' ? item.provenance.trim() : '';
    const hasCheck = typeof item.check === 'string' && item.check.trim() !== '';
    const hasJudged = typeof item.judged === 'string' && item.judged.trim() !== '';
    if (!prov) { dropped.push({ item: raw, reason: 'missing_provenance' }); continue; }
    if (hasCheck === hasJudged || Object.keys(item).some((k) => !['id', 'check', 'judged', 'provenance', 'files'].includes(k))) {
      dropped.push({ item: raw, reason: 'not_binary' });
      continue;
    }
    const key = hasCheck ? `c:${item.check.trim()}` : `j:${item.judged.trim()}`;
    if (seen.has(key)) { dropped.push({ item: raw, reason: 'duplicate' }); continue; }
    if (hasJudged && judgedCount >= MAX_JUDGED) { dropped.push({ item: raw, reason: 'judged_cap' }); continue; }
    if (items.length >= MAX_ITEMS) { dropped.push({ item: raw, reason: 'item_cap' }); continue; }
    seen.add(key);
    if (hasJudged) judgedCount += 1;
    const clean = { id: item.id || `R${items.length + 1}` };
    if (hasCheck) clean.check = item.check.trim(); else clean.judged = item.judged.trim();
    clean.provenance = prov;
    if (Array.isArray(item.files) && item.files.length) clean.files = [...new Set(item.files.map(String))].sort();
    items.push(clean);
  }
  return { items, dropped };
}

function buildRubric({ root, task, goal = 'none', extraItems = [] }) {
  const profile = profileRepo(root);
  const options = goalOptions(profile);
  const chosen = options.find((o) => o.id === goal);
  if (!chosen) throw new UsageError(`unknown goal "${goal}" — options: ${options.map((o) => o.id).join(', ')}`);

  const candidates = chosen.items.map((i) => ({ ...i, provenance: `user-goal:${goal}` }));
  candidates.push(...extraItems);

  const preDropped = [];
  const qcRows = profile.qc_rubric ? parseQcRubric(readText(path.join(root, profile.qc_rubric))) : [];
  for (const row of qcRows) if (row.eligible) candidates.push({ check: row.command, provenance: `qc-rubric:${row.id}` });

  for (const kind of ['test', 'lint', 'typecheck']) {
    const cmd = profile.commands[kind];
    if (!cmd) continue;
    const qcRow = qcRows.find((r) => r.commands.includes(cmd));
    if (qcRow && !qcRow.eligible) {
      preDropped.push({ item: { check: cmd, provenance: `repo-profile:${profile.command_sources[kind]}` }, reason: `covered_by_qc_rubric:${qcRow.id}` });
      continue;
    }
    candidates.push({ check: cmd, provenance: `repo-profile:${profile.command_sources[kind]}` });
  }
  if (profile.git) {
    candidates.push({ check: `git diff HEAD | bash ${shellQuote(SECRET_SCAN)} --stdin`, provenance: 'repo-profile:preflight/check-secret-patterns' });
  }
  candidates.push(...taskItems(task));

  const { items, dropped } = normalizeItems(candidates);
  return {
    schema: SCHEMA,
    task: String(task || ''),
    goal,
    goal_options: options.map(({ id, label, default: d }) => (d ? { id, label, default: true } : { id, label })),
    items,
    dropped: [...preDropped, ...dropped],
  };
}

// ── freeze / eval ────────────────────────────────────────────────────────────

const hashedBody = (rubric) => canonical({
  schema: rubric.schema, task: rubric.task, goal: rubric.goal, items: rubric.items || [], test_files: rubric.test_files || [],
});

function fileHash(root, rel) {
  try { return sha256(fs.readFileSync(path.join(root, rel))); } catch { return 'missing'; }
}

/** Test files a rubric points to: item.files, test-looking paths inside check commands, and test_files. */
function referencedFiles(root, rubric) {
  const files = new Set(rubric.test_files || []);
  for (const item of rubric.items || []) {
    for (const f of item.files || []) files.add(f);
    if (!item.check) continue;
    for (const token of item.check.split(/\s+/)) {
      const t = token.replace(/^['"]|['"]$/g, '');
      if (t && TEST_PATH.test(t) && exists(root, t)) files.add(t);
    }
  }
  return [...files].sort();
}

function freezeRubric(rubric, root, addFiles = []) {
  const { items, dropped } = normalizeItems(rubric.items || []);
  const next = { ...rubric, items };
  delete next.freeze;
  next.test_files = [...new Set([...(rubric.test_files || []), ...addFiles])].sort();
  const files = {};
  for (const f of referencedFiles(root, next)) files[f] = fileHash(root, f);
  next.freeze = { rubric_sha256: sha256(hashedBody(next)), files };
  return { rubric: next, dropped };
}

function runCheck(root, cmd) {
  const r = spawnSync('sh', ['-c', cmd], { cwd: root, encoding: 'utf8', timeout: CHECK_TIMEOUT_MS, maxBuffer: MAX_BUFFER_LARGE });
  const output = `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}`;
  return { exit_code: r.status, output_tail: output.slice(-OUTPUT_TAIL_CHARS) };
}

function defaultObservation(root) {
  try {
    return execFileSync('git', ['diff', 'HEAD'], { cwd: root, maxBuffer: MAX_BUFFER_LARGE, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch { return ''; }
}

function evalRubric(rubric, { root, observation, expectSha, allowUnfrozen = false }) {
  const frozen = Boolean(rubric.freeze);
  // A rubric that never went through the gate has nothing to hold it to: its
  // items could have been edited to pass. Refused unless the caller opts in.
  if (!frozen && !allowUnfrozen) {
    return { frozen, status: 'fail', reason: NOT_FROZEN_REASON, changed: [], items: [] };
  }
  const changed = [];
  if (frozen) {
    const actual = sha256(hashedBody(rubric));
    if (actual !== rubric.freeze.rubric_sha256 || (expectSha && expectSha !== actual)) changed.push('rubric');
    for (const [f, hash] of Object.entries(rubric.freeze.files || {})) if (fileHash(root, f) !== hash) changed.push(f);
  } else if (expectSha) {
    changed.push('rubric');
  }
  if (changed.length) {
    return { frozen, status: 'fail', reason: CHANGED_REASON, changed: changed.sort((a, b) => (a === 'rubric' ? -1 : b === 'rubric' ? 1 : a.localeCompare(b))), items: [] };
  }

  const { items, dropped } = normalizeItems(rubric.items || []);
  const results = [];
  const evidence = [];
  for (const item of items.filter((i) => i.check)) {
    const r = runCheck(root, item.check);
    const outcome = r.exit_code === 0 ? 'pass' : 'fail';
    evidence.push({ probe: item.check, outcome });
    results.push({ ...item, result: outcome, ...r });
  }
  const obs = observation === undefined ? defaultObservation(root) : observation;
  for (const item of items.filter((i) => i.judged)) {
    const claim = { conclusion: `The change satisfies this rubric item: ${item.judged}`, observation: obs, evidence };
    results.push({ ...item, result: 'pending', claim, blind_input: buildBlindInput(claim) });
  }
  const order = new Map(items.map((i, n) => [i.id, n]));
  results.sort((a, b) => order.get(a.id) - order.get(b.id));

  const failed = results.filter((r) => r.result === 'fail').length;
  const pending = results.filter((r) => r.result === 'pending').length;
  return {
    frozen,
    status: failed ? 'fail' : pending ? 'judged_pending' : 'pass',
    summary: { checks_passed: results.filter((r) => r.result === 'pass').length, checks_failed: failed, judged_pending: pending },
    items: results,
    dropped,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

class UsageError extends Error {}

const USAGE = `Usage:
  rubric.cjs profile [--root <dir>]
  rubric.cjs build --task <text> [--goal <id>] [--items <file>] [--out <file>] [--root <dir>]
  rubric.cjs freeze <rubric.json> [--files a,b] [--root <dir>]
  rubric.cjs eval <rubric.json> [--observation-file <f>] [--expect-sha <sha>] [--allow-unfrozen] [--root <dir>]`;

// Flags that take no value.
const BOOLEAN_FLAGS = new Set(['--allow-unfrozen']);

function parseArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (BOOLEAN_FLAGS.has(args[i])) {
      flags[args[i].slice(2)] = true;
    } else if (args[i].startsWith('--')) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${args[i]} needs a value`);
      flags[args[i].slice(2)] = value;
      i += 1;
    } else positional.push(args[i]);
  }
  return { flags, positional };
}

function readRubric(file) {
  if (!file) throw new UsageError('missing <rubric.json>');
  const text = readText(file);
  if (text === null) throw new UsageError(`cannot read ${file}`);
  try { return JSON.parse(text); } catch { throw new UsageError(`${file} is not JSON`); }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function main(argv) {
  const [cmd, ...rest] = argv.slice(2);
  try {
    const { flags, positional } = parseArgs(rest);
    const root = path.resolve(flags.root || process.cwd());
    const print = (data) => console.log(JSON.stringify(data, null, 2));

    if (cmd === 'profile') { print(profileRepo(root)); return 0; }

    if (cmd === 'build') {
      if (flags.task === undefined) throw new UsageError('build needs --task');
      let extraItems = [];
      if (flags.items) {
        extraItems = readRubric(flags.items);
        if (!Array.isArray(extraItems)) throw new UsageError('--items must be a JSON array of items');
      }
      const rubric = buildRubric({ root, task: flags.task, goal: flags.goal || 'none', extraItems });
      if (flags.out) writeJson(path.resolve(flags.out), rubric);
      print(rubric);
      return 0;
    }

    if (cmd === 'freeze') {
      const file = positional[0];
      const addFiles = flags.files ? flags.files.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const { rubric, dropped } = freezeRubric(readRubric(file), root, addFiles);
      writeJson(file, rubric);
      print({ ...rubric.freeze, items: rubric.items.length, dropped });
      return 0;
    }

    if (cmd === 'eval') {
      const rubric = readRubric(positional[0]);
      let observation;
      if (flags['observation-file']) {
        observation = readText(flags['observation-file']);
        if (observation === null) throw new UsageError(`cannot read ${flags['observation-file']}`);
      }
      const result = evalRubric(rubric, {
        root, observation, expectSha: flags['expect-sha'], allowUnfrozen: flags['allow-unfrozen'] === true,
      });
      if (result.reason === NOT_FROZEN_REASON) {
        console.error(`rubric: ${positional[0]} is not frozen — run \`rubric.cjs freeze\` at the gate first, `
          + 'or pass --allow-unfrozen to evaluate a draft. Nothing was run.');
      }
      print(result);
      return result.status === 'fail' ? 1 : 0;
    }

    throw new UsageError(cmd ? `unknown subcommand "${cmd}"` : 'missing subcommand');
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`rubric: ${e.message}\n${USAGE}`);
    return 2;
  }
}

if (require.main === module) {
  // exitCode, not process.exit(): exit() can cut stdout at the 64 KB pipe buffer.
  process.exitCode = main(process.argv);
} else {
  // buildRubric: rubric-ab.cjs builds the rubric arm with it. parseQcRubric: the QC_RUBRIC.md format guard test.
  module.exports = { buildRubric, parseQcRubric };
}
