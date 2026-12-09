# Run operations — subcommands, links, handoffs

Reference for `SKILL.md`. Read only the section you need.

## /run status

Show the active run (`.claude/logs/runs/<run-id>/run-state.json` with `status: in_progress`): phase, progress %, deliverables, agents, time elapsed, token usage, next actions. `--detailed` adds per-phase timestamps.

## /run progress

Timeline: progress bar, phase completion, velocity (phases/hr), token usage %, estimated time remaining.

## /run rollback [phase]

Revert to a git checkpoint. `--list` shows the checkpoints. Always ask the user to confirm first.

## /run resume <name | run-id | FEATURE_ID>

Try in this order:

1. **Named handoff** (`/run resume lam-truyen`) — handoffs are saved per session as `.claude/handoffs/<name>.{json,md}`, named after the session title. Print it with `node "${CLAUDE_PLUGIN_ROOT}/hooks/compact-handoff.cjs" --show <name>`, re-read the project plan docs it lists, continue.
2. **Run id** (`/run resume auth-260512`) — load `.claude/logs/runs/<run-id>/run-state.json`, restore context, continue from the last phase.
3. **Feature id** (`/run resume FEAT-A`, `/run resume JIRA-1234`) — `bash "${CLAUDE_PLUGIN_ROOT}/scripts/plans/link-run.sh" list "<FEATURE_ID>"`, show every linked run with its status, ask which one; a single `in_progress` run resumes directly.

Forms 2 and 3 check that the run matches the current git branch and warn when the working tree has diverged from the run's last checkpoint.

## handoff

`session-continuation` skill. Saves `.claude/handoffs/<session-name>.md`.

## Feature link (Step 0c)

Keeps `run-state.json` and the feature's `## Runs` table in step. The helper is idempotent — re-linking overwrites the row, never duplicates it.

```bash
# start: prefix `feature: <ID>`, or after the plan bridge anchored to active.task
bash "${CLAUDE_PLUGIN_ROOT}/scripts/plans/link-run.sh" link "<run-id>" "<FEATURE_ID>" --status in_progress   # add --anchor TASK-NNNNN when a task is anchored
# finish (Phase 5 / done)
bash "${CLAUDE_PLUGIN_ROOT}/scripts/plans/link-run.sh" link "<run-id>" "<FEATURE_ID>" --status done
```

It writes `feature_id`, `feature_slug`, `feature_linked_at` (and `anchor.task_id`) into run state, and a row in `feature.md`. The feature must already exist: create it with `/archon-os:plan`, or use `/run project: <desc>` for a new feature plus run. Linking never changes the phase mask (`SKILL.md`).

## Project handoff (Step 0 → `plan`, or prefix `project:`)

Write `.claude/cache/pending-plan-bootstrap.json`, then invoke `/archon-os:plan`. This `/run` ends; the plan command consumes and deletes the file.

```json
{
  "schema_version": 1,
  "from_run_id": "auth-260511",
  "mission_seed": "<verbatim user task description>",
  "feature_seeds": ["auth", "billing", "dashboard"],
  "created_at": "2026-05-11T16:00:00Z",
  "trigger_weight": 5,
  "signals_fired": ["multi_feature", "shipping_scope", "scope_verbs"]
}
```

`feature_seeds` = the comma- or plus-separated noun phrases of the task; the plan command confirms them with the user before creating Feature nodes.

## Ticket context

The `jira-auto-fetch.cjs` hook (UserPromptSubmit) is the whole integration: there is no CLI fetcher and no Atlassian MCP to look for. It writes `.claude/logs/jira/<KEY>.json` (key upper-cased); read description + comments as the requirements source.

File missing although a ticket was named → the hook skipped. Tell the user which case applies and ask how to proceed:

- **Env not set** — `JIRA_BASE_URL` / `JIRA_EMAIL` / `JIRA_API_TOKEN` missing from `.envrc` (plus `af envrc allow` when the trust gate is on).
- **Prefix filtered** — `JIRA_PROJECT_PREFIXES` excludes this project.
- **API failed** — stderr shows `[jira-auto-fetch] WARN: fetch failed for <id>`.

No env available here → ask the user to paste the task description. Do not invent another fetch path.
