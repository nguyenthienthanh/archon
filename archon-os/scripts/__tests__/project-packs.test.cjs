/**
 * project-packs.cjs — the `/project init` step that hides the MCP tools of
 * packs the project does not use, via permissions.deny in
 * .claude/settings.local.json (the documented, project-scoped mechanism).
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'project-packs.cjs');
const { mergeDeny } = require(SCRIPT);

describe('mergeDeny', () => {
  const servers = ['figma', 'firebase', 'vitest'];

  it('adds one deny rule per inactive pack server and keeps the user\'s own rules', () => {
    const out = mergeDeny({ permissions: { deny: ['Bash(rm -rf *)'] }, env: { A: '1' } }, servers, ['firebase', 'figma'], 'archon-os');
    expect(out.permissions.deny).toEqual(['Bash(rm -rf *)', 'mcp__plugin_archon-os_firebase__*', 'mcp__plugin_archon-os_figma__*']);
    expect(out.env).toEqual({ A: '1' });
  });

  it('removes its own rule once the pack becomes active, and is idempotent', () => {
    const once = mergeDeny({}, servers, ['firebase'], 'archon-os');
    expect(mergeDeny(once, servers, ['firebase'], 'archon-os')).toEqual(once);
    const later = mergeDeny(once, servers, [], 'archon-os');
    expect(later.permissions.deny).toEqual([]);
  });

  it('never touches a rule for a server that is not a pack server', () => {
    const out = mergeDeny({ permissions: { deny: ['mcp__plugin_archon-os_context7__*'] } }, servers, [], 'archon-os');
    expect(out.permissions.deny).toEqual(['mcp__plugin_archon-os_context7__*']);
  });
});

describe('the CLI', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-project-packs-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, '--dir', dir, ...args], {
    encoding: 'utf-8', env: { PATH: process.env.PATH, HOME: dir, ...env },
  });
  const settings = () => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.local.json'), 'utf8'));

  it('reports without writing by default', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '4' } }));
    const r = run(['--json']);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.active).toEqual(['core']);
    expect(out.inactive).toEqual(expect.arrayContaining(['firebase', 'design', 'jira']));
    expect(fs.existsSync(path.join(dir, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('--write denies the inactive packs\' MCP tools and leaves active ones', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '2' } }));
    fs.writeFileSync(path.join(dir, 'firebase.json'), '{}');
    const r = run(['--write']);
    expect(r.status).toBe(0);
    const deny = settings().permissions.deny;
    expect(deny).toEqual(expect.arrayContaining(['mcp__plugin_archon-os_figma__*', 'mcp__plugin_archon-os_playwright__*']));
    expect(deny.some((d) => /_firebase__|_vitest__/.test(d))).toBe(false);
    expect(r.stdout).toMatch(/\/mcp/);
  });

  it('ARCHON_PACKS=all writes no deny rule', () => {
    run(['--write'], { ARCHON_PACKS: 'all' });
    expect(settings().permissions.deny).toEqual([]);
  });
});
