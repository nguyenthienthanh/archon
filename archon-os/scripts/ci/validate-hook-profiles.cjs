#!/usr/bin/env node
/**
 * validate-hook-profiles.cjs — CI gate: hooks.json and hooks/hook-profiles.json
 * describe the same set of hooks.
 *
 * Fails (exit 1) when
 *   - a hook hooks.json can start (a dispatch spec, or the script a
 *     hooks/lib/run-hook.cjs command launches) has no entry in the table;
 *   - the table has an entry nothing in hooks.json starts (stale);
 *   - an entry has no valid profile or no `why`;
 *   - a `node` command launches a script directly, past the profile gate.
 *
 * The population is read from hooks.json itself (via the same
 * hookIdsInCommand() the runtime uses), never listed by hand.
 *
 * USAGE  node archon-os/scripts/ci/validate-hook-profiles.cjs
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hookIdsInCommand, VALID_PROFILES, TABLE_FILE } = require('../../hooks/lib/hook-flags.cjs');

const HOOKS_JSON = path.join(__dirname, '..', '..', 'hooks', 'hooks.json');

/** @returns {string[]} one line per problem, [] when clean */
function findProfileIssues(hooksJson, table) {
  const issues = [];
  const registered = new Set();
  for (const groups of Object.values((hooksJson && hooksJson.hooks) || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const h of group.hooks || []) {
        const command = String(h.command || '');
        const ids = hookIdsInCommand(command);
        if (ids.length === 0 && /^\s*node\s/.test(command)) {
          issues.push(`${command.slice(0, 80)}: launched without hooks/lib/run-hook.cjs or dispatch.cjs, so no profile applies`);
        }
        for (const id of ids) registered.add(id);
      }
    }
  }

  const entries = (table && table.hooks) || {};
  for (const id of [...registered].sort()) {
    if (!entries[id]) issues.push(`${id}: registered in hooks.json but has no entry in hooks/hook-profiles.json`);
  }
  for (const id of Object.keys(entries).sort()) {
    if (!registered.has(id)) {
      issues.push(`${id}: has an entry but is not registered in hooks.json (stale)`);
      continue;
    }
    const e = entries[id] || {};
    const profiles = Array.isArray(e.profiles) ? e.profiles : [];
    if (profiles.length === 0 || profiles.some((p) => !VALID_PROFILES.includes(p))) {
      issues.push(`${id}: profiles must be a non-empty subset of ${VALID_PROFILES.join('|')}`);
    } else if (!(typeof e.why === 'string' && e.why.trim())) {
      issues.push(`${id}: why (one-line reason for the profile) is missing`);
    }
  }
  return issues;
}

function main() {
  let hooksJson;
  let table;
  try {
    hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
    table = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'));
  } catch (e) {
    process.stderr.write(`FATAL: ${e.message}\n`);
    process.exit(1);
  }
  const issues = findProfileIssues(hooksJson, table);
  if (issues.length) {
    for (const i of issues) process.stderr.write(`  ${i}\n`);
    process.stderr.write('✗ Hook profiles FAILED.\n');
    process.exit(1);
  }
  process.stdout.write(`✓ Hook profiles clean — ${Object.keys(table.hooks).length} registered hook ids, each with a profile.\n`);
}

if (require.main === module) main();

module.exports = { findProfileIssues };
