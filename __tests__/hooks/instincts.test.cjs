'use strict';

/**
 * Instinct store — replaces auto-learn / smart-learn / workflow-edit-learn /
 * feedback-capture. One lesson per file, confidence 0.3–0.9, project or global
 * scope, 30-day TTL since last seen, promotion to global at ≥2 projects with
 * mean confidence ≥0.8, session-start load capped at 6 instincts / 8,000 chars.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = '../../archon-os/hooks/lib/instincts.cjs';
const HOOK = path.join(__dirname, '../../archon-os/hooks/instincts.cjs');
const CLI = path.join(__dirname, '../../archon-os/scripts/learn/instincts.cjs');
const inst = require(LIB);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00Z');

let tmp;
let root;
let home;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-instincts-'));
  root = path.join(tmp, 'proj');
  home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const writeJson = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
};

/** A transcript with the given user prompts, in Claude Code's JSONL shape. */
const transcript = (file, prompts) => {
  const lines = prompts.map((p) => JSON.stringify({ type: 'user', message: { role: 'user', content: p } }));
  fs.appendFileSync(file, lines.join('\n') + '\n');
};

describe('analyzePrompt', () => {
  it('turns a general correction into a candidate with a readable lesson', () => {
    const c = inst.analyzePrompt("don't add so many comments, keep comments minimal");
    expect(c).toMatchObject({ id: 'code-style-no-excessive-comments', domain: 'code_style' });
    expect(c.lesson).toMatch(/comment/i);
    expect(c.trigger).toBeTruthy();
  });

  it('keeps the user words as the lesson for an uncategorised preference', () => {
    const c = inst.analyzePrompt('I prefer smaller pull requests with one change each');
    expect(c.id).toMatch(/^pref-[0-9a-f]{8}$/);
    expect(c.lesson).toBe('I prefer smaller pull requests with one change each');
  });

  it('ignores approvals, slash commands, short and task-specific prompts', () => {
    expect(inst.analyzePrompt('great, thanks a lot for that')).toBeNull();
    expect(inst.analyzePrompt('/run build the thing')).toBeNull();
    expect(inst.analyzePrompt('no')).toBeNull();
    expect(inst.analyzePrompt('change src/components/Button.tsx to use #ff0000 on line 42')).toBeNull();
    expect(inst.analyzePrompt('implement a login page')).toBeNull();
  });
});

describe('recordSighting', () => {
  const cand = { id: 'code-style-no-emojis', trigger: 't', lesson: 'Do not use emojis.', domain: 'code_style' };

  it('creates at 0.3 and climbs 0.15 per sighting, capped at 0.9', () => {
    const dir = inst.projectDir(root);
    let i = inst.recordSighting(dir, cand, { projectId: 'p1', now: NOW });
    expect(i).toMatchObject({ confidence: 0.3, evidence_count: 1, scope: 'project', source_projects: ['p1'] });
    expect(i.created_at).toBe(new Date(NOW).toISOString());
    for (let n = 0; n < 10; n++) i = inst.recordSighting(dir, cand, { projectId: 'p1', now: NOW + DAY });
    expect(i.confidence).toBe(0.9);
    expect(i.evidence_count).toBe(11);
    expect(i.last_seen).toBe(new Date(NOW + DAY).toISOString());
    expect(i.created_at).toBe(new Date(NOW).toISOString());
  });

  it('never overwrites a lesson the user edited', () => {
    const dir = inst.projectDir(root);
    inst.recordSighting(dir, cand, { projectId: 'p1', now: NOW });
    const file = path.join(dir, `${cand.id}.json`);
    const edited = { ...JSON.parse(fs.readFileSync(file, 'utf-8')), lesson: 'No emojis anywhere, including commit messages.' };
    fs.writeFileSync(file, JSON.stringify(edited));
    const after = inst.recordSighting(dir, cand, { projectId: 'p1', now: NOW });
    expect(after.lesson).toBe('No emojis anywhere, including commit messages.');
  });
});

describe('prune (TTL)', () => {
  it('drops instincts not seen for 30 days and keeps the rest', () => {
    const dir = inst.projectDir(root);
    inst.recordSighting(dir, { id: 'old', lesson: 'old', trigger: 't', domain: 'd' }, { projectId: 'p', now: NOW - 31 * DAY });
    inst.recordSighting(dir, { id: 'fresh', lesson: 'fresh', trigger: 't', domain: 'd' }, { projectId: 'p', now: NOW - 29 * DAY });
    expect(inst.prune(dir, NOW)).toEqual(['old']);
    expect(inst.readStore(dir, 'project').map((i) => i.id)).toEqual(['fresh']);
  });
});

