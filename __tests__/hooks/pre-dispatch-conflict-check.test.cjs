/**
 * Tests for archon-os/hooks/pre-dispatch-conflict-check.cjs
 *
 * The whole detection pipeline used to run at module scope with process.exit()
 * on require. It was restructured into a main() (FEAT-007 / issue #5), exposing
 * the pure decision/record helpers. main / nextConflictId (mints ids, runs bash,
 * appends files) stay unexported.
 *
 * findSiblings is exported and reads the filesystem, but resolvePlansDir() froze
 * PLANS_DIR at module load, so it can only be exercised read-only against the
 * real tree — asserted to degrade safely, never for a specific value.
 */

const {
  isPendingStatus,
  buildConflictRecord,
  findSiblings,
} = require('../../archon-os/hooks/pre-dispatch-conflict-check.cjs');

describe('pre-dispatch-conflict-check — isPendingStatus', () => {
  it.each(['planned', 'blocked', 'blocked-on-confirm'])('%s is pending', (s) => {
    expect(isPendingStatus(s)).toBe(true);
  });
  it.each(['done', 'in_progress', 'frozen', 'unknown', ''])('%s is not pending', (s) => {
    expect(isPendingStatus(s)).toBe(false);
  });
});

describe('pre-dispatch-conflict-check — buildConflictRecord', () => {
  const base = {
    taskId: 'TASK-1',
    conflictId: 'CONFLICT-00007',
    ts: '2026-01-01T00:00:00.000Z',
  };

  it('records the proposed task plus every pending-confirm participant', () => {
    const rec = buildConflictRecord({
      ...base,
      detectedLayer: 'L1',
      conflictPayload: { with: ['TASK-2', 'TASK-3'], files: ['a.ts'], confidence: 1 },
    });
    expect(rec.participants).toEqual([
      { task: 'TASK-1', role: 'proposed' },
      { task: 'TASK-2', role: 'pending-confirm' },
      { task: 'TASK-3', role: 'pending-confirm' },
    ]);
  });

  it('records an L1 file_overlap', () => {
    const rec = buildConflictRecord({ ...base, detectedLayer: 'L1', conflictPayload: {} });
    expect(rec.layer).toBe('L1');
    expect(rec.type).toBe('file_overlap');
  });

  it('carries files through, defaulting absent ones to null', () => {
    const rec = buildConflictRecord({
      ...base, detectedLayer: 'L1',
      conflictPayload: { files: ['a.ts'] },
    });
    expect(rec.overlap).toEqual({ files: ['a.ts'], functions: null, schema_elements: null });
  });

  it('defaults missing overlap + confidence sensibly', () => {
    const rec = buildConflictRecord({ ...base, detectedLayer: 'L1', conflictPayload: {} });
    expect(rec.overlap).toEqual({ files: null, functions: null, schema_elements: null });
    expect(rec.confidence).toBe(1.0);
    expect(rec.participants).toEqual([{ task: 'TASK-1', role: 'proposed' }]);
  });

  it('preserves the passed id and timestamp and leaves resolution unset', () => {
    const rec = buildConflictRecord({ ...base, detectedLayer: 'L1', conflictPayload: { confidence: 0.8 } });
    expect(rec.conflict_id).toBe('CONFLICT-00007');
    expect(rec.detected_at).toBe('2026-01-01T00:00:00.000Z');
    expect(rec.detected_by).toBe('pre-dispatch-conflict-check.cjs');
    expect(rec.confidence).toBe(0.8);
    expect(rec.arbitration).toBeNull();
    expect(rec.resolution).toBeNull();
    expect(rec.resolved_at).toBeNull();
    expect(rec.actions_taken).toEqual([]);
  });
});

describe('pre-dispatch-conflict-check — findSiblings', () => {
  it('returns an array without throwing for an unknown story', () => {
    let out;
    expect(() => { out = findSiblings('TASK-X', 'STORY-DOES-NOT-EXIST'); }).not.toThrow();
    expect(Array.isArray(out)).toBe(true);
  });
});

// L2 (check-l2-syntactic.sh) never ran — L1 always reports confidence 1.0 and
// the hook only drilled into L2 below 0.95 — and when forced it compared a
// file's symbols with themselves. It was deleted; only L1 exists.
describe('pre-dispatch-conflict-check — L1 only', () => {
  const fs = require('fs');
  const path = require('path');
  const PLUGIN = path.join(__dirname, '..', '..', 'archon-os');

  it('has no L2 script and the hook does not look for one', () => {
    expect(fs.existsSync(path.join(PLUGIN, 'scripts', 'conflicts', 'check-l2-syntactic.sh'))).toBe(false);
    const src = fs.readFileSync(path.join(PLUGIN, 'hooks', 'pre-dispatch-conflict-check.cjs'), 'utf8');
    expect(src).not.toMatch(/check-l2|L2_SCRIPT|'L2'/);
  });

  it('the conflict-detector skill says only L1 exists', () => {
    const skill = fs.readFileSync(path.join(PLUGIN, 'skills', 'conflict-detector', 'SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/check-l2/);
    expect(skill).toMatch(/only L1/i);
  });
});
