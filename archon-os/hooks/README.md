# Archon OS Hooks System

**Purpose:** Configure Claude Code lifecycle hooks for Archon OS workflows

---

## hooks.json Structure

Archon OS uses Claude Code hooks to enhance workflow automation and safety.

### File Location
```
archon-os/hooks/hooks.json
```

Referenced in plugin.json:
```json
{
  "hooks": "./hooks/hooks.json"
}
```

---

## How hooks are launched — one process per event

Every command in `hooks.json` is a process Claude Code starts, and each `node`
start costs ~90 ms before the hook's own 0–10 ms of work. So hooks are not
registered one command each: `hooks/dispatch.cjs` runs a whole chain inside one
process, and each event launches **at most one blocking and one async process**.

| Per tool call (Pre + Post) | Processes |
|---|---|
| Edit / Write | 3 — blocking chain · `phase-checkpoint` (async) · PostToolUse chain (async) |
| Bash, Read, Grep, Glob | 2 — blocking chain · PostToolUse chain (async) |
| User prompt | 2 — one blocking, one async |

A chain member is a **spec**: `[>]name[+item,item,…]`

| Part | Meaning |
|---|---|
| `>` | merge the script's stderr into stdout (the old `2>&1`) |
| `KEY=VAL` | env for this script only |
| `@Write\|Edit` | run only when the tool matches — same syntax as a `hooks.json` matcher |
| `--flag` | an argv entry for the script |
| `&` | start it as a detached background process and do not wait |
| `?guard` | run only if the named guard says there is work (`plan-active`) |
| `:name` | a built-in of the dispatcher (`:learning`, `:project-context-reminder`) |

