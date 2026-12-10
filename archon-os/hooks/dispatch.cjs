#!/usr/bin/env node

/**
 * dispatch.cjs — run several hook scripts inside ONE node process.
 *
 * WHY THIS EXISTS
 * ---------------
 * hooks.json used to register one `node <script>.cjs` command per hook. Every
 * one of them pays ~90 ms of interpreter boot before its 0–10 ms of logic, on
 * every tool call, in every session and every parallel subagent. Folding N
 * scripts into one process removes (N-1) boots, so each event should cost at
 * most ONE blocking process and ONE async process. scripts/perf/hook-bench.cjs
 * measures it; the `hook-fanout` jest suite keeps it from creeping back.
 *
 * HOW IT WORKS
 * ------------
 * Every hook script in this directory ends with the standard
 * `if (require.main === module) main()` guard and reads its payload through
 * lib/safe-stdin.cjs. So we can:
 *   1. read fd 0 once, into RAW;
 *   2. seed the require cache with a safe-stdin whose readStdinSafely()
 *      replays RAW (fd 0 is drained after the first read — replaying is the
 *      whole trick), and patch fs.readFileSync(0) for the scripts that bypass
 *      the lib;
 *   3. load each script with process.mainModule pointed at it and process.argv
 *      set to what it would have had on its own, so its require.main guard
 *      fires and its flags parse;
 *   4. intercept process.exit so one script exiting doesn't kill the rest.
 *
 * SPEC GRAMMAR
 * ------------
 *   [>]name[+item,item,...]
 *
 *   >            merge this script's stderr into stdout (the old `2>&1`)
 *   name         a script in this directory, or `:name` for a built-in below
 *   KEY=VAL      env for this script only
 *   @Matcher     run only when the payload's tool_name matches. Same syntax as
 *                a hooks.json matcher (`Write|Edit`, `mcp__.*`). This is what
 *                lets one hooks.json entry with a broad matcher replace several
 *                narrow ones.
 *   --flag       an argv entry for the script (`code-map-digest+--post-tool-use`)
 *   &            detached: start the script as its own background process and
 *                do not wait. For work that must not block the tool call but
 *                has to be decided on the blocking path — see ?guard.
 *   ?guard       run only if the named guard (GUARDS below) says there is work
 *
 * An item cannot contain a comma. Everything after the first `+` is items, so
 * scripts/ci/validate-hook-parity.cjs still reads the name the way it always
 * has.
 *
 * EXIT SEMANTICS
 * --------------
 * Claude Code treats exit 2 as "block the tool call" and shows stderr to the
 * model; any other non-zero exit is a non-blocking warning. We preserve both:
 * the first script to exit 2 wins, its stderr is forwarded, and remaining
 * scripts are skipped (the tool call is already dead). A warn-only exit (1)
 * does NOT cancel the rest of the chain — before dispatch each hook was its
 * own hooks.json entry and ran regardless of its siblings' codes; the first
 * warn code becomes the chain's exit code once every hook has run.
 *
 * KNOWN LIMIT: exit codes are read after each hook's *synchronous* part. A
 * hook that calls process.exit(2) from a timer or promise callback cannot
 * block or fail the chain — the code lands after the chain result is latched.
 * No shipped hook blocks asynchronously today; if one ever must, register it
 * as its own hooks.json entry instead of a dispatch spec.
 *
 * ONE STDOUT, SEVERAL HOOKS
 * -------------------------
 * Claude Code parses a hook's stdout as JSON when it is a single JSON object,
 * and otherwise treats it as plain text. Hooks that each owned a stdout now
 * share one, and "plain text, then a JSON object" is neither: the JSON was
 * delivered as garbage text and its systemMessage / additionalContext lost
 * (session-start prints text, changelog-notify prints JSON — same chain).
 *
 * So stdout is collected per hook and written once, at the end:
 *   - nothing structured, or a single hook spoke → written back byte for byte;
 *   - otherwise → ONE JSON object: systemMessage and
 *     hookSpecificOutput.additionalContext are concatenated in the order the
 *     hooks spoke, other keys are first-wins, and plain text becomes
 *     additionalContext on the events where Claude Code reads plain stdout as
 *     context (SessionStart, UserPromptSubmit) and goes to stderr elsewhere.
 *
 * Claude Code caps each hook's output at 10,000 characters, and that cap is now
 * shared by the chain. A hook that budgets its output against the whole cap
 * (compact-handoff --resume, code-map-digest --session-start) must stay its own
 * hooks.json entry.
 *
 * Output written after a hook called process.exit is dropped: on its own the
 * hook would have been gone by then. That is what silences the
 * "hook error: hook exit 0" line a hook's catch-all logs when it catches the
 * unwind sentinel.
 *
 * WAITING FOR ASYNC WORK
 * ----------------------
 * We do not wait between hooks, and the process is never force-exited on the
 * happy path. Each hook's synchronous part runs to completion, then the next
 * starts; whatever async work a hook left behind drains on the shared event
 * loop and the process exits naturally once it is done — the same lifetime the
 * hook had when it owned its own process.
 *
 * Waiting per hook was tried and removed. Not every hook calls process.exit
 * (prompt-reminder is one, and it runs on every UserPromptSubmit), so there is
 * no completion signal to wait for and any bounded wait cost the full timeout
 * on every prompt. Watching live handles instead does not work either: a timer
 * left behind by an earlier hook sits in the next hook's baseline, so when that
 * straggler fires the next hook looks finished and gets cut short.
 *
 * SAFETY
 * ------
 * Blast radius is every tool call in every session, so:
 *   - one hook throwing, or exiting, never stops the hooks after it;
 *   - each hook keeps its own disable switch (ARCHON_*_DISABLED) — the hook
 *     reads it itself, exactly as before;
 *   - ARCHON_DISPATCH_DISABLED=1 falls back to spawning each script as before;
 *   - a dispatcher-level crash falls back to spawning, but only if no hook has
 *     run yet — re-running hooks would repeat their side effects;
 *   - an unref'd watchdog (ARCHON_DISPATCH_TIMEOUT_MS, default 5000) force-exits if
 *     a hook leaks a live handle, so a leak cannot wedge the user's tool call;
 *   - a second one (lib/safe-stdin.cjs installHookWatchdog) exits 0 when the
 *     process that started us dies, or at ARCHON_HOOK_DEADLINE_MS;
 *   - stdin is read once, capped at 1 MB (ARCHON_HOOK_INPUT_MAX_BYTES): over
 *     it, the chain exits 0 silently — unless it holds an enabled fail-closed
 *     gate ("failClosed" in hook-profiles.json), in which case the call is
 *     blocked (exit 2, reason on stderr): a gate that could not read the input
 *     never waves it through.
 *
 * WHICH HOOKS RUN
 * ---------------
 * Every spec is checked against lib/hook-flags.cjs before anything else:
 * ARCHON_HOOK_PROFILE (minimal | standard | strict, table in
 * hooks/hook-profiles.json) and ARCHON_DISABLED_HOOKS. The id is the spec name
 * (`:learning` → `learning`). Hooks hooks.json launches on their own go through
 * lib/run-hook.cjs, which asks the same function.
 *
 * USAGE (from hooks.json)
 *   node dispatch.cjs scout-block pre-flight-validate 'commit-attribution+@Bash'
 *   node dispatch.cjs '>tool-call-tracer+CLAUDE_HOOK_PHASE=pre' scope-drift
 */