describe('promotion to global', () => {
  const cand = { id: 'testing-test-quality', lesson: 'Test behaviour, not implementation.', trigger: 't', domain: 'testing' };
  const sight = (pid, conf) => {
    const dir = inst.projectDir(path.join(tmp, pid));
    let i;
    for (let n = 0; n < 10 && (!i || i.confidence < conf); n++) i = inst.recordSighting(dir, cand, { projectId: pid, now: NOW });
    return i;
  };

  it('promotes when ≥2 projects agree with mean confidence ≥0.8', () => {
    const g = inst.globalDir(home);
    inst.updateSightings(g, [sight('a', 0.9)], { projectId: 'a', now: NOW });
    expect(inst.readStore(g, 'global')).toEqual([]);
    const promoted = inst.updateSightings(g, [sight('b', 0.75)], { projectId: 'b', now: NOW });
    expect(promoted).toEqual(['testing-test-quality']);
    const [global] = inst.readStore(g, 'global');
    expect(global).toMatchObject({ id: 'testing-test-quality', scope: 'global', lesson: cand.lesson });
    expect(global.source_projects.sort()).toEqual(['a', 'b']);
    expect(global.confidence).toBeCloseTo(0.825, 3);
  });

  it('does not promote when the mean is below 0.8', () => {
    const g = inst.globalDir(home);
    inst.updateSightings(g, [sight('a', 0.6)], { projectId: 'a', now: NOW });
    expect(inst.updateSightings(g, [sight('b', 0.9)], { projectId: 'b', now: NOW })).toEqual([]);
    expect(inst.readStore(g, 'global')).toEqual([]);
  });
});

describe('selectForSession', () => {
  const mk = (id, confidence, extra = {}) => ({
    id, confidence, scope: 'global', lesson: `lesson ${id}`, trigger: 'when coding', domain: 'general',
    evidence_count: 1, last_seen: new Date(NOW).toISOString(), ...extra,
  });

  it('loads at most 6, skips below the 0.5 floor, and is deterministic', () => {
    const all = [0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6, 0.4].map((c, n) => mk(`g${n}`, c));
    const out = inst.selectForSession([], all, { keywords: new Set(), now: NOW });
    expect(out.map((i) => i.id)).toEqual(['g0', 'g1', 'g2', 'g3', 'g4', 'g5']);
    expect(inst.selectForSession([], all.slice().reverse(), { keywords: new Set(), now: NOW })).toEqual(out);
  });

  it('ranks project scope and stack matches above an unrelated higher confidence', () => {
    const out = inst.selectForSession(
      [mk('proj', 0.7, { scope: 'project' })],
      [mk('unrelated', 0.85), mk('react-one', 0.7, { domain: 'react' })],
      { keywords: new Set(['react']), now: NOW });
    expect(out.map((i) => i.id)).toEqual(['proj', 'react-one', 'unrelated']);
  });

  it('prefers the project copy when an id exists in both scopes', () => {
    const out = inst.selectForSession([mk('same', 0.6, { scope: 'project', lesson: 'P' })], [mk('same', 0.9, { lesson: 'G' })], { keywords: new Set(), now: NOW });
    expect(out).toHaveLength(1);
    expect(out[0].lesson).toBe('P');
  });

  it('keeps the rendered block within 8,000 characters', () => {
    const big = Array.from({ length: 6 }, (_, n) => mk(`b${n}`, 0.9, { lesson: 'x'.repeat(5000) }));
    const text = inst.formatForSession(inst.selectForSession([], big, { keywords: new Set(), now: NOW }));
    expect(text.length).toBeLessThanOrEqual(8000);
    expect(text).toMatch(/^🧠 Instincts/);
  });

  it('ignores expired instincts even before they are pruned', () => {
    const out = inst.selectForSession([], [mk('stale', 0.9, { last_seen: new Date(NOW - 31 * DAY).toISOString() })], { keywords: new Set(), now: NOW });
    expect(out).toEqual([]);
  });
});

describe('analyzeSession (transcript + cursor)', () => {
  it('records each correction once per run and does not recount on a second run', () => {
    const t = path.join(tmp, 's.jsonl');
    transcript(t, ["don't use emojis in the output please", 'never use emojis, I said', 'implement the parser']);
    const r1 = inst.analyzeSession({ root, home, transcriptPath: t, projectId: 'p1', now: NOW });
    expect(r1.recorded).toEqual(['code-style-no-emojis']);
    expect(inst.readStore(inst.projectDir(root), 'project')[0].evidence_count).toBe(1);

    const r2 = inst.analyzeSession({ root, home, transcriptPath: t, projectId: 'p1', now: NOW });
    expect(r2.recorded).toEqual([]);

    transcript(t, ['stop using emojis everywhere please']);
    inst.analyzeSession({ root, home, transcriptPath: t, projectId: 'p1', now: NOW });
    expect(inst.readStore(inst.projectDir(root), 'project')[0].evidence_count).toBe(2);
  });
});

