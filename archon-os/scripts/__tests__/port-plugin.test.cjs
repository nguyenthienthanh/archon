'use strict';
/*
 * The plugin's name is read from plugin.json, never spelled out here. It was
 * hardcoded as 'aura-frog' and went red the moment the v4 rebrand landed —
 * a test asserting a literal the product no longer uses tells you nothing
 * about the porter, which is what this file is for.
 */
/**
 * port-plugin.test.cjs — Tests for the cross-tool porter script (FEAT-009).
 *
 * Covers:
 *   - collectUniversalLayer returns non-zero counts for this live repo
 *   - buildCopilotInstructions returns non-empty string with applyTo marker
 *   - buildCopilotAreaInstructions returns files with applyTo frontmatter
 *   - buildAgentsMd returns non-empty string with agent roster heading
 *   - buildCursorRules returns files with MDC frontmatter keys
 *   - writePortBundle('codex', tmpdir) creates AGENTS.md + PORT_MANIFEST.json
 *   - manifest has correct target + counts
 *   - dryRun option writes nothing to disk
 *   - buildManifest shape is correct
 */

const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

const porter = require('../port-plugin.cjs');

// The plugin name has exactly one source of truth: plugin.json. Hardcoding the
// literal here is what left this suite red through the v4 rebrand -- the name
// moved and the expectation did not. Read it instead. Resolved against
// __dirname rather than process.cwd(), so the suite does not depend on where
// jest was invoked from.
const PLUGIN_NAME = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', '..', '.claude-plugin', 'plugin.json'), 'utf8',
)).name;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// The real plugin root (repo checked out on disk)
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

// ---------------------------------------------------------------------------
// collectUniversalLayer
// ---------------------------------------------------------------------------

describe('collectUniversalLayer', () => {
  let sources;

  beforeAll(() => {
    sources = porter.collectUniversalLayer(PLUGIN_ROOT);
  });

  test('returns an object with expected keys', () => {
    expect(sources).toHaveProperty('meta');
    expect(sources).toHaveProperty('counts');
    expect(sources).toHaveProperty('rules');
    expect(sources).toHaveProperty('skills');
    expect(sources).toHaveProperty('agents');
    expect(sources).toHaveProperty('commands');
    expect(sources).toHaveProperty('kernel');
    expect(sources).toHaveProperty('mcpConfig');
  });

  test('counts.rules is non-zero for this repo', () => {
    expect(sources.counts.rules).toBeGreaterThan(0);
  });

  test('counts.skills is non-zero for this repo', () => {
    expect(sources.counts.skills).toBeGreaterThan(0);
  });

  test('counts.agents is non-zero for this repo', () => {
    expect(sources.counts.agents).toBeGreaterThan(0);
  });

  test('counts.commands is non-zero for this repo', () => {
    expect(sources.counts.commands).toBeGreaterThan(0);
  });

  test('meta.name and meta.version are non-empty strings', () => {
    expect(typeof sources.meta.name).toBe('string');
    expect(sources.meta.name.length).toBeGreaterThan(0);
    expect(typeof sources.meta.version).toBe('string');
    expect(sources.meta.version.length).toBeGreaterThan(0);
  });

  test('meta.name matches plugin.json#name', () => {
    expect(sources.meta.name).toBe(PLUGIN_NAME);
  });

  test('rules object has core, agent, workflow keys', () => {
    expect(sources.rules).toHaveProperty('core');
    expect(sources.rules).toHaveProperty('agent');
    expect(sources.rules).toHaveProperty('workflow');
  });

  test('each rule category has at least one entry', () => {
    expect(sources.rules.core.length).toBeGreaterThan(0);
    expect(sources.rules.agent.length).toBeGreaterThan(0);
    expect(sources.rules.workflow.length).toBeGreaterThan(0);
  });

  test('skills entries have name and body', () => {
    const first = sources.skills[0];
    expect(typeof first.name).toBe('string');
    expect(typeof first.body).toBe('string');
  });

  test('agents entries have name and body', () => {
    const first = sources.agents[0];
    expect(typeof first.name).toBe('string');
    expect(typeof first.body).toBe('string');
  });

  test('mcpConfig.servers is an array (may be empty if .mcp.json absent)', () => {
    expect(Array.isArray(sources.mcpConfig.servers)).toBe(true);
  });

  test('kernel is read from AGENTS.md (canonical), not the CLAUDE.md bridge', () => {
    expect(sources.kernelSource).toBe('AGENTS.md');
    expect(sources.kernel.length).toBeGreaterThan(1000);
  });
});

