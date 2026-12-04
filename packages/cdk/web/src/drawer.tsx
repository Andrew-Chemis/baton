import { useEffect, useRef, useState } from 'preact/hooks';
import { ClaimedIcon } from './icons.tsx';
import { api } from './api.ts';
import { CardBadges } from './badges.tsx';
import { ErrorNote } from './error-note.tsx';
import { describeEvent, Who } from './events.tsx';
import { PullChip } from './github.tsx';
import { useAction, usePoll } from './hooks.ts';
import { COLUMNS, type CardView, type EventView, type PullView } from './types.ts';
import { ago, COLUMN_LABEL, span, when } from './util.ts';

interface Detail {
  card: CardView;
  events: EventView[];
}

/** Every event of a card, a page at a time, so a long history is whole. */
async function allEvents(cardPath: string): Promise<EventView[]> {
  const events: EventView[] = [];
  for (let since = 0, pages = 0; pages < 10; pages++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page starts where the previous one ended
    const page = await api.get<{ events: EventView[]; seq: number; more: boolean }>(
      `${cardPath}/events${since ? `?since=${since}` : ''}`,
    );
    events.push(...page.events);
    if (!page.more) break;
    since = page.seq;
  }
  return events;
}

export function Drawer(props: {
  cardId: string;
  onClose: () => void;
  onChanged: () => void;
  pull?: PullView | undefined;
}) {
  const { cardId } = props;
  // The id comes from the address bar, so it goes into the request path escaped.
  const cardPath = `/cards/${encodeURIComponent(cardId)}`;
  const detail = usePoll<Detail>(async () => {
    const [{ card }, events] = await Promise.all([api.get<{ card: CardView }>(cardPath), allEvents(cardPath)]);
    return { card, events };
  }, cardId);
  const card = detail.data?.card;
  const events = detail.data?.events ?? [];
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    root.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, []);

  const changed = async () => {
    await detail.reload();
    props.onChanged();
  };

  return (
    <div class="scrim" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="drawer" role="dialog" aria-modal="true" aria-label="Card details" tabIndex={-1} ref={root}>
        <header class="drawer-head">
          <h2>{card?.title ?? 'Card'}</h2>
          <button type="button" class="plain" onClick={props.onClose} aria-label="Close card">
            ×
          </button>
        </header>
        <ErrorNote text={detail.error} />
        {card ? (
          <div class="drawer-body">
            <CardBadges card={card} now={Date.now()} />
            {card.body ? <p class="card-body">{card.body}</p> : null}
            <Facts card={card} pull={props.pull} />
            <MoveArchive card={card} onChanged={changed} />
            <details class="edit-fold">
              <summary>Edit title and details</summary>
              <EditForm key={`${card.id}:${card.seq}`} card={card} onSaved={changed} />
            </details>
            <h3>Activity</h3>
            <CommentBox cardId={card.id} onPosted={changed} />
            <ol class="events">
              {events.toReversed().map((e) => (
                <li key={e.seq} class={`event by-${e.actor.kind} ${e.type}`}>
                  <div class="event-head">
                    <Who actor={e.actor} /> {describeEvent(e)}
                    <time dateTime={new Date(e.at).toISOString()} title={when(e.at)}>
                      {ago(e.at)}
                    </time>
                  </div>
                  {e.type === 'commented' ? (
                    <p class="comment-text">{(e.payload as { text?: string }).text ?? ''}</p>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <p class="muted pad">Loading…</p>
        )}
      </div>
    </div>
  );
}

function Facts({ card, pull }: { card: CardView; pull?: PullView | undefined }) {
  const claim = card.claim;
  const last = card.lastClaim;
  return (
    <dl class="facts">
      <dt>Repo</dt>
      <dd>{card.repo}</dd>
      {card.key ? (
        <>
          <dt>Key</dt>
          <dd class="mono">{card.key}</dd>
        </>
      ) : null}
      <dt>Column</dt>
      <dd>{COLUMN_LABEL[card.column]}</dd>
      {pull ? (
        <>
          <dt>Pull request</dt>
          <dd>
            <PullChip pull={pull} /> <span class="muted">{pull.reasons.join(' · ')}</span>
          </dd>
        </>
      ) : null}
      {claim ? (
        <>
          <dt>{card.state === 'stale' ? 'Last held by' : 'Held by'}</dt>
          <dd>
            <ClaimedIcon /> {claim.agentId}
          </dd>
          <dt>Branch</dt>
          <dd class="mono">{claim.branch}</dd>
          <dt>Worktree</dt>
          <dd class="mono wrap">{claim.worktree}</dd>
          {claim.session ? (
            <>
              <dt>Session</dt>
              <dd class="mono wrap">{claim.session}</dd>
            </>
          ) : null}
          <dt>Heartbeat</dt>
          <dd>
            {ago(claim.heartbeatAt)}
            {claim.stale ? ` (lease ran out ${span(Date.now() - claim.leaseUntil)} ago)` : ''}
          </dd>
        </>
      ) : last ? (
        <>
          <dt>Last held by</dt>
          <dd>
            {last.agentId} on <span class="mono">{last.branch}</span>, released {ago(last.endedAt)} (
            {last.reason ?? last.endedBy})
          </dd>
          <dt>Worktree</dt>
          <dd class="mono wrap">{last.worktree}</dd>
        </>
      ) : null}
      {card.links.length > 0 ? (
        <>
          <dt>Links</dt>
          <dd>
            {card.links.map((l) => (
              <a key={l} href={l} rel="noreferrer noopener" target="_blank" class="wrap">
                {l}
              </a>
            ))}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function EditForm({ card, onSaved }: { card: CardView; onSaved: () => Promise<void> }) {
  const [title, setTitle] = useState(card.title);
  const [body, setBody] = useState(card.body ?? '');
  const { busy, run } = useAction();
  const dirty = title !== card.title || body !== (card.body ?? '');
  const save = async (event: Event) => {
    event.preventDefault();
    await run(async () => {
      await api.patch(`/cards/${card.id}`, {
        ...(title !== card.title ? { title } : {}),
        ...(body !== (card.body ?? '') ? { body } : {}),
      });
      await onSaved();
    });
  };
  return (
    <form onSubmit={save} class="edit">
      <label class="field">
        Title
        <input value={title} onInput={(e) => setTitle(e.currentTarget.value)} maxLength={200} required />
      </label>
      <label class="field">
        Details
        <textarea value={body} onInput={(e) => setBody(e.currentTarget.value)} rows={5} maxLength={20000} />
      </label>
      <div class="actions">
        <button type="submit" disabled={!dirty || busy || !title.trim()}>
          Save changes
        </button>
      </div>
    </form>
  );
}

function MoveArchive({ card, onChanged }: { card: CardView; onChanged: () => Promise<void> }) {
  const { busy, run: act } = useAction();
  const run = (fn: () => Promise<unknown>) =>
    act(async () => {
      await fn();
      await onChanged();
    });
  return (
    <div class="row move-row">
      <label class="field">
        Move to
        <select
          value={card.column}
          disabled={busy}
          onChange={(e) => {
            const to = e.currentTarget.value;
            void run(() => api.post(`/cards/${card.id}/move`, { to }));
          }}
        >
          {COLUMNS.map((c) => (
            <option key={c} value={c}>
              {COLUMN_LABEL[c]}
            </option>
          ))}
        </select>
      </label>
      {card.archived ? (
        <span class="muted">Archived</span>
      ) : (
        <button
          type="button"
          class="danger"
          disabled={busy}
          onClick={() => {
            if (confirm(`Archive "${card.title}"? ${card.claim ? 'Its claim is released.' : ''}`))
              void run(() => api.post(`/cards/${card.id}/archive`));
          }}
        >
          Archive
        </button>
      )}
    </div>
  );
}

function CommentBox({ cardId, onPosted }: { cardId: string; onPosted: () => Promise<void> }) {
  const [text, setText] = useState('');
  const { busy, run } = useAction();
  const post = async (event?: Event) => {
    event?.preventDefault();
    if (!text.trim()) return;
    await run(async () => {
      await api.post(`/cards/${cardId}/comments`, { text });
      setText('');
      await onPosted();
    });
  };
  return (
    <form onSubmit={post} class="comment-box">
      <label class="field">
        <span class="sr-only">Comment</span>
        <textarea
          value={text}
          rows={3}
          placeholder="Comment for the agent working on this. It sees it the next time it checks."
          maxLength={10000}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void post();
          }}
        />
      </label>
      <div class="actions">
        <button type="submit" class="primary" disabled={busy || !text.trim()}>
          Comment
        </button>
      </div>
    </form>
  );
}
