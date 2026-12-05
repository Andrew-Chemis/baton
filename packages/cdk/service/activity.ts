// The activity feed: every card event and every board event, newest first, for one project or the whole board. Card events
// carry their own feed keys (card-model.ts `feedFields`); the board events written here have no card history to sit in.
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { GSI1, GSI2 } from '../src/schema.ts';
import type { ActivityView, Actor, ApiErrorBody, BoardEventBody, ErrorCode, RefusedAction } from './api-types.ts';
import { badRequest } from './errors.ts';
import { newId } from './ids.ts';
import type { ActivityItem, EventItem } from './items.ts';
import { FEED_ALL, activityKey, feedPartition, feedSort } from './keys.ts';
import { putNew, queryAll, type Deps, type TransactItem } from './store.ts';

interface Subject {
  projectId?: string | undefined;
  card?: { id: string; key: string | null; title: string } | undefined;
}

function activityItem(actor: Actor, now: number, spec: BoardEventBody, subject: Subject): ActivityItem {
  const id = newId(now);
  const sort = feedSort(now, id);
  return {
    ...activityKey(id),
    SK: 'META',
    type: 'activity',
    id,
    at: now,
    actor,
    eventType: spec.type,
    payload: spec.payload,
    projectId: subject.projectId,
    cardId: subject.card?.id,
    cardKey: subject.card?.key ?? undefined,
    cardTitle: subject.card?.title,
    GSI1PK: subject.projectId === undefined ? undefined : feedPartition(subject.projectId),
    GSI1SK: subject.projectId === undefined ? undefined : sort,
    GSI2PK: FEED_ALL,
    GSI2SK: sort,
  };
}

/** A board event to commit with the write it records. Put it last in the transaction: callers index the items before it. */
export const boardEvent = (actor: Actor, now: number, spec: BoardEventBody, subject: Subject = {}): TransactItem =>
  putNew(activityItem(actor, now, spec, subject));

const ACTION: Record<string, RefusedAction> = {
  'POST /cards/:id/claim': 'take',
  'POST /cards/:id/release': 'release',
  'POST /cards/:id/move': 'move',
  'POST /cards/:id/heartbeat': 'heartbeat',
  'POST /cards/:id/ack': 'ack',
};

/** The refusals that say something about the work: a collision, a lost claim, a hand-over with unread comments. */
const RECORDED: ReadonlySet<ErrorCode> = new Set(['claim_held', 'not_holder', 'unacked_comments', 'seq_ahead']);

/**
 * Records that the board refused an agent's write on a card, so a person sees the collision and not only the agent. Best
 * effort and outside any transaction: the refusal is already decided, and a failure here must not change the answer.
 */
export async function recordRefusal(
  deps: Deps,
  actor: Actor,
  route: string | undefined,
  body: ApiErrorBody,
): Promise<void> {
  const action = route === undefined ? undefined : ACTION[route];
  if (actor.kind !== 'agent' || !action || !body.card || !RECORDED.has(body.code)) return;
  const { card } = body;
  const item = activityItem(
    actor,
    deps.now(),
    {
      type: 'refused',
      payload: { action, code: body.code, ...(card.claim ? { holder: card.claim.agentId } : {}) },
    },
    { projectId: card.projectId, card: { id: card.id, key: card.key, title: card.title } },
  );
  try {
    await deps.db.send(new PutCommand({ TableName: deps.config.table, Item: item }));
  } catch (error) {
    console.error('could not record a refusal', error);
  }
}

function toActivityView(row: EventItem | ActivityItem): ActivityView {
  const common = { at: row.at, actor: row.actor, type: row.eventType, payload: row.payload };
  const view =
    row.type === 'event'
      ? {
          ...common,
          id: `${row.cardId}:${row.seq}`,
          projectId: row.projectId ?? null,
          card: { id: row.cardId, key: row.cardKey ?? null, title: row.cardTitle ?? '' },
        }
      : {
          ...common,
          id: row.id,
          projectId: row.projectId ?? null,
          card:
            row.cardId === undefined ? null : { id: row.cardId, key: row.cardKey ?? null, title: row.cardTitle ?? '' },
        };
  // The items store type and payload loosely; the board only ever writes the pairs the view names.
  return view as ActivityView;
}

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;
const CURSOR = /^\d{15}#[\w#]{1,60}$/;

export interface ActivityQuery {
  project?: string | undefined;
  limit?: string | undefined;
  before?: string | undefined;
}

/** A page of the feed, newest first. `next` is what to pass as `before` for the page after it, null on the last. */
export async function listActivity(
  deps: Deps,
  query: ActivityQuery,
): Promise<{ events: ActivityView[]; next: string | null }> {
  const limit = query.limit === undefined ? LIMIT_DEFAULT : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX)
    throw badRequest(`limit must be a whole number from 1 to ${LIMIT_MAX}; it defaults to ${LIMIT_DEFAULT}.`);
  if (query.before !== undefined && !CURSOR.test(query.before))
    throw badRequest('before must be the `next` value of the page you already have.');
  const index = query.project ? GSI1 : GSI2;
  const rows = await queryAll<EventItem | ActivityItem>(deps, {
    IndexName: index.name,
    KeyConditionExpression: query.before ? '#pk = :pk AND #sk < :before' : '#pk = :pk',
    ExpressionAttributeNames: query.before ? { '#pk': index.pk, '#sk': index.sk } : { '#pk': index.pk },
    ExpressionAttributeValues: {
      ':pk': query.project ? feedPartition(query.project) : FEED_ALL,
      ...(query.before ? { ':before': query.before } : {}),
    },
    ScanIndexForward: false,
    // One extra row says whether another page follows.
    Limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { events: page.map(toActivityView), next: rows.length > limit && last ? (last.GSI2SK ?? null) : null };
}
