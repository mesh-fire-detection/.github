'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const claim = require('./claim.js');

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const REPO = 'mesh-fire-detection/discussions';
const MAINTAINERS = new Set(['wm6000', 'mpakunderscore']);

// A fake of the parts of Octokit the bot uses, over one repository's issues.
function fake({ issues = {}, timelines = {}, pulls = {}, drafts = {} } = {}) {
    const calls = [];
    const comments = [];
    const reactions = [];
    const iss = (n) => issues[n];
    const tl = (n) => (timelines[n] ||= []);
    const github = {
        calls,
        comments,
        reactions,
        paginate: async (fn, args) => fn(args).then((r) => r.data),
        rest: {
            repos: {
                getCollaboratorPermissionLevel: async ({ username }) => ({
                    data: { permission: MAINTAINERS.has(username) ? 'admin' : 'read' },
                }),
                getCommit: async ({ owner, repo, ref }) => ({
                    data: { commit: { committer: { date: pulls[`${owner}/${repo}#sha:${ref}`] } } },
                }),
            },
            pulls: {
                get: async ({ owner, repo, pull_number }) => ({
                    data: { draft: drafts[`${owner}/${repo}/${pull_number}`] ?? true, head: { sha: `${owner}/${repo}/${pull_number}` } },
                }),
            },
            issues: {
                get: async ({ issue_number }) => {
                    if (!iss(issue_number)) throw Object.assign(new Error('nf'), { status: 404 });
                    return { data: iss(issue_number) };
                },
                listForRepo: async ({ labels }) => ({
                    data: Object.values(issues).filter(
                        (i) => i.state === 'open' && i.labels.some((l) => l.name === labels),
                    ),
                }),
                listEventsForTimeline: async ({ issue_number }) => ({ data: tl(issue_number) }),
                getLabel: async () => ({ data: {} }),
                createLabel: async () => ({}),
                addLabels: async ({ issue_number, labels }) => {
                    calls.push(['addLabels', issue_number, labels]);
                    for (const name of labels) iss(issue_number).labels.push({ name });
                    tl(issue_number).push({ event: 'labeled', label: { name: labels[0] }, created_at: new Date(T0).toISOString() });
                },
                removeLabel: async ({ issue_number, name }) => {
                    calls.push(['removeLabel', issue_number, name]);
                    iss(issue_number).labels = iss(issue_number).labels.filter((l) => l.name !== name);
                },
                addAssignees: async ({ issue_number, assignees }) => {
                    calls.push(['addAssignees', issue_number, assignees]);
                    iss(issue_number).assignees.push(...assignees.map((login) => ({ login })));
                },
                removeAssignees: async ({ issue_number, assignees }) => {
                    calls.push(['removeAssignees', issue_number, assignees]);
                    iss(issue_number).assignees = iss(issue_number).assignees.filter((a) => !assignees.includes(a.login));
                },
                createComment: async ({ issue_number, body }) => comments.push([issue_number, body]),
            },
            reactions: {
                createForIssueComment: async ({ content }) => reactions.push(content),
            },
        },
    };
    return github;
}

function issue(n, { labels = ['help wanted'], assignees = [], state = 'open' } = {}) {
    return {
        number: n,
        state,
        labels: labels.map((name) => ({ name })),
        assignees: assignees.map((login) => ({ login })),
        updated_at: new Date(T0).toISOString(),
    };
}

function commentContext(iss, login, body) {
    return {
        repo: { owner: 'mesh-fire-detection', repo: 'discussions' },
        payload: { issue: iss, comment: { id: 1, body, user: { login, type: 'User' } } },
    };
}

