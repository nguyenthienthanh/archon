# Deep flow — 5-phase TDD

Load after `SKILL.md` Steps 0–1, for runs sized **deep** (and `fasttrack:`). The phase table, gates and the phase-mask rule live in `SKILL.md`; this file is how each phase is run.

## Before Phase 1

1. Read `rules/workflow/workflow-deliverables.md` (what each phase must leave on disk; gate check).
2. **Validate the prompt** — score it per `rules/core/prompt-validation.md`; below threshold → ask focused questions first (`rules/core/no-assumption.md`).
3. **Socratic discovery** — the 3 probes of `rules/workflow/requirement-challenger.md`: scope and non-goals · failure modes and edge cases · architecture and dependencies. Then present **2 trade-off approaches** (e.g. fast/minimal vs robust/extensible). Never accept a vague prompt passively. Force prefixes skip this.
4. **Sprint Contract** — agree the "done" criteria before Phase 2. The contract is the rubric file, built and frozen at the Phase 1 gate: read `flows/rubric.md` § 1 (it also asks the one-line goal question, default `none`). Anchored to a plan task: seed from its acceptance criteria; they may be amended but not weakened without a `manual_override.json` audit entry.

## Announce who does what — every phase transition and every dispatch

```
─── Phase {N} · {Name} ────────────────────────────────────
  Builder:   {agent-id}              (writes the deliverable)
  Reviewers: {agent-id}, {agent-id}  (verify after; never the Builder)
  Model/Effort: {model} · {effort}   (agent frontmatter / call override)
  Gate:      APPROVAL | Auto
  Dispatching: {agent-id} now…
```

Without it the user cannot tell at gate time which agent wrote which artifact. Update `run-state.json#active_agent*` at the same moment.

## Execution model — one fresh subagent per phase

P1 research still in the window when P3 builds is the main failure mode of multi-phase work. The main thread dispatches, verifies deliverables and holds the gates; it does not do the phase work and does not re-read phase research files — each subagent returns a concise report.

```toon
execution[5]{phase,agent_id,main_thread_role}:
  1,architect,"dispatch + hold gate"
  2,tester,"verify tests fail as expected"
  3,"architect or frontend or mobile (per artifact)","dispatch + hold gate"
  4,"security (primary) + tester","verify builder≠reviewer; reviewers follow the code-reviewer skill → CODE_REVIEW.md"
  5,inline (lead),"finalize — no fork needed"
```

Agent ids are bare; add the plugin prefix when calling the Agent tool (`SKILL.md` § Dispatching agents).

### Subagent lifecycle — pause, resume, close

A finished subagent is paused, not gone: `SendMessage` to its id resumes it with full history. Subagent prompt cache lives **5 minutes** (only the main conversation gets 1h).

```toon
lifecycle[4]{state,when,how}:
  pause,"Default — the subagent returned its report","Keep only the report + agent id in run-state.json#agents."
  resume,"Gate rejected / small rework on the SAME deliverable, last activity < 5 min or transcript small","SendMessage the delta only. Past 5 min a resume re-pays the whole transcript uncached — spawn fresh, briefed with the old report + the change."
  close,"Its deliverable passed the gate or the verifier accepted it","TaskStop the id if still running; a user-stopped agent is never auto-resumed."
  never,"Grading its own work","A reviewer/verifier is always a fresh agent — resuming the builder to review breaks Builder ≠ Reviewer."
```

Prefer a **fork** over a fresh subagent only when the child needs the main thread's context (a fork reads the parent's cache; a per-call `model` override always builds its own).

## Phase 1 — Understand + Design · output cap 500 tokens

A human reads the gate output; paragraphs restating the task get skimmed, and the design decisions inside them with it. TOON tables only, max 5 rows each, one line per row. Over 500 tokens is wrong, not thorough.

```toon
# Phase 1: Requirements
# Task: {one-line description}

scope[3-5]{item,type,priority}:
  {feature},{new|change|fix},{must|should|nice}

acceptance[3-5]{id,criteria}:
  AC1,{testable criterion}

tech_notes[1-3]{area,constraint}:
  {area},{constraint or decision}

risks[0-2]{risk,mitigation}:
  {risk},{mitigation}

# Phase 1 COMPLETE | Next: Phase 2 (Test RED) | Gate: APPROVAL
```

- **Reuse inventory (HARD):** the design names the existing stdlib / repo / dependency functions it will call; every planned new helper says why none fits.
- Rules on demand: `rules/workflow/collaborative-planning.md` (3-perspective deliberation) · `rules/workflow/impact-analysis.md` · `rules/workflow/estimation.md` · `rules/workflow/priority-hierarchy.md` · `rules/workflow/diagram-requirements.md`.

## Phase 2 — Test RED · pick the layer before writing

Per the `test-writer` skill (§ test-type-selection):

```toon
phase2_layers[3]{layer,framework_default,when_to_write}:
  unit,jest/vitest,"every Phase 2 — fast feedback on isolated logic"
  integration,jest/vitest with real DB,"task spans 2+ modules or hits a DB query path"
  e2e,playwright (preferred) | cypress | detox,"UI / auth / payment / 'flow' / 'journey' / 'end-to-end', or Phase-1 acceptance references user-visible behaviour"
```

`tester` shows the plan before the first test:

```
🧪 Phase 2 plan: unit (vitest) + e2e (playwright)
   - Unit: 4 specs for password validator + token signer
   - E2E:  1 happy-path spec (login → dashboard) + 1 failure-path (bad password)
   - No integration layer (auth doesn't cross a DB module in this PR)
```

No e2e runner but the task warrants one → ask the user: install Playwright, use an existing runner, or accept unit-only with `escalation_declined: e2e` recorded in run state. After any runner: read the output — "passed" with no pass count means 0 tests collected.

Tests RED and accepted → re-freeze the rubric with the new test files (`flows/rubric.md` § 2).

## Phase 3 — Build GREEN

- **Reuse before write (HARD):** grep the repo, check the stdlib and `package.json` before writing any helper; minimal code for today's callers.
- `rules/workflow/project-linting-precedence.md` (project config wins) · `rules/workflow/post-implementation-linting.md` (lint after each file) · `rules/workflow/smart-commenting.md` (why, not what).

## Phase 4 — Refactor + Review

- The P3 builder refactors; fresh `security` + `tester` review with the `code-reviewer` skill (8 aspects, verified findings, blocking / non-blocking / nit) → `CODE_REVIEW.md`.
- **Reuse check (blocking):** a hand-written function duplicating an existing stdlib / repo / dependency one is a finding; the fix is the existing call.
- Final lint gate (`rules/workflow/post-implementation-linting.md`); factual claims go through the `chain-of-verification` skill.
- **Rubric eval** — `flows/rubric.md` § 3: check items run, judged items go to `independent-verifier`; a failed item or a rubric/test change after freeze stops the phase.

## Phase 5 — Finalize

Final rubric eval first (`flows/rubric.md` § 3). Then `rules/workflow/git-workflow.md` (commit + push discipline). Anchored run: sync the task status back to the plan tree and update the feature link to `done` (`operations.md` § Feature link).

## Fast-track

`/run fasttrack: <spec>` skips Phase 1 and runs Phases 2–5 without gates. The spec must contain: Overview, Requirements, Technical Design, API, Data Model, Acceptance Criteria — missing a section → ask for it, do not invent it.

## Cross-phase rules (load when the situation arises)

`rules/core/tdd-workflow.md` · `rules/core/execution-rules.md` · `rules/core/verification.md` · `rules/workflow/next-step-guidance.md` (what to show at gates) · `rules/workflow/token-time-awareness.md`.
