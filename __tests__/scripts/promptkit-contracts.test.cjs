/**
 * Contracts for the ECC-ported prompt mechanisms (wave "promptkit").
 *
 * These are instruction files, so the test pins the parts other files rely on:
 * a heading or table a caller points at disappearing would not fail anything
 * else — it would just go quiet.
 */
const fs = require('fs');
const path = require('path');

const PLUGIN = path.join(__dirname, '..', '..', 'archon-os');
const read = (rel) => fs.readFileSync(path.join(PLUGIN, rel), 'utf8');

describe('Phase 4 verification report (templates/code-review.md)', () => {
  const tpl = read('templates/code-review.md');

  it('has the six fixed steps in order, then the goal line', () => {
    const steps = ['1 Build:', '2 Types:', '3 Lint:', '4 Tests:', '5 Secret scan:', '6 Diff review:', 'Goal met:'];
    const at = steps.map((s) => tpl.indexOf(s));
    at.forEach((i, n) => expect({ step: steps[n], found: i >= 0 }).toEqual({ step: steps[n], found: true }));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('the secret-scan step names a script that exists', () => {
    expect(tpl).toContain('scripts/preflight/check-secret-patterns.sh');
    expect(fs.existsSync(path.join(PLUGIN, 'scripts', 'preflight', 'check-secret-patterns.sh'))).toBe(true);
  });

  it('the Phase 4 doc points at that one template instead of keeping its own copy', () => {
    const doc = read('docs/phases/PHASE_4_REFACTOR_REVIEW.MD');
    expect(doc).toContain('templates/code-review.md');
    expect(doc).not.toContain('Type "approve" → Proceed to Phase 5');
  });
});

describe('code-reviewer large diff mode', () => {
  const skill = read('skills/code-reviewer/SKILL.md');

  it('fans out by aspect, merges by evidence, and sends blockers through independent-verifier', () => {
    expect(skill).toContain('## Large diff mode');
    expect(skill).toMatch(/in parallel/i);
    expect(skill).toMatch(/merge by evidence/i);
    expect(skill).toContain('skills/independent-verifier/SKILL.md');
    expect(fs.existsSync(path.join(PLUGIN, 'skills', 'independent-verifier', 'SKILL.md'))).toBe(true);
  });

  it('uncertainty never clears a blocker', () => {
    expect(skill).toMatch(/Uncertainty never clears a blocker/);
  });
});

describe('build-error-resolver agent', () => {
  const agent = read('agents/build-error-resolver.md');
  const fm = agent.split('---')[1];

  it('follows the agent frontmatter schema: name, description, Skill tool, no pinned model', () => {
    expect(fm).toMatch(/^name: build-error-resolver$/m);
    expect(fm).toMatch(/^description: ".+"$/m);
    expect(fm).toMatch(/^tools: .*\bSkill\b/m);
    expect(fm).not.toMatch(/^model:/m);
  });

  it('forbids architecture changes and suppression-as-fix', () => {
    expect(agent).toMatch(/Never touch architecture/);
    expect(agent).toMatch(/@ts-ignore/);
  });

  it('is in the AGENTS.md process table', () => {
    expect(read('AGENTS.md')).toMatch(/^\s+\d+,build-error-resolver,/m);
  });
});

describe('search-first decision table lives in Rule 0 (no new rule)', () => {
  it('reuse / extend / compose / write-new are in simplicity-over-complexity.md', () => {
    const rule = read('rules/core/simplicity-over-complexity.md');
    for (const move of ['REUSE', 'EXTEND', 'COMPOSE', 'WRITE NEW']) expect(rule).toContain(move);
    expect(fs.existsSync(path.join(PLUGIN, 'rules', 'core', 'search-first.md'))).toBe(false);
  });
});

describe('agent-detector model routing hint', () => {
  const skill = read('skills/agent-detector/SKILL.md');

  it('defaults to sonnet and escalates on the first failure or more than 5 files', () => {
    expect(skill).toMatch(/model_hint\[3\]/);
    expect(skill).toMatch(/sonnet/);
    expect(skill).toMatch(/First attempt failed/);
    expect(skill).toMatch(/more than 5 files/);
  });

  it('the core routing rule points at that table instead of contradicting it', () => {
    const rule = read('rules/core/small-to-large-routing.md');
    expect(rule).toContain('`skills/agent-detector/SKILL.md` § Model Selection');
    expect(rule).not.toMatch(/no escalation to a named model/);
  });
});
