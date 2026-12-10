/**
 * Two ways a hook process used to outstay its welcome:
 *   - an oversized payload (a Write of a huge file) read whole into memory;
 *   - a hook left running after the Claude Code process that started it died,
 *     or wedged far past any sensible timeout.
 * Both must end in a quiet exit 0.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOOKS = path.join(__dirname, '..', '..', 'archon-os', 'hooks');
const SAFE_STDIN = path.join(HOOKS, 'lib', 'safe-stdin.cjs');
const DISPATCH = path.join(HOOKS, 'dispatch.cjs');
const RUN_HOOK = path.join(HOOKS, 'lib', 'run-hook.cjs');
const { installHookWatchdog, MAX_STDIN_BYTES } = require(SAFE_STDIN);

const big = (bytes) => JSON.stringify({ tool_name: 'Write', tool_input: { content: 'x'.repeat(bytes) } });

describe('stdin cap', () => {
  const reader = `require(${JSON.stringify(SAFE_STDIN)}).readStdinSafely(); process.stdout.write('READ');`;
  const run = (input, env = {}) => {
    const r = spawnSync(process.execPath, ['-e', reader], { input, encoding: 'utf-8', env: { ...process.env, HOOK_LOG_LEVEL: '', ...env } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('is 1 MB', () => {
    expect(MAX_STDIN_BYTES).toBe(1024 * 1024);
  });

  it('reads a payload under the cap as before', () => {
    expect(run(big(1000)).stdout).toBe('READ');
  });

  it('exits 0 with no output when the payload is over the cap', () => {
    expect(run(big(MAX_STDIN_BYTES + 10))).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('says why on stderr, once, only in debug mode', () => {
    const r = run(big(MAX_STDIN_BYTES + 10), { HOOK_LOG_LEVEL: 'debug' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toMatch(/stdin_oversized/);
  });

  it('honours ARCHON_HOOK_INPUT_MAX_BYTES', () => {
    expect(run(big(200), { ARCHON_HOOK_INPUT_MAX_BYTES: '100' }).stdout).toBe('');
  });

  it('applies to a whole dispatch chain', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-cap-'));
    try {
      fs.writeFileSync(path.join(dir, 'speaker.cjs'), "if (require.main === module) process.stdout.write('SPOKE');\n");
      const r = spawnSync(process.execPath, [DISPATCH, 'speaker'], {
        input: big(MAX_STDIN_BYTES + 10), encoding: 'utf-8',
        env: { ...process.env, ARCHON_DISPATCH_HOOK_DIR: dir, HOOK_LOG_LEVEL: '' },
      });
      expect({ code: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 0, stdout: '', stderr: '' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A gate that cannot read its input must not wave the call through: a > 1 MB
  // Write would otherwise skip pre-flight, scout-block and the research guard.
  it('blocks (exit 2, reason on stderr) when a fail-closed gate is in the chain', () => {
    const r = spawnSync(process.execPath, [DISPATCH, 'scout-block', 'pre-flight-validate'], {
      input: big(MAX_STDIN_BYTES + 10), encoding: 'utf-8',
      env: { ...process.env, HOOK_LOG_LEVEL: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/ARCHON_HOOK_INPUT_MAX_BYTES/);
  });

  it('blocks when run-hook launches a fail-closed gate with an oversized payload', () => {
    const r = spawnSync(process.execPath, [RUN_HOOK, path.join(HOOKS, 'mcp-call-gate.cjs')], {
      input: big(MAX_STDIN_BYTES + 10), encoding: 'utf-8',
      env: { ...process.env, HOOK_LOG_LEVEL: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/ARCHON_HOOK_INPUT_MAX_BYTES/);
  });

  it('marks exactly the blocking PreToolUse gates fail-closed', () => {
    const { isFailClosed } = require(path.join(HOOKS, 'lib', 'hook-flags.cjs'));
    for (const id of ['scout-block', 'pre-flight-validate', 'research-write-guard', 'mcp-call-gate']) {
      expect(isFailClosed(id)).toBe(true);
    }
    for (const id of ['token-tracker', 'session-start', 'compact-handoff']) {
      expect(isFailClosed(id)).toBe(false);
    }
  });
});

describe('installHookWatchdog', () => {
  // Fake clock and process table: timers are recorded, not scheduled.
  const harness = ({ ppids, alive = () => true, env = {} }) => {
    const calls = { exit: [], timers: [], intervals: [] };
    let i = 0;
    const disarm = installHookWatchdog({
      env,
      getPpid: () => ppids[Math.min(i++, ppids.length - 1)],
      isAlive: alive,
      exit: (code) => calls.exit.push(code),
      setTimer: (fn, ms) => { calls.timers.push({ fn, ms }); return { unref() {} }; },
      setRepeating: (fn, ms) => { calls.intervals.push({ fn, ms }); return { unref() {} }; },
      clearTimer: () => {},
      clearRepeating: () => {},
    });
    return { calls, disarm };
  };

  it('exits 0 when the parent is re-parented away', () => {
    const { calls } = harness({ ppids: [4242, 4242, 1] });
    calls.intervals[0].fn();
    expect(calls.exit).toEqual([]);
    calls.intervals[0].fn();
    expect(calls.exit).toEqual([0]);
  });

  it('exits 0 when the parent pid no longer exists', () => {
    const { calls } = harness({ ppids: [4242], alive: () => false });
    calls.intervals[0].fn();
    expect(calls.exit).toEqual([0]);
  });

  it('exits 0 at the hard deadline, configurable by ARCHON_HOOK_DEADLINE_MS', () => {
    const { calls } = harness({ ppids: [4242], env: { ARCHON_HOOK_DEADLINE_MS: '1500' } });
    expect(calls.timers[0].ms).toBe(1500);
    calls.timers[0].fn();
    expect(calls.exit).toEqual([0]);
  });

  it('fires once, and never after disarm', () => {
    const a = harness({ ppids: [4242], alive: () => false });
    a.calls.intervals[0].fn();
    a.calls.timers[0].fn();
    expect(a.calls.exit).toEqual([0]);

    const b = harness({ ppids: [4242], alive: () => false });
    b.disarm();
    b.calls.intervals[0].fn();
    expect(b.calls.exit).toEqual([]);
  });

  it('does not poll a parent it never had (already orphaned)', () => {
    const { calls } = harness({ ppids: [1] });
    expect(calls.intervals).toEqual([]);
  });
});

describe('watchdog in the real runners', () => {
  let dir;
  let hang;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-wd-'));
    hang = path.join(dir, 'hang.cjs');
    fs.writeFileSync(hang, "if (require.main === module) setInterval(() => {}, 1000);\n");
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const waitGone = async (pid, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (gone(pid)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return gone(pid);
  };

  it('run-hook exits at the hard deadline', () => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [RUN_HOOK, hang], { input: '{}', encoding: 'utf-8', timeout: 10000,
      env: { ...process.env, ARCHON_HOOK_DEADLINE_MS: '400', HOOK_LOG_LEVEL: '' } });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe('');
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 15000);

  it.each([
    ['run-hook', (h) => [RUN_HOOK, h]],
    ['dispatch', () => [DISPATCH, 'hang']],
  ])('%s exits when the process that started it dies', async (_name, argsFor) => {
    // A parent that starts the hook, reports its pid, then dies without it.
    const parent = spawn(process.execPath, ['-e', `
      const { spawn } = require('child_process');
      const c = spawn(process.execPath, ${JSON.stringify(argsFor(hang))}, { stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, ARCHON_DISPATCH_HOOK_DIR: ${JSON.stringify(dir)}, ARCHON_DISPATCH_TIMEOUT_MS: '600000' } });
      c.stdin.end('{}');
      // Die only once the child is up and has seen us as its parent.
      setTimeout(() => process.stdout.write(String(c.pid), () => process.exit(0)), 1500);
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    parent.stdout.on('data', (d) => { out += d; });
    await new Promise((r) => parent.on('close', r));
    const pid = Number(out);
    expect(pid).toBeGreaterThan(0);
    const exited = await waitGone(pid, 8000);
    if (!exited) process.kill(pid, 'SIGKILL');
    expect(exited).toBe(true);
  }, 20000);
});
