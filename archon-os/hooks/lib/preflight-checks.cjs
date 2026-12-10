/**
 * preflight-checks.cjs — the Tier-1 pre-flight linters, in-process.
 *
 * A line-for-line port of what scripts/preflight/run-all.sh does when
 * pre-flight-validate.cjs calls it on the PreToolUse path:
 *
 *   validate-tool-input.sh · check-command-allowlist.sh · check-path-safety.sh
 *   check-secret-patterns.sh · validate-frontmatter.sh
 *
 * WHY A PORT
 * ----------
 * The shell tree cost one bash per linter plus a jq per field — 55 ms on a
 * Bash call, 145 ms on a Read, 220 ms on an Edit, all of it blocking the tool
 * call, for checks that are a handful of string tests. The same checks here
 * take well under a millisecond and need neither bash nor jq.
 *
 * THE SHELL SCRIPTS STAY. They back the on-demand /archon-os:preflight command
 * and are the reference this port is tested against: the differential suite
 * (lib/__tests__/preflight-checks.test.cjs) runs run-all.sh and runTier1() on
 * the same table of inputs and requires the same exit code and the same stderr,
 * and reads the pattern arrays out of the .sh files to prove the lists below
 * have not drifted. Change a check in both places or that suite goes red.
 *
 * That means quirks are ported too, on purpose — this file changes where the
 * checks run, not what they decide:
 *   - the command allowlist sees the tool input as a JSON string, not the bare
 *     command (run-all.sh pipes $CLAUDE_TOOL_INPUT into it);
 *   - a pattern that starts with a dash never matches in the secret scan
 *     (`grep -qE "$pat"` reads it as an option and errors out).
 * Fixing either is a behaviour change that belongs in its own commit, applied
 * to both implementations.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Shell-semantics helpers
// ---------------------------------------------------------------------------

/**
 * `jq -r '.a // .b // ""'` captured with $(...): the first key whose value is
 * neither null nor false, printed raw, trailing newlines dropped. An input jq
 * cannot index (an array) reads as empty, as the scripts' `|| echo ""` does.
 */
function field(toolInput, ...keys) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return '';
  for (const k of keys) {
    const v = toolInput[k];
    if (v === undefined || v === null || v === false) continue;
    const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    return text.replace(/\n+$/, '');
  }
  return '';
}

/**
 * Compile a POSIX extended regex (as used by bash `=~` and `grep -E`) to a JS
 * RegExp. Only what the pattern tables below use: bracket expressions (where a
 * backslash is a literal character, unlike in JS) and [:space:] / [:digit:].
 */
function ereToRegExp(ere) {
  let out = '';
  let i = 0;
  while (i < ere.length) {
    const c = ere[i];
    if (c === '\\') { out += ere.slice(i, i + 2); i += 2; continue; }
    if (c !== '[') { out += c; i += 1; continue; }
    let j = i + 1;
    let body = '';
    if (ere[j] === '^') { body += '^'; j += 1; }
    if (ere[j] === ']') { body += '\\]'; j += 1; }
    while (j < ere.length && ere[j] !== ']') {
      if (ere.startsWith('[:space:]', j)) { body += ' \\t\\n\\r\\v\\f'; j += 9; }
      else if (ere.startsWith('[:digit:]', j)) { body += '0-9'; j += 9; }
      else if (ere.startsWith('[:alnum:]', j)) { body += 'A-Za-z0-9'; j += 9; }
      else if (ere.startsWith('[:cntrl:]', j)) { body += '\\x00-\\x1f\\x7f'; j += 9; }
      else if (ere[j] === '\\') { body += '\\\\'; j += 1; }
      else if (ere[j] === '[') { body += '\\['; j += 1; }
      else { body += ere[j]; j += 1; }
    }
    out += `[${body}]`;
    i = j + 1;
  }
  // `s`: in a POSIX regex `.` and a negated class match a newline too.
  return new RegExp(out, 's');
}

const compiled = new Map();
function ereTest(ere, text) {
  let re = compiled.get(ere);
  if (!re) { re = ereToRegExp(ere); compiled.set(ere, re); }
  return re.test(text);
}

