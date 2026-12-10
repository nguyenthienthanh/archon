#!/usr/bin/env node
/**
 * verify-claim.cjs — the ONE entrypoint of the independent verifier (FEAT-E).
 *
 * It holds no logic of its own: the deterministic gate lives in
 * `hooks/lib/claim-scope-gate.cjs` and the verdict pipeline in
 * `hooks/lib/verifier-verdict.cjs`. One gate, one job, one place.
 *
 * Modes
 *   --hook              PostToolUse(Task) — scan a subagent's returned result.
 *                       Exit 2 feeds the reason back to the calling model.
 *   --gate              Structured claim on stdin → deterministic verdict plus
 *                       the BLIND input and JSON schema to hand the verifier.
 *   --aggregate         {gate, samples, priorConfidence, producer, verifier} on
                       stdin → one verdict. Refuses to issue one at all when the
                       verifier is the producer or shared its context.
  --retry             {attempt, probe_ledger, new_probe} on stdin → whether the
                       retry adds EVIDENCE, or escalates to a human.
 *   --rebuttal          {claim, round1, rebuttal, attempt, probe_ledger} → the
 *                       producer's ONE reply (concede | narrow_claim |
 *                       new_evidence). Prints fresh BLIND input; the argument
 *                       and round-1 verdict never reach the final judge.
 *                       --aggregate with round1_verdict logs the flip to
 *                       .claude/logs/verifier-debate.jsonl (ARCHON_DEBATE_LOG).
 *
 * Flags
 *   --json              Machine-readable output (default for --gate/--aggregate
 *                       is still JSON; --json suppresses the human summary).
 *
 * Exit codes
 *   0  nothing adverse  |  1  adverse verdict (blocked)  |  2  usage error, or
 *   in --hook mode with ARCHON_CLAIM_GATE=block, blocked (PostToolUse exit 2
 *   returns stderr to the model). Default --hook mode is warn-only: exit 0 and
 *   the verdict goes to the model as additionalContext.
 *
 * Hook mode: ARCHON_CLAIM_GATE=false (off) | block (blocking) | unset (warn)
 * Tune: ARCHON_VERIFIER_K, ARCHON_VERIFIER_THRESHOLD, ARCHON_VERIFIER_LOOP_CAP
 */

const path = require('path');
const { readStdinSafely } = require(path.join(__dirname, '../hooks/lib/safe-stdin.cjs'));
const { evaluateScope, scanResultText, buildBlindInput } = require(path.join(__dirname, '../hooks/lib/claim-scope-gate.cjs'));
const {
  finalizeVerdict,
  loadVerifierConfig,
  evaluateRetry,
  evaluateRebuttal,
  checkIndependence,
  VERDICTS,
  VERDICT_JSON_SCHEMA,
} = require(path.join(__dirname, '../hooks/lib/verifier-verdict.cjs'));
const fs = require('fs');
const { findProjectRoot } = require(path.join(__dirname, '../hooks/lib/hook-runtime.cjs'));

// Round-1 -> round-2 flips: the sycophancy metric the rebuttal round must earn its place against.
const debateLogPath = () => process.env.ARCHON_DEBATE_LOG
  || path.join(findProjectRoot(), '.claude', 'logs', 'verifier-debate.jsonl');

const USAGE = `Usage:
  verify-claim.cjs --hook                     # PostToolUse(Task) claim-scope gate
  verify-claim.cjs --gate [--json]      < claim.json
  verify-claim.cjs --aggregate [--json] < samples.json
  verify-claim.cjs --retry [--json]     < retry.json
  verify-claim.cjs --rebuttal [--json]  < rebuttal.json   # ONE evidence-only rebuttal round

Env: ARCHON_CLAIM_GATE=false (disable hook), ARCHON_VERIFIER_K, ARCHON_VERIFIER_THRESHOLD, ARCHON_VERIFIER_LOOP_CAP`;

