/**
 * Shell portability — macOS (/bin/bash 3.2 + BSD userland) vs Linux (bash 5 + GNU).
 *
 * The author develops on a Mac; CI ran on Linux only. Every bug below was green
 * in CI and broken for one of the two platforms:
 *
 *   1. validate-plan-tree.sh used `mapfile` (bash 4+)   → exit 127 on macOS,
 *      aborting every plan mutation.
 *   2. context-compress.sh used `grep -cP`               → always "2-space" on
 *      macOS (BSD grep has no -P); "0\n0" on Linux via `|| echo 0`.
 *   3. visual/*.sh used `mktemp /tmp/x-XXXXXX.js`        → BSD mktemp does not
 *      randomise before a suffix: a predictable literal path.
 *   4. phase-transition.sh used BSD-only `date -j -f`    → duration = seconds
 *      since 1970 on Linux, and off by the UTC offset on macOS.
 *      plans/_lib.sh + session-handoff.sh tried BSD `stat -f` FIRST → on GNU that
 *      prints a filesystem block and exits 1, so the fallback appended to garbage.
 *   5. claude-md-update.sh read the version from a file that no longer has one,
 *      and its replacement ate the rest of the line.
 *   6. measure-performance.sh cut the prerelease suffix; dashboard.sh hardcoded
 *      "3.7.0-rc.1".
 *
 * These run the REAL scripts (or the real function, lifted out with sed) under
 * /bin/bash where it exists — 3.2 on macOS, so the macOS CI leg is where items
 * 1–3 would go red again. Items that are Linux-only bugs go red on the Linux leg.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = process.cwd();
const SCRIPTS = path.join(ROOT, 'archon-os', 'scripts');
const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'archon-os', '.claude-plugin', 'plugin.json'), 'utf8'),
).version;

const made = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function sh(args, opts = {}) {
  return spawnSync(BASH, args, { encoding: 'utf8', ...opts });
}

/** Run `body` after eval-ing one or more functions lifted from a real script. */
function withFunctions(script, names, body, opts = {}) {
  const lifts = names
    .map((n) => `eval "$(sed -n '/^${n}()/,/^}/p' "${script}")"`)
    .join('\n');
  return sh(['-c', `set -eu\n${lifts}\n${body}`], opts);
}

