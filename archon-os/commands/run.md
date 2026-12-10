---
description: Universal entry point — sizes the request, then answers directly or runs the matching flow (bugfix, feature TDD, refactor, test, review, deploy).
argument-hint: "<task> | status | resume <id> | progress | rollback [phase]"
---

# /run

## 1. Classify first — from the request text alone

Do this before reading or writing any file. Pick the row that fits (tie-break below the table).

| Size | Signals in the request | What runs | Plugin files to read | State written |
|---|---|---|---|---|
| **question** | asks to explain / compare / find / "how, why, what"; research; no change requested | Answer directly (inspect the user's code as needed) | none | none |
| **quick** | one file, obvious scope: typo, rename, doc, comment, config value | Edit → verify → report | none | none |
| **standard** | 2–5 files, clear scope: bugfix, bounded feature, refactor, tests, review, audit, deploy config | One agent, inline, by intent | `run-orchestrator` skill → `flows/standard.md` | `run-state.json` |
| **deep** | 6+ files, architecture / schema / security-critical, or vague scope | 5-phase TDD, approval gates at Phase 1 and 3 | `run-orchestrator` skill → `flows/deep.md` | run state + phase deliverables |
| **project** | several features, multi-week, "ship vN", rewrite / migration | Hand off to `/archon-os:plan` | `run-orchestrator` skill, Step 0 | `pending-plan-bootstrap.json` |

**When signals disagree, the highest row any signal reaches wins** — file count, a new dependency or contract, and open design choices are scored separately. A change touching auth, user input, queries, file paths, crypto, secrets or a public API / contract is **at least standard**, whatever its file count. Commits still need the user's confirmation at every size (`rules/workflow/git-workflow.md`).

**question and quick stop here.** Do the work now: no skill load, no rule file, no `run-state.json`, no deliverables, no agent dispatch. Nothing below this line applies to them. (For a written research plan as an artifact, suggest `/archon-os:research`.)

Subcommands `status`, `resume`, `progress`, `rollback` are not tasks: load the `run-orchestrator` skill and follow its `operations.md`.

## 2. Prefixes override the classifier

| Prefix | Effect |
|---|---|
| `task:` | Never **project** — size normally, skip the escalation prompt |
| `project:` | Force **project** |
| `fasttrack: <spec>` | Force **deep**, Phase 1 skipped (spec supplied) |
| `feature: <FEAT-ID>` | At least **standard**; the run is linked to that feature |
| `reason: sc\|tot\|cove\|all` | At least **standard**; reasoning technique enabled |
| `must do:` / `just do:` / `exactly:` | Size unchanged; skip brainstorming and the plan bridge |

## 3. standard / deep / project

Announce in one line — `Detected: <size> → <flow>. Say deep to escalate or quick to downgrade.` — then load the `run-orchestrator` skill (Skill tool, or Read `${CLAUDE_PLUGIN_ROOT}/skills/run-orchestrator/SKILL.md`) and follow it. It owns run state, the plan bridge, phases and gates. If a step fails, tell the user; never fall through silently to direct implementation.
