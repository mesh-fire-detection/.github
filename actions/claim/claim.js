// The volunteer claim bot, run by actions/claim/action.yml through
// actions/github-script. Every repository with claimable issues uses that action.
//
// - `/claim` on an open `help wanted` issue assigns the commenter and adds `in progress`.
// - `/unclaim` releases it (the claimant or a maintainer).
// - A pull request that references an issue in its own repository (`<summary> (#N)` in the
//   title, `Fixes #N` in the body) claims it the same way.
// - A daily sweep frees a claim that has had no progress for 72 hours. Progress is a push to a
//   linked draft pull request (from any repository in the organization) or a comment by the
//   claimant on the issue, because work tracked in the hub is often a bench test or research
//   posted on the issue itself.
// - A linked pull request that is ready for review never lapses: the wait is the maintainers'.
// - Issues a maintainer is assigned to are never freed automatically.
//
// Adapted from SolidCraft's scripts/claim/claim.js (tangency-labs/solidcraft, MIT OR Apache-2.0).
// Every function takes the github-script `github` client and `context`, so the tests pass fakes.
'use strict';

const LABEL = 'in progress';
const LABEL_COLOR = 'fbca04';
const LABEL_DESCRIPTION = 'Someone has claimed this and is working on it';
const READY_LABEL = 'help wanted';
const CLAIM_HOURS = 72;
const HOUR = 3600 * 1000;
const BOT = 'github-actions[bot]';
const MAX_REFS = 5;

function parseCommand(body) {
    const text = String(body || '').trim();
    if (/^\/claim$/i.test(text)) return 'claim';
    if (/^\/unclaim$/i.test(text)) return 'unclaim';
    return null;
}

function fmt(ms) {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function repoArgs(context) {
    return { owner: context.repo.owner, repo: context.repo.repo };
}

function fullName(context) {
    return `${context.repo.owner}/${context.repo.repo}`.toLowerCase();
}

function labelNames(issue) {
    return (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
}

function hasLabel(issue, name = LABEL) {
    return labelNames(issue).includes(name);
}

function isBot(user) {
    return !user || user.type === 'Bot' || String(user.login).endsWith('[bot]');
}

async function isMaintainer(github, context, login, cache) {
    if (cache && cache.has(login)) return cache.get(login);
    let result = false;
    try {
        const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
            ...repoArgs(context),
            username: login,
        });
        result = ['admin', 'maintain', 'write'].includes(data.permission);
    } catch {
        result = false;
    }
    if (cache) cache.set(login, result);
    return result;
}

async function ensureLabel(github, context) {
    try {
        await github.rest.issues.getLabel({ ...repoArgs(context), name: LABEL });
    } catch (e) {
        if (e.status !== 404) throw e;
        try {
            await github.rest.issues.createLabel({
                ...repoArgs(context),
                name: LABEL,
                color: LABEL_COLOR,
                description: LABEL_DESCRIPTION,
            });
        } catch (e2) {
            if (e2.status !== 422) throw e2; // created meanwhile
        }
    }
}

function getTimeline(github, context, number) {
    return github.paginate(github.rest.issues.listEventsForTimeline, {
        ...repoArgs(context),
        issue_number: number,
        per_page: 100,
    });
}

