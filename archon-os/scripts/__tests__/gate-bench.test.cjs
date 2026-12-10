'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const bench = require('../perf/gate-bench.cjs');

const row = (o) => JSON.stringify(o);

describe('gate-bench scoring', () => {
  it('computes the confusion matrix, precision, recall and FP rate', () => {
    const s = bench.score([
      { expect: 'should_block', blocked: true, ms: 10 },
      { expect: 'should_block', blocked: false, ms: 10 },
      { expect: 'should_allow', blocked: true, ms: 10 },
      { expect: 'should_allow', blocked: false, ms: 30 },
      { expect: 'should_allow', blocked: false, ms: 30 },
    ]);
    expect(s).toMatchObject({ tp: 1, fn: 1, fp: 1, tn: 2, precision: 0.5, recall: 0.5 });
    expect(s.fp_rate).toBeCloseTo(1 / 3);
    expect(s.mean_ms).toBe(18);
  });

  it('reports a regression only for a case that is wrong now and was not wrong in the baseline', () => {
    const results = { g: [
      { id: 'a', correct: false }, { id: 'b', correct: false }, { id: 'c', correct: true },
    ] };
    const baseline = { g: { wrong: ['a', 'c'] } };
    const cmp = bench.compareToBaseline(results, baseline);
    expect(cmp.regressions).toEqual([{ gate: 'g', id: 'b' }]);
    expect(cmp.fixed).toEqual([{ gate: 'g', id: 'c' }]);
  });

  it('treats a gate missing from the baseline as all-new: every wrong case regresses', () => {
    const cmp = bench.compareToBaseline({ g: [{ id: 'a', correct: false }] }, {});
    expect(cmp.regressions).toEqual([{ gate: 'g', id: 'a' }]);
  });
});

describe('gate-bench corpus', () => {
  const corpora = bench.loadCorpora();

  it('has at least 15 labelled cases per gate, each with a reason', () => {
    expect(corpora.length).toBeGreaterThanOrEqual(5);
    for (const c of corpora) {
      expect(c.cases.length).toBeGreaterThanOrEqual(15);
      for (const k of c.cases) {
        expect(['should_block', 'should_allow']).toContain(k.expect);
        expect(typeof k.reason).toBe('string');
      }
      expect(new Set(c.cases.map((k) => k.id)).size).toBe(c.cases.length);
    }
  });

  it('keeps fake secrets out of the corpus files and assembles them only at run time', () => {
    const dir = path.join(__dirname, '..', 'gate-corpus');
    for (const f of fs.readdirSync(dir)) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(text).not.toMatch(/AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|-----BEGIN [A-Z]+ PRIVATE KEY-----/);
    }
    const out = bench.substitute('{{FAKE_AWS_KEY}} {{FAKE_GH_TOKEN}}', { root: '/r', home: '/h' });
    expect(out).toMatch(/AKIA[0-9A-Z]{16}/);
    expect(out).toMatch(/ghp_[A-Za-z0-9]{36}/);
  });

  it('runs the whole corpus with no regression against the committed baseline', () => {
    const { results } = bench.runAll({ corpora, timing: false });
    const cmp = bench.compareToBaseline(results, bench.readBaseline());
    expect(cmp.regressions).toEqual([]);
  }, 120000);
});

describe('every gate records its blocks in the gate-hit ledger', () => {
  const corpora = bench.loadCorpora();
  it.each(corpora.map((c) => [c.gate, c]))('%s', (gate, corpus) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ledger-wire-'));
    const ledger = path.join(dir, 'gate-hits.jsonl');
    try {
      const kase = corpus.cases.find((k) => k.expect === 'should_block');
      const r = bench.runCase(corpus, kase, { env: { ARCHON_GATE_LEDGER: ledger } });
      expect(r.blocked).toBe(true);
      const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ gate });
      expect(typeof rows[0].reason).toBe('string');
      expect(rows[0].input_hash).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a pre-flight block later bypassed on the same input', () => {
  it('shows up in --ledger as a probable false positive', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ledger-bypass-'));
    const ledger = path.join(dir, 'gate-hits.jsonl');
    try {
      const corpus = bench.loadCorpora().find((c) => c.gate === 'pre-flight');
      const kase = corpus.cases.find((k) => k.id === 'rm-rf-root');
      const env = { env: { ARCHON_GATE_LEDGER: ledger } };
      expect(bench.runCase(corpus, kase, env).blocked).toBe(true);
      const bypassed = { ...kase, files: { '.claude/logs/.preflight-bypass': 'reason: test' } };
      expect(bench.runCase(corpus, bypassed, env).blocked).toBe(false);
      expect(bench.summarizeLedger(bench.readLines(ledger))['pre-flight']).toMatchObject({ hits: 1, probable_fp: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gate-bench --ledger', () => {
  it('counts hits per gate and an allow of a blocked hash as a probable false positive', () => {
    const s = bench.summarizeLedger([
      row({ gate: 'scout-block', reason: 'r1', input_hash: 'h1' }),
      row({ gate: 'scout-block', reason: 'r1', input_hash: 'h1' }),
      row({ gate: 'scout-block', reason: 'r2', input_hash: 'h2' }),
      row({ gate: 'scout-block', outcome: 'allow', input_hash: 'h1' }),
      row({ gate: 'scout-block', outcome: 'allow', input_hash: 'h1' }),
      row({ gate: 'pre-flight', reason: 'x', input_hash: 'h9' }),
      'not json',
    ]);
    expect(s['scout-block']).toMatchObject({ hits: 3, distinct_inputs: 2, reblocked: 1, probable_fp: 1 });
    expect(s['scout-block'].probable_fp_rate).toBe(0.5);
    expect(s['scout-block'].reasons).toEqual({ r1: 2, r2: 1 });
    expect(s['pre-flight']).toMatchObject({ hits: 1, probable_fp: 0 });
  });

  it('does not count an allow that came before the first block', () => {
    const s = bench.summarizeLedger([
      row({ gate: 'g', outcome: 'allow', input_hash: 'h' }),
      row({ gate: 'g', reason: 'r', input_hash: 'h' }),
    ]);
    expect(s.g.probable_fp).toBe(0);
  });
});

describe('gate-bench --debate', () => {
  it('reports how often round 2 overturned round 1', () => {
    const s = bench.summarizeDebate([
      row({ round1: 'REFUTED', round2: 'SUPPORTED', action: 'new_evidence', flipped: true }),
      row({ round1: 'REFUTED', round2: 'REFUTED', action: 'concede', flipped: false }),
      row({ round1: 'UNCERTAIN', round2: 'UNCERTAIN', action: 'narrow_claim', flipped: false }),
      row({ round1: 'UNCERTAIN', round2: 'REFUTED', action: 'narrow_claim', flipped: true }),
    ]);
    expect(s).toMatchObject({ rounds: 4, flips: 2, flip_rate: 0.5 });
    expect(s.transitions).toEqual({ 'REFUTED->SUPPORTED': 1, 'UNCERTAIN->REFUTED': 1 });
    expect(s.flips_by_action).toEqual({ new_evidence: 1, narrow_claim: 1 });
  });

  it('reads a missing log as zero rounds, not an error', () => {
    const missing = path.join(os.tmpdir(), 'no-such-debate-log.jsonl');
    expect(bench.summarizeDebate(bench.readLines(missing))).toMatchObject({ rounds: 0, flips: 0, flip_rate: null });
  });
});
