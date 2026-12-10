/**
 * mcp-call-gate.cjs — destructive SQL to database MCP servers.
 *
 * rules/agent/db-access-policy.md said destructive SQL was blocked; no code did
 * it. The gate now refuses, for a server whose name looks like a database
 * (postgres, mysql, sqlite, supabase, ...), any statement that is a DROP, a
 * TRUNCATE, an ALTER ... DROP, or a DELETE without WHERE — unless
 * ARCHON_DB_ALLOW_DESTRUCTIVE=1. A refusal is audited with
 * reason "destructive_op_blocked", the string mcp-security-auditor reads.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '../../archon-os/hooks/mcp-call-gate.cjs');
const { isDbServer, findDestructiveSql } = require(HOOK);

jest.setTimeout(60000);

describe('isDbServer', () => {
  it.each(['postgres', 'postgresql', 'mysql', 'mariadb', 'sqlite', 'supabase', 'neon',
    'planetscale', 'cockroachdb', 'mssql', 'sqlserver', 'duckdb', 'turso', 'my_postgres', 'pg'])(
    '%s is a database server', (s) => expect(isDbServer(s)).toBe(true));

  it.each(['context7', 'playwright', 'figma', 'slack', 'firebase', 'vitest', 'claude-in-chrome', 'upgrade'])(
    '%s is not', (s) => expect(isDbServer(s)).toBe(false));
});

describe('findDestructiveSql', () => {
  it.each([
    ['DROP TABLE users'],
    ['drop   database prod'],
    ['DROP INDEX idx_a'],
    ['TRUNCATE TABLE logs'],
    ['truncate logs'],
    ['DELETE FROM users'],
    ['DELETE FROM users;'],
    ['delete from users -- WHERE id = 1'],
    ['ALTER TABLE users DROP COLUMN email'],
    ['SELECT 1; DROP TABLE users'],
    ['/* harmless */ DROP TABLE users'],
    ['WITH old AS (SELECT id FROM t) DELETE FROM t'],
  ])('flags %j', (sql) => {
    expect(findDestructiveSql({ sql })).not.toBeNull();
  });

  it.each([
    ['SELECT * FROM users'],
    ['DELETE FROM users WHERE id = 1'],
    ['UPDATE users SET name = \'x\' WHERE id = 2'],
    ['INSERT INTO t VALUES (1)'],
    ["SELECT 'DROP TABLE users' AS note"],
    ['ALTER TABLE users ADD COLUMN email text'],
    ['CREATE TABLE t (id int)'],
  ])('passes %j', (sql) => {
    expect(findDestructiveSql({ sql })).toBeNull();
  });

  it('looks at every string in the arguments, whatever the key or depth', () => {
    expect(findDestructiveSql({ query: 'DROP TABLE a' })).not.toBeNull();
    expect(findDestructiveSql({ params: { statements: ['SELECT 1', 'TRUNCATE b'] } })).not.toBeNull();
    expect(findDestructiveSql('DROP TABLE a')).not.toBeNull();
    expect(findDestructiveSql({ q: 1, ok: true })).toBeNull();
    expect(findDestructiveSql(null)).toBeNull();
  });

  it('returns the offending statement', () => {
    expect(findDestructiveSql({ sql: 'SELECT 1; drop table users' })).toMatch(/drop table users/i);
  });

  // Review of PR #86: comments were stripped before strings, so a comment
  // marker inside a string literal swallowed the real statement after it.
  it.each([
    ["SELECT '--'; DROP TABLE users"],
    ["SELECT '/*'; DROP TABLE users; SELECT '*/'"],
    ["DELETE FROM users RETURNING 'WHERE'"],
    ['DELETE FROM users WHERE"x"=1 OR 1=1; DELETE users'],
    ['DELETE users'],
    ['delete LOW_PRIORITY from users'],
    ['DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id'],
    ['DELETE FROM users RETURNING (SELECT 1 FROM x WHERE true)'],
    ["DO $$ BEGIN EXECUTE 'DROP TABLE t'; END $$"],
    ['DO $body$ BEGIN DROP TABLE t; END $body$'],
    ["EXECUTE 'DROP TABLE ' || quote_ident(t)"],
    ["EXEC('TRUNCATE TABLE logs')"],
    ["SELECT 1 -- it's a note\n; DROP TABLE users"],
    ["SELECT \"--\"; DROP TABLE users"],
  ])('flags quote/comment bypass %j', (sql) => {
    expect(findDestructiveSql({ sql })).not.toBeNull();
  });

  it.each([
    // A dollar-quoted body is scanned as code (it is usually a DO / function
    // body that runs), so `SELECT $$DROP …$$` is a false positive we accept.
    ["SELECT '--; DROP TABLE users' AS note"],
    ["DELETE FROM users WHERE name = 'it''s; DROP'"],
    ['CREATE TABLE c (p int REFERENCES p(id) ON DELETE CASCADE)'],
    ['GRANT DELETE ON users TO app'],
    ['DELETE FROM t WHERE id IN (SELECT id FROM s)'],
    ['SELECT $1::int'],
  ])('still passes %j', (sql) => {
    expect(findDestructiveSql({ sql })).toBeNull();
  });

  it('fails closed on a payload nested deeper than the scan limit', () => {
    let v = 'DROP TABLE users';
    for (let i = 0; i < 40; i++) v = { n: v };
    expect(findDestructiveSql(v)).not.toBeNull();
    let harmless = 'SELECT 1';
    for (let i = 0; i < 40; i++) harmless = { n: harmless };
    expect(findDestructiveSql(harmless)).not.toBeNull();
  });
});