/** A fake `node` that records the script path it was given, then prints `stdout`. */
function fakeNodeDir(log, stdout) {
  const bin = tmp('fakenode-');
  const file = path.join(bin, 'node');
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\n[ -f "$1" ] && echo present >> "${log}.exists"\nprintf '%s\\n' '${stdout}'\n`,
  );
  fs.chmodSync(file, 0o755);
  // pdf-render.sh converts the PDF to PNG when pdftoppm is installed; there is
  // no real PDF here, so shadow it with a no-op to keep the test hermetic.
  fs.writeFileSync(path.join(bin, 'pdftoppm'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(bin, 'pdftoppm'), 0o755);
  return bin;
}

// ---------------------------------------------------------------------------
describe('1 · validate-plan-tree.sh runs on bash 3.2 (no mapfile)', () => {
  const VALIDATE = path.join(SCRIPTS, 'plans', 'validate-plan-tree.sh');

  it('collects nodes instead of dying with "mapfile: command not found"', () => {
    const plans = tmp('plans with space-');
    fs.mkdirSync(path.join(plans, 'mission'));
    fs.writeFileSync(
      path.join(plans, 'mission', 'mission.md'),
      '---\nid: MISSION\ntier: 0\nstatus: active\nparent: null\nchildren: []\n---\n# Mission\n',
    );
    const r = sh([VALIDATE, plans]);
    expect(r.stderr).not.toMatch(/mapfile/);
    expect(r.status).not.toBe(127);
    // The path contains a space: the node must still be counted as ONE node.
    expect(r.stdout).toMatch(/Validating 1 plan nodes/);
  });

  it('still refuses to report an empty tree as valid', () => {
    const r = sh([VALIDATE, tmp('plans-empty-')]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/No plan nodes found/);
  });
});

// ---------------------------------------------------------------------------
describe('2 · context-compress.sh detect_indentation (no grep -P)', () => {
  const SCRIPT = path.join(SCRIPTS, 'context-compress.sh');
  const detect = (content) => {
    const dir = tmp('indent-');
    fs.writeFileSync(path.join(dir, 'sample.ts'), content);
    const r = withFunctions(SCRIPT, ['detect_indentation'], 'detect_indentation', { cwd: dir });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };

  it('detects tabs', () => {
    expect(detect('function a() {\n\treturn 1;\n\treturn 2;\n}\n')).toBe('tabs');
  });
  it('detects 4-space', () => {
    expect(detect('function a() {\n    return 1;\n    return 2;\n}\n')).toBe('4-space');
  });
  it('detects 2-space', () => {
    expect(detect('function a() {\n  return 1;\n  return 2;\n}\n')).toBe('2-space');
  });
  it('falls back to 2-space with no integer-comparison error when nothing is indented', () => {
    // The `|| echo 0` form produced "0\n0" here and `[: 0\n0: integer expression expected`.
    expect(detect('a\nb\n')).toBe('2-space');
  });
});

// ---------------------------------------------------------------------------
describe('3 · visual scripts create an unpredictable temp script and clean it up', () => {
  it('pdf-render.sh: randomised path, different per run, removed afterwards', () => {
    const work = tmp('pdf-');
    const log = path.join(work, 'node.log');
    const env = { ...process.env, PATH: `${fakeNodeDir(log, 'ok')}:${process.env.PATH}` };
    for (let i = 0; i < 2; i++) {
      const r = sh([path.join(SCRIPTS, 'visual', 'pdf-render.sh'), 'file:///x.html', path.join(work, 'out', 'a.pdf')], {
        cwd: work,
        env,
      });
      expect(r.stderr).not.toMatch(/File exists/);
      expect(r.status).toBe(0);
    }
    const paths = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    for (const p of paths) {
      expect(p).not.toMatch(/XXXXXX/);
      expect(fs.existsSync(p)).toBe(false);
      expect(fs.existsSync(path.dirname(p))).toBe(false);
    }
    // …and the script really was on disk while node ran.
    expect(fs.readFileSync(`${log}.exists`, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('pdf-render.sh: a failing render reports failure and still cleans up', () => {
    const work = tmp('pdf-fail-');
    const bin = tmp('failnode-');
    const log = path.join(work, 'node.log');
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\nexit 3\n`);
    fs.chmodSync(path.join(bin, 'node'), 0o755);
    const r = sh([path.join(SCRIPTS, 'visual', 'pdf-render.sh'), 'file:///x.html', path.join(work, 'a.pdf')], {
      cwd: work,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/PDF rendering failed/);
    expect(fs.existsSync(fs.readFileSync(log, 'utf8').trim())).toBe(false);
  });

  it('snapshot-compare.sh: randomised path, removed afterwards', () => {
    const work = tmp('snap-');
    const log = path.join(work, 'node.log');
    fs.writeFileSync(path.join(work, 'base.png'), 'x');
    fs.writeFileSync(path.join(work, 'cur.png'), 'x');
    const json = '{"mismatchPercent":"0.0000","mismatchPixels":0,"pass":true}';
    const r = sh(
      [path.join(SCRIPTS, 'visual', 'snapshot-compare.sh'), 'base.png', 'cur.png', path.join(work, 'diff.png')],
      { cwd: work, env: { ...process.env, PATH: `${fakeNodeDir(log, json)}:${process.env.PATH}` } },
    );
    expect(r.status).toBe(0);
    const p = fs.readFileSync(log, 'utf8').trim();
    expect(p).not.toMatch(/XXXXXX/);
    expect(fs.existsSync(path.dirname(p))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('4 · dates and mtimes parse on both GNU and BSD', () => {
  it('phase-transition.sh stop_phase_timer records the real duration, in any timezone', () => {
    const dir = tmp('phase-');
    const state = path.join(dir, 'state.json');
    const startedAt = new Date(Date.now() - 90_000).toISOString().replace(/\.\d+Z$/, 'Z');
    fs.writeFileSync(state, JSON.stringify({ phases: { '2': { started_at: startedAt } } }));
    const r = withFunctions(
      path.join(SCRIPTS, 'workflow', 'phase-transition.sh'),
      ['_atomic_state_write', 'stop_phase_timer'],
      `WORKFLOW_STATE_FILE="${state}"\nstop_phase_timer 2`,
      // A non-UTC zone: BSD `date -j -f` read the Z-suffixed value as LOCAL time.
      { env: { ...process.env, TZ: 'Asia/Ho_Chi_Minh' } },
    );
    expect(r.status).toBe(0);
    const printed = Number(r.stdout.trim());
    expect(printed).toBeGreaterThanOrEqual(89);
    expect(printed).toBeLessThan(150); // not ~1.7e9 (epoch fallback), not ±25200 (UTC+7 skew)
    expect(JSON.parse(fs.readFileSync(state, 'utf8')).phases['2'].duration_seconds).toBe(printed);
  });

  it('phase-transition.sh stop_phase_timer records 0, not the epoch, for an unparseable start', () => {
    const dir = tmp('phase-bad-');
    const state = path.join(dir, 'state.json');
    fs.writeFileSync(state, JSON.stringify({ phases: { '2': { started_at: 'not-a-date' } } }));
    const r = withFunctions(
      path.join(SCRIPTS, 'workflow', 'phase-transition.sh'),
      ['_atomic_state_write', 'stop_phase_timer'],
      `WORKFLOW_STATE_FILE="${state}"\nstop_phase_timer 2`,
    );
    expect(r.stdout.trim()).toBe('0');
  });

  it('plans/_lib.sh _stat_mtime prints exactly one integer (GNU `stat -f` is not BSD `stat -f`)', () => {
    const dir = tmp('mtime-');
    const r = withFunctions(path.join(SCRIPTS, 'plans', '_lib.sh'), ['_stat_mtime'], `_stat_mtime "${dir}"`);
    expect(r.stdout).toMatch(/^\d+\n$/);
    expect(Math.abs(Number(r.stdout) - Date.now() / 1000)).toBeLessThan(120);
    const gone = withFunctions(path.join(SCRIPTS, 'plans', '_lib.sh'), ['_stat_mtime'], `_stat_mtime "${dir}/nope"`);
    expect(gone.stdout).toBe('0\n');
  });

  it('session-handoff.sh list shows a clean "YYYY-MM-DD HH:MM" creation time', () => {
    const home = tmp('home-');
    fs.mkdirSync(path.join(home, '.claude', 'state', 'temp'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'state', 'temp', 'handoff-abc.md'), '# h\n');
    const r = sh([path.join(SCRIPTS, 'session-handoff.sh'), 'list'], { env: { ...process.env, HOME: home } });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/- abc \(created: \d{4}-\d{2}-\d{2} \d{2}:\d{2}\)\n/);
  });
});

// ---------------------------------------------------------------------------
describe('5 · claude-md-update.sh version stamp', () => {
  const run = () => {
    const dir = tmp('cmu-');
    const file = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(
      file,
      [
        '# Proj',
        '',
        '**Archon OS Version:** 1.0.0',
        '',
        '<!-- ARCHON OS:START - x -->',
        'old section',
        '<!-- ARCHON OS:END -->',
        '',
        'user stuff',
        '',
        '**Archon OS Version:** 1.0.0 | **Generated:** 2026-01-01',
        '',
      ].join('\n'),
    );
    const r = sh([path.join(SCRIPTS, 'claude-md-update.sh'), file], { input: 'y\n' });
    return { dir, file, r, text: fs.readFileSync(file, 'utf8') };
  };

  it('stamps the plugin.json version, keeping the leading ** and the rest of the line', () => {
    const { r, text } = run();
    expect(r.status).toBe(0);
    expect(text).toContain(`\n**Archon OS Version:** ${PLUGIN_VERSION}\n`);
    expect(text).toContain(`\n**Archon OS Version:** ${PLUGIN_VERSION} | **Generated:** 2026-01-01\n`);
    expect(text).not.toContain('1.0.0');
    expect(text).toContain('user stuff');
  });

  it('leaves nothing beside the user file (no .tmp, backup removed on "y")', () => {
    const { dir } = run();
    expect(fs.readdirSync(dir)).toEqual(['CLAUDE.md']);
  });
});

// ---------------------------------------------------------------------------
describe('6 · the version is read from plugin.json, never written down', () => {
  const LIB = path.join(SCRIPTS, 'lib', 'plugin-version.sh');

  it('archon_plugin_version prints the full version, prerelease suffix included', () => {
    const r = sh(['-c', `. "${LIB}"; archon_plugin_version`]);
    expect(r.stdout).toBe(`${PLUGIN_VERSION}\n`);
    expect(r.status).toBe(0);
  });

  it('archon_plugin_version keeps a prerelease suffix and fails (empty, exit 1) without a manifest', () => {
    const dir = tmp('pv-');
    fs.mkdirSync(path.join(dir, '.claude-plugin'));
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), '{\n  "name": "x",\n  "version" : "9.8.7-rc.12"\n}\n');
    expect(sh(['-c', `. "${LIB}"; archon_plugin_version "${dir}"`]).stdout).toBe('9.8.7-rc.12\n');
    const none = sh(['-c', `. "${LIB}"; archon_plugin_version "${tmp('pv-none-')}"`]);
    expect(none.stdout).toBe('');
    expect(none.status).toBe(1);
  });

  it('measure-performance.sh reports the full version', () => {
    const r = sh([path.join(SCRIPTS, 'measure-performance.sh'), path.join(ROOT, 'archon-os')], { cwd: ROOT });
    expect(r.stdout).toContain(`Version: ${PLUGIN_VERSION}\n`);
  });

  it('dashboard.sh --json reports the plugin.json version', () => {
    const proj = tmp('dash-');
    fs.mkdirSync(path.join(proj, '.claude'));
    const r = sh([path.join(SCRIPTS, 'dashboard.sh'), '--json'], {
      cwd: proj,
      env: { ...process.env, ARCHON_PROJECT_ROOT: proj },
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).version).toBe(PLUGIN_VERSION);
  });
});

