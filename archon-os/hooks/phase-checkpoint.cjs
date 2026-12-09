#!/usr/bin/env node
/**
 * PreToolUse Hook - opt-in git snapshot before a workflow phase
 *
 * OFF by default. With ARCHON_CHECKPOINT=true, the first Write/Edit of workflow
 * phase 2, 3 or 4 saves the working tree as a commit object under
 *
 *     refs/archon/checkpoints/pre-phase-<N>-<YYYYMMDD>T<HHMMSS>Z
 *
 * so the phase can be rolled back on its own.
 *
 * What it deliberately does NOT do (it used to, on every workflow):
 *   - commit to the current branch — history is not touched, HEAD does not move
 *   - `git add -A` into the user's index — the tree is built in a throwaway
 *     index (GIT_INDEX_FILE), so what is staged stays exactly as staged and the
 *     real index.lock is never taken
 *   - run or bypass commit hooks — no `git commit` is involved at all
 *
 * The snapshot holds every file that is not ignored, tracked or not. Anything
 * secret that is not in .gitignore therefore lands in the local object store,
 * which is why this is opt-in. The refs are local: a plain `git push` does not
 * send refs/archon/*.
 *
 * Using a checkpoint:
 *   list     git for-each-ref refs/archon/checkpoints
 *   inspect  git diff <ref>            (or: git show --stat <ref>)
 *   restore  git restore --source=<ref> --worktree -- .
 *   discard  git update-ref -d <ref>
 *
 * Trigger: phase in the session's workflow state
 * Exit: 0 always (non-blocking — the checkpoint is best-effort)
 *
 * @version 2.0.0
 */

'use strict';

require('./lib/env-compat.cjs'); // legacy AF_CHECKPOINT → ARCHON_CHECKPOINT

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { readSessionState, resolveSessionId } = require('./lib/config-utils.cjs');
const { findProjectRoot } = require('./lib/hook-runtime.cjs');

const CHECKPOINT_REF_PREFIX = 'refs/archon/checkpoints/';
const CHECKPOINT_PHASES = ['2', '3', '4'];

// The snapshot is machine-made and never lands on a branch, so it carries its
// own identity: no dependency on user.name / user.email being configured, and
// no chance of it being mistaken for something the user committed.
const IDENTITY = { name: 'Archon OS checkpoint', email: 'checkpoint@archon-os.invalid' };

// Explicit opt-in only; unset or any falsy spelling is OFF. Same reading as the
// other default-off gates (lib/reflection-queue.cjs).
function isEnabled(env = process.env) {
  const raw = env.ARCHON_CHECKPOINT;
  if (raw == null) return false;
  const v = String(raw).trim().toLowerCase();
  return !(v === '' || v === '0' || v === 'false' || v === 'off' || v === 'no');
}

function getWorkflowState() {
  try {
    return readSessionState(resolveSessionId()) || {};
  } catch { /* session state unavailable - non-blocking */ }
  return {};
}

/**
 * Atomically claim a checkpoint key so concurrent async hook instances (one per
 * Write/Edit) take one snapshot per workflow phase, not one each. The claim
 * file stays, which is also what stops later edits in the same phase from
 * snapshotting again. Returns false if the key is already claimed.
 */
function claimCheckpoint(cacheKey) {
  try {
    const dir = path.join(findProjectRoot(), '.claude', 'cache');
    fs.mkdirSync(dir, { recursive: true });
    const claim = path.join(dir, `archon-checkpoint-${cacheKey.replace(/[^\w.-]/g, '_')}.claim`);
    fs.closeSync(fs.openSync(claim, 'wx'));
    return true;
  } catch { return false; }
}

/**
 * Snapshot the working tree of the repository at `cwd` into a new ref and
 * return the ref name. Throws when `cwd` is not a git work tree or git fails.
 *
 * Reads the working tree and writes objects plus one ref under
 * refs/archon/checkpoints/. HEAD, the current branch, the index and the files
 * on disk are not modified.
 */
function createCheckpoint(phase, { cwd = process.cwd(), env = process.env, now = new Date() } = {}) {
  const git = (args, extraEnv) => execFileSync('git', args, {
    cwd,
    env: extraEnv ? { ...env, ...extraEnv } : env,
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const tmpIndex = path.join(gitDir, `archon-checkpoint-index.${process.pid}`);
  const withTmpIndex = { GIT_INDEX_FILE: tmpIndex };

  try {
    // Start from a copy of the real index: it carries the stat cache, so the
    // `add` below only hashes files that actually changed. The real index is
    // replaced by rename, never written in place, so a copy is always whole.
    const realIndex = path.resolve(cwd, git(['rev-parse', '--git-path', 'index']));
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIndex);

    git(['add', '-A'], withTmpIndex);
    const tree = git(['write-tree'], withTmpIndex);

    let parent = null;
    try { parent = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']); }
    catch { /* no commits yet — the snapshot is a root commit */ }

    const commit = git([
      'commit-tree', tree,
      ...(parent ? ['-p', parent] : []),
      '--no-gpg-sign',
      '-m', `[archon-os] checkpoint: pre-phase-${phase}`,
    ], {
      GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email,
    });

    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const ref = `${CHECKPOINT_REF_PREFIX}pre-phase-${phase}-${stamp}`;
    git(['update-ref', ref, commit]);
    return ref;
  } finally {
    for (const leftover of [tmpIndex, `${tmpIndex}.lock`]) {
      try { fs.rmSync(leftover, { force: true }); } catch { /* best-effort */ }
    }
  }
}

function main() {
  if (!isEnabled()) process.exit(0);

  const state = getWorkflowState();
  const phase = String(state.phase || '');
  if (!CHECKPOINT_PHASES.includes(phase)) process.exit(0);

  const cacheKey = `${state.workflowId || 'unknown'}-phase-${phase}`;
  if (!claimCheckpoint(cacheKey)) process.exit(0);

  try {
    const ref = createCheckpoint(phase);
    console.log(JSON.stringify({
      systemMessage: `📌 Checkpoint saved: ${ref} (restore: git restore --source=${ref} --worktree -- .)`,
    }));
  } catch (e) {
    // Checkpoint failed — non-blocking, don't stop the workflow
    if (process.env.ARCHON_DEBUG === 'true') {
      console.error(`[archon-debug] Checkpoint failed: ${e.message}`);
    }
  }

  process.exit(0);
}

if (require.main === module) {
  main();
} else {
  module.exports = { isEnabled, createCheckpoint, CHECKPOINT_REF_PREFIX };
}
