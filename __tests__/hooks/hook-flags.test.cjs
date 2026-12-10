/**
 * Hook profiles (ARCHON_HOOK_PROFILE) and per-hook disables
 * (ARCHON_DISABLED_HOOKS).
 *
 * One decision function (hooks/lib/hook-flags.cjs) is applied in two places:
 * inside dispatch.cjs for chain members, and by hooks/lib/run-hook.cjs for the
 * hooks hooks.json still launches as their own command. Both are exercised
 * here, against the real metadata table (hooks/hook-profiles.json).
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = path.join(__dirname, '..', '..', 'archon-os', 'hooks');
const DISPATCH = path.join(HOOKS, 'dispatch.cjs');
const RUN_HOOK = path.join(HOOKS, 'lib', 'run-hook.cjs');
const flags = require('../../archon-os/hooks/lib/hook-flags.cjs');

// Review of PR #86: switching a security gate off was silent.
describe('disabling a fail-closed gate says so on stderr', () => {
  const probe = (disabled, ids) => spawnSync(process.execPath, ['-e',
    `const f = require(${JSON.stringify(path.join(HOOKS, 'lib', 'hook-flags.cjs'))});` +
    `for (const id of ${JSON.stringify(ids)}) f.isHookEnabled(id);`], {
    env: { PATH: process.env.PATH, ARCHON_DISABLED_HOOKS: disabled }, encoding: 'utf8',
  });

  it('prints one line per gate per process, however often it is asked', () => {
    const r = probe('pre-flight-validate', ['pre-flight-validate', 'pre-flight-validate', 'scout-block']);
    const lines = r.stderr.split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/security gate.*pre-flight-validate.*disabled.*ARCHON_DISABLED_HOOKS/i);
  });

  it('is silent for an ordinary hook and when nothing is disabled', () => {
    expect(probe('prompt-logger', ['prompt-logger']).stderr).toBe('');
    expect(probe('', ['pre-flight-validate']).stderr).toBe('');
  });
});

describe('profile and disable list', () => {
  it('defaults to standard and ignores values it does not know', () => {
    expect(flags.getHookProfile({})).toBe('standard');
    expect(flags.getHookProfile({ ARCHON_HOOK_PROFILE: 'MINIMAL ' })).toBe('minimal');
    expect(flags.getHookProfile({ ARCHON_HOOK_PROFILE: 'strict' })).toBe('strict');
    expect(flags.getHookProfile({ ARCHON_HOOK_PROFILE: 'paranoid' })).toBe('standard');
  });

  it('parses the disable list as trimmed, lower-cased ids', () => {
    expect([...flags.getDisabledHookIds({ ARCHON_DISABLED_HOOKS: ' Scout-Block, ,prompt-logger ' })])
      .toEqual(['scout-block', 'prompt-logger']);
    expect(flags.getDisabledHookIds({}).size).toBe(0);
  });
});

describe('isHookEnabled against the real metadata', () => {
  const on = (id, env) => flags.isHookEnabled(id, env);

  it('keeps security gates in the minimal profile', () => {
    for (const id of ['scout-block', 'pre-flight-validate', 'security-critical-warn', 'security-scan', 'mcp-call-gate', 'research-write-guard']) {
      expect([id, on(id, { ARCHON_HOOK_PROFILE: 'minimal' })]).toEqual([id, true]);
    }
  });

  it('drops advisory hooks from minimal but runs them by default', () => {
    expect(on('prompt-logger', { ARCHON_HOOK_PROFILE: 'minimal' })).toBe(false);
    expect(on('prompt-logger', {})).toBe(true);
    expect(on('prompt-logger', { ARCHON_HOOK_PROFILE: 'strict' })).toBe(true);
  });

  it('runs strict-only hooks only under strict', () => {
    expect(on('project-context-reminder', {})).toBe(false);
    expect(on('project-context-reminder', { ARCHON_HOOK_PROFILE: 'strict' })).toBe(true);
  });

  it('lets the disable list switch off even a minimal hook', () => {
    expect(on('scout-block', { ARCHON_HOOK_PROFILE: 'minimal', ARCHON_DISABLED_HOOKS: 'scout-block' })).toBe(false);
  });

  it('treats an id without metadata as standard', () => {
    expect(on('no-such-hook', {})).toBe(true);
    expect(on('no-such-hook', { ARCHON_HOOK_PROFILE: 'minimal' })).toBe(false);
  });
});

describe('hookIdsInCommand', () => {
  it('reads dispatch specs, built-ins included, without their items', () => {
    const cmd = `node "\${CLAUDE_PLUGIN_ROOT}/hooks/dispatch.cjs" 'a+&,?plan-active' b '>c+CLAUDE_HOOK_PHASE=pre' ':project-context-reminder+@Write|Edit'`;
    expect(flags.hookIdsInCommand(cmd)).toEqual(['a', 'b', 'c', 'project-context-reminder']);
  });

  it('reads the script a run-hook command launches', () => {
    expect(flags.hookIdsInCommand(`node "\${CLAUDE_PLUGIN_ROOT}/hooks/lib/run-hook.cjs" "\${CLAUDE_PLUGIN_ROOT}/hooks/compact-handoff.cjs" --resume 2>&1`))
      .toEqual(['compact-handoff']);
    expect(flags.hookIdsInCommand(`node "\${CLAUDE_PLUGIN_ROOT}/hooks/lib/run-hook.cjs" "\${CLAUDE_PLUGIN_ROOT}/scripts/verify-claim.cjs" --hook`))
      .toEqual(['verify-claim']);
  });
});

describe('gating at run time', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-flags-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const fixture = (name, body) => {
    const file = path.join(dir, `${name}.cjs`);
    fs.writeFileSync(file, `'use strict';\nfunction main() {\n${body}\n}\nif (require.main === module) main();\n`);
    return file;
  };
  const spawn = (args, env = {}, input = '{"hook_event_name":"PreToolUse","tool_name":"Bash"}') => {
    const r = spawnSync(process.execPath, args, {
      input, encoding: 'utf-8',
      env: { ...process.env, ARCHON_DISPATCH_HOOK_DIR: dir, ...env },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  describe('dispatch.cjs', () => {
    it('skips a chain member outside the selected profile', () => {
      fixture('speaker', "process.stdout.write('SPOKE');");
      expect(spawn([DISPATCH, 'speaker']).stdout).toBe('SPOKE');
      expect(spawn([DISPATCH, 'speaker'], { ARCHON_HOOK_PROFILE: 'minimal' }).stdout).toBe('');
    });

    it('skips a chain member named in ARCHON_DISABLED_HOOKS and runs the rest', () => {
      fixture('first', "process.stdout.write('1');");
      fixture('second', "process.stdout.write('2');");
      expect(spawn([DISPATCH, 'first', 'second'], { ARCHON_DISABLED_HOOKS: 'first' }).stdout).toBe('2');
    });

    it('gates built-ins by their own id', () => {
      const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: dir });
      const env = { ARCHON_PROJECT_ROOT: dir };
      expect(spawn([DISPATCH, ':project-context-reminder'], env, payload).stderr).toBe('');
      expect(spawn([DISPATCH, ':project-context-reminder'], { ...env, ARCHON_HOOK_PROFILE: 'strict' }, payload).stderr)
        .toMatch(/project init/);
    });
  });

  describe('run-hook.cjs', () => {
    it('runs the script as main, with its own argv and the stdin payload', () => {
      const file = fixture('direct', "const raw = require('fs').readFileSync(0, 'utf-8'); process.stdout.write(process.argv.slice(2).join(' ') + '|' + JSON.parse(raw).tool_name);");
      expect(spawn([RUN_HOOK, file, '--resume', '-x'])).toEqual({ code: 0, stdout: '--resume -x|Bash', stderr: '' });
    });

    it('passes a blocking exit code through', () => {
      const file = fixture('blocker', "process.stderr.write('no'); process.exit(2);");
      expect(spawn([RUN_HOOK, file])).toMatchObject({ code: 2, stderr: 'no' });
    });

    it('exits 0 silently, without running the script, when the hook is off', () => {
      const file = fixture('direct', "process.stdout.write('RAN');");
      expect(spawn([RUN_HOOK, file], { ARCHON_DISABLED_HOOKS: 'direct' })).toEqual({ code: 0, stdout: '', stderr: '' });
      expect(spawn([RUN_HOOK, file], { ARCHON_HOOK_PROFILE: 'minimal' })).toEqual({ code: 0, stdout: '', stderr: '' });
    });
  });
});
