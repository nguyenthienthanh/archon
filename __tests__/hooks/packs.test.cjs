/**
 * Optional packs (hooks/packs.json + hooks/lib/packs.cjs): which domain parts of
 * the plugin a project gets, and how hook-flags.isHookEnabled honours them.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = path.join(__dirname, '..', '..', 'archon-os', 'hooks');
const packs = require('../../archon-os/hooks/lib/packs.cjs');
const flags = require('../../archon-os/hooks/lib/hook-flags.cjs');

const TABLE = {
  packs: {
    ui: { why: 'x', detect: { deps: ['react'], files: ['tailwind.config.*'], packs: ['phone'] }, hooks: ['ui-hook'], skills: ['ui-skill'], mcpServers: ['figma'] },
    phone: { why: 'x', detect: { deps: ['expo'], files: ['pubspec.yaml'] }, agents: ['mobile'] },
    browser: { why: 'x', detect: { files: ['playwright.config.*'], packs: ['ui'] }, mcpServers: ['playwright'] },
    tickets: { why: 'x', detect: { env: ['JIRA_BASE_URL'] }, hooks: ['ticket-hook'] },
  },
};

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-packs-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const write = (name, body = '') => fs.writeFileSync(path.join(dir, name), body);
const pkg = (deps = {}, devDeps = {}) => write('package.json', JSON.stringify({ name: 'p', dependencies: deps, devDependencies: devDeps }));
const sorted = (set) => [...set].sort();

describe('packOf', () => {
  it('names the pack a component is listed in, core otherwise', () => {
    expect(packs.packOf('hooks', 'ui-hook', TABLE)).toBe('ui');
    expect(packs.packOf('agents', 'mobile', TABLE)).toBe('phone');
    expect(packs.packOf('mcpServers', 'playwright', TABLE)).toBe('browser');
    expect(packs.packOf('hooks', 'scout-block', TABLE)).toBe('core');
    expect(packs.packOf('skills', 'ui-hook', TABLE)).toBe('core');
  });
});

describe('detectPacks', () => {
  it('detects nothing in a plain Node project', () => {
    pkg({ express: '^4' });
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual([]);
  });

  it('reads dependencies and devDependencies', () => {
    pkg({}, { react: '^19' });
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser', 'ui']);
  });

  it('matches files by exact name and by `name.*`', () => {
    write('pubspec.yaml');
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser', 'phone', 'ui']);
  });

  it('matches a `.*` pattern on any extension but not on a longer stem', () => {
    write('playwright.config.mts');
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser']);
    fs.rmSync(path.join(dir, 'playwright.config.mts'));
    write('playwright.configs.ts');
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual([]);
  });

  it('detects from a set variable, never from an empty one', () => {
    expect(sorted(packs.detectPacks(dir, { JIRA_BASE_URL: 'https://example.invalid' }, TABLE))).toEqual(['tickets']);
    expect(sorted(packs.detectPacks(dir, { JIRA_BASE_URL: '' }, TABLE))).toEqual([]);
  });

  it('survives a missing directory and a broken package.json', () => {
    write('package.json', '{nope');
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual([]);
    expect(sorted(packs.detectPacks(path.join(dir, 'gone'), {}, TABLE))).toEqual([]);
  });

  // Detection runs inside hooks: a read that blocks wedges every prompt. Run in
  // a child with a timeout so a regression fails instead of hanging the worker.
  const detectInChild = (envFile = false) => spawnSync(process.execPath, ['-e', `
    ${envFile ? `require(${JSON.stringify(path.join(HOOKS, 'lib', 'env-resolver.cjs'))}).loadProjectEnv(${JSON.stringify(dir)});` : ''}
    const p = require(${JSON.stringify(path.join(HOOKS, 'lib', 'packs.cjs'))});
    process.stdout.write(JSON.stringify([...p.detectPacks(${JSON.stringify(dir)}, {}, ${JSON.stringify(TABLE)})]));
  `], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });

  it('treats a FIFO package.json as absent instead of blocking', () => {
    if (process.platform === 'win32') return;
    expect(spawnSync('mkfifo', [path.join(dir, 'package.json')]).status).toBe(0);
    const r = detectInChild();
    expect(r.signal).toBeNull();
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it('treats a package.json symlinked to /dev/zero as absent', () => {
    if (!fs.existsSync('/dev/zero')) return;
    fs.symlinkSync('/dev/zero', path.join(dir, 'package.json'));
    const r = detectInChild();
    expect(r.signal).toBeNull();
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it('treats a FIFO .env as absent instead of blocking', () => {
    if (process.platform === 'win32') return;
    expect(spawnSync('mkfifo', [path.join(dir, '.env')]).status).toBe(0);
    const r = detectInChild(true);
    expect(r.signal).toBeNull();
    expect(r.status).toBe(0);
  });

  it('ignores a package.json over 1 MB, but follows a symlink to a regular file', () => {
    write('real.json', JSON.stringify({ dependencies: { react: '18' } }));
    fs.symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'package.json'));
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser', 'ui']);

    fs.rmSync(path.join(dir, 'package.json'));
    write('package.json', JSON.stringify({ dependencies: { react: '18' }, pad: 'x'.repeat(1024 * 1024) }));
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual([]);
  });

  it('parses an unchanged package.json once per process', () => {
    pkg({ react: '18' });
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser', 'ui']);
    const spy = jest.spyOn(fs, 'readSync');
    try {
      expect(sorted(packs.detectPacks(dir, {}, TABLE))).toEqual(['browser', 'ui']);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
    // A changed file is read again.
    pkg({ expo: '50' });
    expect(sorted(packs.detectPacks(dir, {}, TABLE))).toContain('phone'); // ui + browser follow via `packs`
  });
});

describe('activePacks (ARCHON_PACKS)', () => {
  it('auto-detects when unset or `auto`, and always includes core', () => {
    pkg({ react: '1' });
    expect(sorted(packs.activePacks({}, dir, TABLE))).toEqual(['browser', 'core', 'ui']);
    expect(sorted(packs.activePacks({ ARCHON_PACKS: 'auto' }, dir, TABLE))).toEqual(['browser', 'core', 'ui']);
  });

  it('`all` turns every pack on (the behaviour before packs)', () => {
    expect(sorted(packs.activePacks({ ARCHON_PACKS: 'all' }, dir, TABLE))).toEqual(['browser', 'core', 'phone', 'tickets', 'ui']);
  });

  it('an explicit list replaces detection; `auto` in the list adds it back', () => {
    pkg({ react: '1' });
    expect(sorted(packs.activePacks({ ARCHON_PACKS: ' Tickets ' }, dir, TABLE))).toEqual(['core', 'tickets']);
    expect(sorted(packs.activePacks({ ARCHON_PACKS: 'auto,tickets' }, dir, TABLE))).toEqual(['browser', 'core', 'tickets', 'ui']);
  });

  it('`core` or `none` means core only; unknown names are ignored', () => {
    pkg({ react: '1' });
    expect(sorted(packs.activePacks({ ARCHON_PACKS: 'core' }, dir, TABLE))).toEqual(['core']);
    expect(sorted(packs.activePacks({ ARCHON_PACKS: 'none,bogus' }, dir, TABLE))).toEqual(['core']);
  });
});

describe('inactiveSummary', () => {
  it('lists what each inactive pack would have added, and nothing when all are on', () => {
    pkg({ react: '1' });
    const s = packs.inactiveSummary({}, dir, TABLE);
    expect(s.map((p) => p.pack)).toEqual(['phone', 'tickets']);
    expect(s[0]).toEqual(expect.objectContaining({ pack: 'phone', agents: ['mobile'] }));
    expect(packs.inactiveSummary({ ARCHON_PACKS: 'all' }, dir, TABLE)).toEqual([]);
  });

  it('formats one session-start line, empty when nothing is inactive', () => {
    pkg({ react: '1' });
    const line = packs.formatPacksLine({}, dir, TABLE);
    expect(line).toMatch(/^📦 Packs/);
    expect(line).toMatch(/phone/);
    expect(line).toMatch(/agents: mobile/);
    expect(line).toMatch(/ARCHON_PACKS/);
    expect(line).not.toMatch(/\bui\b/);
    expect(packs.formatPacksLine({ ARCHON_PACKS: 'all' }, dir, TABLE)).toBe('');
  });
});

describe('the shipped table', () => {
  it('loads, and puts no pack named core', () => {
    const t = packs.loadPacks();
    expect(Object.keys(t.packs).length).toBeGreaterThan(0);
    expect(t.packs.core).toBeUndefined();
  });
});

describe('session-start names the inactive packs', () => {
  const SESSION_START = path.join(HOOKS, 'session-start.cjs');
  const start = (extraEnv = {}) => spawnSync(process.execPath, [SESSION_START], {
    cwd: dir, input: JSON.stringify({ source: 'startup' }), encoding: 'utf-8',
    env: { PATH: process.env.PATH, HOME: dir, ARCHON_PROJECT_ROOT: dir, ARCHON_LEARNING_DISABLED: 'true', ...extraEnv },
  });

  it('on the full path and on the cached fast path', () => {
    pkg({ express: '4' });
    fs.mkdirSync(path.join(dir, '.claude'));
    const envFile = path.join(dir, 'env');
    fs.writeFileSync(envFile, '');
    const first = start({ CLAUDE_ENV_FILE: envFile });
    expect(first.stdout).toMatch(/📦 Packs — not used by this project: .*mobile \(agents: mobile\)/);
    const cached = start({ CLAUDE_ENV_FILE: envFile });
    expect(cached.stdout).toMatch(/\(cached\)/);
    expect(cached.stdout).toMatch(/📦 Packs/);
  });

  it('prints nothing about packs under ARCHON_PACKS=all', () => {
    pkg({ express: '4' });
    expect(start({ ARCHON_PACKS: 'all' }).stdout).not.toMatch(/Packs/);
  });
});

describe('isHookEnabled honours packs', () => {
  // jira-auto-fetch is in the shipped `jira` pack, design-conformance in `design`.
  const node = { ARCHON_PROJECT_ROOT: '' };
  beforeEach(() => { pkg({ express: '4' }); node.ARCHON_PROJECT_ROOT = dir; });

  it('skips a pack hook in a project that does not use the pack', () => {
    expect(flags.isHookEnabled('jira-auto-fetch', { ...node })).toBe(false);
    expect(flags.isHookEnabled('design-conformance', { ...node })).toBe(false);
  });

  it('runs it when the pack is detected or named, and under ARCHON_PACKS=all', () => {
    expect(flags.isHookEnabled('jira-auto-fetch', { ...node, JIRA_BASE_URL: 'https://example.invalid' })).toBe(true);
    expect(flags.isHookEnabled('jira-auto-fetch', { ...node, ARCHON_PACKS: 'jira' })).toBe(true);
    expect(flags.isHookEnabled('design-conformance', { ...node, ARCHON_PACKS: 'all' })).toBe(true);
    pkg({ vue: '3' });
    expect(flags.isHookEnabled('design-conformance', { ...node })).toBe(true);
  });

  it('leaves core hooks alone, and the profile still applies to pack hooks', () => {
    expect(flags.isHookEnabled('prompt-logger', { ...node, ARCHON_PACKS: 'core' })).toBe(true);
    expect(flags.isHookEnabled('jira-auto-fetch', { ...node, ARCHON_PACKS: 'all', ARCHON_HOOK_PROFILE: 'minimal' })).toBe(false);
  });

  it('is applied by dispatch.cjs to a chain member', () => {
    const marker = path.join(dir, 'ran');
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-packs-hooks-'));
    try {
      fs.writeFileSync(path.join(hookDir, 'design-conformance.cjs'),
        `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
      const run = (env) => spawnSync(process.execPath, [path.join(HOOKS, 'dispatch.cjs'), 'design-conformance'], {
        input: '{"hook_event_name":"PostToolUse","tool_name":"Edit"}', encoding: 'utf-8', cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, ARCHON_DISPATCH_HOOK_DIR: hookDir, ARCHON_PROJECT_ROOT: dir, ...env },
      });
      run({});
      expect(fs.existsSync(marker)).toBe(false);
      run({ ARCHON_PACKS: 'design' });
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(hookDir, { recursive: true, force: true });
    }
  });
});
