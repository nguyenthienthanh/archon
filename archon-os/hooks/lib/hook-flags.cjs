/**
 * hook-flags.cjs — which hooks run: profiles and per-hook disables.
 *
 *   ARCHON_HOOK_PROFILE=minimal|standard|strict   (default standard)
 *   ARCHON_DISABLED_HOOKS=id1,id2                  (always wins)
 *   ARCHON_PACKS=auto|all|<pack>,…                 (hooks in an inactive optional
 *                                                  pack are skipped; lib/packs.cjs)
 *
 * A hook's id is its script name without `.cjs` (dispatch spec `>scout-block+…`
 * → `scout-block`; built-in `:learning` → `learning`; run-hook
 * `…/scripts/verify-claim.cjs` → `verify-claim`). The profiles each id runs
 * under, and why, live in ONE table: hooks/hook-profiles.json.
 * scripts/ci/validate-hook-profiles.cjs keeps that table and hooks.json in step.
 *
 * Applied in exactly two places, both through isHookEnabled():
 *   - hooks/dispatch.cjs, per chain member;
 *   - hooks/lib/run-hook.cjs, for hooks hooks.json launches as their own command.
 *
 * Idea and semantics from ECC's scripts/lib/hook-flags.js (ECC_HOOK_PROFILE /
 * ECC_DISABLED_HOOKS). An id with no entry runs under standard and strict.
 * No stdin, never throws on a missing/broken table. Its one output: a stderr
 * line, once per process, when ARCHON_DISABLED_HOOKS switches off a hook marked
 * "failClosed" (a security gate).
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const packs = require('./packs.cjs');

const VALID_PROFILES = ['minimal', 'standard', 'strict'];
const DEFAULT_PROFILES = ['standard', 'strict'];
const TABLE_FILE = path.join(__dirname, '..', 'hook-profiles.json');

let table = null;
function loadTable() {
  if (table) return table;
  try {
    const parsed = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
    table = parsed && typeof parsed.hooks === 'object' && parsed.hooks ? parsed.hooks : {};
  } catch {
    table = {};
  }
  return table;
}

const normalizeId = (v) => String(v || '').trim().toLowerCase();

function getHookProfile(env = process.env) {
  const raw = normalizeId(env.ARCHON_HOOK_PROFILE);
  return VALID_PROFILES.includes(raw) ? raw : 'standard';
}

function getDisabledHookIds(env = process.env) {
  return new Set(String(env.ARCHON_DISABLED_HOOKS || '').split(',').map(normalizeId).filter(Boolean));
}

function profilesFor(id) {
  const entry = loadTable()[id];
  const list = entry && Array.isArray(entry.profiles) ? entry.profiles.filter((p) => VALID_PROFILES.includes(p)) : [];
  return list.length ? list : DEFAULT_PROFILES;
}

// Gates already reported in this process, so a chain asking twice prints once.
const warnedGates = new Set();

/** Should the hook with this id run, given the environment? */
function isHookEnabled(hookId, env = process.env) {
  const id = normalizeId(hookId);
  if (!id) return true;
  if (getDisabledHookIds(env).has(id)) {
    // Switching a security gate off must not be silent. One stderr line per
    // gate per process (= per hook invocation); never on stdout, which some
    // events parse.
    if (isFailClosed(id) && !warnedGates.has(id)) {
      warnedGates.add(id);
      process.stderr.write(`[archon] security gate "${id}" is disabled by ARCHON_DISABLED_HOOKS — its checks are not running\n`);
    }
    return false;
  }
  if (!profilesFor(id).includes(getHookProfile(env))) return false;
  // Optional packs (hooks/packs.json): a hook in a pack the project does not
  // use is skipped. Core hooks never pay for detection.
  const pack = packs.packOf('hooks', id);
  if (pack === packs.CORE) return true;
  const root = env.ARCHON_PROJECT_ROOT
    ? path.resolve(env.ARCHON_PROJECT_ROOT)
    : require('./hook-runtime.cjs').findProjectRoot();
  return packs.activePacks(env, root).has(pack);
}

/**
 * A fail-closed hook is a blocking gate: when it cannot read its input (over
 * the stdin cap) the call is refused instead of waved through. Marked by
 * `"failClosed": true` in hook-profiles.json.
 */
function isFailClosed(hookId) {
  const entry = loadTable()[normalizeId(hookId)];
  return Boolean(entry && entry.failClosed === true);
}

/** Id of a script path or dispatch spec name. */
function hookIdOf(nameOrPath) {
  return path.basename(String(nameOrPath)).replace(/^:/, '').replace(/\.cjs$/, '');
}

/**
 * The hook ids one hooks.json command starts: every spec of a dispatch.cjs
 * call, or the script a lib/run-hook.cjs call launches. [] for anything else.
 */
function hookIdsInCommand(command) {
  const cmd = String(command || '');
  const tokens = (rest) => (rest.match(/'[^']*'|"[^"]*"|[^\s'"]+/g) || []).map((t) => t.replace(/^['"]|['"]$/g, ''));

  const d = cmd.search(/hooks\/dispatch\.cjs/);
  if (d !== -1) {
    return tokens(cmd.slice(d + 'hooks/dispatch.cjs'.length).replace(/^["']/, ''))
      .map((t) => t.replace(/^>/, '').split('+')[0])
      .filter((name) => /^:?[A-Za-z0-9_-]+$/.test(name))
      .map(hookIdOf);
  }
  const r = cmd.search(/hooks\/lib\/run-hook\.cjs/);
  if (r !== -1) {
    const script = tokens(cmd.slice(r + 'hooks/lib/run-hook.cjs'.length).replace(/^["']/, ''))[0];
    return script ? [hookIdOf(script)] : [];
  }
  return [];
}

module.exports = {
  isFailClosed,
  VALID_PROFILES,
  TABLE_FILE,
  getHookProfile,
  getDisabledHookIds,
  isHookEnabled,
  hookIdOf,
  hookIdsInCommand,
};