/**
 * os.path.realpath as check-path-safety.sh's canonicalize() gets it from
 * python3: symlinks resolved for as much of the path as exists, the remainder
 * normalised lexically. fs.realpathSync cannot stand in — it throws on a path
 * that does not exist yet, which is every new file a Write creates.
 */
function realpathLoose(target, hops = { left: 40 }) {
  let cur = '/';
  const abs = target.startsWith('/') ? target : `${process.cwd()}/${target}`;
  for (const name of abs.split('/')) {
    if (!name || name === '.') continue;
    if (name === '..') { cur = path.dirname(cur); continue; }
    const next = cur === '/' ? `/${name}` : `${cur}/${name}`;
    let link = null;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) link = fs.readlinkSync(next);
    } catch { /* does not exist — keep it lexically */ }
    if (link === null || hops.left <= 0) { cur = next; continue; }
    hops.left -= 1;
    cur = realpathLoose(link.startsWith('/') ? link : `${cur}/${link}`, hops);
  }
  return cur;
}

/** One linter's verdict. `code` is the shell exit code: 0 pass, 1 warn, 2 fail. */
const PASS = { code: 0, stderr: '' };
const verdict = (code, ...lines) => ({ code, stderr: lines.map((l) => `${l}\n`).join('') });

// ---------------------------------------------------------------------------
// validate-tool-input.sh
// ---------------------------------------------------------------------------

function validateToolInput(tool, ti) {
  if (tool === 'Read') {
    const fp = field(ti, 'file_path');
    if (!fp) return verdict(2, 'preflight:tool-input FAIL: Read tool missing file_path');
    if (!fp.startsWith('/')) {
      return verdict(1, `preflight:tool-input WARN: Read file_path '${fp}' is relative; absolute path is required by Read tool`);
    }
  } else if (tool === 'Edit') {
    const oldStr = field(ti, 'old_string');
    if (!oldStr) return verdict(2, 'preflight:tool-input FAIL: Edit tool missing old_string');
    if (oldStr === field(ti, 'new_string')) {
      return verdict(1, 'preflight:tool-input WARN: Edit old_string == new_string (no-op edit)');
    }
  } else if (tool === 'Bash') {
    if (!field(ti, 'command')) return verdict(2, 'preflight:tool-input FAIL: Bash tool missing command');
  } else if (tool === 'Write') {
    if (!field(ti, 'file_path')) return verdict(2, 'preflight:tool-input FAIL: Write tool missing file_path');
  }
  return PASS;
}

// ---------------------------------------------------------------------------
// check-command-allowlist.sh
// ---------------------------------------------------------------------------

// Destruction without recourse. Keep identical to HARD_BLOCK in the .sh.
const CMD_HARD_BLOCK = [
  'mkfs\\.[a-z0-9]+',
  'dd[[:space:]]+if=/dev/(zero|random|urandom)[[:space:]]+of=',
  ':\\(\\)\\{[[:space:]]*:\\|:&[[:space:]]*\\};:',
  // Power commands in command position only, so `grep shutdown`, `echo halt`
  // or a commit message passes. Command position = start, a newline or other
  // control char, ; & | ( { ` ! $( , then/do/else, or `sh|bash|zsh|su -c`; then
  // any run of wrappers (sudo/doas with flags, env with flags or VAR=x, a bare
  // VAR=x, time, nohup, command, exec, eval, nice, xargs, systemctl); then an
  // optional quote and /path/. See check-command-allowlist.sh.
  '(^|[;&|({`!]|[[:cntrl:]]|\\$\\(|(^|[^[:alnum:]_])(then|do|else)[[:space:]]|(^|[^[:alnum:]_])((ba|z|da|k)?sh|su)[[:space:]]+(-[[:alnum:]]+[[:space:]]+)*-[[:alnum:]]*c[[:space:]]+)[[:space:]]*((sudo|doas)([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+|env([[:space:]]+(-[^[:space:]]+|[^[:space:]=]+=[^[:space:]]*))*[[:space:]]+|[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+|(time|nohup|command|exec|eval)[[:space:]]+|nice([[:space:]]+-[^[:space:]]+([[:space:]]+-?[0-9]+)?)*[[:space:]]+|xargs([[:space:]]+-[^[:space:]]+)*[[:space:]]+|systemctl([[:space:]]+-[^[:space:]]+)*[[:space:]]+)*[^[:alnum:][:space:]]?(/[^[:space:]]*/)?(shutdown|reboot|halt|poweroff)([^[:alnum:]_.-]|$)',
  'init[[:space:]]+0',
  'chmod[[:space:]]+-R[[:space:]]+777[[:space:]]+/',
  'chown[[:space:]]+-R[[:space:]]+root',
  '>[[:space:]]*/dev/sda',
  'curl.+\\|[[:space:]]*sudo[[:space:]]+(bash|sh)',
  'curl.+\\|[[:space:]]*(bash|sh)[[:space:]]+-c',
];

