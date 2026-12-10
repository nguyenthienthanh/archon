#!/usr/bin/env node
/**
 * Archon OS — MCP Call Gate
 *
 * Fires: PreToolUse (mcp__.*)
 * Purpose: Per-agent allowlist + rate limit + audit logging for MCP calls.
 *          Blocks calls violating the allowlist or hitting hard rate limits.
 *
 * Behavior:
 *   - Resolve tool name + calling agent from the stdin hook payload
 *     (readHookInputCompat — the documented contract; env vars are NOT set
 *     by the hook API, so the old CLAUDE_TOOL_NAME read left the gate dead).
 *   - Read allowlist from agent's frontmatter `mcp_servers:` field
 *     (default: all MCPs allowed — backward-compat)
 *   - Block calls to disallowed MCPs (exit 2)
 *   - Block destructive SQL (DROP / TRUNCATE / ALTER … DROP / DELETE [FROM]
 *     without a top-level WHERE, also inside dollar-quoted bodies and EXECUTE
 *     literals) sent to a server whose name looks like a database (postgres,
 *     mysql, sqlite, supabase, db, …) — exit 2, audited as
 *     destructive_op_blocked. Arguments nested too deep to scan also block.
 *     ARCHON_DB_ALLOW_DESTRUCTIVE=1 lets it through.
 *   - Rate-limit ONLY servers named in plugin.json#mcp_rate_limits; any other
 *     MCP server (the user's own, another plugin's) is never counted or blocked.
 *     Warn at 80% (soft); block at 100% (hard).
 *   - Counters are kept per session (stdin session_id), so one session or
 *     subagent fan-out cannot spend another session's budget. A refused call is
 *     not counted — retrying while blocked does not prolong the block.
 *     Each session's counter resets on a rolling window boundary so a
 *     long-lived counter file cannot hard-block a session forever.
 *   - Redact the tool arguments in-process (sanitizeForAudit) before the audit
 *     append; anything that cannot be redacted is replaced by a placeholder.
 *     Raw arguments are never written.
 *   - Append sanitized entry to <security-dir>/mcp-audit.jsonl
 *     (lib/security-dir.cjs: .claude/security if present, else .aura/security;
 *      ARCHON_SECURITY_DIR overrides)
 *
 * Configuration:
 *   ARCHON_MCP_AUDIT_DISABLED=true        — skip audit (still enforce allowlist + rate limits)
 *   ARCHON_DB_ALLOW_DESTRUCTIVE=1         — let destructive SQL through to database servers
 *   ARCHON_MCP_SESSION_WINDOW_MS=3600000  — rolling window for the per-session counter reset
 *   ARCHON_MCP_AUDIT_RETENTION_DAYS=30    — pruning happens via session-start sweep, not here
 *   plugin.json#mcp_rate_limits       — the servers that are rate-limited, and their caps
 *
 * Exit codes:
 *   0 — pass (call proceeds; audit appended)
 *   2 — BLOCK (allowlist violation, destructive SQL, or hard rate limit hit)
 *
 * @version 3.0.0 (configured-servers-only limits, per-session counters, in-process redaction)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readHookInputCompat, findProjectRoot, findPluginRoot, atomicWrite } = require('./lib/hook-runtime.cjs');
const { resolveMcpAuditFile } = require('./lib/security-dir.cjs');
const { resolveSessionId } = require('./lib/config-utils.cjs');

const PLUGIN_ROOT = findPluginRoot();
const PLUGIN_JSON = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
const AGENTS_DIR = path.join(PLUGIN_ROOT, 'agents');

// Resolved, not hardcoded: this hook is the sole WRITER of the audit log, and
// the sweep, the dashboard and the auditor skill all have to agree with it on
// where that log is. See lib/security-dir.cjs for the resolution order.
const AUDIT_FILE = resolveMcpAuditFile(findProjectRoot());
const COUNTER_FILE = path.join(findProjectRoot(), '.claude', 'logs', '.mcp-rate-counter.json');

const HARD_BLOCK_LIMIT = 1.0;
const SOFT_WARN_LIMIT = 0.8;
// Rolling window after which the per-session counter is considered stale and
// reset. The per-session cap is a rate limit, not a lifetime quota — without a
// window a persisted counter file hard-blocks every future call once it hits
// max_calls_per_session. Default 1h, matching other AF cache TTLs.
const SESSION_WINDOW_MS = Number(process.env.ARCHON_MCP_SESSION_WINDOW_MS) || 3600000;

function safeExit(code = 0) { process.exit(code); }

// ---------- pure helpers (exported for tests) ----------

// Parse mcp__plugin_<plugin>_<server>__<method> or mcp__<server>__<method>.
// Server names MAY contain single underscores (e.g. "my_server"). Method names
// MAY contain double underscores; we anchor on the LAST literal "__" as the
// server↔method separator, then peel the plugin prefix from the head.
function parseMcpToolName(name) {
  const stripped = String(name || '').replace(/^mcp__/, '');
  const sepIndex = stripped.lastIndexOf('__');
  if (sepIndex <= 0) return null;
  const head = stripped.slice(0, sepIndex);
  const method = stripped.slice(sepIndex + 2);
  if (!method) return null;

  // Plugin-prefixed form: "plugin_<plugin>_<server>". The plugin token cannot
  // contain an underscore in Claude Code conventions, so we strip exactly one
  // token after "plugin_" to get the plugin id; the rest is the server name
  // (which may legally contain underscores).
  const pluginMatch = head.match(/^plugin_([^_]+)_(.+)$/);
  if (pluginMatch) return { server: pluginMatch[2], method };
  return { server: head, method };
}

// Resolve the tool name from the hook payload. The hook contract delivers it
// via stdin JSON — NOT process.env.CLAUDE_TOOL_NAME (which the API never sets;
// reading it left the whole gate disabled).
function resolveToolName(input) {
  return (input && typeof input.tool_name === 'string') ? input.tool_name : '';
}

// Resolve the calling agent from the payload. Agent identity is not a
// documented stdin field; readHookInputCompat already applies the
// CLAUDE_AGENT_NAME env fallback. null → caller defaults to "main" (allow-all,
// backward-compat).
function resolveAgent(input) {
  if (!input) return null;
  return input.agent_name || null;
}

// Return counters, resetting to a fresh window when the stored window is stale,
// missing, or malformed. Pure: caller supplies `now` + `windowMs`.
function normalizeCounters(raw, now, windowMs) {
  if (!raw || typeof raw !== 'object' || !raw.session_start
      || (now - raw.session_start) > windowMs) {
    return { session_start: now, per_server: {} };
  }
  if (!raw.per_server || typeof raw.per_server !== 'object') raw.per_server = {};
  return raw;
}

// Compute rate-limit pressure as the max of per-minute and per-session usage.
function computeUsage(serverCounter, limits) {
  const minuteUsage = (serverCounter.last_minute || []).length / limits.max_calls_per_minute;
  const sessionUsage = serverCounter.session / limits.max_calls_per_session;
  return { minuteUsage, sessionUsage, usage: Math.max(minuteUsage, sessionUsage) };
}

// The limits for one server, or null when the config does not name it. Only an
// own, well-formed entry counts: the `default` entry is deliberately NOT a
// fallback, because falling back is what put every MCP server on the machine —
// the user's own and other plugins' — under this plugin's 30 calls/minute.
function pickRateLimits(config, server) {
  if (!config || typeof config !== 'object' || server === 'default') return null;
  if (!Object.prototype.hasOwnProperty.call(config, server)) return null;
  const entry = config[server];
  if (!entry || !(entry.max_calls_per_minute > 0) || !(entry.max_calls_per_session > 0)) return null;
  return entry;
}

// What the counter would be if this call went through, and whether it may.
// Pure: the caller persists `next` only when the call is allowed, so a refused
// call leaves the counter exactly as it found it.
function planCall(serverCounter, limits, now) {
  const prev = serverCounter || { session: 0, last_minute: [] };
  const next = {
    session: (prev.session || 0) + 1,
    last_minute: [...(prev.last_minute || []).filter(ts => (now - ts) < 60000), now],
  };
  const { usage } = computeUsage(next, limits);
  return { next, usage, blocked: usage >= HARD_BLOCK_LIMIT };
}

// ---------- destructive SQL to database servers ----------

// A server counts as a database when its name contains one of these. Matching
// the name rather than a fixed list keeps a user-added `my_postgres` or
// `supabase` covered without configuration.
// Short tokens (pg, db, d1) must stand alone between separators so `dbx`,
// `adobe` or `d10` do not count.
const DB_SERVER_RE = /postgres|mysql|mariadb|sqlite|supabase|neon|planetscale|cockroach|mssql|sqlserver|duckdb|turso|libsql|oracle|redshift|snowflake|bigquery|database|dbhub|clickhouse|mongo|(?:^|[-_.])(?:pg|db|d1)(?:[-_.]|$)/i;

function isDbServer(server) {
  return DB_SERVER_RE.test(String(server || ''));
}

// Every string anywhere in the tool arguments — the SQL may sit under `sql`,
// `query`, `statement` or deeper, depending on the server. `overflow` is set
// when the payload nests deeper than the scan reaches: the caller fails closed
// on it, because an unread string is an unchecked statement.
function collectStrings(value, out = { strings: [], overflow: false }, depth = 0) {
  if (typeof value === 'string') out.strings.push(value);
  else if (value && typeof value === 'object') {
    if (depth >= MAX_AUDIT_DEPTH) out.overflow = true;
    else for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
  }
  return out;
}

// A literal right after one of these is SQL that the server will run.
const EXEC_CONTEXT_RE = /\b(?:EXEC(?:UTE)?(?:\s+IMMEDIATE)?|sp_executesql)\s*\(?\s*N?$/i;
const MAX_SQL_NESTING = 8;

// One left-to-right pass over SQL text, so comments and quotes are seen in the
// order the server sees them: a `--` inside a string is not a comment, and a
// quote inside a comment opens no string. Returns the text with every comment
// blanked and every literal reduced to an empty `''`, plus the bodies that are
// themselves code — dollar-quoted bodies ($$…$$, $tag$…$tag$, the bodies of DO
// blocks and functions) and string literals passed to EXECUTE / EXEC.
// Backslash is NOT an escape: where a dialect does treat it as one, reading it
// as a plain character only ever ends the literal earlier, which exposes more
// text to the check, never less.
function lexSql(text) {
  let code = '';
  const bodies = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? n : end;
      code += ' ';
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      code += ' ';
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      let body = '';
      for (;;) {
        if (j >= n) { j = -1; break; }
        if (text[j] === c) {
          if (text[j + 1] === c) { body += c; j += 2; continue; }
          break;
        }
        body += text[j++];
      }
      if (j < 0) { code += c; i++; continue; } // unterminated: read on as code
      if (c === '\'' && EXEC_CONTEXT_RE.test(code)) bodies.push(body);
      code += c + c;
      i = j + 1;
    } else if (c === '$' && !/[A-Za-z0-9_$]/.test(text[i - 1] || '')) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      const end = tag ? text.indexOf(tag[0], i + tag[0].length) : -1;
      if (end < 0) { code += c; i++; continue; }
      bodies.push(text.slice(i + tag[0].length, end));
      code += '\'\'';
      i = end + tag[0].length;
    } else {
      code += c;
      i++;
    }
  }
  return { code, bodies };
}

// Parenthesised sub-expressions collapsed to `()`, so a WHERE inside a
// subquery or RETURNING (…) cannot stand in for the DELETE's own WHERE.
function collapseParens(s) {
  let prev;
  do { prev = s; s = s.replace(/\([^()]*\)/g, '()'); } while (s !== prev);
  return s;
}

// One statement (comments and literals already removed) → destructive?
// DELETE counts with or without FROM (`DELETE users` is valid MySQL / SQL
// Server) when it starts the statement or follows a CTE's `)`; elsewhere
// (`ON DELETE CASCADE`, `GRANT DELETE`) only `DELETE FROM` does.
function isDestructiveStatement(stmt) {
  if (/^DROP\s/i.test(stmt) || /^TRUNCATE\s/i.test(stmt)) return true;
  if (/^ALTER\s[\s\S]*\bDROP\b/i.test(stmt)) return true;
  const flat = collapseParens(stmt);
  const del = /\bDELETE\s+FROM\b/i.exec(flat) || /(?:^|\)\s*)DELETE\s/i.exec(flat);
  return !!del && !/\bWHERE\b/i.test(flat.slice(del.index));
}

function findInSql(text, nesting) {
  if (nesting > MAX_SQL_NESTING) return '[SQL nested too deeply to check]';
  const { code, bodies } = lexSql(text);
  // Block keywords also start a statement: `BEGIN DROP TABLE t; END` in a
  // DO / function / MySQL trigger body, `IF … THEN DELETE …`.
  for (const raw of code.split(/;|\b(?:BEGIN|THEN|ELSE|LOOP)\b/i)) {
    const stmt = raw.replace(/\s+/g, ' ').trim();
    if (stmt && isDestructiveStatement(stmt)) return stmt;
  }
  for (const body of bodies) {
    const hit = findInSql(body, nesting + 1);
    if (hit) return hit;
  }
  return null;
}

// The first destructive statement in the arguments, or null. Covers exactly:
// DROP …, TRUNCATE …, ALTER … DROP …, DELETE [FROM] … with no top-level WHERE
// after it — in the text itself, in dollar-quoted bodies and in literals handed
// to EXECUTE. A payload too deeply nested to read is reported as a hit.
function findDestructiveSql(toolInput) {
  const { strings, overflow } = collectStrings(toolInput);
  if (overflow) return `[tool arguments nested deeper than ${MAX_AUDIT_DEPTH} levels — not checked]`;
  for (const text of strings) {
    const hit = findInSql(text, 0);
    if (hit) return hit;
  }
  return null;
}

// ---------- audit redaction (in-process; no shell, no jq, no timeout) ----------

const REDACTED = '[REDACTED]';
const UNSANITIZED_PLACEHOLDER = '[unsanitized-dropped]';
const MAX_AUDIT_STRING = 1024;
const MAX_AUDIT_DEPTH = 32;
const SECRET_KEY_RE = /authorization|x-api-key|token|secret|password|api[-_]?key|bearer/i;
const SECRET_VALUE_RES = [
  /^Bearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{32,}|sk-ant-[A-Za-z0-9_-]{40,}|ghp_[A-Za-z0-9]{36}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}/,
];

function redactValue(value, depth) {
  if (typeof value === 'string') {
    // Secrets first, length second: truncating first would keep a credential
    // that happens to sit in the first kilobyte of a long string.
    if (SECRET_VALUE_RES.some(re => re.test(value))) return REDACTED;
    return value.length > MAX_AUDIT_STRING ? value.slice(0, MAX_AUDIT_STRING - 3) + '...' : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_AUDIT_DEPTH) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map(v => redactValue(v, depth + 1));
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redactValue(v, depth + 1);
  }
  return out;
}

// Tool arguments → what may be written to the audit log. Never returns the
// input it could not understand: the fallback is a placeholder, because an
// audit log holding one clear-text credential is worse than one missing a row's
// arguments.
function sanitizeForAudit(toolInput) {
  try {
    if (toolInput === undefined || toolInput === null) return {};
    const value = typeof toolInput === 'string' ? JSON.parse(toolInput) : toolInput;
    if (!value || typeof value !== 'object') return { _raw: UNSANITIZED_PLACEHOLDER };
    return redactValue(value, 0);
  } catch {
    return { _raw: UNSANITIZED_PLACEHOLDER };
  }
}

// ---------- IO-bound helpers ----------

function readAgentFromInput(input) {
  try { return resolveAgent(input); } catch { return null; }
}

// Look up allowlist from agent file
function getAllowlist(agentId) {
  if (agentId === 'main' || !agentId) return null; // null = default = all allowed
  const candidatePaths = [
    path.join(AGENTS_DIR, `${agentId}.md`),
    path.join(AGENTS_DIR, 'reference', `${agentId}.md`),
    path.join(AGENTS_DIR, `${agentId.replace(/^archon-os:/, '')}.md`),
  ];
  for (const p of candidatePaths) {
    if (!fs.existsSync(p)) continue;
    const content = fs.readFileSync(p, 'utf8');
    const m = content.match(/^mcp_servers:\s*\[([^\]]*)\]/m);
    if (m) return m[1].split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return null; // not declared → default all allowed (backward-compat)
}

// The rate limits for one server from plugin.json, or null = not rate-limited
// (server not configured, or the config is unreadable).
function getRateLimits(server) {
  try {
    const pkg = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
    return pickRateLimits(pkg.mcp_rate_limits, server);
  } catch {
    return null;
  }
}

// Counter file: { sessions: { <session id>: { session_start, per_server } } }.
// One file (not one per session) so `/archon-os:mcp reset-limits` and anything
// else that knows the path still has a single thing to read or remove. A file
// in the pre-session shape has no `sessions` key and simply starts over.
function readCounterFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8'));
    if (raw && raw.sessions && typeof raw.sessions === 'object') return raw.sessions;
  } catch {/* missing or malformed → empty */}
  return {};
}

