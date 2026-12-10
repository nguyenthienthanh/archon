#!/usr/bin/env node

/**
 * scout-block.cjs - Block scanning of large/irrelevant directories
 *
 * Prevents wasteful token usage by blocking access to:
 * - node_modules, __pycache__, .git, dist, build, vendor
 * - Custom patterns from .archonignore (legacy .afignore still read)
 *
 * Disable: ARCHON_SCOUT_BLOCK=false
 *
 * Exit codes:
 * - 0: Command allowed
 * - 2: Command blocked
 */

const fs = require('fs');
const { readStdinSafely } = require('./lib/safe-stdin.cjs');
const path = require('path');

// Default blocked patterns.
// Note: `bin` and `obj` are NOT included by default — they collide with
// legitimate Node `bin/` entrypoints, Go cmd/, and committed compiled assets.
// Projects that want them blocked can add them in `.archonignore`.
const DEFAULT_BLOCKED = [
  'node_modules',
  '__pycache__',
  '.git',
  'dist',
  'build',
  'vendor',
  '.next',
  '.nuxt',
  'coverage',
  '.cache',
  '.turbo',
  'target', // Rust
];

// Build commands that should be allowed
const ALLOWED_COMMANDS = [
  'npm build',
  'npm run build',
  'yarn build',
  'pnpm build',
  'npx build',
  'go build',
  'cargo build',
  'dotnet build',
];

// v4 renamed the scan-exclusion file .afignore -> .archonignore. The old name is
// still honoured because it lives in the USER's repo, not in the plugin: an
// upgrade cannot rewrite it, and silently ignoring it would start scanning
// directories the project had deliberately excluded.
const IGNORE_FILES = ['.archonignore', '.afignore'];

/**
 * Load custom scan-exclusion patterns from .archonignore (or legacy .afignore).
 * The first file that exists wins; the two are not merged, so a project that has
 * both gets exactly the canonical one it just wrote.
 */
function loadCustomPatterns(projectRoot) {
  for (const name of IGNORE_FILES) {
    const ignoreFile = path.join(projectRoot, name);
    if (!fs.existsSync(ignoreFile)) continue;
    return fs.readFileSync(ignoreFile, 'utf-8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'));
  }
  return [];
}

/**
 * Check if a path contains blocked directories
 */
function isBlocked(targetPath, patterns) {
  const normalized = targetPath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/');
  return patterns.some(pattern => {
    const lowerPattern = pattern.toLowerCase();
    return segments.some(segment => segment === lowerPattern);
  });
}

// Commands that read or scan paths. Only these segments are checked, so
// `cd repo && rm -f .git/index.lock` (stale-lock recovery) is not blocked.
const ACCESS_COMMANDS = ['cd', 'ls', 'cat', 'head', 'tail', 'find', 'grep'];
const SYSTEM_PREFIXES = ['/usr/', '/opt/', '/etc/', '/tmp/'];

const FIND_TESTS = ['-path', '-ipath', '-wholename', '-iwholename', '-name', '-iname'];
const FIND_NEGATIONS = ['-not', '!', '\\!'];
const FIND_GROUPING = ['-o', '-or', ')', '\\)'];
const EXCLUDE_FLAGS = ['--exclude', '--exclude-dir', '-g', '--glob'];
const VALUE_FLAGS = ['-n', '-c', '--lines', '--bytes'];