// ---------------------------------------------------------------------------
// buildCopilotInstructions
// ---------------------------------------------------------------------------

describe('buildCopilotInstructions', () => {
  let sources;
  let output;

  beforeAll(() => {
    sources = porter.collectUniversalLayer(PLUGIN_ROOT);
    output  = porter.buildCopilotInstructions(sources);
  });

  test('returns a non-empty string', () => {
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(100);
  });

  test('contains plugin name in the header', () => {
    expect(output).toContain(sources.meta.name);
  });

  test('contains plugin version', () => {
    expect(output).toContain(sources.meta.version);
  });

  test('contains Non-Portable Items section', () => {
    expect(output).toContain('Non-Portable');
  });

  test('contains MCP Servers section when mcp.json has servers', () => {
    if (sources.mcpConfig.servers.length > 0) {
      expect(output).toContain('MCP Servers');
    }
  });
});

// ---------------------------------------------------------------------------
// buildCopilotAreaInstructions
// ---------------------------------------------------------------------------

describe('buildCopilotAreaInstructions', () => {
  let sources;
  let files;

  beforeAll(() => {
    sources = porter.collectUniversalLayer(PLUGIN_ROOT);
    files   = porter.buildCopilotAreaInstructions(sources);
  });

  test('returns an array of file objects', () => {
    expect(Array.isArray(files)).toBe(true);
    expect(files.length).toBeGreaterThan(0);
  });

  test('every file has filename and content fields', () => {
    for (const f of files) {
      expect(typeof f.filename).toBe('string');
      expect(typeof f.content).toBe('string');
    }
  });

  test('every file content contains applyTo frontmatter key', () => {
    for (const f of files) {
      expect(f.content).toContain('applyTo');
    }
  });

  test('filenames end with .instructions.md', () => {
    for (const f of files) {
      expect(f.filename).toMatch(/\.instructions\.md$/);
    }
  });

  test('content starts with YAML frontmatter block (---)', () => {
    for (const f of files) {
      expect(f.content.startsWith('---')).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// buildAgentsMd
// ---------------------------------------------------------------------------

describe('buildAgentsMd', () => {
  let sources;
  let output;

  beforeAll(() => {
    sources = porter.collectUniversalLayer(PLUGIN_ROOT);
    output  = porter.buildAgentsMd(sources);
  });

  test('returns a non-empty string', () => {
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(200);
  });

  test('starts with # AGENTS.md heading', () => {
    expect(output).toMatch(/^# AGENTS\.md/);
  });

  test('contains ## Agent Roster heading', () => {
    expect(output).toContain('## Agent Roster');
  });

  test('contains ## Rules heading', () => {
    expect(output).toContain('## Rules');
  });

  test('contains ## Skills heading', () => {
    expect(output).toContain('## Skills');
  });

  test('contains ## Command Playbooks heading', () => {
    expect(output).toContain('## Command Playbooks');
  });

  test('contains hooks unsupported note', () => {
    // Per PORTABILITY.md: Codex has no lifecycle events
    expect(output).toContain('hooks');
  });

  test('contains plugin version', () => {
    expect(output).toContain(sources.meta.version);
  });

  test('contains Non-Portable Items section', () => {
    expect(output).toContain('Non-Portable');
  });

  test('contains at least one known agent name', () => {
    // lead, architect, devops, etc. are in the agents dir
    const hasKnownAgent =
      output.includes('lead') ||
      output.includes('architect') ||
      output.includes('devops') ||
      output.includes('tester');
    expect(hasKnownAgent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildCursorRules
// ---------------------------------------------------------------------------

describe('buildCursorRules', () => {
  let sources;
  let files;

  beforeAll(() => {
    sources = porter.collectUniversalLayer(PLUGIN_ROOT);
    files   = porter.buildCursorRules(sources);
  });

  test('returns an array of file objects', () => {
    expect(Array.isArray(files)).toBe(true);
    expect(files.length).toBeGreaterThan(0);
  });

  test('every file has filename and content fields', () => {
    for (const f of files) {
      expect(typeof f.filename).toBe('string');
      expect(typeof f.content).toBe('string');
    }
  });

  test('every file content starts with MDC frontmatter (---)', () => {
    for (const f of files) {
      expect(f.content.startsWith('---')).toBe(true);
    }
  });

  test('MDC frontmatter contains description key', () => {
    for (const f of files) {
      expect(f.content).toContain('description:');
    }
  });

  test('agent-tier rules auto-attach by a comma-separated glob list (no brace globs)', () => {
    const agentRules = files.filter((f) => f.filename.startsWith('archon-os/agent/'));
    expect(agentRules.length).toBeGreaterThan(0);
    for (const f of agentRules) {
      expect(f.content).toMatch(/^globs: \*\*\/\*\.ts,\*\*\/\*\.tsx,/m);
      expect(f.content).not.toMatch(/^globs:.*\{/m);
    }
  });

  test('MDC frontmatter contains alwaysApply key', () => {
    for (const f of files) {
      expect(f.content).toContain('alwaysApply:');
    }
  });

  test('filenames end with .mdc', () => {
    for (const f of files) {
      expect(f.filename).toMatch(/\.mdc$/);
    }
  });

  test('includes an overview file', () => {
    const overview = files.find((f) => f.filename.includes('overview'));
    expect(overview).toBeDefined();
  });

  test('overview file contains Agent Roster heading', () => {
    const overview = files.find((f) => f.filename.includes('overview'));
    expect(overview).toBeDefined();
    expect(overview.content).toContain('Agent Roster');
  });
});

// ---------------------------------------------------------------------------
// buildManifest
// ---------------------------------------------------------------------------

describe('buildManifest', () => {
  let sources;
  let manifest;

  beforeAll(() => {
    sources  = porter.collectUniversalLayer(PLUGIN_ROOT);
    manifest = porter.buildManifest('codex', sources, ['AGENTS.md']);
  });

  test('manifest.target equals the supplied target', () => {
    expect(manifest.target).toBe('codex');
  });

  test('manifest.sourcePluginName matches meta.name', () => {
    expect(manifest.sourcePluginName).toBe(sources.meta.name);
  });

  test('manifest.sourceVersion matches meta.version', () => {
    expect(manifest.sourceVersion).toBe(sources.meta.version);
  });

  test('manifest carries no timestamp (output must be reproducible)', () => {
    expect(manifest).not.toHaveProperty('generatedAt');
  });

  test('manifest.counts matches sources.counts', () => {
    expect(manifest.counts.rules).toBe(sources.counts.rules);
    expect(manifest.counts.skills).toBe(sources.counts.skills);
    expect(manifest.counts.agents).toBe(sources.counts.agents);
    expect(manifest.counts.commands).toBe(sources.counts.commands);
  });

  test('manifest.files is the supplied writtenPaths array', () => {
    expect(manifest.files).toEqual(['AGENTS.md']);
  });

  test('manifest.nonPortable is a non-empty array', () => {
    expect(Array.isArray(manifest.nonPortable)).toBe(true);
    expect(manifest.nonPortable.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// writePortBundle — codex target writes AGENTS.md + PORT_MANIFEST.json
// ---------------------------------------------------------------------------

describe('writePortBundle: codex', () => {
  let tmpDir;
  let result;

  beforeAll(() => {
    tmpDir = mkTmp('port-codex-');
    result = porter.writePortBundle('codex', tmpDir, {
      pluginRoot: PLUGIN_ROOT,
    });
  });

  afterAll(() => { rmTmp(tmpDir); });

  test('returns an object with manifest and sources', () => {
    expect(result).toHaveProperty('manifest');
    expect(result).toHaveProperty('sources');
  });

  test('writes AGENTS.md to outDir', () => {
    const agentsPath = path.join(tmpDir, 'AGENTS.md');
    expect(fs.existsSync(agentsPath)).toBe(true);
  });

  test('AGENTS.md has non-trivial content', () => {
    const content = fs.readFileSync(path.join(tmpDir, 'AGENTS.md'), 'utf8');
    expect(content.length).toBeGreaterThan(500);
    expect(content).toContain('## Agent Roster');
  });

  test('writes PORT_MANIFEST.json to outDir', () => {
    const manifestPath = path.join(tmpDir, 'PORT_MANIFEST.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
  });

  test('PORT_MANIFEST.json is valid JSON with correct target', () => {
    const raw  = fs.readFileSync(path.join(tmpDir, 'PORT_MANIFEST.json'), 'utf8');
    const obj  = JSON.parse(raw);
    expect(obj.target).toBe('codex');
  });

  test('manifest counts are non-zero', () => {
    const { manifest } = result;
    expect(manifest.counts.rules).toBeGreaterThan(0);
    expect(manifest.counts.skills).toBeGreaterThan(0);
    expect(manifest.counts.agents).toBeGreaterThan(0);
    expect(manifest.counts.commands).toBeGreaterThan(0);
  });

  test('manifest.files are relative to outDir', () => {
    expect(result.manifest.files).toContain('AGENTS.md');
  });
});

describe('writePortBundle refuses to write through a symlink inside outDir', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = mkTmp('port-symlink-'); });
  afterEach(() => { rmTmp(tmpDir); });

  test('a symlinked output file', () => {
    const out = path.join(tmpDir, 'out');
    const victim = path.join(tmpDir, 'victim.txt');
    fs.mkdirSync(out);
    fs.writeFileSync(victim, 'keep');
    fs.symlinkSync(victim, path.join(out, 'AGENTS.md'));
    expect(() => porter.writePortBundle('codex', out, { pluginRoot: PLUGIN_ROOT })).toThrow(/symlink/);
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
  });

  test('a symlinked directory on the way to an output file', () => {
    const out = path.join(tmpDir, 'out');
    const elsewhere = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(out);
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(out, '.agents'));
    expect(() => porter.writePortBundle('codex', out, { pluginRoot: PLUGIN_ROOT })).toThrow(/symlink/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// writePortBundle — copilot target
// ---------------------------------------------------------------------------

describe('writePortBundle: copilot', () => {
  let tmpDir;
  let result;

  beforeAll(() => {
    tmpDir = mkTmp('port-copilot-');
    result = porter.writePortBundle('copilot', tmpDir, {
      pluginRoot: PLUGIN_ROOT,
    });
  });

  afterAll(() => { rmTmp(tmpDir); });

  test('writes .github/copilot-instructions.md', () => {
    const p = path.join(tmpDir, '.github', 'copilot-instructions.md');
    expect(fs.existsSync(p)).toBe(true);
  });

  test('copilot-instructions.md contains plugin name', () => {
    const content = fs.readFileSync(path.join(tmpDir, '.github', 'copilot-instructions.md'), 'utf8');
    expect(content).toContain(PLUGIN_NAME);
  });

  test('writes at least one .github/instructions/*.instructions.md file', () => {
    const instrDir = path.join(tmpDir, '.github', 'instructions');
    const files = fs.readdirSync(instrDir).filter((f) => f.endsWith('.instructions.md'));
    expect(files.length).toBeGreaterThan(0);
  });

  test('instruction files contain applyTo frontmatter', () => {
    const instrDir = path.join(tmpDir, '.github', 'instructions');
    const files = fs.readdirSync(instrDir).filter((f) => f.endsWith('.instructions.md'));
    for (const f of files) {
      const content = fs.readFileSync(path.join(instrDir, f), 'utf8');
      expect(content).toContain('applyTo');
    }
  });

  test('writes PORT_MANIFEST.json', () => {
    expect(fs.existsSync(path.join(tmpDir, 'PORT_MANIFEST.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// writePortBundle — cursor target
// ---------------------------------------------------------------------------

describe('writePortBundle: cursor', () => {
  let tmpDir;
  let result;

  beforeAll(() => {
    tmpDir = mkTmp('port-cursor-');
    result = porter.writePortBundle('cursor', tmpDir, {
      pluginRoot: PLUGIN_ROOT,
    });
  });

  afterAll(() => { rmTmp(tmpDir); });

  test('writes files under .cursor/rules/', () => {
    const rulesDir = path.join(tmpDir, '.cursor', 'rules');
    expect(fs.existsSync(rulesDir)).toBe(true);
    const files = walk(rulesDir);
    expect(files.length).toBeGreaterThan(0);
  });

  test('all cursor files are .mdc', () => {
    const rulesDir = path.join(tmpDir, '.cursor', 'rules');
    const files = walk(rulesDir);
    for (const f of files) {
      expect(f).toMatch(/\.mdc$/);
    }
  });

  test('MDC files contain alwaysApply frontmatter', () => {
    const rulesDir = path.join(tmpDir, '.cursor', 'rules');
    const files = walk(rulesDir);
    for (const f of files) {
      const content = fs.readFileSync(path.join(rulesDir, f), 'utf8');
      expect(content).toContain('alwaysApply');
    }
  });

  test('writes PORT_MANIFEST.json', () => {
    expect(fs.existsSync(path.join(tmpDir, 'PORT_MANIFEST.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// dryRun option — writes nothing to disk
// ---------------------------------------------------------------------------

describe('writePortBundle: dryRun', () => {
  test('dryRun:true writes no files for codex target', () => {
    const tmpDir = mkTmp('port-dry-');
    try {
      porter.writePortBundle('codex', tmpDir, {
        pluginRoot: PLUGIN_ROOT,
        dryRun:     true,
        });
      // outDir exists but nothing was written
      const files = fs.readdirSync(tmpDir);
      expect(files.length).toBe(0);
    } finally {
      rmTmp(tmpDir);
    }
  });

  test('dryRun:true writes no files for copilot target', () => {
    const tmpDir = mkTmp('port-dry-cop-');
    try {
      porter.writePortBundle('copilot', tmpDir, {
        pluginRoot: PLUGIN_ROOT,
        dryRun:     true,
        });
      const files = fs.readdirSync(tmpDir);
      expect(files.length).toBe(0);
    } finally {
      rmTmp(tmpDir);
    }
  });

  test('dryRun:true writes no files for cursor target', () => {
    const tmpDir = mkTmp('port-dry-cur-');
    try {
      porter.writePortBundle('cursor', tmpDir, {
        pluginRoot: PLUGIN_ROOT,
        dryRun:     true,
        });
      const files = fs.readdirSync(tmpDir);
      expect(files.length).toBe(0);
    } finally {
      rmTmp(tmpDir);
    }
  });

  test('dryRun still returns a manifest with correct target', () => {
    const tmpDir = mkTmp('port-dry-man-');
    try {
      const { manifest } = porter.writePortBundle('codex', tmpDir, {
        pluginRoot:  PLUGIN_ROOT,
        dryRun:      true,
        });
      expect(manifest.target).toBe('codex');
      expect(manifest.counts.rules).toBeGreaterThan(0);
    } finally {
      rmTmp(tmpDir);
    }
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('stripFrontmatter', () => {
  test('removes YAML frontmatter block', () => {
    const input  = '---\nname: foo\n---\n\n# Body\n\nHello';
    const result = porter.stripFrontmatter(input);
    expect(result).toBe('# Body\n\nHello');
    expect(result).not.toContain('name: foo');
  });

  test('returns text unchanged when no frontmatter', () => {
    const input = '# Just a heading\n\nBody text.';
    expect(porter.stripFrontmatter(input)).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// Wave 6 — "one source, many tools, generated by machine"
// A tiny plugin on disk, so the porter's output is known line for line.
// ---------------------------------------------------------------------------

function walk(dir, base = dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p, base));
    else out.push(path.relative(base, p));
  }
  return out.sort();
}

function writeFixture(root) {
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  w('.claude-plugin/plugin.json', JSON.stringify({ name: 'fixture-os', version: '9.9.9' }));
  w('AGENTS.md', '# Fixture OS\n\nKERNEL-TEXT-FROM-AGENTS-MD\n');
  w('CLAUDE.md', '@AGENTS.md\n');
  w('.mcp.json', JSON.stringify({ mcpServers: { ctx: { command: 'npx', args: ['ctx'] } } }));
  w('rules/core/zeta.md', '# Zeta Rule\n\nAlways zeta.\n');
  w('rules/core/alpha.md', '# Alpha Rule\n\nAlways alpha.\n');
  w('rules/agent/api.md', '# API Rule\n\nDesign APIs.\n');
  w('rules/workflow/phase.md', '# Phase Rule\n\nPer phase.\n');
  w('skills/demo-skill/SKILL.md',
    '---\nname: demo-skill\ndescription: "Demo skill. Use when testing."\n---\n\n# Demo\n\nSee references/ref.md\n');
  w('skills/demo-skill/references/ref.md', '# Ref\n\nreference body\n');
  w('agents/helper.md',
    '---\nname: helper\ndescription: "Helps with things."\ntools: Read, Grep\ncolor: yellow\neffort: high\n---\n\n# Helper\n\nAgent body.\n');
  w('commands/go.md', '---\ndescription: Go somewhere\nargument-hint: "<where>"\n---\n\n# /go\n\nGo to $ARGUMENTS.\n');
}

describe('core instructions come from AGENTS.md, not the CLAUDE.md bridge', () => {
  let root;
  beforeAll(() => { root = mkTmp('port-fx-'); writeFixture(root); });
  afterAll(() => rmTmp(root));

  test('codex AGENTS.md carries the kernel text, not a dangling @AGENTS.md import', () => {
    const out = porter.buildAgentsMd(porter.collectUniversalLayer(root));
    expect(out).toContain('KERNEL-TEXT-FROM-AGENTS-MD');
    expect(out).not.toMatch(/^@AGENTS\.md$/m);
  });

  test('copilot-instructions.md carries the kernel text', () => {
    const out = porter.buildCopilotInstructions(porter.collectUniversalLayer(root));
    expect(out).toContain('KERNEL-TEXT-FROM-AGENTS-MD');
  });
});

describe('every generated file says it is generated, and from what', () => {
  let root;
  let out;
  beforeAll(() => {
    root = mkTmp('port-fx-');
    out = mkTmp('port-out-');
    writeFixture(root);
    for (const t of porter.TARGETS) porter.writePortBundle(t, path.join(out, t), { pluginRoot: root });
  });
  afterAll(() => { rmTmp(root); rmTmp(out); });

  test('TARGETS lists copilot, codex, cursor, opencode', () => {
    expect([...porter.TARGETS].sort()).toEqual(['codex', 'copilot', 'cursor', 'opencode']);
  });

  test('every non-JSON file contains the GENERATED marker naming the porter and a source path', () => {
    for (const t of porter.TARGETS) {
      for (const rel of walk(path.join(out, t))) {
        if (rel === 'PORT_MANIFEST.json') continue;
        const text = fs.readFileSync(path.join(out, t, rel), 'utf8');
        expect({ rel, ok: /GENERATED by archon-os\/scripts\/port-plugin\.cjs/.test(text) }).toEqual({ rel, ok: true });
        expect({ rel, ok: /from fixture-os v9\.9\.9: \S+/.test(text) }).toEqual({ rel, ok: true });
      }
    }
  });

  test('the header sits after YAML frontmatter, so frontmatter stays first', () => {
    const mdc = fs.readFileSync(path.join(out, 'cursor', '.cursor/rules/archon-os/core/alpha.mdc'), 'utf8');
    expect(mdc.startsWith('---\n')).toBe(true);
    const skill = fs.readFileSync(path.join(out, 'codex', '.agents/skills/demo-skill/SKILL.md'), 'utf8');
    expect(skill.startsWith('---\nname: demo-skill\n')).toBe(true);
  });

  test('PORT_MANIFEST.json names its generator and lists relative paths only', () => {
    const m = JSON.parse(fs.readFileSync(path.join(out, 'codex', 'PORT_MANIFEST.json'), 'utf8'));
    expect(m.generatedBy).toMatch(/archon-os\/scripts\/port-plugin\.cjs/);
    expect(m).not.toHaveProperty('generatedAt');
    for (const f of m.files) expect(path.isAbsolute(f)).toBe(false);
    expect(m.files).toEqual(walk(path.join(out, 'codex')).filter((f) => f !== 'PORT_MANIFEST.json'));
  });

  test('cursor: one .mdc per rule; core always applies, workflow is agent-requested (no globs)', () => {
    const core = fs.readFileSync(path.join(out, 'cursor', '.cursor/rules/archon-os/core/zeta.mdc'), 'utf8');
    expect(core).toMatch(/^alwaysApply: true$/m);
    const wf = fs.readFileSync(path.join(out, 'cursor', '.cursor/rules/archon-os/workflow/phase.mdc'), 'utf8');
    expect(wf).toMatch(/^alwaysApply: false$/m);
    expect(wf).not.toMatch(/^globs:/m);
    expect(wf).toMatch(/^description: "Phase Rule"$/m);
  });

  test('codex: skills are real skill folders under .agents/skills, reference files included', () => {
    expect(fs.existsSync(path.join(out, 'codex', '.agents/skills/demo-skill/references/ref.md'))).toBe(true);
  });

  test('opencode: AGENTS.md + .opencode/{skills,agents,commands}', () => {
    const files = walk(path.join(out, 'opencode'));
    expect(files).toEqual(expect.arrayContaining([
      'AGENTS.md',
      '.opencode/skills/demo-skill/SKILL.md',
      '.opencode/skills/demo-skill/references/ref.md',
      '.opencode/agents/helper.md',
      '.opencode/commands/go.md',
    ]));
  });

  test('opencode agent: Claude-only frontmatter dropped, mode: subagent, description kept', () => {
    const a = fs.readFileSync(path.join(out, 'opencode', '.opencode/agents/helper.md'), 'utf8');
    expect(a.startsWith('---\ndescription: "Helps with things."\nmode: subagent\n---\n')).toBe(true);
    expect(a).not.toMatch(/^tools:|^color:|^effort:/m);
    expect(a).toContain('Agent body.');
  });

  test('opencode command: description frontmatter, $ARGUMENTS body kept', () => {
    const c = fs.readFileSync(path.join(out, 'opencode', '.opencode/commands/go.md'), 'utf8');
    expect(c.startsWith('---\ndescription: "Go somewhere"\n---\n')).toBe(true);
    expect(c).toContain('Go to $ARGUMENTS.');
  });
});

describe('--check: determinism, format validity, drift', () => {
  const CLI = path.join(__dirname, '..', 'port-plugin.cjs');
  const { spawnSync } = require('node:child_process');
  let root;
  beforeAll(() => { root = mkTmp('port-fx-'); writeFixture(root); });
  afterAll(() => rmTmp(root));

  test('checkPort on the fixture reports no problems for every target', () => {
    const r = porter.checkPort(porter.TARGETS, { pluginRoot: root });
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test('CLI `all --check --plugin-root <fixture>` exits 0', () => {
    const r = spawnSync(process.execPath, [CLI, 'all', '--check', '--plugin-root', root], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  test('CLI --check exits 1 when a committed port has drifted from the source', () => {
    const out = mkTmp('port-committed-');
    try {
      porter.writePortBundle('codex', out, { pluginRoot: root });
      fs.appendFileSync(path.join(out, 'AGENTS.md'), '\nhand edit\n');
      const r = spawnSync(process.execPath, [CLI, 'codex', '--check', '--plugin-root', root, '--out', out], { encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/AGENTS\.md/);
    } finally { rmTmp(out); }
  });

  test('--check against a committed port flags a stale extra file', () => {
    const out = mkTmp('port-committed-');
    try {
      porter.writePortBundle('codex', out, { pluginRoot: root });
      fs.writeFileSync(path.join(out, 'stale.md'), 'left behind');
      const r = porter.checkPort(['codex'], { pluginRoot: root, against: out });
      expect(r.ok).toBe(false);
      expect(r.problems.join('\n')).toMatch(/stale\.md/);
    } finally { rmTmp(out); }
  });

  test('validateBundle flags a skill whose name does not match its folder', () => {
    const out = mkTmp('port-bad-');
    try {
      porter.writePortBundle('codex', out, { pluginRoot: root });
      const p = path.join(out, '.agents/skills/demo-skill/SKILL.md');
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('name: demo-skill', 'name: Other_Name'));
      expect(porter.validateBundle('codex', out).join('\n')).toMatch(/demo-skill/);
    } finally { rmTmp(out); }
  });

  test('validateBundle flags a codex AGENTS.md over the 32 KiB default project_doc_max_bytes', () => {
    const out = mkTmp('port-big-');
    try {
      porter.writePortBundle('codex', out, { pluginRoot: root });
      fs.appendFileSync(path.join(out, 'AGENTS.md'), 'x'.repeat(33 * 1024));
      expect(porter.validateBundle('codex', out).join('\n')).toMatch(/32 KiB|32768/);
    } finally { rmTmp(out); }
  });

  test('the real plugin passes --check for every target', () => {
    const r = porter.checkPort(porter.TARGETS, { pluginRoot: PLUGIN_ROOT });
    expect(r.problems).toEqual([]);
  });
});

describe('extractFrontmatterField', () => {
  const sample = '---\nname: agent-detector\ndescription: "Runs for every message."\nmodel: haiku\n---\n';

  test('extracts name field', () => {
    expect(porter.extractFrontmatterField(sample, 'name')).toBe('agent-detector');
  });

  test('strips surrounding quotes from description', () => {
    expect(porter.extractFrontmatterField(sample, 'description')).toBe('Runs for every message.');
  });

  test('returns null for missing field', () => {
    expect(porter.extractFrontmatterField(sample, 'nonexistent')).toBeNull();
  });
});
