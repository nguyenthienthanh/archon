/**
 * Archon OS - Project Detection Cache (staleness only)
 *
 * The detection file (`.claude/project-contexts/<name>/project-detection.json`)
 * is written by the scanner agent. This module only answers "where is it" and
 * "is it still current" for its two callers: hooks/session-start.cjs (the
 * stale-cache banner) and scripts/context-snapshot.cjs (snapshot freshness).
 *
 * Cache invalidation (STORY-0013 — FEAT-008):
 * - git HEAD sha changes (committed-state drift)
 * - content-hash of watch targets changes (working-tree drift)
 * - cache schema-version bump (forces rebuild of old-format caches)
 *
 * The legacy 24h TTL + JS-only KEY_FILES invalidation was REMOVED: it never
 * fired for markdown/bash/yaml projects (none of the KEY_FILES exist), so the
 * detection cache froze for months. Invalidation is now project-type-aware and
 * codebase-change-driven, not clock-driven.
 *
 * The in-process detect/save/workspace API (detectProject, saveCache,
 * getProjectForTask, ...) had no caller and was removed in the dead-code wave.
 *
 * @version 4.0.0
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { TIMEOUT_QUICK_MS, MAX_BUFFER_DEFAULT, warnExecLimit } = require('./exec.cjs');

// Project contexts directory (persistent project data)
const PROJECT_CONTEXTS_DIR = '.claude/project-contexts';
const DETECTION_FILE = 'project-detection.json';

// Cache format version. Bump to force a rebuild of all existing caches whose
// shape predates the current invalidation logic. A loaded cache whose
// `cacheSchema` !== this value is treated as invalid (and re-scanned).
const CACHE_SCHEMA_VERSION = 3;

// Structural source directories used for project-type-aware content hashing.
// For projects with no JS/TS-style KEY_FILES (markdown/bash/yaml plugins, doc
// repos, etc.) these directories ARE the codebase — their file count + mtimes
// drive invalidation. Discovered at depth <= 2 so `archon-os/agents`,
// `packages/*/src`, etc. are found, not just top-level dirs.
const STRUCTURAL_DIRS = [
  'agents', 'skills', 'rules', 'commands', 'hooks',
  'src', 'lib', 'app', 'packages', 'docs'
];

// Bound the recursive walk used when stat-ing a structural directory.
const STRUCTURAL_WALK_MAX_DEPTH = 4;

// Directories to skip when walking
const SKIP_DIRS = [
  'node_modules', 'vendor', '.git', '.svn', '.hg',
  '__pycache__', '.cache', 'dist', 'build', 'out',
  '.next', '.nuxt', '.output', 'coverage', '.claude'
];

// Key files that trigger cache invalidation when changed
const KEY_FILES = [
  'package.json',
  'composer.json',
  'pubspec.yaml',
  'go.mod',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'project.godot',
  'angular.json',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'nuxt.config.ts',
  'vite.config.ts',
  'vitest.config.ts',
  'jest.config.js',
  'tsconfig.json'
];

/**
 * Get project name from current directory or package.json
 */
function getProjectName(dir = '.') {
  const absDir = path.resolve(dir);

  // Canonical identity wins (STORY-0014): if a context dir already exists under
  // the directory basename, use it. This matches where real context lives and
  // prevents the ghost-dir cache-miss bug where package.json `name`
  // ("archon-dev") diverged from the context dir basename ("archon").
  const basename = path.basename(absDir);
  try {
    if (fs.existsSync(path.join(absDir, PROJECT_CONTEXTS_DIR, basename))) {
      return basename;
    }
  } catch (e) {}

  // Try package.json first
  const pkgPath = path.join(absDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name) return pkg.name.replace(/^@[^/]+\//, ''); // Remove scope
    } catch (e) {}
  }

  // Try composer.json
  const composerPath = path.join(absDir, 'composer.json');
  if (fs.existsSync(composerPath)) {
    try {
      const composer = JSON.parse(fs.readFileSync(composerPath, 'utf8'));
      if (composer.name) return composer.name.split('/').pop();
    } catch (e) {}
  }

  // Fall back to directory name
  return path.basename(absDir);
}

/**
 * Get detection file path (in project-contexts)
 */
function getDetectionPath(projectName = null) {
  const name = projectName || getProjectName();
  return path.join(PROJECT_CONTEXTS_DIR, name, DETECTION_FILE);
}

/**
 * Get the current git HEAD sha for a directory. Fail-safe: returns null when
 * git is unavailable or the dir is not a work tree (never throws).
 */
function getGitHead(dir = '.') {
  try {
    // Output is 41 bytes, so maxBuffer is not the concern — a git that hangs
    // (network-backed filesystem, lock contention) is, and this runs on every
    // cache-validity check.
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: TIMEOUT_QUICK_MS,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_BUFFER_DEFAULT
    });
    const sha = out.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch (e) {
    warnExecLimit('git rev-parse HEAD', e);
    return null;
  }
}

/**
 * Discover structural source directories under `dir` (depth <= 2), skipping
 * SKIP_DIRS. Returns absolute paths. Catches both top-level (`agents/`) and
 * single-nested (`archon-os/agents/`) layouts.
 */
function findStructuralDirs(dir = '.') {
  const found = [];
  const seen = new Set();
  const consider = (p) => {
    try {
      if (fs.statSync(p).isDirectory() && !seen.has(p)) { seen.add(p); found.push(p); }
    } catch (_) {}
  };
  // depth 1
  for (const name of STRUCTURAL_DIRS) consider(path.join(dir, name));
  // depth 2 (one level of source-root nesting, e.g. archon-os/)
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) {}
  for (const ent of entries) {
    if (!ent.isDirectory() || SKIP_DIRS.includes(ent.name)) continue;
    for (const name of STRUCTURAL_DIRS) consider(path.join(dir, ent.name, name));
  }
  return found;
}

/**
 * Stat a structural directory cheaply: recursive file count + max mtime,
 * bounded depth, skipping SKIP_DIRS. File count catches add/remove; max mtime
 * catches edits.
 */
function statStructuralDir(root, depth = 0) {
  let count = 0;
  let maxMtimeMs = 0;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return { count, maxMtimeMs }; }
  for (const ent of entries) {
    if (SKIP_DIRS.includes(ent.name)) continue;
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) {
      if (depth < STRUCTURAL_WALK_MAX_DEPTH) {
        const sub = statStructuralDir(full, depth + 1);
        count += sub.count;
        if (sub.maxMtimeMs > maxMtimeMs) maxMtimeMs = sub.maxMtimeMs;
      }
    } else {
      count++;
      try {
        const m = fs.statSync(full).mtimeMs;
        if (m > maxMtimeMs) maxMtimeMs = m;
      } catch (_) {}
    }
  }
  return { count, maxMtimeMs };
}

/**
 * Project-type-aware content hash: hashes every KEY_FILE that exists
 * (mtime+size) AND every discovered structural dir (recursive count + max
 * mtime). Changing agents/, skills/, etc. changes the hash even when no JS
 * config file exists.
 */
function calculateContentHash(dir = '.') {
  const parts = [];

  for (const file of KEY_FILES) {
    const full = path.join(dir, file);
    try {
      if (fs.existsSync(full)) {
        const stat = fs.statSync(full);
        parts.push(`${file}:${stat.mtimeMs}:${stat.size}`);
      }
    } catch (_) {}
  }

  for (const sdir of findStructuralDirs(dir)) {
    const rel = path.relative(dir, sdir) || sdir;
    const { count, maxMtimeMs } = statStructuralDir(sdir);
    parts.push(`${rel}:${count}:${maxMtimeMs}`);
  }

  if (parts.length === 0) return 'empty';

  return crypto.createHash('md5').update(parts.join('|')).digest('hex').substring(0, 16);
}

/**
 * Check if cache is valid (STORY-0013): codebase-change-driven, NOT clock-driven.
 *
 * Invalid when: missing/old schema, content-hash drift, or a committed git-HEAD
 * change. There is intentionally NO age/TTL check — a cache stays valid for as
 * long as the codebase is unchanged, so repeat sessions never re-scan needlessly.
 */
function isCacheValid(cache, dir = '.') {
  if (!cache || typeof cache !== 'object') return false;

  // Old-format caches (pre-STORY-0013) lack cacheSchema → force a rebuild.
  if (cache.cacheSchema !== CACHE_SCHEMA_VERSION) return false;

  // Working-tree drift.
  if (cache.contentHash !== calculateContentHash(dir)) return false;

  // Committed-state drift (only when git is available on both sides).
  const currentGit = getGitHead(dir);
  if (currentGit && cache.gitHead && cache.gitHead !== currentGit) return false;

  return true;
}

/**
 * Inspect cache staleness for surfacing (e.g. the session-start banner).
 * Returns the validity verdict plus a human-readable reason and the sha pair.
 */
function getCacheStaleness(cache, dir = '.') {
  const currentSha = getGitHead(dir);
  const currentContentHash = calculateContentHash(dir);
  const valid = isCacheValid(cache, dir);

  let reason = null;
  if (!cache || typeof cache !== 'object') {
    reason = 'no cache on disk';
  } else if (cache.cacheSchema !== CACHE_SCHEMA_VERSION) {
    reason = 'cache schema changed — rebuilt';
  } else if (currentSha && cache.gitHead && cache.gitHead !== currentSha) {
    const short = (s) => (s ? String(s).substring(0, 7) : '—');
    reason = `git HEAD sha changed (${short(cache.gitHead)} → ${short(currentSha)})`;
  } else if (cache.contentHash !== currentContentHash) {
    reason = 'watched files/dirs changed since last scan';
  }

  return {
    valid,
    stale: !valid,
    reason,
    cachedSha: cache && typeof cache === 'object' ? cache.gitHead ?? null : null,
    currentSha,
    cachedContentHash: cache && typeof cache === 'object' ? cache.contentHash ?? null : null,
    currentContentHash
  };
}

/**
 * Detect test infrastructure in the cwd. Caller: scripts/quality/rubric.cjs (repo profile).
 */
function detectTestInfra() {
  const infra = {
    hasTests: false,
    framework: null,
    configFile: null,
    testDirs: []
  };

  const testDirs = ['tests', 'test', '__tests__', 'spec', 'specs'];
  for (const dir of testDirs) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      infra.testDirs.push(dir);
      infra.hasTests = true;
    }
  }

  const testConfigs = [
    { file: 'vitest.config.ts', framework: 'vitest' },
    { file: 'vitest.config.js', framework: 'vitest' },
    { file: 'jest.config.js', framework: 'jest' },
    { file: 'jest.config.ts', framework: 'jest' },
    { file: 'jest.config.json', framework: 'jest' },
    { file: 'cypress.config.js', framework: 'cypress' },
    { file: 'cypress.config.ts', framework: 'cypress' },
    { file: 'playwright.config.ts', framework: 'playwright' },
    { file: 'phpunit.xml', framework: 'phpunit' },
    { file: 'phpunit.xml.dist', framework: 'phpunit' },
    { file: 'pytest.ini', framework: 'pytest' },
    { file: 'setup.cfg', framework: 'pytest' },
    { file: 'pyproject.toml', framework: 'pytest' }
  ];

  for (const { file, framework } of testConfigs) {
    if (fs.existsSync(file)) {
      infra.hasTests = true;
      infra.framework = framework;
      infra.configFile = file;
      break;
    }
  }

  if (fs.existsSync('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
      if (pkg.scripts && pkg.scripts.test) {
        infra.hasTests = true;
        if (!infra.framework) {
          const testScript = pkg.scripts.test;
          if (testScript.includes('vitest')) infra.framework = 'vitest';
          else if (testScript.includes('jest')) infra.framework = 'jest';
          else if (testScript.includes('mocha')) infra.framework = 'mocha';
          else if (testScript.includes('ava')) infra.framework = 'ava';
        }
      }
    } catch (e) { /* ignore */ }
  }

  return infra;
}

module.exports = {
  detectTestInfra,
  getProjectName,
  getDetectionPath,
  getGitHead,
  calculateContentHash,
  isCacheValid,
  getCacheStaleness,
  CACHE_SCHEMA_VERSION,
  PROJECT_CONTEXTS_DIR
};
