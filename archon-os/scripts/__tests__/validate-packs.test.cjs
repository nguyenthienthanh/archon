/**
 * validate-packs.cjs — every name hooks/packs.json lists exists on disk, sits
 * in exactly one pack, and no security gate leaves core. Everything unlisted
 * is core, so each component resolves to exactly one pack.
 */

'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'ci', 'validate-packs.cjs');
const { findPackIssues } = require(SCRIPT);

const POP = {
  hooks: ['scout-block', 'jira-auto-fetch', 'design-conformance'],
  skills: ['design-tokens', 'git'],
  agents: ['mobile', 'lead'],
  commands: ['run'],
  mcpServers: ['figma', 'context7'],
};
const GATES = new Set(['scout-block']);
const pack = (extra = {}) => ({ why: 'because', detect: { files: ['x.json'] }, ...extra });

describe('findPackIssues', () => {
  it('passes a table whose names all exist once', () => {
    const table = { packs: {
      jira: pack({ hooks: ['jira-auto-fetch'] }),
      design: pack({ hooks: ['design-conformance'], skills: ['design-tokens'], mcpServers: ['figma'], detect: { packs: ['jira'] } }),
    } };
    expect(findPackIssues(table, POP, GATES)).toEqual([]);
  });

  it('reports a name that is not on disk (stale)', () => {
    expect(findPackIssues({ packs: { a: pack({ skills: ['ghost'] }) } }, POP, GATES))
      .toEqual([expect.stringMatching(/^a: skills "ghost" does not exist/)]);
  });

  it('reports a component listed in two packs', () => {
    const issues = findPackIssues({ packs: { a: pack({ agents: ['mobile'] }), b: pack({ agents: ['mobile'] }) } }, POP, GATES);
    expect(issues).toEqual([expect.stringMatching(/agents "mobile" is in more than one pack: a, b/)]);
  });

  it('keeps security gates and minimal-profile hooks in core', () => {
    expect(findPackIssues({ packs: { a: pack({ hooks: ['scout-block'] }) } }, POP, GATES))
      .toEqual([expect.stringMatching(/^a: hooks "scout-block" .*core/)]);
  });

  it('rejects a pack named core, an unknown kind, no why, no members, no detect rule, unknown detect.packs', () => {
    const issues = findPackIssues({ packs: {
      core: pack({ skills: ['git'] }),
      b: pack({ widgets: ['x'], skills: ['design-tokens'] }),
      c: { detect: { files: ['y'] }, agents: ['lead'] },
      d: pack(),
      e: { why: 'w', detect: {}, commands: ['run'] },
      f: pack({ mcpServers: ['context7'], detect: { packs: ['nope'] } }),
    } }, POP, GATES);
    expect(issues).toEqual([
      expect.stringMatching(/^core: .*reserved/),
      expect.stringMatching(/^b: unknown key "widgets"/),
      expect.stringMatching(/^c: why/),
      expect.stringMatching(/^d: lists no component/),
      expect.stringMatching(/^e: detect has no rule/),
      expect.stringMatching(/^f: detect.packs "nope"/),
    ]);
  });
});

describe('the shipped plugin', () => {
  it('passes the validator', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf-8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/core/);
  });
});
