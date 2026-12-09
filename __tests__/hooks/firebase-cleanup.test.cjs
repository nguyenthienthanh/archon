/**
 * Tests for archon-os/hooks/firebase-cleanup.cjs
 *
 * Only isFirebaseConfigured is exercised. cleanupDebugLog is deliberately NOT
 * called: it unlinks firebase-debug.log from the real process.cwd() (the path is
 * frozen at module load, so it cannot be redirected at a temp dir), and a unit
 * test must not delete a file out of the working repo.
 */

const { isFirebaseConfigured } = require('../../archon-os/hooks/firebase-cleanup.cjs');

const ENV_KEYS = ['FIREBASE_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS'];
let saved;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/**
 * The hook runs on every session start. Asking the firebase CLI whether the
 * user is logged in costs a subprocess and a network call (10 s cap), and the
 * answer only matters when there is a firebase-debug.log to clean up.
 *
 * A fake `firebase` on PATH records every time it is started.
 */
describe('firebase-cleanup — when the firebase CLI is consulted', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const HOOK = path.join(__dirname, '..', '..', 'archon-os', 'hooks', 'firebase-cleanup.cjs');

  let dir;
  let project;
  let calls;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-cleanup-'));
    project = path.join(dir, 'project');
    calls = path.join(dir, 'firebase-was-called');
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(dir, 'bin', 'firebase'), `#!/bin/sh\necho called >> "${calls}"\necho "No authorized accounts"\n`, { mode: 0o755 });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function runHook() {
    const res = spawnSync(process.execPath, [HOOK], {
      cwd: project,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }),
      encoding: 'utf8',
      env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
    });
    return { code: res.status, stdout: res.stdout };
  }
  const debugLog = () => path.join(project, 'firebase-debug.log');

  it('starts no child process in a project with no firebase files', () => {
    expect(runHook()).toEqual({ code: 0, stdout: '' });
    expect(fs.existsSync(calls)).toBe(false);
  });

  it('starts no child process when firebase.json says the project uses Firebase', () => {
    fs.writeFileSync(path.join(project, 'firebase.json'), '{}');
    fs.writeFileSync(debugLog(), 'debug\n');
    expect(runHook().code).toBe(0);
    expect(fs.existsSync(calls)).toBe(false);
    expect(fs.existsSync(debugLog())).toBe(true); // configured → log kept
  });

  it('still asks the CLI, and cleans up, when a stray debug log is the only firebase file', () => {
    fs.writeFileSync(debugLog(), 'debug\n');
    const r = runHook();
    expect(r.code).toBe(0);
    expect(fs.existsSync(calls)).toBe(true);
    expect(fs.existsSync(debugLog())).toBe(false);
    expect(r.stdout).toContain('Cleaned up unused firebase-debug.log');
  });

  it('still prints the .gitignore tip without consulting the CLI', () => {
    fs.writeFileSync(path.join(project, '.gitignore'), 'node_modules\n');
    expect(runHook().stdout).toContain('Add firebase-debug.log to .gitignore');
    expect(fs.existsSync(calls)).toBe(false);
  });
});

describe('firebase-cleanup', () => {
  describe('isFirebaseConfigured', () => {
    it('is true when FIREBASE_TOKEN is set', () => {
      process.env.FIREBASE_TOKEN = 'fake-token';
      expect(isFirebaseConfigured()).toBe(true);
    });

    it('is true when GOOGLE_APPLICATION_CREDENTIALS is set', () => {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/creds.json';
      expect(isFirebaseConfigured()).toBe(true);
    });

    it('returns a boolean with no env configured', () => {
      expect(typeof isFirebaseConfigured()).toBe('boolean');
    });

    it('does not throw when firebase CLI is absent', () => {
      expect(() => isFirebaseConfigured()).not.toThrow();
    });
  });
});
