/**
 * Tests for archon-os/hooks/phase-checkpoint.cjs
 *
 * The hook is run as a real process against a throwaway repository, because the
 * contract is about what it leaves behind in git:
 *
 *   - OFF unless ARCHON_CHECKPOINT opts in.
 *   - When ON, the snapshot goes to refs/archon/checkpoints/* — the branch,
 *     HEAD, the index and the working tree are exactly as they were.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '../../archon-os/hooks/phase-checkpoint.cjs');
const { writeSessionState } = require('../../archon-os/hooks/lib/config-utils.cjs');
const { isEnabled, createCheckpoint, CHECKPOINT_REF_PREFIX } = require(HOOK);

jest.setTimeout(30000);

const REF_RE = /^refs\/archon\/checkpoints\/pre-phase-2-\d{8}T\d{6}Z$/;

let repo;
let sessionId;
let sessionFile;

const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/archon').split('\n').filter(Boolean);
const indexHash = () => crypto.createHash('sha1')
  .update(fs.readFileSync(path.join(repo, '.git', 'index'))).digest('hex');
const snapshot = () => ({
  head: git('rev-parse', 'HEAD'),
  branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
  commits: git('rev-list', '--count', 'HEAD'),
  status: git('status', '--porcelain'),
  index: indexHash(),
});

function runHook(env = {}) {
  const base = { ...process.env };
  // The suite must not inherit an opt-in (or a legacy spelling of one).
  for (const k of ['ARCHON_CHECKPOINT', 'AF_CHECKPOINT', 'AURA_FROG_CHECKPOINT']) delete base[k];
  return spawnSync(process.execPath, [HOOK], {
    cwd: repo,
    input: '',
    env: { ...base, ARCHON_SESSION_ID: sessionId, ARCHON_PROJECT_ROOT: repo, ...env },
    encoding: 'utf8',
  });
}

function setPhase(phase) {
  writeSessionState(sessionId, { phase, workflowId: 'wf-test' });
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-ckpt-'));
  sessionId = `ckpt-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  sessionFile = path.join(os.tmpdir(), `archon-session-${sessionId}.json`);

  git('init', '-q');
  git('config', 'user.email', 'dev@example.invalid');
  git('config', 'user.name', 'Dev');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.env\n.claude/\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'committed\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  // A working tree mid-task: a modified file, a staged-only file, an untracked
  // file and an ignored one.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'modified\n');
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
  git('add', 'staged.txt');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  fs.writeFileSync(path.join(repo, 'ignored.env'), 'IGNORED=1\n');

  setPhase(2);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(sessionFile, { force: true });
});

describe('phase-checkpoint — opt-in', () => {
  it('does nothing to the repository by default', () => {
    const before = snapshot();
    const r = runHook();
    expect(r.status).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(refs()).toEqual([]);
  });

  it('stays off for explicit falsy values', () => {
    const before = snapshot();
    for (const v of ['false', '0', 'off', '']) {
      expect(runHook({ ARCHON_CHECKPOINT: v }).status).toBe(0);
    }
    expect(snapshot()).toEqual(before);
    expect(refs()).toEqual([]);
  });

  it('isEnabled is true only for an explicit opt-in', () => {
    expect(isEnabled({})).toBe(false);
    expect(isEnabled({ ARCHON_CHECKPOINT: 'false' })).toBe(false);
    expect(isEnabled({ ARCHON_CHECKPOINT: ' OFF ' })).toBe(false);
    expect(isEnabled({ ARCHON_CHECKPOINT: 'true' })).toBe(true);
    expect(isEnabled({ ARCHON_CHECKPOINT: '1' })).toBe(true);
  });

  it('honours the legacy AF_ spelling through env-compat', () => {
    // jest.setup.cjs switches the bridge off suite-wide; this child needs it on.
    expect(runHook({ AF_CHECKPOINT: 'true', ARCHON_ENV_COMPAT_OFF: 'false' }).status).toBe(0);
    expect(refs()).toHaveLength(1);
  });

  it('ignores the legacy spelling when the bridge is switched off', () => {
    expect(runHook({ AF_CHECKPOINT: 'true', ARCHON_ENV_COMPAT_OFF: 'true' }).status).toBe(0);
    expect(refs()).toEqual([]);
  });
});

describe('phase-checkpoint — enabled', () => {
  const on = { ARCHON_CHECKPOINT: 'true' };

  it('stores the snapshot under refs/archon/checkpoints without touching branch, index or tree', () => {
    const before = snapshot();
    const r = runHook(on);
    expect(r.status).toBe(0);

    // Nothing the user can see in `git status` / `git log` moved.
    expect(snapshot()).toEqual(before);

    const [ref, ...rest] = refs();
    expect(rest).toEqual([]);
    expect(ref).toMatch(REF_RE);
    expect(JSON.parse(r.stdout).systemMessage).toContain(ref);

    // The snapshot is the whole un-ignored working tree, parented on HEAD.
    expect(git('ls-tree', '-r', '--name-only', ref).split('\n').sort())
      .toEqual(['.gitignore', 'a.txt', 'new.txt', 'staged.txt']);
    expect(git('show', `${ref}:a.txt`)).toBe('modified');
    expect(git('rev-parse', `${ref}^`)).toBe(before.head);
    expect(git('log', '-1', '--format=%s', ref)).toBe('[archon-os] checkpoint: pre-phase-2');
  });

  it('leaves no temporary index behind', () => {
    runHook(on);
    const leftovers = fs.readdirSync(path.join(repo, '.git')).filter(f => f.includes('checkpoint'));
    expect(leftovers).toEqual([]);
  });

  it('checkpoints a phase once per workflow', () => {
    runHook(on);
    runHook(on);
    expect(refs()).toHaveLength(1);
  });

  it('skips phases other than 2, 3 and 4', () => {
    for (const phase of [1, 5, undefined]) {
      setPhase(phase);
      expect(runHook(on).status).toBe(0);
    }
    expect(refs()).toEqual([]);
  });

  it('does not contend for the index lock another git process holds', () => {
    // The old implementation staged into the real index, so a commit running in
    // another session left "index.lock: File exists" behind.
    fs.writeFileSync(path.join(repo, '.git', 'index.lock'), '');
    expect(runHook(on).status).toBe(0);
    expect(refs()).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, '.git', 'index.lock'))).toBe(true);
  });

  it('is not stopped by, and does not run, a pre-commit hook', () => {
    const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.writeFileSync(hookFile, '#!/bin/sh\ntouch "$(git rev-parse --show-toplevel)/pre-commit-ran"\nexit 1\n', { mode: 0o755 });
    expect(runHook(on).status).toBe(0);
    expect(refs()).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, 'pre-commit-ran'))).toBe(false);
  });

  it('exits 0 outside a git repository', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-plain-'));
    try {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: plain,
        input: '',
        env: { ...process.env, ...on, ARCHON_SESSION_ID: sessionId, ARCHON_PROJECT_ROOT: plain },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
    } finally { fs.rmSync(plain, { recursive: true, force: true }); }
  });
});

describe('phase-checkpoint — createCheckpoint', () => {
  it('returns the ref it wrote, named after the phase and the time', () => {
    const ref = createCheckpoint(3, { cwd: repo, now: new Date('2026-12-09T10:15:00.123Z') });
    expect(ref).toBe(`${CHECKPOINT_REF_PREFIX}pre-phase-3-20261209T101500Z`);
    expect(refs()).toEqual([ref]);
  });

  it('works in a repository with no commits yet', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-unborn-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: empty });
      fs.writeFileSync(path.join(empty, 'first.txt'), 'x\n');
      const ref = createCheckpoint(2, { cwd: empty });
      const run = (...a) => execFileSync('git', a, { cwd: empty, encoding: 'utf8' }).trim();
      expect(run('ls-tree', '-r', '--name-only', ref)).toBe('first.txt');
      expect(run('rev-list', '--count', ref)).toBe('1');
      // Still nothing staged and no branch born.
      expect(run('status', '--porcelain')).toBe('?? first.txt');
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });

  it('does not need a configured git identity', () => {
    git('config', '--unset', 'user.email');
    git('config', '--unset', 'user.name');
    const ref = createCheckpoint(4, {
      cwd: repo,
      env: { ...process.env, HOME: repo, XDG_CONFIG_HOME: repo, GIT_CONFIG_NOSYSTEM: '1' },
    });
    expect(refs()).toEqual([ref]);
  });
});
