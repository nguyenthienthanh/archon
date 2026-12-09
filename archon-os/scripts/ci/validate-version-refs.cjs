#!/usr/bin/env node
/**
 * validate-version-refs.cjs — CI gate: a version the repo states about ITSELF
 * must be the one in archon-os/.claude-plugin/plugin.json.
 *
 * plugin.json is the single source of truth. Everything else that spells the
 * plugin's version out is a copy, and a copy is only right until the next bump:
 * scripts/dashboard.sh reported "3.7.0-rc.1" through all of v4, and the README
 * banner sat three alphas behind. Nothing failed, because nothing compared them.
 *
 * What is compared (anything not listed here is NOT a claim about the current
 * version and is ignored — docs are free to mention v3.7.4 in history):
 *
 *   manifests   .claude-plugin/marketplace.json   every "version"
 *               archon-os/package.json            top-level "version"
 *   prose       every tracked text file except changelogs:
 *                 Archon OS v<semver>
 *                 Archon OS Version:** <semver>
 *               archon-os/AGENTS.md additionally:  **Version:** <semver>
 *
 * Not compared, on purpose:
 *   archon-os/stats.json — generated on main after the merge, so it lags by
 *       design; scripts/ci/validate-readme-counts.sh owns that file.
 *   docs `last_aligned_with:` — "last reviewed at", allowed to trail;
 *       scripts/ci/validate-doc-maturity.sh owns that window.
 *
 * The file population is `git ls-files`, not a hand-kept list.
 *
 * Baseline: scripts/ci/version-refs-baseline.txt lists known-stale references
 * (`<path><TAB><version>`), so the gate can be on today without first fixing
 * files this change does not own. It only ever shrinks: a baseline line that no
 * longer matches a real mismatch FAILS the gate, so a fixed file must drop its
 * line and the list cannot quietly turn into a permanent allowlist.
 *
 * Exit 0 = clean · 1 = mismatch or stale baseline line · 2 = cannot run.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?`;

const PROSE_PATTERNS = [
  { name: 'Archon OS v<semver>', re: new RegExp(String.raw`Archon OS v(${SEMVER})`, 'g') },
  { name: 'Archon OS Version:** <semver>', re: new RegExp(String.raw`Archon OS Version:\*\*\s*v?(${SEMVER})`, 'g') },
];
const AGENTS_MD = 'archon-os/AGENTS.md';
const AGENTS_PATTERN = { name: '**Version:** <semver>', re: new RegExp(String.raw`\*\*Version:\*\*\s*v?(${SEMVER})`, 'g') };

const MARKETPLACE = '.claude-plugin/marketplace.json';
const PACKAGE_JSON = 'archon-os/package.json';
const PLUGIN_JSON = 'archon-os/.claude-plugin/plugin.json';
const BASELINE = 'archon-os/scripts/ci/version-refs-baseline.txt';

const TEXT_EXT = new Set([
  '.md', '.sh', '.cjs', '.js', '.mjs', '.json', '.yml', '.yaml', '.toon', '.txt', '.py', '.template', '.html', '',
]);

function isScannable(rel) {
  if (/changelog/i.test(rel)) return false;
  if (rel.split('/').includes('node_modules')) return false;
  // This gate and its test necessarily spell out stale versions as examples.
  if (/(^|\/)validate-version-refs(\.test)?\.cjs$/.test(rel)) return false;
  if (rel === BASELINE) return false;
  // Test files carry version strings as fixtures, not as claims about this release.
  if (rel.split('/').includes('__tests__')) return false;
  return TEXT_EXT.has(path.extname(rel).toLowerCase());
}

/** Every self-version claim in one file's text: [{ line, found, pattern }]. */
function scanText(text, rel) {
  const out = [];
  const patterns = rel === AGENTS_MD ? [...PROSE_PATTERNS, AGENTS_PATTERN] : PROSE_PATTERNS;
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of patterns) {
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(lines[i])) !== null) {
        out.push({ line: i + 1, found: m[1], pattern: p.name });
      }
    }
  }
  return out;
}

