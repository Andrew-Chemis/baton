// The home page: how far every project is, what waits on a person, who is working right now, and what just happened.
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { api, messageOf } from './api.ts';
import { Badge } from './badges.tsx';
import { ErrorNote } from './error-note.tsx';
import { ActivityList } from './events.tsx';
import { PriorityTag } from './github.tsx';
import { usePoll } from './hooks.ts';
import { NEED_LABEL, needsOf, waitingOnAgents, type Need } from './needs.ts';
import { emptyColumns, percentDone, ProgressBar, ProgressLegend, totalOf, type ColumnCounts } from './progress.tsx';
import { Link, navigate } from './router.tsx';
import type { ActivityView, CardView, GithubView, OverviewView, ProjectCounts, ProjectView } from './types.ts';
import { ago, cardHref, plural, when } from './util.ts';

const needsPerson = (c: ProjectCounts | undefined): boolean =>
  c ? c.stale + c.unowned + c.columns.in_review + c.columns.blocked > 0 : false;

/** Projects with something waiting on a person first, then those with open work, then the most recently active. */
export function ordered(projects: ProjectView[]): ProjectView[] {
  const open = (p: ProjectView) => (p.counts ? p.counts.total - p.counts.columns.done : 0);
  return projects.toSorted(
    (a, b) =>
      Number(needsPerson(b.counts)) - Number(needsPerson(a.counts)) ||
      Number(open(b) > 0) - Number(open(a) > 0) ||
      b.lastEventAt - a.lastEventAt ||
      a.name.localeCompare(b.name),
  );
}

function Out(props: { href: string; external: boolean; class?: string; children: ComponentChildren }) {
  return props.external ? (
    <a href={props.href} class={props.class} target="_blank" rel="noreferrer noopener">
      {props.children}
    </a>
  ) : (
    <Link href={props.href} {...(props.class ? { class: props.class } : {})}>
      {props.children}
    </Link>
  );
}

function Tile(props: { label: string; value: number | string; note?: string; tone?: string; href?: string }) {
  const body = (
    <>
      <span class="tile-label">{props.label}</span>
      <span class="tile-value">{props.value}</span>
      {props.note ? <span class="tile-note">{props.note}</span> : null}
    </>
  );
  const cls = `tile${props.tone ? ` ${props.tone}` : ''}`;
  return props.href ? (
    <Link href={props.href} class={cls}>
      {body}
    </Link>
  ) : (
    <div class={cls}>{body}</div>
  );
}

function NeedRow({ need, project }: { need: Need; project: string | undefined }) {
  return (
    <li class={`need ${need.kind}`} data-need={need.kind}>
      <span class={`need-kind ${need.kind}`}>{NEED_LABEL[need.kind]}</span>
      <div class="need-body">
        <Out href={need.href} external={need.external} class="need-title">
          {need.title}
        </Out>
        <div class="need-detail">
          {project ? <span class="need-project">{project}</span> : null}
          <span>{need.detail}</span>
          {need.cardHref ? <Link href={need.cardHref}>card</Link> : null}
        </div>
      </div>
      <time dateTime={new Date(need.since).toISOString()} title={when(need.since)}>
        {ago(need.since)}
      </time>
    </li>
  );
}

