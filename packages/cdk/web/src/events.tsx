// One wording for everything that happens on the board, used by the feed and by a card's own history.
import type { JSX } from 'preact';
import { Link } from './router.tsx';
import type { ActivityView, Column, EventView, ProjectView } from './types.ts';
import { ago, cardHref, COLUMN_LABEL, plural, shortName, when } from './util.ts';

/** `verb`, then the card, then `tail`; `note` is what was said. A board event has no card and puts everything in `verb`. */
export interface Phrase {
  verb: string;
  tail?: string;
  note?: string;
}

const column = (c: Column | undefined): string => (c ? (COLUMN_LABEL[c] ?? c) : '?');
const numbers = (list: number[]): string => list.map((n) => `#${n}`).join(', ');
const PRIORITY = ['urgent', 'high', 'medium', 'low'];

const REFUSED_ACTION: Record<string, string> = {
  take: 'take',
  release: 'hand over',
  move: 'move',
  heartbeat: 'keep its claim on',
  ack: 'acknowledge',
};

function refusedWhy(code: string, holder: string | undefined): string {
  if (code === 'claim_held') return `${holder ?? 'another agent'} holds it`;
  if (code === 'unacked_comments') return 'it has comments the agent has not read';
  if (code === 'not_holder') return holder ? `${holder} holds it now` : 'it no longer holds the card';
  return code.replace(/_/g, ' ');
}

export function phrase(e: ActivityView | EventView): Phrase {
  switch (e.type) {
    case 'created':
      return { verb: 'created', tail: `in ${column(e.payload.column)}` };
    case 'edited': {
      if ('archived' in e.payload) return { verb: 'archived' };
      const fields = Object.keys(e.payload).map((k) => (k === 'body' ? 'details' : k));
      return { verb: `edited the ${fields.join(' and ') || 'text'} of` };
    }
    case 'moved':
      return { verb: 'moved', tail: `from ${column(e.payload.from)} to ${column(e.payload.to)}` };
    case 'commented':
      return { verb: 'commented on', note: e.payload.text };
    case 'claimed':
      return { verb: 'took', tail: `on ${e.payload.branch}` };
    case 'taken_over':
      return {
        verb: 'took over',
        tail: `from ${e.payload.previous.agentId}, silent since ${ago(e.payload.previous.heartbeatAt, e.at).replace(' ago', ' before')}`,
      };
    case 'released': {
      const { reason, to } = e.payload;
      if (reason === 'done') return { verb: 'passed', tail: to ? `to ${column(to)}` : 'as done' };
      if (reason === 'blocked') return { verb: 'dropped', tail: 'as blocked' };
      if (reason === 'paused') return { verb: 'dropped', tail: 'to pick up later' };
      if (reason === 'session_ended') return { verb: 'let go of', tail: 'when its session ended' };
      if (reason === 'human_done') return { verb: 'ended the claim on', tail: 'by moving it to Done' };
      return { verb: 'ended the claim on', tail: `(${reason.replace(/_/g, ' ')})` };
    }
    case 'acked':
      return { verb: 'read the comments on' };
    case 'refused':
      return {
        verb: `was refused: tried to ${REFUSED_ACTION[e.payload.action] ?? e.payload.action}`,
        tail: `but ${refusedWhy(e.payload.code, e.payload.holder)}`,
      };
    case 'project_registered':
      return {
        verb: `registered the project ${e.payload.name}${e.payload.repos.length ? ` with ${e.payload.repos.join(', ')}` : ''}`,
      };
    case 'project_changed': {
      const parts = [
        e.payload.name ? `renamed the project to ${e.payload.name}` : '',
        e.payload.addRepos?.length ? `added ${e.payload.addRepos.join(', ')}` : '',
        e.payload.removeRepos?.length ? `removed ${e.payload.removeRepos.join(', ')}` : '',
      ].filter(Boolean);
      return { verb: parts.join(' and ') || 'changed the project' };
    }
    case 'project_archived':
      return { verb: `archived the project ${e.payload.name}` };
    case 'agent_created':
      return { verb: `created the agent ${e.payload.agentId}` };
    case 'agent_deleted':
      return { verb: `deleted the agent ${e.payload.agentId} and revoked ${plural(e.payload.revokedTokens, 'token')}` };
    case 'token_issued':
      return { verb: `issued the token "${e.payload.label}" for ${e.payload.agentId}` };
    case 'token_revoked':
      return { verb: `revoked the token "${e.payload.label}" of ${e.payload.agentId}` };
    case 'github_synced': {
      const p = e.payload;
      const parts = [
        p.pullsOpened.length
          ? `${plural(p.pullsOpened.length, 'pull request')} opened (${numbers(p.pullsOpened)})`
          : '',
        p.pullsClosed.length
          ? `${plural(p.pullsClosed.length, 'pull request')} merged or closed (${numbers(p.pullsClosed)})`
          : '',
        p.issuesOpened.length ? `${plural(p.issuesOpened.length, 'issue')} opened (${numbers(p.issuesOpened)})` : '',
        p.issuesClosed.length ? `${plural(p.issuesClosed.length, 'issue')} closed (${numbers(p.issuesClosed)})` : '',
      ].filter(Boolean);
      return { verb: `synced ${p.repo} from GitHub: ${parts.join(', ')}` };
    }
    case 'issue_prioritized':
      return {
        verb:
          e.payload.priority === null
            ? `handed the priority of issue #${e.payload.number} (${e.payload.title}) back to its labels`
            : `set issue #${e.payload.number} (${e.payload.title}) to ${PRIORITY[e.payload.priority]} priority`,
      };
    default:
      // A kind a newer board adds still gets a line.
      return { verb: (e as { type: string }).type.replace(/_/g, ' ') };
  }
}

