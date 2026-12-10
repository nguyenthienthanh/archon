/**
 * dispatch.cjs — runs several hook scripts in one node process.
 *
 * The behaviours locked down here are the ones that silently break hooks
 * rather than crash them, so they would not show up as a failed run.
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DISPATCH = path.join(
  __dirname,
  "..",
  "..",
  "archon-os",
  "hooks",
  "dispatch.cjs",
);

let fixtureDir;

/** Write a fixture hook and return its dispatch spec name. */
function hook(name, body) {
  fs.writeFileSync(
    path.join(fixtureDir, `${name}.cjs`),
    `'use strict';\nfunction main() {\n${body}\n}\nif (require.main === module) main();\nelse module.exports = { main };\n`,
  );
  return name;
}

function run(specs, { stdin = "{}", env = {} } = {}) {
  const res = spawnSync(process.execPath, [DISPATCH, ...specs], {
    input: stdin,
    encoding: "utf-8",
    env: { ...process.env, ARCHON_DISPATCH_HOOK_DIR: fixtureDir, ...env },
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeEach(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-dispatch-"));
});

afterEach(() => {
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

describe("exit semantics", () => {
  it("propagates a blocking exit even when the hook swallows it in its own catch", () => {
    // Real hooks wrap their body in `try { … } catch (e) { log(e); exit(0) }`.
    // Before the first-exit-wins latch, that catch absorbed the dispatcher's
    // unwind sentinel and reported success — disarming every blocking hook.
    const h = hook(
      "swallower",
      `  try {
    console.error('BLOCKED');
    process.exit(2);
  } catch (e) {
    console.error('swallowed: ' + e.message);
    process.exit(0);
  }`,
    );
    const { code, stderr } = run([h]);
    expect(code).toBe(2);
    expect(stderr).toContain("BLOCKED");
  });

  it("does not emit the swallowed-sentinel noise as hook output", () => {
    const h = hook(
      "noisy",
      `  try { process.exit(2); } catch (e) { console.error('LEAKED ' + e.message); process.exit(0); }`,
    );
    expect(run([h]).stderr).not.toContain("LEAKED");
  });

  it("stops the chain at the first blocking exit 2", () => {
    const a = hook("blocker", `  process.exit(2);`);
    const b = hook("after", `  console.log('SHOULD-NOT-RUN');`);
    const { code, stdout } = run([a, b]);
    expect(code).toBe(2);
    expect(stdout).not.toContain("SHOULD-NOT-RUN");
  });

  it("keeps running after a warn-only exit 1 and reports 1 for the chain", () => {
    // Claude Code's contract: only exit 2 blocks; exit 1 is a non-blocking
    // warning. scope-drift/security-scan/design-conformance all exit 1 on
    // ordinary findings — that must not cancel their sibling hooks.
    const warn = hook("warner", `  console.error('WARNED');\n  process.exit(1);`);
    const after = hook("after-warn", `  console.log('STILL-RAN');`);
    const { code, stdout, stderr } = run([warn, after]);
    expect(code).toBe(1);
    expect(stdout).toContain("STILL-RAN");
    expect(stderr).toContain("WARNED");
  });

  it("a later exit 2 still blocks even after an earlier warn", () => {
    const warn = hook("warn-first", `  process.exit(1);`);
    const block = hook("block-second", `  console.error('BLOCKED');\n  process.exit(2);`);
    const { code, stderr } = run([warn, block]);
    expect(code).toBe(2);
    expect(stderr).toContain("BLOCKED");
  });

  it("runs the whole chain when every hook allows", () => {
    const a = hook("one", `  console.log('A');`);
    const b = hook("two", `  console.log('B');`);
    const { code, stdout } = run([a, b]);
    expect(code).toBe(0);
    expect(stdout).toBe("A\nB\n");
  });

  it("keeps going when a hook throws, matching each hook's own catch-all", () => {
    const bad = hook("thrower", `  throw new Error('boom');`);
    const good = hook("survivor", `  console.log('STILL-RAN');`);
    const { code, stdout } = run([bad, good]);
    expect(code).toBe(0);
    expect(stdout).toContain("STILL-RAN");
  });

  it("skips a spec whose file does not exist", () => {
    const good = hook("present", `  console.log('OK');`);
    const { code, stdout } = run(["no-such-hook", good]);
    expect(code).toBe(0);
    expect(stdout).toContain("OK");
  });
});

describe("stdin replay", () => {
  // fd 0 drains on first read, so every hook after the first would see an
  // empty payload without the replay.
  const payload = JSON.stringify({ prompt: "HELLO", tool_name: "Read" });

  it("gives the same payload to every hook in the chain", () => {
    const body = `  const raw = require('fs').readFileSync(0, 'utf-8');
  console.log(JSON.parse(raw).prompt);`;
    const a = hook("reader-a", body);
    const b = hook("reader-b", body);
    expect(run([a, b], { stdin: payload }).stdout).toBe("HELLO\nHELLO\n");
  });

  it("serves readers going through lib/safe-stdin", () => {
    const lib = path.join(
      __dirname,
      "..",
      "..",
      "archon-os",
      "hooks",
      "lib",
      "safe-stdin.cjs",
    );
    const h = hook(
      "lib-reader",
      `  const { readStdinSafely } = require(${JSON.stringify(lib)});
  console.log(JSON.parse(readStdinSafely()).prompt);`,
    );
    expect(run([h], { stdin: payload }).stdout).toBe("HELLO\n");
  });

  it("tolerates an empty or malformed payload", () => {
    const h = hook("tolerant", `  console.log('RAN');`);
    expect(run([h], { stdin: "" }).code).toBe(0);
    expect(run([h], { stdin: "{not json" }).code).toBe(0);
  });
});

describe("spec parsing", () => {
  it("applies per-script env from the name+KEY=VAL form", () => {
    const h = hook(
      "env-reader",
      `  console.log(process.env.CLAUDE_HOOK_PHASE || 'unset');`,
    );
    expect(run([`${h}+CLAUDE_HOOK_PHASE=pre`]).stdout).toBe("pre\n");
  });

  it("scopes that env to the one script that declared it", () => {
    const a = hook(
      "env-a",
      `  console.log('a=' + (process.env.ARCHON_TEST_VAR || 'unset'));`,
    );
    const b = hook(
      "env-b",
      `  console.log('b=' + (process.env.ARCHON_TEST_VAR || 'unset'));`,
    );
    expect(run([`${a}+ARCHON_TEST_VAR=x`, b]).stdout).toBe("a=x\nb=unset\n");
  });

  it("routes stderr to stdout for the > form, reproducing the old 2>&1", () => {
    const h = hook("merger", `  console.error('TO-STDOUT');`);
    const merged = run([`>${h}`]);
    expect(merged.stdout).toContain("TO-STDOUT");
    expect(merged.stderr).not.toContain("TO-STDOUT");
  });

  it("leaves stderr alone without the > form", () => {
    const h = hook("plain", `  console.error('TO-STDERR');`);
    const plain = run([h]);
    expect(plain.stderr).toContain("TO-STDERR");
    expect(plain.stdout).not.toContain("TO-STDERR");
  });
});

describe("async hooks", () => {
  it("still completes async work a hook left behind", () => {
    // The next hook starts as soon as the previous one's synchronous part is
    // done; the leftover work drains before the process exits, the same
    // lifetime it had when the hook owned its own process.
    const slow = hook(
      "slow",
      `  setTimeout(() => { console.log('SLOW-DONE'); process.exit(0); }, 150);`,
    );
    const next = hook("next", `  console.log('NEXT');`);
    expect(run([slow, next]).stdout).toBe("NEXT\nSLOW-DONE\n");
  });

  it("does not stall on a hook that never calls process.exit", () => {
    // Six real hooks never exit — prompt-reminder runs on every prompt. Any
    // per-hook wait cost the full timeout on each of them.
    const quiet = hook("quiet", `  console.log('QUIET');`);
    const started = Date.now();
    expect(run([quiet, quiet, quiet]).stdout).toBe("QUIET\nQUIET\nQUIET\n");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("does not let a late exit from a finished hook kill the chain", () => {
    // Per-hook restoration of the real process.exit meant a stray timer from
    // an earlier hook terminated the process mid-chain.
    const straggler = hook(
      "straggler",
      `  setTimeout(() => process.exit(0), 60);\n  process.exit(0);`,
    );
    const later = hook(
      "later",
      `  setTimeout(() => { console.log('LATER'); process.exit(0); }, 120);`,
    );
    const { code, stdout } = run([straggler, later]);
    expect(code).toBe(0);
    expect(stdout).toContain("LATER");
  });

  it("bounds a hook that never settles instead of hanging the tool call", () => {
    const leaky = hook("leaky", `  setInterval(() => {}, 20);`);
    const after = hook("after-leaky", `  console.log('REACHED');`);
    const { code, stdout } = run([leaky, after], {
      env: { ARCHON_DISPATCH_TIMEOUT_MS: "200" },
    });
    expect(code).toBe(0);
    expect(stdout).toContain("REACHED");
  });
});

describe("safety net", () => {
  it("ARCHON_DISPATCH_DISABLED=1 spawns per script and yields the same exit code", () => {
    const a = hook(
      "sn-block",
      `  console.error('BLOCKED');\n  process.exit(2);`,
    );
    const b = hook("sn-after", `  console.log('SHOULD-NOT-RUN');`);
    const forked = run([a, b], { env: { ARCHON_DISPATCH_DISABLED: "1" } });
    expect(forked.code).toBe(2);
    expect(forked.stdout).not.toContain("SHOULD-NOT-RUN");
    expect(forked.code).toBe(run([a, b]).code);
  });

  it("ARCHON_DISPATCH_DISABLED=1 matches warn-continue semantics too", () => {
    const warn = hook("sn-warn", `  process.exit(1);`);
    const after = hook("sn-after-warn", `  console.log('RAN-AFTER-WARN');`);
    const forked = run([warn, after], { env: { ARCHON_DISPATCH_DISABLED: "1" } });
    expect(forked.code).toBe(1);
    expect(forked.stdout).toContain("RAN-AFTER-WARN");
    const inproc = run([warn, after]);
    expect(forked.code).toBe(inproc.code);
  });

  it("exits 0 when handed no specs", () => {
    expect(run([]).code).toBe(0);
  });

  it("ARCHON_DISPATCH_DISABLED=1 honours matchers, argv and the single-document rule", () => {
    const text = hook("sn-text", `  console.log('plain ' + process.argv.slice(2).join(' '));`);
    const json = hook("sn-json", `  console.log(JSON.stringify({ systemMessage: 'note' }));`);
    const skipped = hook("sn-skipped", `  console.log('SHOULD-NOT-RUN');`);
    const { code, stdout } = run([`${text}+--flag`, json, `${skipped}+@Bash`], {
      stdin: JSON.stringify({ hook_event_name: "SessionStart", tool_name: "Read" }),
      env: { ARCHON_DISPATCH_DISABLED: "1" },
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      systemMessage: "note",
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "plain --flag" },
    });
  });
});

// ---------------------------------------------------------------------------
// What lets ONE hooks.json entry replace several: per-spec matchers, argv,
// built-ins, background specs — and one parseable stdout for the lot.
// ---------------------------------------------------------------------------

const tool = (name) => ({ stdin: JSON.stringify({ tool_name: name }) });

describe("@matcher — the chain filters by tool itself", () => {
  it("runs a spec only for the tools its matcher selects", () => {
    const always = hook("m-always", `  console.log('always');`);
    const bashOnly = hook("m-bash", `  console.log('bash-only');`);
    const writes = hook("m-writes", `  console.log('writes');`);
    const specs = [always, `${bashOnly}+@Bash`, `${writes}+@Write|Edit`];
    expect(run(specs, tool("Bash")).stdout).toBe("always\nbash-only\n");
    expect(run(specs, tool("Edit")).stdout).toBe("always\nwrites\n");
    expect(run(specs, tool("Read")).stdout).toBe("always\n");
  });

  it("anchors the match and accepts a regex, like a hooks.json matcher", () => {
    const h = hook("m-mcp", `  console.log('mcp');`);
    expect(run([`${h}+@mcp__.*`], tool("mcp__github__search")).stdout).toBe("mcp\n");
    expect(run([`${h}+@mcp__.*`], tool("not_mcp__x")).stdout).toBe("");
    expect(run([`${h}+@Edit`], tool("MultiEdit")).stdout).toBe("");
  });

  it("skips a matched spec when the payload names no tool", () => {
    const h = hook("m-notool", `  console.log('RAN');`);
    expect(run([`${h}+@Bash`], { stdin: "{}" }).stdout).toBe("");
    expect(run([`${h}+@Bash`], { stdin: "" }).stdout).toBe("");
  });

  it("combines with env and the > form in one spec", () => {
    const h = hook("m-combo", `  console.error(process.env.PHASE + ':' + process.argv.slice(2).join(' '));`);
    const r = run([`>${h}+PHASE=post,@Edit,--post-tool-use`], tool("Edit"));
    expect(r.stdout).toBe("post:--post-tool-use\n");
    expect(r.stderr).toBe("");
  });

  it("a blocking hook still blocks, and a skipped one cannot", () => {
    const gate = hook("m-gate", `  console.error('NO');\n  process.exit(2);`);
    expect(run([`${gate}+@Bash`], tool("Bash")).code).toBe(2);
    expect(run([`${gate}+@Bash`], tool("Read")).code).toBe(0);
  });
});

describe("argv", () => {
  it("gives each script the argv it would have had on its own", () => {
    const h = hook("argv-reader", `  console.log(JSON.stringify(process.argv.slice(2)));`);
    expect(run([`${h}+--resume`, h, `${h}+--a,--b`]).stdout).toBe('["--resume"]\n[]\n["--a","--b"]\n');
  });

  it("points argv[1] at the script, not at the dispatcher", () => {
    const h = hook("argv-self", `  console.log(require('path').basename(process.argv[1]));`);
    expect(run([h]).stdout).toBe("argv-self.cjs\n");
  });
});

describe("one stdout, several hooks", () => {
  const plain = () => hook("o-plain", `  console.log('Session startup.');`);
  const notice = () => hook("o-notice", `  console.log(JSON.stringify({ systemMessage: 'Updated to v2' }));`);
  const context = (name, text) =>
    hook(name, `  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ${JSON.stringify(text)} } }));`);
  const event = (name) => ({ stdin: JSON.stringify({ hook_event_name: name }) });

  it("writes plain-text hooks back byte for byte", () => {
    const a = hook("o-a", `  process.stdout.write('one');`);
    const b = hook("o-b", `  console.log('two');`);
    expect(run([a, b], event("SessionStart")).stdout).toBe("onetwo\n");
  });

  it("writes a lone JSON hook back byte for byte", () => {
    const quiet = hook("o-quiet", `  /* says nothing */`);
    expect(run([quiet, notice()], event("SessionStart")).stdout).toBe('{"systemMessage":"Updated to v2"}\n');
  });

  it("text + JSON on SessionStart becomes one object, text as context", () => {
    // session-start prints text and changelog-notify prints JSON in the same
    // chain; concatenated, the JSON was unparseable and its message lost.
    const { stdout } = run([plain(), notice()], event("SessionStart"));
    expect(JSON.parse(stdout)).toEqual({
      systemMessage: "Updated to v2",
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Session startup." },
    });
  });

  it("joins additionalContext from several hooks, in the order they spoke", () => {
    const { stdout } = run([context("o-c1", "Think deeply."), context("o-c2", "TDD: tests first")], event("UserPromptSubmit"));
    expect(JSON.parse(stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Think deeply.\nTDD: tests first" },
    });
  });

  it("keeps plain text out of the model's context on events that never showed it", () => {
    const { stdout, stderr } = run([plain(), notice()], event("PostToolUse"));
    expect(JSON.parse(stdout)).toEqual({ systemMessage: "Updated to v2" });
    expect(stderr).toBe("Session startup.\n");
  });

  it("first hook wins a key two hooks both set", () => {
    const deny = hook("o-deny", `  console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));`);
    const allow = hook("o-allow", `  console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }));`);
    const { stdout } = run([deny, allow], event("PreToolUse"));
    expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("drops what a hook prints after it called process.exit", () => {
    // session-start's catch-all logged "SessionStart hook error: hook exit 0"
    // on every start: the catch caught the unwind sentinel, after an await,
    // when the per-hook stderr filter was already gone.
    const h = hook(
      "o-late",
      `  (async () => {
    try {
      await null;
      console.log('real output');
      process.exit(0);
    } catch (e) {
      console.error('hook error: ' + e.message);
      console.log('should not appear');
    }
  })();`,
    );
    const r = run([h]);
    expect(r.stdout).toBe("real output\n");
    expect(r.stderr).toBe("");
  });
});

describe("the SessionStart chain as registered in hooks.json", () => {
  it("does not report the dispatcher's own exit sentinel as a hook error", () => {
    const hooksJson = require("../../archon-os/hooks/hooks.json");
    const chain = hooksJson.hooks.SessionStart[0].hooks.find(
      (h) => !h.async && h.command.includes("'>session-start'"),
    );
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "af-dispatch-ss-"));
    try {
      fs.writeFileSync(path.join(project, "package.json"), '{"name":"x"}');
      const res = spawnSync("bash", ["-c", chain.command], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: project }),
        encoding: "utf-8",
        env: {
          PATH: process.env.PATH,
          HOME: project,
          CLAUDE_PLUGIN_ROOT: path.join(__dirname, "..", "..", "archon-os"),
          CLAUDE_PROJECT_DIR: project,
        },
        timeout: 60000,
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Session startup.");
      // Was: "SessionStart hook error: hook exit 0", on every session start.
      expect(res.stderr).not.toMatch(/hook exit|hook error/);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  }, 70000);
});

// The hooks folded into the blocking PreToolUse chain used to be hooks.json
// commands of their own. Same verdicts, same stderr, from one process.
describe("the blocking PreToolUse chain as registered in hooks.json", () => {
  const hooksJson = require("../../archon-os/hooks/hooks.json");
  let project;
  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "af-dispatch-pre-")));
    fs.mkdirSync(path.join(project, "src"));
    fs.writeFileSync(path.join(project, "src", "a.js"), "const a = 1;\n");
  });
  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  function pre(toolName, toolInput) {
    const { matcherSelects } = require(DISPATCH);
    const blocking = hooksJson.hooks.PreToolUse
      .filter((g) => matcherSelects(g.matcher, toolName))
      .flatMap((g) => g.hooks)
      .filter((h) => !h.async);
    expect(blocking).toHaveLength(1);
    const res = spawnSync("bash", ["-c", blocking[0].command], {
      cwd: project,
      input: JSON.stringify({ session_id: "t", hook_event_name: "PreToolUse", cwd: project, tool_name: toolName, tool_input: toolInput }),
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH,
        HOME: project,
        CLAUDE_PLUGIN_ROOT: path.join(__dirname, "..", "..", "archon-os"),
        CLAUDE_PROJECT_DIR: project,
        // strict runs every member, the opt-in project reminder included.
        ARCHON_HOOK_PROFILE: "strict",
      },
      timeout: 30000,
    });
    return { code: res.status, stderr: res.stderr };
  }
  const file = (rel) => path.join(project, rel);

  it("lets a plain Read through without a word", () => {
    expect(pre("Read", { file_path: file("src/a.js") })).toEqual({ code: 0, stderr: "" });
  });

  it("commit-attribution: warns (exit 1) on a commit without a trailer, on Bash only", () => {
    const r = pre("Bash", { command: 'git commit -m "feat: x"' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Missing AI attribution");
    expect(pre("Bash", { command: "ls" })).toEqual({ code: 0, stderr: "" });
  });

  it("security-critical-warn + project reminder: speak on Write|Edit, exit 0", () => {
    const r = pre("Edit", { file_path: file(".env"), old_string: "A=1", new_string: "A=2" });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("🔴 [CRITICAL] This file likely contains secrets.");
    expect(r.stderr).toContain("   File: .env");
    expect(r.stderr).toContain("Run /project init");
  });

  it("neither speaks on a tool it was not registered for", () => {
    const r = pre("Read", { file_path: file(".env") });
    expect(r.stderr).not.toContain("CRITICAL");
    expect(r.stderr).not.toContain("/project init");
  });

  it("a blocking member still blocks the tool call", () => {
    const key = `AK${"IA"}${"Z".repeat(16)}`;
    const r = pre("Write", { file_path: file("src/k.js"), content: `const k = "${key}";` });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("[preflight] BLOCKED");
  });
});

describe("built-ins", () => {
  let project;
  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "af-dispatch-proj-"));
  });
  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });
  const inProject = (specs, name) =>
    // project-context-reminder is strict-only (hooks/hook-profiles.json).
    run(specs, { stdin: JSON.stringify({ tool_name: name }), env: { ARCHON_PROJECT_ROOT: project, ARCHON_HOOK_PROFILE: "strict" } });

  it(":project-context-reminder names the command that exists", () => {
    const r = inProject([":project-context-reminder+@Write|Edit"], "Write");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("💡 Reminder: Run /project init to create project context before generating code\n");
  });

  it(":project-context-reminder is silent once a project context exists", () => {
    const dir = path.join(project, ".claude", "project-contexts", "demo");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "project-config.yaml"), "name: demo\n");
    expect(inProject([":project-context-reminder+@Write|Edit"], "Edit").stderr).toBe("");
  });

  it(":project-context-reminder stays out of tools it is not matched to", () => {
    expect(inProject([":project-context-reminder+@Write|Edit"], "Read").stderr).toBe("");
  });

  it("ignores a built-in that does not exist", () => {
    const h = hook("b-after", `  console.log('AFTER');`);
    expect(run([":no-such-builtin", h]).stdout).toBe("AFTER\n");
  });
});

