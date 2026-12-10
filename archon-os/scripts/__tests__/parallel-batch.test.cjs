'use strict';

/**
 * parallel-batch.cjs — run independent plan-tree tasks in parallel git
 * worktrees, then merge them back.
 *
 * Every test builds a throwaway git repo with a small plan tree, because the
 * properties that matter are about git state: which worktrees exist, which
 * branches got merged, and whether the main checkout was left untouched when
 * something went wrong.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'plans', 'parallel-batch.cjs');
const COMPLETE = path.join(__dirname, '..', 'plans', 'complete-task.sh');
const NEXT_TASK = path.join(__dirname, '..', 'plans', 'next-task.sh');

const STORY_DIR = '.claude/plans/features/FEAT-001_api/stories/STORY-0001_split';

// Each claim runs the plan validator twice (regression check), so a batch of
// two costs a few seconds of real shell work.
jest.setTimeout(60000);

let repo;

// A clean env: no plugin/session variables from the developer's shell, and a
// fixed git identity so commits work on any CI box.
const ENV = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ARCHON_GRAPH_INDEX_DISABLED: 'true',
};

const git = (args, cwd = repo) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
};
const batch = (args = []) => spawnSync('node', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8', env: ENV });
const bash = (script, args = []) => spawnSync('bash', [script, ...args], { cwd: repo, encoding: 'utf8', env: ENV });

const write = (rel, text) => {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
};
const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');

function node(relDir, fileName, fm, extra = '') {
    const front = Object.entries(fm)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(', ')}]` : v}`)
        .join('\n');
    write(`${relDir}/${fileName}`, `---\n${front}\n${extra}---\n\n# node\n`);
}

function task(id, { status = 'planned', deps, artifacts = [], test = 'true', slug = id.toLowerCase() } = {}) {
    const arts = artifacts.length
        ? `artifacts:\n${artifacts.map((p) => `  - path: ${p}`).join('\n')}\n`
        : '';
    node(`${STORY_DIR}/tasks/${id}_${slug}`, 'task.md', {
        id, tier: 4, status, parent: 'STORY-0001', intent: `work ${id}`,
        depends_on: deps, test_command: test,
    }, arts);
    // Body text is what the handoff carries as the task description.
    fs.appendFileSync(path.join(repo, `${STORY_DIR}/tasks/${id}_${slug}/task.md`), `\nAcceptance: ${id} criterion holds.\n`);
}

const taskFile = (id) => {
    const dir = path.join(repo, STORY_DIR, 'tasks');
    const sub = fs.readdirSync(dir).find((d) => d.startsWith(`${id}_`));
    return path.join(dir, sub, 'task.md');
};
const statusOf = (id) => (fs.readFileSync(taskFile(id), 'utf8').match(/^status: (\S+)/m) || [])[1];
const wt = (id) => path.join(repo, '.claude', 'worktrees', `plan-${id}`);

function seed() {
    git(['init', '-q', '-b', 'main']);
    write('.gitignore', '.claude/\n');
    write('src/a.js', 'module.exports = 1;\n');
    write('src/b.js', 'module.exports = 2;\n');
    write('src/c.js', 'module.exports = 3;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'init']);

    write('.claude/plans/active.json', JSON.stringify({
        schema_version: 1,
        active: { mission: 'MISSION', initiative: 'INIT-001', feature: 'FEAT-001', story: 'STORY-0001', task: null },
    }, null, 2));
    write('.claude/plans/.counters.json', JSON.stringify({ counters: { TASK: 9, CONFLICT: 0 }, updated_at: '2026-01-01T00:00:00Z' }));
    node('.claude/plans/mission', 'mission.md', { id: 'MISSION', tier: 0, status: 'active', intent: 'm', children: ['INIT-001'] });
    node('.claude/plans/initiatives/INIT-001_x', 'initiative.md',
        { id: 'INIT-001', tier: 1, status: 'active', parent: 'MISSION', intent: 'i', children: ['FEAT-001'] });
    node('.claude/plans/features/FEAT-001_api', 'feature.md',
        { id: 'FEAT-001', tier: 2, status: 'active', parent: 'INIT-001', intent: 'f', children: ['STORY-0001'] });
    node(STORY_DIR, 'story.md', {
        id: 'STORY-0001', tier: 3, status: 'active', parent: 'FEAT-001', intent: 's', test_ref: 'src/a.js',
        children: ['TASK-00001', 'TASK-00002', 'TASK-00003', 'TASK-00004', 'TASK-00005', 'TASK-00006'],
    });

    task('TASK-00001', { artifacts: ['src/a.js'] });
    task('TASK-00002', { artifacts: ['src/b.js'] });
    task('TASK-00003', { artifacts: ['src/a.js', 'src/c.js'] });        // overlaps TASK-00001
    task('TASK-00004', { artifacts: ['src/c.js'], deps: ['TASK-00001'] }); // dep not done
    task('TASK-00005', { artifacts: [] });                              // nothing declared
    task('TASK-00006', { status: 'done', artifacts: ['src/c.js'] });
}

beforeEach(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'af-parallel-')));
    seed();
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('selection (--dry-run)', () => {
    it('picks ready, disjoint tasks and explains every exclusion', () => {
        const r = batch(['--dry-run']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/SELECT\s+TASK-00001/);
        expect(r.stdout).toMatch(/SELECT\s+TASK-00002/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00003\s+.*overlaps TASK-00001.*src\/a\.js/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00004\s+.*depends on TASK-00001 \(status=planned\)/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00005\s+.*no declared artifacts/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00006\s+.*status=done/);
    });

    it('is deterministic and changes nothing', () => {
        const a = batch(['--dry-run']).stdout;
        const b = batch(['--dry-run']).stdout;
        expect(a).toBe(b);
        expect(statusOf('TASK-00001')).toBe('planned');
        expect(fs.existsSync(path.join(repo, '.claude', 'worktrees'))).toBe(false);
        expect(git(['branch', '--list', 'plan/*'])).toBe('');
    });

    it('caps the batch with --max', () => {
        const r = batch(['--dry-run', '--max', '1']);
        expect(r.stdout).toMatch(/SELECT\s+TASK-00001/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00002\s+.*batch full \(--max 1\)/);
    });

    it('requires a test command, from the task or --test-cmd', () => {
        task('TASK-00002', { artifacts: ['src/b.js'], test: null });
        expect(batch(['--dry-run']).stdout).toMatch(/SKIP\s+TASK-00002\s+.*no test_command/);
        expect(batch(['--dry-run', '--test-cmd', 'true']).stdout).toMatch(/SELECT\s+TASK-00002/);
    });

    it('a dependency that is only active does not count — its code is not on the base yet', () => {
        task('TASK-00001', { status: 'active', artifacts: ['src/a.js'] });
        expect(batch(['--dry-run']).stdout).toMatch(/SKIP\s+TASK-00004\s+.*depends on TASK-00001 \(status=active\)/);
    });

    it('a task overlapping an already-claimed task is excluded', () => {
        task('TASK-00001', { status: 'active', artifacts: ['src/a.js'] });
        expect(batch(['--dry-run']).stdout).toMatch(/SKIP\s+TASK-00003\s+.*overlaps TASK-00001/);
    });
});

describe('creating the batch', () => {
    it('creates one worktree + branch + handoff per member and claims it', () => {
        const r = batch();
        expect(r.status).toBe(0);
        for (const id of ['TASK-00001', 'TASK-00002']) {
            expect(fs.existsSync(wt(id))).toBe(true);
            expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt(id))).toBe(`plan/${id}`);
            expect(statusOf(id)).toBe('active');
        }
        expect(statusOf('TASK-00003')).toBe('planned');
        // Claiming a batch must not hijack the session's single active task.
        expect(JSON.parse(read('.claude/plans/active.json')).active.task).toBeNull();

        const handoff = read('.claude/plans/parallel/TASK-00001.handoff.md');
        expect(handoff).toContain(wt('TASK-00001'));
        expect(handoff).toMatch(/May touch[\s\S]*src\/a\.js/);
        expect(handoff).toMatch(/Do not touch[\s\S]*src\/b\.js/);
        expect(handoff).toContain('TASK-00001 criterion holds');
        expect(handoff).toMatch(/Test command[\s\S]*true/);
        // The handoff sits inside the plans dir: a copied `id:` header would make
        // every plan script resolve TASK-00001 twice.
        expect(handoff).not.toMatch(/^id: /m);

        const manifest = JSON.parse(read('.claude/plans/parallel/batch.json'));
        expect(Object.keys(manifest.members).sort()).toEqual(['TASK-00001', 'TASK-00002']);
    });

    it('a second batch sees the first one as claimed', () => {
        batch();
        const r = batch(['--dry-run']);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00001\s+.*status=active/);
        expect(r.stdout).toMatch(/SKIP\s+TASK-00003\s+.*overlaps TASK-00001/);
    });

    it('refuses when a member worktree path already exists, before claiming anything', () => {
        fs.mkdirSync(wt('TASK-00002'), { recursive: true });
        const r = batch();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/already exists/);
        expect(statusOf('TASK-00001')).toBe('planned');
        expect(git(['branch', '--list', 'plan/*'])).toBe('');
    });
});

describe('collect', () => {
    const commitIn = (id, rel, text) => {
        fs.writeFileSync(path.join(wt(id), rel), text);
        git(['add', '-A'], wt(id));
        git(['commit', '-q', '-m', `work ${id}`], wt(id));
    };

    it('merges a finished member, marks it done, and cleans up; leaves an unfinished one alone', () => {
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/MERGED\s+TASK-00001/);
        expect(r.stdout).toMatch(/PENDING\s+TASK-00002\s+.*no commits/);

        expect(read('src/a.js')).toBe('module.exports = 10;\n');
        expect(statusOf('TASK-00001')).toBe('done');
        expect(fs.existsSync(wt('TASK-00001'))).toBe(false);
        expect(git(['branch', '--list', 'plan/TASK-00001'])).toBe('');

        expect(statusOf('TASK-00002')).toBe('active');
        expect(fs.existsSync(wt('TASK-00002'))).toBe(true);
        const manifest = JSON.parse(read('.claude/plans/parallel/batch.json'));
        expect(Object.keys(manifest.members)).toEqual(['TASK-00002']);
    });

    it('does not merge a member with uncommitted work', () => {
        batch();
        fs.writeFileSync(path.join(wt('TASK-00001'), 'src/a.js'), 'dirty\n');
        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.stdout).toMatch(/PENDING\s+TASK-00001\s+.*uncommitted/);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');
    });

    it('refuses out-of-scope edits and flags them for conflict-arbiter', () => {
        batch();
        commitIn('TASK-00002', 'src/c.js', 'module.exports = 30;\n');

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.stdout).toMatch(/OUT-OF-SCOPE\s+TASK-00002\s+.*src\/c\.js/);
        expect(read('src/c.js')).toBe('module.exports = 3;\n');
        expect(statusOf('TASK-00002')).toBe('active');
        expect(fs.existsSync(wt('TASK-00002'))).toBe(true);

        const conflicts = read('.claude/plans/conflicts.jsonl').trim().split('\n').map(JSON.parse);
        expect(conflicts).toHaveLength(1);
        expect(conflicts[0].participants[0]).toEqual({ task: 'TASK-00002', role: 'proposed' });
        expect(conflicts[0].overlap.files).toEqual(['src/c.js']);
        expect(conflicts[0].detected_by).toBe('parallel-batch.cjs');
    });

    it('aborts the merge when the test command fails and leaves main untouched', () => {
        task('TASK-00001', { artifacts: ['src/a.js'], test: 'false' });
        batch();
        const head = git(['rev-parse', 'HEAD']);
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.status).not.toBe(0);
        expect(r.stdout).toMatch(/TESTS-FAILED\s+TASK-00001/);
        expect(git(['rev-parse', 'HEAD'])).toBe(head);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');
        expect(git(['status', '--porcelain'])).toBe('');
        expect(statusOf('TASK-00001')).toBe('active');
    });

    it('stops on a merge conflict without forcing anything', () => {
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');
        commitIn('TASK-00002', 'src/b.js', 'module.exports = 20;\n');
        // main moves under the batch and edits the same file
        write('src/a.js', 'module.exports = 99;\n');
        git(['commit', '-qam', 'main edit']);
        const head = git(['rev-parse', 'HEAD']);

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.status).not.toBe(0);
        expect(r.stdout).toMatch(/CONFLICT\s+TASK-00001\s+.*src\/a\.js/);
        // stopped: the next member was not merged either
        expect(r.stdout).not.toMatch(/MERGED\s+TASK-00002/);
        expect(git(['rev-parse', 'HEAD'])).toBe(head);
        expect(git(['status', '--porcelain'])).toBe('');
        expect(fs.existsSync(wt('TASK-00001'))).toBe(true);
    });

    it('a rename cannot hide the deleted source path from the scope check', () => {
        task('TASK-00002', { artifacts: ['src/new.js'] });
        batch();
        git(['mv', 'src/c.js', 'src/new.js'], wt('TASK-00002'));
        git(['commit', '-q', '-m', 'rename'], wt('TASK-00002'));

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.stdout).toMatch(/OUT-OF-SCOPE\s+TASK-00002\s+.*src\/c\.js/);
        expect(r.stdout).not.toMatch(/MERGED\s+TASK-00002/);
        expect(read('src/c.js')).toBe('module.exports = 3;\n');
    });

    it('refuses a branch that introduces a symlink, even at an allowed path', () => {
        batch();
        fs.rmSync(path.join(wt('TASK-00001'), 'src/a.js'));
        fs.symlinkSync('/etc/passwd', path.join(wt('TASK-00001'), 'src/a.js'));
        git(['add', '-A'], wt('TASK-00001'));
        git(['commit', '-q', '-m', 'link'], wt('TASK-00001'));

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.stdout).toMatch(/REFUSED\s+TASK-00001\s+.*symlink.*src\/a\.js/);
        expect(fs.lstatSync(path.join(repo, 'src/a.js')).isSymbolicLink()).toBe(false);
        expect(statusOf('TASK-00001')).toBe('active');
    });

    it('refuses a branch that introduces a gitlink (submodule entry)', () => {
        batch();
        const sha = git(['rev-parse', 'HEAD'], wt('TASK-00001'));
        git(['rm', '-q', '--cached', 'src/a.js'], wt('TASK-00001'));
        git(['update-index', '--add', '--cacheinfo', `160000,${sha},src/a.js`], wt('TASK-00001'));
        git(['commit', '-q', '-m', 'gitlink'], wt('TASK-00001'));
        fs.rmSync(path.join(wt('TASK-00001'), 'src/a.js'));
        fs.mkdirSync(path.join(wt('TASK-00001'), 'src/a.js'));

        const r = batch(['--collect', '--trust-plan-commands']);
        expect(r.stdout).toMatch(/REFUSED\s+TASK-00001\s+.*gitlink.*src\/a\.js/);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');
    });

    it('refuses to collect into a main checkout with tracked changes', () => {
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');
        write('src/c.js', 'local edit\n');
        let r = batch(['--collect', '--trust-plan-commands']);
        expect(r.status).toBe(5);
        expect(r.stderr).toMatch(/main checkout has uncommitted changes/);
        expect(statusOf('TASK-00001')).toBe('active');

        git(['add', 'src/c.js']);
        r = batch(['--collect', '--trust-plan-commands']);
        expect(r.status).toBe(5);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');
    });

    it('a failing test that edited the merged tree is reported honestly, never as "merge aborted"', () => {
        task('TASK-00001', { artifacts: ['src/a.js'], test: '"echo x >> src/a.js; exit 1"' });
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');

        const r = batch(['--collect', '--trust-plan-commands']);
        const midMerge = spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repo, env: ENV }).status === 0;
        if (midMerge) {
            expect(r.status).toBe(8);
            expect(r.stdout).toMatch(/ABORT-FAILED\s+TASK-00001\s+.*git merge --abort/);
            expect(r.stdout).not.toMatch(/merge aborted/);
        } else {
            expect(r.status).toBe(4);
            expect(git(['status', '--porcelain', '--untracked-files=no'])).toBe('');
        }
    });

    it('shows each test command on SELECT and in the batch', () => {
        task('TASK-00001', { artifacts: ['src/a.js'], test: '"npm test -- a"' });
        const r = batch(['--dry-run']);
        expect(r.stdout).toMatch(/SELECT\s+TASK-00001\s+.*test: `npm test -- a`/);
    });

    it('will not run plan-supplied test commands on --collect without approval', () => {
        task('TASK-00001', { artifacts: ['src/a.js'], test: '"touch ran-plan-cmd"' });
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');

        let r = batch(['--collect']);
        expect(r.status).toBe(7);
        expect(r.stderr).toMatch(/TASK-00001: `touch ran-plan-cmd`/);
        expect(r.stderr).toMatch(/--trust-plan-commands/);
        expect(fs.existsSync(path.join(repo, 'ran-plan-cmd'))).toBe(false);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');

        // An explicit --test-cmd replaces the plan's command.
        r = batch(['--collect', '--test-cmd', 'true']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/MERGED\s+TASK-00001/);
        expect(fs.existsSync(path.join(repo, 'ran-plan-cmd'))).toBe(false);
    });

    it('--collect --dry-run reports without merging', () => {
        batch();
        commitIn('TASK-00001', 'src/a.js', 'module.exports = 10;\n');
        const r = batch(['--collect', '--dry-run']);
        expect(r.stdout).toMatch(/READY\s+TASK-00001/);
        expect(read('src/a.js')).toBe('module.exports = 1;\n');
        expect(statusOf('TASK-00001')).toBe('active');
    });
});

describe('plan-script building blocks', () => {
    it('next-task.sh --task claims that task without touching active.task', () => {
        const r = bash(NEXT_TASK, ['--task', 'TASK-00002', '--no-active']);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('TASK-00002');
        expect(statusOf('TASK-00002')).toBe('active');
        expect(statusOf('TASK-00001')).toBe('planned');
        expect(JSON.parse(read('.claude/plans/active.json')).active.task).toBeNull();
    });

    it('next-task.sh --task refuses a task that is not ready', () => {
        const r = bash(NEXT_TASK, ['--task', 'TASK-00004']);
        expect(r.status).toBe(2);
        expect(statusOf('TASK-00004')).toBe('planned');
    });

    it('next-task.sh and complete-task.sh keep history.jsonl valid JSON for any task id', () => {
        const odd = 'TASK-7","verb":"forged';
        task(odd, { artifacts: ['src/c.js'], slug: 'odd' });
        const story = path.join(repo, STORY_DIR, 'story.md');
        fs.writeFileSync(story, fs.readFileSync(story, 'utf8').replace('TASK-00006]', `TASK-00006, ${odd}]`));
        expect(bash(NEXT_TASK, ['--task', odd, '--no-active']).status).toBe(0);
        expect(bash(COMPLETE, [odd]).status).toBe(0);
        const events = read('.claude/plans/history.jsonl').trim().split('\n').map((l) => JSON.parse(l));
        expect(events.filter((e) => e.target === odd).map((e) => e.verb)).toEqual(['next', 'complete']);
    });

    it('complete-task.sh marks an active task done and refuses anything else', () => {
        expect(bash(COMPLETE, ['TASK-00001']).status).toBe(2); // still planned
        bash(NEXT_TASK, ['--task', 'TASK-00001', '--no-active']);
        const r = bash(COMPLETE, ['TASK-00001']);
        expect(r.status).toBe(0);
        expect(statusOf('TASK-00001')).toBe('done');
        expect(read('.claude/plans/history.jsonl')).toMatch(/"verb":"complete","target":"TASK-00001"/);
    });
});
