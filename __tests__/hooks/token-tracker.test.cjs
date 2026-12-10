/**
 * Tests for archon-os/hooks/token-tracker.cjs
 * Pure-function tests via require()-from-source.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  TOKEN_COSTS,
  THRESHOLDS,
  CONTEXT_LIMIT,
  estimateFileTokens,
} = require('../../archon-os/hooks/token-tracker.cjs');

describe('token-tracker', () => {
  describe('TOKEN_COSTS', () => {
    it('has costs for common tools', () => {
      ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Task', 'default'].forEach(t => {
        expect(typeof TOKEN_COSTS[t]).toBe('number');
        expect(TOKEN_COSTS[t]).toBeGreaterThan(0);
      });
    });
    it('Task is most expensive (subagent overhead)', () => {
      expect(TOKEN_COSTS.Task).toBeGreaterThan(TOKEN_COSTS.Read);
      expect(TOKEN_COSTS.Task).toBeGreaterThan(TOKEN_COSTS.Bash);
    });
  });

  describe('THRESHOLDS', () => {
    it('has 3 thresholds in descending order', () => {
      expect(THRESHOLDS.length).toBe(3);
      expect(THRESHOLDS[0].pct).toBeGreaterThan(THRESHOLDS[1].pct);
      expect(THRESHOLDS[1].pct).toBeGreaterThan(THRESHOLDS[2].pct);
    });
    it('every threshold has icon, label, msg', () => {
      for (const t of THRESHOLDS) {
        expect(t.icon).toBeTruthy();
        expect(t.label).toBeTruthy();
        expect(t.msg).toBeTruthy();
      }
    });
  });

  describe('CONTEXT_LIMIT', () => {
    it('defaults to >=100K (env-overridable)', () => {
      expect(CONTEXT_LIMIT).toBeGreaterThanOrEqual(100_000);
    });
  });

  describe('estimateFileTokens', () => {
    const tmp = path.join(os.tmpdir(), `af-token-test-${process.pid}.txt`);
    afterEach(() => { try { fs.unlinkSync(tmp); } catch { /* */ } });

    it('returns 0 for nonexistent path', () => {
      expect(estimateFileTokens('/nonexistent/foo.txt')).toBe(0);
    });
    it('returns 0 for empty/null path', () => {
      expect(estimateFileTokens(null)).toBe(0);
      expect(estimateFileTokens(undefined)).toBe(0);
      expect(estimateFileTokens('')).toBe(0);
    });
    it('estimates ~size/4', () => {
      fs.writeFileSync(tmp, 'x'.repeat(400));
      expect(estimateFileTokens(tmp)).toBe(100);
    });
    it('caps at 10000 for huge files', () => {
      fs.writeFileSync(tmp, 'x'.repeat(100_000));
      expect(estimateFileTokens(tmp)).toBe(10_000);
    });
  });

  // PostToolUse fires once per tool call, and parallel tool calls run the hook
  // in parallel. An unlocked read-modify-write of one JSON file dropped updates:
  // 40 concurrent invocations recorded 26.
  describe('concurrent invocations', () => {
    const { spawn } = require('child_process');
    const HOOK = path.join(__dirname, '../../archon-os/hooks/token-tracker.cjs');
    let root;

    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'archon-token-race-')); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    const invoke = (toolName, env = {}, toolInput = {}) => new Promise((resolve, reject) => {
      const child = spawn('node', [HOOK], {
        env: { ...process.env, ARCHON_PROJECT_ROOT: root, ARCHON_TOKEN_TRACKER_DISABLED: '', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      let stdout = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr, stdout }));
      child.stdin.end(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: toolInput }));
    });

    // What the model is told: hookSpecificOutput.additionalContext, or ''.
    const context = (r) => {
      if (!r.stdout.trim()) return '';
      const out = JSON.parse(r.stdout);
      expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
      return out.hookSpecificOutput.additionalContext;
    };
    const inSequence = async (calls) => {
      const results = [];
      for (const [tool, input] of calls) results.push(await invoke(tool, {}, input));
      return results;
    };

    const readSessionMetrics = () => {
      const dir = path.join(root, '.claude', 'metrics', 'sessions');
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
      expect(files).toHaveLength(1);
      return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf-8'));
    };

    it('records every one of N parallel tool calls', async () => {
      const N = 40;
      const results = await Promise.all(Array.from({ length: N }, () => invoke('Bash')));
      expect(results.every(r => r.code === 0)).toBe(true);

      const metrics = readSessionMetrics();
      expect(metrics.toolCalls).toBe(N);
      expect(metrics.tokensByTool.Bash).toBe(N * TOKEN_COSTS.Bash);
      // 5000 base + per call (tool cost + 200 overhead)
      expect(metrics.totalTokens).toBe(5000 + N * (TOKEN_COSTS.Bash + 200));
    }, 60_000);

    it('warns exactly once per threshold however many calls cross it together', async () => {
      // Budget 10K: 5000 base + 600 per Bash call reaches 50% on the first call,
      // 70% on the 4th and 85% on the 6th.
      const results = await Promise.all(Array.from({ length: 12 }, () => invoke('Bash', { ARCHON_TOKEN_BUDGET: '10000' })));
      const warnings = results.map(context).join('');
      for (const label of ['MODERATE', 'HIGH', 'CRITICAL']) {
        expect(warnings.split(`[${label}]`).length - 1).toBe(1);
      }
      // Told to the model, not printed where only a transcript reader sees it.
      expect(results.map(r => r.stderr).join('')).toBe('');
    }, 60_000);

    it('says nothing when there is nothing to say', async () => {
      const r = await invoke('Read', {}, { file_path: '/nonexistent/a.js' });
      expect(r).toEqual({ code: 0, stdout: '', stderr: '' });
    }, 60_000);

    it('warns once when the same call repeats 5 times in a row', async () => {
      const same = ['Bash', { command: 'npm test', description: 'run tests' }];
      // Reworded description and spacing are the same call.
      const reworded = ['Bash', { command: '  npm   test ', description: 'try again' }];
      const results = await inSequence([same, same, same, reworded, same, same, ['Read', { file_path: '/x' }], same, same, same, same, same]);
      const told = results.map(context);
      expect(told.slice(0, 4).join('')).toBe('');
      expect(told[4]).toMatch(/same Bash call 5 times in a row/);
      // Once per call signature per session, even after the streak restarts.
      expect(told.slice(5).join('')).toBe('');
    }, 60_000);

    it('does not count different calls as a loop', async () => {
      const results = await inSequence(Array.from({ length: 6 }, (_, i) => ['Bash', { command: `echo ${i}` }]));
      expect(results.map(context).join('')).toBe('');
    }, 60_000);

    it('warns once when the session modifies more than 20 distinct files', async () => {
      const edits = Array.from({ length: 22 }, (_, i) => ['Edit', { file_path: `/p/f${i}.js`, old_string: 'a', new_string: 'b' }]);
      // Re-editing a known file and reading new ones do not count.
      edits.splice(5, 0, ['Edit', { file_path: '/p/f0.js', old_string: 'c', new_string: 'd' }], ['Read', { file_path: '/p/r.js' }]);
      const told = (await inSequence(edits)).map(context);
      const at = told.findIndex(Boolean);
      expect(told[at]).toMatch(/21 distinct files/);
      expect(edits[at][1].file_path).toBe('/p/f20.js');
      expect(told.filter(Boolean)).toHaveLength(1);
    }, 90_000);

    it('keeps the files its readers parse as plain JSON objects', async () => {
      await invoke('Read');
      await invoke('Bash');
      const metrics = readSessionMetrics();
      expect(metrics).toMatchObject({
        toolCalls: 2,
        tokensByTool: { Read: TOKEN_COSTS.Read, Bash: TOKEN_COSTS.Bash },
      });
      expect(typeof metrics.sessionId).toBe('string');
      expect(typeof metrics.lastUpdated).toBe('string');
    }, 60_000);
  });
});
