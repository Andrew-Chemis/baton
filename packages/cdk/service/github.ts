// What GitHub knows that the board should show: each repo's open pull requests and issues, as the last sync reported them.
// The board holds no GitHub credential and calls nothing: `baton sync` (an agent, or a workflow in the repo) reads GitHub and
// posts a snapshot here. A snapshot replaces the repo's open set, so what closed or merged since simply disappears.
import { isDeepStrictEqual } from 'node:util';
import { GSI1 } from '../src/schema.ts';
import { boardEvent } from './activity.ts';
import type {
  CardView,
  GithubView,
  IssueInput,
  IssueView,
  LinkedCard,
  Priority,
  PullChecks,
  PullInput,
  PullMergeable,
  PullReview,
  PullView,
} from './api-types.ts';
import { execute, type Reply, type RequestCtx } from './engine.ts';
import { ApiError, badRequest, notFound } from './errors.ts';
import { VERDICT_ORDER, isBug, priorityOf, standingOf } from './github-model.ts';
import type { CardItem, GithubSyncItem, IssueItem, PullItem } from './items.ts';
import { GITHUB_INDEX, githubIndexSort, githubPartition, issueSort, pullSort, repoKey } from './keys.ts';
import { boardCards } from './projects.ts';
import { deleteItem, getItem, putItem, queryAll, transact, updateItem, type Deps, type TransactItem } from './store.ts';
import { asObject, normalizeRepo, requiredText, stringList } from './validate.ts';

const MAX_PULLS = 100;
const MAX_ISSUES = 300;
const MAX_FILES = 60;
const SYNC_SORT = 'SYNC';

type Stored = PullItem | IssueItem | GithubSyncItem;

function whole(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min)
    throw badRequest(`${field} must be a whole number${min > 0 ? ` of at least ${min}` : ''}.`);
  return value;
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value))
    throw badRequest(`${field} must be one of ${allowed.join(', ')}.`);
  return value as T;
}

const flag = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') throw badRequest(`${field} must be true or false.`);
  return value;
};

function link(value: unknown, field: string): string {
  const url = requiredText(value, field, 500);
  if (!url.startsWith('https://')) throw badRequest(`${field} must be an https URL.`);
  return url;
}

const CHECKS: readonly PullChecks[] = ['passing', 'failing', 'pending', 'none'];
const REVIEWS: readonly PullReview[] = ['approved', 'approved_stale', 'changes_requested', 'none'];
const MERGEABLE: readonly PullMergeable[] = ['clean', 'conflicts', 'unknown'];

function parsePull(input: unknown, i: number): PullInput {
  const at = `pulls[${i}]`;
  const p = asObject(input, at);
  return {
    number: whole(p.number, `${at}.number`, 1),
    title: requiredText(p.title, `${at}.title`, 300),
    url: link(p.url, `${at}.url`),
    author: requiredText(p.author, `${at}.author`, 100),
    authorIsBot: flag(p.authorIsBot, `${at}.authorIsBot`),
    draft: flag(p.draft, `${at}.draft`),
    headRef: requiredText(p.headRef, `${at}.headRef`, 255),
    baseRef: requiredText(p.baseRef, `${at}.baseRef`, 255),
    labels: stringList(p.labels, `${at}.labels`, 50, 100),
    additions: whole(p.additions, `${at}.additions`),
    deletions: whole(p.deletions, `${at}.deletions`),
    changedFiles: whole(p.changedFiles, `${at}.changedFiles`),
    files: stringList(p.files, `${at}.files`, MAX_FILES, 400),
    filesTruncated: flag(p.filesTruncated, `${at}.filesTruncated`),
    checks: oneOf(p.checks, `${at}.checks`, CHECKS),
    failingChecks: stringList(p.failingChecks, `${at}.failingChecks`, 20, 200),
    review: oneOf(p.review, `${at}.review`, REVIEWS),
    reviewers: stringList(p.reviewers, `${at}.reviewers`, 20, 100),
    mergeable: oneOf(p.mergeable, `${at}.mergeable`, MERGEABLE),
    createdAt: whole(p.createdAt, `${at}.createdAt`),
    updatedAt: whole(p.updatedAt, `${at}.updatedAt`),
  };
}

function parseIssue(input: unknown, i: number): IssueInput {
  const at = `issues[${i}]`;
  const p = asObject(input, at);
  return {
    number: whole(p.number, `${at}.number`, 1),
    title: requiredText(p.title, `${at}.title`, 300),
    url: link(p.url, `${at}.url`),
    author: requiredText(p.author, `${at}.author`, 100),
    labels: stringList(p.labels, `${at}.labels`, 50, 100),
    comments: whole(p.comments, `${at}.comments`),
    createdAt: whole(p.createdAt, `${at}.createdAt`),
    updatedAt: whole(p.updatedAt, `${at}.updatedAt`),
  };
}