/** "version" values a manifest declares: [{ line, found, pattern }]. */
function scanManifest(text, rel) {
  const out = [];
  if (rel === PACKAGE_JSON) {
    let v;
    try { v = JSON.parse(text).version; } catch { v = undefined; }
    out.push({ line: 0, found: typeof v === 'string' ? v : '(missing)', pattern: 'package.json "version"' });
    return out;
  }
  const lines = String(text).split('\n');
  const re = /"version"\s*:\s*"([^"]*)"/g;
  for (let i = 0; i < lines.length; i++) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(lines[i])) !== null) {
      out.push({ line: i + 1, found: m[1], pattern: '"version"' });
    }
  }
  if (out.length === 0) out.push({ line: 0, found: '(missing)', pattern: '"version"' });
  return out;
}

function parseBaseline(text) {
  const entries = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [file, version] = line.split(/\s+/);
    if (file && version) entries.push({ file, version });
  }
  return entries;
}

/**
 * @param {{root: string, files: string[], version: string, baseline?: {file:string,version:string}[]}} o
 * @returns {{mismatches: object[], baselined: object[], staleBaseline: object[], scanned: number}}
 */
function check({ root, files, version, baseline = [] }) {
  const all = [];
  let scanned = 0;
  const read = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; }
  };

  for (const rel of [MARKETPLACE, PACKAGE_JSON]) {
    const text = read(rel);
    if (text === null) continue; // an absent manifest is validate-structure's job
    scanned++;
    for (const hit of scanManifest(text, rel)) all.push({ file: rel, ...hit });
  }
  for (const rel of files) {
    if (!isScannable(rel)) continue;
    const text = read(rel);
    if (text === null) continue;
    scanned++;
    for (const hit of scanText(text, rel)) all.push({ file: rel, ...hit });
  }

  const wrong = all.filter((h) => h.found !== version);
  const key = (f, v) => `${f}\u0000${v}`;
  const baseKeys = new Set(baseline.map((b) => key(b.file, b.version)));
  const wrongKeys = new Set(wrong.map((h) => key(h.file, h.found)));

  return {
    mismatches: wrong.filter((h) => !baseKeys.has(key(h.file, h.found))),
    baselined: wrong.filter((h) => baseKeys.has(key(h.file, h.found))),
    staleBaseline: baseline.filter((b) => !wrongKeys.has(key(b.file, b.version))),
    scanned,
  };
}

function main() {
  const root = path.resolve(__dirname, '..', '..', '..');
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, PLUGIN_JSON), 'utf8')).version;
  } catch (e) {
    console.error(`✗ cannot read ${PLUGIN_JSON}: ${e.message}`);
    return 2;
  }
  if (typeof version !== 'string' || !new RegExp(`^${SEMVER}$`).test(version)) {
    console.error(`✗ ${PLUGIN_JSON} "version" is not MAJOR.MINOR.PATCH[-prerelease]: ${JSON.stringify(version)}`);
    return 2;
  }

  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0').filter(Boolean);
  } catch (e) {
    console.error(`✗ git ls-files failed (the gate takes its file list from git): ${e.message}`);
    return 2;
  }
  if (files.length === 0) {
    console.error('✗ git ls-files returned no files — refusing to report clean.');
    return 2;
  }

  let baselineText = '';
  try { baselineText = fs.readFileSync(path.join(root, BASELINE), 'utf8'); } catch { /* no baseline = none */ }
  const r = check({ root, files, version, baseline: parseBaseline(baselineText) });

  for (const h of r.mismatches) {
    console.log(`✗ ${h.file}${h.line ? `:${h.line}` : ''}  ${h.pattern}  says ${h.found}, plugin.json says ${version}`);
  }
  for (const b of r.staleBaseline) {
    console.log(`✗ stale baseline line: "${b.file}\t${b.version}" no longer matches a mismatch — delete it from ${BASELINE}`);
  }
  if (r.mismatches.length || r.staleBaseline.length) {
    console.log('');
    console.log(`Fix: read the version from plugin.json (shell: scripts/lib/plugin-version.sh) instead of`);
    console.log(`     writing it down, or update the reference. Do not add lines to the baseline.`);
    return 1;
  }
  const note = r.baselined.length ? ` (${r.baselined.length} known-stale reference(s) still in the baseline)` : '';
  console.log(`✓ version references agree with plugin.json v${version} — ${r.scanned} file(s) scanned${note}`);
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { check, scanText, scanManifest, parseBaseline, isScannable, SEMVER };