// Issues a pull request claims, as `owner/repo#N` keys: `#N` in its title, and closing
// keywords in its body, either `#N` (the pull request's own repository) or `owner/repo#N`.
function referencedIssues(title, body, prRepo) {
    const own = String(prRepo).toLowerCase();
    const found = new Set();
    for (const m of String(title || '').matchAll(/(?:^|[\s(,])#(\d{1,7})\b/g)) {
        found.add(`${own}#${Number(m[1])}`);
    }
    const closing =
        /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of|refs?)\s*:?\s+((?:[\w.-]+\/[\w.-]+)?#\d{1,7})\b/gi;
    for (const m of String(body || '').matchAll(closing)) {
        const [repo, n] = m[1].split('#');
        found.add(`${(repo || own).toLowerCase()}#${Number(n)}`);
    }
    return [...found].filter((k) => !k.endsWith('#0')).slice(0, MAX_REFS);
}

// Open pull requests, from any repository, that actually claim this issue. A cross-reference
// alone is not enough: a passing mention in another pull request creates one too.
function linkedPulls(timeline, context, number) {
    const key = `${fullName(context)}#${number}`;
    const seen = new Map();
    for (const ev of timeline) {
        const src = ev.event === 'cross-referenced' && ev.source && ev.source.issue;
        if (!src || !src.pull_request || src.state !== 'open') continue;
        const repo = (src.repository && src.repository.full_name) || '';
        if (!referencedIssues(src.title, src.body, repo).includes(key)) continue;
        seen.set(`${repo}#${src.number}`, { ...src, repo });
    }
    return [...seen.values()].sort((a, b) => a.number - b.number);
}

// Who the bot's latest claim reply names, unless the label came off after it. GitHub does not
// assign people who are not collaborators, so for them this reply is the only record.
function recordedClaimant(timeline) {
    let who = null;
    for (const ev of timeline) {
        if (ev.event === 'unlabeled' && ev.label && ev.label.name === LABEL) who = null;
        const mine = ev.event === 'commented' && ev.user && ev.user.login === BOT;
        const m = mine && /^Claimed by @([A-Za-z0-9-]+)/.exec(ev.body || '');
        if (m) who = m[1];
    }
    return who;
}

// A linked pull request's state: whether it is still a draft, and when it was last pushed.
async function pullState(github, pr) {
    const [owner, repo] = pr.repo.split('/');
    const { data } = await github.rest.pulls.get({ owner, repo, pull_number: pr.number });
    const { data: commit } = await github.rest.repos.getCommit({ owner, repo, ref: data.head.sha });
    return { draft: Boolean(data.draft), pushed: new Date(commit.commit.committer.date).getTime() };
}

// Where a claim stands: when it lapses, and whether it may be released now.
async function claimStatus(github, context, issue, now, timeline) {
    const events = timeline || (await getTimeline(github, context, issue.number));
    let since = null;
    for (const ev of events) {
        if (ev.event === 'labeled' && ev.label && ev.label.name === LABEL) since = ev.created_at;
    }
    since = new Date(since || issue.updated_at).getTime();

    // A pull request waiting for review holds the claim; a draft's pushes count as progress.
    const pulls = linkedPulls(events, context, issue.number);
    let progress = since;
    for (const pr of pulls) {
        const state = await pullState(github, pr);
        if (!state.draft) return { pulls, expires: Infinity, release: false, reason: 'in review' };
        progress = Math.max(progress, state.pushed);
    }

    // The claimant's own comments on the issue count as progress too.
    const claimants = new Set((issue.assignees || []).map((a) => a.login));
    const recorded = recordedClaimant(events);
    if (recorded) claimants.add(recorded);
    for (const ev of events) {
        if (ev.event !== 'commented' || !ev.user || !claimants.has(ev.user.login)) continue;
        if (parseCommand(ev.body)) continue; // `/claim` itself is not progress
        progress = Math.max(progress, new Date(ev.created_at).getTime());
    }
    const expires = progress + CLAIM_HOURS * HOUR;
    return { pulls, expires, release: now >= expires, reason: pulls.length ? 'idle draft' : 'no progress' };
}

async function react(github, context, content) {
    await github.rest.reactions.createForIssueComment({
        ...repoArgs(context),
        comment_id: context.payload.comment.id,
        content,
    });
}

async function comment(github, context, number, body) {
    await github.rest.issues.createComment({ ...repoArgs(context), issue_number: number, body });
}

async function take(github, context, number, user) {
    await ensureLabel(github, context);
    await github.rest.issues.addLabels({ ...repoArgs(context), issue_number: number, labels: [LABEL] });
    try {
        await github.rest.issues.addAssignees({ ...repoArgs(context), issue_number: number, assignees: [user] });
    } catch {
        // Assignment can be refused; the label and the reply naming them still stand.
    }
}

async function release(github, context, issue, assignees) {
    if (assignees.length) {
        await github.rest.issues.removeAssignees({
            ...repoArgs(context),
            issue_number: issue.number,
            assignees,
        });
    }
    try {
        await github.rest.issues.removeLabel({ ...repoArgs(context), issue_number: issue.number, name: LABEL });
    } catch (e) {
        if (e.status !== 404) throw e;
    }
}

async function claim(github, context, now) {
    const issue = context.payload.issue;
    const user = context.payload.comment.user.login;
    const n = issue.number;
    const cache = new Map();
    const assignees = (issue.assignees || []).map((a) => a.login);

    if (assignees.includes(user)) {
        await react(github, context, '+1'); // already theirs
        return 'already yours';
    }

    let held = assignees.length > 0 || hasLabel(issue);
    if (held) {
        let maintained = false;
        for (const a of assignees) maintained = maintained || (await isMaintainer(github, context, a, cache));
        const timeline = await getTimeline(github, context, n);
        const status = maintained ? null : await claimStatus(github, context, issue, now, timeline);
        if (status && status.release) held = false;
        if (held) {
            if (!assignees.length && recordedClaimant(timeline) === user) {
                await react(github, context, '+1');
                return 'already yours';
            }
            await react(github, context, 'eyes');
            const who = assignees.length ? assignees.map((a) => '@' + a).join(', ') + ' has' : 'Someone has';
            const when = !status
                ? ''
                : status.reason === 'in review'
                  ? ' Its pull request is waiting for review.'
                  : ` The claim lapses on ${fmt(status.expires)} unless there is progress.`;
            await comment(github, context, n, `${who} claimed this already. You can coordinate with them here.${when}`);
            return 'held';
        }
        if (assignees.length) {
            await github.rest.issues.removeAssignees({ ...repoArgs(context), issue_number: n, assignees });
        }
    } else if (!hasLabel(issue, READY_LABEL)) {
        await react(github, context, 'eyes');
        await comment(github, context, n, `Self-service claims are open on issues labelled **${READY_LABEL}**.`);
        return 'not ready';
    } else {
        // Not claimed, but someone else's pull request may already be the claim.
        const timeline = await getTimeline(github, context, n);
        const other = linkedPulls(timeline, context, n).find((p) => p.user && p.user.login !== user);
        if (other) {
            await react(github, context, 'eyes');
            await comment(github, context, n, `${other.html_url || '#' + other.number} already covers this one.`);
            return 'covered';
        }
    }

    await take(github, context, n, user);
    await react(github, context, '+1');
    await comment(
        github,
        context,
        n,
        `Claimed by @${user}. Please open a draft PR that references #${n}, or post your progress here, ` +
            `within ${CLAIM_HOURS} h; the claim lapses otherwise. \`/unclaim\` releases it.`,
    );
    return 'claimed';
}

async function unclaim(github, context) {
    const issue = context.payload.issue;
    const user = context.payload.comment.user.login;
    const assignees = (issue.assignees || []).map((a) => a.login);
    if (!hasLabel(issue) && assignees.length === 0) {
        await react(github, context, '+1'); // nothing to release
        return 'nothing';
    }
    let allowed = assignees.includes(user) || (await isMaintainer(github, context, user));
    if (!allowed && assignees.length === 0) {
        allowed = recordedClaimant(await getTimeline(github, context, issue.number)) === user;
    }
    if (!allowed) {
        await react(github, context, 'eyes');
        await comment(
            github,
            context,
            issue.number,
            `Only the person who claimed this, or a maintainer, can release it, @${user}.`,
        );
        return 'refused';
    }
    await release(github, context, issue, assignees.includes(user) ? [user] : assignees);
    await react(github, context, '+1');
    await comment(github, context, issue.number, 'Released. This one is free again, so anyone can `/claim` it.');
    return 'released';
}

// The issue_comment event.
async function handleComment({ github, context, now = Date.now() }) {
    const { issue, comment: c } = context.payload;
    if (!issue || issue.pull_request || !c) return 'skip';
    if (issue.state !== 'open' || issue.locked) return 'skip';
    if (isBot(c.user)) return 'skip';
    const cmd = parseCommand(c.body);
    if (!cmd) return 'skip';
    return cmd === 'claim' ? claim(github, context, now) : unclaim(github, context);
}

// The pull_request_target event: an opened pull request claims each open issue in its own
// repository that it references and nobody holds yet, so a draft PR alone is enough.
async function handlePull({ github, context }) {
    const pull = context.payload.pull_request;
    if (!pull || pull.state !== 'open' || isBot(pull.user)) return [];
    const author = pull.user.login;
    const own = fullName(context);
    const claimed = [];
    for (const key of referencedIssues(pull.title, pull.body, own)) {
        const [repo, num] = key.split('#');
        const n = Number(num);
        if (repo !== own || n === pull.number) continue;
        let issue;
        try {
            ({ data: issue } = await github.rest.issues.get({ ...repoArgs(context), issue_number: n }));
        } catch (e) {
            if (e.status === 404 || e.status === 410) continue;
            throw e;
        }
        if (issue.pull_request || issue.state !== 'open' || issue.locked) continue;
        const assignees = (issue.assignees || []).map((a) => a.login);
        if (assignees.includes(author)) {
            if (!hasLabel(issue)) await take(github, context, n, author);
            continue;
        }
        if (assignees.length || hasLabel(issue)) {
            const timeline = await getTimeline(github, context, n);
            if (!assignees.length && recordedClaimant(timeline) === author) continue;
            const who = assignees.length ? assignees.map((a) => '@' + a).join(', ') : 'someone else';
            await comment(
                github,
                context,
                pull.number,
                `#${n} is already claimed by ${who}. If this duplicates their work, please close it or offer to help there.`,
            );
            continue;
        }
        const timeline = await getTimeline(github, context, n);
        const older = linkedPulls(timeline, context, n).find(
            (p) => p.repo.toLowerCase() === own && p.number < pull.number && p.user && p.user.login !== author,
        );
        if (older) {
            await comment(
                github,
                context,
                pull.number,
                `#${older.number} claimed #${n} first (the lowest-numbered open PR wins). Please close this one or offer to help there.`,
            );
            continue;
        }
        await take(github, context, n, author);
        await comment(
            github,
            context,
            n,
            `Claimed by @${author} through #${pull.number}. While it is a draft, the claim lapses after ` +
                `${CLAIM_HOURS} h without a push or a progress update here; once it is ready for review, it holds.`,
        );
        claimed.push(n);
    }
    return claimed;
}

// The daily sweep over open issues labelled `in progress`.
async function sweep({ github, context, now = Date.now(), dryRun = false }) {
    const issues = await github.paginate(github.rest.issues.listForRepo, {
        ...repoArgs(context),
        state: 'open',
        labels: LABEL,
        per_page: 100,
    });
    const cache = new Map();
    const released = [];
    for (const issue of issues) {
        if (issue.pull_request || issue.locked) continue;
        const assignees = (issue.assignees || []).map((a) => a.login);
        let maintained = false;
        for (const a of assignees) maintained = maintained || (await isMaintainer(github, context, a, cache));
        if (maintained) continue;
        const status = await claimStatus(github, context, issue, now);
        if (!status.release) continue;
        released.push(issue.number);
        if (dryRun) continue;
        await release(github, context, issue, assignees);
        await comment(
            github,
            context,
            issue.number,
            status.reason === 'no progress'
                ? `No draft PR or progress update in ${CLAIM_HOURS} h, so this one is free again. Anyone can \`/claim\` it.`
                : `Nothing has been pushed to the draft PR in ${CLAIM_HOURS} h, so this one is free again. Anyone can \`/claim\` it.`,
        );
    }
    return released;
}

module.exports = {
    LABEL,
    CLAIM_HOURS,
    parseCommand,
    referencedIssues,
    linkedPulls,
    recordedClaimant,
    claimStatus,
    handleComment,
    handlePull,
    sweep,
};
