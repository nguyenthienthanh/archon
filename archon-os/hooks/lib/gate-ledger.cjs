'use strict';
/**
 * gate-ledger.cjs — one shared record of what the blocking gates did in real use.
 *
 * Every blocking gate (scout-block, pre-flight, research-write-guard,
 * mcp-call-gate, claim-scope) calls recordGateHit() once:
 *
 *   recordGateHit(gate, reason, input)
 *     reason truthy → the gate BLOCKED this input: append {ts, gate, reason, input_hash}
 *     reason falsy  → the gate ALLOWED it: append {..., outcome: 'allow'} ONLY when the
 *                     same gate blocked the same input_hash before (a bypass, a config
 *                     change, a retry that went through). That pair is the
 *                     probable-false-positive signal `gate-bench.cjs --ledger` counts.
 *
 * Only a sha256 prefix of the input is stored, never the input itself: tool
 * inputs carry file contents and commands, and so can carry secrets.
 *
 * Best-effort by contract: a ledger write must never change a gate's verdict,
 * so every failure is swallowed.
 *
 * File: <project>/.claude/logs/gate-hits.jsonl
 * Env:  ARCHON_GATE_LEDGER=<path> overrides the file; ARCHON_GATE_LEDGER=false disables.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonlTail } = require('./jsonl-tail.cjs');

// The allow path runs on every tool call, so it only ever looks at this much
// of the ledger's tail — enough for thousands of recent hits.
const ALLOW_LOOKBACK_BYTES = 64 * 1024;

function ledgerPath() {
  const env = process.env.ARCHON_GATE_LEDGER;
  if (env === 'false' || env === '0') return null;
  if (env) return env;
  const { findProjectRoot } = require('./hook-runtime.cjs');
  return path.join(findProjectRoot(), '.claude', 'logs', 'gate-hits.jsonl');
}

function hashInput(input) {
  let text;
  try { text = typeof input === 'string' ? input : JSON.stringify(input); } catch { text = String(input); }
  return crypto.createHash('sha256').update(text || '').digest('hex').slice(0, 16);
}

function blockedBefore(file, gate, inputHash) {
  if (!fs.existsSync(file)) return false;
  return readJsonlTail(file, { maxBytes: ALLOW_LOOKBACK_BYTES }).some((line) => {
    if (!line.includes(inputHash)) return false;
    try {
      const row = JSON.parse(line);
      return row.gate === gate && row.input_hash === inputHash && !row.outcome;
    } catch { return false; }
  });
}

function recordGateHit(gate, reason, input) {
  try {
    const file = ledgerPath();
    if (!file) return;
    const inputHash = hashInput(input);
    let row;
    if (reason) {
      row = { ts: new Date().toISOString(), gate, reason: String(reason).split('\n')[0].slice(0, 200), input_hash: inputHash };
    } else {
      if (!blockedBefore(file, gate, inputHash)) return;
      row = { ts: new Date().toISOString(), gate, outcome: 'allow', input_hash: inputHash };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  } catch { /* best-effort: never alter the gate's verdict */ }
}

module.exports = { recordGateHit, hashInput, ledgerPath };
