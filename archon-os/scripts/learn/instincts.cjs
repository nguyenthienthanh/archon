#!/usr/bin/env node
/**
 * instincts.cjs — see and edit what Archon has learned (backs `/archon learn instincts`).
 *
 *   list [--project|--global]          every instinct, highest confidence first
 *   show <id>                          one instinct as JSON, with its file path
 *   set <id> <field> <value>           field: lesson | trigger | domain | confidence
 *   forget <id> [--global]             delete it
 *   preview                            exactly what the next session start loads
 *   migrate [--force]                  import the retired learning hooks' caches
 *   path                               the two store directories
 *
 * `show`, `set` and `forget` look in the project store first, then the global
 * one (`--global` goes straight to global). The files are plain JSON; editing
 * them by hand works too — this only validates while it writes.
 *
 * Exit: 0 ok · 1 unknown id / bad input.
 */

'use strict';

const path = require('node:path');
const inst = require('../../hooks/lib/instincts.cjs');
const { findProjectRoot } = require('../../hooks/lib/hook-runtime.cjs');

const EDITABLE = new Set(['lesson', 'trigger', 'domain', 'confidence']);

function fail(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function stores(root, { onlyGlobal = false, onlyProject = false } = {}) {
  const out = [];
  if (!onlyGlobal) out.push({ dir: inst.projectDir(root), scope: 'project' });
  if (!onlyProject) out.push({ dir: inst.globalDir(), scope: 'global' });
  return out;
}

function locate(root, id, flags) {
  if (!inst.isValidId(id)) fail(`invalid instinct id: ${JSON.stringify(id)}`);
  for (const s of stores(root, flags)) {
    const found = inst.readOne(s.dir, id, s.scope);
    if (found) return { ...s, instinct: found };
  }
  return fail(`no instinct with id ${id}`);
}

function main(argv) {
  const root = findProjectRoot();
  const flags = { onlyGlobal: argv.includes('--global'), onlyProject: argv.includes('--project') };
  const [cmd = 'list', ...args] = argv.filter((a) => !a.startsWith('--'));

  switch (cmd) {
    case 'list': {
      const rows = stores(root, flags)
        .flatMap((s) => inst.readStore(s.dir, s.scope))
        .sort((a, b) => (b.confidence - a.confidence) || a.id.localeCompare(b.id));
      if (!rows.length) {
        console.log('No instincts yet. They are learned at the end of each session from your corrections.');
        return;
      }
      for (const i of rows) {
        const pct = `${Math.round(i.confidence * 100)}%`.padStart(4);
        console.log(`${i.id.padEnd(40)} ${i.scope.padEnd(7)} ${pct}  x${i.evidence_count}  ${i.last_seen.slice(0, 10)}  ${i.lesson}`);
      }
      return;
    }
    case 'show': {
      const { dir, instinct } = locate(root, args[0], flags);
      console.log(path.join(dir, `${instinct.id}.json`));
      console.log(JSON.stringify(instinct, null, 2));
      return;
    }
    case 'set': {
      const [id, field, ...rest] = args;
      if (!EDITABLE.has(field)) fail(`field must be one of: ${[...EDITABLE].join(', ')}`);
      const value = rest.join(' ').trim();
      if (!value) fail('value is empty');
      const { dir, instinct } = locate(root, id, flags);
      const next = { ...instinct, [field]: field === 'confidence' ? inst.clampConfidence(Number(value)) : value };
      inst.writeOne(dir, next);
      console.log(`${id}: ${field} = ${next[field]}`);
      return;
    }
    case 'forget': {
      const { dir, scope } = locate(root, args[0], flags);
      inst.removeOne(dir, args[0]);
      console.log(`forgot ${args[0]} (${scope})`);
      return;
    }
    case 'preview': {
      const { detectFramework, getGitBranch } = require('../../hooks/lib/config-utils.cjs');
      const text = inst.sessionContext(root, { framework: detectFramework() || '', branch: getGitBranch() || '' });
      console.log(text || '(nothing would be loaded)');
      return;
    }
    case 'migrate': {
      const { getGitRemoteUrl } = require('../../hooks/lib/config-utils.cjs');
      const res = inst.migrateLegacy(root, { projectId: inst.projectId(root, getGitRemoteUrl()), force: argv.includes('--force') });
      console.log(res.skipped ? 'already migrated (use --force to re-run; it is idempotent)' : `migrated ${res.migrated} lesson(s)`);
      return;
    }
    case 'path':
      console.log(`project: ${inst.projectDir(root)}\nglobal:  ${inst.globalDir()}`);
      return;
    default:
      fail(`unknown command: ${cmd} (list | show | set | forget | preview | migrate | path)`);
  }
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { main };
