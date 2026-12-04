// `baton sync` reads GitHub's REST API and posts the snapshot; `baton activity` reads the feed. GitHub is answered from a
// table here; the board is the real service.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { checksOf, reviewOf } from '../src/github.ts';
import { REPO, startWorld, type World } from './harness.ts';

let w: World;
let checkout: string;
beforeAll(async () => {
  w = await startWorld();
  checkout = w.repo();
  await w.baton(['project', 'register', '--name', 'Widgets'], { cwd: checkout });
});
afterAll(async () => w.close());

const SHA = 'abc123';
const listedPull = {
  number: 12,
  title: 'Add retries',
  html_url: `https://github.com/${REPO}/pull/12`,
  user: { login: 'nova-bot', type: 'User' },
  draft: false,
  head: { ref: 'feat/retries', sha: SHA },
  base: { ref: 'main' },
  labels: [{ name: 'automerge' }],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
};

function github(over: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const table: Record<string, unknown> = {
    [`repos/${REPO}/pulls?state=open&sort=updated&direction=desc&per_page=100`]: [listedPull],
    [`repos/${REPO}/pulls/12`]: {
      additions: 30,
      deletions: 4,
      changed_files: 2,
      mergeable: true,
      mergeable_state: 'clean',
    },
    [`repos/${REPO}/pulls/12/files?per_page=100`]: [{ filename: 'src/retry.ts' }, { filename: 'test/retry.test.ts' }],
    [`repos/${REPO}/pulls/12/reviews?per_page=100`]: [
      { user: { login: 'sam' }, state: 'APPROVED', commit_id: SHA },
      { user: { login: 'nova-bot' }, state: 'APPROVED', commit_id: SHA },
    ],
    [`repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: {
      check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    },
    [`repos/${REPO}/commits/${SHA}/status`]: { state: 'pending', statuses: [] },
    [`repos/${REPO}/issues?state=open&per_page=100&page=1`]: [
      {
        number: 3,
        title: 'Crash on empty input',
        html_url: `https://github.com/${REPO}/issues/3`,
        user: { login: 'sam' },
        labels: [{ name: 'bug' }, 'P1'],
        comments: 2,
        created_at: '2025-12-01T00:00:00Z',
        updated_at: '2025-12-02T00:00:00Z',
      },
      { number: 12, title: 'Add retries', html_url: 'x', user: { login: 'nova-bot' }, pull_request: {}, labels: [] },
    ],
    ...over,
  };
  return {
    asked,
    get: (path: string) => {
      asked.push(path);
      if (!(path in table)) return Promise.reject(new Error(`no answer for ${path}`));
      return Promise.resolve(table[path]);
    },
  };
}

describe('baton sync', () => {
  test('posts the repo’s open pull requests and issues, and the board reads them', async () => {
    const gh = github();
    const out = await w.baton(['sync'], { cwd: checkout, github: gh.get });
    expect(out.code).toBe(0);
    expect(out.json).toMatchObject({ repo: REPO, pulls: 1, issues: 1 });
    const view = (await w.board.as({ human: 'owner@example.test' }).get('/github')).body;
    expect(view.pulls[0]).toMatchObject({
      number: 12,
      author: 'nova-bot',
      authorIsBot: false,
      headRef: 'feat/retries',
      files: ['src/retry.ts', 'test/retry.test.ts'],
      filesTruncated: false,
      checks: 'passing',
      review: 'approved',
      reviewers: ['sam'],
      mergeable: 'clean',
      verdict: 'ready_to_merge',
      createdAt: Date.parse('2026-01-01T00:00:00Z'),
    });
    // The issues endpoint lists pull requests too; only the real issue arrives.
    expect(view.issues.map((i: any) => [i.number, i.priority, i.bug, i.labels])).toEqual([[3, 1, true, ['bug', 'P1']]]);
  });

  test('--repo syncs a repo other than the checkout’s, and an unregistered one is refused before GitHub is asked', async () => {
    const gh = github();
    const out = await w.baton(['sync', '--repo', 'acme/elsewhere'], { github: gh.get });
    expect(out.code).toBe(1);
    expect(out.error.code).toBe('repo_unregistered');
    expect(gh.asked).toEqual([]);
  });

  test('a GitHub failure stops the sync and leaves the board as it was', async () => {
    const gh = github();
    const failing = (path: string) =>
      path.endsWith('/files?per_page=100') ? Promise.reject(new Error('boom')) : gh.get(path);
    const out = await w.baton(['sync'], { cwd: checkout, github: failing });
    expect(out.code).toBe(1);
    expect((await w.board.as({ human: 'owner@example.test' }).get('/github')).body.pulls).toHaveLength(1);
  });
});

describe('reading GitHub', () => {
  test('checks: failing wins over pending, pending over passing, and no checks is its own answer', () => {
    const run = (status: string, conclusion: string | null, name = 'ci') => ({ name, status, conclusion });
    expect(checksOf({ check_runs: [run('completed', 'success'), run('completed', 'skipped')] }, {})).toEqual({
      checks: 'passing',
      failingChecks: [],
    });
    expect(checksOf({ check_runs: [run('in_progress', null), run('completed', 'failure', 'lint')] }, {})).toEqual({
      checks: 'failing',
      failingChecks: ['lint'],
    });
    expect(checksOf({ check_runs: [run('queued', null)] }, {}).checks).toBe('pending');
    expect(checksOf({ check_runs: [] }, { statuses: [{ context: 'deploy', state: 'error' }] })).toEqual({
      checks: 'failing',
      failingChecks: ['deploy'],
    });
    expect(checksOf({}, {}).checks).toBe('none');
  });

  test('reviews: the latest per reviewer counts, the author’s never, and an approval before the last push is stale', () => {
    const r = (login: string, state: string, commit_id = 'head') => ({ user: { login }, state, commit_id });
    expect(reviewOf([r('sam', 'CHANGES_REQUESTED'), r('sam', 'APPROVED')], 'nova', 'head')).toEqual({
      review: 'approved',
      reviewers: ['sam'],
    });
    expect(reviewOf([r('sam', 'APPROVED'), r('kim', 'CHANGES_REQUESTED')], 'nova', 'head')).toEqual({
      review: 'changes_requested',
      reviewers: ['kim'],
    });
    expect(reviewOf([r('sam', 'APPROVED', 'old')], 'nova', 'head').review).toBe('approved_stale');
    expect(reviewOf([r('nova', 'APPROVED'), r('sam', 'COMMENTED')], 'nova', 'head').review).toBe('none');
    expect(reviewOf([r('sam', 'APPROVED'), r('sam', 'DISMISSED')], 'nova', 'head').review).toBe('none');
  });
});

describe('baton activity', () => {
  test('lists this repo’s project newest first; --all reads the whole board', async () => {
    await w.baton(['create', '--title', 'Seen in the feed', '--key', 'feed'], { cwd: checkout });
    const mine = await w.baton(['activity', '--limit', '5'], { cwd: checkout });
    expect(mine.code).toBe(0);
    expect(mine.json.events.some((e: any) => e.type === 'created' && e.card.title === 'Seen in the feed')).toBe(true);
    const all = await w.baton(['activity', '--all']);
    expect(all.json.events.some((e: any) => e.type === 'agent_created')).toBe(true);
  });
});