function list<T>(value: unknown, field: string, max: number, parse: (item: unknown, i: number) => T): T[] {
  if (!Array.isArray(value)) throw badRequest(`${field} must be a list (an empty one when the repo has none open).`);
  if (value.length > max) throw badRequest(`${field} may hold at most ${max} entries; send the ${max} most recent.`);
  const out = value.map(parse);
  const numbers = new Set(out.map((item) => (item as { number: number }).number));
  if (numbers.size !== out.length) throw badRequest(`${field} names a number twice.`);
  return out;
}

const repoOf = (deps: Deps, repo: string) => getItem<{ projectId: string }>(deps, repoKey(repo));

const unregistered = (repo: string) =>
  new ApiError(
    'repo_unregistered',
    `Repo ${repo} belongs to no project, so the board has nowhere to show its pull requests and issues. Register it: run \`baton project register --name <project>\` from a checkout of the repo.`,
  );

const storedOf = (deps: Deps, repo: string) =>
  queryAll<Stored>(deps, {
    KeyConditionExpression: '#pk = :pk',
    ExpressionAttributeNames: { '#pk': 'PK' },
    ExpressionAttributeValues: { ':pk': githubPartition(repo) },
  });

const keysOf = (repo: string, projectId: string, sort: string) => ({
  PK: githubPartition(repo),
  SK: sort,
  GSI1PK: GITHUB_INDEX,
  GSI1SK: githubIndexSort(projectId, `${repo}#${sort}`),
  repo,
  projectId,
});

const CHUNK = 25;

/**
 * Replaces what the board knows of a repo's open pull requests and issues. Safe to repeat: an item the snapshot leaves as it
 * was is not written again, and a priority a person set on an issue survives.
 */
export async function syncGithub(deps: Deps, ctx: RequestCtx, input: unknown): Promise<Reply> {
  const body = asObject(input);
  const repo = normalizeRepo(body.repo);
  const pulls = list(body.pulls, 'pulls', MAX_PULLS, parsePull);
  const issues = list(body.issues, 'issues', MAX_ISSUES, parseIssue);
  const mapped = await repoOf(deps, repo);
  if (!mapped) throw unregistered(repo);
  const { projectId } = mapped;
  const now = deps.now();

  const before = new Map((await storedOf(deps, repo)).map((item) => [item.SK, item]));
  const after = new Map<string, PullItem | IssueItem>();
  for (const pull of pulls) {
    const sort = pullSort(pull.number);
    after.set(sort, { ...keysOf(repo, projectId, sort), type: 'gh-pull', ...pull });
  }
  for (const issue of issues) {
    const sort = issueSort(issue.number);
    const was = before.get(sort);
    const override = was?.type === 'gh-issue' ? was.priorityOverride : undefined;
    after.set(sort, {
      ...keysOf(repo, projectId, sort),
      type: 'gh-issue',
      ...issue,
      ...(override === undefined ? {} : { priorityOverride: override }),
    });
  }

  const writes: TransactItem[] = [];
  const opened = { pulls: [] as number[], issues: [] as number[] };
  const closed = { pulls: [] as number[], issues: [] as number[] };
  for (const [sort, item] of after) {
    const was = before.get(sort);
    if (!was) (item.type === 'gh-pull' ? opened.pulls : opened.issues).push(item.number);
    if (!was || !isDeepStrictEqual(was, item)) writes.push(putItem(item));
  }
  for (const [sort, was] of before) {
    if (was.type === 'gh-sync' || after.has(sort)) continue;
    (was.type === 'gh-pull' ? closed.pulls : closed.issues).push(was.number);
    writes.push(deleteItem({ PK: was.PK, SK: was.SK }));
  }
  const mark: GithubSyncItem = { ...keysOf(repo, projectId, SYNC_SORT), type: 'gh-sync', syncedAt: now, by: ctx.actor };
  writes.push(putItem(mark));
  const changed = opened.pulls.length + opened.issues.length + closed.pulls.length + closed.issues.length > 0;
  // The first sync of a repo would otherwise announce every open issue as new.
  if (changed && before.size > 0) {
    writes.push(
      boardEvent(
        ctx.actor,
        now,
        {
          type: 'github_synced',
          payload: {
            repo,
            pullsOpened: opened.pulls,
            pullsClosed: closed.pulls,
            issuesOpened: opened.issues,
            issuesClosed: closed.issues,
          },
        },
        { projectId },
      ),
    );
  }
  for (let i = 0; i < writes.length; i += CHUNK) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the mark and the event go last, after the items they describe
    await transact(deps, writes.slice(i, i + CHUNK));
  }
  return {
    status: 200,
    body: { repo, projectId, syncedAt: now, pulls: pulls.length, issues: issues.length, opened, closed },
  };
}

const linked = (card: CardItem | CardView): LinkedCard => ({
  id: card.id,
  key: card.key ?? null,
  title: card.title,
  column: card.column,
});

/** The card whose claim is, or last was, on the pull request's branch; a live claim wins over a past one. */
function cardOfPull(cards: CardItem[], pull: PullItem): LinkedCard | null {
  const sameRepo = cards.filter((c) => c.repo === pull.repo);
  const found =
    sameRepo.find((c) => c.claim?.branch === pull.headRef) ??
    sameRepo.find((c) => c.lastClaim?.branch === pull.headRef) ??
    sameRepo.find((c) => c.links.includes(pull.url));
  return found ? linked(found) : null;
}