"use strict";

// Mirrors legacy AF_* / AURA_FROG_* variables onto their ARCHON_* names.
require("./lib/env-compat.cjs");

const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { loadAsMain } = require("./lib/run-hook.cjs");
const { isHookEnabled, hookIdOf } = require("./lib/hook-flags.cjs");
// safe-stdin is required for real here, before seedStdin swaps the cached copy
// the hooks see. Nothing that captures it (hook-runtime) may load before that.
const { readFdBounded, exitOversized, installHookWatchdog } = require("./lib/safe-stdin.cjs");
const { AsyncLocalStorage } = require("node:async_hooks");

// Captured before anything patches process.exit.
const REAL_EXIT = process.exit.bind(process);

// Tags every async continuation a hook schedules with that hook's state, so a
// process.exit — or a line of output — from a stray timer is attributed to the
// hook that armed it rather than to whichever hook is running when it lands.
const hookContext = new AsyncLocalStorage();

// Overridable so tests can point at fixture hooks instead of the real ones.
const HOOK_DIR = process.env.ARCHON_DISPATCH_HOOK_DIR || __dirname;
const TIMEOUT_MS = Number(process.env.ARCHON_DISPATCH_TIMEOUT_MS || 5000);

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

/** Parse a spec (grammar in the header) into a plain description. */
function parseSpec(rawSpec) {
  const mergeStderr = rawSpec.startsWith(">");
  const body = mergeStderr ? rawSpec.slice(1) : rawSpec;
  const plus = body.indexOf("+");
  const name = plus === -1 ? body : body.slice(0, plus);
  const spec = { name, mergeStderr, env: {}, argv: [], matcher: null, guard: null, detached: false };

  for (const item of plus === -1 ? [] : body.slice(plus + 1).split(",")) {
    if (item === "&") spec.detached = true;
    else if (item.startsWith("@")) spec.matcher = item.slice(1);
    else if (item.startsWith("?")) spec.guard = item.slice(1);
    else if (item.startsWith("-")) spec.argv.push(item);
    else {
      const eq = item.indexOf("=");
      if (eq > 0) spec.env[item.slice(0, eq)] = item.slice(eq + 1);
    }
  }

  if (name.startsWith(":")) spec.builtin = name.slice(1);
  else spec.file = path.join(HOOK_DIR, name.endsWith(".cjs") ? name : `${name}.cjs`);
  return spec;
}

