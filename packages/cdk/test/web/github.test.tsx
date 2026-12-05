// The pages a person reads GitHub and the feed on: pull requests sorted by whose move they are, issues by priority, and the
// activity feed a page at a time. What waits on a person is worked out in needs.ts and checked here without a page.
import { describe, expect, test } from 'vitest';
import { Activity } from '../../web/src/activity.tsx';
import { Issues, Pulls } from '../../web/src/github.tsx';
import { needsOf, waitingOnAgents } from '../../web/src/needs.ts';
import { button, choose, mount, projectView, stubApi, until, useWebEnv, view } from './support.tsx';

const NOW = Date.now();
const at = (path: string, query = '') => ({ path, query: new URLSearchParams(query) });

const pull = (number: number, verdict: string, over: object = {}) => ({
  repo: 'acme/widgets',
  projectId: 'p1',
  number,
  title: `Pull ${number}`,
  url: `https://github.com/acme/widgets/pull/${number}`,
  author: 'nova',
  authorIsBot: false,
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  verdict,
  reasons: [`why ${number}`],
  updatedAt: NOW - number * 1000,
  card: null,
  ...over,
});
const issue = (number: number, priority: number, over: object = {}) => ({
  repo: 'acme/widgets',
  projectId: 'p1',
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/widgets/issues/${number}`,
  author: 'sam',
  labels: [],
  comments: 0,
  bug: false,
  priority,
  priorityFrom: 'default',
  createdAt: NOW - 86_400_000,
  updatedAt: NOW,
  card: null,
  ...over,
});
const synced = [{ repo: 'acme/widgets', projectId: 'p1', syncedAt: NOW - 60_000, by: { kind: 'agent', id: 'nova' } }];
const projects = { projects: [projectView('p1', { name: 'Widgets' })] };

useWebEnv('/pulls');

describe('what needs a person', () => {
  const claim = {
    agentId: 'nova',
    branch: 'feat/x',
    worktree: '/w',
    claimedAt: NOW - 3_600_000,
    heartbeatAt: NOW - 2_400_000,
    leaseUntil: NOW - 1_800_000,
    stale: true,
  };
  test('approvals and merges first, then reviews, blocked, stale and unowned; the longest wait first within a kind', () => {
    const cards = [
      view({ id: 'un', column: 'in_progress', state: 'unowned', updatedAt: NOW - 5000 }),
      view({ id: 'st', column: 'in_progress', state: 'stale', claim }),
      view({ id: 'bl', column: 'blocked' }),
      view({ id: 'rv', column: 'in_review', updatedAt: NOW - 1000 }),
      view({ id: 'rv-old', column: 'in_review', updatedAt: NOW - 9000 }),
      view({ id: 'has-pull', column: 'in_review' }),
      view({ id: 'plain', column: 'ready' }),
    ];
    const pulls = [
      pull(1, 'ready_to_merge'),
      pull(2, 'needs_approval', { card: { id: 'has-pull', key: null, title: 'x', column: 'in_review' } }),
      pull(3, 'checks_failing'),
    ];
    const needs = needsOf(cards as never, pulls as never, NOW);
    expect(needs.map((n) => n.id)).toEqual([
      'pull:acme/widgets#2',
      'pull:acme/widgets#1',
      'card:rv-old',
      'card:rv',
      'card:bl',
      'card:st',
      'card:un',
    ]);
    expect(needs[0]).toMatchObject({ kind: 'approve', external: true, cardHref: '/p/p1?card=has-pull' });
    expect(needs.find((n) => n.id === 'card:st')?.detail).toBe('nova has been silent for 40m on feat/x');
  });

  test('a card a person sent back or wrote on, and a pull request that is not ready, wait on an agent', () => {
    const cards = [
      view({ id: 'back', reopened: true }),
      view({ id: 'note', unread: true, lastAgentId: 'orion', column: 'in_review' }),
      view({ id: 'held', unread: true, state: 'claimed' }),
    ];
    const waiting = waitingOnAgents(cards as never, [pull(3, 'checks_failing'), pull(4, 'ready_to_merge')] as never);
    expect(waiting.map((w) => w.id)).toEqual(['card:back', 'card:note', 'pull:acme/widgets#3']);
    expect(waiting[1]?.detail).toBe('comment not yet read by orion');
    // The card with an unread comment is the agent's move, so it is not also asked of the person.
    expect(needsOf(cards as never, [], NOW)).toEqual([]);
  });
});

describe('pull requests page', () => {
  test('groups by whose move it is and says why', async () => {
    stubApi({
      'GET /projects': projects,
      'GET /github': {
        repos: synced,
        issues: [],
        pulls: [
          pull(1, 'needs_approval', { card: { id: 'c9', key: null, title: 'The card', column: 'in_review' } }),
          pull(2, 'ready_to_merge'),
          pull(3, 'checks_pending'),
          pull(4, 'checks_failing'),
          pull(5, 'draft'),
        ],
      },
    });
    const root = await mount(<Pulls route={at('/pulls')} />);
    await until(() => root.querySelector('[data-pull]'), 'the pull requests');
    const groups = [...root.querySelectorAll('section.panel-card')].map((s) => [
      s.getAttribute('aria-label'),
      [...s.querySelectorAll<HTMLElement>('[data-pull]')].map((p) => p.dataset.pull),
    ]);
    expect(groups).toEqual([
      ['Needs your approval', ['acme/widgets#1']],
      ['Ready to merge', ['acme/widgets#2']],
      ['Waiting on checks', ['acme/widgets#3']],
      ['Back with the author', ['acme/widgets#4', 'acme/widgets#5']],
    ]);
    const first = root.querySelector('[data-pull="acme/widgets#1"]') as HTMLElement;
    expect(first.querySelector('.pull-why')?.textContent).toBe('needs approval why 1');
    expect(first.querySelector('a[href="/p/p1?card=c9"]')?.textContent).toBe('card: The card');
    expect(root.querySelector('.synced')?.textContent).toMatch(/acme\/widgets 1m ago/);
  });

  test('says how to sync when nothing has been', async () => {
    stubApi({ 'GET /projects': projects, 'GET /github': { repos: [], pulls: [], issues: [] } });
    const root = await mount(<Pulls route={at('/pulls')} />);
    await until(() => root.querySelector('.empty-state'), 'the hint');
    expect(root.querySelector('.empty-state')?.textContent).toMatch(/baton sync/);
  });

  test('asks for one project when the address names it', async () => {
    const calls = stubApi({ 'GET /projects': projects, 'GET /github': { repos: synced, pulls: [], issues: [] } });
    const root = await mount(<Pulls route={at('/pulls', 'project=p1')} />);
    await until(() => root.querySelector('.quiet'), 'the empty list');
    expect(calls.some((c) => c.path === '/api/human/github?project=p1')).toBe(true);
  });
});

describe('issues page', () => {
  const issues = [
    issue(1, 0, { bug: true, labels: ['bug', 'P0'], priorityFrom: 'label' }),
    issue(2, 1, { priorityFrom: 'board', card: { id: 'c2', key: null, title: 'Card', column: 'in_progress' } }),
    issue(3, 3),
  ];

  test('lists issues with their priority, bugs marked, and the card each one has', async () => {
    stubApi({ 'GET /projects': projects, 'GET /github': { repos: synced, pulls: [], issues } });
    const root = await mount(<Issues route={at('/issues')} />);
    await until(() => root.querySelector('[data-issue]'), 'the issues');
    const rows = [...root.querySelectorAll<HTMLElement>('[data-issue]')];
    expect(rows.map((r) => (r.querySelector('select') as HTMLSelectElement).value)).toEqual(['0', '1', '3']);
    expect(rows[0]?.querySelector('.tag.bug')).toBeTruthy();
    expect(rows[1]?.querySelector('.issue-card a')?.getAttribute('href')).toBe('/p/p1?card=c2');
    // Only a priority set on the board can be handed back to the labels.
    expect(rows.map((r) => Boolean(r.querySelector('option[value="auto"]')))).toEqual([false, true, false]);
  });

  test('"Bugs only" in the address leaves the bugs', async () => {
    stubApi({ 'GET /projects': projects, 'GET /github': { repos: synced, pulls: [], issues } });
    const root = await mount(<Issues route={at('/issues', 'bugs=1')} />);
    await until(() => root.querySelector('[data-issue]'), 'the issues');
    expect([...root.querySelectorAll<HTMLElement>('[data-issue]')].map((r) => r.dataset.issue)).toEqual([
      'acme/widgets#1',
    ]);
  });

  test('setting a priority and making a card ask the board', async () => {
    const calls = stubApi({
      'GET /projects': projects,
      'GET /github': { repos: synced, pulls: [], issues },
      'POST /github/priority': { issue: issues[2] },
      'POST /cards': { card: view(), created: true },
    });
    const root = await mount(<Issues route={at('/issues')} />);
    await until(() => root.querySelector('[data-issue]'), 'the issues');
    const row = root.querySelector('[data-issue="acme/widgets#3"]') as HTMLElement;
    await choose(row.querySelector('select') as HTMLSelectElement, '0');
    await until(() => calls.some((c) => c.path.endsWith('/github/priority')), 'the priority call');
    expect(calls.find((c) => c.path.endsWith('/github/priority'))?.body).toEqual({
      repo: 'acme/widgets',
      number: 3,
      priority: 0,
    });
    button(row, 'Make a card').click();
    await until(() => calls.some((c) => c.method === 'POST' && c.path.endsWith('/cards')), 'the card call');
    expect(calls.find((c) => c.method === 'POST' && c.path.endsWith('/cards'))?.body).toMatchObject({
      repo: 'acme/widgets',
      title: 'Issue 3',
      key: 'issue-3',
      links: ['https://github.com/acme/widgets/issues/3'],
    });
  });
});

describe('activity page', () => {
  const event = (id: string, over: object = {}) => ({
    id,
    at: NOW - 60_000,
    actor: { kind: 'agent', id: 'nova' },
    projectId: 'p1',
    card: { id: 'c1', key: 'acme/widgets/one', title: 'One' },
    type: 'claimed',
    payload: { repo: 'acme/widgets', worktree: '/w', branch: 'feat/x' },
    ...over,
  });

  test('words each event, links its card, and loads older pages', async () => {
    const calls = stubApi({
      'GET /projects': projects,
      'GET /activity?limit=50': {
        next: '000001700000000#c1#3',
        events: [
          event('e3', { type: 'refused', payload: { action: 'take', code: 'claim_held', holder: 'orion' } }),
          event('e2', { type: 'released', payload: { reason: 'done', to: 'in_review' } }),
          event('e1'),
          event('b1', {
            actor: { kind: 'human', id: 'sam@example.test' },
            card: null,
            type: 'token_issued',
            payload: { agentId: 'nova', label: 'laptop' },
          }),
        ],
      },
      'GET /activity?limit=50&before=000001700000000%23c1%233': {
        next: null,
        events: [event('e0', { type: 'created', payload: { title: 'One', repo: 'acme/widgets', column: 'ready' } })],
      },
    });
    const root = await mount(<Activity route={at('/activity')} />);
    await until(() => root.querySelector('[data-activity]'), 'the feed');
    const lines = () => [...root.querySelectorAll('.act-body')].map((l) => l.textContent.replace(/\s+/g, ' '));
    expect(lines()[0]).toMatch(/^nova was refused: tried to take One but orion holds it/);
    expect(lines()[1]).toMatch(/^nova passed One to In review/);
    expect(lines()[2]).toMatch(/^nova took One on feat\/x/);
    expect(lines()[3]).toMatch(/^sam issued the token "laptop" for nova/);
    expect(root.querySelector('.act-card')?.getAttribute('href')).toBe('/p/p1?card=c1');
    button(root, 'Show older').click();
    await until(() => lines().length === 5, 'the older page');
    expect(lines()[4]).toMatch(/^nova created One in Ready/);
    expect(button(root, 'Show older')).toBeUndefined();
    expect(calls.filter((c) => c.path.includes('before=')).length).toBe(1);
  });

  test('"people only" hides what agents did', async () => {
    stubApi({
      'GET /projects': projects,
      'GET /activity': {
        next: null,
        events: [
          event('e1'),
          event('h1', { actor: { kind: 'human', id: 'sam@example.test' }, type: 'acked', payload: { seq: 2 } }),
        ],
      },
    });
    const root = await mount(<Activity route={at('/activity', 'by=people')} />);
    await until(() => root.querySelector('[data-activity]'), 'the feed');
    expect(root.querySelectorAll('[data-activity]')).toHaveLength(1);
    expect(root.querySelector('.act-body')?.textContent).toMatch(/^sam read the comments on/);
  });
});
