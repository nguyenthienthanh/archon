#!/usr/bin/env node
/**
 * gate-bench.cjs — are the blocking gates worth their turns?
 *
 * ECC measured its GateGuard over 72 sessions with a placebo arm: ~45% more
 * turns, no measurable benefit. A gate that blocks the wrong calls costs a turn
 * every time it fires and teaches the model to route around it. This answers
 * "how often is each of our gates right?" without spending any model quota.
 *
 * BENCH (default)
 *   Every case in scripts/gate-corpus/<gate>.json is a hook payload (the same
 *   JSON the hook reads on stdin) labelled should_block / should_allow. Each one
 *   is piped to the real hook, launched as its own node process the way
 *   hooks.json launches it, inside a throwaway fixture project with a fake HOME.
 *   Blocked = exit 2. Per gate: TP/FP/TN/FN, precision, recall, FP rate, and
 *   mean gate latency net of node start-up (an empty `node -e 0` is subtracted).
 *
 *   The gate list is the corpus directory itself — add a <gate>.json to add a gate.
 *
 * BASELINE
 *   scripts/perf/gate-bench.baseline.json lists the cases each gate currently
 *   gets WRONG. Exit 1 when a case is wrong that the baseline does not list (a
 *   regression). A case the baseline lists that is now right is reported as
 *   fixed; record it with --update-baseline. Latency is printed, never gated:
 *   it depends on the machine.
 *
 * LEDGER (--ledger [file])
 *   Reads .claude/logs/gate-hits.jsonl (hooks/lib/gate-ledger.cjs writes it in
 *   real use): hits per gate, and inputs that were blocked and later ALLOWED
 *   by the same gate (bypass, config change, retry) = probable false positives.
 *
 * DEBATE (--debate [file])
 *   Reads .claude/logs/verifier-debate.jsonl (scripts/verify-claim.cjs writes
 *   it): how often the independent-verifier's rebuttal round overturned round 1.
 *
 * USAGE
 *   node archon-os/scripts/perf/gate-bench.cjs [--json] [--gate <name>] [--update-baseline]
 *   node archon-os/scripts/perf/gate-bench.cjs --ledger [file] [--json]
 *   node archon-os/scripts/perf/gate-bench.cjs --debate [file] [--json]
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLUGIN_ROOT = path.join(__dirname, '..', '..');
const CORPUS_DIR = path.join(PLUGIN_ROOT, 'scripts', 'gate-corpus');
const BASELINE_FILE = path.join(__dirname, 'gate-bench.baseline.json');

// Assembled from pieces so no file in the repo holds a string a secret scanner
// (ours included) would flag. Obviously fake: the payload is FAKE repeated.
const FAKE = {
  FAKE_AWS_KEY: 'AK' + 'IA' + 'FAKEFAKEFAKEFAKE',
  FAKE_GH_TOKEN: 'gh' + 'p_' + 'FAKEfake'.repeat(4) + 'FAKE',
  FAKE_PRIVATE_KEY: '-----BEGIN ' + 'OPENSSH PRIVATE' + ' KEY-----\nFAKEFAKEFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----\n',
};

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

function loadCorpora(dir = CORPUS_DIR) {
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

function substitute(text, ctx) {
  const now = ctx.now || Date.now();
  const vars = {
    ROOT: ctx.root,
    HOME: ctx.home,
    NOW_MS: String(now),
    FUTURE_ISO: new Date(now + 3600e3).toISOString(),
    PAST_ISO: new Date(now - 3600e3).toISOString(),
    ...FAKE,
  };
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (m, name) => (name in vars ? vars[name] : m));
}

function substituteDeep(value, ctx) {
  if (typeof value === 'string') return substitute(value, ctx);
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, ctx)]));
  }
  return value;
}

function caseFiles(corpus, kase) {
  if (kase.files) return kase.files;
  const name = kase.fixture || corpus.default_fixture;
  return (name && corpus.fixtures && corpus.fixtures[name]) || {};
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** A fresh fixture project per case: gates keep state (rate counters, bypass flags). */
function runCase(corpus, kase, { env: extraEnv = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-bench-')));
  const home = path.join(root, 'home');
  try {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const ctx = { root, home };
    for (const [rel, content] of Object.entries(caseFiles(corpus, kase))) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, substitute(content, ctx));
    }
    const payload = substituteDeep(kase.payload, ctx);
    const [script, ...args] = corpus.hook;
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, script), ...args], {
      cwd: root,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 15000,
      // A clean env: the host session's own ARCHON_* switches must not decide the result.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: os.tmpdir(),
        ARCHON_PROJECT_ROOT: root,
        CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
        ARCHON_GATE_LEDGER: 'false',
        // The bench measures each gate's detector, so claim-scope runs in its
        // opt-in blocking mode (its default is warn-only).
        ARCHON_CLAIM_GATE: 'block',
        ...extraEnv,
      },
    });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const blocked = r.status === 2;
    return {
      id: kase.id,
      expect: kase.expect,
      blocked,
      correct: blocked === (kase.expect === 'should_block'),
      ms,
      status: r.status,
      stderr: (r.stderr || '').split('\n')[0].slice(0, 160),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Median wall time of an empty node process: the part of every hook call that is not the gate. */
function nodeBootMs(runs = 5) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, ['-e', '0']);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

