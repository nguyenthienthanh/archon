/**
 * Tests for archon-os/hooks/scout-block.cjs
 *
 * Imports pure functions directly from the production hook — NO re-declaration.
 * Coverage reports under `npx jest --coverage` reflect real source touched.
 */

const fs = require('fs');
const path = require('path');

const {
  DEFAULT_BLOCKED,
  isBlocked,
  isAllowedBuildCommand,
  loadCustomPatterns,
  findBlockedInCommand,
} = require('../../archon-os/hooks/scout-block.cjs');

const { spawnSync } = require('child_process');
const HOOK = path.join(__dirname, '../../archon-os/hooks/scout-block.cjs');
const runHook = (toolInput, env = {}) => spawnSync('node', [HOOK], {
  input: JSON.stringify({ tool_input: toolInput }),
  env: { ...process.env, ...env },
  encoding: 'utf8',
});

describe('scout-block', () => {
  describe('isBlocked', () => {
    it('blocks path containing node_modules', () => {
      expect(isBlocked('/project/node_modules/lodash/index.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing .git', () => {
      expect(isBlocked('/project/.git/config', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing dist', () => {
      expect(isBlocked('/project/dist/bundle.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing build', () => {
      expect(isBlocked('/project/build/output.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing __pycache__', () => {
      expect(isBlocked('/project/__pycache__/module.pyc', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing vendor', () => {
      expect(isBlocked('/project/vendor/package/file.php', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing .next', () => {
      expect(isBlocked('/project/.next/static/chunk.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing .nuxt', () => {
      expect(isBlocked('/project/.nuxt/dist/server.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing coverage', () => {
      expect(isBlocked('/project/coverage/lcov-report/index.html', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing .cache', () => {
      expect(isBlocked('/project/.cache/data.json', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing .turbo', () => {
      expect(isBlocked('/project/.turbo/cache/hash', DEFAULT_BLOCKED)).toBe(true);
    });

    it('blocks path containing target (Rust)', () => {
      expect(isBlocked('/project/target/debug/binary', DEFAULT_BLOCKED)).toBe(true);
    });

    // Reflects current behavior: bin/ and obj/ are NOT in DEFAULT_BLOCKED anymore
    // (they collided with Node bin/ entrypoints, Go cmd/, committed binaries).
    // Projects that want them blocked add to .archonignore.
    it('does NOT block path containing bin by default (Node/Go bin/ collide)', () => {
      expect(isBlocked('/project/bin/server', DEFAULT_BLOCKED)).toBe(false);
    });

    it('does NOT block path containing obj by default', () => {
      expect(isBlocked('/project/obj/Debug/net6.0/app.dll', DEFAULT_BLOCKED)).toBe(false);
    });

    it('blocks bin when added via custom patterns', () => {
      expect(isBlocked('/project/bin/server', [...DEFAULT_BLOCKED, 'bin'])).toBe(true);
    });

    it('allows normal source paths', () => {
      expect(isBlocked('/project/src/index.js', DEFAULT_BLOCKED)).toBe(false);
    });

    it('allows paths with similar but non-matching names', () => {
      expect(isBlocked('/project/src/distribution/main.js', DEFAULT_BLOCKED)).toBe(false);
    });

    it('is case insensitive', () => {
      expect(isBlocked('/project/Node_Modules/pkg/index.js', DEFAULT_BLOCKED)).toBe(true);
      expect(isBlocked('/project/DIST/bundle.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('handles Windows-style backslash paths', () => {
      expect(isBlocked('C:\\project\\node_modules\\pkg\\index.js', DEFAULT_BLOCKED)).toBe(true);
    });

    it('matches exact segments only', () => {
      expect(isBlocked('/project/builder/output.js', DEFAULT_BLOCKED)).toBe(false);
    });

    it('blocks with custom patterns', () => {
      const customPatterns = [...DEFAULT_BLOCKED, 'my_custom_dir'];
      expect(isBlocked('/project/my_custom_dir/file.txt', customPatterns)).toBe(true);
    });

    it('allows empty path', () => {
      expect(isBlocked('', DEFAULT_BLOCKED)).toBe(false);
    });
  });

  describe('isAllowedBuildCommand', () => {
    it('allows "npm build"', () => {
      expect(isAllowedBuildCommand('npm build')).toBe(true);
    });

    it('allows "npm run build"', () => {
      expect(isAllowedBuildCommand('npm run build')).toBe(true);
    });

    it('allows "yarn build"', () => {
      expect(isAllowedBuildCommand('yarn build')).toBe(true);
    });

    it('allows "pnpm build"', () => {
      expect(isAllowedBuildCommand('pnpm build')).toBe(true);
    });

    it('allows "npx build"', () => {
      expect(isAllowedBuildCommand('npx build')).toBe(true);
    });

    it('allows "go build"', () => {
      expect(isAllowedBuildCommand('go build ./...')).toBe(true);
    });

    it('allows "cargo build"', () => {
      expect(isAllowedBuildCommand('cargo build --release')).toBe(true);
    });

    it('allows "dotnet build"', () => {
      expect(isAllowedBuildCommand('dotnet build MyProject.csproj')).toBe(true);
    });

    it('blocks non-build commands', () => {
      expect(isAllowedBuildCommand('rm -rf /')).toBe(false);
    });

    it('blocks commands that partially match', () => {
      // 'echo build' contains substring 'build' but not any ALLOWED entry verbatim.
      expect(isAllowedBuildCommand('echo build')).toBe(false);
    });
  });

  describe('loadCustomPatterns', () => {
    const tmpDir = path.join(__dirname, 'tmp-scout-test');

    beforeEach(() => {
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
    });

    afterEach(() => {
      // Recursive, not a named-file unlink: the loader reads two filenames now
      // (.archonignore and the legacy .afignore), and an rmdir that only knows
      // about one leaves the other behind and fails with ENOTEMPTY.
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns empty array when .archonignore does not exist', () => {
      expect(loadCustomPatterns(tmpDir)).toEqual([]);
    });

    it('loads patterns from .archonignore', () => {
      fs.writeFileSync(path.join(tmpDir, '.archonignore'), 'custom_dir\nanother_dir\n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['custom_dir', 'another_dir']);
    });

    it('ignores comment lines', () => {
      fs.writeFileSync(path.join(tmpDir, '.archonignore'), '# comment\ncustom_dir\n# another comment\n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['custom_dir']);
    });

    it('ignores empty lines', () => {
      fs.writeFileSync(path.join(tmpDir, '.archonignore'), 'dir1\n\n\ndir2\n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['dir1', 'dir2']);
    });

    it('trims whitespace', () => {
      fs.writeFileSync(path.join(tmpDir, '.archonignore'), '  dir1  \n  dir2  \n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['dir1', 'dir2']);
    });

    // The ignore file lives in the user's repo, so a plugin upgrade cannot
    // rewrite it. Dropping the legacy name would silently start scanning
    // directories a project had deliberately excluded.
    it('still reads a legacy .afignore when .archonignore is absent', () => {
      fs.writeFileSync(path.join(tmpDir, '.afignore'), 'legacy_dir\n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['legacy_dir']);
    });

    it('prefers .archonignore over a legacy .afignore rather than merging them', () => {
      fs.writeFileSync(path.join(tmpDir, '.archonignore'), 'canonical_dir\n');
      fs.writeFileSync(path.join(tmpDir, '.afignore'), 'legacy_dir\n');
      expect(loadCustomPatterns(tmpDir)).toEqual(['canonical_dir']);
    });
  });

  describe('findBlockedInCommand', () => {
    it('blocks an access command that scans a blocked dir', () => {
      expect(findBlockedInCommand('ls node_modules/react', DEFAULT_BLOCKED)).toBe('node_modules');
      expect(findBlockedInCommand('cat node_modules/react/*.json', DEFAULT_BLOCKED)).toBe('node_modules');
    });

    it('blocks cd into .git', () => {
      expect(findBlockedInCommand('cd /repo/.git && ls', DEFAULT_BLOCKED)).toBe('.git');
    });

    it('checks every segment of a chained command', () => {
      expect(findBlockedInCommand('git status; grep -r TODO dist/', DEFAULT_BLOCKED)).toBe('dist');
    });

    // An argument that EXCLUDES a directory is the opposite of visiting it.
    // These used to be blocked, taking the whole compound command with them.
    describe('exclusion arguments are not a visit', () => {
      const allowed = [
        "find . -name '*.cjs' -not -path '*/node_modules/*'",
        "find . -name '*.cjs' ! -path './node_modules/*' ! -path './.git/*'",
        "find . -type f \\! -path '*/dist/*'",
        "find . -path ./node_modules/x -prune -o -name '*.js' -print",
        "find . \\( -path ./dist/a -o -path ./build/b \\) -prune -o -type f -print",
        'grep -rn TODO . --exclude-dir=./node_modules/',
        'grep -rn TODO . --exclude-dir ./node_modules/',
        "grep -rn TODO . --exclude='*/dist/*'",
        "grep -rn TODO src -g '!**/node_modules/**'",
      ];
      it.each(allowed)('allows: %s', (cmd) => {
        expect(findBlockedInCommand(cmd, DEFAULT_BLOCKED)).toBeNull();
      });

      it('still blocks a find that starts INSIDE a blocked dir, exclusions or not', () => {
        expect(findBlockedInCommand("find ./node_modules/react -name '*.js' -not -path '*/dist/*'", DEFAULT_BLOCKED)).toBe('node_modules');
      });

      it('still blocks a find that selects a blocked dir with a positive -path', () => {
        expect(findBlockedInCommand("find . -path '*/node_modules/*' -name package.json", DEFAULT_BLOCKED)).toBe('node_modules');
      });

      it('still blocks a recursive grep into a blocked dir', () => {
        expect(findBlockedInCommand('grep -rn TODO ./dist/ --exclude-dir=maps', DEFAULT_BLOCKED)).toBe('dist');
      });
    });

    // Reading ONE named file is not a scan. Build output is where the answer to
    // "what did the bundler emit" lives, and it was unreachable.
    describe('explicit single-file reads', () => {
      it.each([
        'cat dist/app.js',
        'head -n 40 build/index.html',
        'head -40 coverage/lcov.info',
        'tail -c 2000 target/debug/build.log',
        'cat "node_modules/react/package.json"',
        'cat dist/app.js 2>/dev/null',
      ])('allows: %s', (cmd) => {
        expect(findBlockedInCommand(cmd, DEFAULT_BLOCKED)).toBeNull();
      });

      it('blocks a glob, a directory, or several files at once', () => {
        expect(findBlockedInCommand('cat dist/*.js', DEFAULT_BLOCKED)).toBe('dist');
        expect(findBlockedInCommand('head dist/', DEFAULT_BLOCKED)).toBe('dist');
        expect(findBlockedInCommand('cat dist/a.js dist/b.js', DEFAULT_BLOCKED)).toBe('dist');
        expect(findBlockedInCommand('tail -n 5 src/a.js build/b.js', DEFAULT_BLOCKED)).toBe('build');
      });
    });

    describe('ls -d names a directory without listing it', () => {
      it('allows ls -d on a blocked dir', () => {
        expect(findBlockedInCommand('ls -d /repo/.git', DEFAULT_BLOCKED)).toBeNull();
        expect(findBlockedInCommand('ls -ld ./node_modules/react', DEFAULT_BLOCKED)).toBeNull();
        expect(findBlockedInCommand('ls --directory ./dist/assets', DEFAULT_BLOCKED)).toBeNull();
      });

      it('still blocks a plain or recursive listing', () => {
        expect(findBlockedInCommand('ls /repo/.git', DEFAULT_BLOCKED)).toBe('.git');
        expect(findBlockedInCommand('ls -la ./node_modules/react', DEFAULT_BLOCKED)).toBe('node_modules');
        expect(findBlockedInCommand('ls -dR ./dist/assets', DEFAULT_BLOCKED)).toBe('dist');
      });
    });

    // Stale-lock recovery: only the `cd` segment is an access command, and it
    // does not touch a blocked dir. The rm segment must not be scanned.
    it('allows removing a stale git lock after cd', () => {
      expect(findBlockedInCommand('cd /repo && rm -f .git/index.lock', DEFAULT_BLOCKED)).toBeNull();
    });

    it('allows non-access commands that mention .git', () => {
      expect(findBlockedInCommand('rm -f /repo/.git/index.lock', DEFAULT_BLOCKED)).toBeNull();
    });

    it('does not treat "tools"/"concat" as ls/cat', () => {
      expect(findBlockedInCommand('echo tools /x/node_modules/y', DEFAULT_BLOCKED)).toBeNull();
      expect(findBlockedInCommand('npx concat /x/dist/a.js', DEFAULT_BLOCKED)).toBeNull();
    });

    it('skips system paths', () => {
      expect(findBlockedInCommand('ls /usr/local/lib/node_modules', DEFAULT_BLOCKED)).toBeNull();
    });
  });

  describe('blockReason', () => {
    const { blockReason } = require('../../archon-os/hooks/scout-block.cjs');
    const reason = (tool, input) => blockReason(tool, input, DEFAULT_BLOCKED, DEFAULT_BLOCKED);

    it.each(['build', 'node_modules', 'dist', 'coverage', 'target'])(
      'lets Grep search file CONTENTS for the word %s — a content regex scans nothing',
      (word) => expect(reason('Grep', { pattern: word })).toBeNull(),
    );

    it('still blocks Grep when the PATH it scans is a blocked dir', () => {
      expect(reason('Grep', { pattern: 'TODO', path: '/repo/dist' })).toMatch(/dist/);
    });

    it('blocks a Grep whose glob filter walks a blocked dir', () => {
      expect(reason('Grep', { pattern: 'TODO', glob: 'dist/**/*.js' })).toMatch(/dist/);
    });

    it('still blocks a Glob pattern that walks a blocked dir', () => {
      expect(reason('Glob', { pattern: 'node_modules/**/*.d.ts' })).toMatch(/node_modules/);
    });
  });

  describe('hook process', () => {
    it('blocks with exit 2 by default', () => {
      expect(runHook({ command: 'ls node_modules/x' }).status).toBe(2);
    });

    it('ARCHON_SCOUT_BLOCK=false disables the hook', () => {
      const r = runHook({ command: 'ls node_modules/x' }, { ARCHON_SCOUT_BLOCK: 'false' });
      expect(r.status).toBe(0);
    });

    it('lets a compound command through when its only mention of a blocked dir is an exclusion', () => {
      const r = runHook({ command: "cd /repo && find . -name '*.cjs' -not -path '*/node_modules/*' | head -20 && ls -d /repo/.git" });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });
  });
});
