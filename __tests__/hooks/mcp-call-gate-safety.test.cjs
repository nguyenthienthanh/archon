/**
 * Safety regressions for archon-os/hooks/mcp-call-gate.cjs, driven through the
 * real hook process (stdin payload in, exit code + files out):
 *
 *   1. Rate limits apply only to servers the plugin configures, are counted per
 *      session, and a blocked call does not extend its own block.
 *   2. The audit log never receives raw tool arguments, whatever happens to the
 *      redaction step.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '../../archon-os/hooks/mcp-call-gate.cjs');
const { sanitizeForAudit, UNSANITIZED_PLACEHOLDER, pickRateLimits, planCall } = require(HOOK);

jest.setTimeout(60000);

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-mcp-gate-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function call(toolName, sessionId, { toolInput = { q: 'x' }, env = {} } = {}) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: toolName, session_id: sessionId, tool_input: toolInput }),
    env: {
      ...process.env,
      ARCHON_PROJECT_ROOT: root,
      ARCHON_SECURITY_DIR: path.join(root, 'sec'),
      ...env,
    },
    encoding: 'utf8',
  });
}

const counters = () => JSON.parse(
  fs.readFileSync(path.join(root, '.claude', 'logs', '.mcp-rate-counter.json'), 'utf8'));
const auditText = () => fs.readFileSync(path.join(root, 'sec', 'mcp-audit.jsonl'), 'utf8');

// Token-shaped fixtures are assembled at runtime so no credential-looking
// literal sits in the repository for secret scanners to trip over.
const FAKE_AWS_ID = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
const FAKE_GH_TOKEN = ['gh', 'p_', 'a'.repeat(36)].join('');
const FAKE_SLACK_TOKEN = ['xo', 'xb-', '1'.repeat(12)].join('');

describe('mcp-call-gate — rate limit scope', () => {
  it('never rate-limits a server the plugin has no mcp_rate_limits entry for', () => {
    // 30 calls/minute used to be applied to every mcp__* server through the
    // config `default` entry, so call 30 to someone else's server got exit 2.
    for (let i = 1; i <= 32; i++) {
      const r = call('mcp__claude-in-chrome__computer', 'sess-a', {
        env: { ARCHON_MCP_AUDIT_DISABLED: 'true' },
      });
      expect({ i, status: r.status }).toEqual({ i, status: 0 });
    }
  });

  it('counts per session and does not count blocked calls', () => {
    const env = { ARCHON_MCP_AUDIT_DISABLED: 'true' };
    // context7: max_calls_per_minute 30 → the 30th call in a minute is blocked.
    for (let i = 1; i <= 29; i++) {
      expect(call('mcp__context7__query-docs', 'sess-a', { env }).status).toBe(0);
    }
    for (let i = 0; i < 3; i++) {
      expect(call('mcp__context7__query-docs', 'sess-a', { env }).status).toBe(2);
    }

    // Another session in the same project has its own budget.
    expect(call('mcp__context7__query-docs', 'sess-b', { env }).status).toBe(0);

    const c = counters();
    // The three refused calls left no trace: retrying does not prolong the block.
    expect(c.sessions['sess-a'].per_server.context7.session).toBe(29);
    expect(c.sessions['sess-a'].per_server.context7.last_minute).toHaveLength(29);
    expect(c.sessions['sess-b'].per_server.context7.session).toBe(1);
  });
});

describe('mcp-call-gate — pickRateLimits / planCall', () => {
  const cfg = {
    figma: { max_calls_per_minute: 2, max_calls_per_session: 100 },
    default: { max_calls_per_minute: 30, max_calls_per_session: 200 },
    broken: { max_calls_per_minute: 0 },
  };

  // The gate never reads a `default` entry (only configured servers are
  // limited), so plugin.json must not carry one that looks like it applies.
  it('plugin.json#mcp_rate_limits has no unused `default` entry', () => {
    const pj = JSON.parse(fs.readFileSync(path.join(__dirname, '../../archon-os/.claude-plugin/plugin.json'), 'utf8'));
    expect(Object.keys(pj.mcp_rate_limits)).not.toContain('default');
  });

  it('returns only an own, well-formed entry — never the default', () => {
    expect(pickRateLimits(cfg, 'figma')).toBe(cfg.figma);
    expect(pickRateLimits(cfg, 'claude-in-chrome')).toBeNull();
    expect(pickRateLimits(cfg, 'default')).toBeNull();
    expect(pickRateLimits(cfg, 'constructor')).toBeNull();
    expect(pickRateLimits(cfg, 'broken')).toBeNull();
    expect(pickRateLimits(undefined, 'figma')).toBeNull();
  });

  it('plans the next counter without mutating the current one', () => {
    const now = 1_000_000_000_000;
    const current = { session: 1, last_minute: [now - 61000, now - 10] };
    const plan = planCall(current, { max_calls_per_minute: 3, max_calls_per_session: 100 }, now);
    expect(plan.blocked).toBe(false);
    expect(plan.next).toEqual({ session: 2, last_minute: [now - 10, now] });
    expect(current).toEqual({ session: 1, last_minute: [now - 61000, now - 10] });
    expect(planCall(plan.next, cfg.figma, now).blocked).toBe(true);
    expect(planCall(undefined, cfg.figma, now).next.session).toBe(1);
  });
});

describe('mcp-call-gate — audit log never holds raw arguments', () => {
  const secret = 'sk-live-SECRET-do-not-log-me';

  it('redacts even when no shell or jq is reachable on PATH', () => {
    const r = call('mcp__claude-in-chrome__computer', 'sess-a', {
      toolInput: { api_key: secret, query: 'hello' },
      env: { PATH: path.join(root, 'empty-bin') },
    });
    expect(r.status).toBe(0);
    const log = auditText();
    expect(log).not.toContain(secret);
    expect(JSON.parse(log.trim()).input).toEqual({ api_key: '[REDACTED]', query: 'hello' });
  });

  it('writes a placeholder, not the input, when the arguments are not JSON', () => {
    const r = call('mcp__claude-in-chrome__computer', 'sess-a', {
      toolInput: `api_key=${secret}`,
    });
    expect(r.status).toBe(0);
    const log = auditText();
    expect(log).not.toContain(secret);
    expect(JSON.parse(log.trim()).input).toEqual({ _raw: UNSANITIZED_PLACEHOLDER });
  });
});

describe('mcp-call-gate — sanitizeForAudit', () => {
  it('redacts by key name, case-insensitively, at any depth', () => {
    expect(sanitizeForAudit({
      Authorization: 'Bearer abc',
      headers: { 'X-API-Key': 'k', nested: [{ password: 'p', keep: 1 }] },
      client_secret: 's',
      refreshToken: 't',
    })).toEqual({
      Authorization: '[REDACTED]',
      headers: { 'X-API-Key': '[REDACTED]', nested: [{ password: '[REDACTED]', keep: 1 }] },
      client_secret: '[REDACTED]',
      refreshToken: '[REDACTED]',
    });
  });

  it('redacts token-shaped values under innocent keys, including inside arrays', () => {
    const out = sanitizeForAudit({
      note: 'Bearer abcdefghijklmnopqrstuvwxyz',
      aws: `id ${FAKE_AWS_ID} here`,
      gh: FAKE_GH_TOKEN,
      list: [FAKE_SLACK_TOKEN, 'plain'],
    });
    expect(out).toEqual({
      note: '[REDACTED]', aws: '[REDACTED]', gh: '[REDACTED]', list: ['[REDACTED]', 'plain'],
    });
  });

  it('truncates oversized strings to 1024 characters', () => {
    const out = sanitizeForAudit({ sql: 'a'.repeat(5000) });
    expect(out.sql).toHaveLength(1024);
    expect(out.sql.endsWith('...')).toBe(true);
  });

  it('redacts a secret that sits inside an oversized string instead of keeping its head', () => {
    const out = sanitizeForAudit({ body: `${FAKE_AWS_ID} ${'a'.repeat(5000)}` });
    expect(out.body).toBe('[REDACTED]');
  });

  it('accepts a JSON string and leaves non-secret scalars alone', () => {
    expect(sanitizeForAudit('{"n":1,"ok":true,"z":null}')).toEqual({ n: 1, ok: true, z: null });
    expect(sanitizeForAudit(undefined)).toEqual({});
    expect(sanitizeForAudit(null)).toEqual({});
  });

  it('drops what it cannot sanitize', () => {
    expect(sanitizeForAudit('not json sk-live-SECRET')).toEqual({ _raw: UNSANITIZED_PLACEHOLDER });
    // Pathological nesting is cut off instead of recursing without bound.
    const cyclic = {}; cyclic.self = cyclic;
    const out = JSON.stringify(sanitizeForAudit(cyclic));
    expect(out).toContain('[TRUNCATED]');
    expect(out.length).toBeLessThan(2000);
  });
});
