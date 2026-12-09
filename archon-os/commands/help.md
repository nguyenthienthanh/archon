---
description: Show the Archon OS command reference, or help for one command or topic.
argument-hint: "[command|topic]"
---

# Command: help

**Category:** System
**Syntax:** `/help [command|topic]`

---

## Output

```markdown
## Archon OS — Command Reference

**Core:**
- /run <task> — Size the request, then answer directly or run the matching flow (feature/bugfix/refactor/test/deploy/review)
- approve / reject / modify — Context-aware actions during active run

**Verify:**
- /check — Run all quality checks
- /check review / security / perf / complexity / debt / coverage / deps

**Research (plan only, no code):**
- /archon-os:research <topic> — Ask until clear, then write + verify + publish a plan
- /archon-os:research status / done / resume <slug>

**Design:**
- /design api / db / doc — Design before coding

**Project:**
- /project init / status / refresh / detect / env / sync

**System:**
- /archon status / agents / metrics / learn / setup / update / mcp

**Help:**
- /help — Show this reference
```

---

## Aliases

- `/?` (short form)