function Working({ cards, names, now }: { cards: CardView[]; names: Map<string, string>; now: number }) {
  if (cards.length === 0) return <p class="quiet">No agent holds a card right now.</p>;
  return (
    <ul class="working">
      {cards.map((card) => {
        const claim = card.claim;
        if (!claim) return null;
        return (
          <li key={card.id} data-working={card.id}>
            <Badge kind="claimed">{claim.agentId}</Badge>
            <div class="working-body">
              <Link href={cardHref(card.projectId, card.id)} class="need-title">
                {card.title}
              </Link>
              <div class="need-detail">
                <span class="need-project">{names.get(card.projectId) ?? card.projectId}</span>
                <span class="mono">{claim.branch}</span>
                <span>since {ago(claim.claimedAt, now)}</span>
              </div>
            </div>
            <span class="beat" title={`Last heartbeat ${when(claim.heartbeatAt)}`}>
              heard {ago(claim.heartbeatAt, now)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function ProjectRow({ project }: { project: ProjectView }) {
  const c = project.counts;
  const columns = c?.columns ?? emptyColumns();
  const total = totalOf(columns);
  const facts = c
    ? [
        c.claimed ? `${c.claimed} being worked on` : '',
        columns.in_review ? `${columns.in_review} in review` : '',
        columns.blocked ? `${columns.blocked} blocked` : '',
        c.stale ? `${c.stale} stale` : '',
        c.unowned ? `${c.unowned} unowned` : '',
      ].filter(Boolean)
    : [];
  return (
    <li class={`project-row${needsPerson(c) ? ' needs-you' : ''}`} data-project={project.id}>
      <div class="project-line">
        <Link href={`/p/${encodeURIComponent(project.id)}`} class="project-name">
          {project.name}
        </Link>
        {needsPerson(c) ? <span class="needs-tag">Needs you</span> : null}
        <span class="grow" />
        <span class="project-pct">
          <strong>{percentDone(columns)}%</strong> done
          <span class="muted">
            {' '}
            · {columns.done} of {total}
          </span>
        </span>
      </div>
      <ProgressBar columns={columns} label={`${project.name} progress`} />
      <div class="project-foot">
        <span>{facts.join(' · ') || 'nothing in flight'}</span>
        <span class="grow" />
        <time dateTime={new Date(project.lastEventAt).toISOString()} title={when(project.lastEventAt)}>
          active {ago(project.lastEventAt)}
        </time>
      </div>
    </li>
  );
}

export function Dashboard() {
  const overview = usePoll(() => api.get<OverviewView>('/overview'), 'overview');
  const github = usePoll(() => api.get<GithubView>('/github'), 'github', 30_000);
  const activity = usePoll(() => api.get<{ events: ActivityView[] }>('/activity?limit=12'), 'activity');
  const [registering, setRegistering] = useState(false);

  const now = Date.now();
  const projects = ordered(overview.data?.projects ?? []);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const cards = overview.data?.cards ?? [];
  const pulls = github.data?.pulls ?? [];
  const issues = github.data?.issues ?? [];
  const needs = needsOf(cards, pulls, now);
  const working = cards.filter((c) => c.state === 'claimed').toSorted((a, b) => a.title.localeCompare(b.title));
  const waiting = waitingOnAgents(cards, pulls);
  const totals: ColumnCounts = emptyColumns();
  let doneRecent = 0;
  for (const p of projects) {
    for (const [column, n] of Object.entries(p.counts?.columns ?? {})) totals[column as keyof ColumnCounts] += n;
    doneRecent += p.counts?.doneRecent ?? 0;
  }
  const total = totalOf(totals);
  const active = projects.filter((p) => (p.counts?.total ?? 0) > 0);
  const empty = projects.filter((p) => (p.counts?.total ?? 0) === 0);
  const agents = new Set(working.map((c) => c.claim?.agentId)).size;
  const bugs = issues.filter((i) => i.bug).length;

  return (
    <main class="page home">
      <div class="home-head">
        <h1>Overview</h1>
        <span class="grow" />
        <button type="button" onClick={() => setRegistering(!registering)} aria-expanded={registering}>
          New project
        </button>
      </div>
      <ErrorNote text={overview.error ?? github.error} />
      {registering ? <RegisterForm onRegistered={() => overview.reload()} /> : null}

      {overview.data && projects.length === 0 ? (
        <p class="empty-state">
          No projects yet. Use New project above, or run <code>baton project register --name "..."</code> from a
          checkout.
        </p>
      ) : null}

      {overview.data && projects.length > 0 ? (
        <>
          <section class="tiles" aria-label="At a glance">
            <Tile
              label="Needs you"
              value={needs.length}
              tone={needs.length ? 'alert' : 'calm'}
              note={needs.length ? 'reviews, merges, stuck work' : 'nothing is waiting'}
            />
            <Tile
              label="Working now"
              value={working.length}
              note={
                working.length ? `${plural(agents, 'agent')} on ${plural(working.length, 'card')}` : 'no live claims'
              }
            />
            <Tile label="In review" value={totals.in_review} note="cards handed over" />
            <Tile label="Done this week" value={doneRecent} note={`${totals.done} done in all`} />
            <Tile
              label="Open pull requests"
              value={github.data ? pulls.length : '–'}
              href="/pulls"
              note={
                pulls.length
                  ? `${pulls.filter((p) => p.verdict === 'needs_approval').length} to approve, ${pulls.filter((p) => p.verdict === 'ready_to_merge').length} to merge`
                  : 'none synced'
              }
            />
            <Tile
              label="Open issues"
              value={github.data ? issues.length : '–'}
              href="/issues"
              note={issues.length ? plural(bugs, 'bug') : 'none synced'}
            />
          </section>

          <section class="panel-card overall" aria-label="Overall progress">
            <div class="overall-head">
              <h2>All projects</h2>
              <span class="project-pct">
                <strong>{percentDone(totals)}%</strong> done
                <span class="muted">
                  {' '}
                  · {totals.done} of {plural(total, 'card')} across {plural(projects.length, 'project')}
                </span>
              </span>
            </div>
            <ProgressBar columns={totals} label="All projects" tall />
            <ProgressLegend columns={totals} />
          </section>

          <div class="home-grid">
            <div class="home-main">
              <section class="panel-card" aria-labelledby="needs-h">
                <h2 id="needs-h">
                  Needs you <span class="count-pill">{needs.length}</span>
                </h2>
                {needs.length === 0 ? (
                  <p class="quiet">Nothing is waiting on you. Agents have what they need.</p>
                ) : (
                  <ul class="needs">
                    {needs.map((need) => (
                      <NeedRow key={need.id} need={need} project={names.get(need.projectId)} />
                    ))}
                  </ul>
                )}
              </section>

              <section aria-labelledby="projects-h">
                <h2 id="projects-h" class="section-h">
                  Projects
                </h2>
                <ul class="projects">
                  {active.map((p) => (
                    <ProjectRow key={p.id} project={p} />
                  ))}
                </ul>
                {empty.length > 0 ? (
                  <p class="empty-projects">
                    <span class="muted">No cards yet:</span>{' '}
                    {empty.map((p) => (
                      <Link key={p.id} href={`/p/${encodeURIComponent(p.id)}`} class="repo-pill" data-project={p.id}>
                        {p.name}
                      </Link>
                    ))}
                  </p>
                ) : null}
              </section>
              <section class="panel-card" aria-labelledby="working-h">
                <h2 id="working-h">
                  Working now <span class="count-pill">{working.length}</span>
                </h2>
                <Working cards={working} names={names} now={now} />
                {waiting.length > 0 ? (
                  <>
                    <h3>Waiting on an agent</h3>
                    <ul class="waiting">
                      {waiting.map((w) => (
                        <li key={w.id}>
                          <Out href={w.href} external={w.external}>
                            {w.title}
                          </Out>
                          <span class="muted"> {w.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
              </section>
            </div>

            <aside class="home-side">
              <section class="panel-card" aria-labelledby="recent-h">
                <div class="side-head">
                  <h2 id="recent-h">Recent activity</h2>
                  <Link href="/activity">All activity</Link>
                </div>
                {activity.data && activity.data.events.length === 0 ? (
                  <p class="quiet">Nothing has happened yet.</p>
                ) : (
                  <ActivityList events={activity.data?.events ?? []} projects={projects} compact />
                )}
              </section>

              {issues.length > 0 ? (
                <section class="panel-card" aria-labelledby="issues-h">
                  <div class="side-head">
                    <h2 id="issues-h">Top issues</h2>
                    <Link href="/issues">All {issues.length}</Link>
                  </div>
                  <ul class="top-issues">
                    {issues.slice(0, 6).map((issue) => (
                      <li key={`${issue.repo}#${issue.number}`}>
                        <PriorityTag priority={issue.priority} />
                        <a href={issue.url} target="_blank" rel="noreferrer noopener">
                          {issue.title}
                        </a>
                        <span class="muted">
                          {' '}
                          {issue.repo.split('/').at(-1)}#{issue.number}
                          {issue.bug ? ' · bug' : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </aside>
          </div>
        </>
      ) : null}
    </main>
  );
}

function RegisterForm(props: { onRegistered: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [repos, setRepos] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: Event) => {
    event.preventDefault();
    const list = repos.split(/[\s,]+/).filter(Boolean);
    if (!name.trim() || list.length === 0) {
      setProblem('Give the project a name and at least one repo.');
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const made = await api.post<{ project: ProjectView }>('/projects', { name, repos: list });
      setName('');
      setRepos('');
      await props.onRegistered();
      navigate(`/p/${encodeURIComponent(made.project.id)}`);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="panel register" onSubmit={submit}>
      <h2>Register a project</h2>
      <p class="muted">A project is a board for one or more repos. A repo belongs to one project.</p>
      <label class="field">
        Name
        <input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={80} required />
      </label>
      <label class="field">
        Repos
        <textarea
          value={repos}
          onInput={(e) => setRepos(e.currentTarget.value)}
          rows={3}
          placeholder={'owner/name\nor a clone URL, one per line'}
        />
      </label>
      <ErrorNote text={problem} />
      <div class="actions">
        <button type="submit" class="primary" disabled={busy}>
          Register project
        </button>
      </div>
    </form>
  );
}
