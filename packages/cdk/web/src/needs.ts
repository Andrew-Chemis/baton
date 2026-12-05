// What waits on a person, across cards and pull requests, as one ordered list. Pure, so the home page and its tests share it.
import type { CardView, PullView } from './types.ts';
import { ago, cardHref, span } from './util.ts';

export type NeedKind = 'approve' | 'merge' | 'review' | 'blocked' | 'stale' | 'unowned';

export const NEED_LABEL: Record<NeedKind, string> = {
  approve: 'Approve',
  merge: 'Merge',
  review: 'Review',
  blocked: 'Blocked',
  stale: 'Stale',
  unowned: 'Unowned',
};

export interface Need {
  id: string;
  kind: NeedKind;
  title: string;
  /** Where acting on it happens: the pull request on GitHub, or the card. */
  href: string;
  external: boolean;
  projectId: string;
  detail: string;
  /** Since when it has waited. */
  since: number;
  /** The card behind a pull request, to open beside it. */
  cardHref?: string;
}

const ORDER: NeedKind[] = ['approve', 'merge', 'review', 'blocked', 'stale', 'unowned'];

const lastWords = (card: CardView): string => {
  const last = card.lastClaim;
  if (!last) return '';
  const how =
    last.reason === 'done' ? 'passed' : last.reason === 'session_ended' ? 'left when its session ended' : 'dropped';
  return `${how} by ${last.agentId} ${ago(last.endedAt)}`;
};

/**
 * Pull requests a person must approve or can merge, cards in review with no pull request to stand for them, blocked cards,
 * and claims gone quiet. A card whose pull request is back with its author is the agent's move and is left out.
 */
export function needsOf(cards: CardView[], pulls: PullView[], now = Date.now()): Need[] {
  const needs: Need[] = [];
  const spoken = new Set<string>();
  for (const pull of pulls) {
    if (pull.card) spoken.add(pull.card.id);
    if (pull.verdict !== 'needs_approval' && pull.verdict !== 'ready_to_merge') continue;
    needs.push({
      id: `pull:${pull.repo}#${pull.number}`,
      kind: pull.verdict === 'needs_approval' ? 'approve' : 'merge',
      title: pull.title,
      href: pull.url,
      external: true,
      projectId: pull.projectId,
      detail: `${pull.repo}#${pull.number} by ${pull.author}: ${pull.reasons.join(', ')}`,
      since: pull.updatedAt,
      ...(pull.card ? { cardHref: cardHref(pull.projectId, pull.card.id) } : {}),
    });
  }
  for (const card of cards) {
    const base = {
      id: `card:${card.id}`,
      title: card.title,
      href: cardHref(card.projectId, card.id),
      external: false,
      projectId: card.projectId,
    };
    if (card.state === 'stale' && card.claim) {
      needs.push({
        ...base,
        kind: 'stale',
        detail: `${card.claim.agentId} has been silent for ${span(now - card.claim.heartbeatAt)} on ${card.claim.branch}`,
        since: card.claim.heartbeatAt,
      });
    } else if (card.state === 'unowned') {
      needs.push({
        ...base,
        kind: 'unowned',
        detail: `in progress with nobody on it${lastWords(card) ? `; ${lastWords(card)}` : ''}`,
        since: card.lastClaim?.endedAt ?? card.updatedAt,
      });
    } else if (card.column === 'blocked') {
      needs.push({
        ...base,
        kind: 'blocked',
        detail: lastWords(card) || 'waiting on something',
        since: card.updatedAt,
      });
    } else if (card.column === 'in_review' && !spoken.has(card.id) && !card.unread) {
      needs.push({
        ...base,
        kind: 'review',
        detail: lastWords(card) || 'in review',
        since: card.lastClaim?.endedAt ?? card.updatedAt,
      });
    }
  }
  return needs.toSorted((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.since - b.since);
}

export interface Waiting {
  id: string;
  title: string;
  href: string;
  external: boolean;
  projectId: string;
  detail: string;
}

const AUTHORS_MOVE: Record<string, string> = {
  checks_failing: 'checks failing',
  changes_requested: 'changes requested',
  conflicts: 'conflicts',
  draft: 'draft',
  checks_pending: 'checks running',
};

/** What is an agent's move: a card a person sent back or wrote on, a pull request that is not ready. */
export function waitingOnAgents(cards: CardView[], pulls: PullView[]): Waiting[] {
  const out: Waiting[] = [];
  for (const card of cards) {
    if (card.state === 'claimed' || !(card.reopened || card.unread)) continue;
    out.push({
      id: `card:${card.id}`,
      title: card.title,
      href: cardHref(card.projectId, card.id),
      external: false,
      projectId: card.projectId,
      detail: [card.reopened ? 'sent back' : '', card.unread ? `comment not yet read by ${card.lastAgentId}` : '']
        .filter(Boolean)
        .join(', '),
    });
  }
  for (const pull of pulls) {
    const why = AUTHORS_MOVE[pull.verdict];
    if (!why) continue;
    out.push({
      id: `pull:${pull.repo}#${pull.number}`,
      title: pull.title,
      href: pull.url,
      external: true,
      projectId: pull.projectId,
      detail: `${pull.repo}#${pull.number}: ${pull.reasons.join(', ') || why}`,
    });
  }
  return out;
}
