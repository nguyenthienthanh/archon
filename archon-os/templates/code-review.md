# Code Review

> **Phase:** 4 (Refactor + Review)
> **Reviewer:** _security + tester (MUST NOT be Phase 3 builder)_
> **Status:** TODO

---

## Summary

_One-paragraph verdict: approve / changes-required / block._

## Coverage by Aspect

```toon
review[8]{aspect,verdict,blocker_count,notes}:
  security,_,_,_
  correctness,_,_,_
  compatibility,_,_,_
  architecture,_,_,_
  error_handling,_,_,_
  test_gaps,_,_,_
  type_safety,_,_,_
  simplicity,_,_,_
```

## Findings

### Blocking
_Must change before merge. Each: `file:line` — defect · Scenario · Fix (see `skills/code-reviewer`)._

### Non-blocking
_Should fix; merge allowed. Nits prefixed `Nit:`._

### Praise
_What's done well — calibrates reviewer signal._

## Verification report (end of Phase 4 — fixed format)

Six steps in this order, then one goal line. Every line is filled from a command
run in this phase; paste the numbers, not an adjective. A step that was not run
is `FAIL`, never `PASS`. `N/A` only when the project has no such step — say why.
A `FAIL` on build or tests stops the run here.

```
VERIFICATION
1 Build:       PASS | FAIL | N/A — <command> → <exit code>
2 Types:       PASS | FAIL | N/A — <command> → <n errors>
3 Lint:        PASS | FAIL | N/A — <command> → <n errors, n warnings>
4 Tests:       PASS | FAIL — <command> → <passed>/<total>, <failed> failed, <skipped> skipped, coverage <x%>
5 Secret scan: PASS | FAIL — git diff HEAD | bash "${CLAUDE_PLUGIN_ROOT}/scripts/preflight/check-secret-patterns.sh" --stdin → exit <0|1|2>
6 Diff review: PASS | FAIL — <n files changed>; unintended changes: <none | list>; breaking change: <none | versioned + migration note>
Goal met:      YES | NO — <the Phase 1 acceptance criterion that proves it, or what is missing>
```

- [ ] Phase 3 builder did NOT also review this code

## Sign-off

| Reviewer agent | Decision | Timestamp |
|---|---|---|
| `security` | _approve / changes-required_ | _ISO 8601_ |
| `tester` | _approve / changes-required_ | _ISO 8601_ |