// Persist one session's counters. Other sessions' entries are carried over
// unless their window has lapsed, which is also what keeps the file from
// growing with every session the project has ever had. The write is atomic
// (temp file + rename) so a concurrent reader never sees a torn file; two
// sessions writing in the same instant can still lose one increment, which
// under-counts by one and is acceptable for a rate limit.
function saveSessionCounters(sessionId, counters, now) {
  try {
    const sessions = {};
    for (const [id, c] of Object.entries(readCounterFile())) {
      if (c && c.session_start && (now - c.session_start) <= SESSION_WINDOW_MS) sessions[id] = c;
    }
    sessions[sessionId] = counters;
    fs.mkdirSync(path.dirname(COUNTER_FILE), { recursive: true });
    atomicWrite(COUNTER_FILE, JSON.stringify({ sessions }, null, 2));
  } catch {/* best-effort */}
}

// ---------- audit appender ----------

function appendAudit(agentName, parsed, toolInput, extra) {
  require('./lib/gate-ledger.cjs').recordGateHit('mcp-call-gate', extra.blocked && extra.reason, { agent: agentName, mcp: parsed.server, method: parsed.method, input: toolInput });
  if (process.env.ARCHON_MCP_AUDIT_DISABLED === 'true') return;

  const entry = {
    ts: new Date().toISOString(),
    agent: agentName,
    mcp: parsed.server,
    method: parsed.method,
    input: sanitizeForAudit(toolInput),
    success: !extra.blocked,
    BLOCKED: extra.blocked || false,
    reason: extra.reason || null,
  };

  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n');
  } catch {/* best-effort */}
}