// ---------------------------------------------------------------------------
describe('other bash-4 constructs on live paths', () => {
  it('scaffold-phase-deliverables.sh capitalises the fallback title without ${var^}', () => {
    const dir = tmp('scaffold-');
    const r = withFunctions(
      path.join(SCRIPTS, 'workflow', 'scaffold-phase-deliverables.sh'),
      ['scaffold_one'],
      `TEMPLATES=/nonexistent RUN_DIR="${dir}" RUN_ID=run-1\nscaffold_one 3 "IMPLEMENTATION_NOTES.md" ""`,
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'IMPLEMENTATION_NOTES.md'), 'utf8')).toMatch(/^# Implementation notes\n/);
  });

  it('init-workflow.sh detect_agents survives a task matching no keyword (empty array under set -u)', () => {
    // withFunctions runs under `set -eu`, as the script itself does.
    const r = withFunctions(path.join(SCRIPTS, 'workflow', 'init-workflow.sh'), ['detect_agents'], 'detect_agents "zzz qqq"');
    expect(r.stderr).not.toMatch(/unbound variable/);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split(/\s+/).sort()).toEqual(['pm-operations-orchestrator', 'project-context-manager']);
  });

  it('file-registry-gen.sh classify_role: use[A-Z] means an uppercase letter in every locale', () => {
    // bash 3.2 under a UTF-8 locale collates [A-Z] as aAbB…zZ, so "users.ts"
    // matched *use[A-Z]* and was classified as a React hook on macOS only.
    const role = (file) =>
      withFunctions(path.join(SCRIPTS, 'file-registry-gen.sh'), ['classify_role'], `classify_role "${file}"`, {
        env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      }).stdout.trim();
    expect(role('src/lib/useAuth.ts')).toBe('hook');
    expect(role('src/lib/users.ts')).not.toBe('hook');
  });

  it('scripts/audit/stale-cmd-check.sh works without associative arrays', () => {
    // The script resolves the repo from its own location, so a copy inside a
    // fixture repo audits the fixture: one known command, one unknown.
    const repo = tmp('stalecmd-');
    fs.mkdirSync(path.join(repo, 'scripts', 'audit'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'archon-os', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.copyFileSync(
      path.join(ROOT, 'scripts', 'audit', 'stale-cmd-check.sh'),
      path.join(repo, 'scripts', 'audit', 'stale-cmd-check.sh'),
    );
    fs.writeFileSync(path.join(repo, 'archon-os', 'commands', 'known.md'), '# known\n');
    fs.writeFileSync(path.join(repo, 'docs', 'a.md'), 'Run /archon-os:known, `/known x`, then `/help`.\n');
    const script = path.join(repo, 'scripts', 'audit', 'stale-cmd-check.sh');

    const clean = sh([script, '--count']);
    expect(clean.stderr).toBe('');
    expect(clean.stdout).toBe('0\n');
    expect(clean.status).toBe(0);

    fs.writeFileSync(path.join(repo, 'docs', 'b.md'), 'Run /archon-os:ghost and `/known-not`.\n');
    const dirty = sh([script, '--count']);
    expect(dirty.stderr).toBe('');
    expect(dirty.stdout).toBe('2\n'); // ghost + known-not — `known` is not a prefix match
    expect(dirty.status).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe('ci/check-script-syntax.sh — the gate that keeps this fixed', () => {
  const GATE = path.join(SCRIPTS, 'ci', 'check-script-syntax.sh');
  const fixture = (files) => {
    const dir = tmp('syntax-');
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return sh([GATE, dir]);
  };

  it('passes on the real tree', () => {
    const r = sh([GATE]);
    expect(r.stdout).toMatch(/✓ \d+ shell \+ \d+ cjs file\(s\) parse/);
    expect(r.status).toBe(0);
  });

  it('passes a clean fixture, including a COMMENT that names a banned construct', () => {
    const r = fixture({ 'ok.sh': '#!/bin/bash\n# we avoid mapfile and declare -A here\necho "${x%,}" | tr ";|&" "   "\n' });
    expect(r.status).toBe(0);
  });

  it.each([
    ['mapfile', 'mapfile -t A < <(ls)\n'],
    ['readarray', 'readarray -t A < <(ls)\n'],
    ['declare -A', 'declare -A M\n'],
    ['local -A', 'f() { local -A M; }\n'],
    ['${v^^}', 'echo "${v^^}"\n'],
    ['${v,,}', 'echo "${v,,}"\n'],
    ['${v^}', 'echo "${v^}"\n'],
    ['&>>', 'ls &>> log\n'],
    ['|&', 'ls |& tee log\n'],
    ['negative index', 'echo "${a[-1]}"\n'],
    ['coproc', 'coproc cat\n'],
  ])('fails on %s', (_name, line) => {
    const r = fixture({ 'bad.sh': `#!/bin/bash\n${line}` });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/bash 4\+ construct/);
  });

  it('fails on a shell syntax error, a .cjs syntax error, and an extensionless bash script', () => {
    expect(fixture({ 'bad.sh': '#!/bin/bash\nif true; then\n' }).status).toBe(1);
    expect(fixture({ 'bad.cjs': 'const = ;\n' }).status).toBe(1);
    expect(fixture({ tool: '#!/bin/bash\nmapfile -t A\n' }).status).toBe(1);
  });

  it('refuses to report clean when it scanned nothing', () => {
    expect(sh([GATE, tmp('syntax-empty-')]).status).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe('static guards', () => {
  const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

  it('.mcp.json pins every npx server to an exact version (no bare name, no @latest)', () => {
    const servers = JSON.parse(read('archon-os', '.mcp.json')).mcpServers;
    expect(Object.keys(servers).length).toBeGreaterThan(0);
    for (const [name, cfg] of Object.entries(servers)) {
      if (cfg.command !== 'npx') continue;
      const spec = cfg.args.find((a) => !a.startsWith('-'));
      expect(`${name}: ${spec}`).toMatch(/^[a-z0-9-]+: (@[^/@]+\/)?[^/@]+@\d+\.\d+\.\d+$/);
    }
  });

  // SKIPPED until the workflow edits land: they sit on the local branch
  // `integrate/alpha7`, because the release was pushed with a token that lacks
  // the `workflow` scope. Re-enable in the PR that carries .github/workflows.
  it.skip('workflows do not use GNU-only grep -P', () => {
    const dir = path.join(ROOT, '.github', 'workflows');
    const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const code = fs
        .readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*#/.test(l))
        .join('\n');
      expect(`${f}: ${/grep\s+(-[A-Za-z]*P|--perl-regexp)\b/.test(code)}`).toBe(`${f}: false`);
    }
  });
});
