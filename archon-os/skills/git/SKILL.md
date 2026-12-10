---
name: git
description: "Git operations with secret scanning, auto-split commits and isolated worktrees. Use when asked to commit, push, open a PR, or run a change in an isolated branch or worktree."
model: haiku
allowed-tools: Bash, Read, Write
user-invocable: false
---

# Git

Token-efficient git operations (commit/PR flow) plus worktree isolation for workflows.

---

## Commit workflow (security scan + auto-split)

Token-efficient git: 2-4 tool calls max.

### 1. Stage + Security Scan

Stage files, check diff stats, scan for secrets (`api_key|token|password|secret|credential`).
**If secrets found: STOP. Show matches. Block commit.**

### 2. Split Decision

**Split** if: mixed types (feat+fix), FILES >10 unrelated, multiple scopes (frontend+backend).
**Single** if: same type/scope, FILES ≤3 + LINES ≤50, logically related.

### 3. Commit Message

Format: `type(scope): description` (<72 chars, present tense, imperative)
Types: feat, fix, docs, chore, refactor, test, perf

### 4. Confirm → Commit → Push

**NEVER auto-commit or auto-push** (per `rules/workflow/git-workflow.md`):

1. Show `git diff --stat` + the proposed commit message
2. Wait for explicit user confirmation before `git commit`
3. After commit, ask before `git push` separately — push only if user requests

No exceptions.

### PR Workflow

1. `git fetch origin main` + log commits since main + diff stats
2. `gh pr create --title "type(scope): description" --body "## Summary\n- bullets\n\n## Test Plan\n- steps"`

### Output

```
staged: 3 files (+45/-12 lines) | security: passed | commit: a3f8d92 feat(auth): add token refresh
```

---

## Worktree isolation

Auto-create git worktree when starting a workflow. All changes on isolated branch. Discard on failure -- zero damage to main.

### When to Use

- **Auto:** `/run` when `ARCHON_WORKTREE=true`
- **Manual:** User says "use a worktree"
- **Skip:** Quick fixes, config changes, single-file edits

### Lifecycle

```toon
worktree_lifecycle[5]{event,action}:
  run:start,"git worktree add .worktrees/[id] -b af/[id]"
  Phase 1 approved,All edits in worktree directory
  Phase 5 complete,"Offer: merge / create PR / keep branch / discard"
  run:cancel,"git worktree remove .worktrees/[id]"
  run failed,Discard worktree — main untouched
```

### Configuration

```bash
export ARCHON_WORKTREE=true
export ARCHON_WORKTREE_DIR=".worktrees"  # default
```

Add `.worktrees/` to `.gitignore`.

### Safety

```toon
safety[3]{rule,reason}:
  Never force-delete with uncommitted changes,User may lose work
  Always offer merge/PR/keep/discard,User decides
  Auto-discard only on explicit cancel/failure,Don't assume
```

`phase-checkpoint.cjs` is opt-in (`ARCHON_CHECKPOINT=true`). When on, it
snapshots the working tree before phases 2-4 as refs under
`refs/archon/checkpoints/` — no branch commit, HEAD and index untouched. List
with `git for-each-ref refs/archon/checkpoints`, restore with
`git restore --source=<ref> --worktree -- .`. The refs live in the repository
the worktree belongs to, so removing a worktree does not remove them.

---
