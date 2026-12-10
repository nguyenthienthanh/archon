# Rule: DB Access Policy (Agent Tier)

**Priority:** Critical
**Tier:** Agent (loaded only when an agent with DB MCP capability activates)
**Applies To:** any agent or session calling a database MCP server (`mcp__*postgres*__*`, `mcp__*supabase*__*`, …)

---

## Core Principle

**Database MCP servers are external systems with destructive blast radius.** This
rule states what the code enforces — `hooks/mcp-call-gate.cjs` — and, just as
plainly, what it does not.

---

## What is enforced

### 1. Destructive SQL is refused (hook, exit 2)

When the server name looks like a database — it contains `postgres`, `mysql`,
`mariadb`, `sqlite`, `supabase`, `neon`, `planetscale`, `cockroach`, `mssql`,
`sqlserver`, `duckdb`, `turso`, `libsql`, `oracle`, `redshift`, `snowflake`,
`bigquery`, or is `pg` as its own word — every string in the call's arguments is
checked. Comments (`-- …`, `/* … */`) are stripped, the text is split on `;`,
and a statement is refused when it is:

```toon
destructive_blocked[4]{statement,why}:
  "DROP …","irreversible structure loss (table, database, schema, index, view …)"
  "TRUNCATE …","irreversible data loss"
  "ALTER … DROP …","irreversible column / constraint loss"
  "DELETE FROM … with no WHERE after it","full-table wipe"
```

A refused call exits 2, is not counted against the rate limit, and is written to
the audit log with `BLOCKED: true, reason: "destructive_op_blocked"` (the reason
`mcp-security-auditor` and `/archon-os:mcp audit` report on).

**Override:** `ARCHON_DB_ALLOW_DESTRUCTIVE=1` in the environment lets such calls
through for that session. Pair it with a backup and a rollback plan; unset it
afterwards.

### 2. Who may call a DB server — the generic MCP allowlist

There is no DB-specific allowlist. The per-agent `mcp_servers:` frontmatter
(`rules/agent/mcp-security-policy.md`) decides, as for every MCP server:

- `architect` lists `postgres` and `redis` → allowed.
- `frontend`, `tester`, `devops` declare lists without them → denied.
- An agent that declares no `mcp_servers:`, and the main session, may call any
  server.

### 3. Rate limits

`postgres` and `redis` have caps in `plugin.json#mcp_rate_limits`; other
database servers are not rate-limited.

## What is NOT enforced (do it yourself)

- **Writes are not gated.** `INSERT`, `UPDATE`, scoped `DELETE … WHERE …`,
  `CREATE`, `GRANT`, `REVOKE`, `CREATE USER/ROLE` all pass. There is no
  read-only mode and no `--allow-write` flag.
- **Only SQL text is inspected.** A server method that drops a table from a
  structured argument (e.g. `drop_table {name: "users"}`) carries no SQL string
  and is not caught. Redis commands (`FLUSHALL`, `DEL`) are not inspected.
- **Matching is lexical.** A `;` inside a string literal can split a statement
  early (fail-closed: it may refuse a harmless call, it does not let a
  destructive one through on that account).

## Connection string discipline

- **MUST come from the environment** — `POSTGRES_CONNECTION_STRING`, `REDIS_URL`
- **NEVER** in MCP method input args; if one is passed, the audit log redacts
  secret-named keys and token-shaped values (`sanitizeForAudit` in the gate)

## Anti-patterns

- **Hardcoding connection strings** — always env-var
- **Leaving `ARCHON_DB_ALLOW_DESTRUCTIVE=1` exported** — set it for the one operation
- **Granting DB servers to frontend/mobile/scanner agents** — they have no legitimate DB use case

## Tie-Ins

- **Hook:** `hooks/mcp-call-gate.cjs` — the enforcer (`isDbServer`, `findDestructiveSql`)
- **Tests:** `mcp-call-gate-db.test.cjs` in the dev repo's top-level test folder (not shipped with the plugin)
- **Sibling rule:** `rules/agent/mcp-security-policy.md` — allowlist + audit + rate limits for every MCP server
- **Skill:** `mcp-security-auditor` — read-side companion (reads the audit log)
- **MCPs:** database servers are not bundled in `.mcp.json`; this policy applies the moment a project adds one per `docs/operations/MCP_GUIDE.md § Optional Servers`
