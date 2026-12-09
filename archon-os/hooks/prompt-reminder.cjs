#!/usr/bin/env node
/**
 * UserPromptSubmit Hook - Inject reminders each prompt
 *
 * Reminds: TDD principles, current phase, approval gates
 * Lightweight: ~50 tokens max
 *
 * The reminder is injected into the MODEL's context
 * (hookSpecificOutput.additionalContext). It used to go to stderr with exit 0,
 * which Claude Code shows to nobody outside debug mode — so nothing was
 * injected at all.
 *
 * @version 1.2.0
 */

const { readSessionState } = require('./lib/config-utils.cjs');
const { readPromptFromStdin } = require('./lib/safe-stdin.cjs');

// Load session state
function loadSessionState() {
  const sessionId = process.ppid?.toString();
  return readSessionState(sessionId) || {};
}

// Check if TDD reminder needed
function needsTddReminder(userPrompt) {
  const codeKeywords = /\b(implement|create|add|build|fix|code|function|component|api)\b/i;
  return codeKeywords.test(userPrompt || '');
}

// Check if approval reminder needed
function needsApprovalReminder(state) {
  const approvalPhases = ['1', '3'];
  return state.phase && approvalPhases.includes(state.phase);
}

// Main execution
function main() {
  const state = loadSessionState();
  // Claude Code delivers the prompt as JSON on stdin; CLAUDE_USER_PROMPT is only
  // the TTY fallback (see lib/safe-stdin.cjs). Reading env alone meant userPrompt
  // was always '' in production, so the TDD reminder never fired.
  const userPrompt = readPromptFromStdin();
  const reminders = [];

  // TDD reminder for code tasks
  if (needsTddReminder(userPrompt)) {
    reminders.push('🧪 TDD: Write tests first');
  }

  // Approval gate reminder
  if (needsApprovalReminder(state)) {
    reminders.push(`🚦 Phase ${state.phase}: Requires approval`);
  }

  // Security reminder for sensitive operations
  if (/\b(auth|password|token|secret|api.?key|credential)\b/i.test(userPrompt)) {
    reminders.push('🔒 Security: Review before commit');
  }

  // Output reminders
  if (reminders.length > 0) {
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `💡 ${reminders.join(' | ')}` },
    }));
  }
}

// Export pure functions for tests; execute main() only when invoked directly.
if (require.main === module) {
  main();
} else {
  module.exports = { needsTddReminder, needsApprovalReminder, main };
}
