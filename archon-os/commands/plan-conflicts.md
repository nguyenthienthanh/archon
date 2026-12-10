---
description: List, show, resolve or check plan-tree conflicts (alias of /archon-os:plan conflicts).
argument-hint: "<list|show|resolve|history|check> [args]"
---

# /archon-os:plan-conflicts

**Inspect, resolve, audit plan-tree conflicts.** Alias for `/archon-os:plan conflicts <sub>` (v3.7.2+).

---

## Usage

```
/archon-os:plan-conflicts list                  # all (open + resolved)
/archon-os:plan-conflicts list --open
/archon-os:plan-conflicts show <CONFLICT-ID>
/archon-os:plan-conflicts resolve <CONFLICT-ID> <choice>
/archon-os:plan-conflicts history
/archon-os:plan-conflicts check                 # run L1 (file-overlap) detector against active.task
```

`<choice>`: `accept-proposed | accept-blocker | sequential | freeze-both | escalate`.

## Delegation

```bash
bash "${CLAUDE_PLUGIN_ROOT}"/scripts/plans/conflicts-scan.sh <list|show|resolve|history|check> [args...]
```

The script:
- **list** — folds `conflicts.jsonl` per `conflict_id` (latest record wins), optionally filtered by `--open` (records with no `resolution`).
- **show** — prints every record matching `conflict_id`.
- **resolve** — appends a new record with the user's choice + writes `history.jsonl event=conflicts.resolve`. Validates choice against the allowed set.
- **history** — dumps `conflicts.jsonl` raw.
- **check** — runs the `conflict-detector` skill for on-demand L1 (file-overlap) detection (Tier 1); the `pre-dispatch-conflict-check.cjs` hook performs the same automatically before each dispatch.

Full per-choice mutation semantics (accept-proposed discards blocker, sequential sets `depends_on`, freeze-both cascades, etc.) are documented in `rules/workflow/conflict-arbitration-policy.md`.

**Deprecation timeline:** soft-deprecated v3.7.2, warning v4.0, removed v5.0.
