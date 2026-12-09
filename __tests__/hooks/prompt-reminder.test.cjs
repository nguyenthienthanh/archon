/**
 * Tests for archon-os/hooks/prompt-reminder.cjs
 * Pure-function tests via require()-from-source (no re-declaration).
 */

jest.mock('../../archon-os/hooks/lib/config-utils.cjs', () => ({
  readSessionState: jest.fn(() => ({})),
}));

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  needsTddReminder,
  needsApprovalReminder,
} = require('../../archon-os/hooks/prompt-reminder.cjs');

const HOOK = path.join(__dirname, '..', '..', 'archon-os', 'hooks', 'prompt-reminder.cjs');

describe('prompt-reminder', () => {
  describe('needsTddReminder', () => {
    ['implement user login', 'create component', 'add validation', 'build dashboard',
     'fix the bug', 'write a function', 'refactor component', 'design api'].forEach(p => {
      it(`triggers on "${p}"`, () => expect(needsTddReminder(p)).toBe(true));
    });

    it('is case-insensitive', () => {
      expect(needsTddReminder('IMPLEMENT login')).toBe(true);
      expect(needsTddReminder('Build something')).toBe(true);
    });

    it('does NOT trigger without code keywords', () => {
      expect(needsTddReminder('what time is it')).toBe(false);
      expect(needsTddReminder('explain the design pattern')).toBe(false);
    });

    it('handles empty/null input safely', () => {
      expect(needsTddReminder('')).toBe(false);
      expect(needsTddReminder(undefined)).toBe(false);
      expect(needsTddReminder(null)).toBe(false);
    });
  });

  describe('needsApprovalReminder', () => {
    it('triggers on phase 1', () => expect(needsApprovalReminder({ phase: '1' })).toBe(true));
    it('triggers on phase 3', () => expect(needsApprovalReminder({ phase: '3' })).toBe(true));
    it('does NOT trigger on phase 2', () => expect(needsApprovalReminder({ phase: '2' })).toBe(false));
    it('does NOT trigger on phase 4', () => expect(needsApprovalReminder({ phase: '4' })).toBe(false));
    it('does NOT trigger on phase 5', () => expect(needsApprovalReminder({ phase: '5' })).toBe(false));
    it('does NOT trigger when phase missing', () => expect(needsApprovalReminder({})).toBeFalsy());
  });

  // Regression: Claude Code delivers the prompt as JSON on stdin, NOT via
  // CLAUDE_USER_PROMPT. Reading the env var alone left the prompt empty in
  // production, so the TDD reminder never fired. Spawn the hook the way the
  // runtime does and assert the reminder reaches the MODEL: on UserPromptSubmit
  // that is hookSpecificOutput.additionalContext. stderr with exit 0 — where it
  // used to go — is shown to nobody.
  describe('end-to-end (stdin JSON — production path)', () => {
    function runHook(prompt) {
      return spawnSync('node', [HOOK], {
        input: JSON.stringify({ prompt }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_USER_PROMPT: '' },
        timeout: 10000,
        killSignal: 'SIGKILL',
      });
    }

    it('injects the TDD reminder as additionalContext for a code prompt', () => {
      const r = runHook('implement user login feature');
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(JSON.parse(r.stdout)).toEqual({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '💡 🧪 TDD: Write tests first' },
      });
    });

    it('joins several reminders into one line', () => {
      const out = JSON.parse(runHook('fix the password check').stdout);
      expect(out.hookSpecificOutput.additionalContext).toBe('💡 🧪 TDD: Write tests first | 🔒 Security: Review before commit');
    });

    it('stays silent for a non-code prompt read from stdin', () => {
      const r = runHook('what time is it');
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
    });
  });

  // thinking-boost and prompt-reminder share the blocking UserPromptSubmit
  // chain, so they share one stdout. Claude Code needs ONE JSON document.
  describe('the UserPromptSubmit chain as registered in hooks.json', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const hooksJson = require('../../archon-os/hooks/hooks.json');
    const PLUGIN_ROOT = path.join(__dirname, '..', '..', 'archon-os');
    let project;

    beforeEach(() => {
      project = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-chain-'));
    });
    afterEach(() => {
      fs.rmSync(project, { recursive: true, force: true });
    });

    function runChain(prompt, env = {}) {
      const blocking = hooksJson.hooks.UserPromptSubmit[0].hooks.filter((h) => !h.async);
      expect(blocking).toHaveLength(1);
      return spawnSync('bash', ['-c', blocking[0].command], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt }),
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: project, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, ARCHON_PROJECT_ROOT: project, ...env },
        timeout: 20000,
      });
    }

    it('hands the model the thinking hint and the reminders in one JSON document', () => {
      const r = runChain('implement the payment webhook');
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      const out = JSON.parse(r.stdout);
      expect(out.systemMessage).toBeUndefined();
      expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
      const lines = out.hookSpecificOutput.additionalContext.split('\n');
      expect(lines[0]).toMatch(/^Think extremely carefully\./); // "payment" is a critical pattern
      expect(lines[1]).toBe('💡 🧪 TDD: Write tests first');
    });

    it('gives a plain question only the default thinking hint', () => {
      const out = JSON.parse(runChain('what time is it').stdout);
      expect(out).toEqual({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Think step-by-step. Consider edge cases.' },
      });
    });

    it('ARCHON_THINKING_BOOST=0 still switches the hint off, on its own', () => {
      const out = JSON.parse(runChain('implement a parser', { ARCHON_THINKING_BOOST: '0' }).stdout);
      expect(out.hookSpecificOutput.additionalContext).toBe('💡 🧪 TDD: Write tests first');
    });
  });
});
