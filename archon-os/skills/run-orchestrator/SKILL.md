---
name: run-orchestrator
description: "Runs standard, deep and project-sized /run requests: run state, plan bridge, 5-phase TDD, approval gates. Use when /run sizes a task as standard or larger, or on 'fasttrack:'."
allowed-tools: Read, Grep, Glob, Edit, Write, Bash
effort: high
user-invocable: false
---

# Run Orchestrator

Runs `/run` requests sized **standard**, **deep** or **project** (`commands/run.md` §1 holds the size table). **question** and **quick** requests never load this skill — if you are here for one, stop: answer or edit directly, write no state.

## Load only the flow you run

```toon
flows[5]{when,read}:
  "standard — one agent inline, steps chosen by intent",flows/standard.md
  "deep — 5-phase TDD with gates (also fasttrack:)",flows/deep.md
  "rubric — the Sprint Contract file; deep.md says when to load it",flows/rubric.md
  "status · resume · progress · rollback · handoff · feature link · project handoff · ticket context",operations.md
  "project — Step 0 below, then /archon-os:plan",operations.md § Project handoff
```

Paths are relative to this skill's folder. Do not read a flow file you are not running.

## Phase mask — the one rule on skipping

1. **Size picks the flow before the run starts.** Docs-only and config-only changes are quick or standard; they never enter the 5 phases.
2. **Inside a flow, no phase is skipped by inference.** A plan anchor, existing acceptance criteria, "it is simple" or "the design is already written" are not reasons. Phase 2 (Test RED) is mandatory for every behaviour change: acceptance criteria are intent, failing tests are the executable contract. If you are implementing without a failing test, stop and write it.
3. **Only the user skips a phase**, explicitly ("no tests", "prototype only", "skip review"). Announce it, record `skipped_phases: [{phase, reason}]` in run state, and honour `include phase N` to undo. Parts with nothing to do (UI breakdown without UI, Share without Slack) are announced as skipped — `rules/workflow/workflow-navigation.md`.
4. **One `/run` = one task's full cycle.** A feature with 5 tasks is 5 runs (`/archon-os:plan next`, then `/run`).

## Step 0 — Escalation check (project scope)

Skip when any holds: `.claude/plans/active.json` exists · `ARCHON_ESCALATION_DISABLED=true` or `ARCHON_RUN_PLAN_BRIDGE_DISABLED=true` · prefix `task:`, `must do:`, `just do:`, `exactly:`.

Otherwise screen the task for project signals: 2+ distinct user-facing capabilities · roadmap / epic / multi-week · ship vN / rollout / migrate X→Y · rebuild / rewrite / overhaul · "plan first" / "decompose" · org-wide scale · cross-session work · over 80 words. **None plausible → continue to Step 0b without reading anything.** Any plausible → read `rules/workflow/run-plan-bridge.md`, sum the weights, and at weight ≥ 3 show its 3-option prompt:

- `plan` → follow `operations.md` § Project handoff; this run ends there.
- `deep` (alias `proceed`) → continue; record `escalation_declined: true` in run state.
- `details` → show which signals fired with weights, ask again.

Prefix `project:` goes straight to `plan` without asking.

## Step 0b — Create the run state

Standard and deep runs write state before any other work; `/run status`, `resume` and `handoff` read nothing else.

Run id: ticket key (`JIRA-123`) or short name + `YYMMDD` (`auth-260424`). Write `.claude/logs/runs/<run-id>/run-state.json`:

```json
{
  "run_id": "<run-id>",
  "task": "<verbatim user task>",
  "status": "in_progress",
  "complexity": "<Standard|Deep|Project>",
  "flow": "<bugfix|refactor|test|feature-standard|feature-deep|security|review|deploy|quality>",
  "started_at": "<ISO 8601 UTC>",
  "current_phase": 1,
  "current_step": "<bugfix: investigate|test-red|fix-green|verify · otherwise omit>",
  "active_agent": "<agent id>",
  "phases": {}, "agents": [], "deliverables": [], "observations": [], "approvals": [],
  "tokens_used": 0
}
```

Keep `current_phase`, `current_step`, `active_agent` (plus `active_agent_model`, `active_agent_effort`) true at every dispatch — `scripts/statusline.sh` renders them on every prompt.

## Step 0c — Feature link

Prefix `feature: <ID>`, an anchored plan task, or `resume <FEATURE_ID>` → `operations.md` § Feature link.

## Step 0.5 — Scaffold deliverables

```bash
bash "${CLAUDE_PLUGIN_ROOT}/scripts/workflow/scaffold-phase-deliverables.sh" "<run-id>" <phase>
```

Run for phase 1 now and again on every phase advance (idempotent; the `run-deliverables-scaffold` hook backstops it on each run-state write). The scaffolds are where the work lands: fill them in. A file still identical to its template blocks the gate. File list and gate check: `rules/workflow/workflow-deliverables.md` (read it in the deep flow).