const ctx = { repo: { owner: 'mesh-fire-detection', repo: 'discussions' } };
const labeled = (h) => ({ event: 'labeled', label: { name: 'in progress' }, created_at: new Date(T0 + h * HOUR).toISOString() });
const said = (login, h, body = 'update') => ({ event: 'commented', user: { login }, body, created_at: new Date(T0 + h * HOUR).toISOString() });
const xref = (repo, number, title, body = '', state = 'open') => ({
    event: 'cross-referenced',
    source: { issue: { number, title, body, state, pull_request: {}, user: { login: 'vol' }, repository: { full_name: repo } } },
});

test('parseCommand accepts only the bare commands', () => {
    assert.equal(claim.parseCommand('/claim'), 'claim');
    assert.equal(claim.parseCommand('  /unclaim \n'), 'unclaim');
    assert.equal(claim.parseCommand('/claim this please'), null);
    assert.equal(claim.parseCommand('I will /claim'), null);
});

test('referencedIssues reads titles, closing keywords and cross-repo references', () => {
    assert.deepEqual(claim.referencedIssues('Fix the map (#12)', '', 'mesh-fire-detection/web'), ['mesh-fire-detection/web#12']);
    assert.deepEqual(
        claim.referencedIssues('Tidy', 'Fixes mesh-fire-detection/discussions#17 and closes #3', 'mesh-fire-detection/web'),
        ['mesh-fire-detection/discussions#17', 'mesh-fire-detection/web#3'],
    );
    assert.deepEqual(claim.referencedIssues('No refs here', 'see #4 maybe', 'a/b'), []);
});

test('/claim on a help wanted issue assigns, labels and states the 72 h clock', async () => {
    const i = issue(5);
    const gh = fake({ issues: { 5: i } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'vol', '/claim'), now: T0 }), 'claimed');
    assert.deepEqual(i.assignees, [{ login: 'vol' }]);
    assert.ok(i.labels.some((l) => l.name === 'in progress'));
    assert.match(gh.comments[0][1], /^Claimed by @vol\. .*within 72 h/);
});

test('/claim without help wanted is refused', async () => {
    const i = issue(5, { labels: [] });
    const gh = fake({ issues: { 5: i } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'vol', '/claim'), now: T0 }), 'not ready');
    assert.equal(i.assignees.length, 0);
});

test('/claim on a live claim names the holder and the lapse time', async () => {
    const i = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const gh = fake({ issues: { 5: i }, timelines: { 5: [labeled(0)] } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'other', '/claim'), now: T0 + 10 * HOUR }), 'held');
    assert.match(gh.comments[0][1], /@vol has claimed this already.*2026-12-04 00:00 UTC/);
});

test('/claim on a lapsed claim hands it over', async () => {
    const i = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const gh = fake({ issues: { 5: i }, timelines: { 5: [labeled(0)] } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'other', '/claim'), now: T0 + 73 * HOUR }), 'claimed');
    assert.deepEqual(i.assignees, [{ login: 'other' }]);
});

test('a maintainer assignment is never taken over', async () => {
    const i = issue(5, { assignees: ['wm6000'] });
    const gh = fake({ issues: { 5: i } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'vol', '/claim'), now: T0 + 999 * HOUR }), 'held');
    assert.doesNotMatch(gh.comments[0][1], /lapses/);
});

test('/unclaim by someone else is refused; by the claimant it releases', async () => {
    const i = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const gh = fake({ issues: { 5: i } });
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'other', '/unclaim') }), 'refused');
    assert.equal(await claim.handleComment({ github: gh, context: commentContext(i, 'vol', '/unclaim') }), 'released');
    assert.equal(i.assignees.length, 0);
    assert.ok(!i.labels.some((l) => l.name === 'in progress'));
});

test('sweep frees a claim with no progress after 72 h, and keeps one with a recent update', async () => {
    const stale = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const active = issue(6, { labels: ['help wanted', 'in progress'], assignees: ['vol2'] });
    const gh = fake({
        issues: { 5: stale, 6: active },
        timelines: {
            5: [labeled(0), said('vol', 1, '/claim')],
            6: [labeled(0), said('vol2', 50, 'Bench results so far: ...')],
        },
    });
    assert.deepEqual(await claim.sweep({ github: gh, context: ctx, now: T0 + 80 * HOUR }), [5]);
    assert.equal(stale.assignees.length, 0);
    assert.deepEqual(active.assignees, [{ login: 'vol2' }]);
    assert.match(gh.comments[0][1], /No draft PR or progress update in 72 h/);
});

