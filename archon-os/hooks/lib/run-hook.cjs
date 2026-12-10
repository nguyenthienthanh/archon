#!/usr/bin/env node
/**
 * run-hook.cjs — launch ONE hook script, behind the profile gate and watchdog.
 *
 *   node hooks/lib/run-hook.cjs <script.cjs> [args...]
 *
 * For the hooks hooks.json still starts as their own command (output budgets,
 * stdin streams, security gates kept out of shared chains). Chain members get
 * the same treatment inside dispatch.cjs; both ask lib/hook-flags.cjs.
 *
 *   - hook off (ARCHON_HOOK_PROFILE / ARCHON_DISABLED_HOOKS) → exit 0, silent,
 *     stdin left unread, script never loaded;
 *   - otherwise the parent-death / hard-deadline watchdog is armed and the
 *     script runs in THIS process as the main module, with its own argv, so its
 *     `require.main === module` guard fires and it reads fd 0 itself, exactly as
 *     when it was launched directly. Exit codes pass through untouched.
 *
 * Costs one module load, not a process: the process count per event is the
 * same as launching the script directly.
 */

'use strict';

const path = require('node:path');
const Module = require('node:module');

/**
 * Load `file` as if node had been started on it: process.mainModule points at
 * it while it loads (so require.main === module) and process.argv is
 * [node, file, ...argv]. Shared with dispatch.cjs.
 */
function loadAsMain(file, argv = []) {
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const savedMain = process.mainModule;
  const savedArgv = process.argv;
  process.mainModule = m;
  process.argv = [savedArgv[0], file, ...argv];
  try {
    m.load(file);
  } finally {
    process.mainModule = savedMain;
    process.argv = savedArgv;
  }
}

function main() {
  const [script, ...args] = process.argv.slice(2);
  if (!script) process.exit(0);
  const { isHookEnabled, hookIdOf } = require('./hook-flags.cjs');
  if (!isHookEnabled(hookIdOf(script))) process.exit(0);
  require('./safe-stdin.cjs').installHookWatchdog();
  loadAsMain(path.resolve(script), args);
}

if (require.main === module) main();

module.exports = { loadAsMain };
