---
name: agent-detector
description: "Picks the specialist agent, complexity level and model for a task from its keywords and project signals. Use when routing a task that is about to be implemented or dispatched to an agent."
model: haiku
allowed-tools: NONE
user-invocable: false
---

# Agent Detector

Run before implementing or dispatching a task. Questions and one-line edits need no routing — just do them.

## Complexity

```toon
complexity[5]{level,criteria,approach}:
  Question,"Explain / compare / find — no change requested","Answer directly"
  Quick,"Single file / simple fix / clear scope","Direct implementation"
  Standard,"2-5 files / feature / some unknowns","Scout then implement (run-orchestrator, standard flow)"
  Deep,"6+ files / architecture / vague scope","run-orchestrator, deep flow"
  Project,"Multi-feature / multi-session / weight ≥ 3 on bridge heuristic AND no active plan","/archon-os:plan bootstrap then per-task /run anchored"
```

## Model Selection

The main thread keeps the session model. Never pick a model above it. See `rules/core/small-to-large-routing.md`.

Routing hint for dispatched subagents (the `model` of the Agent call). The session model is the ceiling — never pick above it:

```toon
model_hint[3]{when,model}:
  "Default: most implementation, review, search","sonnet (or the session model, if lower)"
  "First attempt failed (test still red, fix rejected, verifier REFUTED) OR the task spans more than 5 files","the session model (opus on an Opus session)"
  "Trivial mechanical work (classify, detect, bookkeeping)",haiku
```

## Host Skills First

Before routing to a plugin skill/agent, check the host index (`🧩 Host extensions` from session-start, or the session's skill listing). A matching **user/project skill wins** over a plugin skill — invoke it via the Skill tool. Host rules (`~/.claude/rules/`, `.claude/rules/`) override plugin rules on conflict. See `rules/workflow/priority-hierarchy.md`.

## Unused Packs

If session-start printed `📦 Packs — not used by this project: …`, do not route to the agents or skills it lists (e.g. `mobile` in a project with no mobile app). Use one only when the user names it or the task plainly needs it. The list and its detection rules: `hooks/packs.json`.

## Detection (priority order)

Task content > explicit tech (+60) > intent keywords (+50) > project context (+40) > file patterns (+20).
Scoring: Primary ≥80 (leads), Secondary 50-79, Optional 30-49, Skip <30. **tester:** always secondary unless explicit test request.

Cache: `.claude/cache/agent-detection-cache.json` (reuse within workflow; invalidate on new workflow / phase 1 / user override).

**Detail (Project-level heuristic, signal weights, model rationale):** `skills/agent-detector/reference.md` — load on demand only.