test('sweep dry run changes nothing', async () => {
    const stale = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const gh = fake({ issues: { 5: stale }, timelines: { 5: [labeled(0)] } });
    assert.deepEqual(await claim.sweep({ github: gh, context: ctx, now: T0 + 80 * HOUR, dryRun: true }), [5]);
    assert.equal(stale.assignees.length, 1);
    assert.equal(gh.comments.length, 0);
});

test('a linked draft PR in another repo keeps the claim for 72 h after its last push', async () => {
    const i = issue(17, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const pr = xref('mesh-fire-detection/firmware', 40, 'Run host tests on sensor PRs', `Fixes ${REPO}#17`);
    const pushed = new Date(T0 + 100 * HOUR).toISOString();
    const gh = fake({
        issues: { 17: i },
        timelines: { 17: [labeled(0), pr] },
        pulls: { 'mesh-fire-detection/firmware#sha:mesh-fire-detection/firmware/40': pushed },
        drafts: { 'mesh-fire-detection/firmware/40': true },
    });
    assert.deepEqual(await claim.sweep({ github: gh, context: ctx, now: T0 + 160 * HOUR }), []);
    assert.deepEqual(await claim.sweep({ github: gh, context: ctx, now: T0 + 173 * HOUR }), [17]);
    assert.match(gh.comments[0][1], /Nothing has been pushed to the draft PR in 72 h/);
});

test('a PR that is ready for review holds the claim however long review takes', async () => {
    const i = issue(17, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const pr = xref('mesh-fire-detection/web', 41, 'Fix the map', `Fixes ${REPO}#17`);
    const gh = fake({
        issues: { 17: i },
        timelines: { 17: [labeled(0), pr] },
        pulls: { 'mesh-fire-detection/web#sha:mesh-fire-detection/web/41': new Date(T0).toISOString() },
        drafts: { 'mesh-fire-detection/web/41': false },
    });
    assert.deepEqual(await claim.sweep({ github: gh, context: ctx, now: T0 + 999 * HOUR }), []);
});

test('a passing mention in a PR does not count as a link', () => {
    const tl = [xref('mesh-fire-detection/web', 9, 'Unrelated', `Not in this PR: ${REPO}#17`)];
    assert.deepEqual(claim.linkedPulls(tl, ctx, 17), []);
});

test('a PR in the same repo claims the issue it references', async () => {
    const i = issue(5);
    const gh = fake({ issues: { 5: i } });
    const context = {
        ...ctx,
        payload: { pull_request: { number: 9, state: 'open', title: 'Add the thing (#5)', body: '', user: { login: 'vol', type: 'User' } } },
    };
    assert.deepEqual(await claim.handlePull({ github: gh, context }), [5]);
    assert.deepEqual(i.assignees, [{ login: 'vol' }]);
    assert.match(gh.comments[0][1], /^Claimed by @vol through #9/);
});

test('a PR for an issue someone else holds gets a note instead', async () => {
    const i = issue(5, { labels: ['help wanted', 'in progress'], assignees: ['vol'] });
    const gh = fake({ issues: { 5: i } });
    const context = {
        ...ctx,
        payload: { pull_request: { number: 9, state: 'open', title: 'Also the thing (#5)', body: '', user: { login: 'other', type: 'User' } } },
    };
    assert.deepEqual(await claim.handlePull({ github: gh, context }), []);
    assert.deepEqual(gh.comments[0], [9, '#5 is already claimed by @vol. If this duplicates their work, please close it or offer to help there.']);
});
