/**
 * ci/validate-version-refs.cjs — a version the repo states about itself must be
 * the one in plugin.json. Tested at both ends: agreeing refs pass, a disagreeing
 * one fails; a baseline line tolerates a known mismatch, and FAILS once stale.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const GATE = path.join(process.cwd(), 'archon-os', 'scripts', 'ci', 'validate-version-refs.cjs');
const { check, scanText, parseBaseline, isScannable } = require(GATE);

const made = [];
function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verrefs-'));
  made.push(root);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return { root, files: Object.keys(files) };
}
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const V = '4.0.0-alpha.6';
const MANIFESTS = {
  '.claude-plugin/marketplace.json': `{\n  "version": "${V}",\n  "plugins": [{ "version": "${V}" }]\n}\n`,
  'archon-os/package.json': `{ "name": "x", "version": "${V}", "dependencies": { "y": "1.2.3" } }\n`,
};

describe('validate-version-refs', () => {
  it('passes when every manifest and self-reference agrees', () => {
    const r = check({
      ...repo({
        ...MANIFESTS,
        'archon-os/AGENTS.md': `**System:** Archon OS v${V} | x\n\n**Version:** ${V} | y\n`,
        'README.md': `Archon OS v${V} — Ready\n**Archon OS Version:** ${V}\n`,
      }),
      version: V,
    });
    expect(r.mismatches).toEqual([]);
    expect(r.scanned).toBeGreaterThanOrEqual(4);
  });

  it('fails on a stale prose reference, reporting file, line and what it found', () => {
    const r = check({
      ...repo({ ...MANIFESTS, 'docs/a.md': `intro\nArchon OS v4.0.0-alpha.3 — Ready\n` }),
      version: V,
    });
    expect(r.mismatches).toEqual([
      { file: 'docs/a.md', line: 2, found: '4.0.0-alpha.3', pattern: 'Archon OS v<semver>' },
    ]);
  });

  it('matches the WHOLE version: the bare release is not the prerelease', () => {
    // "4.0.0" is a prefix of "4.0.0-alpha.6". Prefix-equality would pass it.
    const r = check({
      ...repo({ ...MANIFESTS, 'a.sh': 'echo "- **Archon OS Version:** 4.0.0"\n' }),
      version: V,
    });
    expect(r.mismatches.map((m) => m.found)).toEqual(['4.0.0']);
  });

  it('does not swallow a sentence-ending dot into the version', () => {
    expect(scanText(`Runs on Archon OS v${V}.`, 'a.md').map((h) => h.found)).toEqual([V]);
  });

  it('fails on a stale manifest version, and on a manifest with none', () => {
    const r = check({
      ...repo({
        '.claude-plugin/marketplace.json': `{ "version": "${V}", "plugins": [{ "version": "4.0.0-alpha.5" }] }\n`,
        'archon-os/package.json': '{ "name": "x" }\n',
      }),
      version: V,
    });
    expect(r.mismatches.map((m) => `${m.file}=${m.found}`)).toEqual([
      '.claude-plugin/marketplace.json=4.0.0-alpha.5',
      'archon-os/package.json=(missing)',
    ]);
  });

  it('ignores a dependency version inside package.json', () => {
    const r = check({ ...repo(MANIFESTS), version: V });
    expect(r.mismatches).toEqual([]);
  });

  it('checks **Version:** only in archon-os/AGENTS.md', () => {
    const r = check({
      ...repo({
        ...MANIFESTS,
        'archon-os/AGENTS.md': '**Version:** 3.9.0 | x\n',
        'archon-os/agents/security.md': '**Agent:** security | **Version:** 1.0.0\n',
      }),
      version: V,
    });
    expect(r.mismatches.map((m) => m.file)).toEqual(['archon-os/AGENTS.md']);
  });

  it('skips changelogs — history is supposed to name old versions', () => {
    expect(isScannable('docs/reference/CHANGELOG.md')).toBe(false);
    const r = check({
      ...repo({ ...MANIFESTS, 'docs/reference/CHANGELOG.md': 'Archon OS v3.7.0 shipped\n' }),
      version: V,
    });
    expect(r.mismatches).toEqual([]);
  });

  it('a baseline line tolerates exactly that file+version, nothing else', () => {
    const fx = repo({
      ...MANIFESTS,
      'README.md': 'Archon OS v4.0.0-alpha.3 — Ready\n',
      'docs/b.md': 'Archon OS v4.0.0-alpha.3 — Ready\n',
    });
    const baseline = parseBaseline('# comment\nREADME.md\t4.0.0-alpha.3\t# banner\n');
    const r = check({ ...fx, version: V, baseline });
    expect(r.baselined.map((m) => m.file)).toEqual(['README.md']);
    expect(r.mismatches.map((m) => m.file)).toEqual(['docs/b.md']);
    expect(r.staleBaseline).toEqual([]);
  });

  it('a baseline line whose file was fixed is reported as stale', () => {
    const fx = repo({ ...MANIFESTS, 'README.md': `Archon OS v${V} — Ready\n` });
    const r = check({ ...fx, version: V, baseline: [{ file: 'README.md', version: '4.0.0-alpha.3' }] });
    expect(r.mismatches).toEqual([]);
    expect(r.staleBaseline).toEqual([{ file: 'README.md', version: '4.0.0-alpha.3' }]);
  });

  it('the real repo passes', () => {
    const r = spawnSync('node', [GATE], { encoding: 'utf8' });
    expect(r.stdout).toMatch(/✓ version references agree with plugin\.json v/);
    expect(r.status).toBe(0);
  });
});
