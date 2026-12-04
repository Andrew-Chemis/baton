// The activity feed: everything an agent or a person does to the board is an event a person can read, for one project or
// for the whole board, newest first.
import { beforeAll, describe, expect, test } from 'vitest';
import { feedEvents } from '../../service/migrations.ts';
import { ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { MINUTE, REPO, claimBody, eventsOf, newCard, seeded, type Caller, type Seeded } from '../support/board.ts';

let s: Seeded;
let agent: Caller;
beforeAll(async () => {
  s = await seeded();
  agent = s.board.as({ agent: 'a1' });
});

const WT = { worktree: '/work/widgets' };
const feed = async (caller: Caller, query = ''): Promise<any[]> =>
  (await caller.get(`/activity${query}`)).body.events as any[];
const types = (events: any[]) => events.map((e) => e.type);
/** Board events of one millisecond have no order between them, so each step here gets its own. */
const tick = () => s.board.clock.advance(1000);

describe('the feed', () => {
  test('a card’s events appear newest first with the card, its project and who did it', async () => {
    const card = await newCard(s.human, { title: 'Feed me', key: 'feed-me' });
    s.board.clock.advance(1000);
    await agent.post(`/cards/${card.id}/claim`, claimBody({ to: 'in_progress' }));
    s.board.clock.advance(1000);
    await agent.post(`/cards/${card.id}/release`, { ...WT, reason: 'done', to: 'in_review', comment: 'Ready.' });
    const mine = (await feed(s.human, `?project=${s.projectId}`)).filter((e) => e.card?.id === card.id);
    expect(types(mine)).toEqual(['released', 'commented', 'moved', 'claimed', 'created']);
    expect(mine[0]).toMatchObject({
      actor: { kind: 'agent', id: 'a1' },
      projectId: s.projectId,
      card: { id: card.id, key: `${REPO}/feed-me`, title: 'Feed me' },
      payload: { reason: 'done', to: 'in_review' },
    });
    expect(new Set(mine.map((e) => e.id)).size).toBe(mine.length);
    // The board's feed holds the same events, and an agent may read it too.
    expect(types((await feed(agent)).filter((e) => e.card?.id === card.id))).toEqual(types(mine));
  });

  test('pages with `next` until the feed ends, never repeating an event', async () => {
    const all = await feed(s.human, '?limit=200');
    const seen: string[] = [];
    let before = '';
    for (;;) {
      const page = (await s.human.get(`/activity?limit=2${before}`)).body;
      seen.push(...page.events.map((e: any) => e.id));
      if (!page.next) break;
      expect(page.events).toHaveLength(2);
      before = `&before=${encodeURIComponent(page.next)}`;
    }
    expect(seen).toEqual(all.map((e) => e.id));
  });

  test('a bad limit or cursor is refused with what to send', async () => {
    expect((await s.human.get('/activity?limit=0')).body.code).toBe('invalid_request');
    expect((await s.human.get('/activity?limit=500')).body.message).toContain('1 to 200');
    expect((await s.human.get('/activity?before=nonsense')).body.message).toContain('next');
  });
});

describe('what the feed records beyond card history', () => {
  test('registering, changing and archiving a project', async () => {
    const made = await agent.post('/projects', { name: 'Side quest', repos: ['acme/side'] });
    const id = made.body.project.id as string;
    tick();
    await s.human.patch(`/projects/${id}`, { name: 'Side quest two', addRepos: ['acme/extra'] });
    tick();
    await agent.post('/projects', { name: 'Side quest two', repos: ['acme/third'], ifExists: 'add' });
    tick();
    await s.human.post(`/projects/${id}/archive`);
    const log = await feed(s.human, `?project=${id}`);
    expect(log.map((e) => [e.type, e.actor.kind])).toEqual([
      ['project_archived', 'human'],
      ['project_changed', 'agent'],
      ['project_changed', 'human'],
      ['project_registered', 'agent'],
    ]);
    expect(log[3].payload).toEqual({ name: 'Side quest', repos: ['acme/side'] });
    expect(log[2].payload).toEqual({ name: 'Side quest two', addRepos: ['acme/extra'] });
    expect(log[1].payload).toEqual({ addRepos: ['acme/third'] });
    expect(log.every((e) => e.card === null && e.projectId === id)).toBe(true);
  });

  test('creating and deleting an agent, issuing and revoking a token, without the token itself', async () => {
    await s.human.post('/agents', { name: 'Feed Bot' });
    tick();
    const issued = await s.human.post('/agents/feed-bot/tokens', { label: 'laptop' });
    tick();
    await s.human.del(`/agents/feed-bot/tokens/${issued.body.tokenId}`);
    tick();
    await s.human.del('/agents/feed-bot');
    const log = (await feed(s.human)).filter((e) => e.payload.agentId === 'feed-bot');
    expect(types(log)).toEqual(['agent_deleted', 'token_revoked', 'token_issued', 'agent_created']);
    expect(log[2].payload).toMatchObject({ label: 'laptop' });
    expect(JSON.stringify(log)).not.toContain(issued.body.token);
    expect(log.every((e) => e.projectId === null)).toBe(true);
  });

  test('a write the board refused an agent: a claim on a held card, a pass with unread comments', async () => {
    const card = await newCard(s.human, { title: 'Contested' });
    await agent.post(`/cards/${card.id}/claim`, claimBody());
    const other = s.board.as({ agent: 'a2' });
    const refused = await other.post(`/cards/${card.id}/claim`, claimBody({ worktree: '/work/other' }));
    expect(refused.body.code).toBe('claim_held');
    tick();
    await s.human.post(`/cards/${card.id}/comments`, { text: 'Wait.' });
    const pass = await agent.post(`/cards/${card.id}/release`, { ...WT, reason: 'done', to: 'in_review' });
    expect(pass.body.code).toBe('unacked_comments');
    const log = (await feed(s.human, `?project=${s.projectId}`)).filter((e) => e.type === 'refused');
    expect(log.map((e) => [e.actor.id, e.payload])).toEqual([
      ['a1', { action: 'release', code: 'unacked_comments', holder: 'a1' }],
      ['a2', { action: 'take', code: 'claim_held', holder: 'a1' }],
    ]);
    expect(log[0].card).toEqual({ id: card.id, key: null, title: 'Contested' });
    // A refusal is not part of the card's own history: it changed nothing on the card.
    expect((await eventsOf(agent, card.id)).some((e) => e.type === 'refused')).toBe(false);
    // A person's refused write is theirs to see on screen already.
    const before = (await feed(s.human)).length;
    await s.human.post('/cards/nope/move', { to: 'done' });
    expect((await feed(s.human)).length).toBe(before);
  });

  test('an acknowledgement that clears a person’s words is an event; one that clears nothing is not', async () => {
    const card = await newCard(s.human, { title: 'Read receipt' });
    await agent.post(`/cards/${card.id}/claim`, claimBody({ worktree: '/work/receipt', branch: 'feature/receipt' }));
    const said = await s.human.post(`/cards/${card.id}/comments`, { text: 'Use the v2 endpoint.' });
    const seq = said.body.card.seq as number;
    const acked = await agent.post(`/cards/${card.id}/ack`, { seq });
    expect(acked.body.card).toMatchObject({ ackedSeq: seq, unread: false, seq: seq + 1 });
    const log = await eventsOf(agent, card.id);
    expect(log.at(-1)).toMatchObject({ type: 'acked', actor: { kind: 'agent', id: 'a1' }, payload: { seq } });
    // Acknowledging again, up to its own event, moves the mark and writes nothing.
    const again = await agent.post(`/cards/${card.id}/ack`, { seq: seq + 1 });
    expect(again.body.card).toMatchObject({ ackedSeq: seq + 1, seq: seq + 1 });
    expect(await eventsOf(agent, card.id)).toHaveLength(log.length);
  });

  test('a card dropped as blocked goes to Blocked, and one paused stays where it is', async () => {
    const stuck = await newCard(s.human, { title: 'Stuck', column: 'in_progress' });
    await agent.post(`/cards/${stuck.id}/claim`, claimBody({ worktree: '/work/stuck', branch: 'feature/stuck' }));
    const dropped = await agent.post(`/cards/${stuck.id}/release`, { worktree: '/work/stuck', reason: 'blocked' });
    expect(dropped.body.card.column).toBe('blocked');
    const paused = await newCard(s.human, { title: 'Paused', column: 'in_progress' });
    await agent.post(`/cards/${paused.id}/claim`, claimBody({ worktree: '/work/paused', branch: 'feature/paused' }));
    const left = await agent.post(`/cards/${paused.id}/release`, { worktree: '/work/paused', reason: 'paused' });
    expect(left.body.card.column).toBe('in_progress');
  });
});

describe('the overview', () => {
  test('lists every project with its columns and the cards that someone is on or that wait on someone', async () => {
    const o = await seeded();
    const bot = o.board.as({ agent: 'a1' });
    await newCard(o.human, { title: 'Quiet backlog' });
    const held = await newCard(o.human, { title: 'Held' });
    await bot.post(`/cards/${held.id}/claim`, claimBody({ to: 'in_progress' }));
    const review = await newCard(o.human, { title: 'Review me', column: 'in_review' });
    const blocked = await newCard(o.human, { title: 'Blocked', column: 'blocked' });
    const done = await newCard(o.human, { title: 'Done', column: 'done' });
    const out = (await o.human.get('/overview')).body;
    expect(out.projects).toHaveLength(1);
    expect(out.projects[0].counts).toMatchObject({
      total: 5,
      claimed: 1,
      columns: { backlog: 1, ready: 0, in_progress: 1, in_review: 1, done: 1, blocked: 1 },
      doneRecent: 1,
    });
    expect(new Set(out.cards.map((c: any) => c.id))).toEqual(new Set([held.id, review.id, blocked.id]));
    expect(out.cards.every((c: any) => c.body === undefined)).toBe(true);
    // A week on, the done card no longer counts as recent, and the held card has gone stale.
    o.board.clock.advance(8 * 24 * 60 * MINUTE);
    const later = (await bot.get('/overview')).body;
    expect(later.projects[0].counts).toMatchObject({ doneRecent: 0, stale: 1, claimed: 0 });
    expect(done.column).toBe('done');
  });
});

describe('the migration that fills the feed', () => {
  test('gives events written before the feed their feed keys, once', async () => {
    const m = await seeded();
    const card = await newCard(m.human, { title: 'Old timer', key: 'old-timer' });
    await m.human.post(`/cards/${card.id}/comments`, { text: 'From before.' });
    const { deps } = m.board;
    // Strip the feed fields, as code before the feed wrote events.
    const all = await deps.db.send(new ScanCommand({ TableName: deps.config.table }));
    const events = (all.Items ?? []).filter((item) => item.type === 'event');
    expect(events).toHaveLength(2);
    for (const event of events) {
      await deps.db.send(
        new UpdateCommand({
          TableName: deps.config.table,
          Key: { PK: event.PK, SK: event.SK },
          UpdateExpression: 'REMOVE GSI1PK, GSI1SK, GSI2PK, GSI2SK, projectId, cardKey, cardTitle',
        }),
      );
    }
    expect((await feed(m.human)).filter((e) => e.card)).toEqual([]);
    expect(await feedEvents(deps)).toEqual({ scanned: 2, changed: 2 });
    const log = (await feed(m.human, `?project=${m.projectId}`)).filter((e) => e.card);
    expect(types(log)).toEqual(['commented', 'created']);
    expect(log[0].card).toEqual({ id: card.id, key: `${REPO}/old-timer`, title: 'Old timer' });
    expect(await feedEvents(deps)).toEqual({ scanned: 0, changed: 0 });
  });
});