/** A card event in the card's own history, where the card needs no naming. */
export function describeEvent(e: EventView): string {
  const { verb, tail } = phrase(e);
  return `${verb} it${tail ? ` ${tail}` : ''}`;
}

const dayOf = (at: number): string => {
  const day = new Date(at);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  if (day.toDateString() === today.toDateString()) return 'Today';
  if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return day.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};

export function Who(props: { actor: { kind: string; id: string } }): JSX.Element {
  return (
    <strong class={`who-${props.actor.kind}`} title={props.actor.kind === 'agent' ? 'Agent' : props.actor.id}>
      {shortName(props.actor.id)}
    </strong>
  );
}

/**
 * The feed: one line per event, newest first, under a heading per day. `projects` names the project of each line when the
 * feed spans more than one.
 */
export function ActivityList(props: {
  events: ActivityView[];
  projects?: ProjectView[] | undefined;
  compact?: boolean;
}) {
  const names = new Map((props.projects ?? []).map((p) => [p.id, p.name]));
  const rows: JSX.Element[] = [];
  let day = '';
  for (const e of props.events) {
    const label = dayOf(e.at);
    if (label !== day && !props.compact) {
      day = label;
      rows.push(
        <li key={`day-${label}`} class="act-day">
          {label}
        </li>,
      );
    }
    const { verb, tail, note } = phrase(e);
    const project = e.projectId ? names.get(e.projectId) : undefined;
    rows.push(
      <li key={e.id} class={`act by-${e.actor.kind} ${e.type}`} data-activity={e.type}>
        <span class="act-mark" aria-hidden="true" />
        <div class="act-body">
          <Who actor={e.actor} /> {verb}{' '}
          {e.card && e.projectId ? (
            <Link href={cardHref(e.projectId, e.card.id)} class="act-card">
              {e.card.title}
            </Link>
          ) : null}
          {tail ? ` ${tail}` : ''}
          {note ? <p class="act-note">{note}</p> : null}
          <div class="act-meta">
            <time dateTime={new Date(e.at).toISOString()} title={when(e.at)}>
              {ago(e.at)}
            </time>
            {project && e.projectId ? (
              <Link href={`/p/${encodeURIComponent(e.projectId)}`} class="act-project">
                {project}
              </Link>
            ) : null}
          </div>
        </div>
      </li>,
    );
  }
  return <ol class={`activity${props.compact ? ' compact' : ''}`}>{rows}</ol>;
}