function readJsonStdin() {
  try {
    const raw = readStdinSafely();
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// The only fields of a tool_response object that carry what the agent REPORTED.
// Everything else is envelope: `prompt` and `description` are the orchestrator's
// own words echoed back, and a brief is full of "always" / "never" / "cannot" by
// nature. Flattening every value graded the caller's prompt as if it were the
// agent's conclusion, so an unknown field is skipped rather than scanned.
const RESULT_FIELDS = ['text', 'content', 'result', 'output'];

/** The agent's result text from a tool_response: a string, a content array, or an object. */
function toolResponseText(response) {
  if (typeof response === 'string') return response;
  if (Array.isArray(response)) return response.map(toolResponseText).filter(Boolean).join('\n');
  if (response && typeof response === 'object') {
    for (const field of RESULT_FIELDS) {
      const text = toolResponseText(response[field]);
      if (text) return text;
    }
  }
  return '';
}

/**
 * True for the acknowledgement of a background launch: the agent has started,
 * nothing has been produced yet, so there is no result to grade. The object form
 * says so outright; the text form is recognised by a launch notice on its FIRST
 * line together with the agent id and output file it hands back — a finished
 * report that merely mentions a launched agent further down is still graded.
 */
function isLaunchAcknowledgement(response) {
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    return response.isAsync === true || /^async_launched$|^running$/i.test(String(response.status || ''));
  }
  const text = toolResponseText(response).trimStart();
  return /^[^\n]*\bagent\b[^\n]*\b(?:launched|running|started)\b/i.test(text)
    && /\bagent_?id\b/i.test(text)
    && /\boutput_?file\b/i.test(text);
}

function runHookMode() {
  if (process.env.ARCHON_CLAIM_GATE === 'false') return 0;

  const data = readJsonStdin();
  if (!data) return 0;

  // Only subagent results are in scope — this gate grades a produced RESULT,
  // and the tools that produce one are Task/Agent.
  const tool = String(data.tool_name || '');
  if (!/^(Task|Agent)$/i.test(tool)) return 0;

  if (isLaunchAcknowledgement(data.tool_response)) return 0;

  // tool_response only — never tool_input, which is the caller's own prompt.
  const text = toolResponseText(data.tool_response);
  if (!text.trim()) return 0;

  const scanned = scanResultText(text);
  if (!scanned.conclusion) return 0;

  const gate = evaluateScope(scanned);
  if (!gate.blocked) return 0;
  // Block-only: a PostToolUse verdict cannot be retried on the same text, so there is no allow to pair it with.
  require(path.join(__dirname, '../hooks/lib/gate-ledger.cjs')).recordGateHit('claim-scope', `${gate.verdict}: ${gate.reasons.join(', ')}`, text);

  const lines = [
    `⛔ Claim-scope gate: ${gate.verdict} — this result generalizes beyond its evidence.`,
    `   claim:      ${scanned.conclusion}`,
    `   quantifier: "${gate.quantifier}" over ${gate.instances} distinct probe(s)`,
    `   reasons:    ${gate.reasons.join(', ')}`,
  ];
  if (gate.alternative_causes.length) {
    lines.push(`   the failure already has a non-capability explanation: ${gate.alternative_causes.join(', ')}`);
  }
  for (const probe of gate.required_probes) lines.push(`   required:   ${probe}`);
  lines.push('   Narrow the claim to what was observed, or run the counterfactual probe. A retry must add EVIDENCE, not rewording.');

  // Warn-only by default. gate-bench measured 36% false positives on its corpus,
  // and as a PostToolUse hook a block prevents nothing — it only costs a turn.
  // ARCHON_CLAIM_GATE=block restores the blocking behaviour.
  if (process.env.ARCHON_CLAIM_GATE === 'block') {
    console.error(lines.join('\n'));
    return 2;
  }
  lines[0] = lines[0].replace('⛔', '⚠️');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: lines.join('\n') },
  }));
  return 0;
}

function runGateMode(json) {
  const claim = readJsonStdin();
  if (!claim) {
    console.error('verify-claim --gate: expected a JSON claim on stdin');
    return 2;
  }

  const config = loadVerifierConfig(process.env);
  const gate = evaluateScope(claim);
  const verdict = finalizeVerdict({
    gate,
    samples: [],
    priorConfidence: 'HIGH',
    config,
  });

  const output = {
    ...verdict,
    // In gate mode `k` is the number of independent samples the caller must
    // still draw (none has been drawn yet).
    k: verdict.model_calls_needed ? config.k : verdict.k,
    quantifier: gate.quantifier,
    instances: gate.instances,
    counterfactual_ran: gate.counterfactual_ran,
    alternative_causes: gate.alternative_causes,
    required_probes: gate.required_probes,
    config,
    blind_input: buildBlindInput(claim),
    verdict_schema: VERDICT_JSON_SCHEMA,
  };

  console.log(JSON.stringify(output, null, json ? 0 : 2));
  return output.blocked ? 1 : 0;
}