// Risky but valid in some contexts. Keep identical to WARN_PATTERNS in the .sh.
const CMD_WARN_PATTERNS = [
  'git[[:space:]]+push[[:space:]]+.*--force([[:space:]]|$)',
  'git[[:space:]]+push[[:space:]]+.*-f([[:space:]]|$)',
  'git[[:space:]]+reset[[:space:]]+--hard',
  'git[[:space:]]+clean[[:space:]]+-[a-z]*f',
  'DROP[[:space:]]+(TABLE|DATABASE)',
  'TRUNCATE[[:space:]]+TABLE',
  'DELETE[[:space:]]+FROM[[:space:]]+[a-z_]+[[:space:]]*;',
  'sudo',
  'eval[[:space:]]+',
];

const RM_PREFIX_WORDS = new Set(['sudo', 'env', 'command', 'nohup', 'time', '!']);
const RM_CATASTROPHIC = new Set([
  '/', '//', '///', '/.', '/./', '/*', '//*', '~', '~/', '~/*',
  '$HOME', '${HOME}', '$HOME/', '${HOME}/', '$HOME/*', '${HOME}/*',
]);
const RM_RISKY_DIRS = ['node_modules', 'dist', 'build', '.next', '.aura'];

const words = (segment) => segment.split(/[ \t\n]+/).filter(Boolean);

function segmentIsRm(tokens) {
  const first = tokens.find((t) => !RM_PREFIX_WORDS.has(t) && !t.includes('='));
  return first !== undefined && (first === 'rm' || first.endsWith('/rm'));
}

function isRecursiveFlag(tok) {
  if (tok === '--recursive' || tok.startsWith('--recursive=')) return true;
  if (tok.startsWith('--')) return false;
  return tok.startsWith('-') && /[rR]/.test(tok.slice(1));
}

function unquote(tok) {
  let s = tok;
  if (s.startsWith('"')) s = s.slice(1);
  if (s.endsWith('"')) s = s.slice(0, -1);
  if (s.startsWith("'")) s = s.slice(1);
  if (s.endsWith("'")) s = s.slice(0, -1);
  return s;
}

/** 0 catastrophic target · 1 merely risky · 2 nothing notable. */
function rmTargetClass(tokens) {
  let risky = false;
  for (const tok of tokens) {
    if (tok.startsWith('-')) continue;
    const bare = unquote(tok);
    if (RM_CATASTROPHIC.has(bare)) return 0;
    if (bare === '.' || bare === '..' || bare.startsWith('./') ||
        RM_RISKY_DIRS.some((d) => bare === d || bare.startsWith(`${d}/`))) risky = true;
  }
  return risky ? 1 : 2;
}

/** 0 catastrophic recursive rm · 1 risky recursive rm · 2 neither. */
function classifyRm(cmd) {
  let worst = 2;
  for (const segment of cmd.split(/[;|&()\n]/)) {
    const tokens = words(segment);
    if (tokens.length === 0 || !segmentIsRm(tokens) || !tokens.some(isRecursiveFlag)) continue;
    worst = Math.min(worst, rmTargetClass(tokens));
    if (worst === 0) break;
  }
  return worst;
}

