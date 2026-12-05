// Everything that happened on the board, newest first, a page at a time.
import { useEffect, useState } from 'preact/hooks';
import { api, messageOf } from './api.ts';
import { ErrorNote } from './error-note.tsx';
import { ActivityList } from './events.tsx';
import { usePoll } from './hooks.ts';
import { navigate, type Route } from './router.tsx';
import type { ActivityView, ProjectView } from './types.ts';

interface Page {
  events: ActivityView[];
  next: string | null;
}

const WHO = ['everyone', 'agents', 'people'] as const;
type Who = (typeof WHO)[number];

/** The feed for one project (`projectId`) or the whole board, with older pages on request. */
export function ActivityFeed(props: {
  projectId?: string | undefined;
  projects?: ProjectView[] | undefined;
  who?: Who;
}) {
  const query = props.projectId ? `&project=${encodeURIComponent(props.projectId)}` : '';
  const head = usePoll(() => api.get<Page>(`/activity?limit=50${query}`), `activity:${props.projectId ?? ''}`);
  const [older, setOlder] = useState<ActivityView[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  // A different project is a different feed: what was paged in belongs to the last one.
  useEffect(() => {
    setOlder([]);
    setCursor(undefined);
  }, [props.projectId]);

  const next = cursor === undefined ? (head.data?.next ?? null) : cursor;
  const seen = new Set((head.data?.events ?? []).map((e) => e.id));
  const all = [...(head.data?.events ?? []), ...older.filter((e) => !seen.has(e.id))];
  const who = props.who ?? 'everyone';
  const events = who === 'everyone' ? all : all.filter((e) => (e.actor.kind === 'agent') === (who === 'agents'));

  const more = async () => {
    if (!next) return;
    setBusy(true);
    try {
      const page = await api.get<Page>(`/activity?limit=50${query}&before=${encodeURIComponent(next)}`);
      setOlder((list) => [...list, ...page.events]);
      setCursor(page.next);
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ErrorNote text={head.error ?? problem} />
      {head.data && events.length === 0 ? <p class="quiet">Nothing here yet.</p> : null}
      <ActivityList events={events} projects={props.projectId ? undefined : props.projects} />
      {next ? (
        <div class="actions more">
          <button type="button" disabled={busy} onClick={() => void more()}>
            Show older
          </button>
        </div>
      ) : null}
    </>
  );
}

export function Activity({ route }: { route: Route }) {
  const projects = usePoll(() => api.get<{ projects: ProjectView[] }>('/projects?counts=0'), 'projects', 60_000);
  const project = route.query.get('project') ?? '';
  const asked = route.query.get('by');
  const who: Who = WHO.find((w) => w === asked) ?? 'everyone';
  const set = (name: string, value: string) => {
    const q = new URLSearchParams(route.query);
    if (value) q.set(name, value);
    else q.delete(name);
    const text = q.toString();
    navigate(`${route.path}${text ? `?${text}` : ''}`);
  };
  return (
    <main class="page feed-page">
      <div class="home-head">
        <h1>Activity</h1>
        <span class="grow" />
        <label class="field inline">
          <span class="sr-only">Who</span>
          <select
            value={who}
            aria-label="Filter by who did it"
            onChange={(e) => set('by', e.currentTarget.value === 'everyone' ? '' : e.currentTarget.value)}
          >
            <option value="everyone">Everyone</option>
            <option value="agents">Agents only</option>
            <option value="people">People only</option>
          </select>
        </label>
        <label class="field inline">
          <span class="sr-only">Project</span>
          <select
            value={project}
            aria-label="Filter by project"
            onChange={(e) => set('project', e.currentTarget.value)}
          >
            <option value="">All projects</option>
            {(projects.data?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p class="muted hint">
        Every take, pass, drop, move, comment and edit, every project and agent change, and every write the board
        refused an agent. Heartbeats are not listed: a claim shows when its agent was last heard from.
      </p>
      <div class="panel-card">
        <ActivityFeed projectId={project || undefined} projects={projects.data?.projects} who={who} />
      </div>
    </main>
  );
}
