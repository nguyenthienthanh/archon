'use strict';

/**
 * redact.cjs — the one credential redaction used before anything a hook
 * received is written to disk.
 *
 *   sanitizeForAudit(toolInput)  tool arguments → object safe for an audit log
 *                                (mcp-call-gate). A secret-shaped string value
 *                                is replaced whole; a value under a secret-
 *                                named key is replaced whatever it looks like.
 *   redactText(text)             free text (a command line, an error message)
 *                                → the same text with each credential replaced
 *                                in place (compact-handoff "Tried and failed").
 *
 * Both read the same two tables below, so a pattern added here covers both.
 * Redact BEFORE truncating: a cut can keep the first half of a secret while
 * removing the part the pattern needs to recognise it.
 */

const REDACTED = '[REDACTED]';
const UNSANITIZED_PLACEHOLDER = '[unsanitized-dropped]';
const MAX_AUDIT_STRING = 1024;
const MAX_AUDIT_DEPTH = 32;

// Key names that hold a credential (object keys, header names, flag names).
const SECRET_KEY_SOURCE = 'authorization|x-api-key|token|secret|password|passwd|api[-_]?key|bearer';
const SECRET_KEY_RE = new RegExp(SECRET_KEY_SOURCE, 'i');
// Values that are a credential whatever key they sit under.
const SECRET_VALUE_RES = [
  /^Bearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{32,}|sk-ant-[A-Za-z0-9_-]{40,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}/,
];

function redactValue(value, depth) {
  if (typeof value === 'string') {
    // Secrets first, length second: truncating first would keep a credential
    // that happens to sit in the first kilobyte of a long string.
    if (SECRET_VALUE_RES.some((re) => re.test(value))) return REDACTED;
    return value.length > MAX_AUDIT_STRING ? `${value.slice(0, MAX_AUDIT_STRING - 3)}...` : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_AUDIT_DEPTH) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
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

// `Authorization: token X`, `--password=X`, `api_key: "X"`, `Bearer X`: the
// value after a secret-named key and a `:` / `=` (or after `Bearer `), up to
// the next quote, space or separator. A scheme word between them is kept. The
// separator is required so prose (`token-tracker`, `max_tokens`) is left alone.
const KEYED_SECRET_RE = new RegExp(
  `((?:${SECRET_KEY_SOURCE})["']?\\s*[:=]\\s*["']?(?:(?:token|bearer|basic)\\s+)?|\\bbearer\\s+)([^\\s"',;&|]{4,})`,
  'gi',
);
const GLOBAL_VALUE_RES = SECRET_VALUE_RES.map((re) => new RegExp(re.source.replace(/^\^/, ''), 'g'));

/** Free text with every credential it recognises replaced by [REDACTED]. */
function redactText(text) {
  let out = String(text == null ? '' : text);
  for (const re of GLOBAL_VALUE_RES) out = out.replace(re, REDACTED);
  return out.replace(KEYED_SECRET_RE, (m, head, value) => (value === REDACTED ? m : `${head}${REDACTED}`));
}

module.exports = {
  sanitizeForAudit,
  redactText,
  REDACTED,
  UNSANITIZED_PLACEHOLDER,
  MAX_AUDIT_DEPTH,
};
