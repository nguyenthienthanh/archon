# Run ↔ Plan Bridge

Auto-detect when `/archon-os:run` should anchor to an active hierarchical plan node, or when a task description warrants bootstrapping a plan first. The bridge is deterministic, non-destructive, and always user-overridable. Human explanation: `docs/architecture/HIERARCHICAL_PLANNING.md`.

**Owner skill:** `skills/run-orchestrator/SKILL.md` — Step 0 (escalation) and Step 1 (anchor / idle). Standard and deep runs only; question and quick requests never reach the bridge.

---

## Three states

```toon
states[3]{state,trigger,bridge_action}:
  no_plan,".claude/plans/ does not exist OR active.json missing","Heuristic check on task description. If multi-feature/epic → suggest /archon-os:plan. Else proceed inline."
  plan_idle,"active.json exists, active.feature set, active.task null","Suggest /archon-os:plan-next to claim the next ready T4 before running freely."
  plan_anchored,"active.json has active.task set","Auto-anchor run-state to that T4 — deliverables write into the plan tree, status transitions sync to .claude/plans/."
```

---

## Anchoring (state: plan_anchored)

> **Anchoring never changes which phases run.** The plan tree feeds the run (acceptance criteria, design notes, dependency hints); it replaces no phase, and Test RED stays mandatory. The rule is stated once in `skills/run-orchestrator/SKILL.md` § Phase mask — the bridge only wires the inputs.

When `.claude/plans/active.json#active.task` is set:

1. **Read** the task file at `.claude/plans/features/<feature>/stories/<story>/tasks/<task>.md`.
2. **Populate run-state with anchor block:**
   ```json
   {
     "anchor": {
       "task_id": "TASK-NNNNN",
       "story_id": "STORY-NNNN",
       "feature_id": "FEAT-X",
       "context_budget": <from task frontmatter>,
       "acceptance_refs": [<AC-N from task or story>]
     }
   }
   ```
3. **Sprint Contract negotiation** uses the task's acceptance criteria as the seed — user can amend but not weaken below the plan's contract.
4. **Phase 5 (Finalize)** writes deliverable digests to `.claude/plans/.../tasks/<task>.md` under a `### Run Log` section AND triggers `post-execute-update-node.cjs` to transition the task to `status: done`.

If the task is `frozen`, abort the run with: *"TASK-N is frozen. Thaw via `/archon-os:plan-thaw <id>` first, or pick a different ready task with `/archon-os:plan-next`."*

---

## Suggestion (state: plan_idle)

If `active.feature` is set but `active.task` is null:

> Detected an active Feature (FEAT-X) with no claimed task. Run `/archon-os:plan-next` to dispatch the next ready T4 — the run will auto-anchor to it. Or type `proceed` to run freely (deliverables won't write into the plan tree).

Wait for user input. `proceed` skips the bridge; anything else routes through `/archon-os:plan-next` then re-enters run-orchestrator with the new anchor.

---

## Escalation heuristic (state: no_plan)

When `.claude/plans/` doesn't exist, scan the task description against these triggers:

```toon
escalation_triggers[8]{signal,weight}:
  multi_feature,"contains 2+ distinct user-facing capabilities (e.g. 'auth + billing + dashboard')",2
  multi_week,"contains 'roadmap', 'epic', 'initiative', 'multi-week', 'over N weeks/months', 'phase 1 of'",2
  shipping_scope,"contains 'ship v', 'v2.0', 'rollout', 'migrate from X to Y', 'launch'",2
  scale_words,"contains 'across N teams', '50+ files', 'monorepo migration', 'org-wide'",1
  cross_session,"contains 'continue from yesterday', 'session reset', 'come back to'",1
  user_explicit,"contains 'plan first', 'decompose', 'hierarchical'",3
  word_count,"task description exceeds 80 words (length-as-complexity proxy)",1
  scope_verbs,"contains 'rebuild', 'redesign', 'rewrite', 'from-scratch', 'overhaul'",2
```

**Suggest planning if total weight ≥ 3.**

The suggestion is a 3-option prompt (v3.7.2+):

> Your task scores ≥3 on the escalation heuristic — multi-feature / multi-session scope.
> Options:
>   `plan` — bootstrap `/archon-os:plan` first (writes pending-plan-bootstrap.json with mission + feature seeds)
>   `deep` — proceed with normal Deep flow (`escalation_declined: true` recorded in run-state)
>   `details` — show the breakdown of which signals fired, re-ask

Honor `proceed` (legacy alias for `deep`) immediately. Default to inline if no signals match. `run-orchestrator` Step 0 emits this prompt and consumes the answer.

When the user picks `plan`, run-orchestrator writes `.claude/cache/pending-plan-bootstrap.json` then invokes `/archon-os:plan` — schema in `skills/run-orchestrator/operations.md` § Project handoff, consumption in `skills/plan-orchestrator/bootstrap.md`.

### Override prefixes (skip the heuristic)

- `/run task: <desc>` — force task mode, skip escalation entirely (size normally; never project).
- `/run project: <desc>` — force project mode, skip ask (writes pending-plan-bootstrap.json and routes to `/archon-os:plan`).

These bypass the heuristic; combine with `ARCHON_ESCALATION_DISABLED=true` for full per-session opt-out.

---

## Reverse direction — `/archon-os:plan-next` → `/archon-os:run`

After `plan-next` claims a task and sets `active.task`, it MUST surface:

> Next ready: **TASK-NNNNN** ({intent}).
> To execute: `/archon-os:run <one-line description>` — the run will auto-anchor to this task.

The user can also dispatch a different agent manually via the Agent tool — anchoring is an opt-in convenience.

---

## Constraints

- **Never silently mutate** `active.json` — anchoring only reads, never writes (write happens through `plan-next` or `post-execute-update-node`).
- **Force modes** (`must do:`, `just do:`, `exactly:` prefixes) skip the bridge entirely.
- **Sprint Contract weakening** vs plan acceptance criteria requires explicit user override + a `manual_override.json` audit entry.
- **No plan ≠ failure** — most tasks legitimately don't need a plan tree. The bridge biases toward inline execution unless evidence suggests planning helps.

---

## Disable

```
export ARCHON_RUN_PLAN_BRIDGE_DISABLED=true     # disable all three states (anchor/idle/heuristic)
export ARCHON_ESCALATION_DISABLED=true          # disable just the escalation heuristic (v3.7.2+)
```

`ARCHON_RUN_PLAN_BRIDGE_DISABLED` makes `/run` behave exactly as in v3.7.0-rc.1 (no plan awareness). `ARCHON_ESCALATION_DISABLED` is narrower — it skips the weight-≥-3 prompt but still allows anchoring to an existing active task.

---

## Tie-Ins

- **Skill:** `run-orchestrator` (consumes this rule in Steps 0 and 1)
- **Command:** `commands/run.md` (size table and override prefixes)
- **Command:** `commands/plan-next.md` (reverse-direction suggestion)
- **Hook:** `plan-escalation-check.cjs` (UserPromptSubmit — enforces the weight-≥-3 escalation heuristic deterministically, even when `/run` isn't typed; respects `ARCHON_ESCALATION_DISABLED` / `ARCHON_RUN_PLAN_BRIDGE_DISABLED`)
- **Hook:** `post-execute-update-node.cjs` (writes task status back to plan tree on Phase 5)