// One-time stderr hint when we couldn't resolve the agent. Helps the user
// notice that the per-agent gate is in backward-compat mode (allow-all)
// instead of failing-closed silently.
function warnAgentUnknownOnce() {
  const flagFile = path.join(findProjectRoot(), '.claude', 'logs', '.mcp-agent-hint-shown');
  try {
    if (!fs.existsSync(flagFile)) {
      fs.mkdirSync(path.dirname(flagFile), { recursive: true });
      fs.writeFileSync(flagFile, new Date().toISOString());
      process.stderr.write(
        `[mcp-call-gate] WARN: agent identity unknown (no stdin agent_name / no CLAUDE_AGENT_NAME).\n` +
        `  Per-agent MCP allowlist is in backward-compat mode (allow-all). To enforce:\n` +
        `  set CLAUDE_AGENT_NAME in your wrapper OR declare mcp_servers: [...] in agent frontmatter.\n`
      );
    }
  } catch {/* best-effort; never block on hint */}
}

// ---------- gate entry point ----------

function main() {
  let input;
  try { input = readHookInputCompat(); } catch { safeExit(0); }

  const toolName = resolveToolName(input);
  if (!toolName.startsWith('mcp__')) safeExit(0);

  const parsed = parseMcpToolName(toolName);
  if (!parsed) safeExit(0);

  const resolvedAgent = readAgentFromInput(input);
  const agentName = resolvedAgent || 'main';
  const toolInput = input ? input.tool_input : null;

  if (!resolvedAgent) warnAgentUnknownOnce();

  // Allowlist check
  const allowlist = getAllowlist(agentName);
  if (allowlist !== null && !allowlist.includes(parsed.server)) {
    appendAudit(agentName, parsed, toolInput, { blocked: true, reason: 'allowlist_violation' });
    process.stderr.write(
      `[mcp-call-gate] BLOCKED: agent="${agentName}" not in allowlist for MCP "${parsed.server}"\n` +
      `  declared allowlist: [${allowlist.join(', ') || 'empty'}]\n` +
      `  edit archon-os/agents/${agentName}.md frontmatter mcp_servers: to allow\n`
    );
    safeExit(2);
  }

  // Destructive SQL to a database server — before the rate limit, so a refused
  // call is not counted.
  if (isDbServer(parsed.server) && process.env.ARCHON_DB_ALLOW_DESTRUCTIVE !== '1') {
    const stmt = findDestructiveSql(toolInput);
    if (stmt) {
      appendAudit(agentName, parsed, toolInput, { blocked: true, reason: 'destructive_op_blocked' });
      process.stderr.write(
        `[mcp-call-gate] BLOCKED: destructive SQL to database MCP "${parsed.server}"\n` +
        `  statement: ${stmt.slice(0, 200)}\n` +
        `  DROP / TRUNCATE / ALTER … DROP / DELETE without WHERE are refused.\n` +
        `  If you really mean it, re-run with ARCHON_DB_ALLOW_DESTRUCTIVE=1 in the environment.\n`
      );
      safeExit(2);
    }
  }

  // Rate limit check — only for servers the plugin configures a limit for.
  const limits = getRateLimits(parsed.server);
  if (limits) {
    const now = Date.now();
    // The payload's session_id is the real session; the shared helper (pinned
    // id or parent pid) only covers a payload that arrives without one.
    const sessionId = String((input && input.session_id) || resolveSessionId() || 'unknown');
    const counters = normalizeCounters(readCounterFile()[sessionId], now, SESSION_WINDOW_MS);
    const { next, usage, blocked } = planCall(counters.per_server[parsed.server], limits, now);

    if (blocked) {
      appendAudit(agentName, parsed, toolInput, { blocked: true, reason: 'rate_limit_hard' });
      process.stderr.write(
        `[mcp-call-gate] BLOCKED: rate limit hit for "${parsed.server}"\n` +
        `  per-minute: ${next.last_minute.length}/${limits.max_calls_per_minute}\n` +
        `  per-session: ${next.session}/${limits.max_calls_per_session}\n` +
        `  to override: /archon-os:mcp reset-limits --mcp ${parsed.server}\n`
      );
      safeExit(2);
    }

    counters.per_server[parsed.server] = next;
    saveSessionCounters(sessionId, counters, now);

    if (usage >= SOFT_WARN_LIMIT) {
      process.stderr.write(
        `[mcp-call-gate] WARN: ${Math.round(usage * 100)}% of rate limit for "${parsed.server}" — slow down\n`
      );
    }
  }

  appendAudit(agentName, parsed, toolInput, { blocked: false });
  safeExit(0);
}

if (require.main === module) main();

module.exports = {
  parseMcpToolName,
  resolveToolName,
  resolveAgent,
  normalizeCounters,
  computeUsage,
  pickRateLimits,
  planCall,
  sanitizeForAudit,
  isDbServer,
  findDestructiveSql,
  UNSANITIZED_PLACEHOLDER,
  SESSION_WINDOW_MS,
};