function checkCommandAllowlist(cmd) {
  if (!cmd) return PASS;
  const rmClass = classifyRm(cmd);
  if (rmClass === 0) {
    return verdict(2, 'preflight:cmd-allowlist FAIL: recursive rm targeting / or $HOME', `  command: ${cmd}`);
  }
  for (const pat of CMD_HARD_BLOCK) {
    if (ereTest(pat, cmd)) {
      return verdict(2, `preflight:cmd-allowlist FAIL: hard-blocked pattern matched (${pat})`, `  command: ${cmd}`);
    }
  }
  if (rmClass === 1) {
    return verdict(1, 'preflight:cmd-allowlist WARN: recursive rm of a build/dependency dir — verify intent', `  command: ${cmd}`);
  }
  for (const pat of CMD_WARN_PATTERNS) {
    if (ereTest(pat, cmd)) return verdict(1, `preflight:cmd-allowlist WARN: ${pat} — verify intent`);
  }
  return PASS;
}

// ---------------------------------------------------------------------------
// check-path-safety.sh
// ---------------------------------------------------------------------------

const SYSTEM_FILES = new Set(['/etc/passwd', '/etc/shadow', '/etc/sudoers']);
const SYSTEM_DIRS = ['/etc/sudoers.d/', '/root/', '/proc/', '/sys/', '/dev/'];
// Paths under $HOME (a file, or a directory and everything below it). All of
// $HOME is otherwise a safe area, so these lists are what stand between a
// `../../../` and the user's credentials, shell profile or Claude settings.
// Keep both identical to the arrays of the same name in check-path-safety.sh.
// A project's own .claude/ is not under $HOME/.claude unless the project IS
// $HOME, in which case it is protected too (fail closed).
//
// HOME_PROTECTED — refused for writes (Edit/Write): credential stores AND
// persistence points (shell profiles, ~/.claude settings and hooks, launch
// agents). Writing ~/.claude/settings.json is refused on purpose: it registers
// hooks that run on every tool call.
const HOME_PROTECTED = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gcloud',
  'Library/LaunchAgents',
  '.secrets',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks',
  '.config/gh',
  '.config/fish',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.pypirc',
  '.zshrc',
  '.zprofile',
  '.bashrc',
  '.bash_profile',
  '.profile',
];

// HOME_READ_PROTECTED — refused for reads too: credential stores only. Shell
// profiles and ~/.claude/* stay readable (the owner reads them routinely).
const HOME_READ_PROTECTED = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gcloud',
  '.secrets',
  '.netrc',
  '.npmrc',
  '.git-credentials',
  '.pypirc',
  '.config/gh',
  '.kube',
  '.docker',
];

/** @param {{access?: 'read'|'write'}} opts  access defaults to write (stricter). */
function checkPathSafety(target, { cwd = process.cwd(), home = process.env.HOME, access = 'write' } = {}) {
  if (!target) return PASS;
  // `~` and `~/…` mean $HOME, as the shell would read them.
  const spelled = (target === '~' || target.startsWith('~/')) && home ? `${home}${target.slice(1)}` : target;

  // Judged after canonicalization (below): a `../../` that lands back inside
  // the repo is a monorepo hop, not an escape.
  const traversal = /\.\.\/[\s\S]*\.\.\//.test(target);
  if (SYSTEM_FILES.has(target) || SYSTEM_DIRS.some((d) => target.startsWith(d))) {
    return verdict(2, `preflight:path-safety FAIL: system path ${target}`);
  }
  if (target.endsWith('.ssh/id_rsa') || target.endsWith('.ssh/id_ed25519') ||
      target.endsWith('/.aws/credentials') || target.includes('/.config/gcloud/')) {
    return verdict(2, `preflight:path-safety FAIL: credential path ${target}`);
  }

  // Canonical form leaves a traversal or a symlink no spelling to hide in.
  const abs = realpathLoose(spelled.startsWith('/') ? spelled : `${cwd}/${spelled}`);
  const repoRoot = realpathLoose(cwd);
  const homeC = realpathLoose(home || '/dev/null');

  if (homeC && homeC !== '/dev/null') {
    for (const dir of access === 'read' ? HOME_READ_PROTECTED : HOME_PROTECTED) {
      const store = `${homeC}/${dir}`;
      if (abs === store || abs.startsWith(`${store}/`)) {
        return verdict(2, `preflight:path-safety FAIL: credential/persistence path ${target} (resolves to ${abs})`);
      }
    }
  }

  const sandboxes = [repoRoot, realpathLoose('/tmp'), realpathLoose('/var/tmp'), '/tmp', '/var/tmp', homeC];
  if (abs === repoRoot || sandboxes.some((root) => abs.startsWith(`${root}/`))) return PASS;
  if (traversal) return verdict(2, `preflight:path-safety FAIL: traversal pattern in ${target}`);
  return verdict(1, `preflight:path-safety WARN: ${target} resolves outside repo + sandbox dirs`);
}

