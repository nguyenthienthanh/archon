'use strict';

/**
 * instincts.cjs — the one store for what Archon learns from the user.
 *
 * Replaces four writers that each kept their own cache (auto-learn,
 * smart-learn, workflow-edit-learn, feedback-capture). Modelled on ECC's
 * continuous-learning-v2 "instincts": one small lesson per file, with a
 * confidence that grows with evidence and a scope.
 *
 * LAYOUT (same per-project vs user-level split as .claude/.af.json in
 * config-utils.cjs):
 *   <project>/.claude/instincts/<id>.json   scope "project"
 *   ~/.claude/instincts/<id>.json           scope "global"
 *   <project>/.claude/instincts/.state.json transcript cursors + migration mark
 *   ~/.claude/instincts/.sightings.json     which projects hold which id (promotion)
 *
 * An instinct file is plain JSON a person can edit:
 *   { id, trigger, lesson, domain, confidence, scope,
 *     created_at, last_seen, source_projects: [], evidence_count }
 *
 * RULES
 *   confidence  starts at 0.3, +0.15 per new sighting, capped at 0.9
 *   TTL         30 days since last_seen → pruned
 *   promotion   same id in ≥2 projects with mean confidence ≥0.8 → global
 *   load        ≤6 instincts, ≤8,000 chars, confidence ≥0.5, ranked by
 *               confidence + relevance (deterministic, no model call)
 *   no project  a session whose root resolves to $HOME (outside any project)
 *               neither learns nor loads project instincts (isHomeRoot)
 *   state       .state.json / .sightings.json are written tmp+rename and
 *               merged onto the file as it is at write time (updateJson)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { analyzePrompt, candidateFor, slugId, shortHash, RULE_LESSONS } = require('./correction-detector.cjs');

const CONFIDENCE_MIN = 0.3;
const CONFIDENCE_MAX = 0.9;
const CONFIDENCE_STEP = 0.15;
const LOAD_FLOOR = 0.5;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PROMOTE_MIN_PROJECTS = 2;
const PROMOTE_MIN_MEAN = 0.8;
const MAX_INJECTED = 6;
const MAX_INJECTED_CHARS = 8000;
const MAX_LESSON_CHARS = 600;
const MAX_CURSORS = 50;

// Additive ranking boosts, ported from ECC scripts/lib/instinct-relevance.js:
// a project-scoped 0.7 (0.95) beats an unrelated global 0.9, a stack-matching
// 0.75 (0.95) beats an unrelated 0.9. The branch name is the only task signal
// available at session start, so it gets a smaller nudge.
const PROJECT_BOOST = 0.25;
const STACK_BOOST = 0.2;
const TASK_BOOST = 0.1;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATE_FILE = '.state.json';
const SIGHTINGS_FILE = '.sightings.json';
const MIGRATION_MARK = 'v1';

// 3 decimals: enough for a promoted mean (0.825), and it hides float noise (0.6000000000000001).
const round3 = (n) => Math.round(n * 1000) / 1000;
const clampConfidence = (n) => round3(Math.min(CONFIDENCE_MAX, Math.max(CONFIDENCE_MIN, Number(n) || CONFIDENCE_MIN)));
/** Confidence after `n` sightings on the standard curve. */
const curve = (n) => clampConfidence(CONFIDENCE_MIN + CONFIDENCE_STEP * (Math.max(1, n) - 1));
const iso = (ms) => new Date(ms).toISOString();

function projectDir(root) {
  return path.join(root, '.claude', 'instincts');
}

