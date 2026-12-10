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
  const FB = 'mcp__plugin_archon-os_firebase__*';
  const FIG = 'mcp__plugin_archon-os_figma__*';

  it('adds one deny rule per wanted rule, records it as its own, keeps the user\'s rules', () => {
    const out = mergeDeny({ permissions: { deny: ['Bash(rm -rf *)'] }, env: { A: '1' } }, [], [FB, FIG]);
    expect(out.settings.permissions.deny).toEqual(['Bash(rm -rf *)', FB, FIG]);
    expect(out.settings.env).toEqual({ A: '1' });
    expect(out.managed).toEqual([FB, FIG]);
  });

  it('removes its own rule once the pack becomes active, and is idempotent', () => {
    const once = mergeDeny({}, [], [FB]);
    expect(mergeDeny(once.settings, once.managed, [FB])).toEqual(once);
    const later = mergeDeny(once.settings, once.managed, []);
    expect(later.settings.permissions.deny).toEqual([]);
    expect(later.managed).toEqual([]);
  });

  it('never removes a user-authored rule identical to one it would write', () => {
    const user = { permissions: { deny: [FIG] } };
    const off = mergeDeny(user, [], [FIG]);           // already there: not ours
    expect(off.settings.permissions.deny).toEqual([FIG]);
    expect(off.managed).toEqual([]);
    const on = mergeDeny(off.settings, off.managed, []); // pack became active
    expect(on.settings.permissions.deny).toEqual([FIG]);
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

  const settingsFile = () => path.join(dir, '.claude', 'settings.local.json');

  it('keeps a user-authored deny rule identical to its own when the pack turns on', () => {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(settingsFile(), JSON.stringify({ permissions: { deny: ['mcp__plugin_archon-os_figma__*'] } }));
    expect(run(['--write']).status).toBe(0);                       // figma off: rule already there
    expect(run(['--write'], { ARCHON_PACKS: 'all' }).status).toBe(0); // figma on
    expect(settings().permissions.deny).toEqual(['mcp__plugin_archon-os_figma__*']);
  });

  it('removes only the rules it added when the packs turn on', () => {
    run(['--write']);
    expect(settings().permissions.deny.length).toBeGreaterThan(0);
    run(['--write'], { ARCHON_PACKS: 'all' });
    expect(settings().permissions.deny).toEqual([]);
  });

  it('refuses to write through a symlinked settings.local.json or .claude', () => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, '{}');
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.symlinkSync(target, settingsFile());
    let r = run(['--write']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/symlink/);
    expect(fs.readFileSync(target, 'utf8')).toBe('{}');

    fs.rmSync(path.join(dir, '.claude'), { recursive: true });
    const realDir = path.join(dir, 'real-claude');
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, path.join(dir, '.claude'));
    r = run(['--write']);
    expect(r.status).toBe(2);
    expect(fs.readdirSync(realDir)).toEqual([]);
  });

  it('writes atomically and keeps the file\'s indentation', () => {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(settingsFile(), '{\n\t"env": {\n\t\t"A": "1"\n\t}\n}\n');
    expect(run(['--write']).status).toBe(0);
    const text = fs.readFileSync(settingsFile(), 'utf8');
    expect(text).toMatch(/^\t"env"/m);
    expect(JSON.parse(text).env).toEqual({ A: '1' });
    expect(fs.readdirSync(path.join(dir, '.claude')).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
});