// ---------------------------------------------------------------------------
// check-secret-patterns.sh
// ---------------------------------------------------------------------------

// High-confidence secrets. Keep identical to HARD_PATTERNS in the .sh.
const SECRET_HARD_PATTERNS = [
  'AKIA[0-9A-Z]{16}',
  'aws_secret_access_key[[:space:]]*=[[:space:]]*[A-Za-z0-9/+=]{40}',
  'AIza[0-9A-Za-z_\\-]{35}',
  'ya29\\.[0-9A-Za-z_\\-]+',
  'sk-[A-Za-z0-9]{32,}',
  'sk-ant-[A-Za-z0-9_\\-]{40,}',
  'ghp_[A-Za-z0-9]{36}',
  'gho_[A-Za-z0-9]{36}',
  'ghs_[A-Za-z0-9]{36}',
  'github_pat_[A-Za-z0-9_]{82}',
  'glpat-[A-Za-z0-9_\\-]{20}',
  'xox[baprs]-[A-Za-z0-9-]{10,}',
  '-----BEGIN[[:space:]]+(RSA|OPENSSH|EC|DSA|PGP)[[:space:]]+PRIVATE[[:space:]]+KEY-----',
];

// Heuristic; may be example values. Keep identical to WARN_PATTERNS in the .sh.
const SECRET_WARN_PATTERNS = [
  '(password|passwd)[[:space:]]*[:=][[:space:]]*"[^"<>\\$\\{]{8,}"',
  '(api[_-]?key|apikey|secret)[[:space:]]*[:=][[:space:]]*"[A-Za-z0-9_\\-]{16,}"',
  '(token|bearer)[[:space:]]*[:=][[:space:]]*"[A-Za-z0-9_\\.\\-]{20,}"',
  'eyJ[A-Za-z0-9_\\-]{20,}\\.eyJ[A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,}',
];

/** `echo "$CONTENT" | grep -qE "$pat"` — grep matches one line at a time. */
function grepLines(pat, lines) {
  // The .sh passes the pattern with `-e`, so a pattern that starts with a dash
  // (the private-key header) is a pattern, not a grep option.
  return lines.some((line) => ereTest(pat, line));
}

function checkSecretPatterns(content) {
  if (!content) return PASS;
  const lines = content.split('\n');
  for (const pat of SECRET_HARD_PATTERNS) {
    if (grepLines(pat, lines)) {
      // Never echo the matched secret — only the pattern label.
      return verdict(2, 'preflight:secrets FAIL: high-confidence credential pattern detected', `  pattern class: ${pat.slice(0, 30)}...`);
    }
  }
  for (const pat of SECRET_WARN_PATTERNS) {
    if (grepLines(pat, lines)) {
      return verdict(1, "preflight:secrets WARN: heuristic credential pattern; verify it's a placeholder/test value");
    }
  }
  return PASS;
}

// ---------------------------------------------------------------------------
// validate-frontmatter.sh
// ---------------------------------------------------------------------------

