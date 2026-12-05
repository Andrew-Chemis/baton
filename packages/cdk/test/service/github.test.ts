// GitHub on the board: a sync replaces a repo's open pull requests and issues, the board says where each pull request
// stands and whose move it is, ranks issues, and ties both to cards.
import { beforeAll, describe, expect, test } from 'vitest';
import { globToRegExp, priorityOf, standingOf } from '../../service/github-model.ts';
import type { PullInput } from '../../service/api-types.ts';
import { REPO, claimBody, newCard, seeded, type Caller, type Seeded } from '../support/board.ts';

const pull = (over: Partial<PullInput> = {}): PullInput => ({
  number: 7,
  title: 'Add the thing',
  url: 'https://github.com/acme/widgets/pull/7',
  author: 'nova',
  authorIsBot: false,
  draft: false,
  headRef: 'feature/one',
  baseRef: 'main',
  labels: [],
  additions: 40,
  deletions: 5,
  changedFiles: 2,
  files: ['src/thing.ts', 'test/thing.test.ts'],
  filesTruncated: false,
  checks: 'passing',
  failingChecks: [],
  review: 'none',
  reviewers: [],
  mergeable: 'clean',
  createdAt: 1000,
  updatedAt: 2000,
  ...over,
});

const issue = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/widgets/issues/${number}`,
  author: 'sam',
  labels: [],
  comments: 0,
  createdAt: 1000 + number,
  updatedAt: 2000,
  ...over,
});

describe('where a pull request stands', () => {
  const cases: [string, Partial<PullInput>, string, RegExp][] = [
    ['a draft goes back to its author', { draft: true }, 'draft', /draft/],
    ['conflicts come before checks', { mergeable: 'conflicts', checks: 'failing' }, 'conflicts', /main/],
    [
      'failing checks name the checks',
      { checks: 'failing', failingChecks: ['lint', 'test'] },
      'checks_failing',
      /lint, test/,
    ],
    ['requested changes', { review: 'changes_requested', reviewers: ['sam'] }, 'changes_requested', /sam/],
    ['running checks wait on nobody', { checks: 'pending' }, 'checks_pending', /running/],
    ['green code nobody approved needs a person', {}, 'needs_approval', /nobody has approved/],
    ['approved and green can merge', { review: 'approved', reviewers: ['sam'] }, 'ready_to_merge', /approved by sam/],
    ['an approval before the last push does not count', { review: 'approved_stale' }, 'needs_approval', /last push/],
    ['docs only can merge unread', { files: ['README.md', 'docs/guide.md'] }, 'ready_to_merge', /only docs/],
    [
      'a bot’s dependency update can merge unread',
      { authorIsBot: true, files: ['package.json', 'pnpm-lock.yaml'] },
      'ready_to_merge',
      /dependency update/,
    ],
    ['a person’s manifest change is read', { files: ['package.json'] }, 'needs_approval', /nobody/],
    ['an automerge label lets code through', { labels: ['automerge'] }, 'ready_to_merge', /automerge/],
    [
      'a sensitive path beats an automerge label',
      { labels: ['automerge'], files: ['.github/workflows/ci.yml', 'src/a.ts'] },
      'needs_approval',
      /\.github\/workflows\/ci\.yml/,
    ],
    [
      'a human label beats an approval',
      { review: 'approved', labels: ['needs-human'] },
      'needs_approval',
      /needs-human/,
    ],
    [
      'a large change is read even when it is docs',
      { files: ['docs/big.md'], additions: 900 },
      'needs_approval',
      /905 lines/,
    ],
    [
      'an approval covers a sensitive path',
      { review: 'approved', files: ['infra/stack.ts'] },
      'ready_to_merge',
      /approved/,
    ],
    ['no checks at all is said out loud', { review: 'approved', checks: 'none' }, 'ready_to_merge', /approved/],
  ];
  test.each(cases)('%s', (_name, over, verdict, reason) => {
    const standing = standingOf(pull(over));
    expect(standing.verdict).toBe(verdict);
    expect(standing.reasons.join('; ')).toMatch(reason);
  });

  test('globs: a double star crosses directories and matches at the root, a single star stays in one', () => {
    expect(globToRegExp('**/*.md').test('README.md')).toBe(true);
    expect(globToRegExp('**/*.md').test('a/b/c.md')).toBe(true);
    expect(globToRegExp('docs/**').test('docs/a/b.txt')).toBe(true);
    expect(globToRegExp('docs/*').test('docs/a/b.txt')).toBe(false);
    expect(globToRegExp('**/infra/**').test('apps/web/infra/src/x.ts')).toBe(true);
    expect(globToRegExp('**/*.tf').test('main.tfx')).toBe(false);
  });
});

describe('how urgent an issue is', () => {
  test.each([
    [['P0'], 0, 'label'],
    [['priority: high', 'bug'], 1, 'label'],
    [['p3', 'p1'], 1, 'label'],
    [['security'], 1, 'default'],
    [['bug'], 2, 'default'],
    [['enhancement'], 3, 'default'],
    [[], 3, 'default'],
  ] as const)('%j is %i from its %s', (labels, priority, from) => {
    expect(priorityOf({ labels: [...labels] })).toEqual({ priority, from });
  });
});

describe('sync', () => {
  let s: Seeded;
  let agent: Caller;
  beforeAll(async () => {
    s = await seeded();
    agent = s.board.as({ agent: 'a1' });
  });
  const sync = (pulls: unknown[], issues: unknown[]) => agent.post('/github/sync', { repo: REPO, pulls, issues });
  const github = async (query = '') => (await s.human.get(`/github${query}`)).body;

  test('a repo no project holds is refused, saying how to register it', async () => {
    const out = await agent.post('/github/sync', { repo: 'acme/unknown', pulls: [], issues: [] });
    expect(out.body.code).toBe('repo_unregistered');
    expect(out.body.message).toContain('baton project register');
  });

  test('a malformed snapshot is refused naming the field', async () => {
    expect((await sync([{ ...pull(), checks: 'green' }], [])).body.message).toContain('pulls[0].checks');
    expect((await sync([pull(), pull()], [])).body.message).toContain('twice');
    expect((await agent.post('/github/sync', { repo: REPO, pulls: [] })).body.message).toContain('issues');
  });

  test('the first sync stores the open set; the board ties a pull request to the card on its branch and ranks issues', async () => {
    const card = await newCard(s.human, { title: 'The thing', key: 'the-thing' });
    await agent.post(`/cards/${card.id}/claim`, claimBody({ branch: 'feature/one', to: 'in_progress' }));
    await newCard(s.human, { title: 'Fix issue 2', key: 'issue-2' });
    const out = await sync(
      [pull(), pull({ number: 8, headRef: 'docs/readme', files: ['README.md'], title: 'Docs' })],
      [issue(1, { labels: ['enhancement'] }), issue(2, { labels: ['bug'] }), issue(3, { labels: ['P0'] })],
    );
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ repo: REPO, projectId: s.projectId, pulls: 2, issues: 3 });
    const view = await github(`?project=${s.projectId}`);
    expect(view.repos).toEqual([
      { repo: REPO, projectId: s.projectId, syncedAt: expect.any(Number), by: { kind: 'agent', id: 'a1' } },
    ]);
    expect(view.pulls.map((p: any) => [p.number, p.verdict])).toEqual([
      [7, 'needs_approval'],
      [8, 'ready_to_merge'],
    ]);
    expect(view.pulls[0].card).toEqual({
      id: card.id,
      key: `${REPO}/the-thing`,
      title: 'The thing',
      column: 'in_progress',
    });
    expect(view.pulls[1].card).toBeNull();
    expect(view.issues.map((i: any) => [i.number, i.priority, i.priorityFrom, i.bug])).toEqual([
      [3, 0, 'label', false],
      [2, 2, 'default', true],
      [1, 3, 'default', false],
    ]);
    expect(view.issues[1].card).toMatchObject({ key: `${REPO}/issue-2` });
    // The first sync does not announce every open item as new.
    const feed = (await s.human.get('/activity')).body.events;
    expect(feed.some((e: any) => e.type === 'github_synced')).toBe(false);
    // An agent reads the same thing, and the board-wide view holds it too.
    expect((await agent.get('/github')).body.pulls).toHaveLength(2);
  });

  test('a priority set on the board outranks the labels, survives a sync, and is recorded', async () => {
    const set = await s.human.post('/github/priority', { repo: REPO, number: 1, priority: 0 });
    expect(set.body.issue).toMatchObject({ number: 1, priority: 0, priorityFrom: 'board' });
    await sync([pull()], [issue(1, { labels: ['enhancement'] }), issue(2, { labels: ['bug'] }), issue(4)]);
    const view = await github();
    expect(view.issues.map((i: any) => [i.number, i.priority, i.priorityFrom])).toEqual([
      [1, 0, 'board'],
      [2, 2, 'default'],
      [4, 3, 'default'],
    ]);
    // The second sync closed pull request 8 and issue 3 and opened issue 4.
    expect(view.pulls.map((p: any) => p.number)).toEqual([7]);
    const feed = (await s.human.get(`/activity?project=${s.projectId}`)).body.events;
    expect(feed.find((e: any) => e.type === 'github_synced').payload).toEqual({
      repo: REPO,
      pullsOpened: [],
      pullsClosed: [8],
      issuesOpened: [4],
      issuesClosed: [3],
    });
    expect(feed.find((e: any) => e.type === 'issue_prioritized')).toMatchObject({
      actor: { kind: 'human' },
      payload: { repo: REPO, number: 1, priority: 0, title: 'Issue 1' },
    });
    const back = await s.human.post('/github/priority', { repo: REPO, number: 1, priority: null });
    expect(back.body.issue).toMatchObject({ priority: 3, priorityFrom: 'default' });
    expect((await s.human.post('/github/priority', { repo: REPO, number: 99, priority: 1 })).body.code).toBe(
      'not_found',
    );
    expect((await s.human.post('/github/priority', { repo: REPO, number: 1, priority: 9 })).body.code).toBe(
      'invalid_request',
    );
  });

  test('a sync that changes nothing writes no event, and one of a hundred items goes through', async () => {
    const before = (await s.human.get('/activity')).body.events.length;
    await sync([pull()], [issue(1, { labels: ['enhancement'] }), issue(2, { labels: ['bug'] }), issue(4)]);
    expect((await s.human.get('/activity')).body.events.length).toBe(before);
    const many = Array.from({ length: 120 }, (_, i) => issue(100 + i));
    expect((await sync([], many)).body).toMatchObject({ pulls: 0, issues: 120 });
    expect((await github()).issues).toHaveLength(120);
    expect((await sync([], [])).body.closed.issues).toHaveLength(120);
    expect(await github()).toMatchObject({ pulls: [], issues: [] });
  });
});
