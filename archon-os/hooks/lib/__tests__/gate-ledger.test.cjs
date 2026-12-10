'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { recordGateHit, hashInput, ledgerPath } = require('../gate-ledger.cjs');

describe('gate-ledger', () => {
  let dir;
  let file;
  const saved = process.env.ARCHON_GATE_LEDGER;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ledger-'));
    file = path.join(dir, 'logs', 'gate-hits.jsonl');
    process.env.ARCHON_GATE_LEDGER = file;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.ARCHON_GATE_LEDGER;
    else process.env.ARCHON_GATE_LEDGER = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const input = { tool_name: 'Bash', tool_input: { command: 'cat FAKE-SECRET-VALUE' } };

  it('appends {ts, gate, reason, input_hash} for a block and never the raw input', () => {
    recordGateHit('scout-block', 'command accesses node_modules', input);
    const [row] = rows();
    expect(Object.keys(row).sort()).toEqual(['gate', 'input_hash', 'reason', 'ts']);
    expect(row.gate).toBe('scout-block');
    expect(row.input_hash).toBe(hashInput(input));
    expect(fs.readFileSync(file, 'utf8')).not.toContain('FAKE-SECRET-VALUE');
  });

  it('hashes the same input to the same value, a different input to a different one', () => {
    expect(hashInput(input)).toBe(hashInput(JSON.parse(JSON.stringify(input))));
    expect(hashInput(input)).not.toBe(hashInput({ ...input, tool_input: { command: 'ls' } }));
  });

  it('writes nothing for an allowed input that was never blocked', () => {
    recordGateHit('scout-block', null, input);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('records an allow for an input the same gate blocked before (the probable-false-positive signal)', () => {
    recordGateHit('pre-flight', 'hard-blocked pattern', input);
    recordGateHit('pre-flight', null, input);
    const all = rows();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ gate: 'pre-flight', outcome: 'allow', input_hash: hashInput(input) });
  });

  it('does not count an allow by a different gate as an override', () => {
    recordGateHit('pre-flight', 'x', input);
    recordGateHit('scout-block', null, input);
    expect(rows()).toHaveLength(1);
  });

  it('is disabled by ARCHON_GATE_LEDGER=false', () => {
    process.env.ARCHON_GATE_LEDGER = 'false';
    expect(ledgerPath()).toBeNull();
    recordGateHit('scout-block', 'x', input);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('never throws, even when the ledger cannot be written', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(file); // a directory where the file should be
    expect(() => recordGateHit('scout-block', 'x', input)).not.toThrow();
    expect(() => recordGateHit('scout-block', null, input)).not.toThrow();
  });

  it('defaults to <project>/.claude/logs/gate-hits.jsonl', () => {
    delete process.env.ARCHON_GATE_LEDGER;
    const prev = process.env.ARCHON_PROJECT_ROOT;
    process.env.ARCHON_PROJECT_ROOT = dir;
    try {
      expect(ledgerPath()).toBe(path.join(dir, '.claude', 'logs', 'gate-hits.jsonl'));
    } finally {
      if (prev === undefined) delete process.env.ARCHON_PROJECT_ROOT;
      else process.env.ARCHON_PROJECT_ROOT = prev;
    }
  });
});
