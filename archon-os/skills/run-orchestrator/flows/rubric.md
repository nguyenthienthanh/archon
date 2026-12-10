# Rubric — the Sprint Contract as a file

Loaded by `flows/deep.md` at three points: the Sprint Contract (end of Phase 1), the Phase 2 → 3 hand-off, and Phases 4–5. The rubric file **is** the Sprint Contract; there is no second contract.

`R="${CLAUDE_PLUGIN_ROOT}/scripts/quality/rubric.cjs"` · file: `.claude/logs/runs/<run-id>/rubric.json`. All subcommands are deterministic and call no model.

A rubric is ≤ 8 pass/fail items, each a `check` (shell command, exit 0 = pass) or a `judged` question (≤ 3), each with `provenance`. No provenance → dropped and reported. Item sources and their order are in the header of `rubric.cjs`; when the target repo has `docs/QC_RUBRIC.md`, its exit-coded BLOCK rows are the command items.

## 1 · Sprint Contract (after the Phase 1 design, before the gate)

1. Build without a goal: `node "$R" build --task "<task + Phase 1 acceptance rows>"`. Anchored run: the plan task's acceptance criteria go into `--task` as `AC1: …` lines (they may be amended, not weakened — `deep.md` § Before Phase 1).
2. **Goal question — one line, never blocks.** Show the printed `goal_options` as a numbered list with `none` marked default: `Extra goal? 1 docs-updated · 2 public-api-stable · … · Enter = none`. No answer, an unclear answer or a force prefix → `none`. Do not ask twice.
3. Build the file: `node "$R" build --task "…" --goal <id> --out .claude/logs/runs/<run-id>/rubric.json`.
4. Show the items (`id · check|judged · provenance`) and every `dropped` entry with its reason, inside the Phase 1 gate output. The user may add, remove or reword items: write their items to a JSON array with `provenance: "user-edit"` and rebuild with `--items <file>`.
5. On `approve`: `node "$R" freeze <rubric.json>`, then record `rubric: {path, sha256}` (the printed `rubric_sha256`) in `run-state.json` and in the approval entry.

## 2 · Phase 2 → 3 (tests are RED and approved)

Re-freeze with the test files Phase 2 wrote: `node "$R" freeze <rubric.json> --files <comma-separated test paths>`. Record the new sha in `run-state.json#rubric.sha256`. From here a change to the rubric **or** those tests is only legal through a gate (`modify` → user approves → freeze again → record sha).

## 3 · Phases 4 and 5

```bash
node "$R" eval .claude/logs/runs/<run-id>/rubric.json --expect-sha <run-state.json#rubric.sha256>
```

- `fail` with `reason: rubric_not_frozen` → the rubric never went through the gate (step 1.5 was skipped). Go back to the Phase 1 gate; `--allow-unfrozen` exists only to dry-run a draft before the gate, never in Phase 4 or 5.
- `fail` with `reason: rubric_or_tests_changed_after_freeze` → stop and show `changed`. Ask the user: revert, or approve the change (= back through the gate: freeze, record sha). Never re-freeze silently.
- `fail` → a check item failed. Fix the code; never the rubric or the test. Phase 4 does not advance.
- `judged_pending` → every check passed. Grade each judged item below; then Phase 4 may advance.

**Judged items go to the `independent-verifier` skill** — no other judge. For each item with `result: pending`:

1. Step 0: pipe the item's `claim` into `node "${CLAUDE_PLUGIN_ROOT}/scripts/verify-claim.cjs" --gate`.
2. Steps 1–2 of that skill on the printed `blind_input` (k blind cheap-model samples, then `--aggregate`). The reviewer is never the Phase 3 builder.
3. The item passes when the aggregate is not `blocked`. A blocked item is a Phase 4 finding.

Phase 5 needs a final `eval` with status `pass` or `judged_pending` whose judged items all passed. Record the per-item results in `run-state.json#rubric.results`.