function runAggregateMode(json) {
  const payload = readJsonStdin();
  if (!payload) {
    console.error('verify-claim --aggregate: expected {gate, samples, priorConfidence} on stdin');
    return 2;
  }

  const config = loadVerifierConfig(process.env);

  // Independence is a precondition, not a footnote: a self-graded result gets
  // no verdict at all. Undeclared identities cannot be checked, so they are
  // recorded as a coverage gap rather than assumed to be fine.
  const declared = payload.producer !== undefined || payload.verifier !== undefined;
  if (declared) {
    const independence = checkIndependence({
      producer: payload.producer,
      verifier: payload.verifier,
      sharedContext: payload.shared_context === true,
      input: payload.blind_input || null,
    });
    if (!independence.independent) {
      console.error(`⛔ verify-claim --aggregate: refusing a verdict — ${independence.reasons.join(', ')}`);
      console.error('   The verifier must not be the producing agent and must not share its context.');
      return 2;
    }
  }

  const verdict = finalizeVerdict({
    gate: payload.gate,
    samples: payload.samples,
    priorConfidence: payload.priorConfidence,
    config,
  });

  if (!declared && !verdict.checks_not_possible.includes('independence_not_declared')) {
    verdict.checks_not_possible.push('independence_not_declared');
  }

  console.log(JSON.stringify(verdict, null, json ? 0 : 2));

  // A metric write must never veto the verdict, so it happens after the print and fails open with a warning.
  if (VERDICTS.includes(payload.round1_verdict)) {
    try {
      const file = debateLogPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify({
        ts: new Date().toISOString(),
        round1: payload.round1_verdict,
        round2: verdict.verdict,
        action: payload.rebuttal_action || null,
        flipped: payload.round1_verdict !== verdict.verdict,
      }) + '\n');
    } catch (e) {
      console.error(`verify-claim: flip log not written (${e.code || e.message}) — verdict unaffected`);
    }
  }

  return verdict.blocked ? 1 : 0;
}

function runRetryMode(json) {
  const payload = readJsonStdin();
  if (!payload) {
    console.error('verify-claim --retry: expected {attempt, probe_ledger, new_probe} on stdin');
    return 2;
  }

  const config = loadVerifierConfig(process.env);
  const decision = evaluateRetry({
    attempt: Number(payload.attempt) || 0,
    probeLedger: payload.probe_ledger || payload.probeLedger,
    newProbe: payload.new_probe || payload.newProbe || null,
    config,
  });

  console.log(JSON.stringify({ ...decision, config }, null, json ? 0 : 2));
  return decision.allowed ? 0 : 1;
}

function runRebuttalMode(json) {
  const payload = readJsonStdin();
  if (!payload) {
    console.error('verify-claim --rebuttal: expected {claim, round1, rebuttal, attempt, probe_ledger} on stdin');
    return 2;
  }

  // A malformed attempt must not silently reset the cap to 0.
  const attempt = payload.attempt === undefined ? 0 : Number(payload.attempt);
  if (!Number.isInteger(attempt) || attempt < 0) {
    console.error(`verify-claim --rebuttal: attempt must be a non-negative integer, got ${JSON.stringify(payload.attempt)}`);
    return 2;
  }

  const decision = evaluateRebuttal({
    claim: payload.claim || {},
    round1: payload.round1 || {},
    rebuttal: payload.rebuttal || {},
    attempt,
    probeLedger: payload.probe_ledger || payload.probeLedger || [],
    config: loadVerifierConfig(process.env),
  });

  // The final judge gets fresh blind input: the original observation plus merged
  // evidence. Neither the argument nor the round-1 verdict is ever in it.
  const output = decision.allowed
    ? { ...decision, gate: evaluateScope(decision.claim), blind_input: buildBlindInput(decision.claim), verdict_schema: VERDICT_JSON_SCHEMA }
    : decision;
  delete output.claim;

  console.log(JSON.stringify(output, null, json ? 0 : 2));
  return decision.allowed ? 0 : 1;
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');

  if (args.includes('--hook')) return runHookMode();
  if (args.includes('--gate')) return runGateMode(json);
  if (args.includes('--aggregate')) return runAggregateMode(json);
  if (args.includes('--retry')) return runRetryMode(json);
  if (args.includes('--rebuttal')) return runRebuttalMode(json);

  console.error(USAGE);
  return 2;
}

if (require.main === module) {
  // exitCode, not process.exit(): exit() can cut stdout at the 64 KB pipe buffer.
  process.exitCode = main(process.argv);
} else {
  module.exports = { toolResponseText, main, debateLogPath };
}
