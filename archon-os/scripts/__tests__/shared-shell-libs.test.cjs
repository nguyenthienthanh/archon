'use strict';

/**
 * One implementation each for two helpers that used to be copied:
 *
 *   find_project_root   scripts/lib/project-root.sh — was pasted into
 *                       dashboard.sh and statusline.sh; shell twin of
 *                       hooks/lib/hook-runtime.cjs#findProjectRoot.
 *   component counts    scripts/lib/component-counts.sh — was pasted into
 *                       generate-stats.sh, validate-counts.sh and
 *                       measure-performance.sh.
 *
 * Behaviour is pinned against an independent count (JS) and against the JS
 * root finder, and the copies are pinned to zero so they cannot grow back.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPTS = path.join(__dirname, '..');
const PLUGIN = path.join(SCRIPTS, '..');
const REPO = path.join(PLUGIN, '..');
const ROOT_LIB = path.join(SCRIPTS, 'lib', 'project-root.sh');
const COUNT_LIB = path.join(SCRIPTS, 'lib', 'component-counts.sh');
const { findProjectRoot } = require('../../hooks/lib/hook-runtime.cjs');

function bash(script, env = {}, cwd = REPO) {
  // env -i keeps the host's ARCHON_* exports out; PATH stays so node resolves.
  return execFileSync('env', ['-i', `PATH=${process.env.PATH}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'bash', '-c', script], {
    encoding: 'utf8',
    cwd,
  });
}

function trackedShellFiles() {
  return execFileSync('git', ['ls-files', '-co', '--exclude-standard', '*.sh', 'scripts/archon'], { cwd: REPO, encoding: 'utf8' })
    .split('\n')
    .filter(f => f && !f.startsWith('.claude/worktrees/'));
}

describe('find_project_root (scripts/lib/project-root.sh)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proot-'))); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const shRoot = (start, env = {}) =>
    bash(`. ${JSON.stringify(ROOT_LIB)}; find_project_root ${JSON.stringify(start)}`, env).trim();

  const withoutEnv = (fn) => {
    const prev = process.env.ARCHON_PROJECT_ROOT;
    delete process.env.ARCHON_PROJECT_ROOT;
    try { return fn(); } finally { if (prev !== undefined) process.env.ARCHON_PROJECT_ROOT = prev; }
  };

  it.each(['.claude', '.git'])('walks up to the nearest dir holding %s, same as the JS finder', (marker) => {
    fs.mkdirSync(path.join(tmp, 'proj', marker), { recursive: true });
    const deep = path.join(tmp, 'proj', 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    expect(shRoot(deep)).toBe(path.join(tmp, 'proj'));
    expect(shRoot(deep)).toBe(withoutEnv(() => findProjectRoot(deep)));
  });

  it('ARCHON_PROJECT_ROOT wins, same as the JS finder', () => {
    const pinned = path.join(tmp, 'pinned');
    expect(shRoot(tmp, { ARCHON_PROJECT_ROOT: pinned })).toBe(pinned);
  });

  it('defaults to $PWD when no start is given', () => {
    fs.mkdirSync(path.join(tmp, '.git'));
    const out = bash(`. ${JSON.stringify(ROOT_LIB)}; find_project_root`, {}, tmp).trim();
    expect(out).toBe(tmp);
  });

  it('is defined once; dashboard.sh and statusline.sh source it', () => {
    const defs = trackedShellFiles().filter(f =>
      /^\s*find_project_root\s*\(\)\s*\{/m.test(fs.readFileSync(path.join(REPO, f), 'utf8')));
    expect(defs).toEqual(['archon-os/scripts/lib/project-root.sh']);
    for (const f of ['dashboard.sh', 'statusline.sh']) {
      expect(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')).toMatch(/lib\/project-root\.sh/);
    }
  });
});

describe('archon_count_components (scripts/lib/component-counts.sh)', () => {
  const VARS = ['COUNT_AGENTS', 'COUNT_SKILLS', 'COUNT_RULES', 'COUNT_RULES_CORE', 'COUNT_RULES_AGENT',
    'COUNT_RULES_WORKFLOW', 'COUNT_COMMANDS', 'COUNT_HOOKS', 'COUNT_REGISTERED_AGENT_FILES',
    'COUNT_REGISTERED_COMMAND_FILES'];

  const shCounts = (base) => {
    const out = bash(`. ${JSON.stringify(COUNT_LIB)}; archon_count_components ${JSON.stringify(base)}; ` +
      `printf '%s ' ${VARS.map(v => `"$${v}"`).join(' ')}`);
    return Object.fromEntries(out.trim().split(' ').map((n, i) => [VARS[i], Number(n)]));
  };

  // Independent count, written from the documented rules rather than the shell.
  function walk(dir, depth = Infinity) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? (depth > 1 ? walk(p, depth - 1) : []) : [p];
    });
  }
  const md = f => f.endsWith('.md');
  const notReadme = f => path.basename(f) !== 'README.md';
  function jsCounts(base) {
    return {
      COUNT_AGENTS: walk(path.join(base, 'agents'), 1).filter(md).filter(notReadme).length,
      COUNT_SKILLS: walk(path.join(base, 'skills')).filter(f => path.basename(f) === 'SKILL.md').length,
      COUNT_RULES: walk(path.join(base, 'rules')).filter(md).filter(notReadme).length,
      COUNT_RULES_CORE: walk(path.join(base, 'rules', 'core')).filter(md).length,
      COUNT_RULES_AGENT: walk(path.join(base, 'rules', 'agent')).filter(md).length,
      COUNT_RULES_WORKFLOW: walk(path.join(base, 'rules', 'workflow')).filter(md).length,
      COUNT_COMMANDS: walk(path.join(base, 'commands')).filter(md).filter(notReadme).length,
      COUNT_HOOKS: walk(path.join(base, 'hooks'), 1).filter(f => f.endsWith('.cjs')).length,
      COUNT_REGISTERED_AGENT_FILES: walk(path.join(base, 'agents')).filter(md).length,
      COUNT_REGISTERED_COMMAND_FILES: walk(path.join(base, 'commands')).filter(md).length,
    };
  }

  it('matches an independent count on the real plugin tree', () => {
    expect(shCounts(PLUGIN)).toEqual(jsCounts(PLUGIN));
  });

  it('matches on a fixture with READMEs, nested files and lib/ hooks', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'counts-'));
    try {
      const put = (rel) => { fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true }); fs.writeFileSync(path.join(base, rel), 'x'); };
      ['agents/a.md', 'agents/README.md', 'agents/ref/x.md', 'skills/s1/SKILL.md', 'skills/s1/other.md',
        'rules/README.md', 'rules/core/c.md', 'rules/agent/a.md', 'rules/workflow/w.md', 'rules/workflow/w2.md',
        'commands/c.md', 'commands/README.md', 'commands/sub/d.md', 'hooks/h.cjs', 'hooks/lib/l.cjs'].forEach(put);
      const got = shCounts(base);
      expect(got).toEqual(jsCounts(base));
      expect(got.COUNT_AGENTS).toBe(1);
      expect(got.COUNT_REGISTERED_AGENT_FILES).toBe(3);
      expect(got.COUNT_HOOKS).toBe(1);
      expect(got.COUNT_RULES).toBe(4);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('generate-stats, validate-counts and measure-performance carry no counting copy of their own', () => {
    for (const rel of ['ci/generate-stats.sh', 'ci/validate-counts.sh', 'measure-performance.sh']) {
      const src = fs.readFileSync(path.join(SCRIPTS, rel), 'utf8');
      expect(src).not.toMatch(/-name 'SKILL\.md' \| wc -l/);
      expect(src).not.toMatch(/"\$[A-Z_]+\/agents"[^\n]*\| wc -l/);
    }
    for (const rel of ['ci/generate-stats.sh', 'ci/validate-counts.sh']) {
      expect(fs.readFileSync(path.join(SCRIPTS, rel), 'utf8')).toMatch(/lib\/component-counts\.sh/);
    }
  });
});

describe('measure-performance.sh', () => {
  it('reports the same always-loaded number as generate-stats, with no autoInvoke left', () => {
    const src = fs.readFileSync(path.join(SCRIPTS, 'measure-performance.sh'), 'utf8');
    expect(src).not.toMatch(/grep[^\n]*autoInvoke/);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'));
    try {
      const out = path.join(tmp, 'stats.json');
      bash(`bash archon-os/scripts/ci/generate-stats.sh ${JSON.stringify(out)} >/dev/null`, { HOME: tmp });
      const stats = JSON.parse(fs.readFileSync(out, 'utf8'));
      const report = bash('bash archon-os/scripts/measure-performance.sh', { HOME: tmp });
      expect(report).toContain(`~${stats.performance.alwaysLoadedTokens} tokens`);
      expect(report).toMatch(new RegExp(`Agents:\\s+${stats.components.agents}\\b`));
      expect(report).toMatch(new RegExp(`Hooks:\\s+${stats.components.hooks}\\b`));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