function globalDir(home = os.homedir()) {
  return path.join(home, '.claude', 'instincts');
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * True when `root` is not a project at all: findProjectRoot stops at the first
 * folder holding a .claude/, and ~/.claude always exists, so a session outside
 * any project (~/Downloads/x) resolves to $HOME — whose "project" store is the
 * global store. Such a session has no project to scope a lesson to, so it
 * neither learns nor loads project instincts. (A per-cwd store would scatter
 * one-off folders' lessons that never reach the promotion threshold anyway.)
 */
function isHomeRoot(root, home = os.homedir()) {
  if (!root || !home) return false;
  return realOrResolved(root) === realOrResolved(home)
    || realOrResolved(projectDir(root)) === realOrResolved(globalDir(home));
}

/** Stable 12-char project id: the git remote when there is one, else the path. */
function projectId(root, remoteUrl) {
  return crypto.createHash('sha256').update(String(remoteUrl || path.resolve(root))).digest('hex').slice(0, 12);
}

function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

/** Atomic write (tmp + rename), creating the directory on demand. */
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Merge-on-write for a shared state file: re-read it immediately before the
 * write and apply only this pass's own change to what is there now. Two
 * sessions ending together then each keep the other's update, instead of the
 * later one writing back a copy read before the earlier one's write. (Not a
 * lock: a write landing in the microseconds between this read and rename can
 * still be lost, which costs one cursor or one vote, not the file.)
 */
function updateJson(file, mutate) {
  const fresh = readJson(file, {});
  const next = mutate(fresh && typeof fresh === 'object' && !Array.isArray(fresh) ? fresh : {});
  writeJson(file, next);
  return next;
}

/** Coerce a parsed file into a well-formed instinct, or null. */
function normalize(raw, scope) {
  if (!raw || typeof raw !== 'object' || !isValidId(raw.id)) return null;
  const lesson = String(raw.lesson || '').trim();
  if (!lesson) return null;
  return {
    id: raw.id,
    trigger: String(raw.trigger || ''),
    lesson,
    domain: String(raw.domain || 'general'),
    confidence: clampConfidence(raw.confidence),
    scope,
    created_at: raw.created_at || raw.last_seen || iso(0),
    last_seen: raw.last_seen || raw.created_at || iso(0),
    source_projects: Array.isArray(raw.source_projects) ? raw.source_projects.map(String) : [],
    evidence_count: Math.max(1, parseInt(raw.evidence_count, 10) || 1),
  };
}

/** Every instinct in a directory, sorted by id. Malformed files are skipped. */
function readStore(dir, scope) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  // The file name is the id: a file whose id field disagrees with its name
  // could not be found again by id, so it is not loaded either.
  return names
    .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
    .sort()
    .map((n) => [n, normalize(readJson(path.join(dir, n), null), scope)])
    .filter(([n, i]) => i && n === `${i.id}.json`)
    .map(([, i]) => i);
}

function readOne(dir, id, scope) {
  if (!isValidId(id)) return null;
  return normalize(readJson(path.join(dir, `${id}.json`), null), scope);
}

function writeOne(dir, instinct) {
  if (!isValidId(instinct.id)) throw new Error(`invalid instinct id: ${instinct.id}`);
  writeJson(path.join(dir, `${instinct.id}.json`), instinct);
}

