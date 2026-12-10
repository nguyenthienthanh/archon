/**
 * packs.cjs — optional packs: which domain parts of the plugin a project gets.
 *
 *   ARCHON_PACKS unset | auto     detect from the project (default)
 *   ARCHON_PACKS=all              every pack (the behaviour before packs)
 *   ARCHON_PACKS=jira,design      exactly these (+ core); add `auto` to keep detection too
 *   ARCHON_PACKS=core | none      core only
 *
 * Membership and detection rules live in ONE table, hooks/packs.json. A
 * component it does not list is in `core` and always on. What each kind of
 * component can actually be switched off by (see hooks/README.md § Packs):
 *   - hooks:      skipped by hook-flags.isHookEnabled(), the one gate both
 *                 dispatch.cjs and run-hook.cjs ask;
 *   - mcpServers: tools hidden per project by `permissions.deny` rules that
 *                 scripts/project-packs.cjs writes (the server still starts —
 *                 Claude Code has no settings key that stops a plugin server);
 *   - skills, agents, commands: Claude Code cannot unload a plugin's skill or
 *                 agent per project, so session-start names the inactive ones
 *                 and agent-detector does not route to them.
 *
 * Never throws: a missing or broken table means "no packs", so everything is
 * core and runs, as before packs existed.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readRegularFile } = require('./safe-stdin.cjs');

const TABLE_FILE = path.join(__dirname, '..', 'packs.json');
const KINDS = ['hooks', 'skills', 'agents', 'commands', 'mcpServers'];
const CORE = 'core';

let cached = null;
/** The shipped table, `{ packs: {} }` when it cannot be read. */
function loadPacks() {
  if (cached) return cached;
  try {
    const parsed = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
    cached = parsed && parsed.packs && typeof parsed.packs === 'object' ? parsed : { packs: {} };
  } catch {
    cached = { packs: {} };
  }
  return cached;
}

const norm = (v) => String(v || '').trim().toLowerCase();
const listOf = (v) => (Array.isArray(v) ? v : []);

/** The pack one component belongs to: the pack that lists it, else core. */
function packOf(kind, name, table = loadPacks()) {
  for (const [id, pack] of Object.entries(table.packs || {})) {
    if (listOf(pack && pack[kind]).includes(name)) return id;
  }
  return CORE;
}

/** Exact entry name, or `stem.*` = `stem.` followed by any extension. */
function fileMatches(pattern, entries) {
  if (!pattern.endsWith('.*')) return entries.has(pattern);
  const stem = pattern.slice(0, -1); // keeps the dot: "playwright.config."
  for (const e of entries) if (e.startsWith(stem) && e.length > stem.length) return true;
  return false;
}

// dispatch.cjs asks once per chain member; a big package.json costs ~50 ms to
// parse. Keyed by the file's identity + size + mtime, so an edit is re-read.
const depsCache = new Map();

/** package.json deps; empty when absent, unreadable, not a regular file or > 1 MB. */
function readDeps(root) {
  const file = path.join(root, 'package.json');
  let key;
  try {
    const st = fs.statSync(file);
    key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return new Set();
  }
  const hit = depsCache.get(file);
  if (hit && hit.key === key) return hit.deps;
  let deps = new Set();
  const read = readRegularFile(file);
  if (read) {
    try {
      const pkg = JSON.parse(read.text);
      deps = new Set([...Object.keys((pkg && pkg.dependencies) || {}), ...Object.keys((pkg && pkg.devDependencies) || {})]);
    } catch { /* broken JSON = no deps */ }
  }
  depsCache.set(file, { key, deps });
  return deps;
}

/** Packs whose `detect` rules match the project at `root`. */
function detectPacks(root, env = process.env, table = loadPacks()) {
  let entries;
  try { entries = new Set(fs.readdirSync(root)); } catch { entries = new Set(); }
  let deps = null; // read only when a rule asks
  const found = new Set();
  const all = Object.entries(table.packs || {});

  for (const [id, pack] of all) {
    const d = (pack && pack.detect) || {};
    const hit =
      listOf(d.files).some((f) => fileMatches(String(f), entries)) ||
      listOf(d.env).some((k) => Boolean(env[k])) ||
      (listOf(d.deps).length > 0 && (deps || (deps = readDeps(root))) && listOf(d.deps).some((n) => deps.has(n)));
    if (hit) found.add(id);
  }
  // `packs`: active because another active pack needs it. Repeat to a fixed point.
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, pack] of all) {
      if (found.has(id)) continue;
      if (listOf(pack && pack.detect && pack.detect.packs).some((p) => found.has(p))) {
        found.add(id);
        changed = true;
      }
    }
  }
  return found;
}

/** Active packs for this environment and project; always includes core. */
function activePacks(env = process.env, root = process.cwd(), table = loadPacks()) {
  const known = Object.keys(table.packs || {});
  const raw = norm(env.ARCHON_PACKS);
  const words = raw ? raw.split(',').map(norm).filter(Boolean) : ['auto'];
  if (words.includes('all')) return new Set([CORE, ...known]);
  const active = new Set([CORE]);
  for (const w of words) if (known.includes(w)) active.add(w);
  if (words.includes('auto')) for (const p of detectPacks(root, env, table)) active.add(p);
  return active;
}

/** Inactive packs with the components each would add, in table order. */
function inactiveSummary(env = process.env, root = process.cwd(), table = loadPacks()) {
  const active = activePacks(env, root, table);
  return Object.entries(table.packs || {})
    .filter(([id]) => !active.has(id))
    .map(([id, pack]) => {
      const out = { pack: id, why: (pack && pack.why) || '' };
      for (const k of KINDS) if (listOf(pack && pack[k]).length) out[k] = listOf(pack[k]);
      return out;
    });
}

const LABEL = { hooks: 'hooks', skills: 'skills', agents: 'agents', commands: 'commands', mcpServers: 'mcp' };

/** The one session-start line; '' when every pack is active. */
function formatPacksLine(env = process.env, root = process.cwd(), table = loadPacks()) {
  const off = inactiveSummary(env, root, table);
  if (off.length === 0) return '';
  const parts = off.map((p) => {
    const what = KINDS.filter((k) => p[k]).map((k) => `${LABEL[k]}: ${p[k].join(', ')}`).join('; ');
    return what ? `${p.pack} (${what})` : p.pack;
  });
  return `📦 Packs — not used by this project: ${parts.join(' · ')}. ` +
    'Do not route to their skills or agents unless the user names one. ' +
    'Turn one on with ARCHON_PACKS=auto,<pack> (or all); /project init hides their MCP tools.';
}

module.exports = { TABLE_FILE, KINDS, CORE, loadPacks, packOf, detectPacks, activePacks, inactiveSummary, formatPacksLine };
