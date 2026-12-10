---
description: Hierarchical planning — bootstrap a plan tree or run one plan verb (expand, next, parallel, status, replan, promote, archive, undo, freeze, thaw, conflicts).
argument-hint: "[verb] [target] [flags]"
---

# /archon-os:plan

One command for the whole plan vocabulary. Writes only under `.claude/plans/`.

| Input | Action |
|---|---|
| no arguments, no plan tree | Bootstrap T0 Mission → T1 Initiative → T2 Feature by interview |
| `<verb> [target] [flags]` | Run that verb's backing script |
| free text, no verb | Keyword-classify to one verb; ask when two match; never guess |

Verbs: `bootstrap` · `expand <id>` · `next` · `parallel [--max N] [--dry-run] | --collect [--trust-plan-commands | --test-cmd CMD]` · `status` · `replan <id>` · `promote "<note>"` · `archive <id>` · `undo [<id>]` · `freeze <id>` · `thaw <id>` · `conflicts <list|show|resolve|history|check>`.

```
/archon-os:plan next
/archon-os:plan parallel --dry-run     # which ready tasks can run side by side, and why the rest can't
/archon-os:plan parallel --collect --trust-plan-commands   # merge finished branches back (after the user approved each test command)
/archon-os:plan expand FEAT-A          # or a title substring: expand auth
/archon-os:plan freeze --active "blocked on db"
/archon-os:plan conflicts list --open
```

**Do this:** load the `plan-orchestrator` skill (Skill tool, or Read `${CLAUDE_PLUGIN_ROOT}/skills/plan-orchestrator/SKILL.md`) and follow its routing pipeline. It owns the verb table, intent keywords, node resolution, bootstrap protocol, force prefixes (`must do:` / `just do:` / `exactly:`) and `ARCHON_PLAN_ROUTING_DISABLED`. Show each script's stdout verbatim; on a non-zero exit show stderr too and stop — never fall through silently.

`parallel` runs independent tasks in git worktrees: the script picks the batch and writes one handoff per task, then the main session spawns one Agent per handoff in a single message, with that worktree as its working directory (protocol: the skill's **Parallel batches** section). Each member's `test_command` comes from the plan and `--collect` runs it through a shell: show the user the `test:` part of every `SELECT` line and pass `--trust-plan-commands` only after they approve those exact commands.

While a plan is active the bare words `next`, `status`, `expand <id>`, `freeze <id>`… route here without the slash (`hooks/bare-word-router.cjs`). The `/archon-os:plan-<verb>` commands are aliases with per-verb detail.