function removeOne(dir, id) {
  if (!isValidId(id)) return false;
  try {
    fs.unlinkSync(path.join(dir, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

/**
 * One more piece of evidence for `candidate` in a project store. Creates the
 * instinct at 0.3; otherwise adds one step of confidence. The lesson and
 * trigger of an existing instinct are never overwritten — the user may have
 * edited them.
 */
function recordSighting(dir, candidate, { projectId: pid, now = Date.now() }) {
  const existing = readOne(dir, candidate.id, 'project');
  const next = existing
    ? {
        ...existing,
        confidence: clampConfidence(existing.confidence + CONFIDENCE_STEP),
        evidence_count: existing.evidence_count + 1,
        last_seen: iso(Math.max(now, Date.parse(existing.last_seen) || 0)),
        source_projects: [...new Set([...existing.source_projects, pid])],
      }
    : {
        id: candidate.id,
        trigger: candidate.trigger || '',
        lesson: candidate.lesson,
        domain: candidate.domain || 'general',
        confidence: CONFIDENCE_MIN,
        scope: 'project',
        created_at: iso(now),
        last_seen: iso(now),
        source_projects: [pid],
        evidence_count: 1,
      };
  writeOne(dir, next);
  return next;
}

const isExpired = (instinct, now) => now - (Date.parse(instinct.last_seen) || 0) > TTL_MS;

/** Delete instincts not seen for TTL. Returns the ids removed. */
function prune(dir, now = Date.now(), scope = 'project') {
  return readStore(dir, scope)
    .filter((i) => isExpired(i, now))
    .filter((i) => removeOne(dir, i.id))
    .map((i) => i.id);
}

/**
 * Record which project holds which instinct at what confidence, then promote
 * any id held by ≥2 projects with mean confidence ≥0.8 into the global store.
 * Returns the ids promoted (or refreshed) this call.
 */
function updateSightings(gdir, touched, { projectId: pid, now = Date.now() }) {
  const file = path.join(gdir, SIGHTINGS_FILE);
  // Written first, merged onto the file as it is at write time; promotion is
  // then decided from what was written.
  const sightings = updateJson(file, (current) => {
    for (const i of touched) {
      const entry = current[i.id] && typeof current[i.id] === 'object' ? current[i.id] : {};
      entry.projects = entry.projects && typeof entry.projects === 'object' ? entry.projects : {};
      entry.projects[pid] = { confidence: i.confidence, evidence_count: i.evidence_count, last_seen: i.last_seen };
      current[i.id] = entry;
    }
    // Sightings expire like instincts do, so a project that stopped seeing a
    // lesson stops voting for it.
    for (const [id, entry] of Object.entries(current)) {
      for (const [p, s] of Object.entries((entry && entry.projects) || {})) {
        if (now - (Date.parse(s && s.last_seen) || 0) > TTL_MS) delete entry.projects[p];
      }
      if (!Object.keys((entry && entry.projects) || {}).length) delete current[id];
    }
    return current;
  });

  const promoted = [];
  for (const i of touched) {
    const entry = sightings[i.id];
    if (!entry) continue;
    const votes = Object.entries(entry.projects);
    if (votes.length < PROMOTE_MIN_PROJECTS) continue;
    const mean = votes.reduce((s, [, v]) => s + v.confidence, 0) / votes.length;
    if (mean < PROMOTE_MIN_MEAN) continue;
    const existing = readOne(gdir, i.id, 'global');
    writeOne(gdir, {
      id: i.id,
      trigger: existing ? existing.trigger : i.trigger,
      lesson: existing ? existing.lesson : i.lesson,
      domain: existing ? existing.domain : i.domain,
      confidence: clampConfidence(mean),
      scope: 'global',
      created_at: existing ? existing.created_at : iso(now),
      last_seen: votes.map(([, v]) => v.last_seen).sort().pop(),
      source_projects: votes.map(([p]) => p).sort(),
      evidence_count: votes.reduce((s, [, v]) => s + (v.evidence_count || 1), 0),
    });
    promoted.push(i.id);
  }
  return promoted;
}

// ---------------------------------------------------------------------------
// Relevance (ported from ECC instinct-relevance.js, deterministic)
// ---------------------------------------------------------------------------

function tokenize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/(^|[^a-z0-9])next\.js(?![a-z0-9])/g, '$1nextjs')
    .replace(/(^|[^a-z0-9])nest\.js(?![a-z0-9])/g, '$1nestjs')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Top-level marker files → language keywords. Non-recursive, cheap enough for
// a blocking SessionStart. The framework comes from config-utils'
// detectFramework(), passed in by the caller, so detection is not duplicated.
const LANGUAGE_MARKERS = [
  ['tsconfig.json', 'typescript'],
  ['package.json', 'javascript'],
  ['pyproject.toml', 'python'],
  ['requirements.txt', 'python'],
  ['go.mod', 'go'],
  ['Cargo.toml', 'rust'],
  ['composer.json', 'php'],
  ['Gemfile', 'ruby'],
  ['pubspec.yaml', 'dart'],
];

function stackKeywords(root, { framework } = {}) {
  const out = new Set();
  for (const [file, lang] of LANGUAGE_MARKERS) {
    try {
      if (fs.existsSync(path.join(root, file))) out.add(lang);
    } catch { /* unreadable root → no keyword */ }
  }
  for (const t of tokenize(framework)) out.add(t);
  if (out.has('nextjs')) out.add('react');
  return out;
}

/** Branch-name words long enough to mean something (`feat/auth-login` → auth, login). */
function taskKeywords(branch) {
  const skip = new Set(['feat', 'feature', 'fix', 'chore', 'main', 'master', 'develop', 'release', 'hotfix']);
  return new Set(tokenize(branch).filter((t) => t.length >= 4 && !skip.has(t)));
}

function relevance(instinct, keywords, taskWords) {
  const tokens = new Set([...tokenize(instinct.domain), ...tokenize(instinct.trigger), ...tokenize(instinct.lesson)]);
  let boost = instinct.scope === 'project' ? PROJECT_BOOST : 0;
  if ([...(keywords || [])].some((k) => tokens.has(k))) boost += STACK_BOOST;
  if ([...(taskWords || [])].some((k) => tokens.has(k))) boost += TASK_BOOST;
  return boost;
}

/**
 * The instincts to load at session start: project copy wins over global for the
 * same id; expired or below-floor instincts are skipped; ranked by confidence +
 * relevance, ties by project scope then id; at most 6.
 */
function selectForSession(projectInstincts, globalInstincts, { keywords = new Set(), taskWords = new Set(), now = Date.now() } = {}) {
  const byId = new Map();
  for (const i of [...globalInstincts, ...projectInstincts]) {
    if (!i || i.confidence < LOAD_FLOOR || isExpired(i, now)) continue;
    const prev = byId.get(i.id);
    if (!prev || i.scope === 'project') byId.set(i.id, i);
  }
  return [...byId.values()]
    .map((i) => ({ i, score: round3(i.confidence + relevance(i, keywords, taskWords)) }))
    .sort((a, b) =>
      (b.score - a.score) ||
      ((a.i.scope === 'project' ? 0 : 1) - (b.i.scope === 'project' ? 0 : 1)) ||
      a.i.id.localeCompare(b.i.id))
    .slice(0, MAX_INJECTED)
    .map((x) => x.i);
}

function clip(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The SessionStart block. Never longer than MAX_INJECTED_CHARS. */
function formatForSession(instincts) {
  if (!instincts.length) return '';
  let out = '🧠 Instincts learned from your corrections (edit: /archon learn instincts):';
  for (const i of instincts) {
    const when = i.trigger ? ` (${clip(i.trigger, 80)})` : '';
    const line = `\n- [${i.scope} ${Math.round(i.confidence * 100)}%] ${clip(i.lesson, MAX_LESSON_CHARS)}${when}`;
    if (out.length + line.length > MAX_INJECTED_CHARS) break;
    out += line;
  }
  return out;
}

/** Everything session-start needs, in one call. */
function sessionContext(root, { home = os.homedir(), now = Date.now(), framework = '', branch = '' } = {}) {
  const chosen = selectForSession(
    isHomeRoot(root, home) ? [] : readStore(projectDir(root), 'project'),
    readStore(globalDir(home), 'global'),
    { keywords: stackKeywords(root, { framework }), taskWords: taskKeywords(branch), now },
  );
  return formatForSession(chosen);
}

// ---------------------------------------------------------------------------
// One-time migration from the four retired learning hooks
// ---------------------------------------------------------------------------

// Written only by the retired auto-learn hook, so once imported nothing reads
// or rewrites them. `.claude/learning/patterns.json` is imported too but is NOT
// here: session-metrics (lib/learning.cjs recordPattern) still writes it and
// learned-rules.md is rendered from it.
const RETIRED_CACHE_FILES = [
  ['.claude', 'cache', 'auto-learn-cache.json'],
  ['.claude', 'cache', 'learned-patterns.md'],
];

/** Delete the retired cache files: those exact files only, never a directory; missing is fine. */
function removeRetiredCaches(root) {
  for (const parts of RETIRED_CACHE_FILES) {
    const file = path.join(root, ...parts);
    try {
      if (!fs.lstatSync(file).isDirectory()) fs.unlinkSync(file);
    } catch { /* missing or not removable: leave it */ }
  }
}

function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Candidates (with evidence and when they were last written) from the legacy
 * caches. Same id scheme as live analysis, so a lesson learned before and after
 * the switch lands in one file.
 */
function legacyCandidates(root) {
  const found = new Map();
  // `confidence` is set only for self-learned entries (a fixed floor); any
  // user-sourced evidence for the same id lifts it back onto the curve.
  const add = (cand, evidence, seenMs, confidence) => {
    if (!cand || !isValidId(cand.id)) return;
    const prev = found.get(cand.id);
    if (!prev) {
      found.set(cand.id, { cand, evidence, seenMs, confidence });
      return;
    }
    prev.evidence = Math.max(prev.evidence, evidence);
    prev.seenMs = Math.max(prev.seenMs, seenMs);
    if (confidence === undefined) prev.confidence = undefined;
  };

  // auto-learn: occurrence counts per category:rule, latest words in the .md
  const cacheDir = path.join(root, '.claude', 'cache');
  const cacheFile = path.join(cacheDir, 'auto-learn-cache.json');
  const mdFile = path.join(cacheDir, 'learned-patterns.md');
  const counts = (readJson(cacheFile, {}) || {}).patterns || {};
  const latest = {};
  let md = '';
  try { md = fs.readFileSync(mdFile, 'utf-8'); } catch { /* none */ }
  const blockRe = /<!-- PATTERN:([^:\s]+):([^\s]+) -->[\s\S]*?\*\*Occurrences:\*\*\s*(\d+)(?:[\s\S]*?\*\*Latest:\*\*\s*([^\n]*))?/g;
  let m;
  while ((m = blockRe.exec(md)) !== null) {
    const key = `${m[1]}:${m[2]}`;
    latest[key] = { count: parseInt(m[3], 10) || 0, words: (m[4] || '').replace(/\.\.\.\s*$/, '').trim() };
  }
  for (const key of new Set([...Object.keys(counts), ...Object.keys(latest)])) {
    const [category, rule] = key.split(':');
    if (!category || !rule) continue;
    const words = latest[key] ? latest[key].words : '';
    const evidence = Math.max(Number(counts[key]) || 0, latest[key] ? latest[key].count : 0);
    const seen = Math.max(mtimeMs(cacheFile) || 0, mtimeMs(mdFile) || 0);
    add(candidateFor(category, rule, words), evidence, seen);
  }

  // lib/learning.cjs local patterns: written by auto-learn (at its threshold),
  // smart-learn and workflow-edit-learn.
  const patternsFile = path.join(root, '.claude', 'learning', 'patterns.json');
  const patterns = readJson(patternsFile, []);
  for (const p of Array.isArray(patterns) ? patterns : []) {
    if (!p || !p.category || !(p.description || p.rule)) continue;
    const evidenceText = (Array.isArray(p.evidence) ? p.evidence : []).join(' ');
    // smart-learn learned from the model's own successful writes and commands,
    // not from the user. Keep them visible and editable, but below the load
    // floor; unless the user confirms one, it ages out with the TTL.
    const selfLearned = /successful operations|Used successfully/i.test(evidenceText) || (p.type === 'workflow' && p.category === 'bash');
    const autoLearn = /^User prefers: /.test(p.description || '');
    const cand = p.rule && (autoLearn || RULE_LESSONS[p.rule])
      ? candidateFor(p.category, p.rule, '')
      : {
          id: slugId(`${p.category}-${p.rule || shortHash(p.description)}`),
          domain: String(p.category),
          trigger: 'when working in this project',
          lesson: String(p.description || p.rule).trim(),
        };
    const seen = Date.parse(p.updated_at || p.created_at || '') || mtimeMs(patternsFile) || 0;
    add(cand, Math.max(1, parseInt(p.frequency, 10) || 1), seen, selfLearned ? CONFIDENCE_MIN : undefined);
  }
  return [...found.values()];
}

/**
 * Import the legacy caches into the project store, once. Idempotent by
 * construction as well as by the mark: merging takes the max of evidence,
 * confidence and last_seen, so re-running (force) cannot double-count.
 */
function migrateLegacy(root, { projectId: pid, now = Date.now(), force = false } = {}) {
  const dir = projectDir(root);
  const stateFile = path.join(dir, STATE_FILE);
  const state = readJson(stateFile, {}) || {};
  if (state.migrated === MIGRATION_MARK && !force) {
    // Migrated by a version that left the caches on disk.
    removeRetiredCaches(root);
    return { migrated: 0, skipped: true };
  }

  const found = legacyCandidates(root);
  for (const f of found) {
    const seen = iso(f.seenMs || now);
    const confidence = f.confidence !== undefined ? clampConfidence(f.confidence) : curve(f.evidence);
    const existing = readOne(dir, f.cand.id, 'project');
    writeOne(dir, existing
      ? {
          ...existing,
          confidence: Math.max(existing.confidence, confidence),
          evidence_count: Math.max(existing.evidence_count, f.evidence),
          last_seen: [existing.last_seen, seen].sort().pop(),
          source_projects: [...new Set([...existing.source_projects, pid])],
        }
      : {
          id: f.cand.id,
          trigger: f.cand.trigger,
          lesson: f.cand.lesson,
          domain: f.cand.domain,
          confidence,
          scope: 'project',
          created_at: seen,
          last_seen: seen,
          source_projects: [pid],
          evidence_count: f.evidence,
        });
  }
  updateJson(stateFile, (current) => ({ ...current, migrated: MIGRATION_MARK }));
  // Only after every instinct and the mark are on disk: a throw above keeps them.
  removeRetiredCaches(root);
  return { migrated: found.length, skipped: false };
}

// ---------------------------------------------------------------------------
// SessionEnd analysis
// ---------------------------------------------------------------------------

const READ_CHUNK = 1024 * 1024;

/**
 * User prompts appended to the transcript since `offset`, and the new offset.
 * Reads from the cursor in 1 MB chunks, so memory is bounded by a chunk plus
 * the longest line, however long the session's transcript has grown. Only
 * whole lines are consumed; a trailing partial line is read next time.
 */
function readNewPrompts(transcriptPath, offset) {
  const { promptText } = require('./turn-index.cjs');
  let fd;
  let size;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    size = fs.fstatSync(fd).size;
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return { prompts: [], offset };
  }
  const prompts = [];
  const start = offset > size ? 0 : offset; // a shorter file is a new transcript
  let pos = start;
  let consumed = start;
  let carry = Buffer.alloc(0);
  try {
    while (pos < size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, size - pos));
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const end = buf.lastIndexOf(0x0a) + 1;
      carry = buf.subarray(end);
      if (!end) continue;
      consumed += end;
      for (const line of buf.subarray(0, end).toString('utf-8').split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue; // not JSON
        }
        const text = promptText(entry);
        if (text) prompts.push(text);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return { prompts, offset: consumed };
}

/**
 * The whole SessionEnd pass: migrate once, read the prompts added since the
 * last pass, record one sighting per lesson, prune, update promotion.
 */
function analyzeSession({ root, home = os.homedir(), transcriptPath, projectId: pid, now = Date.now() }) {
  if (isHomeRoot(root, home)) return { recorded: [], pruned: [], promoted: [], prunedGlobal: [], skipped: 'home' };
  const dir = projectDir(root);
  migrateLegacy(root, { projectId: pid, now });

  const recorded = [];
  const touched = [];
  if (transcriptPath) {
    const stateFile = path.join(dir, STATE_FILE);
    const state = readJson(stateFile, {}) || {};
    const key = path.resolve(transcriptPath);
    const { prompts, offset } = readNewPrompts(key, (state.cursors || {})[key] || 0);
    for (const p of prompts) {
      const cand = analyzePrompt(p);
      if (!cand || recorded.includes(cand.id)) continue; // one sighting per lesson per pass
      touched.push(recordSighting(dir, cand, { projectId: pid, now }));
      recorded.push(cand.id);
    }
    // Only this transcript's cursor changes; other sessions' cursors are taken
    // from the file as it is now, not as it was when this pass began.
    updateJson(stateFile, (current) => {
      const cursors = current.cursors && typeof current.cursors === 'object' ? current.cursors : {};
      delete cursors[key];
      cursors[key] = offset; // re-insert so the newest transcript is last
      const keys = Object.keys(cursors);
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_CURSORS))) delete cursors[k];
      return { ...current, cursors };
    });
  }

  const pruned = prune(dir, now, 'project');
  const gdir = globalDir(home);
  const promoted = touched.length ? updateSightings(gdir, touched, { projectId: pid, now }) : [];
  const prunedGlobal = prune(gdir, now, 'global');
  return { recorded, pruned, promoted, prunedGlobal };
}

module.exports = {
  // store
  projectDir,
  globalDir,
  projectId,
  isValidId,
  readStore,
  readOne,
  writeOne,
  removeOne,
  recordSighting,
  prune,
  updateSightings,
  clampConfidence,
  // load
  stackKeywords,
  taskKeywords,
  selectForSession,
  formatForSession,
  sessionContext,
  // analysis + migration
  analyzePrompt,
  analyzeSession,
  migrateLegacy,
  // limits, exported so docs and tests point at one place
  CONFIDENCE_MIN,
  CONFIDENCE_MAX,
  LOAD_FLOOR,
  TTL_MS,
  PROMOTE_MIN_PROJECTS,
  PROMOTE_MIN_MEAN,
  MAX_INJECTED,
  MAX_INJECTED_CHARS,
};