describe('migrateLegacy', () => {
  const seedLegacy = () => {
    writeJson(path.join(root, '.claude/cache/auto-learn-cache.json'), {
      entries: [], patterns: { 'code_style:no_emojis': 4, 'general:preference': 2 },
    });
    fs.writeFileSync(path.join(root, '.claude/cache/learned-patterns.md'),
      '# Learned Patterns\n\n---\n\n' +
      '<!-- PATTERN:code_style:no_emojis -->\n## code_style: no_emojis\n\n**Occurrences:** 4\n**Latest:** stop adding emojis...\n\n---\n\n' +
      '<!-- PATTERN:general:preference -->\n## general: preference\n\n**Occurrences:** 2\n**Latest:** I prefer tabs over spaces in this repo...\n\n---\n\n');
    writeJson(path.join(root, '.claude/learning/patterns.json'), [
      { type: 'preference', category: 'code_style', rule: 'no_emojis', description: 'User prefers: no_emojis (auto-detected from 3 corrections)', frequency: 1 },
      { type: 'preference', category: 'verbosity', description: 'User prefers concise content (removed verbose text)', frequency: 2 },
      { type: 'code_style', category: 'style', rule: 'arrow_functions', description: 'Prefer arrow functions in .ts files', evidence: ['Auto-detected from 3 successful operations'], frequency: 6 },
    ]);
  };

  it('imports auto-learn, workflow-edit-learn and smart-learn data once', () => {
    seedLegacy();
    const res = inst.migrateLegacy(root, { projectId: 'p1', now: NOW });
    expect(res.migrated).toBe(4);
    const byId = Object.fromEntries(inst.readStore(inst.projectDir(root), 'project').map((i) => [i.id, i]));
    expect(byId['code-style-no-emojis']).toMatchObject({ evidence_count: 4, confidence: 0.75 });
    const pref = Object.values(byId).find((i) => i.id.startsWith('pref-'));
    expect(pref.lesson).toBe('I prefer tabs over spaces in this repo');
    expect(Object.values(byId).find((i) => /concise/.test(i.lesson)).confidence).toBe(0.45);
    // Learned from the model's own writes, not from the user: kept, but below the load floor.
    expect(Object.values(byId).find((i) => /arrow/.test(i.lesson)).confidence).toBe(0.3);
  });

  it('is idempotent: a second run is a no-op, and a forced rerun changes nothing', () => {
    seedLegacy();
    inst.migrateLegacy(root, { projectId: 'p1', now: NOW });
    const snapshot = () => inst.readStore(inst.projectDir(root), 'project');
    const first = snapshot();
    expect(inst.migrateLegacy(root, { projectId: 'p1', now: NOW + DAY })).toMatchObject({ skipped: true });
    inst.migrateLegacy(root, { projectId: 'p1', now: NOW + DAY, force: true });
    expect(snapshot()).toEqual(first);
  });

  it('does nothing without legacy data', () => {
    expect(inst.migrateLegacy(root, { projectId: 'p1', now: NOW })).toMatchObject({ migrated: 0 });
  });
});

describe('sessionContext', () => {
  it('renders nothing for an empty store and the top instincts otherwise', () => {
    expect(inst.sessionContext(root, { home, now: NOW })).toBe('');
    const dir = inst.projectDir(root);
    const c = { id: 'code-style-no-emojis', lesson: 'Do not use emojis.', trigger: 'when writing', domain: 'code_style' };
    for (let n = 0; n < 3; n++) inst.recordSighting(dir, c, { projectId: 'p', now: NOW });
    expect(inst.sessionContext(root, { home, now: NOW })).toMatch(/\[project 60%\] Do not use emojis\./);
  });
});