## Step 1 — Pre-flight

1. **Plan bridge.** No `.claude/plans/active.json` → nothing to do. Present (and no force prefix, bridge not disabled) → read `rules/workflow/run-plan-bridge.md`: `active.task` set → auto-anchor; only `active.feature` set → suggest `/archon-os:plan next` (user may reply `proceed`). State the anchor in the announcement.
2. **Agent and model** — `agent-detector` skill. Show the pick: `agent-detector → frontend (score 115): form +35, login +30, UI intent +50`.
3. **Ticket context** — a ticket key (`[A-Za-z]{2,10}-[0-9]{1,6}`) in the prompt or run id → requirements are in `.claude/logs/jira/<KEY-UPPERCASE>.json`; record it as `context.jira_ticket`. File missing → `operations.md` § Ticket context.
4. **Reuse before write (HARD)** — an existing stdlib / repo / installed-dependency function beats new code; search first. Binds every phase and every subagent. Full rule: `rules/core/simplicity-over-complexity.md`.
5. **Context economy** — locate with Glob/Grep before Read, slice large files, delegate broad exploration to an Explore subagent (`rules/core/context-economy.md`). On `overloaded_error` do not retry with the same context: distill, then resume.
6. **Load project context**, then re-check the size: suggest a lighter flow if the task turns out simple, a heavier one if it grows.
7. Continue in the flow file.

## Phases and gates (deep flow; standard flows use the same vocabulary)

```toon
phases[5]{phase,name,builder,reviewer,gate,advance_when}:
  1,"Understand + Design",architect,"tester+security+strategist",APPROVAL,"user approves the design"
  2,"Test RED",tester,"architect (feasibility)",Auto,"tests fail as expected — stop if they pass"
  3,"Build GREEN","architect/frontend/mobile","tester+security",APPROVAL,"tests pass and user approves"
  4,"Refactor + Review","P3 builder refactors","security+tester (NOT the P3 builder)",Auto,"tests still pass, no critical finding — stop if they fail"
  5,"Finalize",lead,—,Auto,"coverage ≥ 80% — stop below"
```

- **Gate:** show the deliverables, then wait for `approve` / `reject <reason>` / `modify <changes>`. Rules: `rules/core/approval-gates.md`.
- **Builder ≠ Reviewer**, always: `rules/workflow/cross-review-workflow.md`.
- **Claims at Phase 4** ("tests pass", "coverage X%", "0 critical findings") are verified with the `chain-of-verification` skill before they are reported.
- **Token budget (any phase):** 75% warn · 85% handoff · 90% forced handoff.
- Phase guides, on demand: `docs/phases/PHASE_<N>_*.MD`.

## Bare-word actions while a run is `in_progress`

```toon
actions[8]{input,action}:
  approve,"Approve current gate → next phase"
  reject <reason>,"Brainstorm alternatives → redo (rules/workflow/feedback-brainstorming.md)"
  modify <changes>,"Adjust deliverables without restarting the phase"
  handoff,"Save .claude/handoffs/<session-name>.md (operations.md)"
  status,"Current run progress (operations.md)"
  progress,"Timeline + token usage (operations.md)"
  rollback,"Revert to last checkpoint (operations.md)"
  stop,"Cancel the run"
```

## Dispatching agents

`subagent_type` is `<plugin-prefix>:<agent-id>` — prefix from the session-start banner or `bash scripts/get-plugin-prefix.sh`; a bare `architect` fails. Built-in agents (general-purpose, Explore, Plan) stay unprefixed. Skills (`bugfix-quick`, `test-writer`, `code-reviewer`…) are invoked with the Skill tool, never as agents. Detail: `rules/core/agent-namespacing.md`.

## Reasoning techniques (`reason:` prefix, or automatic in deep runs when the skill's trigger matches)

```toon
reasoning[4]{prefix,skill,where,cost}:
  "reason: sc",self-consistency,"design decision","~3× base"
  "reason: tot",tree-of-thoughts,"design + refactor choice","~3–4× base"
  "reason: cove",chain-of-verification,"factual claims","~2–3× base"
  "reason: all","all three, routed as above",,"~5–7× base"
```

## Load on demand

- Monorepo markers (`pnpm-workspace.yaml`, `turbo.json`, `nx.json`, `lerna.json`, `go.work`) → `monorepo` skill.
- "slow", "latency", "optimize speed" in the task → `perf-profiling` skill.
- Destructive or security-critical writes → `rules/workflow/dual-llm-review.md`. Large MCP responses → `rules/workflow/mcp-response-logging.md`. Approved phases are append-only → `rules/workflow/immutable-workflow.md`.