describe(":learning — the learning modules, in this process", () => {
  const { runLearning, learningRunners } = require(DISPATCH);

  it("hands every runner the same raw input object", async () => {
    const seen = [];
    const input = { tool_name: "Write", tool_input: { file_path: "/x.js" }, source: "assistant" };
    const failed = await runLearning(input, [
      { name: "a", run: (i) => { seen.push(["a", i]); } },
      { name: "b", run: (i) => { seen.push(["b", i]); } },
    ]);
    expect(failed).toEqual([]);
    expect(seen.map((s) => s[0])).toEqual(["a", "b"]);
    // Same reference — no whitelist or copy that would drop `source`.
    expect(seen[0][1]).toBe(input);
    expect(seen[1][1]).toBe(input);
  });

  it("isolates a throwing runner — later runners still run", async () => {
    const order = [];
    const failed = await runLearning({}, [
      { name: "boom", run: () => { order.push("boom"); throw new Error("kaboom"); } },
      { name: "ok", run: () => { order.push("ok"); } },
    ]);
    expect(order).toEqual(["boom", "ok"]);
    expect(failed).toEqual(["boom"]);
  });

  it("awaits async runners in order and collects async rejections", async () => {
    const order = [];
    const failed = await runLearning({}, [
      { name: "slow-fail", run: async () => { await Promise.resolve(); order.push("slow-fail"); throw new Error("async"); } },
      { name: "slow-ok", run: async () => { await Promise.resolve(); order.push("slow-ok"); } },
    ]);
    expect(order).toEqual(["slow-fail", "slow-ok"]);
    expect(failed).toEqual(["slow-fail"]);
  });

  it("never throws on a malformed runner entry", async () => {
    expect(await runLearning({}, [{ name: "bad" /* no run fn */ }])).toEqual(["bad"]);
  });

  it("runs feedback-capture then smart-learn by default, each exposing run()", () => {
    expect(learningRunners().map((r) => r.name)).toEqual(["feedback-capture", "smart-learn"]);
    expect(typeof require("../../archon-os/hooks/feedback-capture.cjs").run).toBe("function");
    expect(typeof require("../../archon-os/hooks/smart-learn.cjs").run).toBe("function");
  });

  it("appends the reflection queue only when ARCHON_REFLECTION_QUEUE is on", () => {
    const saved = process.env.ARCHON_REFLECTION_QUEUE;
    try {
      process.env.ARCHON_REFLECTION_QUEUE = "true";
      expect(learningRunners().map((r) => r.name)).toEqual(["feedback-capture", "smart-learn", "reflection-queue"]);
    } finally {
      if (saved === undefined) delete process.env.ARCHON_REFLECTION_QUEUE;
      else process.env.ARCHON_REFLECTION_QUEUE = saved;
    }
  });
});

