---
last_aligned_with: v4.0.0-alpha.10
status: current
audience: active-user
---

# Archon OS Learning System

**Status:** Production Ready

The Learning System lets Archon OS remember how you like to work. Lessons from your corrections become **instincts**; workflow metrics and feedback can optionally go to Supabase. Instincts work out of the box with local files -- no external services required.

---

## Instincts (what Archon learns from you)

An instinct is one small lesson — "Keep comments minimal", "Do not use emojis" — with a confidence that grows each time you repeat the correction. The model is ported from ECC's continuous-learning-v2.

**How it learns.** When a session ends, the `instincts` hook (`hooks/instincts.cjs`, SessionEnd) reads the prompts you typed in that session's transcript. A prompt that is a *general* correction ("don't add so many comments", "never use emojis", "I prefer smaller PRs") counts as one sighting of an instinct. Feedback about the task at hand (a file name, a colour, a line number) is skipped. Nothing runs per prompt or per tool call.

**Where it lives.** One plain-JSON file per lesson:

```
<project>/.claude/instincts/<id>.json   # this project only
~/.claude/instincts/<id>.json           # every project (promoted)
```

```json
{
  "id": "code-style-no-excessive-comments",
  "trigger": "when writing or editing code",
  "lesson": "Keep comments minimal: no excessive comments, JSDoc or docstrings.",
  "domain": "code_style",
  "confidence": 0.6,
  "scope": "project",
  "created_at": "2026-12-01T09:12:00.000Z",
  "last_seen": "2026-12-09T17:40:00.000Z",
  "source_projects": ["3f9a1c0e7b2d"],
  "evidence_count": 3
}
```

**Lifecycle.** A new instinct starts at low confidence and climbs with each sighting up to a cap. An instinct not seen within its TTL is pruned. When the same instinct is held by several projects with a high mean confidence, it is promoted to the global store. Every one of these numbers is a constant at the top of `archon-os/hooks/lib/instincts.cjs`.

**How it is used.** At session start, `session-start.cjs` loads the most relevant instincts — capped in count and characters — ranked by confidence plus relevance: project-scoped instincts, instincts matching the detected stack (language markers + framework), and instincts matching words in the git branch name rank higher. Deterministic; no model call.

**See and edit.** `/archon learn instincts` (backed by `archon-os/scripts/learn/instincts.cjs`):

| Command | Does |
|---------|------|
| `instincts list` | every instinct, highest confidence first |
| `instincts show <id>` | the JSON and its file path |
| `instincts set <id> lesson\|trigger\|domain\|confidence <value>` | edit (confidence is clamped to the allowed range) |
| `instincts forget <id>` | delete |
| `instincts preview` | exactly what the next session start will load |
| `instincts migrate [--force]` | import the pre-instinct caches (runs automatically once) |

Editing a file by hand works too. A lesson you edited is never overwritten by later sightings.

**Upgrading.** The first SessionEnd in a project imports what the retired learning hooks had cached (`.claude/cache/auto-learn-cache.json`, `.claude/cache/learned-patterns.md`, `.claude/learning/patterns.json`) — once, idempotently. Once the import has succeeded the two `.claude/cache` files are deleted (only those files; a failed import keeps them, and a project imported by an earlier version loses them at its next SessionEnd). `.claude/learning/patterns.json` stays: the session-metrics hook still writes it and `learned-rules.md` is rendered from it. Patterns the old smart-learn hook inferred from the model's own writes are imported at the lowest confidence: visible and editable, never loaded unless you confirm them.

**Reset:** `rm -rf .claude/instincts/` (project) or `~/.claude/instincts/` (global).

---

## Commands

| Command | Description |
|---------|-------------|
| `/archon learn instincts` | See and edit learned instincts (local, no setup) |
| `/archon learn status` | Show learning system status and stats |
| `/archon learn analyze` | Run pattern analysis (Supabase) |
| `/archon learn apply` | Apply learned improvements (Supabase) |
| `/archon learn feedback` | Submit manual feedback (Supabase) |

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ARCHON_LOCAL_LEARNING` | `true` | Enable local learning |
| `ARCHON_FORCE_LOCAL` | `false` | Force local mode even with Supabase configured |
| `ARCHON_FEEDBACK_COLLECTION` | `true` | Enable feedback collection |
| `ARCHON_METRICS_COLLECTION` | `true` | Enable metrics collection |

**Disable all learning:**
```bash
export ARCHON_LOCAL_LEARNING="false"
export ARCHON_LEARNING_ENABLED="false"
```

---

## Privacy & Data

**Stored:** Feedback text, pattern summaries, performance metrics, workflow metadata.

**NOT stored:** Full source code, API keys/secrets, personal information, full conversation logs.

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| Nothing learned | Instincts are written when a session ends; check `/archon learn instincts list` after the next session |
| An instinct is not loaded | It is below the load floor (repeat the correction, or `instincts set <id> confidence 0.7`) or past its TTL; `instincts preview` shows what loads |
| Check status | Run `/archon learn status` -- should show `Mode: local`, pattern and feedback counts |

---

## Advanced: Cross-Machine Sync (Supabase)

For teams or multi-machine setups, you can optionally sync learning data to Supabase.

**Setup (5 min):**
```bash
# Add to .envrc
export SUPABASE_URL="https://your-project.supabase.co"
export SUPABASE_SECRET_KEY="your-secret-key"
export ARCHON_LEARNING_ENABLED="true"
```

Then run: `./scripts/supabase/setup.sh`

**Additional env vars for Supabase mode:**

| Variable | Description |
|----------|-------------|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SECRET_KEY` | Supabase secret key |
| `ARCHON_LEARNING_ENABLED` | Force enable learning (Supabase mode) |

**Data Retention (Supabase):** Feedback: 90 days | Metrics: 1 year | Patterns: Indefinite

**Troubleshooting Supabase:** Verify `SUPABASE_URL` and `SUPABASE_SECRET_KEY` are set. Run `/archon learn status` to confirm `Mode: supabase`.

---

## Architecture

```
┌────────────────────────────────────────────────────────────────┐
│  Lessons from the user                                         │
│  instincts.cjs (SessionEnd) → lib/instincts.cjs                │
│     + lib/correction-detector.cjs                              │
│  store: .claude/instincts/ (project) · ~/.claude/instincts/    │
│  loaded by session-start.cjs                                   │
├────────────────────────────────────────────────────────────────┤
│  Metrics + workflow events                                     │
│  session-metrics.cjs · lib/record-workflow-event.cjs           │
│  → lib/learning.cjs: .claude/learning/ or Supabase af_* tables │
└────────────────────────────────────────────────────────────────┘
```

---