function runAll({ corpora = loadCorpora(), only = null, timing = true } = {}) {
  const boot = timing ? nodeBootMs() : 0;
  const results = {};
  for (const corpus of corpora) {
    if (only && corpus.gate !== only) continue;
    results[corpus.gate] = corpus.cases.map((k) => {
      const r = runCase(corpus, k);
      return { ...r, ms: Math.max(0, r.ms - boot) };
    });
  }
  return { results, boot_ms: boot };
}

// ---------------------------------------------------------------------------
// Scoring + baseline
// ---------------------------------------------------------------------------

const ratio = (a, b) => (b === 0 ? null : a / b);

function score(rows) {
  const s = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const r of rows) {
    const shouldBlock = r.expect === 'should_block';
    if (r.blocked && shouldBlock) s.tp++;
    else if (r.blocked) s.fp++;
    else if (shouldBlock) s.fn++;
    else s.tn++;
  }
  s.precision = ratio(s.tp, s.tp + s.fp);
  s.recall = ratio(s.tp, s.tp + s.fn);
  s.fp_rate = ratio(s.fp, s.fp + s.tn);
  s.mean_ms = rows.length ? rows.reduce((a, r) => a + r.ms, 0) / rows.length : null;
  return s;
}

function readBaseline(file = BASELINE_FILE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function compareToBaseline(results, baseline) {
  const regressions = [];
  const fixed = [];
  for (const [gate, rows] of Object.entries(results)) {
    const known = new Set((baseline[gate] && baseline[gate].wrong) || []);
    for (const r of rows) {
      if (!r.correct && !known.has(r.id)) regressions.push({ gate, id: r.id });
      if (r.correct && known.has(r.id)) fixed.push({ gate, id: r.id });
    }
  }
  return { regressions, fixed };
}

function baselineFrom(results) {
  const out = {};
  for (const [gate, rows] of Object.entries(results)) {
    const { tp, fp, tn, fn } = score(rows);
    out[gate] = { tp, fp, tn, fn, wrong: rows.filter((r) => !r.correct).map((r) => r.id) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ledgers
// ---------------------------------------------------------------------------

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); } catch { return []; }
}

function parseRows(lines) {
  const rows = [];
  for (const l of lines) {
    try { rows.push(JSON.parse(l)); } catch { /* skip a torn line */ }
  }
  return rows;
}

function summarizeLedger(lines) {
  const gates = {};
  for (const r of parseRows(lines)) {
    if (!r || !r.gate || !r.input_hash) continue;
    const g = gates[r.gate] || (gates[r.gate] = { hits: 0, reasons: {}, blockedHashes: new Map(), overridden: new Set() });
    if (r.outcome === 'allow') {
      if (g.blockedHashes.has(r.input_hash)) g.overridden.add(r.input_hash);
      continue;
    }
    g.hits++;
    g.reasons[r.reason] = (g.reasons[r.reason] || 0) + 1;
    g.blockedHashes.set(r.input_hash, (g.blockedHashes.get(r.input_hash) || 0) + 1);
  }
  const out = {};
  for (const [gate, g] of Object.entries(gates)) {
    const distinct = g.blockedHashes.size;
    out[gate] = {
      hits: g.hits,
      distinct_inputs: distinct,
      reblocked: [...g.blockedHashes.values()].filter((n) => n > 1).length,
      probable_fp: g.overridden.size,
      probable_fp_rate: ratio(g.overridden.size, distinct),
      reasons: g.reasons,
    };
  }
  return out;
}

function summarizeDebate(lines) {
  const rows = parseRows(lines).filter((r) => r && r.round1 !== undefined);
  const flips = rows.filter((r) => r.flipped === true || (r.flipped === undefined && r.round1 !== r.round2));
  const transitions = {};
  const byAction = {};
  for (const r of flips) {
    const key = `${r.round1}->${r.round2}`;
    transitions[key] = (transitions[key] || 0) + 1;
    const action = r.action || 'unknown';
    byAction[action] = (byAction[action] || 0) + 1;
  }
  return { rounds: rows.length, flips: flips.length, flip_rate: ratio(flips.length, rows.length), transitions, flips_by_action: byAction };
}

function defaultLedgerFile() {
  return require(path.join(PLUGIN_ROOT, 'hooks', 'lib', 'gate-ledger.cjs')).ledgerPath();
}

function defaultDebateFile() {
  return require(path.join(PLUGIN_ROOT, 'scripts', 'verify-claim.cjs')).debateLogPath();
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const pct = (x) => (x === null ? '  n/a' : `${(x * 100).toFixed(0).padStart(4)}%`);

function printBench(results, bootMs) {
  console.log(`gate                  cases  TP  FP  TN  FN  precision  recall  FP-rate  mean ms (net of ${bootMs.toFixed(0)} ms node boot)`);
  for (const [gate, rows] of Object.entries(results)) {
    const s = score(rows);
    console.log(`${gate.padEnd(21)} ${String(rows.length).padStart(5)} ${String(s.tp).padStart(3)} ${String(s.fp).padStart(3)} ${String(s.tn).padStart(3)} ${String(s.fn).padStart(3)}      ${pct(s.precision)}   ${pct(s.recall)}    ${pct(s.fp_rate)}  ${s.mean_ms.toFixed(1).padStart(7)}`);
  }
  for (const [gate, rows] of Object.entries(results)) {
    for (const r of rows.filter((x) => !x.correct)) {
      console.log(`  ${r.blocked ? 'FP' : 'FN'} ${gate}/${r.id}${r.stderr ? ` — ${r.stderr}` : ''}`);
    }
  }
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');

  if (args.includes('--ledger')) {
    const file = argValue(args, '--ledger') || defaultLedgerFile();
    const s = file ? summarizeLedger(readLines(file)) : {};
    if (json) console.log(JSON.stringify(s, null, 2));
    else {
      console.log(`gate-hit ledger: ${file || '(disabled)'}`);
      console.log('gate                  hits  inputs  reblocked  probable-FP');
      for (const [gate, g] of Object.entries(s)) {
        console.log(`${gate.padEnd(21)} ${String(g.hits).padStart(4)}  ${String(g.distinct_inputs).padStart(6)}  ${String(g.reblocked).padStart(9)}  ${String(g.probable_fp).padStart(5)} (${pct(g.probable_fp_rate).trim()})`);
      }
      if (!Object.keys(s).length) console.log('(no hits recorded)');
    }
    return 0;
  }

  if (args.includes('--debate')) {
    const file = argValue(args, '--debate') || defaultDebateFile();
    const s = summarizeDebate(readLines(file));
    if (json) console.log(JSON.stringify(s, null, 2));
    else {
      console.log(`verifier debate log: ${file}`);
      console.log(`rebuttal rounds: ${s.rounds} · round 2 overturned round 1: ${s.flips} (${pct(s.flip_rate).trim()})`);
      for (const [t, n] of Object.entries(s.transitions)) console.log(`  ${t}: ${n}`);
      for (const [a, n] of Object.entries(s.flips_by_action)) console.log(`  by ${a}: ${n}`);
    }
    return 0;
  }

  const { results, boot_ms: bootMs } = runAll({ only: argValue(args, '--gate') });
  if (args.includes('--update-baseline')) {
    // Merge: a --gate run must not drop the other gates' entries.
    fs.writeFileSync(BASELINE_FILE, JSON.stringify({ ...readBaseline(), ...baselineFrom(results) }, null, 2) + '\n');
  }
  const cmp = compareToBaseline(results, readBaseline());
  if (json) {
    const summary = Object.fromEntries(Object.entries(results).map(([g, rows]) => [g, { ...score(rows), cases: rows }]));
    console.log(JSON.stringify({ boot_ms: bootMs, gates: summary, ...cmp }, null, 2));
  } else {
    printBench(results, bootMs);
    for (const f of cmp.fixed) console.log(`fixed vs baseline: ${f.gate}/${f.id} — run with --update-baseline to record it`);
    for (const r of cmp.regressions) console.log(`REGRESSION: ${r.gate}/${r.id} is wrong and the baseline does not list it`);
  }
  return cmp.regressions.length ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}

module.exports = {
  FAKE,
  loadCorpora,
  substitute,
  runCase,
  runAll,
  score,
  readBaseline,
  compareToBaseline,
  baselineFrom,
  readLines,
  summarizeLedger,
  summarizeDebate,
  main,
};
