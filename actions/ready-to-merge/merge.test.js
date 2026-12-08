'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const merge = require('./merge.js');

const MAINTAINERS = new Set(['wm6000', 'mpakunderscore']);

function fake({ graphqlError } = {}) {
    const log = [];
    const github = {
        log,
        graphql: async (query, vars) => {
            // @octokit/graphql rejects these variable names; the real client would throw.
            for (const name of ['method', 'query', 'url', 'headers', 'request', 'mediaType', 'baseUrl'])
                if (vars && name in vars) throw new Error(`"${name}" cannot be used as variable name`);
            log.push(['graphql', query.includes('enable') ? 'enable' : 'disable', vars]);
            if (graphqlError) throw new Error(graphqlError);
        },
        rest: {
            repos: {
                getCollaboratorPermissionLevel: async ({ username }) => ({
                    data: { permission: MAINTAINERS.has(username) ? 'admin' : 'read' },
                }),
            },
            issues: {
                createComment: async ({ body }) => log.push(['comment', body]),
                removeLabel: async ({ name }) => log.push(['removeLabel', name]),
            },
            pulls: { merge: async ({ merge_method }) => log.push(['merge', merge_method]) },
        },
    };
    return github;
}

function ctx({ actor = 'wm6000', label = 'ready to merge', draft = false } = {}) {
    return {
        repo: { owner: 'mesh-fire-detection', repo: 'web' },
        payload: {
            label: { name: label },
            sender: { login: actor },
            pull_request: { number: 52, node_id: 'PR_x', state: 'open', draft },
        },
    };
}

test('a maintainer label turns on auto-merge, squash by default', async () => {
    const gh = fake();
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx() }), 'auto-merge on');
    assert.deepEqual(gh.log[0], ['graphql', 'enable', { id: 'PR_x', mergeMethod: 'SQUASH' }]);
    assert.match(gh.log[1][1], /merges by itself once `ci` passes/);
});

test('a merge commit can be chosen instead', async () => {
    const gh = fake();
    await merge.handleLabeled({ github: gh, context: ctx(), method: 'merge' });
    assert.equal(gh.log[0][2].mergeMethod, 'MERGE');
});

test('a label from a volunteer is removed', async () => {
    const gh = fake();
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx({ actor: 'vol' }) }), 'not a maintainer');
    assert.deepEqual(gh.log[0], ['removeLabel', 'ready to merge']);
    assert.ok(!gh.log.some(([k]) => k === 'graphql'));
});

test('a draft is refused until it is ready for review', async () => {
    const gh = fake();
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx({ draft: true }) }), 'draft');
    assert.ok(!gh.log.some(([k]) => k === 'graphql'));
});

test('a pull request whose rules already pass is merged at once', async () => {
    const gh = fake({ graphqlError: 'Pull request Pull request is in clean status' });
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx() }), 'merged');
    assert.deepEqual(gh.log.at(-1), ['merge', 'squash']);
});

test('a pull request with only an optional check pending is merged at once', async () => {
    const gh = fake({ graphqlError: 'Pull request Pull request is in unstable status' });
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx() }), 'merged');
});

test('a pull request still blocked by a rule is left alone', async () => {
    const gh = fake({ graphqlError: 'Pull request Pull request is in blocked status' });
    await assert.rejects(merge.handleLabeled({ github: gh, context: ctx() }));
    assert.ok(!gh.log.some(([k]) => k === 'merge'));
});

test('other labels are ignored', async () => {
    const gh = fake();
    assert.equal(await merge.handleLabeled({ github: gh, context: ctx({ label: 'bug' }) }), 'skip');
    assert.equal(gh.log.length, 0);
});

test('removing the label turns auto-merge off', async () => {
    const gh = fake();
    assert.equal(await merge.handleUnlabeled({ github: gh, context: ctx() }), 'auto-merge off');
    assert.deepEqual(gh.log[0][1], 'disable');
});