/**
 * Does a matcher select this tool? Mirrors a hooks.json matcher: none, '' or
 * '*' selects everything; otherwise it is an anchored regex, which also covers
 * the plain `A|B` lists. A matcher that does not compile selects nothing.
 */
function matcherSelects(matcher, tool) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool || "");
  } catch {
    return false;
  }
}

/**
 * Cheap "is there anything to do?" answers for `?guard`. A guard exists so the
 * blocking chain can skip starting a background process in the common case; it
 * must be the same test the hook itself opens with, never a stricter one — the
 * hook still decides for itself once it runs. An unknown guard never skips.
 */
const GUARDS = {
  // pre-dispatch-conflict-check returns at once without an active plan.
  "plan-active": () =>
    fs.existsSync(path.join(require("./lib/plans-dir.cjs")(), "active.json")),
};

/** Should this spec run for this payload? */
function applies(spec, payload) {
  // Profile / disable list first: it is the cheapest test and the user's word.
  if (!isHookEnabled(hookIdOf(spec.name))) return false;
  if (!spec.builtin && !fs.existsSync(spec.file)) return false;
  if (spec.builtin && !BUILTINS[spec.builtin]) return false;
  if (!matcherSelects(spec.matcher, payload.tool_name)) return false;
  if (spec.guard && GUARDS[spec.guard]) {
    try {
      if (!GUARDS[spec.guard]()) return false;
    } catch {
      /* a broken guard must not silence the hook */
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Built-ins — chain members too small, or too entangled with the dispatcher,
// to be a script of their own.
// ---------------------------------------------------------------------------

/**
 * Before the first generated file, nudge towards `/project init`.
 *
 * This was an inline `compgen -G` in hooks.json: bash-only, relative to
 * whatever directory the hook happened to start in, and naming a command
 * (`project:init`) that no longer exists.
 */
function projectContextReminder() {
  const { findProjectRoot } = require("./lib/hook-runtime.cjs");
  const contexts = path.join(findProjectRoot(), ".claude", "project-contexts");
  let found = false;
  try {
    found = fs
      .readdirSync(contexts)
      .some((dir) => fs.existsSync(path.join(contexts, dir, "project-config.yaml")));
  } catch {
    /* no project-contexts directory at all */
  }
  if (!found) {
    process.stderr.write(
      "💡 Reminder: Run /project init to create project context before generating code\n",
    );
  }
}

function reflectionQueueEnabled() {
  const v = String(process.env.ARCHON_REFLECTION_QUEUE || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

/**
 * The PostToolUse learning modules, resolved lazily so a require() failure in
 * one cannot take the others down. Each entry is a `(input) => Promise|void`
 * that self-filters by tool.
 *
 * Lessons from the user are no longer learned per tool call: hooks/instincts.cjs
 * reads the transcript once, at SessionEnd (it replaced feedback-capture and
 * smart-learn, which used to be the first two entries here).
 */
function learningRunners() {
  const runners = [];
  // KG-2.3: opt-in only. Off by default; appended (never inserted) when
  // ARCHON_REFLECTION_QUEUE is enabled. reflection-queue never throws.
  if (reflectionQueueEnabled()) {
    runners.push({
      name: "reflection-queue",
      run: (input) => {
        const src = input && typeof input === "object" ? input : {};
        require("./lib/reflection-queue.cjs").enqueue({
          tool: src.tool_name || null,
          session_id: src.session_id || null,
          cwd: src.cwd || null,
          ts_iso: new Date().toISOString(),
        });
      },
    });
  }
  return runners;
}

/**
 * PostToolUse learning: hand the SAME parsed payload to each learning module's
 * run(), one after the other, each isolated. (This was learning-dispatch.cjs, a
 * second dispatcher with a process of its own.) Runners get the raw payload,
 * not hook-runtime's whitelisted copy, so a runner can read any field.
 *
 * Never throws. Resolves to the names of the runners that failed.
 */
async function runLearning(input, runners) {
  const list = Array.isArray(runners) ? runners : learningRunners();
  const failed = [];
  for (const r of list) {
    try {
      await r.run(input);
    } catch (err) {
      failed.push(r && r.name ? r.name : "unknown");
      try {
        process.stderr.write(`[learning] WARN: ${r && r.name} failed: ${err.message}\n`);
      } catch {
        /* swallow */
      }
    }
  }
  return failed;
}

const BUILTINS = {
  "project-context-reminder": () => projectContextReminder(),
  learning: (payload) => runLearning(payload),
};

// ---------------------------------------------------------------------------
// Running hooks
// ---------------------------------------------------------------------------

class ExitSentinel extends Error {
  /**
   * `owner` is the hook state that was current when exit() was called. A hook
   * can call exit from a timer long after its turn ended, and that sentinel
   * must not be credited to whichever hook happens to be running when it
   * lands.
   */
  constructor(code, owner) {
    super(`hook exit ${code}`);
    this.code = code === undefined ? 0 : Number(code);
    this.owner = owner;
  }
}

/**
 * Replay-able stdin. fd 0 can only be drained once, but each script expects to
 * read the full payload, so we hand every script the same buffered copy.
 */
function seedStdin(raw) {
  const libPath = require.resolve("./lib/safe-stdin.cjs");
  const real = require(libPath);

  const patched = {
    ...real,
    readStdinSafely: () => raw,
    // hook-runtime reads fd 0 through this; it was drained once, already capped.
    readFdBounded: (fd, ...rest) =>
      fd === 0 ? { text: raw, oversized: false } : real.readFdBounded(fd, ...rest),
    readPromptFromStdin: () => {
      if (!raw) return process.env.CLAUDE_USER_PROMPT || "";
      const data = real.parseStdinJson(raw);
      if (data && typeof data === "object")
        return data.prompt || data.user_prompt || "";
      return raw;
    },
    // The real watchdog force-exits the process, which under dispatch would
    // take the sibling hooks with it. Downgrade it to this hook's own exit.
    installWatchdog: (ms, code = 0) => {
      const t = setTimeout(() => process.exit(code), ms);
      if (typeof t.unref === "function") t.unref();
      return t;
    },
  };

  require.cache[libPath] = {
    id: libPath,
    filename: libPath,
    loaded: true,
    exports: patched,
    paths: [],
    children: [],
  };

  const realReadFileSync = fs.readFileSync;
  fs.readFileSync = function (target, ...rest) {
    if (target === 0 || target === "/dev/stdin") {
      const enc =
        typeof rest[0] === "string" ? rest[0] : rest[0] && rest[0].encoding;
      return enc ? raw : Buffer.from(raw);
    }
    return realReadFileSync.call(this, target, ...rest);
  };
}

/** The payload as an object, or {} when stdin was empty or not JSON. */
function parsePayload(raw) {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** Load one script with its require.main guard satisfied and its own argv. */
function loadHook(spec) {
  loadAsMain(spec.file, spec.argv);
}

/**
 * Start a script as its own background process and return without waiting.
 * Its output goes nowhere, which is what an async hook's plain-text output
 * amounts to anyway.
 */
function startDetached(spec, raw) {
  const child = spawn(process.execPath, [spec.file, ...spec.argv], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    env: { ...process.env, ...spec.env },
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(raw);
  child.unref();
}

function runInProcess(specs, raw, payload, progress) {
  // Only exit 2 blocks (Claude Code's contract); it aborts the rest of the
  // chain, matching the fact that the tool call is already dead. Any other
  // non-zero exit is a warning: forward it as the chain's exit code, but keep
  // running the remaining hooks — before dispatch, each hook was its own
  // hooks.json entry and a warn-only exit(1) never cancelled its siblings
  // (scope-drift, security-scan and design-conformance all exit 1 routinely).
  let blocked = false;
  let firstWarn = 0;

  for (const spec of specs) {
    if (blocked) break;
    if (!applies(spec, payload)) continue;

    if (spec.detached) {
      try {
        startDetached(spec, raw);
      } catch {
        /* background work is best-effort; never fail the chain over it */
      }
      continue;
    }

    const savedEnv = {};
    for (const [k, v] of Object.entries(spec.env)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }

    const state = { exited: false, code: 0, name: spec.name, mergeStderr: spec.mergeStderr };
    progress.current = state;
    progress.ran += 1;

    try {
      hookContext.run(state, () => {
        if (!spec.builtin) {
          loadHook(spec);
          return;
        }
        const pending = BUILTINS[spec.builtin](payload);
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      });
    } catch (err) {
      if (err instanceof ExitSentinel) {
        // Latched in the exit interceptor; nothing more to record.
      } else {
        // Sync crash: treat as non-blocking, same as each hook's own catch-all
        // which exits 0 rather than wedging the tool call.
        progress.stderr(`dispatch: ${spec.name} error: ${err && err.message}\n`);
      }
    }

    progress.current = null;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    if (state.code === 2) blocked = true;
    else if (state.code !== 0 && !firstWarn) firstWarn = state.code;
  }

  return blocked ? 2 : firstWarn;
}

/** Original behaviour: one child process per script. Used as the safety net. */
function runSpawned(specs, raw, payload, output) {
  let firstWarn = 0;
  for (const spec of specs) {
    if (!applies(spec, payload)) continue;
    if (spec.detached) {
      try { startDetached(spec, raw); } catch { /* best-effort */ }
      continue;
    }
    const owner = { name: spec.name };
    if (spec.builtin) {
      // No script to spawn. Built-ins are a few lines of this file; run them
      // here, isolated.
      try {
        const pending = hookContext.run(owner, () => BUILTINS[spec.builtin](payload));
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch { /* non-blocking */ }
      continue;
    }
    // NOT minimised through lib/child-env.cjs, unlike lint-autofix's linter
    // spawn. The children here are this plugin's own hooks, several of which
    // exist to use exactly the credentials that filter strips: jira-auto-fetch
    // needs JIRA_API_TOKEN, the learning hooks need SUPABASE_SECRET_KEY.
    // Stripping them would break those hooks on the spawn path only — and buy
    // nothing, since runInProcess (the default) runs the same code in this very
    // process with the full environment already.
    const res = spawnSync(process.execPath, [spec.file, ...spec.argv], {
      input: raw,
      encoding: "utf-8",
      env: { ...process.env, ...spec.env },
      // stdout is collected so the chain still answers with one document.
      stdio: ["pipe", "pipe", spec.mergeStderr ? "pipe" : "inherit"],
      timeout: TIMEOUT_MS,
    });
    if (res.stdout) output.add(owner, res.stdout);
    if (spec.mergeStderr && res.stderr) output.add(owner, res.stderr);
    // Same semantics as runInProcess: exit 2 blocks and aborts; any other
    // non-zero is a warning that must not cancel the remaining hooks.
    if (res.status === 2) return 2;
    if (res.status && !firstWarn) firstWarn = res.status;
  }
  return firstWarn;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

// Events where Claude Code adds a hook's plain stdout to the model's context.
const PLAIN_STDOUT_IS_CONTEXT = new Set(["SessionStart", "UserPromptSubmit"]);

/** `text` as a JSON object, or null if it is anything else. */
function asJsonObject(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Turn what the hooks wrote into what the chain writes. Rules in the header
 * under ONE STDOUT, SEVERAL HOOKS.
 *
 * @param {Array<{owner: object, text: string}>} chunks  in the order written
 * @param {string} eventName  hook_event_name from the payload, if any
 * @returns {{stdout: string, stderr: string}}
 */
function renderOutput(chunks, eventName) {
  const verbatim = { stdout: chunks.map((c) => c.text).join(""), stderr: "" };

  const byOwner = new Map();
  for (const c of chunks) byOwner.set(c.owner, (byOwner.get(c.owner) || "") + c.text);
  const voices = [...byOwner.values()]
    .filter((text) => text.trim())
    .map((text) => ({ text, json: asJsonObject(text) }));
  if (voices.length < 2 || !voices.some((v) => v.json)) return verbatim;

  const merged = {};
  const specific = {};
  const context = [];
  const messages = [];
  let stderr = "";
  const event =
    eventName ||
    voices.map((v) => v.json && v.json.hookSpecificOutput && v.json.hookSpecificOutput.hookEventName).find(Boolean) ||
    "";

  for (const { text, json } of voices) {
    if (!json) {
      if (PLAIN_STDOUT_IS_CONTEXT.has(event)) context.push(text.replace(/\s+$/, ""));
      else stderr += text.endsWith("\n") ? text : `${text}\n`;
      continue;
    }
    for (const [key, value] of Object.entries(json)) {
      if (key === "systemMessage") messages.push(String(value));
      else if (key === "hookSpecificOutput" && value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (k === "additionalContext") context.push(String(v));
          else if (!(k in specific)) specific[k] = v;
        }
      } else if (!(key in merged)) merged[key] = value;
    }
  }

  if (messages.length) merged.systemMessage = messages.join("\n\n");
  if (context.length) specific.additionalContext = context.join("\n");
  if (Object.keys(specific).length) {
    merged.hookSpecificOutput = { ...(event ? { hookEventName: event } : {}), ...specific };
  }
  return { stdout: `${JSON.stringify(merged)}\n`, stderr };
}

/**
 * Route process.stdout / process.stderr through the collector for the life of
 * the process. Returns the collector.
 */
function captureOutput(progress, eventName) {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  // Output from a continuation that lost its async context still belongs to
  // the chain, not to nobody.
  const stray = { name: "chain" };
  const chunks = [];
  let flushed = false;

  const text = (chunk) => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
  const ack = (rest) => {
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") process.nextTick(cb);
    return true;
  };
  const add = (owner, chunk) => {
    if (flushed) realOut(chunk);
    else chunks.push({ owner, text: text(chunk) });
  };

  process.stdout.write = (chunk, ...rest) => {
    const owner = hookContext.getStore() || progress.current || stray;
    if (!owner.exited) add(owner, chunk);
    return ack(rest);
  };
  process.stderr.write = (chunk, ...rest) => {
    const owner = hookContext.getStore() || progress.current;
    if (owner && owner.exited) return ack(rest);
    if (owner && owner.mergeStderr) {
      add(owner, chunk);
      return ack(rest);
    }
    return realErr(chunk, ...rest);
  };

  /** Write everything collected so far; `done` runs once it is handed off. */
  const flush = (done = () => {}) => {
    if (flushed) {
      done();
      return;
    }
    flushed = true;
    const out = renderOutput(chunks, eventName);
    if (out.stderr) realErr(out.stderr);
    if (out.stdout) realOut(out.stdout, () => done());
    else done();
  };

  return { add, flush, stderr: realErr };
}

/**
 * Hand the exit code to node rather than exiting outright, so the collected
 * stdout is written and any async work the hooks left behind still runs. The
 * watchdog is unref'd: it cannot hold the process open by itself, but if a hook
 * leaked a live handle it will fire and cut the process loose.
 */
function finish(code, output) {
  process.exitCode = code;
  // beforeExit fires when the event loop has drained — every hook is done.
  process.on("beforeExit", () => output.flush());
  const guard = setTimeout(() => {
    const bail = setTimeout(() => REAL_EXIT(code), 250);
    if (typeof bail.unref === "function") bail.unref();
    output.flush(() => REAL_EXIT(code));
  }, TIMEOUT_MS);
  if (typeof guard.unref === "function") guard.unref();
}

function main() {
  // Universal Passive Environment Hydration (12-Factor, zero shell eval)
  try {
    const { loadProjectEnv } = require('./lib/env-resolver.cjs');
    loadProjectEnv();
  } catch { /* non-blocking */ }

  const specs = process.argv.slice(2).filter(Boolean).map(parseSpec);
  if (specs.length === 0) REAL_EXIT(0);

  // Exits 0 (for real, past any interceptor) once the parent is gone or the
  // hard deadline passes. Distinct from TIMEOUT_MS below, which bounds the
  // drain after the chain has run.
  installHookWatchdog({ exit: REAL_EXIT });

  let raw = "";
  try {
    const st = fs.fstatSync(0);
    if (st.isFIFO() || st.isFile() || st.isSocket()) {
      const read = readFdBounded(0);
      // Over the cap: the whole chain ends here — quietly (debug log only),
      // unless a fail-closed gate is in the chain, which refuses the call.
      if (read.oversized) {
        const { isFailClosed, isHookEnabled, hookIdOf } = require("./lib/hook-flags.cjs");
        exitOversized(REAL_EXIT, specs.some((s) => {
          const id = hookIdOf(s.name);
          return s.file && isFailClosed(id) && isHookEnabled(id);
        }));
      }
      raw = read.text;
    }
  } catch {
    raw = "";
  }
  const payload = parsePayload(raw);

  const progress = { ran: 0, current: null };
  const output = captureOutput(progress, payload.hook_event_name);
  progress.stderr = output.stderr;

  if (process.env.ARCHON_DISPATCH_DISABLED === "1") {
    finish(runSpawned(specs, raw, payload, output), output);
    return;
  }

  // Installed for the life of the process, not per hook.
  //
  // First exit wins, and the sentinel is thrown only to unwind. Most hooks wrap
  // their body in `try { … } catch (e) { log(e); exit(0) }`; that catch swallows
  // the sentinel and then reports success, which would silently disarm every
  // blocking hook (scout-block's exit 2 became 0 in the differential test).
  // Latching the first code makes the swallowed path unable to overwrite it.
  //
  // Never restored, because a hook can call exit from a timer after its turn is
  // over; the real exit would terminate the process and drop the hooks still to
  // come, or stamp a stray exit code on a chain that already passed.
  process.exit = (code) => {
    const owner = hookContext.getStore() || progress.current;
    if (owner && !owner.exited) {
      owner.exited = true;
      owner.code = code === undefined ? 0 : Number(code);
    }
    throw new ExitSentinel(owner ? owner.code : 0, owner);
  };

  // A hook calling process.exit from a timer throws the sentinel into a
  // callback, where it surfaces as an uncaughtException — not a rejection — and
  // node's default is to abort with a non-zero code, which Claude Code would
  // read as "block this tool call". Both channels have to be absorbed.
  const absorb = (err) => {
    if (err instanceof ExitSentinel) return;
    const who = progress.current ? progress.current.name : "chain";
    output.stderr(`dispatch: ${who} async error: ${err && err.message}\n`);
  };
  process.on("uncaughtException", absorb);
  process.on("unhandledRejection", absorb);

  seedStdin(raw);

  let code;
  try {
    code = runInProcess(specs, raw, payload, progress);
  } catch (err) {
    if (progress.ran === 0) {
      output.stderr(`dispatch: falling back to spawn (${err && err.message})\n`);
      code = runSpawned(specs, raw, payload, output);
    } else {
      // Re-running the chain would repeat side effects the hooks that already
      // fired have committed (log writes, git edits, lint autofixes), so stop
      // here and let the tool call through rather than double-applying them.
      output.stderr(`dispatch: aborted after ${progress.ran} hook(s) (${err && err.message})\n`);
      code = 0;
    }
  }
  finish(code, output);
}

if (require.main === module) {
  main();
}

module.exports = { parseSpec, matcherSelects, renderOutput, runLearning, learningRunners };
