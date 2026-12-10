/**
 * validate-hook-profiles.cjs — every hook hooks.json can start has exactly one
 * entry in hooks/hook-profiles.json, and every entry names a hook that exists.
 */

'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'ci', 'validate-hook-profiles.cjs');
const { findProfileIssues } = require(SCRIPT);

const D = (...specs) => `node "\${CLAUDE_PLUGIN_ROOT}/hooks/dispatch.cjs" ${specs.map((s) => `'${s}'`).join(' ')}`;
const R = (script, ...args) => `node "\${CLAUDE_PLUGIN_ROOT}/hooks/lib/run-hook.cjs" "\${CLAUDE_PLUGIN_ROOT}/${script}" ${args.join(' ')}`.trim();
const hooksJson = (...commands) => ({ hooks: { PreToolUse: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] } });
const entry = (profiles = ['standard', 'strict']) => ({ profiles, why: 'because' });

describe('findProfileIssues', () => {
  it('passes when hooks.json and the table agree', () => {
    const issues = findProfileIssues(
      hooksJson(D('a', ':learning+@Bash'), R('hooks/b.cjs', '--x')),
      { hooks: { a: entry(['minimal', 'standard', 'strict']), learning: entry(), b: entry() } },
    );
    expect(issues).toEqual([]);
  });

  it('reports a registered hook with no entry', () => {
    expect(findProfileIssues(hooksJson(D('a', 'b')), { hooks: { a: entry() } }))
      .toEqual([expect.stringMatching(/^b: registered in hooks.json but has no entry/)]);
  });

  it('reports an entry for a hook nothing registers', () => {
    expect(findProfileIssues(hooksJson(D('a')), { hooks: { a: entry(), ghost: entry() } }))
      .toEqual([expect.stringMatching(/^ghost: has an entry but is not registered/)]);
  });

  it('reports a node hook launched past the profile gate', () => {
    expect(findProfileIssues(hooksJson('node "${CLAUDE_PLUGIN_ROOT}/hooks/c.cjs"'), { hooks: {} }))
      .toEqual([expect.stringMatching(/launched without hooks\/lib\/run-hook.cjs/)]);
  });

  it('reports an entry with no valid profile or no reason', () => {
    const issues = findProfileIssues(hooksJson(D('a', 'b')), { hooks: { a: { profiles: ['loud'], why: 'x' }, b: { profiles: ['standard'] } } });
    expect(issues).toEqual([
      expect.stringMatching(/^a: profiles/),
      expect.stringMatching(/^b: why/),
    ]);
  });
});

describe('the shipped hooks.json', () => {
  it('passes the validator', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf-8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