describe('session-start loads instincts', () => {
  const SESSION_START = path.join(__dirname, '../../archon-os/hooks/session-start.cjs');
  const start = (extraEnv = {}) => spawnSync(process.execPath, [SESSION_START], {
    cwd: root,
    input: JSON.stringify({ source: 'startup' }),
    env: { ...process.env, HOME: home, ARCHON_PROJECT_ROOT: root, ...extraEnv },
    encoding: 'utf-8',
  });

  it('prints the instinct block on the full path and on the cached fast path', () => {
    const c = { id: 'code-style-no-emojis', lesson: 'Do not use emojis.', trigger: 'when writing', domain: 'code_style' };
    for (let n = 0; n < 3; n++) inst.recordSighting(inst.projectDir(root), c, { projectId: 'p', now: Date.now() });
    const envFile = path.join(tmp, 'env');
    fs.writeFileSync(envFile, '');
    const first = start({ CLAUDE_ENV_FILE: envFile });
    expect(first.stdout).toMatch(/\[project 60%\] Do not use emojis\./);
    const cached = start({ CLAUDE_ENV_FILE: envFile });
    expect(cached.stdout).toMatch(/\(cached\)/);
    expect(cached.stdout).toMatch(/\[project 60%\] Do not use emojis\./);
  });

  it('loads nothing when learning is disabled', () => {
    const c = { id: 'code-style-no-emojis', lesson: 'Do not use emojis.', trigger: 'when writing', domain: 'code_style' };
    for (let n = 0; n < 3; n++) inst.recordSighting(inst.projectDir(root), c, { projectId: 'p', now: Date.now() });
    expect(start({ ARCHON_LEARNING_DISABLED: 'true' }).stdout).not.toMatch(/Instincts/);
  });
});

describe('instincts hook (SessionEnd)', () => {
  it('analyses the transcript named in the payload', () => {
    const t = path.join(tmp, 's.jsonl');
    transcript(t, ["don't add emojis to anything you write"]);
    const res = spawnSync(process.execPath, [HOOK], {
      cwd: root,
      input: JSON.stringify({ hook_event_name: 'SessionEnd', transcript_path: t, cwd: root }),
      env: { ...process.env, HOME: home, ARCHON_PROJECT_ROOT: root },
      encoding: 'utf-8',
    });
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(root, '.claude/instincts/code-style-no-emojis.json'))).toBe(true);
  });

  it('runs through dispatch.cjs as registered on SessionEnd in hooks.json', () => {
    const hooksJson = require('../../archon-os/hooks/hooks.json');
    const cmd = hooksJson.hooks.SessionEnd[0].hooks[0].command;
    expect(cmd).toMatch(/dispatch\.cjs" instincts$/);
    const t = path.join(tmp, 's.jsonl');
    transcript(t, ["don't add emojis to anything you write"]);
    const res = spawnSync(process.execPath, [path.join(__dirname, '../../archon-os/hooks/dispatch.cjs'), 'instincts'], {
      cwd: root,
      input: JSON.stringify({ hook_event_name: 'SessionEnd', transcript_path: t }),
      env: { ...process.env, HOME: home, ARCHON_PROJECT_ROOT: root },
      encoding: 'utf-8',
    });
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(root, '.claude/instincts/code-style-no-emojis.json'))).toBe(true);
  });

  it('respects ARCHON_LEARNING_DISABLED', () => {
    const t = path.join(tmp, 's.jsonl');
    transcript(t, ["don't add emojis to anything you write"]);
    spawnSync(process.execPath, [HOOK], {
      cwd: root,
      input: JSON.stringify({ transcript_path: t }),
      env: { ...process.env, HOME: home, ARCHON_PROJECT_ROOT: root, ARCHON_LEARNING_DISABLED: 'true' },
    });
    expect(fs.existsSync(path.join(root, '.claude/instincts'))).toBe(false);
  });
});

describe('instincts CLI', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: root, encoding: 'utf-8', env: { ...process.env, HOME: home, ARCHON_PROJECT_ROOT: root },
  });

  beforeEach(() => {
    inst.recordSighting(inst.projectDir(root), { id: 'code-style-no-emojis', lesson: 'Do not use emojis.', trigger: 't', domain: 'code_style' }, { projectId: 'p', now: Date.now() });
  });

  it('lists, edits and forgets instincts', () => {
    expect(run('list').stdout).toMatch(/code-style-no-emojis.*30%.*Do not use emojis\./);
    expect(run('set', 'code-style-no-emojis', 'confidence', '1.5').status).toBe(0);
    expect(inst.readStore(inst.projectDir(root), 'project')[0].confidence).toBe(0.9);
    expect(run('set', 'code-style-no-emojis', 'lesson', 'No emojis, ever.').status).toBe(0);
    expect(run('show', 'code-style-no-emojis').stdout).toMatch(/No emojis, ever\./);
    expect(run('forget', 'code-style-no-emojis').status).toBe(0);
    expect(inst.readStore(inst.projectDir(root), 'project')).toEqual([]);
  });

  it('rejects unknown ids, fields and ids that try to escape the store', () => {
    expect(run('show', 'nope').status).toBe(1);
    expect(run('set', 'code-style-no-emojis', 'scope', 'global').status).toBe(1);
    expect(run('forget', '../../etc/passwd').status).toBe(1);
  });
});
