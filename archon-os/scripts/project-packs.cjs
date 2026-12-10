#!/usr/bin/env node
/**
 * project-packs.cjs — `/project init` step: show which optional packs this
 * project uses, and hide the MCP tools of the ones it does not.
 *
 * Packs and their detection rules live in hooks/packs.json (hooks/lib/packs.cjs
 * reads them). What Claude Code lets a project switch off for a PLUGIN's MCP
 * server is limited, and this only does the documented part:
 *   - `permissions.deny` with `mcp__plugin_<plugin>_<server>__*` in
 *     .claude/settings.local.json — a bare-name glob deny removes the tools
 *     from Claude's context (code.claude.com/docs/en/permissions);
 *   - the server process itself still starts. `disabledMcpjsonServers` covers
 *     only a project's own .mcp.json, and the per-project switch for a plugin
 *     server is the `/mcp` panel (saved in ~/.claude.json, which this never
 *     edits) — so the script prints which servers to toggle there.
 *
 * Its own deny rules are recomputed on every --write (a pack that became
 * active gets its tools back). Which rules are its own is recorded in
 * .claude/cache/packs-managed-deny.json, not in the settings file (that schema
 * is Claude Code's): only rules it added are ever removed, so a user's identical
 * rule survives. It refuses to write through a symlinked .claude,
 * settings.local.json or cache path, and writes via temp file + rename,
 * keeping the file's indentation.
 *
 * Usage: project-packs.cjs [--dir <repo>] [--write] [--json]
 * Exit:  0 ok | 2 usage / unreadable settings / symlinked target
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const packs = require('../hooks/lib/packs.cjs');
const { readRegularFile } = require('../hooks/lib/safe-stdin.cjs');

const PLUGIN_ROOT = path.join(__dirname, '..');

function pluginName() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).name || 'archon-os';
  } catch {
    return 'archon-os';
  }
}

const ruleFor = (plugin, server) => `mcp__plugin_${plugin}_${server}__*`;

/**
 * Settings with `wanted` deny rules present, and the rules this script owns.
 * `managed` = the rules it added on earlier runs: only those are ever removed.
 * A wanted rule already in the file that it did not add is the user's — kept,
 * and never claimed. Every other rule stays in order.
 *
 * @returns {{settings: object, managed: string[]}}
 */
function mergeDeny(settings, managed, wanted) {
  const want = new Set(wanted);
  const owned = new Set(managed);
  const perms = { ...((settings && settings.permissions) || {}) };
  const current = Array.isArray(perms.deny) ? perms.deny : [];
  const kept = current.filter((r) => !(owned.has(r) && !want.has(r)));
  const added = wanted.filter((r) => !kept.includes(r));
  perms.deny = [...kept, ...added];
  const nowOwned = wanted.filter((r) => added.includes(r) || (owned.has(r) && kept.includes(r)));
  return { settings: { ...(settings || {}), permissions: perms }, managed: nowOwned };
}

// The settings schema is Claude Code's; ownership lives beside it, not in it.
const MANAGED_FILE = path.join('cache', 'packs-managed-deny.json');

function fail(msg) {
  process.stderr.write(`${msg} — nothing written\n`);
  process.exit(2);
}

/** Refuse any path component under the project that is a symlink: a write would land elsewhere. */
function assertNoSymlink(root, rel) {
  let p = root;
  for (const part of rel.split(path.sep)) {
    p = path.join(p, part);
    let st;
    try { st = fs.lstatSync(p); } catch { return; } // missing from here on: created as real dirs/files
    if (st.isSymbolicLink()) fail(`${p} is a symlink; refusing to write through it`);
  }
}

function readJsonFile(file, fallback) {
  if (!fs.existsSync(file)) return { data: fallback, text: '' };
  const read = readRegularFile(file);
  if (!read) fail(`cannot read ${file}: not a regular file or larger than 1 MB — fix or remove it`);
  try {
    return { data: JSON.parse(read.text), text: read.text };
  } catch (e) {
    return fail(`cannot read ${file}: ${e.message} — fix or remove it`);
  }
}

/** The indent the file already uses (tab or N spaces); 2 spaces for a new file. */
function indentOf(text) {
  const m = text.match(/^([ \t]+)"/m);
  return m ? m[1] : 2;
}

// Temp file in the same directory + rename: a crash leaves the old file or the new one, never half.
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    fail(`cannot write ${file}: ${e.message}`);
  }
}

function parseArgs(argv) {
  const a = { dir: '.', write: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') a.dir = argv[++i];
    else if (argv[i] === '--write') a.write = true;
    else if (argv[i] === '--json') a.json = true;
    else return null;
  }
  return a.dir ? a : null;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    process.stderr.write('usage: project-packs.cjs [--dir <repo>] [--write] [--json]\n');
    process.exit(2);
  }
  const root = path.resolve(args.dir);
  // Same env the hooks see: process env, then the project's .env files.
  try { require('../hooks/lib/env-resolver.cjs').loadProjectEnv(root); } catch { /* optional */ }

  const table = packs.loadPacks();
  const active = packs.activePacks(process.env, root, table);
  const all = Object.keys(table.packs);
  const inactive = all.filter((p) => !active.has(p));
  const serversOf = (ids) => ids.flatMap((id) => table.packs[id].mcpServers || []);
  const plugin = pluginName();
  const offServers = serversOf(inactive);

  let wrote = null;
  if (args.write) {
    const settingsRel = path.join('.claude', 'settings.local.json');
    const managedRel = path.join('.claude', MANAGED_FILE);
    assertNoSymlink(root, settingsRel);
    assertNoSymlink(root, managedRel);
    const file = path.join(root, settingsRel);
    const managedFile = path.join(root, managedRel);
    const { data: current, text } = readJsonFile(file, {});
    const { data: prev } = readJsonFile(managedFile, { rules: [] });
    const managed = Array.isArray(prev && prev.rules) ? prev.rules.filter((r) => typeof r === 'string') : [];
    const next = mergeDeny(current, managed, offServers.map((s) => ruleFor(plugin, s)));
    if (JSON.stringify(next.settings) !== JSON.stringify(current)) {
      writeAtomic(file, `${JSON.stringify(next.settings, null, indentOf(text))}\n`);
      wrote = file;
    }
    if (JSON.stringify(next.managed) !== JSON.stringify(managed)) {
      writeAtomic(managedFile, `${JSON.stringify({ rules: next.managed }, null, 2)}\n`);
    }
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ active: [...active].sort(), inactive, hiddenMcpServers: offServers, wrote }, null, 2)}\n`);
    return;
  }
  const lines = [`Packs active: ${[...active].join(', ')}`];
  if (inactive.length) lines.push(`Packs not used here: ${inactive.join(', ')} (turn one on: ARCHON_PACKS=auto,<pack>; everything: ARCHON_PACKS=all)`);
  if (args.write) lines.push(wrote ? `Updated ${wrote} (permissions.deny for the MCP tools of unused packs)` : 'Settings already up to date.');
  if (offServers.length) {
    lines.push(`Their MCP servers still start; to stop them in this project, toggle off in /mcp: ${offServers.map((s) => `plugin:${plugin}:${s}`).join(', ')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (require.main === module) main();

module.exports = { mergeDeny, ruleFor };