/** The key of the card made for an issue. */
export const issueCardKey = (repo: string, number: number) => `${repo}/issue-${number}`;

function cardOfIssue(cards: CardItem[], issue: IssueItem): LinkedCard | null {
  const key = issueCardKey(issue.repo, issue.number);
  const found = cards.find((c) => c.key === key) ?? cards.find((c) => c.links.includes(issue.url));
  return found ? linked(found) : null;
}

function toPullView(item: PullItem, cards: CardItem[]): PullView {
  const { PK: _pk, SK: _sk, GSI1PK: _g1, GSI1SK: _g2, type: _type, ...pull } = item;
  return { ...pull, ...standingOf(pull), card: cardOfPull(cards, item) };
}

function toIssueView(item: IssueItem, cards: CardItem[]): IssueView {
  const { PK: _pk, SK: _sk, GSI1PK: _g1, GSI1SK: _g2, type: _type, priorityOverride, ...issue } = item;
  const derived = priorityOf(issue);
  return {
    ...issue,
    bug: isBug(issue),
    priority: priorityOverride ?? derived.priority,
    priorityFrom: priorityOverride === undefined ? derived.from : 'board',
    card: cardOfIssue(cards, item),
  };
}

/** Synced pull requests and issues, for one project or every live one. */
export async function listGithub(deps: Deps, query: { project?: string | undefined }): Promise<GithubView> {
  const items = await queryAll<Stored>(deps, {
    IndexName: GSI1.name,
    KeyConditionExpression: query.project ? '#pk = :pk AND begins_with(#sk, :project)' : '#pk = :pk',
    ExpressionAttributeNames: query.project ? { '#pk': GSI1.pk, '#sk': GSI1.sk } : { '#pk': GSI1.pk },
    ExpressionAttributeValues: {
      ':pk': GITHUB_INDEX,
      ...(query.project ? { ':project': githubIndexSort(query.project, '') } : {}),
    },
  });
  const projects = [...new Set(items.map((item) => item.projectId))];
  const boards = new Map(await Promise.all(projects.map(async (id) => [id, await boardCards(deps, id)] as const)));
  const cardsOf = (item: Stored) => boards.get(item.projectId) ?? [];
  const pulls = items
    .filter((item): item is PullItem => item.type === 'gh-pull')
    .map((item) => toPullView(item, cardsOf(item)))
    .toSorted(
      (a, b) =>
        VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) ||
        a.createdAt - b.createdAt ||
        a.number - b.number,
    );
  const issues = items
    .filter((item): item is IssueItem => item.type === 'gh-issue')
    .map((item) => toIssueView(item, cardsOf(item)))
    .toSorted((a, b) => a.priority - b.priority || a.createdAt - b.createdAt || a.number - b.number);
  const repos = items
    .filter((item): item is GithubSyncItem => item.type === 'gh-sync')
    .map(({ repo, projectId, syncedAt, by }) => ({ repo, projectId, syncedAt, by }))
    .toSorted((a, b) => a.repo.localeCompare(b.repo));
  return { repos, pulls, issues };
}

/** Sets an issue's priority on the board, or with `null` hands it back to its labels. */
export function prioritizeIssue(deps: Deps, ctx: RequestCtx, input: unknown): Promise<Reply> {
  const body = asObject(input);
  const repo = normalizeRepo(body.repo);
  const number = whole(body.number, 'number', 1);
  if (body.priority !== null && ![0, 1, 2, 3].includes(body.priority as number))
    throw badRequest('priority must be 0 (urgent), 1 (high), 2 (medium), 3 (low), or null to follow the labels again.');
  const priority = body.priority as Priority | null;
  return execute(deps, ctx, async (now) => {
    const key = { PK: githubPartition(repo), SK: issueSort(number) };
    const item = await getItem<IssueItem>(deps, key);
    if (!item) {
      throw notFound(
        `The board knows no open issue ${repo}#${number}. Run \`baton sync\` from a checkout of the repo, then try again.`,
      );
    }
    const next: IssueItem = { ...item, priorityOverride: priority ?? undefined };
    const boards = await boardCards(deps, item.projectId);
    return {
      items: [
        updateItem(
          key,
          priority === null
            ? { expr: 'REMOVE #p', names: { '#p': 'priorityOverride' } }
            : { expr: 'SET #p = :p', names: { '#p': 'priorityOverride' }, values: { ':p': priority } },
        ),
        boardEvent(
          ctx.actor,
          now,
          { type: 'issue_prioritized', payload: { repo, number, title: item.title, priority } },
          { projectId: item.projectId },
        ),
      ],
      reply: { status: 200, body: { issue: toIssueView(next, boards) } },
      classify: (c) =>
        c.failed(0) ? notFound(`Issue ${repo}#${number} closed while this was being set. Nothing changed.`) : undefined,
    };
  });
}
