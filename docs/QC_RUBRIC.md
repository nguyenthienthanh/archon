---
last_aligned_with: v4.0.0-alpha.6
status: current
audience: contributor
---

# QC rubric — Archon OS (post-change checklist)

Scorecard to fill in after a change is written and before it is pushed or a PR is opened. It lists the repo's real commands plus a few repo-specific checks (section H). Self-contained on purpose: this repo is public. The reviewer should not be the author (another person, or a fresh session reading the real diff and running the commands).

Run everything from the repo root. No command here installs packages, deploys, or calls a paid or remote service.

This file is also the item source for the `/run` Sprint Contract rubric (`archon-os/scripts/quality/rubric.cjs`): each BLOCK row whose check is one backticked command and whose "Pass when" starts with `exit 0` / `all exit 0` becomes a command item with provenance `qc-rubric:<ID>`. Keep that shape when editing such a row; `archon-os/scripts/__tests__/rubric.test.cjs` fails if B1 or G1 stop parsing.

## How to score
- Each row is PASS / FAIL / N/A. N/A needs a one-line reason, otherwise it counts as FAIL.
- **BLOCK** rows: one FAIL means do not push. No trade-offs.
- **SCORE** rows: 0 = clear fail, 1 = partial (say what is missing), 2 = pass. N/A rows drop out of the total.
- **Overall pass** = every BLOCK row passes AND score is at least 70 % of the maximum (8 SCORE rows, 16 points, so at least 12).
- Evidence is the output line of a command run during this review, not memory of an earlier run.
- A failing row is fixed in the change itself. Never edit this rubric, a threshold, a baseline or a test to get a pass. The rubric may only be tightened; loosening needs the maintainer's explicit approval.

## Rubric
| ID | Check (command or diff reading) | Pass when | Type |
|---|---|---|---|
| A1 | Read the diff against the request | every part of the request has a change; no behaviour changed beyond it | BLOCK |
| A2 | Read the diff for "just in case" flags, params, wrappers | nothing without a current user | SCORE |
| A3 | `git grep -n "<new name>"` | each new script/hook/skill/command is registered or called (hooks: `archon-os/hooks/hooks.json`), or covered by a test | BLOCK |
| B1 | `npm run lint` (eslint over `archon-os/hooks/`) | exit 0, 0 errors, warnings at or under the cap in `package.json` (121; 100 on 09/12) | BLOCK |
| B2 | `npx jest --config jest.config.cjs <test files of the touched area>` | 0 red, and a new test for each new behaviour (a positive case and an empty/error case) | BLOCK |
| B3 | `npm test` (about 1 min 5 s on 09/12; 2 min under load) | no red beyond the known baseline below; `npm test -- --coverage` keeps the thresholds in `jest.config.cjs` | BLOCK |
| B4 | the CI validators in G1, H6, plus `node archon-os/scripts/ci/validate-hook-parity.cjs` | all exit 0 (hook parity: "54 hooks, headers match registration" on 09/12) | BLOCK when hooks, scripts, rules or skills changed |
| C1 | `git grep` the new function names or pasted blocks | no second copy of existing logic; reuse `archon-os/hooks/lib/` and `archon-os/scripts/lib/` | SCORE |
| C2 | Read the diff for literals (ports, paths, model names, thresholds) | each value is defined once (config, env, constant) and imported | SCORE |
| C3 | `wc -l` on changed files | new file at most 800 lines, new function at most about 80; an oversized file may only shrink | SCORE |
| C4 | `git grep -n "<removed name>"` (whole-name match) | no orphan references; no commented-out code | SCORE |
| C5 | Read the diff for empty `catch` and ignored return values | every empty `catch` says why it is best-effort; a hook that fails must not break the host session | BLOCK |
| D1 | run a secret scan over the diff and tree (any scanner) and read the diff for keys, tokens, cookies | 0 new findings. The 9 existing pattern hits on 09/12 are fake keys in test fixtures and placeholder examples in docs; the count must not rise | BLOCK |
| D2 | Read the diff for new network listeners, hosts, URLs | none, or loopback only with a reason | BLOCK |
| D3 | Read the diff: text from the host (stdin JSON, file names, tool input) reaching a shell, path or prompt | passed as argv arrays / validated paths, never interpolated into a shell string; env files are never `eval`/`source`d | BLOCK |
| D4 | `git diff origin/main -- .claude-plugin archon-os/settings.example.json` and the MCP server list | no new MCP server, permission or hook event without a reason in the commit and updated docs | BLOCK |
| E1 | tests plus `git diff origin/main` on command, skill and env-var names | public names (`/archon-os:*` commands, `ARCHON_*_DISABLED` switches, hook names) are not renamed or removed without migration notes | BLOCK |
| E3 | run the changed script twice | second run changes nothing, duplicates nothing | SCORE |
| G1 | `bash archon-os/scripts/ci/validate-readme-counts.sh && bash archon-os/scripts/ci/validate-counts.sh && bash archon-os/scripts/ci/validate-docs-syntax.sh && bash archon-os/scripts/ci/validate-doc-maturity.sh && bash scripts/gen-plugin-readme.sh --check` | all exit 0 (09/12: counts match 15 agents, 45 skills, 73 rules, 26 commands, 54 hooks; plugin README in sync) | BLOCK |
| G2 | `git log -1 --format=%B` | subject `type(scope): what and why`; body gives numbers before and after where relevant | SCORE |
| G3 | the filled scorecard is pasted in the PR description | every row has evidence | SCORE |

