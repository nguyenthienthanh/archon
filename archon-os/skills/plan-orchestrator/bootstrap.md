# Plan bootstrap protocol

Reference for `SKILL.md`. Read only when the verb is `bootstrap` (no arguments and no plan tree, or a pending bootstrap file exists). `$P` = `${CLAUDE_PLUGIN_ROOT}/scripts/plans`.

## Steps

1. `bash "$P/new-plan.sh"` (idempotent).
2. `bash "$P/validate-plan-tree.sh"` — abort on any invariant failure.
3. Read `.claude/plans/mission.md` and `.claude/plans/active.json`.
4. **Pending bootstrap from `/run`** — if `.claude/cache/pending-plan-bootstrap.json` exists, use it instead of interviewing: `mission_seed` becomes the mission stub; confirm `feature_seeds` with the user, then create one Feature per seed (skip duplicates); delete the file when bootstrap completes. Schema: `skills/run-orchestrator/operations.md` § Project handoff.
5. **Mission** — if `mission.md` is still the default stub, interview for it (1–3 sentences) and write it.
6. **Initiative** — if no T1 exists, interview for the active initiative; mint `INIT-NNN` from `.counters.json`; write `.claude/plans/initiatives/INIT-NNN.md`.
7. **Feature** — if no T2 exists under the active T1, interview for it; mint `FEAT-N`; write `.claude/plans/features/FEAT-N/feature.md`.
8. Point `active.json` at the new active T2.
9. Append to `history.jsonl`: `event: plan_init`, timestamp, nodes created.
10. `bash "$P/render-plan-tree.sh"`, then say: "Plan initialized. Run `/archon-os:plan expand FEAT-N` to decompose into Stories, or `/archon-os:plan status` for the tree."

If a step fails, show the error and stop.

## Interview style

One question at a time, concrete:

- **Mission:** "In one sentence, what does this project exist to do?"
- **Initiative:** "What multi-week effort are you currently driving toward? (e.g. 'Ship v2.0 with auth + billing')"
- **Feature:** "What single user-facing capability are you working on now?"

If the user is unsure, save what they do know with `status: planned` so it can be refined later.
