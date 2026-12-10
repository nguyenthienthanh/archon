#!/usr/bin/env node
/**
 * Archon OS - Instincts Hook
 *
 * Fires: SessionEnd (once per session, not per prompt or tool call)
 * Purpose: Learn lessons from the user's corrections in this session's
 *          transcript and keep them in the instinct store (lib/instincts.cjs).
 *
 * Replaces auto-learn (UserPromptSubmit), smart-learn and feedback-capture
 * (PostToolUse) and workflow-edit-learn (SessionStart). On its first run in a
 * project it imports what those hooks had cached, once.
 *
 * Reads the transcript from the last processed byte, so a resumed session that
 * ends again does not count the same correction twice.
 *
 * Disable: ARCHON_LEARNING_DISABLED=true (or ARCHON_LEARNING_ENABLED=false).
 * Inspect / edit what it learned: /archon learn instincts.
 *
 * Exit Codes:
 *   0 - always (non-blocking)
 */

'use strict';

const { readHookInputCompat, findProjectRoot } = require('./lib/hook-runtime.cjs');

function main() {
  try {
    const { isLearningEnabled } = require('./lib/learning.cjs');
    if (!isLearningEnabled()) process.exit(0);

    const input = readHookInputCompat();
    const root = findProjectRoot(input.cwd || undefined);
    const { getGitRemoteUrl } = require('./lib/config-utils.cjs');
    const inst = require('./lib/instincts.cjs');
    const res = inst.analyzeSession({
      root,
      transcriptPath: input.transcript_path || process.env.ARCHON_TRANSCRIPT_PATH || null,
      projectId: inst.projectId(root, getGitRemoteUrl()),
    });
    if (res.promoted.length) {
      process.stderr.write(`🧠 Instincts promoted to global: ${res.promoted.join(', ')}\n`);
    }
  } catch (e) {
    process.stderr.write(`instincts: ${e && e.message}\n`);
  }
  process.exit(0);
}

if (require.main === module) {
  main();
}