const unquote = (token) => token.replace(/^["']+|["']+$/g, '');

/**
 * True when tokens[i] is the argument of a find test that EXCLUDES what it
 * names: negated (`-not -path X`, `! -path X`) or pruned (`-path X -prune`,
 * `\( -path X -o -path Y \) -prune`). Only tests and grouping may sit between
 * the argument and its -prune, so `-path X -print` stays a visit.
 */
function isFindExclusion(tokens, i) {
  if (!FIND_TESTS.includes(tokens[i - 1])) return false;
  if (FIND_NEGATIONS.includes(tokens[i - 2])) return true;
  for (let j = i + 1; j < tokens.length; j++) {
    if (tokens[j] === '-prune') return true;
    if (FIND_GROUPING.includes(tokens[j])) continue;
    if (FIND_TESTS.includes(tokens[j])) { j++; continue; }
    return false;
  }
  return false;
}

/**
 * The tokens of one access-command segment that name something the command
 * VISITS. Mentioning a directory in order to skip it is the opposite of a visit,
 * so exclusion arguments are dropped: `--exclude[-dir]`, `-g '!…'`, any `!glob`,
 * and negated or pruned find tests. Redirections are not operands either.
 */
function visitedPaths(tokens) {
  const cmd = tokens[0];
  const visited = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (/^\d*[<>]/.test(token)) {            // 2>/dev/null, > out.txt
      if (/^\d*[<>]+&?$/.test(token)) i++;
      continue;
    }
    if (EXCLUDE_FLAGS.some(f => token.startsWith(`${f}=`))) continue;
    if (EXCLUDE_FLAGS.includes(token)) {
      // -g/--glob only excludes when its glob is negated; --exclude always does.
      if (token.startsWith('--exclude') || unquote(tokens[i + 1] || '').startsWith('!')) i++;
      continue;
    }
    if (unquote(token).startsWith('!') && token !== '!') continue;
    if (cmd === 'find' && isFindExclusion(tokens, i)) continue;
    visited.push(unquote(token));
  }
  return visited;
}

/**
 * True when the segment only names things rather than scanning them:
 *   - `ls -d <dir>` prints the entry itself and does not list its contents;
 *   - `cat` / `head` / `tail` of exactly ONE concrete file (no glob, not a
 *     directory) is a read the caller asked for by name, not a scan.
 */
function isPointRead(tokens, visited) {
  const cmd = tokens[0];
  const flags = tokens.slice(1).filter(t => t.startsWith('-'));
  if (cmd === 'ls') {
    const short = flags.filter(f => !f.startsWith('--')).join('');
    return (short.includes('d') || flags.includes('--directory'))
      && !short.includes('R') && !flags.includes('--recursive');
  }
  if (!['cat', 'head', 'tail'].includes(cmd)) return false;
  const operands = visited.filter((t, i) => !t.startsWith('-')
    && !(VALUE_FLAGS.includes(visited[i - 1]) && /^[+-]?\d+[a-z]*$/i.test(t)));
  return operands.length === 1 && !/[*?[\]{}]/.test(operands[0]) && !/[\\/]$/.test(operands[0]);
}

/**
 * Return the blocked pattern a command scans, or null.
 * Checks the first line, split into `&&` / `||` / `;` / `|` segments; a segment
 * counts only when its first word is an access command, and only for the paths
 * it visits — see visitedPaths() and isPointRead() for what does not count.
 */
function findBlockedInCommand(command, patterns) {
  const firstLine = command.split('\n')[0];
  for (const segment of firstLine.split(/&&|\|\||;|\|/)) {
    const tokens = segment.trim().split(/\s+/);
    if (!ACCESS_COMMANDS.includes(tokens[0])) continue;
    const visited = visitedPaths(tokens);
    if (isPointRead(tokens, visited)) continue;
    for (const token of visited) {
      if (!token.includes('/') && !token.includes('\\')) continue;
      if (SYSTEM_PREFIXES.some(p => token.startsWith(p))) continue;
      const segments = token.replace(/\\/g, '/').toLowerCase().split('/');
      const matched = patterns.find(p => segments.includes(p.toLowerCase()));
      if (matched) return matched;
    }
  }
  return null;
}

/**
 * Check if command is an allowed build command
 */
function isAllowedBuildCommand(command) {
  return ALLOWED_COMMANDS.some(allowed => command.includes(allowed));
}

/**
 * Why this tool call is blocked, or null. Pure apart from the patterns passed in.
 */
function blockReason(toolName, toolInput, scanPatterns, writePatterns) {
  const isWrite = /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(toolName);

  // Check file_path parameter (Read, Write, Edit tools)
  const filePath = toolInput.file_path || toolInput.path || '';
  const pathPatterns = isWrite ? writePatterns : scanPatterns;
  if (filePath && isBlocked(filePath, pathPatterns)) {
    return `${filePath} (contains blocked directory)`;
  }

  // Check command parameter (Bash tool)
  const command = toolInput.command || '';
  if (command && !isAllowedBuildCommand(command)) {
    const matched = findBlockedInCommand(command, scanPatterns);
    if (matched) return `command accesses ${matched}`;
  }

  // A Glob `pattern` is a path. A Grep `pattern` is a regex over file CONTENTS
  // (`Grep build` scans nothing — it was a false positive); Grep's path-like
  // parameters are `path` (checked above) and its `glob` filter.
  const pattern = toolName === 'Grep' ? (toolInput.glob || '') : (toolInput.pattern || '');
  if (pattern && isBlocked(pattern, scanPatterns)) {
    return `pattern ${pattern} (contains blocked directory)`;
  }
  return null;
}

function main() {
  if (process.env.ARCHON_SCOUT_BLOCK === 'false') process.exit(0);

  try {
    // Read hook input from stdin
    const input = readStdinSafely();
    if (!input) {
      process.exit(0); // Allow if no input
    }

    const data = JSON.parse(input);
    const toolInput = data.tool_input || {};

    // Get project root (current working directory)
    const projectRoot = process.cwd();

    // Load patterns.
    //
    // Two lists, deliberately. `.archonignore` describes directories not worth
    // SCANNING ("blocked from scanning to save tokens", per its own header) —
    // it is a token-economy list, not a safety boundary. DEFAULT_BLOCKED is the
    // safety boundary: nobody should be writing into node_modules, dist or .git.
    //
    // Applying .archonignore to writes made the plugin contradict itself: this repo
    // lists `__tests__`, and the plugin's own rules make Phase 2 Test RED
    // mandatory, so creating the required failing test was blocked by the
    // plugin that required it. Writes therefore consult DEFAULT_BLOCKED only.
    const customPatterns = loadCustomPatterns(projectRoot);
    const scanPatterns = [...DEFAULT_BLOCKED, ...customPatterns];
    const writePatterns = DEFAULT_BLOCKED;

    const toolName = data.tool_name || data.tool || '';
    const reason = blockReason(toolName, toolInput, scanPatterns, writePatterns);
    require('./lib/gate-ledger.cjs').recordGateHit('scout-block', reason, { tool_name: toolName, tool_input: toolInput });
    if (reason) {
      console.error(`⛔ Blocked: ${reason}`);
      process.exit(2);
    }
    process.exit(0);
  } catch (error) {
    console.error('scout-block error:', error.message);
    process.exit(0);
  }
}

// Run main only when invoked as a script; export pure fns when require()'d.
if (require.main === module) {
  main();
} else {
  module.exports = {
    DEFAULT_BLOCKED,
    isBlocked,
    isAllowedBuildCommand,
    loadCustomPatterns,
    findBlockedInCommand,
    blockReason,
  };
}
