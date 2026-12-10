#!/usr/bin/env node
'use strict';

/**
 * Archon OS — parallel plan batches in git worktrees.
 *
 * Runs independent T4 tasks of the active story at the same time, one git
 * worktree + branch per task, then merges them back. Verb: `/archon-os:plan parallel`.
 *
 *   parallel-batch.cjs [--max N] [--test-cmd CMD] [--dry-run] [--plans-dir P]
 *   parallel-batch.cjs --collect [--trust-plan-commands | --test-cmd CMD] [--dry-run] [--plans-dir P]
 *
 * SELECT (default). A task joins the batch only when ALL hold, checked in this
 * order (the first failing one is the reason printed for a SKIP):
 *   1. tier 4 under active.json#story, status planned (not claimed)
 *   2. every depends_on is `done` — stricter than next-task.sh, which accepts
 *      `active`: a worktree branches from HEAD, and an active dependency's code
 *      is not on HEAD yet
 *   3. it declares `artifacts:` — with no declared file set nothing can prove
 *      it is disjoint from the others, so it runs sequentially instead
 *   4. it has a test command (`test_command:` in the task, else --test-cmd);
 *      merge-back gates on it
 *   5. the L1 detector (scripts/conflicts/check-l1-files.sh — reused, not
 *      reimplemented) finds no overlap with members already picked or with any
 *      task already `active` anywhere in the tree
 *   6. the batch is not full (--max, default 3)
 * Each member gets `git worktree add .claude/worktrees/plan-<ID> -b plan/<ID>`,
 * is claimed through next-task.sh --task <ID> --no-active (same dispatch lock,
 * checkpoint and rollback as /archon-os:plan next), and gets a handoff file at
 * <plans>/parallel/<ID>.handoff.md. <plans>/parallel/batch.json records the
 * members for --collect. active.json#task is left alone: a batch has no single
 * active task.
 *
 * Every SELECT line (and the handoff) shows the member's test command verbatim:
 * it runs through a shell at --collect.
 *
 * COLLECT. Runs a plan-supplied test command only with --trust-plan-commands
 * (the caller showed the commands to the user and they approved) or with an
 * explicit --test-cmd, which replaces them; otherwise it stops (exit 7) and
 * lists the commands. The main checkout must have no tracked changes outside
 * the plan tree and no merge in progress. For each member, in dependency order:
 * skip it (PENDING) while its worktree is dirty or its branch has no commits;
 * refuse it (OUT-OF-SCOPE) and record a conflicts.jsonl entry for
 * conflict-arbiter when the branch touched a file outside its artifacts (rename
 * detection off, so a moved file's source path counts); refuse it (REFUSED) when
 * it introduces a symlink or gitlink at any path; otherwise
 * `git merge --no-ff --no-commit`, run the test command on the merged tree, and
 * commit — or `git merge --abort` and STOP on a merge conflict or failing tests.
 * If the abort itself fails (e.g. the test command edited a merged file), it
 * prints ABORT-FAILED and exits 8: main is mid-merge and needs a manual look.
 * A merged member is marked done through complete-task.sh, its worktree removed
 * and its branch deleted (both without --force). Nothing here forces, resets or
 * rewrites history.
 *
 * Exit codes: 0 ok · 2 nothing selectable · 3 merge conflict (stopped) ·
 *             4 tests failed (stopped) · 5 bad input / precondition ·
 *             6 merged but plan bookkeeping failed (stopped) ·
 *             7 plan test commands not approved · 8 merge abort failed (main mid-merge)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildIndex, childrenOf, parseFrontmatter } = require('../../hooks/lib/vault-index.cjs');
const resolvePlansDir = require('../../hooks/lib/plans-dir.cjs');

const L1 = path.join(__dirname, '..', 'conflicts', 'check-l1-files.sh');
const NEXT_TASK = path.join(__dirname, 'next-task.sh');
const COMPLETE_TASK = path.join(__dirname, 'complete-task.sh');
const DEFAULT_MAX = 3;
const ACTOR = 'parallel-batch.cjs';

class Stop extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

function parseArgs(argv) {
    const out = { collect: false, dryRun: false, max: DEFAULT_MAX, testCmd: '', plansDir: '', trustPlanCommands: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => {
            if (i + 1 >= argv.length) throw new Stop(5, `${a} needs a value`);
            return argv[++i];
        };
        if (a === '--collect') out.collect = true;
        else if (a === '--trust-plan-commands') out.trustPlanCommands = true;
        else if (a === '--dry-run') out.dryRun = true;
        else if (a === '--max') {
            out.max = Number(val());
            if (!Number.isInteger(out.max) || out.max < 1) throw new Stop(5, '--max must be a positive integer');
        } else if (a === '--test-cmd') out.testCmd = val();
        else if (a === '--plans-dir') out.plansDir = val();
        else throw new Stop(5, `unknown arg: ${a}`);
    }
    return out;
}

const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8' });

function git(args, cwd) {
    const r = run('git', args, cwd);
    return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function mustGit(args, cwd) {
    const r = git(args, cwd);
    if (!r.ok) throw new Stop(5, `git ${args.join(' ')} failed: ${r.err}`);
    return r.out;
}

const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

// Same two shapes _lib.sh#plans_dir accepts: a plans dir, or a project root.
function plansDirFrom(explicit) {
    if (!explicit) return resolvePlansDir(process.cwd());
    const nested = path.join(explicit, '.claude', 'plans');
    return path.resolve(fs.existsSync(nested) ? nested : explicit);
}

function artifactsOf(file) {
    const r = run('bash', [L1, '--list-artifacts', file]);
    if (r.status !== 0) throw new Stop(5, `cannot read artifacts of ${file}: ${r.stderr}`);
    return lines(r.stdout);
}

// L1 overlap of `artifacts` against `others` ([{id, artifacts}]). null = disjoint.
function l1Overlap(artifacts, others) {
    const sibs = others.filter((o) => o.artifacts.length > 0);
    if (sibs.length === 0) return null;
    const r = run('bash', [L1,
        '--task-artifacts', artifacts.join(','),
        '--siblings-artifacts', sibs.map((o) => `${o.id}=${o.artifacts.join(',')}`).join(';'),
    ]);
    if (r.status === 0) return null;
    if (r.status === 1) return JSON.parse(r.stdout);
    throw new Stop(5, `L1 detector failed: ${r.stderr}`);
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, file);
}

const manifestPath = (plans) => path.join(plans, 'parallel', 'batch.json');
const handoffPath = (plans, id) => path.join(plans, 'parallel', `${id}.handoff.md`);
const loadManifest = (plans) => readJson(manifestPath(plans), { schema_version: 1, members: {} });

// ---------------------------------------------------------------------------
// SELECT
// ---------------------------------------------------------------------------

function selectBatch({ plans, max, testCmd }) {
    const active = readJson(path.join(plans, 'active.json'), null);
    if (!active) throw new Stop(5, `no active.json in ${plans} — run /archon-os:plan first`);
    const story = active.active && active.active.story;
    if (!story) throw new Stop(5, 'no active story — expand a feature into stories and set one first');

    const index = buildIndex(plans);
    const abs = (rel) => path.join(plans, rel);

    const claimed = Object.entries(index.nodes)
        .filter(([, e]) => e.tier === 4 && e.status === 'active')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, e]) => ({ id, artifacts: artifactsOf(abs(e.path)) }));
    const notes = claimed.filter((c) => c.artifacts.length === 0)
        .map((c) => `${c.id} is active but declares no artifacts — overlap with it cannot be checked`);

    const selected = [];
    const skipped = [];
    for (const t of childrenOf(index, story).filter((n) => n.tier === 4)) {
        const skip = (reason) => skipped.push({ id: t.id, reason });
        if (t.status !== 'planned') { skip(`status=${t.status}`); continue; }

        const unmet = t.depends_on.find((d) => !index.nodes[d] || index.nodes[d].status !== 'done');
        if (unmet) {
            const st = index.nodes[unmet] ? index.nodes[unmet].status : 'missing';
            skip(`depends on ${unmet} (status=${st}) — a dependency must be done before its dependant can branch`);
            continue;
        }

        const file = abs(t.path);
        const artifacts = artifactsOf(file);
        if (artifacts.length === 0) { skip('no declared artifacts — cannot prove it is disjoint; run it with /archon-os:plan next'); continue; }

        const fm = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const test = fm.test_command || testCmd;
        if (!test) { skip('no test_command (set it in the task or pass --test-cmd)'); continue; }

        const hit = l1Overlap(artifacts, [...claimed, ...selected]);
        if (hit) { skip(`overlaps ${hit.with.join(', ')} on ${hit.files.join(', ')}`); continue; }

        if (selected.length >= max) { skip(`batch full (--max ${max})`); continue; }

        selected.push({ id: t.id, file, intent: t.intent || '', artifacts, test, depends_on: t.depends_on });
    }
    return { story, selected, skipped, claimed, notes };
}

function printSelection({ story, selected, skipped, notes }, { max, base }) {
    const out = [`parallel batch — story ${story}, base ${base}, max ${max}`];
    // The test command runs through a shell at --collect: show it verbatim here,
    // where the user approves the batch.
    for (const s of selected) out.push(`SELECT  ${s.id}  ${s.intent}  [${s.artifacts.join(', ')}]  test: \`${s.test}\``);
    for (const s of skipped) out.push(`SKIP    ${s.id}  ${s.reason}`);
    for (const n of notes) out.push(`NOTE    ${n}`);
    console.log(out.join('\n'));
}

// The task's body without its frontmatter. The handoff lives inside the plans
// dir, and every plan script that walks it (resolve-node, validate, the graph
// index) treats a .md with an `id:` frontmatter as a node — a copied header
// would make the task resolve twice.
function taskBody(file) {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^---\n[\s\S]*?\n---\n?/);
    return (m ? text.slice(m[0].length) : text).trim();
}

function renderHandoff({ member, others, base, total, plans }) {
    const acceptance = path.join(path.dirname(path.dirname(path.dirname(member.file))), 'acceptance.md');
    const doNotTouch = others.flatMap((o) => o.artifacts.map((f) => `- ${f} (${o.id})`));
    return [
        `# Parallel task handoff — ${member.id}`,
        '',
        `You are one of ${total} agents working at the same time. Work ONLY inside this worktree.`,
        '',
        `- Worktree: ${member.worktree}`,
        `- Branch: ${member.branch} (base ${base})`,
        `- Task file (read-only): ${member.file}`,
        ...(fs.existsSync(acceptance) ? [`- Story acceptance (read-only): ${acceptance}`] : []),
        '',
        '## Task',
        '',
        `${member.id}: ${member.intent}`,
        '',
        taskBody(member.file),
        '',
        '## May touch',
        '',
        ...member.artifacts.map((f) => `- ${f}`),
        '',
        '## Do not touch',
        '',
        ...(doNotTouch.length ? doNotTouch : ['- (no other claimed task declares files)']),
        `- anything under ${path.relative(path.dirname(path.dirname(plans)), plans) || plans} (the plan tree)`,
        '',
        '## Test command',
        '',
        '```',
        member.test,
        '```',
        '',
        'Run it from the worktree root. It must pass before you finish; merge-back runs it again on the merged tree.',
        '',
        '## Rules',
        '',
        '1. Edit only the files under "May touch". If the task needs another file, stop and say so —',
        '   merge-back refuses a branch that touched anything else and flags it for conflict-arbiter.',
        '2. Do not edit the plan tree. Status changes happen at merge-back.',
        `3. Commit your work on ${member.branch}. Do not merge, rebase, push, or remove the worktree.`,
        '4. Finish with: files changed, the test command output, anything left undone.',
        '',
    ].join('\n');
}

function createBatch(opts, plans) {
    const repoRoot = mustGit(['rev-parse', '--show-toplevel'], process.cwd());
    const base = mustGit(['rev-parse', 'HEAD'], repoRoot);
    const sel = selectBatch({ plans, max: opts.max, testCmd: opts.testCmd });
    printSelection(sel, { max: opts.max, base: base.slice(0, 12) });
    if (sel.selected.length === 0) {
        console.log('nothing selectable — no ready, disjoint task under the active story');
        return 2;
    }
    if (opts.dryRun) return 0;

    for (const m of sel.selected) {
        m.branch = `plan/${m.id}`;
        m.worktree = path.join(repoRoot, '.claude', 'worktrees', `plan-${m.id}`);
    }
    // Preflight every member before touching anything, so a clash leaves no half-made batch.
    for (const m of sel.selected) {
        if (fs.existsSync(m.worktree)) throw new Stop(5, `worktree path already exists: ${m.worktree}`);
        if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${m.branch}`], repoRoot).ok) {
            throw new Stop(5, `branch already exists: ${m.branch}`);
        }
    }

    const manifest = loadManifest(plans);
    const made = [];
    for (const m of sel.selected) {
        const add = git(['worktree', 'add', '-q', m.worktree, '-b', m.branch, base], repoRoot);
        if (!add.ok) { console.log(`FAILED  ${m.id}  git worktree add: ${add.err}`); continue; }
        const claim = run('bash', [NEXT_TASK, '--plans-dir', plans, '--task', m.id, '--no-active'], repoRoot);
        if (claim.status !== 0) {
            git(['worktree', 'remove', m.worktree], repoRoot);
            git(['branch', '-d', m.branch], repoRoot);
            console.log(`FAILED  ${m.id}  claim refused: ${(claim.stderr || '').trim()}`);
            continue;
        }
        made.push(m);
    }

    for (const m of made) {
        const others = [...made.filter((o) => o.id !== m.id), ...sel.claimed];
        fs.mkdirSync(path.join(plans, 'parallel'), { recursive: true });
        const handoff = handoffPath(plans, m.id);
        fs.writeFileSync(handoff, renderHandoff({ member: m, others, base, total: made.length, plans }));
        manifest.members[m.id] = {
            intent: m.intent, branch: m.branch, worktree: m.worktree, base,
            allowed: m.artifacts, test_command: m.test, depends_on: m.depends_on,
            handoff, claimed_at: new Date().toISOString(),
        };
    }
    writeJsonAtomic(manifestPath(plans), manifest);

    console.log('');
    for (const m of made) console.log(`CREATED ${m.id}  ${m.worktree}  handoff ${handoffPath(plans, m.id)}`);
    if (made.length) {
        console.log(`\nNext: spawn one Agent per handoff, all in one message, cwd = its worktree;`);
        console.log('when they have committed, run /archon-os:plan parallel --collect --trust-plan-commands');
        console.log('(only after the user approved each `test:` command above; --collect runs them through a shell).');
    }
    return made.length ? 0 : 2;
}

// ---------------------------------------------------------------------------
// COLLECT
// ---------------------------------------------------------------------------

// Members in dependency order (Kahn), ties by id, so a member never merges
// ahead of a member it depends on.
function dependencyOrder(members) {
    const ids = Object.keys(members).sort();
    const done = new Set();
    const order = [];
    while (order.length < ids.length) {
        const next = ids.find((id) => !done.has(id)
            && (members[id].depends_on || []).every((d) => !members[d] || done.has(d)));
        if (!next) throw new Stop(5, 'depends_on cycle among batch members');
        done.add(next);
        order.push(next);
    }
    return order;
}

function flagOutOfScope({ plans, id, files, members }) {
    const conflictsFile = path.join(plans, resolvePlansDir.PLAN_LOG_FILES.conflicts);
    const existing = fs.existsSync(conflictsFile) ? fs.readFileSync(conflictsFile, 'utf8') : '';
    const already = lines(existing).some((l) => l.includes(`"detected_by":"${ACTOR}"`)
        && l.includes(`{"task":"${id}","role":"proposed"}`));
    if (already) return null;

    const owners = Object.entries(members)
        .filter(([oid, m]) => oid !== id && m.allowed.some((f) => files.includes(f)))
        .map(([oid]) => oid);
    const { buildConflictRecord } = require('../../hooks/pre-dispatch-conflict-check.cjs');
    const { nextCounter } = require('../../hooks/lib/js-counter.cjs');
    const n = nextCounter(path.join(plans, '.counters.json'), 'CONFLICT');
    const conflictId = `CONFLICT-${String(n === null ? Date.now() % 100000 : n).padStart(5, '0')}`;
    const ts = new Date().toISOString();
    const record = {
        ...buildConflictRecord({
            taskId: id, detectedLayer: 'L1', conflictId, ts,
            conflictPayload: { files, with: owners, confidence: 1.0 },
        }),
        detected_by: ACTOR,
    };
    fs.appendFileSync(conflictsFile, JSON.stringify(record) + '\n');
    fs.appendFileSync(path.join(plans, resolvePlansDir.PLAN_LOG_FILES.history), JSON.stringify({
        ts, node: id, event: 'conflict_detected', conflict_id: conflictId, layer: 'L1', actor: ACTOR,
    }) + '\n');
    return conflictId;
}

// Every path the branch changed, with its new mode. --no-renames: rename
// detection reports `git mv secret.js src/new.js` as src/new.js alone, hiding
// the deletion of secret.js from the scope check. -z: paths verbatim, unquoted.
function changedEntries(base, branch, repoRoot) {
    const r = run('git', ['diff', '--raw', '--no-renames', '-z', base, branch], repoRoot);
    if (r.status !== 0) throw new Stop(5, `git diff ${base} ${branch} failed: ${(r.stderr || '').trim()}`);
    const parts = (r.stdout || '').split('\0');
    const out = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
        const meta = parts[i].replace(/^\n/, '');
        if (!meta.startsWith(':')) break;
        out.push({ newMode: meta.slice(1).split(' ')[1], path: parts[i + 1] });
    }
    return out;
}

// A symlink can point the merged tree (and the test command) anywhere; a
// gitlink pulls in a commit nobody reviewed. Neither is allowed at any path.
const FORBIDDEN_MODES = { 120000: 'symlink', 160000: 'gitlink' };

// Tracked changes in the main checkout would be mixed into the merge commit, and
// make `git merge --abort` fail or discard them. The plan tree is excluded: the
// batch's own bookkeeping (complete-task.sh, batch.json) writes there.
function assertMainClean(repoRoot, plans) {
    if (git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], repoRoot).ok) {
        throw new Stop(5, 'a merge is already in progress in the main checkout — finish or abort it first');
    }
    const rel = path.relative(repoRoot, plans);
    const spec = rel && !rel.startsWith('..') ? ['--', '.', `:(exclude)${rel}`] : [];
    const dirty = git(['status', '--porcelain', '--untracked-files=no', ...spec], repoRoot).out;
    if (dirty) {
        throw new Stop(5, `main checkout has uncommitted changes — commit or stash them first:\n${dirty}`);
    }
}

// True only when the abort really happened and no merge is left in progress.
function abortMerge(repoRoot) {
    const ab = git(['merge', '--abort'], repoRoot);
    return ab.ok && !git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], repoRoot).ok;
}

const ABORT_FAILED = 8;
function abortFailed(id, why) {
    console.log(`ABORT-FAILED ${id}  ${why}; git merge --abort failed — main is mid-merge. Run git merge --abort manually (check git status first); stopped.`);
    return ABORT_FAILED;
}

function collect(opts, plans) {
    const repoRoot = mustGit(['rev-parse', '--show-toplevel'], process.cwd());
    const manifest = loadManifest(plans);
    const ids = Object.keys(manifest.members);
    if (ids.length === 0) { console.log('nothing to collect — no open parallel batch'); return 0; }

    if (!opts.dryRun) {
        // A plan-supplied command runs through a shell. It was printed at batch
        // creation; it still runs only when the caller says it was approved.
        if (!opts.testCmd && !opts.trustPlanCommands) {
            const cmds = ids.map((id) => `  ${id}: \`${manifest.members[id].test_command}\``).join('\n');
            throw new Stop(7, `--collect runs each member's test_command from the plan through a shell:\n${cmds}\n`
                + 'Show these to the user; once approved, re-run with --trust-plan-commands, or pass --test-cmd CMD to run your own command instead.');
        }
        assertMainClean(repoRoot, plans);
    }

    let merged = 0;
    for (const id of dependencyOrder(manifest.members)) {
        const m = manifest.members[id];
        const testCmd = opts.testCmd || m.test_command;
        if (!fs.existsSync(m.worktree)) { console.log(`MISSING ${id}  worktree ${m.worktree} is gone`); continue; }
        if (git(['status', '--porcelain'], m.worktree).out) { console.log(`PENDING ${id}  uncommitted changes in the worktree`); continue; }
        if (mustGit(['rev-list', '--count', `${m.base}..${m.branch}`], repoRoot) === '0') {
            console.log(`PENDING ${id}  no commits on ${m.branch} yet`); continue;
        }

        const entries = changedEntries(m.base, m.branch, repoRoot);
        const changed = entries.map((e) => e.path);
        const outside = changed.filter((f) => !m.allowed.includes(f));
        if (outside.length) {
            const cid = opts.dryRun ? null : flagOutOfScope({ plans, id, files: outside, members: manifest.members });
            console.log(`OUT-OF-SCOPE ${id}  touched ${outside.join(', ')} — not merged${cid ? `; ${cid} recorded for conflict-arbiter` : ''}`);
            continue;
        }
        const special = entries.filter((e) => FORBIDDEN_MODES[e.newMode]);
        if (special.length) {
            console.log(`REFUSED ${id}  introduces ${special.map((e) => `a ${FORBIDDEN_MODES[e.newMode]} at ${e.path}`).join(', ')} — not merged`);
            continue;
        }
        if (opts.dryRun) { console.log(`READY   ${id}  ${changed.join(', ')}  test: \`${testCmd}\``); continue; }

        // Re-checked per member: a previous member's test command may have left edits behind.
        assertMainClean(repoRoot, plans);
        const mergeMsg = `merge ${m.branch}: ${m.intent || id}`;
        const mg = git(['merge', '--no-ff', '--no-commit', m.branch], repoRoot);
        if (!mg.ok) {
            const conflicted = lines(git(['diff', '--name-only', '--diff-filter=U'], repoRoot).out);
            const what = conflicted.join(', ') || mg.err;
            if (!abortMerge(repoRoot)) return abortFailed(id, `merge conflict on ${what}`);
            console.log(`CONFLICT ${id}  ${what} — merge aborted; stopped. Resolve on ${m.branch} (or ask conflict-arbiter), then collect again.`);
            return 3;
        }

        const t = spawnSync(testCmd, { cwd: repoRoot, shell: true, encoding: 'utf8' });
        if (t.status !== 0) {
            const tail = lines(`${t.stdout || ''}\n${t.stderr || ''}`).slice(-5).join(' | ');
            if (!abortMerge(repoRoot)) return abortFailed(id, `\`${testCmd}\` exit ${t.status} on the merged tree`);
            console.log(`TESTS-FAILED ${id}  \`${testCmd}\` exit ${t.status} on the merged tree — merge aborted; stopped.${tail ? ` ${tail}` : ''}`);
            return 4;
        }

        const ci = git(['commit', '--no-edit', '-q', '-m', mergeMsg], repoRoot);
        if (!ci.ok) {
            if (!abortMerge(repoRoot)) return abortFailed(id, `merge commit failed: ${ci.err}`);
            console.log(`CONFLICT ${id}  merge commit failed: ${ci.err} — merge aborted; stopped.`);
            return 3;
        }

        const done = run('bash', [COMPLETE_TASK, id, '--plans-dir', plans], repoRoot);
        if (done.status !== 0) {
            console.log(`MERGED  ${id}  but complete-task.sh failed: ${(done.stderr || '').trim()} — stopped; fix the node, then collect again.`);
            return 6;
        }

        const rm = git(['worktree', 'remove', m.worktree], repoRoot);
        const br = rm.ok ? git(['branch', '-d', m.branch], repoRoot) : { ok: false, err: 'worktree kept' };
        delete manifest.members[id];
        try { fs.unlinkSync(m.handoff); } catch { /* already gone */ }
        writeJsonAtomic(manifestPath(plans), manifest);
        merged++;
        console.log(`MERGED  ${id}  ${changed.join(', ')}${rm.ok && br.ok ? '' : ` (cleanup: ${rm.ok ? br.err : rm.err})`}`);
    }
    if (!opts.dryRun) console.log(`\n${merged} merged, ${Object.keys(manifest.members).length} still open`);
    return 0;
}

function main(argv = process.argv.slice(2)) {
    try {
        const opts = parseArgs(argv);
        const plans = plansDirFrom(opts.plansDir);
        return opts.collect ? collect(opts, plans) : createBatch(opts, plans);
    } catch (err) {
        if (err instanceof Stop) {
            process.stderr.write(`[parallel-batch] ${err.message}\n`);
            return err.code;
        }
        throw err;
    }
}

if (require.main === module) {
    process.exitCode = main();
}

module.exports = { parseArgs, dependencyOrder, selectBatch };
