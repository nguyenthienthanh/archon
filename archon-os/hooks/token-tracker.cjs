#!/usr/bin/env node
/**
 * token-tracker.cjs - Approximate cumulative tool-call cost
 *
 * PostToolUse hook (all tools). Runs async.
 *
 * IMPORTANT — these numbers are HEURISTIC, not authoritative. Claude Code does
 * not currently expose actual API usage to hooks via stdin; this tracker uses
 * static per-tool estimates as a rough proxy for "session is getting heavy".
 *
 * Behaviour:
 *   - Aggregates tool-call counts + crude byte/token estimates per session
 *   - Warns at 50/70/85% of a configurable budget (ARCHON_TOKEN_BUDGET, default
 *     200K — set to 1000000 for Sonnet-4.5 1M contexts)
 *   - Writes session metrics to .claude/metrics/sessions/ for the dashboard
 *   - NEVER displays % numbers as if they were real API counts — the warning
 *     copy says "approx" so users know it's a heuristic
 *
 * Disable: ARCHON_TOKEN_TRACKER_DISABLED=true
 *
 * Exit codes:
 * - 0: Always (informational only)
 *
 * @version 1.2.0 (honest about estimation; budget now env-configurable)
 */

const fs = require('fs');
const crypto = require('crypto');
const { readStdinSafely } = require('./lib/safe-stdin.cjs');
const path = require('path');

if (process.env.ARCHON_TOKEN_TRACKER_DISABLED === 'true') process.exit(0);


const { findProjectRoot, appendAuditJsonl, atomicWrite } = require('./lib/hook-runtime.cjs');

// State is an append-only log, one row per tool call, one file per session.
//
// It used to be a single JSON object that every invocation read, incremented and
// wrote back. PostToolUse runs once per tool call and parallel tool calls run it
// in parallel, so two invocations read the same count and one increment was lost
// (40 concurrent calls recorded 26). An append cannot lose an update: every
// total is derived by reading the rows back, never carried forward in a file.
const CACHE_DIR = path.join(findProjectRoot(), '.claude', 'cache');
const LOG_PREFIX = 'token-tracker-';
const LOG_SUFFIX = '.jsonl';
const STALE_LOG_MS = 24 * 60 * 60 * 1000;
const BASE_ESTIMATE = 5000; // Base system prompt estimate
const CONTEXT_LIMIT = parseInt(process.env.ARCHON_TOKEN_BUDGET || '200000', 10);

// Token estimation per operation type
const TOKEN_COSTS = {
  Read: 800,       // Average file read
  Write: 500,      // Average file write
  Edit: 300,       // Average edit
  Bash: 400,       // Average command output
  Glob: 100,       // File listing
  Grep: 200,       // Search results
  Task: 2000,      // Subagent overhead
  default: 200,    // Other tools
};

const THRESHOLDS = [
  { pct: 85, icon: '🔴', label: 'CRITICAL', msg: 'Strongly recommend /compact or session handoff' },
  { pct: 70, icon: '🟠', label: 'HIGH', msg: 'Consider /compact with focus instructions' },
  { pct: 50, icon: '🟡', label: 'MODERATE', msg: 'Context filling up, stay focused' },
];

const sessionLogFile = (sessionId) => path.join(CACHE_DIR, `${LOG_PREFIX}${sessionId}${LOG_SUFFIX}`);

/** Drop logs of sessions that ended long ago; called once, when a session's log is first created. */
function sweepStaleLogs(keepFile) {
  try {
    const cutoff = Date.now() - STALE_LOG_MS;
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (!name.startsWith(LOG_PREFIX) || !name.endsWith(LOG_SUFFIX)) continue;
      const file = path.join(CACHE_DIR, name);
      if (file !== keepFile && fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    }
  } catch { /* housekeeping - non-blocking */ }
}

/** Append one tool-call row to the session log. */
function appendRow(file, row) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (!fs.existsSync(file)) sweepStaleLogs(file);
  try {
    appendAuditJsonl(file, row);
  } catch {
    // Lock contention must not cost the row: a single short O_APPEND write does
    // not interleave, so an unlocked append still cannot lose an update.
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  }
}

function readRows(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn or foreign line - skip */ }
  }
  return rows;
}

/**
 * Totals for a session, derived from its rows. `before` is the running estimate
 * just ahead of row `rowId`, so the row that crosses a threshold is identified by
 * its position in the log and exactly one invocation warns, however many race.
 */
