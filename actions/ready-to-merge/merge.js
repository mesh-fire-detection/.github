// The `ready to merge` label, run by actions/ready-to-merge/action.yml through actions/github-script.
//
// A maintainer adds `ready to merge` to a pull request: this turns on GitHub's auto-merge, and
// GitHub merges once every rule on `main` passes (the `ci` check, resolved review threads, any
// code owner approval). Removing the label turns auto-merge off. A label from someone without
// write access, or on a draft, is taken off again with a note.
//
// The `github` client must be authenticated as the org's merge app, not GITHUB_TOKEN: a merge
// made through GITHUB_TOKEN starts no workflows, so `main` would get no `ci` run for the commit a
// release tags.
'use strict';

const LABEL = 'ready to merge';
const METHODS = { squash: 'SQUASH', merge: 'MERGE' };

function repoArgs(context) {
    return { owner: context.repo.owner, repo: context.repo.repo };
}

async function isMaintainer(github, context, login) {
    try {
        const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
            ...repoArgs(context),
            username: login,
        });
        return ['admin', 'maintain', 'write'].includes(data.permission);
    } catch {
        return false;
    }
}

async function comment(github, context, body) {
    await github.rest.issues.createComment({
        ...repoArgs(context),
        issue_number: context.payload.pull_request.number,
        body,
    });
}

async function removeLabel(github, context) {
    try {
        await github.rest.issues.removeLabel({
            ...repoArgs(context),
            issue_number: context.payload.pull_request.number,
            name: LABEL,
        });
    } catch (e) {
        if (e.status !== 404) throw e;
    }
}

async function handleLabeled({ github, context, method = 'squash' }) {
    const pull = context.payload.pull_request;
    const actor = context.payload.sender.login;
    if (context.payload.label.name !== LABEL || pull.state !== 'open') return 'skip';

    if (!(await isMaintainer(github, context, actor))) {
        await removeLabel(github, context);
        await comment(github, context, `Only a maintainer can mark a pull request \`${LABEL}\`, @${actor}.`);
        return 'not a maintainer';
    }
    if (pull.draft) {
        await removeLabel(github, context);
        await comment(github, context, `This is still a draft. Mark it ready for review, then add \`${LABEL}\` again.`);
        return 'draft';
    }

    const mergeMethod = METHODS[method];
    if (!mergeMethod) throw new Error(`merge-method must be squash or merge, not ${method}`);
    try {
        await github.graphql(
            `mutation($id: ID!, $mergeMethod: PullRequestMergeMethod!) {
                enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $mergeMethod }) { clientMutationId }
            }`,
            { id: pull.node_id, mergeMethod },
        );
    } catch (e) {
        // Every required rule already passes, so GitHub will not queue it: merge now. "unstable" means
        // only a check that is not required (CodeRabbit, say) is pending or failing.
        if (!/is in (clean|unstable) status/i.test(String(e.message))) throw e;
        await github.rest.pulls.merge({ ...repoArgs(context), pull_number: pull.number, merge_method: method });
        return 'merged';
    }
    await comment(
        github,
        context,
        `@${actor} marked this ready to merge. It merges by itself once \`ci\` passes and every review ` +
            `thread is resolved. Remove \`${LABEL}\` to stop it.`,
    );
    return 'auto-merge on';
}

async function handleUnlabeled({ github, context }) {
    const pull = context.payload.pull_request;
    if (context.payload.label.name !== LABEL || pull.state !== 'open') return 'skip';
    try {
        await github.graphql(
            `mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }`,
            { id: pull.node_id },
        );
    } catch (e) {
        if (!/not enabled|auto-merge is not/i.test(String(e.message))) throw e;
        return 'was off';
    }
    await comment(github, context, `Auto-merge is off: \`${LABEL}\` was removed by @${context.payload.sender.login}.`);
    return 'auto-merge off';
}

module.exports = { LABEL, handleLabeled, handleUnlabeled };