**Adding a hook:** add a spec to the chain of its event — do not add a new
`hooks.json` command. A hook is dispatchable if it ends with
`if (require.main === module) main()` and reads its payload through
`lib/safe-stdin.cjs` (or `lib/hook-runtime.cjs`). Each hook still fails alone
(one throwing or exiting never stops the next) and keeps its own
`ARCHON_*_DISABLED` switch. `ARCHON_DISPATCH_DISABLED=1` falls back to one
process per script. A new hook also needs a row in `hook-profiles.json`
(profiles + one-line reason); the profile and disable switches are documented in
[Environment Variables](#-environment-variables-available-in-hooks).

A hook that must stay its own `hooks.json` command is launched as
`node ".../hooks/lib/run-hook.cjs" ".../hooks/<name>.cjs" [args]`, never
`node .../<name>.cjs` directly, so the profile gate and the watchdog apply.

**One stdout per chain.** Hooks in a chain share a stdout, and Claude Code
needs it to be either plain text or ONE JSON object. The dispatcher collects
each hook's output and, when plain text and JSON (or several JSON objects)
meet, writes a single object: `systemMessage` and
`hookSpecificOutput.additionalContext` are concatenated, other keys are
first-wins. The 10,000-character cap on a hook's output is therefore shared by
the chain — which is why `compact-handoff --resume` and
`code-map-digest --session-start`, which each budget against the whole cap,
stay their own SessionStart commands.

**Still standalone, and why:** `mcp-call-gate` and `verify-claim --hook` (the
only blocking command for their matcher), `task-track-model` /
`phase-checkpoint` / `json-toon-projector` on `mcp__.*` (the only async command
for their matcher), `context-auto-refresh` (reads `process.stdin` events and
would run twice under the dispatcher) with `session-metrics` beside it on Stop.

**One background process the table does not show:** `pre-dispatch-conflict-check`
must not block, so the blocking chain starts it detached (`&`) — but only when
`.claude/plans/active.json` exists (`?plan-active`), which is the hook's own
first test. With an active plan tree, each tool call costs one more process.

**Measuring and guarding it:**

```bash
node archon-os/scripts/perf/hook-bench.cjs            # processes + median ms per event
node archon-os/scripts/perf/hook-bench.cjs --count-only
```

The `hook-fanout` jest suite (repo-level `__tests__`) reads `hooks.json` and
fails when an event exceeds its process budget.

---

## Active Hooks (45 Total)

> **v3.7.0 additions:** alpha.1: `pre-execute-load-plan-context.cjs`, `session-start-restore-active.cjs`. alpha.2: `post-execute-update-node.cjs`, `tdd-red-failure-tracker.cjs`, `tool-call-tracer.cjs`. alpha.3: `jira-auto-fetch.cjs`. alpha.4: `feature-done-trigger-archive.cjs`, `session-reset-trigger.cjs`, `json-toon-projector.cjs`. beta.1: `pre-flight-validate.cjs`. beta.2: `pre-dispatch-conflict-check.cjs`, `post-execute-conflict-rescan.cjs`, `pending-confirm-timeout.cjs`. **rc.1: `mcp-call-gate.cjs`** — PreToolUse on `mcp__.*` enforces per-agent allowlist + rate limits, writes sanitized audit to `<security-dir>/mcp-audit.jsonl` (resolved by `hooks/lib/security-dir.cjs`).
>
> **v3.7.4 follow-up:** `task-track-model.cjs` (PreToolUse `Task`) + `task-clear-model.cjs` (PostToolUse `Task`) maintain `.archon/runtime/model-stack.jsonl` so the statusline can show the per-step subagent model. Fail-open observability — see [docs/statusline-model-tracking.md](../docs/statusline-model-tracking.md).

### 0. SessionStart - Environment Injection (NEW in 1.4.0)
**When:** Once per session (startup, resume, clear, compact)

**Actions:**
- ✅ Auto-detect project type (monorepo, library, single-repo)
- ✅ Auto-detect package manager (npm, pnpm, yarn, bun, composer, poetry, go, cargo)
- ✅ Auto-detect framework (Next.js, React, Vue, Laravel, Django, etc.)
- ✅ Resolve active/suggested plans from branch matching
- ✅ Inject 20+ environment variables for agents

**Injected Environment Variables:**
```toon
env_vars[16]{var,description}:
  ARCHON_SESSION_ID,Current session identifier
  ARCHON_PROJECT_TYPE,monorepo | library | single-repo
  ARCHON_PACKAGE_MANAGER,npm | pnpm | yarn | bun | composer | etc.
  ARCHON_FRAMEWORK,nextjs | react | vue | laravel | django | etc.
  ARCHON_ACTIVE_PLAN,Explicitly active plan path
  ARCHON_SUGGESTED_PLAN,Branch-matched plan path (hint only)
  ARCHON_REPORTS_PATH,Where to save reports
  ARCHON_PLANS_PATH,Plans directory
  ARCHON_GIT_BRANCH,Current git branch
  ARCHON_NODE_VERSION,Node.js version
  ARCHON_PYTHON_VERSION,Python version (if available)
  ARCHON_PHP_VERSION,PHP version (if available)
  ARCHON_GO_VERSION,Go version (if available)
  ARCHON_OS_PLATFORM,darwin | linux | win32
  ARCHON_USER,Current username
  ARCHON_TIMEZONE,System timezone
```

**Configuration:** `.claude/.af.json` (local) or `~/.claude/.af.json` (global)

**Example Output:**
```
Session startup. Type: single-repo | PM: pnpm | Framework: nextjs | Suggested: 241223-user-auth
```

**Script:** `hooks/session-start.cjs`
**Config Utils:** `hooks/lib/config-utils.cjs`

---

### 0b. SessionStart - Firebase Cleanup (NEW in 1.16.0)
**When:** Once per session (after environment injection)

**Actions:**
- ✅ Check if Firebase is configured (firebase.json, login, or ENV vars)
- ✅ Clean up auto-created firebase-debug.log if Firebase not configured
- ✅ Prevent cluttering project with unused debug logs
- ✅ Non-blocking - silent cleanup

**Example:**
```
🧹 Cleaned up unused firebase-debug.log (Firebase not configured)
```

**Script:** `hooks/firebase-cleanup.cjs`

---

### 0c. SessionEnd - Instincts (replaces auto-learn, smart-learn, workflow-edit-learn, feedback-capture)
**When:** Once, when the session ends — not on every prompt or tool call.

**Actions:**
- Reads the user prompts added to the session transcript since the last pass
  (a byte cursor, so a resumed session never counts a correction twice)
- Turns each reusable correction ("don't add so many comments", "never use
  emojis") into one sighting of an instinct; task-specific feedback is skipped
- Prunes instincts past their TTL; promotes an instinct that several projects
  hold with high confidence to the global store
- First run in a project: imports what the retired hooks had cached, once

**Store:** `<project>/.claude/instincts/<id>.json` (project) and
`~/.claude/instincts/<id>.json` (global) — one plain-JSON lesson per file.
Every limit (confidence range and step, TTL, promotion thresholds, load cap)
is a constant at the top of `hooks/lib/instincts.cjs` — the only place it is written.

**Loaded by:** `session-start.cjs` — the most relevant instincts, capped in count and characters.

**See / edit:** `/archon learn instincts` (`scripts/learn/instincts.cjs`).

**Disable:** `ARCHON_LEARNING_DISABLED=true`.

**Script:** `hooks/instincts.cjs` · logic `hooks/lib/instincts.cjs` + `hooks/lib/correction-detector.cjs`

---

### 0d. SessionStart - Compact Resume (rewritten in 3.8.0)
**When:** Every SessionStart. Ignores `clear`.

**Actions:**
- ✅ Export `ARCHON_CLAUDE_SESSION_ID` + `ARCHON_TRANSCRIPT_PATH` to `CLAUDE_ENV_FILE` (used by the manual `--save`)
- ✅ Same session (`session_id` match; `compact` ≤6h, `resume`/`startup` ≤30min, manual handoffs no limit): read `.claude/handoffs/<name>.json` and emit `hookSpecificOutput.additionalContext` — handoff note, active run (`logs/runs/<id>/run-state.json`), the project's plan (plan tree anchor + plan docs), last 3 user prompts, uncommitted files, and how to continue
- ✅ Delete auto snapshots after injecting; manual handoffs stay
- ✅ New session: inject only an index of named handoffs (`/run resume <name>`), never another session's content

No "type continue" step: after an auto-compact Claude continues the turn with the injected context. Disable with `ARCHON_COMPACT_HANDOFF_DISABLED=true`.

**Example injected context:**
```
# 🔄 Archon OS — resume: Auth work

Handoff `auth-work` · saved 2026-09-13T10:00:00Z · resume with `/run resume auth-work`

## Active run: auth-0913
- **Task:** Implement JWT login
- **Where:** Standard · feature · phase 3
- **Agent:** tester
- **State file:** `.claude/logs/runs/auth-0913/run-state.json`

## Last user requests (oldest → newest)
- approve

## How to continue
Re-read `.claude/logs/runs/auth-0913/run-state.json` (and its deliverables) before acting, then continue the run from its current phase. Do not restart completed phases.
```

**Script:** `hooks/compact-handoff.cjs --resume`

---

### 1. PreToolUse - Scout Block (NEW in 1.4.0)
**When:** Before Bash, Read, Write, Edit, Glob, or Grep tool execution

**Actions:**
- ✅ Block scanning of node_modules, dist, build, vendor, .git
- ✅ Prevent wasteful token usage from large directory scans
- ✅ Allow build commands (npm build, yarn build)
- ✅ Custom patterns via `.afignore` file

**Blocked Directories:**
- `node_modules` - NPM packages
- `dist`, `build` - Build outputs
- `vendor` - Vendor packages
- `.git` - Git internals
- `__pycache__` - Python cache
- `.next`, `.nuxt` - Framework caches
- `coverage` - Test coverage

**Example:**
```bash
User: cat node_modules/react/package.json
Hook: ⛔ Blocked: command accesses node_modules
```

**Customization:** Add patterns to `.afignore`:
```
# .afignore
.expo
android/build
ios/Pods
```

**What is checked:** in Bash, only segments (split on `&&` / `||` / `;` / `|`) whose first word is
`cd`, `ls`, `cat`, `head`, `tail`, `find` or `grep`. So `cd repo && rm -f .git/index.lock` is allowed.

**Disable:** Set `ARCHON_SCOUT_BLOCK=false` in environment

---

### 1b. PreToolUse - Commit Attribution (NEW in 2.0.0)
**When:** Before any Bash tool execution containing `git commit`

**Actions:**
- ✅ Detect git commit commands
- ✅ Check for `Co-Authored-By:` in commit message
- ✅ Warn if AI attribution is missing
- ✅ Skip amend-only and file-based commits

**Example:**
```bash
User: git commit -m "Add login feature"
Hook: 💡 Missing AI attribution. Add to commit message:
      Co-Authored-By: Claude <noreply@anthropic.com>
```

**Script:** `hooks/commit-attribution.cjs`

---

### 2. PreToolUse - Bash Safety
**When:** Before any Bash tool execution

**Actions:**
- ✅ Block destructive commands (`rm -rf /`, `mkfs`, `dd`, fork bombs, system shutdown)
- ✅ Prevent accidental system damage
- ✅ Show warning message

**Blocked Patterns:**
- `rm -rf /` - Recursive delete from root
- `mkfs` - Format filesystem
- `dd if=` - Low-level disk operations
- `:(){` - Fork bomb
- `shutdown`, `reboot`, `halt` - System control

**Example:**
```bash
User: rm -rf / --no-preserve-root
Hook: ⚠️ Blocked: Potentially destructive command detected
```

---

### 3. PreToolUse - Project Context Reminder
**When:** Before Write or Edit tool execution — **only under `ARCHON_HOOK_PROFILE=strict`**
(it repeats on every edit, so it is opt-in)

**Actions:**
- ✅ Check if project context exists (`.claude/project-contexts/*/project-config.yaml`)
- ✅ Remind user to run `/project init` if missing
- ✅ Helps prevent generating code without conventions

**Example:**
```
💡 Reminder: Run /project init to create project context before generating code
```

Runs inside the blocking PreToolUse chain as the dispatcher built-in
`:project-context-reminder` (it was an inline bash `compgen` in `hooks.json`).
The project root is resolved the way every other hook resolves it, not from
the directory the hook happened to start in.

---

### 3b. PreToolUse - Security-Critical Warnings (NEW in 2.0.0)
**When:** Before Write or Edit to security-sensitive files

**Actions:**
- ✅ Tiered warnings based on file sensitivity level
- ✅ CRITICAL: `.env`, `credentials`, `.aws`, `.ssh`, `.pem`, `.key`
- ✅ HIGH: `auth/`, `payment/`, `crypto/`, `security/`, `jwt`, `oauth`
- ✅ MEDIUM: `config.*`, `settings.*`, `database.*`, `cors`, `csrf`

**Example:**
```
Writing: src/auth/jwt-handler.ts
Hook: 🟠 [HIGH] Security-critical code. Consider human review before merging.
      File: jwt-handler.ts

Writing: .env.production
Hook: 🔴 [CRITICAL] This file likely contains secrets. Verify it is NOT committed to git.
      File: .env.production
```

**Script:** `hooks/security-critical-warn.cjs`

---

### 3c. PreToolUse - Phase Checkpoint — OPT-IN, default OFF
**When:** Before Write or Edit, while the workflow is in phase 2, 3 or 4 (async, once per workflow phase)

**Env gate:** `ARCHON_CHECKPOINT` — default **OFF**. Unset / `""` / `0` / `false` / `off` / `no` ⇒ the hook
does nothing. Any other value turns it on. (Legacy `AF_CHECKPOINT` is honoured through `lib/env-compat.cjs`.)

**Actions (when ON):**
- ✅ Saves the working tree (every file that is not ignored, tracked or not) as a commit object under
  `refs/archon/checkpoints/pre-phase-<N>-<YYYYMMDD>T<HHMMSS>Z`
- ✅ Builds the tree in a throwaway index (`GIT_INDEX_FILE`) — your index, staged changes and
  `index.lock` are not touched
- ❌ Does **not** commit to your branch, move `HEAD`, run `git add -A` on your index, or run/bypass commit hooks

**Why opt-in:** the snapshot includes any secret file that is not in `.gitignore`. It stays in the local
object store (a plain `git push` does not send `refs/archon/*`), but it is there until the ref is deleted.

**Using a checkpoint:**
```bash
git for-each-ref refs/archon/checkpoints            # list
git diff <ref>                                      # what changed since
git restore --source=<ref> --worktree -- .          # roll the working tree back
git update-ref -d <ref>                             # discard
```

**Script:** `hooks/phase-checkpoint.cjs`

---

### 3d. PreToolUse - MCP Call Gate
**When:** Before any `mcp__*` tool call

**Actions:**
- ✅ Per-agent allowlist from agent frontmatter `mcp_servers:` (not declared ⇒ all allowed) — violation exits 2
- ✅ Destructive SQL (`DROP …`, `TRUNCATE …`, `ALTER … DROP …`, `DELETE FROM …` without `WHERE`) sent to a
  server whose name looks like a database (postgres, mysql, sqlite, supabase, …) exits 2 and is audited
  as `destructive_op_blocked`. `ARCHON_DB_ALLOW_DESTRUCTIVE=1` lets it through
- ✅ Rate limit **only** for servers named in `plugin.json#mcp_rate_limits`; other MCP servers (your own,
  other plugins') are never counted or blocked. Soft warning at 80%, block (exit 2) at 100%
- ✅ Counters are per session (stdin `session_id`) in `.claude/logs/.mcp-rate-counter.json`
  (`{ "sessions": { "<id>": … } }`); a refused call is not counted, so retrying does not prolong a block
- ✅ Audit row per call in `<security-dir>/mcp-audit.jsonl`. Arguments are redacted in-process
  (secret-named keys, bearer/API-token shapes, strings over 1024 chars); arguments that cannot be
  redacted are logged as `{"_raw":"[unsanitized-dropped]"}` — raw arguments are never written

**Disable audit only:** `ARCHON_MCP_AUDIT_DISABLED=true` (allowlist and rate limits still apply)

**Script:** `hooks/mcp-call-gate.cjs`

---

### 4. PreToolUse - Secrets Protection
**When:** Before Write or Edit to sensitive files

**Actions:**
- ✅ Detect files that may contain secrets (.env, credentials, tokens, api-keys)
- ✅ Check if file is tracked by git
- ✅ Warn user to add to .gitignore

**Example:**
```
🔒 Warning: This file may contain secrets and is tracked by git. Consider adding to .gitignore
```

---

### 5. PostToolUse - Command Logging
**When:** After any Bash command completes

**Actions:**
- ✅ Log command execution to `.claude/logs/runs/commands.log`
- ✅ Include timestamp and command
- ✅ Useful for workflow tracking and debugging

**Log Format:**
```
[2025-11-27 14:30:45] Bash: npm test
[2025-11-27 14:31:02] Bash: git status
```

---

### 6. PostToolUse - Large File Warning
**When:** After Read tool completes

**Actions:**
- ✅ Detect files over 500 lines
- ✅ Warn about context consumption
- ✅ Suggest the large-response offloading technique for chunked reading

**Example:**
```
📄 Large file (1234 lines). Consider the write-to-file/summarize-in technique (rules/core/context-economy.md) for chunked reading.
```

---

### 7. PostToolUse - Lint Auto-Fix (NEW in 1.11.1)
**When:** After Write or Edit tool completes

**Actions:**
- ✅ Detect file type and available linters
- ✅ Auto-run appropriate linter with --fix flag
- ✅ Non-blocking - reports results but doesn't fail

**Supported Linters:**
| Language | Linters |
|----------|---------|
| JS/TS/Vue | ESLint, Prettier |
| CSS/SCSS | Prettier, Stylelint |
| PHP | PHP CS Fixer, Laravel Pint |
| Python | Ruff, Black |
| Go | gofmt, goimports |
| Ruby | Rubocop |
| Rust | rustfmt |
| Dart | dart format |

**Example:**
```
User edits: src/components/Button.tsx
Hook: 🔧 Auto-fixed: eslint, prettier
```

**Disable:** Set `ARCHON_LINT_AUTOFIX=false` in environment

**Environment handed to the linter:** the fixer is the working repo's own
`node_modules/.bin` / `vendor/bin` binary — third-party code, run automatically
on every Write and Edit. It is spawned with a minimised environment
(`hooks/lib/child-env.cjs`): credential-shaped variables (`*SECRET*`,
`*TOKEN*`, `*KEY*`, `*PASSWORD*`, `*CREDENTIAL*`, `PAT`) are stripped, while
`PATH`, `HOME`, locale, `NODE_*` and the plugin's `AF_*` / `CLAUDE_*` wiring are
kept. Set `ARCHON_CHILD_ENV_UNFILTERED=true` to pass the environment through
untouched, for a toolchain that genuinely needs a credential-named variable.

**Script:** `hooks/lint-autofix.cjs`

---

### 7b. PostToolUse - Security Scan (NEW in 2.0.0)
**When:** After Write or Edit tool completes (async)

**Actions:**
- ✅ Scan file content for common vulnerability patterns
- ✅ Detect hardcoded secrets (AWS keys, GitHub tokens, private keys)
- ✅ Detect injection risks (SQL, command, XSS)
- ✅ Detect weak cryptography (MD5, SHA1, Math.random for security)
- ✅ Non-blocking - reports findings as warnings
- ✅ No external tools required (regex-based)

**Vulnerability Categories:**
| Category | Patterns Detected |
|----------|-------------------|
| Secrets | AWS keys, GitHub tokens, API keys, private keys, hardcoded passwords |
| Injection | SQL injection (concat/template), command injection (exec) |
| XSS | innerHTML, dangerouslySetInnerHTML, jQuery .html() |
| Crypto | MD5/SHA1 hashing, Math.random() for security values |

**Example:**
```
Writing: src/api/users.ts
Hook: 🟡 Security scan: 2 issue(s) in users.ts
      L23: [injection] Possible SQL injection (string concat)
      L45: [crypto] Math.random() for security-sensitive value
```

**Script:** `hooks/security-scan.cjs`

---

### 7c. PostToolUse - Auto Test Runner (NEW in 2.0.0)
**When:** After Write or Edit during TDD phases (2, 3, 4) - async

**Actions:**
- ✅ Auto-detect test runner from project config
- ✅ Run tests after implementation changes
- ✅ Only activates during TDD workflow phases
- ✅ Non-blocking with 30s timeout

**Supported Test Runners:**
| Project | Detection | Command |
|---------|-----------|---------|
| Vitest | devDependencies or test script | `npx vitest run` |
| Jest | devDependencies or test script | `npx jest --passWithNoTests` |
| npm test | package.json scripts.test | `npm test` |
| Pytest | pyproject.toml | `python -m pytest -x -q` |
| Go | go.mod | `go test ./...` |
| Cargo | Cargo.toml | `cargo test` |
| PHPUnit | phpunit.xml | `php vendor/bin/phpunit` |
| Laravel | artisan | `php artisan test` |

**Example:**
```
Writing: src/services/auth.ts (Phase 3)
Hook: ✅ Auto-test (vitest): Tests: 23 passed | Duration: 1.2s
```

**Script:** `hooks/auto-test-runner.cjs`

---

### 7d. PostToolUse - Token Tracker (NEW in 2.0.0)
**When:** After any tool execution (async)

**Actions:**
- ✅ Estimate cumulative token usage per session
- ✅ Track tool calls and file sizes
- ✅ Warn at 50%, 70%, 85% of 200K context limit (`ARCHON_TOKEN_BUDGET`)
- ✅ Warn when the same call (tool + normalized input; `description` and
  whitespace ignored) repeats 5 times in a row — once per call per session
- ✅ Warn when the session has modified more than 20 distinct files (Write /
  Edit / MultiEdit / NotebookEdit) — once per session
- ✅ Persist tracking across tool calls via cache file

Warnings reach the model as `hookSpecificOutput.additionalContext`; with
nothing to report the hook prints nothing. **No cost (USD) milestones:** no hook
payload carries cost or real token usage, so the token milestones above (a
per-tool estimate) stand in for them.

**Thresholds:**
| Usage | Level | Action |
|-------|-------|--------|
| 50% (~100K) | 🟡 MODERATE | Stay focused |
| 70% (~140K) | 🟠 HIGH | Consider /compact |
| 85% (~170K) | 🔴 CRITICAL | Recommend handoff |

**Example:**
```
🟠 Approx token usage: ~145K / 200K (~72%, heuristic) [HIGH] Consider /compact with focus instructions
⚠️ Loop check: the same Bash call 5 times in a row with identical input. …
```

**Cache:** `.claude/cache/token-tracker-<session>.jsonl` (append-only, one per session; pruned after 24h)
**Script:** `hooks/token-tracker.cjs`

---


### 8. UserPromptSubmit - Prompt Reminder
**When:** Every user prompt submission

**Actions:**
- ✅ Inject TDD reminder for code-related tasks
- ✅ Show approval gate reminder for relevant phases
- ✅ Security reminder for sensitive operations (auth, password, token)

**Example:**
```
💡 🧪 TDD: Write tests first | 🔒 Security: Review before commit
```

**Channel:** the reminder is for the model, so it is emitted as
`hookSpecificOutput.additionalContext` (stderr with exit 0 reaches nobody).
`thinking-boost.cjs` shares the chain and the channel; the dispatcher joins
both into one JSON object.

**Script:** `hooks/prompt-reminder.cjs`

---

### 8b. UserPromptSubmit - Scope Drift Detection (NEW in 2.0.0)
**When:** Every user prompt submission (async)

**Actions:**
- ✅ Compare user prompt keywords against initial workflow task
- ✅ Detect feature-trigger phrases ("also add", "can you also", "new feature")
- ✅ Calculate keyword overlap with original task scope
- ✅ Warn when scope diverges significantly
- ✅ Skip workflow commands and short prompts

**Detection Logic:**
- Extracts keywords from current prompt and original task
- Checks for feature-trigger phrases indicating new scope
- Warns when: feature trigger detected AND keyword overlap < 20%

**Example:**
```
Workflow task: "Add user login with email/password"
User: "Can you also add a shopping cart and checkout flow?"
Hook: 🔀 Scope drift detected: This looks like a new feature outside the current workflow.
      Current task: "Add user login with email/password"
      Consider starting a separate workflow for better focus and token efficiency.
```

**Script:** `hooks/scope-drift.cjs`

> **Note (prompt source):** `prompt-reminder.cjs` and `scope-drift.cjs` read the
> user prompt via `lib/safe-stdin.cjs#readPromptFromStdin()` (stdin JSON first,
> `CLAUDE_USER_PROMPT` as TTY fallback). Earlier revisions read the env var
> alone, which Claude Code does not set in production — so the prompt was always
> empty and neither hook fired. Keep new UserPromptSubmit hooks on the shared
> `safe-stdin` helper.

---

### 8c. UserPromptSubmit - Plan Escalation Check (NEW in 3.8.0)
**When:** Every user prompt submission (async)

**Actions:**
- ✅ Score the prompt against the 8-signal escalation rubric in
  `rules/workflow/run-plan-bridge.md` (multi_feature, multi_week,
  shipping_scope, scale_words, cross_session, user_explicit, word_count,
  scope_verbs)
- ✅ When the summed weight ≥ 3 AND no plan tree exists, nudge Claude to offer
  the user the `plan` / `deep` / `details` choice before implementing
- ✅ Skip when a plan tree is already active, on slash commands, on override
  prefixes (`task:` / `project:` / `must do:` / `just do:` / `exactly:`), or
  when `ARCHON_RUN_PLAN_BRIDGE_DISABLED` / `ARCHON_ESCALATION_DISABLED` is set

**Why:** The escalation heuristic used to live only in run-orchestrator Step 0
(model-read markdown). This hook enforces it deterministically so project-scope
work surfaces the planning choice even when `/run` isn't typed.

**Example:**
```
User: "rewrite the whole auth system and migrate from Auth0 to Cognito, rollout v2.0"
Hook: plan-escalation: task scores 4 (≥3) on the escalation rubric —
      signals: shipping_scope, scope_verbs. No active plan tree.
```

**Script:** `hooks/plan-escalation-check.cjs`

---


### 9b. UserPromptSubmit - Prompt Logger (NEW in 3.1.0)
**When:** Every user prompt submission (async)

**Actions:**
- Log user prompts with metadata (timestamp, word count, intent, complexity)
- Detect intent (question, command, task, debug, feedback, chat)
- Track commands/skills referenced in prompts
- Detect complexity signals (multi-file, architecture, security, performance)
- Store to `.claude/metrics/prompts/{date}.jsonl` (one line per prompt)
- Auto-cleanup logs older than 30 days

**Example:**
```
User: "Implement JWT authentication for the API"
→ Logged: {intent: "implement", words: 7, complexity: ["security"], agent: "lead"}
```

**Storage:** `.claude/metrics/prompts/{date}.jsonl`
**Retention:** 30 days (auto-cleaned)
**Disable:** Set `ARCHON_PROMPT_LOGGING=false` in environment

**Script:** `hooks/prompt-logger.cjs`

---

### 10. SubagentStart - Context Injection
**When:** Any subagent starts

**Actions:**
- ✅ Inject current workflow phase
- ✅ Inject active plan path
- ✅ Show pending approvals
- ✅ Pass project context to subagents

**Example:**
```
--- Archon OS Context ---
📍 Phase: 3
📋 Plan: plans/241223-user-profile
📦 Project: my-app
🤖 Agents: backend-nodejs, tester
-------------------------
```

**Script:** `hooks/subagent-init.cjs`
**Session State:** `hooks/lib/config-utils.cjs` (`readSessionState` / `getSessionTempPath`)

---

### 10b. TeammateIdle - Idle Teammate Handler (NEW in 2.0.0)
**When:** A teammate has no remaining tasks (Agent Teams mode only)

**Actions:**
- ✅ Check for unclaimed tasks matching teammate's specialization
- ✅ Assign cross-review work from completed phases
- ✅ Check pending quality gates needing validation
- ✅ Exit 2 = keep alive (assign work), Exit 0 = let exit

**Agent Teams Required:** Only fires when `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`

**Script:** `hooks/teammate-idle.cjs`

---

### 10c. TaskCompleted - Task Completion Validator (NEW in 2.0.0)
**When:** A teammate marks a task as done (Agent Teams mode only)

**Actions:**
- ✅ Validate TDD phase test references
- ✅ Check approval gate status
- ✅ Exit 2 = reject (needs revision), Exit 0 = accept

**Agent Teams Required:** Only fires when `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`

**Script:** `hooks/task-completed.cjs`

---

### 11. Stop / PreCompact - Compact Handoff Save (rewritten in 3.8.0)
**When:**
- **PreCompact** (`--pre-compact`, trigger `manual` or `auto`) → always saves
- **Stop** → saves when context usage ≥ `ARCHON_HANDOFF_THRESHOLD` (default 70). Usage comes from `.claude/cache/context-usage.json`, written by `scripts/statusline.sh` (hooks never receive `used_percentage`). Without statusline data it saves only while a run is open.
- **Stop, token-based /compact suggestion** (ported from ECC `suggest-compact.js`) → reads the newest assistant `usage` in this session's own transcript (input + cache tokens). First at 160K tokens (80% of a 200K window), then every further 60K: saves the handoff (reason `compact-suggest`) and prints a `systemMessage` asking the user to `/compact` at the next logical boundary. `ARCHON_COMPACT_SUGGEST_TOKENS` (0 = off), `ARCHON_COMPACT_SUGGEST_INTERVAL`. State: `.claude/cache/compact-suggest.json`, keyed by session.

**Bound to the worktree:** each handoff records `worktree` (real path of the project root). One recorded in another worktree or project is never resumed, listed or shown.

**Saves** `.claude/handoffs/<name>.{json,md}`, one per session. `<name>` is the slug of the session title (`/rename` → ai title → `session-<id8>`); a same-title clash with another session gets `-<id8>`. Content: newest open run from `.claude/logs/runs/*/run-state.json` (legacy `workflow-state.json` fallback, code projects only), the project's plan (`plans/active.json` resolved from the project root + plan docs such as `ROADMAP.md`, `*_PLAN.md`, `docs/*plan*`), last 3 user prompts from `transcript_path`, `git diff --name-only HEAD`, context usage, **Tried and failed** (`--tried-failed` notes + tool calls whose result was an error, last 8) and **Not tried yet** (`--not-tried`). Both sections always render; an auto save keeps a manual handoff's notes. Non-code projects (no `.git`, no manifest) never get run/plan logs. Pruned after 14 days. Silent, non-blocking.

**CLI:** `--save [--note <text>] [--tried-failed <text>]… [--not-tried <text>]…` (manual `handoff`), `--show <name>`, `--list`.

**Script:** `hooks/compact-handoff.cjs`

---

### 11b. PreCompact - Pre-Compact State Save (NEW in 2.0.0)
**When:** Before Claude auto-compacts context

**Actions:**
- Saves workflow state and transcript summary before context compaction
- Captures current phase, task, and agent information
- Ensures continuity across compact boundaries
- Complements the Stop hook and SessionStart Compact Resume hook

**Files Saved:**
- `.claude/cache/compact-handoff.json` - Pre-compact state snapshot
- `.claude/logs/runs/[id]/run-state.json` - Full workflow state (if workflow active)

**Example:**
```
Pre-compact: Workflow state saved for compact handoff
```

**Script:** `hooks/compact-handoff.cjs --pre-compact`

---

### 14. Learning System Library (Updated in 1.16.0)
**Location:** `hooks/lib/learning.cjs`

Workflow events and session metrics (`lib/record-workflow-event.cjs`,
`session-metrics.cjs`). Lessons learned from the user's corrections are NOT
here any more: they live in the instinct store (section 0c).

**Provides:**
- ✅ **Dual-mode storage** - Supabase OR local files
- ✅ Local storage fallback when Supabase not configured
- ✅ Feedback submission functions
- ✅ Metrics tracking functions
- ✅ Pattern analysis utilities
- ✅ Auto-generated learned-rules.md file

**Storage Modes:**
| Mode | When Used | Location |
|------|-----------|----------|
| **Local** | No Supabase config | `.claude/learning/*.json` + `.claude/learning/learned-rules.md` |
| **Supabase** | SUPABASE_URL + SUPABASE_SECRET_KEY set | Cloud (cross-session, cross-machine) |

**Local Files Generated:**
- `.claude/learning/feedback.json` - All feedback entries
- `.claude/learning/patterns.json` - Learned patterns
- `.claude/learning/metrics.json` - Workflow metrics
- `.claude/learning/learned-rules.md` - Human-readable rules (**linked to main instructions**)
- `.claude/LEARNED_PATTERNS.md` - Reference link for Claude

**Key Functions:**
```javascript
isLearningEnabled()      // Returns true if learning available (local or Supabase)
isLocalMode()            // Returns true if using local storage
recordFeedback(feedback) // Store feedback (auto-routes to local or Supabase)
recordPattern(pattern)   // Store learned pattern
updateLearnedRulesMD()   // Regenerate the learned-rules.md file
```

---

### 15. Reflection Queue Library (KG-2.3) — OPT-IN, default OFF

**Location:** `hooks/lib/reflection-queue.cjs`

A durable, crash-safe on-disk queue for post-session reflections. Wired
additively into the dispatcher's `:learning` built-in (`hooks/dispatch.cjs`,
formerly `learning-dispatch.cjs`): when the gate is ON, each PostToolUse
dispatch appends a reflection payload; when OFF (the default) the enqueue call
is a silent no-op and **nothing** changes.

**Env gate:** `ARCHON_REFLECTION_QUEUE` — default **OFF**. Unset / `""` / `0` /
`false` / `off` / `no` ⇒ every export is a no-op and no file is written (zero
behaviour change). Any other value turns it on.

**Queue file:** `.claude/reflection/queue.jsonl` (append-only JSONL). One entry
per line:

```json
{ "id": "<sha256 of payload>", "ts": <epoch seconds>, "kind": "reflection", "payload": { ... }, "status": "pending" }
```

`id` is a content hash of the payload, so re-enqueueing an equal payload is
**idempotent** (dedupe on id, regardless of key order).

**Durability & crash-recovery:**
- `enqueue()` — one `fs.appendFileSync` of a single `\n`-terminated line (atomic
  for small lines): a crash mid-write leaves the whole line or nothing.
- `drain(handlerFn)` — runs the handler over each `pending` entry, marks handled
  ones `done`, then rewrites the file via **temp-file + atomic rename** (never a
  truncate-in-place). A crash before the rename leaves the original file intact.
- Recovery — a `pending` entry left by a crash (or a handler that threw / returned
  `false`) is simply re-seen and re-handled on the next drain. Idempotent by id.

**Retention:** on every rewrite the processor keeps entries that are still
`pending` **or** newer than `RETENTION_DAYS` (30), then caps the total to the
most recent `MAX_ENTRIES` (500). Done + old entries are pruned.

**API:** `enqueue(payload)`, `drain(handlerFn)`, `stats()` — all gated by the env
var and **fail-closed** (never throw into the caller; warn once per process).

**Self-test:** `node scripts/ci/validate-reflection-queue.cjs` (exits non-zero on
failure) — exercises gate-off no-op → enqueue → dedupe → drain → crash-recovery →
retention/cap → fail-closed.

---

## Hook Types

### Type: "command"
Executes bash command, uses exit code:
- **Exit 0:** Continue normally
- **Exit 1:** Warning (show stderr, continue)
- **Exit 2:** Block operation (show stderr, stop)

---

## 🎯 Benefits

**Safety:**
- ✅ Blocks destructive commands
- ✅ Prevents system damage
- ✅ Validates operations before execution

**Workflow Enhancement:**
- ✅ Auto-detects JIRA tickets and Figma links
- ✅ Reminds about project context
- ✅ Command logging for debugging

**User Experience:**
- ✅ Guided workflow (reminders at right time)
- ✅ Proactive suggestions
- ✅ Safety without interruption

---

## 📚 Environment Variables Available in Hooks

### Which hooks run, and how long they may live

The one place these switches are documented. They apply to every hook,
whether it runs inside a `dispatch.cjs` chain or is launched on its own through
`lib/run-hook.cjs` (both ask `lib/hook-flags.cjs`).

| Variable | Default | Effect |
|---|---|---|
| `ARCHON_HOOK_PROFILE` | `standard` | `minimal` · `standard` · `strict`. Which profiles each hook runs under, and why, is the table in [`hook-profiles.json`](hook-profiles.json). `minimal` keeps the gates that block or warn on unsafe actions (scout-block, pre-flight-validate, research-write-guard, security-critical-warn, security-scan, mcp-call-gate, task-completed) and compaction state (compact-handoff, post-compact). `standard` is everything that ran by default before profiles existed, minus the per-edit `/project init` nag. `strict` adds that nag (`project-context-reminder`). Unknown values mean `standard`. |
| `ARCHON_DISABLED_HOOKS` | — | Comma-separated hook ids to switch off whatever the profile (`prompt-logger,auto-test-runner`). An id is the script name without `.cjs`; dispatch built-ins drop the `:` (`learning`). Disabling a fail-closed gate (`"failClosed": true` in `hook-profiles.json`) prints one stderr line per hook invocation: `[archon] security gate "<id>" is disabled by ARCHON_DISABLED_HOOKS …`. |
| `ARCHON_PACKS` | auto | Optional packs — see [Packs](#packs-optional-domains) below. Unset or `auto` = detect from the project; `all` = every pack (the behaviour before packs); `jira,design` = exactly those; `auto,jira` = detected plus jira; `core` / `none` = core only. |
| `ARCHON_PREFLIGHT_DISABLED` | — | `true` turns off `pre-flight-validate` for the session (not recommended: secret-leak and path checks go too). Path policy: under `$HOME`, **writes** are refused to credential stores and persistence points (`HOME_PROTECTED`: shell profiles, `~/.claude/settings*.json`, `~/.claude/hooks`, launch agents, `.secrets`, `.ssh`, …); **reads** only to credential stores (`HOME_READ_PROTECTED`), so `~/.zshrc` and `~/.claude/settings.json` stay readable. Editing user-level settings is therefore blocked on purpose; for an intended edit use the single-use `/archon-os:preflight bypass <reason>` ([`commands/preflight.md`](../commands/preflight.md)) rather than this switch. Both lists live in `scripts/preflight/check-path-safety.sh` and `hooks/lib/preflight-checks.cjs` (drift-tested). |
| `ARCHON_HOOK_INPUT_MAX_BYTES` | `1048576` | Stdin cap. A larger payload (a Write of a big file) makes the hook — or the whole chain — exit 0 without output; with `HOOK_LOG_LEVEL=debug` one `stdin_oversized` record goes to stderr. Exception: when a fail-closed gate (`"failClosed": true` in `hook-profiles.json`: scout-block, pre-flight-validate, research-write-guard, mcp-call-gate) is enabled in the chain, the call is **blocked** (exit 2, reason on stderr) — a gate that could not read the input never waves it through. |
| `ARCHON_HOOK_DEADLINE_MS` | `600000` | Hard deadline after which a hook process exits 0. Independently, a hook process exits within ~2 s once the process that started it (Claude Code) is gone. |
| `ARCHON_DISPATCH_TIMEOUT_MS` | `5000` | How long a chain may keep draining async work after its hooks ran. |
| `ARCHON_DISPATCH_DISABLED` | — | `1` = one process per chain member (fallback; profiles still apply). |
| `HOOK_LOG_LEVEL` | `info` | `debug` shows the quiet exits above (oversized stdin, watchdog). |

Each hook also keeps its own `ARCHON_<NAME>_DISABLED`-style switch, listed in
its section above. `scripts/ci/validate-hook-profiles.cjs` fails when a hook in
`hooks.json` has no row in `hook-profiles.json`, or a row names no hook.

### Packs (optional domains)

A project that does not use Firebase, Jira, UI design, mobile, Playwright or
Vitest should not run their hooks or be steered to their skills. Those parts
are grouped into **packs** in ONE table, [`packs.json`](packs.json): each pack
lists its hooks, skills, agents, commands and MCP servers, and how to detect
it (`files` in the project root, `deps` in `package.json`, `env` variables,
or another active pack). Everything the table does not list is **core** and
always on. Profiles say *how strict*; packs say *which domain* — a hook runs
only when both allow it.

What "inactive" can mean is limited by what Claude Code lets a plugin do:

| Component | When its pack is inactive |
|---|---|
| hooks | skipped by `lib/hook-flags.cjs` `isHookEnabled()` — the same gate as profiles, in `dispatch.cjs` and `run-hook.cjs` |
| skills, agents, commands | still registered: Claude Code has no per-project switch for a plugin's skill or agent, and plugin skills ignore `skillOverrides`. session-start prints one `📦 Packs — not used by this project: …` line and `agent-detector` does not route to what it names |
| MCP servers | `/project init` runs `scripts/project-packs.cjs --write`, which adds `mcp__plugin_archon-os_<server>__*` to `permissions.deny` in `.claude/settings.local.json` (removes the tools from context). It removes only rules it added (recorded in `.claude/cache/packs-managed-deny.json`) and refuses symlinked targets. The server process still starts — `disabledMcpjsonServers` covers only a project's own `.mcp.json`; the per-project switch for a plugin server is the `/mcp` panel, so the script prints which servers to toggle there |

Detection reads the project root only (no recursion): in a monorepo whose
root `package.json` does not list the framework, set `ARCHON_PACKS`.
`firebase-cleanup` and `playwright-reaper` stay core on purpose: the first
removes the debug log the Firebase MCP leaves in projects *without* Firebase,
the second also reaps orphaned jest workers. A hook that runs under `minimal`
or is fail-closed can never leave core.
`scripts/ci/validate-packs.cjs` fails when a pack names something not on disk,
a component sits in two packs, or a safety gate is moved out of core.

### Provided by Claude Code

Claude Code provides these environment variables to hooks:

- `$CLAUDE_TOOL_INPUT` - Input to the tool being called
- `$CLAUDE_TOOL_OUTPUT` - Output from completed tool (PostToolUse only)
- `$CLAUDE_USER_INPUT` - User's prompt text (UserPromptSubmit only)
- `$CLAUDE_FILE_PATHS` - File paths affected by tool (if applicable)
- `$CLAUDE_NOTIFICATION` - Notification content (Notification only)

---

## 🔄 Hook Execution Flow

```
Session Start (startup/resume/clear/compact)
  ↓
[SessionStart Hook] - Auto-detect project, inject env vars
  ↓
User Input
  ↓
[UserPromptSubmit Hook] - Detect JIRA/Figma
  ↓
Claude Decides to Use Tool (e.g., Bash, Write, Edit)
  ↓
[PreToolUse Hook] - Safety checks, reminders
  ↓
Tool Execution
  ↓
[PostToolUse Hook] - Logging, warnings
  ↓
Response to User
  ↓
[PreCompact Hook] - Save workflow state before auto-compact
  ↓
[Stop Hook] - Save state + session metrics
```

---

## Hook Summary Table

```toon
hooks[28]{event,name,purpose}:
  SessionStart,Environment Injection,Auto-detect project and inject env vars (+ load learned instincts)
  SessionStart,Firebase Cleanup,Clean up firebase-debug.log if not configured
  SessionStart,Compact Resume,Restore workflow context after compact
  PreToolUse,Scout Block,Block scanning of node_modules/dist/vendor
  PreToolUse,Commit Attribution,Warn if git commit missing Co-Authored-By
  PreToolUse,Bash Safety,Block destructive system commands
  PreToolUse,Project Context,Remind to initialize project context
  PreToolUse,Security-Critical Warnings,Tiered warnings for sensitive files
  PreToolUse,Secrets Protection,Warn about secrets in tracked files
  PostToolUse,Command Logging,Log bash commands for audit
  PostToolUse,Large File Warning,Warn about context consumption
  PostToolUse,Lint Auto-Fix,Auto-run linters after file changes
  PostToolUse,Security Scan,Detect vulnerability patterns in written code
  PostToolUse,Design Conformance,Flag hardcoded colors/spacing + mixed UI libs + unguarded motion
  PostToolUse,Auto Test Runner,Auto-run tests during TDD phases
  PostToolUse,Token Tracker,Estimate and warn on token usage thresholds
  UserPromptSubmit,Prompt Reminder,TDD/security/approval reminders
  UserPromptSubmit,Scope Drift Detection,Warn when conversation scope diverges
  UserPromptSubmit,Plan Escalation Check,Nudge to /archon-os:plan when scope weight ≥ 3 and no plan tree
  UserPromptSubmit,Prompt Logger,Log prompts with metadata for usage analysis
  SubagentStart,Context Injection,Auto-inject workflow context to subagents
  TeammateIdle,Idle Teammate Handler,Assign work to idle teammates (Agent Teams)
  TaskCompleted,Task Completion Validator,Validate teammate task completion (Agent Teams)
  SessionStart,Test Pattern Extractor,Extract test conventions from recent test files
  Stop,Compact Handoff + Metrics,Auto-save workflow state + session metrics
  Stop,Context Auto-Refresh,Regenerate stale project-context snapshot (debounced; FEAT-008)
  PreCompact,Pre-Compact State Save,Save workflow state before auto-compact
  SessionEnd,Instincts,Learn lessons from this session's corrections into the instinct store
```

---

## Exit Code Standard

| Code | Meaning | Use When |
|------|---------|----------|
| `0` | Success / non-blocking | Hook ran successfully, continue normally |
| `1` | Warning | Hook detected a non-critical issue; show stderr, continue |
| `2` | Block action | Hook detected a critical issue, prevent the tool from executing |

**Convention:** Use `0` for success and early-exit (fail-open). Use `1` for soft warnings (e.g., missing attribution, security scan findings). Use `2` for hard blocks (e.g., destructive commands, scanning blocked directories, rejecting incomplete tasks).

**Current usage across hooks:**

| Hook | Exit 0 | Exit 1 | Exit 2 | Notes |
|------|--------|--------|--------|-------|
| `scout-block.cjs` | Yes | -- | Yes | Blocks node_modules/dist scanning |
| `commit-attribution.cjs` | Yes | Yes | -- | Warns on missing Co-Authored-By |
| `security-scan.cjs` | Yes | Yes | -- | Warns on vulnerability patterns |
| `security-critical-warn.cjs` | Yes | -- | -- | Warns via stderr, exits 0 |
| `scope-drift.cjs` | Yes | Yes | -- | Warns on scope divergence |
| `task-completed.cjs` | Yes | -- | Yes | Rejects incomplete tasks (Agent Teams) |
| `teammate-idle.cjs` | Yes | -- | Yes | Keeps alive with work assignment |
| All other hooks | Yes | -- | -- | Non-blocking, success-only |

---

## Measuring the blocking gates (gate-bench + gate-hit ledger)

A gate that blocks the wrong call costs a turn every time it fires. Two cheap
measurements, no model calls:

```bash
node archon-os/scripts/perf/gate-bench.cjs                    # every gate on the labelled corpus
node archon-os/scripts/perf/gate-bench.cjs --gate pre-flight  # one gate
node archon-os/scripts/perf/gate-bench.cjs --update-baseline  # record an accepted change
node archon-os/scripts/perf/gate-bench.cjs --ledger           # what the gates did in real use
node archon-os/scripts/perf/gate-bench.cjs --debate           # independent-verifier round-2 flip rate
```

- **Corpus** — `scripts/gate-corpus/<gate>.json`: hook payloads labelled
  `should_block` / `should_allow` with a one-line reason. The file list IS the
  gate list. Each case runs through the real hook process in a throwaway
  project; blocked = exit 2. Output per gate: TP/FP/TN/FN, precision, recall,
  FP rate, mean latency net of node start-up.
- **Baseline** — `scripts/perf/gate-bench.baseline.json` lists the cases each
  gate currently gets wrong. The bench exits 1 on any other wrong case. The
  same check runs in jest (`scripts/__tests__/gate-bench.test.cjs`).
- **Ledger** — every gate calls `recordGateHit()` (`hooks/lib/gate-ledger.cjs`),
  which appends `{ts, gate, reason, input_hash}` to `.claude/logs/gate-hits.jsonl`
  on a block (a hash only, never the input). When the same gate later ALLOWS
  the same input (a pre-flight bypass, an `.archonignore` edit, a reset rate
  limit) an `outcome: "allow"` row is added; `--ledger` counts those inputs as
  probable false positives. `ARCHON_GATE_LEDGER=<path>` moves the file,
  `ARCHON_GATE_LEDGER=false` turns it off. The claim-scope gate is PostToolUse
  and cannot be retried on the same text, so it records hits only.

---

**Last Updated:** 2026-04-06
**Status:** Active hooks system (51 hooks)
