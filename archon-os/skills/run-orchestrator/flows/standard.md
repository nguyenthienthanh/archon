# Standard flow — one agent, inline

Load after `SKILL.md` Steps 0–1, for runs sized **standard**. No subagent fan-out; at most one approval gate (only where the intent row names it). The main thread does the work as the agent `agent-detector` picked.

Announce once: `🛠 Dispatching <agent> (standard / single-agent inline).`

## Before editing

Ask the 3 probes of `rules/workflow/requirement-challenger.md` (scope and non-goals · failure modes · dependencies) and offer 2 trade-off approaches — unless the request already answers them or carries a force prefix (`must do:` / `just do:` / `exactly:`). If the request has no testable outcome, ask for one first (rubric: `rules/core/prompt-validation.md`).

## Intent → steps

Match the task's verbs; first hit wins.

```toon
intent[8]{keywords,flow,steps}:
  "fix / bug / broken / crash / error / not working",bugfix,"bugfix-quick skill: investigate → test RED → fix GREEN → verify"
  "implement / build / create / add feature / new",feature-standard,"short design note, user confirms (the one gate) → test RED → build GREEN → review → finalize"
  "refactor / cleanup / restructure / improve code",refactor,"analyze → plan → tests green before → refactor → tests green after (refactor-expert skill)"
  "test / coverage / unit test / e2e / add tests",test,"test-writer skill: detect framework → pick layer → write → verify coverage"
  "security / audit / vulnerability / scan / owasp",security,"deps + SAST + secrets + OWASP Top 10 → report (security agent, read-only)"
  "review / check code / code review",review,"code-reviewer skill: 8 aspects, evidence + failure scenario per finding"
  "deploy / docker / cicd / kubernetes",deploy,"detect platform → config → scripts → guide (devops agent)"
  "quality / lint / complexity / debt",quality,"lint + format + type check + coverage + complexity → report"
```

- **bugfix** keeps `run-state.json#current_step` in sync (`investigate` → `test-red` → `fix-green` → `verify`). Intermittent, racy, or resisting the quick fix → `deep-debugging` skill.
- **feature-standard** follows the phase-mask rule in `SKILL.md`: the failing test comes before the code. If the work grows past 5 files or needs a design decision the user should approve, say so and switch to `flows/deep.md`.
- **security / review / quality** write no code; their report is the deliverable.

## Done means

Run the tests, read the output, then report — a pass with no pass count is 0 tests collected (`rules/core/verification.md`). Lint what you touched (`rules/workflow/post-implementation-linting.md`). Set `status: done` in run state; anchored runs also update the plan (`operations.md` § Feature link).
