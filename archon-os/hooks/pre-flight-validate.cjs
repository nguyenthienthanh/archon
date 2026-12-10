#!/usr/bin/env node
/**
 * Archon OS — Pre-flight Validation
 *
 * Fires: PreToolUse (Bash | Edit | Write | Read)
 * Purpose: Run the Tier 1 linters before tool execution. Block the tool call
 *          on fail (exit 2). Surface a warning but allow on warn.
 *
 * The linters run in-process (lib/preflight-checks.cjs). They used to run as a
 * bash tree — scripts/preflight/run-all.sh plus one jq per field — which cost
 * 55–220 ms of blocking time on every tool call. The shell scripts remain for
 * the on-demand /archon-os:preflight command and as the reference the port is
 * tested against; neither bash nor jq is needed on this path any more.
 *
 * Behavior:
 *   - Silent if ARCHON_PREFLIGHT_DISABLED=true
 *   - Honors the single-use bypass flag written by /archon-os:preflight bypass
 *   - On fail: prints the linter output and a "BLOCKED" message, exits 2
 *   - On warn: prints the linter output and a WARN message, exits 0
 *
 * Exit codes:
 *   0 — pass through (no findings or warn-only)
 *   2 — block tool call (a linter failed)
 *
 * @version 2.0.0
 */

'use strict';

const fs = require('fs');
const path = require('path');

if (process.env.ARCHON_PREFLIGHT_DISABLED === 'true') process.exit(0);

const { findProjectRoot, readHookInputCompat } = require('./lib/hook-runtime.cjs');
const { runTier1 } = require('./lib/preflight-checks.cjs');

const BYPASS_FLAG = path.join(findProjectRoot(), '.claude', 'logs', '.preflight-bypass');
const BYPASS_COUNT_FILE = path.join(findProjectRoot(), '.claude', 'logs', '.preflight-bypass-count');

// Single-use bypass flag — consume on read
function consumeBypassFlag() {
  if (!fs.existsSync(BYPASS_FLAG)) return false;
  try {
    const meta = fs.readFileSync(BYPASS_FLAG, 'utf-8');
    fs.unlinkSync(BYPASS_FLAG);
    bumpBypassCount();
    process.stderr.write(`[preflight] bypass consumed (${meta.split('\n')[0] || 'reason: unspecified'})\n`);
    return true;
  } catch {
    return false;
  }
}

function bumpBypassCount() {
  let n = 0;
  try { n = parseInt(fs.readFileSync(BYPASS_COUNT_FILE, 'utf-8'), 10) || 0; } catch { /* no count yet */ }
  n++;
  try {
    fs.mkdirSync(path.dirname(BYPASS_COUNT_FILE), { recursive: true });
    fs.writeFileSync(BYPASS_COUNT_FILE, String(n));
  } catch {/* best-effort */}
  if (n >= 3) {
    process.stderr.write(`[preflight] WARN: ${n} bypasses consumed this session — review whether checks need updating\n`);
  }
}

// The hooks.json matcher also covers Glob and Grep, but no Tier 1 linter
// applies to a read-only search. Answering that up front matters for more than
// speed: the bypass flag is single-use, and must not be eaten by a search that
// had nothing to bypass.
const NO_CHECKS_APPLY = new Set(['Glob', 'Grep']);

function main() {
  // Read the tool context FIRST. Deciding we have nothing to do has to happen
  // before consumeBypassFlag(), which is single-use: a bypass the user granted
  // for a risky Write was previously eaten by whatever Grep happened to run next.
  let input = {};
  try { input = readHookInputCompat(); } catch { /* env fallback below */ }
  const toolName = (input && input.tool_name) || process.env.CLAUDE_TOOL_NAME || '';
  if (!toolName) process.exit(0);
  if (NO_CHECKS_APPLY.has(toolName)) process.exit(0);

  // A bypassed call is recorded as an allow: blocked-then-bypassed on the same
  // input is exactly the probable-false-positive signal the ledger counts.
  const bypassed = consumeBypassFlag();
  const { code, stderr } = bypassed ? { code: 0, stderr: '' } : runTier1(toolName, input && input.tool_input);
  require('./lib/gate-ledger.cjs').recordGateHit('pre-flight', code === 2 && (stderr.split('\n').find((l) => l.includes(' FAIL')) || 'blocked'), { tool_name: toolName, tool_input: input && input.tool_input });
  if (bypassed) process.exit(0);
  if (stderr) process.stderr.write(stderr);

  if (code === 2) {
    process.stderr.write(
      `[preflight] BLOCKED — pre-flight failure (exit 2). To bypass for the next call only:\n` +
      `  /archon-os:preflight bypass <reason>\n`
    );
    process.exit(2);
  }

  if (code === 1) {
    process.stderr.write(`[preflight] WARN (exit 1) — proceeding\n`);
  }

  process.exit(0);
}

if (require.main === module) main();

module.exports = { NO_CHECKS_APPLY };
