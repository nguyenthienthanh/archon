'use strict';

/**
 * jest.setup.cjs — runs in every worker before any test file is loaded.
 *
 * The suite is usually run from inside a Claude Code session that has this very
 * plugin installed, which means the host exports the plugin's own configuration:
 * ARCHON_PROJECT_ROOT, ARCHON_CLAUDE_SESSION_ID, ARCHON_TRANSCRIPT_PATH, and (from
 * the pre-v4 installed build) the legacy AF_* spellings of all of them. Tests that
 * assert the "nothing configured" path delete the ARCHON_* names in `beforeEach` —
 * and then hooks/lib/env-compat.cjs, which bridges AF_* onto ARCHON_* at require
 * time, puts the host's values straight back. A test asserting an unconfigured
 * default would silently exercise the developer's live session instead, and the
 * failure looks like a bug in the hook rather than a leak from the environment.
 *
 * Switching the bridge off for the whole suite removes the class rather than
 * patching each file: a test that wants the bridge's behaviour tests
 * applyEnvCompat() against an explicit object, which this does not touch.
 */

// The bridge only covers the legacy spellings. The canonical ARCHON_* names are
// inherited just the same — the plugin's SessionStart hook exports two dozen of
// them — and a hook that reads one directly picks up the host's value:
// findProjectRoot() returns ARCHON_PROJECT_ROOT before it looks at anything, so
// its marker-discovery tests failed in every shell opened by the plugin. Every
// inherited name goes, in every spelling. This runs before any test file loads,
// so a test that sets one deliberately (in the file, a beforeEach, or a child's
// env) is unaffected; what is removed is only what the developer's shell leaked.
// ARCHON_GATE_LEDGER is the exception: jest.config.cjs sets it (to keep test
// traffic out of the real gate-hit ledger), so it is the suite's value, not a leak.
for (const name of Object.keys(process.env)) {
  if (name === 'ARCHON_GATE_LEDGER') continue;
  if (/^(?:ARCHON|AF|AURA_FROG)_/.test(name)) delete process.env[name];
}

process.env.ARCHON_ENV_COMPAT_OFF = 'true';
