#!/usr/bin/env node
/**
 * validate-packs.cjs — CI gate for hooks/packs.json (optional packs).
 *
 * Every hook, skill, agent, command and MCP server belongs to exactly one
 * pack: the pack that lists it, or `core` when none does. This fails (exit 1)
 * when
 *   - a pack lists a name that does not exist on disk (stale);
 *   - a name is listed in more than one pack;
 *   - a hook that runs under the minimal profile or is fail-closed (a safety
 *     gate) is moved out of core — a project must never lose a gate by not
 *     using a framework;
 *   - a pack is called `core`, has an unknown key, no `why`, no member, no
 *     detect rule, or a detect.packs naming an unknown pack.
 *
 * The population is read from the filesystem — hooks from hooks.json (the
 * same hookIdsInCommand() the runtime uses), skills from skills/<name>/SKILL.md,
 * agents from agents/*.md, commands from commands/*.md, MCP servers from
 * .mcp.json — never listed by hand.
 *
 * USAGE  node archon-os/scripts/ci/validate-packs.cjs
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hookIdsInCommand, TABLE_FILE: PROFILES_FILE } = require('../../hooks/lib/hook-flags.cjs');
const { KINDS, CORE, TABLE_FILE } = require('../../hooks/lib/packs.cjs');

const ROOT = path.join(__dirname, '..', '..');
const DETECT_KEYS = ['files', 'deps', 'env', 'packs'];
const PACK_KEYS = new Set(['why', 'detect', ...KINDS]);

const mdNames = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));

/** What exists on disk, per component kind. */
function population(root = ROOT) {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  const hooks = new Set();
  for (const groups of Object.values(hooksJson.hooks || {})) {
    for (const g of groups || []) for (const h of g.hooks || []) for (const id of hookIdsInCommand(h.command)) hooks.add(id);
  }
  const skillsDir = path.join(root, 'skills');
  const skills = fs.readdirSync(skillsDir).filter((d) => fs.existsSync(path.join(skillsDir, d, 'SKILL.md')));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
  return {
    hooks: [...hooks],
    skills,
    agents: mdNames(path.join(root, 'agents')),
    commands: mdNames(path.join(root, 'commands')),
    mcpServers: Object.keys(mcp.mcpServers || {}),
  };
}

/** Hook ids that must stay in core: fail-closed, or run under minimal. */
function gateHooks(profilesTable) {
  const out = new Set();
  for (const [id, e] of Object.entries((profilesTable && profilesTable.hooks) || {})) {
    if (e && (e.failClosed === true || (Array.isArray(e.profiles) && e.profiles.includes('minimal')))) out.add(id);
  }
  return out;
}

/** @returns {string[]} one line per problem, [] when clean */
function findPackIssues(table, pop, gates) {
  const issues = [];
  const packs = (table && table.packs) || {};
  const ids = Object.keys(packs);
  const owners = new Map(); // "kind\0name" -> [pack ids]

  for (const id of ids) {
    const p = packs[id] || {};
    if (id === CORE) { issues.push(`${CORE}: the name is reserved for everything the table does not list`); continue; }
    const unknown = Object.keys(p).filter((k) => !PACK_KEYS.has(k));
    if (unknown.length) { issues.push(`${id}: unknown key "${unknown[0]}" (allowed: ${[...PACK_KEYS].join(', ')})`); continue; }
    if (!(typeof p.why === 'string' && p.why.trim())) { issues.push(`${id}: why (one-line purpose) is missing`); continue; }
    if (!KINDS.some((k) => Array.isArray(p[k]) && p[k].length)) { issues.push(`${id}: lists no component`); continue; }
    const d = p.detect || {};
    if (!DETECT_KEYS.some((k) => Array.isArray(d[k]) && d[k].length)) { issues.push(`${id}: detect has no rule, so auto-detection can never turn it on`); continue; }
    for (const ref of Array.isArray(d.packs) ? d.packs : []) {
      if (!ids.includes(ref) || ref === CORE) issues.push(`${id}: detect.packs "${ref}" is not a pack`);
    }
    for (const kind of KINDS) {
      for (const name of Array.isArray(p[kind]) ? p[kind] : []) {
        if (!pop[kind].includes(name)) { issues.push(`${id}: ${kind} "${name}" does not exist on disk (stale)`); continue; }
        if (kind === 'hooks' && gates.has(name)) issues.push(`${id}: hooks "${name}" is a safety gate (minimal profile or failClosed) and must stay in core`);
        const key = `${kind}\0${name}`;
        owners.set(key, [...(owners.get(key) || []), id]);
      }
    }
  }
  for (const [key, list] of owners) {
    if (list.length > 1) {
      const [kind, name] = key.split('\0');
      issues.push(`${kind} "${name}" is in more than one pack: ${list.join(', ')}`);
    }
  }
  return issues;
}

function main() {
  let table;
  let pop;
  let profiles;
  try {
    table = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
    profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
    pop = population();
  } catch (e) {
    process.stderr.write(`FATAL: ${e.message}\n`);
    process.exit(1);
  }
  const issues = findPackIssues(table, pop, gateHooks(profiles));
  if (issues.length) {
    for (const i of issues) process.stderr.write(`  ${i}\n`);
    process.stderr.write('✗ Packs FAILED.\n');
    process.exit(1);
  }
  const listed = new Set();
  const counts = Object.entries(table.packs).map(([id, p]) => {
    const n = KINDS.reduce((s, k) => s + (p[k] || []).length, 0);
    for (const k of KINDS) for (const name of p[k] || []) listed.add(`${k}\0${name}`);
    return `${id} ${n}`;
  });
  const total = KINDS.reduce((s, k) => s + pop[k].length, 0);
  process.stdout.write(`✓ Packs clean — ${total} components: core ${total - listed.size}, ${counts.join(', ')}.\n`);
}

if (require.main === module) main();

module.exports = { findPackIssues, population, gateHooks };