describe('isDbServer — generic database names', () => {
  it.each(['database', 'my-database', 'db', 'my_db', 'db-prod', 'dbhub', 'cloudflare_d1', 'd1',
    'clickhouse', 'mongodb', 'mongo'])('%s is a database server', (s) => expect(isDbServer(s)).toBe(true));
  it.each(['dbx', 'adobe', 'd10', 'feedback', 'sandbox'])('%s is not', (s) => expect(isDbServer(s)).toBe(false));
});

describe('mcp-call-gate — destructive SQL, end to end', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-mcp-db-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function call(toolName, toolInput, env = {}) {
    return spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: toolName, session_id: 'sess-db', tool_input: toolInput }),
      env: {
        ...process.env,
        ARCHON_PROJECT_ROOT: root,
        ARCHON_SECURITY_DIR: path.join(root, 'sec'),
        ARCHON_MCP_AUDIT_DISABLED: '',
        ARCHON_DB_ALLOW_DESTRUCTIVE: '',
        ...env,
      },
      encoding: 'utf8',
    });
  }
  const audit = () => fs.readFileSync(path.join(root, 'sec', 'mcp-audit.jsonl'), 'utf8')
    .trim().split('\n').map(l => JSON.parse(l));

  it('blocks DROP TABLE to a postgres server and audits destructive_op_blocked', () => {
    const r = call('mcp__postgres__query', { sql: 'DROP TABLE users' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/destructive/i);
    expect(r.stderr).toMatch(/ARCHON_DB_ALLOW_DESTRUCTIVE=1/);
    const [entry] = audit();
    expect(entry).toMatchObject({ mcp: 'postgres', BLOCKED: true, reason: 'destructive_op_blocked' });
  });

  it('blocks a plugin-prefixed supabase execute_sql DELETE without WHERE', () => {
    const r = call('mcp__plugin_supabase_supabase__execute_sql', { project_id: 'p', query: 'DELETE FROM orders' });
    expect(r.status).toBe(2);
    expect(audit()[0].reason).toBe('destructive_op_blocked');
  });

  it('lets the same call through with ARCHON_DB_ALLOW_DESTRUCTIVE=1', () => {
    const r = call('mcp__postgres__query', { sql: 'DROP TABLE users' }, { ARCHON_DB_ALLOW_DESTRUCTIVE: '1' });
    expect(r.status).toBe(0);
    expect(audit()[0]).toMatchObject({ BLOCKED: false });
  });

  it('lets reads and scoped deletes through', () => {
    expect(call('mcp__postgres__query', { sql: 'SELECT * FROM users' }).status).toBe(0);
    expect(call('mcp__mysql__query', { sql: 'DELETE FROM users WHERE id = 3' }).status).toBe(0);
  });

  it('ignores destructive-looking text sent to a non-database server', () => {
    expect(call('mcp__slack__slack_post_message', { text: 'DROP TABLE users' }).status).toBe(0);
  });

  it('a refused call is not counted against the rate limit', () => {
    call('mcp__postgres__query', { sql: 'DROP TABLE users' });
    const file = path.join(root, '.claude', 'logs', '.mcp-rate-counter.json');
    const sessions = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).sessions : {};
    expect(sessions['sess-db']).toBeUndefined();
  });
});
