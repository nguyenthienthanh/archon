# Archon OS — Planning-First AI Engineering Operating System

**System:** Archon OS v4.0.0-alpha.10 | **Format:** [TOON](https://github.com/toon-format/toon)
**Philosophy:** Claude is the **Kernel** — orchestrates, verifies, and schedules. 16 specialized agent processes, 5-phase TDD scheduler, TOON-compressed state, multi-session memory, and deterministic safety gates.

---

## The 8 Pillars & OS Mental Model

```toon
os_map[5]{concept,implementation}:
  Kernel,Claude + orchestrator rules
  Processes,16 agents (PID + state + token budget in agents/)
  RAM,Context window (segments KERNEL / INDEX / STACK / HEAP — budgets in docs/os-architecture.md)
  Scheduler,5-phase TDD workflow (RED → GREEN → REFACTOR)
  Drivers,5 MCP servers (context7, playwright, vitest, firebase, figma)
```

```toon
pillars[8]{n,name,theme,status,disable_env}:
  1,Hierarchical Planning,Structure,shipped,—
  2,Reasoning Trace Audit,Accountability,shipped,ARCHON_TRACE_DISABLED
  3,Semantic Session Reset,Memory,shipped,—
  4,Pre-flight Validation,Security,shipped,ARCHON_PREFLIGHT_DISABLED
  5,Conflict Detection,Resilience,shipped,ARCHON_CONFLICT_LLM_DISABLED
  6,Self-Healing Gate,Resilience,shipped,ARCHON_SELF_HEAL_DISABLED
  7,MCP Security Layer,Security,shipped,ARCHON_MCP_AUDIT_DISABLED
  8,Phase-Role Binding,Structure,shipped,—
```

---

## ⚡ Golden Rules (Zero Assumption & Strict Discipline)

```toon
rules[9]{rule,detail}:
  Reuse before write,"HARD: an existing stdlib / platform / repo / installed-dependency function beats custom code — search first, write last (rules/core/simplicity-over-complexity.md Rule 0)"
  Never assume,"Ask when in doubt — probe constraints before implementing (rules/core/no-assumption.md)"
  TDD mandatory,"RED (failing test) → GREEN (minimal fix) → REFACTOR (rules/core/tdd-workflow.md)"
  Lazy load,"AGENTS.md on start — all domain rules and skills loaded strictly on demand"
  Passive 12-factor env,"Cascade: process.env → .env.local → .env → .envrc (never eval/source shell files)"
  One writer at a time,"One agent owns the working tree; save state before switching. Read-only scouts/reviewers and opt-in Team mode may run in parallel (rules/core/execution-rules.md)"
  TOON for data,"Run state + handoffs + MCP responses use Token-Optimized Object Notation"
  Prompt cache first,"Static instructions at top; never inject dynamic timestamps into system headers"
  Write after verify,"Zero state or code updates until verified against actual files"
```

---

## 🔄 5-Phase TDD Workflow & Complexity Routing

```toon
phases[5]{phase,name,gate,token_budget}:
  1,Understand + Design (Socratic Discovery),APPROVAL,3500
  2,Test RED (Executable Contract),Auto,1500
  3,Build GREEN (Sprint Contract),APPROVAL,4000
  4,Refactor + Review (Builder != Reviewer),Auto,1500
  5,Finalize (State & Plan Sync),Auto,800
```

```toon
routing[5]{level,approach,state}:
  Question,Answer directly,none
  Quick,Direct edit (no run),none
  Standard,Inline single-agent run,run-state.json
  Deep,Full 5-phase TDD + Socratic discovery,run state + phase deliverables
  Project,/archon-os:plan first,plan tree
```

Size criteria (file counts, signals) live in one place per surface: `commands/run.md` §1 for `/run`, `skills/agent-detector/SKILL.md` for everything else — same thresholds.

---

## 🤖 Process Table (16 Specialized Agents)

*Selection handled by `skills/agent-detector/SKILL.md`.*

**Dispatch is flat: three roles, no departments** (`rules/workflow/three-role-dispatch.md`, 2026-10-29).

```toon
dispatch_roles[3]{role,job,hard_constraint}:
  specialist,"Owns one job end to end, independently","May not hand its own job to a peer and then bless the result"
  observer,"Watches: progress, stalls, scope drift, budget","Does not do the work and does not grade it"
  verifier,"Grades the result + confidence score","Not the producer, not the producer's context; one evidence-only rebuttal, blind final judge"
```

`orchestrator → specialist → verifier`, observer attached rather than interposed.
A fourth layer requires a recorded context reason — an org chart is not one.
**`lead` coordinates and observes; the final verdict belongs to the independent
verifier**, because an agent asked to grade its own output agrees with itself.

```toon
agents[16]{pid,name,domain,tools}:
  01,lead,Workflow coordination & loop watchdog,Read Grep Glob Edit Write Bash Skill
  02,architect,System design + DB + backend architecture,Read Grep Glob Edit Write Bash Skill
  03,frontend,React / Vue / Angular / Next.js / Tailwind,Read Grep Glob Edit Write Bash Skill
  04,mobile,React Native / Flutter / Expo,Read Grep Glob Edit Write Bash Skill
  05,strategist,ROI + MVP + scope challenge + T0/T1,Read Grep Glob Skill (Read-only)
  06,security,OWASP 2025 + SAST + credential leak audits,Read Grep Glob Skill (Read-only)
  07,tester,Jest / Vitest / Playwright / TDD enforcement,Read Grep Glob Edit Write Bash Skill
  08,devops,Docker / K8s / GitHub Actions CI-CD,Read Grep Glob Edit Write Bash Skill
  09,scanner,Project detection & stack context,Read Grep Glob Bash Skill (Haiku)
  10,master-planner,Plan tree controller (.claude/plans/),Read Write Edit Glob Grep Bash Skill
  11,feature-architect,T2 Feature → T3 Story decomposition,Read Glob Grep Bash Skill
  12,story-planner,T3 Story → T4 Task DAG generation,Read Glob Grep Bash Skill
  13,replanner,F2-F4 failure mutation proposals,Read Glob Grep Edit Write Skill
  14,epic-summarizer,T2 done → permanent memory distillation,Read Write Glob Grep Bash Skill
  15,conflict-arbiter,L1-L4 parallel task conflict adjudication,Read Glob Grep Edit Write Skill
  16,build-error-resolver,Failing build / type check → green with the smallest diff (no architecture changes),Read Grep Glob Edit Bash Skill
```

---

## 🎯 Commands Reference

```toon
commands[14]{cmd,purpose}:
  /run,"Universal entrypoint: sizes the request first — questions and quick edits are done directly, larger tasks get the matching flow (up to 5-phase TDD)"
  /check,"Code quality, security SAST, performance profiling, coverage audit"
  /design,"API endpoints, database schema, tech spec, architecture documentation"
  /project,"Detect stack, refresh context snapshots, env inspection, settings sync"
  /archon,"System status, agent roster, prompt metrics, learning loop (/af alias supported)"
  /help,"Interactive plugin documentation and routing guide"
  /archon-os:research,"Plan-only research: clarify until clear → scouts → plan → independent verify → artifact. Writes no code (hook-enforced)"
  /archon-os:plan,"Hierarchical planning engine: plan/expand/next/parallel/replan/promote/archive/status/undo"
  /archon-os:heal,"Self-healing diagnostic: propose safe patches for F2/F3 failures"
  /archon-os:mcp,"MCP rate limit monitoring, per-agent access control, sanitized audit"
  /archon-os:dashboard,"Terminal dashboard for active runs, plans, and metrics"
  /archon-os:extend,"Project-level extension authoring (skills/rules/commands in .claude/)"
  /archon-os:reset-session,"Distill active epic into permanent memory and prepare fresh session"
  /archon-os:preflight,"Tier 1 bash safety linters (path safety, secret patterns, command allowlist)"
```

---

## 📚 Core Rule Paths (Indexed — Loaded Strictly on Demand)

```toon
core_paths[13]{topic,path}:
  TDD discipline,rules/core/tdd-workflow.md
  Approval gates,rules/core/approval-gates.md
  Execution rules,rules/core/execution-rules.md
  No assumption,rules/core/no-assumption.md
  Context economy,rules/core/context-economy.md
  Prompt caching,rules/core/prompt-caching.md
  Model quota routing,rules/core/small-to-large-routing.md
  Code quality,rules/core/code-quality.md
  Naming conventions,rules/core/naming-conventions.md
  Simplicity (YAGNI/KISS),rules/core/simplicity-over-complexity.md
  Verification rule,rules/core/verification.md
  Passive env loading,rules/core/env-loading.md
  Plan trust policy,rules/core/plan-trust-policy.md
```

*Agent & Workflow rules: loaded per active agent (in `rules/agent/`) and phase (in `rules/workflow/`).*

---

## 📦 Resources (Single Source of Component Counts)

```toon
resources[9]{name,location}:
  Agents (16),agents/
  Commands (26),commands/
  Rules (69),rules/{core|agent|workflow}/
  Skills (45),skills/
  Hooks (49),hooks/
  MCP (5),.mcp.json
  Optional packs (ARCHON_PACKS),hooks/packs.json — hooks/README.md § Packs
  AI References,docs/
  Human Docs,docs/README.md
```

---

**Version:** 4.0.0-alpha.10 | **Single Source of Truth:** `archon-os/AGENTS.md`