describe("& — background specs", () => {
  let project;
  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "af-dispatch-bg-"));
  });
  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  const marker = () => path.join(project, "ran.txt");
  /** A hook that takes 400 ms, then records the payload it was given. */
  const slowWriter = () =>
    hook(
      "bg-slow",
      `  const fs = require('fs');
  const raw = fs.readFileSync(0, 'utf-8');
  setTimeout(() => fs.writeFileSync(process.env.BG_MARKER, raw), 400);`,
    );
  const runBg = (specs) => {
    const started = Date.now();
    const res = spawnSync(process.execPath, [DISPATCH, ...specs], {
      cwd: project,
      input: JSON.stringify({ tool_name: "Bash" }),
      encoding: "utf-8",
      env: { ...process.env, ARCHON_DISPATCH_HOOK_DIR: fixtureDir, BG_MARKER: marker() },
    });
    return { code: res.status, stdout: res.stdout, ms: Date.now() - started };
  };
  const waitFor = async (file, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !fs.existsSync(file)) await new Promise((r) => setTimeout(r, 25));
    return fs.existsSync(file);
  };

  it("does not wait for a background spec, and it still runs with the payload", async () => {
    const next = hook("bg-next", `  console.log('NEXT');`);
    const r = runBg([`${slowWriter()}+&`, next]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("NEXT\n");
    // The chain was back before the background work finished …
    expect(fs.existsSync(marker())).toBe(false);
    // … and the work finished anyway, with the same stdin.
    expect(await waitFor(marker())).toBe(true);
    expect(JSON.parse(fs.readFileSync(marker(), "utf-8"))).toEqual({ tool_name: "Bash" });
  });

  it("a background spec cannot block the chain, whatever it exits with", () => {
    const bad = hook("bg-bad", `  process.exit(2);`);
    expect(runBg([`${bad}+&`]).code).toBe(0);
  });

  it("?plan-active starts nothing when there is no active plan", async () => {
    runBg([`${slowWriter()}+&,?plan-active`]);
    expect(await waitFor(marker(), 900)).toBe(false);
  });

  it("?plan-active starts the spec when .claude/plans/active.json exists", async () => {
    fs.mkdirSync(path.join(project, ".claude", "plans"), { recursive: true });
    fs.writeFileSync(path.join(project, ".claude", "plans", "active.json"), "{}");
    runBg([`${slowWriter()}+&,?plan-active`]);
    expect(await waitFor(marker())).toBe(true);
  });

  it("an unknown guard never silences a hook", () => {
    const h = hook("bg-guarded", `  console.log('RAN');`);
    expect(runBg([`${h}+?no-such-guard`]).stdout).toBe("RAN\n");
  });
});