### H — specific to this repo
| ID | Check | Pass when | Type |
|---|---|---|---|
| H1 | component counts | come only from `archon-os/stats.json` (made by `archon-os/scripts/ci/generate-stats.sh`); no hand-typed counts in any doc; the CI stats job commits that file, a PR does not edit it by hand | BLOCK |
| H2 | `git rev-parse --abbrev-ref HEAD` and `git log origin/main..HEAD --oneline` | work is on a branch and goes through a pull request; nothing is pushed straight to `main` | BLOCK |
| H3 | `git grep -n "/Users/" \| wc -l` | not above 17 (09/12 baseline, mostly test fixtures). No personal paths, hostnames, account names or private-project names added to code or docs of this public repo | BLOCK |
| H4 | each new or changed hook | has a `Fires:` header matching `hooks.json`, a test under `__tests__/` or `archon-os/hooks/lib/__tests__/`, and exits cleanly on bad input instead of throwing | BLOCK |
| H5 | change touches `skills/`, `agents/`, `commands/` or `rules/` | the behavioural-eval workflow (`.github/workflows/behavioral-eval.yml`) is green on the PR; it needs an API key, so it is not run locally | BLOCK when those folders changed |
| H6 | `bash archon-os/scripts/ci/validate-toon.sh` | 0 errors (warnings were 261 on 09/12; must not rise) | BLOCK |

## Known baseline, measured 09/12/2026
- `npm test`: 106 suites, 1917 tests. In a clean environment (`env -i PATH=$PATH HOME=$HOME npx jest --config jest.config.cjs`) 1915 pass and 2 fail: two `findProjectRoot` cases in `archon-os/hooks/lib/__tests__/hook-runtime.test.cjs` return `<repo>/archon-os` instead of `<repo>`, because the nested plugin folder has its own `.claude/`. A third case also fails when the shell exports `ARCHON_PROJECT_ROOT` (the plugin sets it inside Claude Code sessions), so run the tests with a clean environment. These two reds already exist; fix them, do not add more.
- `npm run lint`: 0 errors, 100 warnings.
- CI validators in G1 and H6, and the hook-parity script: all exit 0.
- Not run locally: behavioural eval (H5), `npm audit` (advisory in CI).
- The repo has no build step and no type checker; hooks are plain CommonJS.

## Scorecard template
```
QC archon-os @ <short sha> · reviewer: <name> (not the author) · <date>
| ID | Result (PASS/FAIL/N-A, points) | Evidence (command -> output line) |
| B1 | PASS | npm run lint -> 0 errors, 100 warnings |
Total: BLOCK <passed>/<total> · SCORE <x>/16 (need 12) -> PASS / FAIL
```
