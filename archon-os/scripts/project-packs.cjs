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
 * active gets its tools back); every other rule in the file is left alone.
 *
 * Usage: project-packs.cjs [--dir <repo>] [--write] [--json]
 * Exit:  0 ok | 2 usage / unreadable settings
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const packs = require('../hooks/lib/packs.cjs');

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
 * Settings with this script's deny rules recomputed: one per inactive pack
 * server, none for the other pack servers, every unrelated rule kept in order.
 */
function mergeDeny(settings, packServers, inactiveServers, plugin) {
  const mine = new Set(packServers.map((s) => ruleFor(plugin, s)));
  const perms = { ...((settings && settings.permissions) || {}) };
  const kept = (Array.isArray(perms.deny) ? perms.deny : []).filter((r) => !mine.has(r));
  perms.deny = [...kept, ...inactiveServers.map((s) => ruleFor(plugin, s))];
  return { ...(settings || {}), permissions: perms };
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
    const file = path.join(root, '.claude', 'settings.local.json');
    let current = {};
    try {
      if (fs.existsSync(file)) current = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      process.stderr.write(`cannot read ${file}: ${e.message} — fix or remove it, nothing written\n`);
      process.exit(2);
    }
    const next = mergeDeny(current, serversOf(all), offServers, plugin);
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
      wrote = file;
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
