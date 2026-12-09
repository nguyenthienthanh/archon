/**
 * pre-flight-validate.cjs — the blocking Tier-1 gate on PreToolUse.
 *
 * It reads the tool context from stdin (it once read a never-set env var and
 * validated nothing) and runs the linters in-process. Which verdict each input
 * gets is pinned against the shell scripts in
 * archon-os/hooks/lib/__tests__/preflight-checks.test.cjs; this file pins what
 * the HOOK does with a verdict: exit code, the BLOCKED / WARN lines, the
 * single-use bypass, and that it never starts a child process.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', '..', 'archon-os', 'hooks', 'pre-flight-validate.cjs');

let project;

beforeEach(() => {
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-hook-')));
  fs.mkdirSync(path.join(project, '.claude', 'logs'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(project, { recursive: true, force: true });
});

function runHook(payload, env = {}) {
  const res = spawnSync(process.execPath, [HOOK], {
    cwd: project,
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: project, ARCHON_PROJECT_ROOT: project, ...env },
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

const inProject = (rel) => path.join(project, rel);
const DESTRUCTIVE = ['ls;', 'rm', '-rf', '/', '; echo done'].join(' ');

describe('pre-flight-validate — verdict to exit code', () => {
  it('passes a harmless call silently', () => {
    expect(runHook({ tool_name: 'Bash', tool_input: { command: 'ls -la' } })).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('blocks a failing call with exit 2 and tells the model how to bypass', () => {
    const r = runHook({ tool_name: 'Bash', tool_input: { command: DESTRUCTIVE } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('preflight:cmd-allowlist FAIL');
    expect(r.stderr).toContain('[preflight] BLOCKED — pre-flight failure (exit 2). To bypass for the next call only:\n  /archon-os:preflight bypass <reason>\n');
  });

  it('lets a warn-only call through with exit 0 and a WARN line', () => {
    const r = runHook({ tool_name: 'Bash', tool_input: { command: 'git reset --hard HEAD~1' } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('preflight:cmd-allowlist WARN');
    expect(r.stderr).toContain('[preflight] WARN (exit 1) — proceeding\n');
  });

  it('blocks a write that carries a credential', () => {
    const key = `AK${'IA'}${'Q'.repeat(16)}`;
    const r = runHook({ tool_name: 'Write', tool_input: { file_path: inProject('a.js'), content: `k = "${key}"` } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('preflight:secrets FAIL');
    expect(r.stderr).not.toContain(key);
  });

  it('blocks a read of a credential store under HOME', () => {
    const r = runHook({ tool_name: 'Read', tool_input: { file_path: inProject('.ssh/config') } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('preflight:path-safety FAIL');
  });

  it('exits 0 with no payload, a malformed payload, or no tool name', () => {
    for (const payload of ['', 'not json', {}, { tool_input: { command: DESTRUCTIVE } }]) {
      expect(runHook(payload).code).toBe(0);
    }
  });

  it('is silent when ARCHON_PREFLIGHT_DISABLED=true', () => {
    const r = runHook({ tool_name: 'Bash', tool_input: { command: DESTRUCTIVE } }, { ARCHON_PREFLIGHT_DISABLED: 'true' });
    expect(r).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('needs neither bash nor jq on PATH', () => {
    // An empty PATH: any attempt to start bash or jq would fail, and the old
    // hook then skipped every check. The block must still happen.
    const r = runHook({ tool_name: 'Bash', tool_input: { command: DESTRUCTIVE } }, { PATH: '' });
    expect(r.code).toBe(2);
  });
});

describe('pre-flight-validate — single-use bypass', () => {
  const flag = () => inProject('.claude/logs/.preflight-bypass');

  it('lets exactly one blocked call through, then blocks again', () => {
    fs.writeFileSync(flag(), 'reason: fixture cleanup\n');
    const first = runHook({ tool_name: 'Bash', tool_input: { command: DESTRUCTIVE } });
    expect(first.code).toBe(0);
    expect(first.stderr).toContain('[preflight] bypass consumed (reason: fixture cleanup)');
    expect(fs.existsSync(flag())).toBe(false);
    expect(runHook({ tool_name: 'Bash', tool_input: { command: DESTRUCTIVE } }).code).toBe(2);
  });

  it('is not eaten by a search tool that has nothing to bypass', () => {
    fs.writeFileSync(flag(), 'reason: for the next write\n');
    for (const tool of ['Glob', 'Grep']) {
      expect(runHook({ tool_name: tool, tool_input: { pattern: 'x' } }).code).toBe(0);
    }
    expect(fs.existsSync(flag())).toBe(true);
  });
});

/**
 * The hooks.json matcher also covers Glob and Grep, but no Tier 1 linter
 * applies to a read-only search.
 */
describe('pre-flight-validate — tools with no applicable check', () => {
  const { NO_CHECKS_APPLY } = require('../../archon-os/hooks/pre-flight-validate.cjs');

  it('lists exactly the read-only search tools', () => {
    expect([...NO_CHECKS_APPLY].sort()).toEqual(['Glob', 'Grep']);
  });

  it('does not list the tools the linters dispatch on', () => {
    for (const tool of ['Bash', 'Read', 'Write', 'Edit']) {
      expect(NO_CHECKS_APPLY.has(tool)).toBe(false);
    }
  });
});
