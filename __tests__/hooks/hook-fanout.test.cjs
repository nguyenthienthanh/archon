/**
 * Hook fan-out ratchet.
 *
 * Every command in hooks.json is a process Claude Code launches — ~90 ms of
 * node boot before the hook does anything, on every tool call, in every
 * session and subagent. Before the dispatcher an Edit launched 10 of them.
 *
 * This reads the real hooks.json, so it cannot go stale: add a command to an
 * event and the count here moves. If it fails, fold the new hook into that
 * event's dispatch chain (hooks/dispatch.cjs — see the spec grammar in its
 * header) rather than raising a number. Raise one only with a reason written
 * next to it, like the two below.
 */

'use strict';

const { SCENARIOS, commandsFor, countProcesses, loadHooksJson } =
  require('../../archon-os/scripts/perf/hook-bench.cjs');

const hooksJson = loadHooksJson();

/** Processes per representative tool call / event (PreToolUse + PostToolUse for tools). */
const BUDGET = {
  Edit: 3,         // blocking chain + phase-checkpoint (async) + PostToolUse chain (async)
  Bash: 2,         // blocking chain + PostToolUse chain (async)
  Read: 2,
  Grep: 2,
  UserPrompt: 2,   // one blocking, one async
  SessionStart: 4, // see SessionStart below
  Stop: 3,         // see Stop below
};

/**
 * Events allowed more than one blocking or one async process, and why.
 * Everything else gets at most one of each.
 */
const EXCEPTIONS = {
  // compact-handoff --resume and code-map-digest --session-start each size
  // their additionalContext against Claude Code's 10,000-character cap on ONE
  // hook's output. In a shared process they would share that cap and lose the
  // injection, so each keeps a process of its own. Once per session.
  SessionStart: { sync: 3, async: 1 },
  // context-auto-refresh reads process.stdin with 'end' + a timer and would run
  // twice under the dispatcher; until it reads through lib/safe-stdin it stays
  // standalone, and session-metrics beside it. Once per turn, not per tool.
  Stop: { sync: 1, async: 2 },
};

describe('hook fan-out', () => {
  it.each(SCENARIOS.map((sc) => [sc.id, sc]))('%s stays within its process budget', (id, sc) => {
    const count = countProcesses(hooksJson, sc.events, sc.tool);
    expect(BUDGET[id]).toBeDefined();
    expect(count.node + count.shell).toBeLessThanOrEqual(BUDGET[id]);
  });

  it('every event runs at most one blocking and one async process, for every tool', () => {
    // The tools to try come from the matchers themselves, plus an MCP tool and
    // one no matcher names.
    const tools = new Set(['', 'mcp__server__tool', 'SomeFutureTool']);
    for (const groups of Object.values(hooksJson.hooks)) {
      for (const group of groups) {
        for (const name of String(group.matcher || '').split('|')) {
          if (/^[A-Za-z]+$/.test(name)) tools.add(name);
        }
      }
    }
    expect(tools.size).toBeGreaterThan(8);

    const over = [];
    for (const event of Object.keys(hooksJson.hooks)) {
      const limit = EXCEPTIONS[event] || { sync: 1, async: 1 };
      for (const tool of tools) {
        const cmds = commandsFor(hooksJson, event, tool);
        const sync = cmds.filter((c) => !c.async).length;
        const async_ = cmds.filter((c) => c.async).length;
        if (sync > limit.sync || async_ > limit.async) over.push({ event, tool, sync, async: async_, limit });
      }
    }
    expect(over).toEqual([]);
  });

  it('launches node directly — no inline shell logic in hooks.json', () => {
    const shell = [];
    for (const [event, groups] of Object.entries(hooksJson.hooks)) {
      for (const group of groups) {
        for (const h of group.hooks) {
          // Through one of the two runners, which apply the hook profile gate
          // (scripts/ci/validate-hook-profiles.cjs checks the ids behind them).
          if (!/^node "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/(dispatch|lib\/run-hook)\.cjs"/.test(h.command)) shell.push({ event, command: h.command });
        }
      }
    }
    expect(shell).toEqual([]);
  });

  it('writes hook timeouts in seconds', () => {
    // Claude Code reads `timeout` in seconds; 5000 was meant as 5 s and was 83 min.
    for (const groups of Object.values(hooksJson.hooks)) {
      for (const group of groups) {
        for (const h of group.hooks) {
          if (h.timeout !== undefined) expect(h.timeout).toBeLessThanOrEqual(120);
        }
      }
    }
  });
});