function summarize(rows, rowId) {
  const summary = { totalEstimate: BASE_ESTIMATE, before: BASE_ESTIMATE, toolCalls: 0, tokensByTool: {}, tokensByPhase: {} };
  let seenOwn = false;
  for (const row of rows) {
    const tokens = Number(row.tokens) || 0;
    const cost = TOKEN_COSTS[row.tool] || TOKEN_COSTS.default;
    if (row.id === rowId) seenOwn = true;
    if (!seenOwn) summary.before += tokens;
    summary.totalEstimate += tokens;
    summary.toolCalls++;
    summary.tokensByTool[row.tool] = (summary.tokensByTool[row.tool] || 0) + cost;
    if (row.phase) summary.tokensByPhase[row.phase] = (summary.tokensByPhase[row.phase] || 0) + cost;
  }
  return summary;
}

// Save session metrics to .claude/metrics/sessions/ for dashboard.
// A snapshot of the log, rewritten whole. Two invocations can finish out of
// order, so after writing, the log is re-read: whoever wrote last sees every row
// appended before its write and rewrites if its snapshot was already behind.
function saveSessionMetrics(sessionId, file, rows) {
  try {
    const metricsDir = path.join(findProjectRoot(), '.claude', 'metrics', 'sessions');
    fs.mkdirSync(metricsDir, { recursive: true });

    for (let attempt = 0; attempt < 50 && rows.length; attempt++) {
      const first = rows[0];
      const date = String(first.ts || new Date().toISOString()).slice(0, 10);
      const summary = summarize(rows);
      atomicWrite(path.join(metricsDir, `${date}-${sessionId}.json`), JSON.stringify({
        sessionId,
        date,
        startedAt: Date.parse(first.ts) || Date.now(),
        totalTokens: summary.totalEstimate,
        toolCalls: summary.toolCalls,
        tokensByTool: summary.tokensByTool,
        tokensByPhase: summary.tokensByPhase,
        agent: first.agent || 'unknown',
        lastUpdated: new Date().toISOString(),
      }, null, 2));

      const latest = readRows(file);
      if (latest.length === rows.length) return;
      rows = latest;
    }
  } catch { /* metrics save - non-blocking, best-effort */ }
}

function estimateFileTokens(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      // ~4 chars per token for code
      return Math.min(Math.ceil(stat.size / 4), 10000);
    }
  } catch { /* file stat failed - non-blocking */ }
  return 0;
}

function main() {
  try {
    const input = readStdinSafely();
    if (!input) process.exit(0);

    const data = JSON.parse(input);
    const toolName = data.tool_name || 'default';
    const toolInput = data.tool_input || {};

    let tokensUsed = TOKEN_COSTS[toolName] || TOKEN_COSTS.default;
    if (toolName === 'Read') {
      tokensUsed += estimateFileTokens(toolInput.file_path);
    }
    tokensUsed += 200;

    // A session is the parent process; a new parent starts a new log.
    const sessionId = process.ppid?.toString() || 'unknown';
    const file = sessionLogFile(sessionId);
    const rowId = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    appendRow(file, {
      id: rowId,
      ts: new Date().toISOString(),
      tool: toolName,
      tokens: tokensUsed,
      phase: process.env.ARCHON_CURRENT_PHASE || undefined,
      agent: process.env.ARCHON_CURRENT_AGENT || undefined,
    });

    const rows = readRows(file);
    const { before } = summarize(rows, rowId);
    const pctOf = (estimate) => Math.round((estimate / CONTEXT_LIMIT) * 100);
    // Nothing has been warned about before the session's first row, even when
    // the base estimate alone already sits above a threshold.
    const previousPct = rows[0] && rows[0].id === rowId ? 0 : pctOf(before);
    const currentPct = pctOf(before + tokensUsed);
    const budgetK = Math.round(CONTEXT_LIMIT / 1000);
    for (const threshold of THRESHOLDS) {
      if (currentPct >= threshold.pct && previousPct < threshold.pct) {
        console.error(`${threshold.icon} Approx token usage: ~${Math.round((before + tokensUsed) / 1000)}K / ${budgetK}K (~${currentPct}%, heuristic) [${threshold.label}]`);
        console.error(`   ${threshold.msg}`);
        break;
      }
    }

    saveSessionMetrics(sessionId, file, rows);
    process.exit(0);
  } catch {
    process.exit(0);
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    TOKEN_COSTS,
    THRESHOLDS,
    CONTEXT_LIMIT,
    estimateFileTokens,
  };
}