const FRONTMATTER_SKIP = /^(README\.md|CHANGELOG\.md|CLAUDE\.md|MIGRATION_.*\.md)$/s;
// First match wins, as in the script's case statement (`*` there crosses `/`).
const FRONTMATTER_TYPES = [
  ['agent', /\/agents\/.*\.md$/s, ['name', 'description'], 'agent'],
  ['skill', /\/skills\/.*\/SKILL\.md$/s, ['name', 'description'], 'skill'],
  ['rule', /\/rules\/.*\/.*\.md$/s, [], 'rule'],
  ['command', /\/commands\/.*\.md$/s, [], 'command'],
  ['plan', /\/\.claude\/plans\//s, ['id', 'tier', 'status', 'intent'], 'plan node'],
];

function validateFrontmatter(file, { cwd = process.cwd() } = {}) {
  if (!file || !file.endsWith('.md')) return PASS;
  let text;
  try {
    const onDisk = path.resolve(cwd, file);
    if (!fs.statSync(onDisk).isFile()) return PASS;
    text = fs.readFileSync(onDisk, 'utf8');
  } catch { return PASS; }
  if (FRONTMATTER_SKIP.test(path.basename(file))) return PASS;

  const lines = text.split('\n');
  if (lines[0] !== '---') return PASS;
  const fm = [];
  let delimiters = 0;
  for (const line of lines) {
    if (line === '---') { delimiters += 1; if (delimiters === 2) break; continue; }
    if (delimiters === 1) fm.push(line);
  }
  if (!fm.join('\n').replace(/\n+$/, '')) {
    return verdict(1, `preflight:frontmatter WARN: ${file} has frontmatter delimiter but no content`);
  }

  const type = FRONTMATTER_TYPES.find(([, glob]) => glob.test(file));
  if (!type) return PASS;
  const [name, , required, label] = type;
  for (const key of required) {
    if (!fm.some((line) => line.startsWith(`${key}:`))) {
      return verdict(2, `preflight:frontmatter FAIL: ${file} missing required field '${key}' for ${label}`);
    }
  }
  if (name === 'skill' && !fm.some((line) => /^user-invocable:[ \t\r\v\f]*false/.test(line))) {
    return verdict(1, `preflight:frontmatter WARN: ${file} skill missing 'user-invocable: false' (Commands-vs-Skills architecture rule)`);
  }
  return PASS;
}

// ---------------------------------------------------------------------------
// run-all.sh (auto-dispatch mode)
// ---------------------------------------------------------------------------

/**
 * Run every Tier-1 linter that applies to this tool call.
 *
 * @param {string} tool       tool_name from the hook payload
 * @param {object} toolInput  tool_input from the hook payload
 * @param {{cwd?: string, home?: string}} [opts]
 * @returns {{code: 0|1|2, stderr: string}} the most severe verdict, and every
 *   linter's message in the order run-all.sh would have printed them
 */
function runTier1(tool, toolInput, opts) {
  // No tool input object means run-all.sh had no CLAUDE_TOOL_ARGS to look at.
  if (!tool || !toolInput || typeof toolInput !== 'object') return PASS;

  const results = [validateToolInput(tool, toolInput)];
  if (tool === 'Bash') {
    // The bare command, not the JSON envelope: inside JSON a command is wrapped
    // in quotes, so `rm -rf /` never sat on a segment boundary and slipped past.
    results.push(checkCommandAllowlist(field(toolInput, 'command')));
  } else if (tool === 'Read') {
    results.push(checkPathSafety(field(toolInput, 'file_path', 'path'), { ...opts, access: 'read' }));
  } else if (tool === 'Edit' || tool === 'Write') {
    results.push(checkPathSafety(field(toolInput, 'file_path', 'path'), { ...opts, access: 'write' }));
    results.push(checkSecretPatterns(field(toolInput, 'content', 'new_string')));
    results.push(validateFrontmatter(field(toolInput, 'file_path'), opts));
  }
  return {
    code: Math.max(...results.map((r) => r.code)),
    stderr: results.map((r) => r.stderr).join(''),
  };
}

module.exports = {
  runTier1,
  // Exported for the drift test, which compares them with the .sh arrays.
  CMD_HARD_BLOCK,
  CMD_WARN_PATTERNS,
  HOME_PROTECTED,
  HOME_READ_PROTECTED,
  SECRET_HARD_PATTERNS,
  SECRET_WARN_PATTERNS,
};
