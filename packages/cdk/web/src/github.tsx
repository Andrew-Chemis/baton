// Pull requests and issues as the last sync of each repo reported them. The board merges nothing: it says which pull requests
// a person has to read, which they can merge unread, and which are back with their author.
import { api } from './api.ts';
import { ErrorNote } from './error-note.tsx';
import { useAction, usePoll } from './hooks.ts';
import { Link, navigate, type Route } from './router.tsx';
import type { GithubView, IssueView, Priority, ProjectView, PullVerdict, PullView } from './types.ts';
import { ago, cardHref, plural, when } from './util.ts';

export const VERDICT_LABEL: Record<PullVerdict, string> = {
  needs_approval: 'needs approval',
  ready_to_merge: 'ready to merge',
  checks_pending: 'checks running',
  checks_failing: 'checks failing',
  changes_requested: 'changes requested',
  conflicts: 'conflicts',
  draft: 'draft',
};

const PRIORITY_LABEL: Record<Priority, string> = { 0: 'Urgent', 1: 'High', 2: 'Medium', 3: 'Low' };

export function PriorityTag({ priority }: { priority: Priority }) {
  return <span class={`prio p${priority}`}>{PRIORITY_LABEL[priority]}</span>;
}

/** The pull request on a card: its number and where it stands. */
export function PullChip({ pull }: { pull: PullView }) {
  return (
    <a
      class={`pull-chip ${pull.verdict}`}
      href={pull.url}
      target="_blank"
      rel="noreferrer noopener"
      title={`${pull.title}: ${pull.reasons.join(', ')}`}
      data-verdict={pull.verdict}
      onClick={(e) => e.stopPropagation()}
    >
      #{pull.number} {VERDICT_LABEL[pull.verdict]}
    </a>
  );
}

const repoName = (repo: string): string => repo.split('/').at(-1) ?? repo;

function useGithub(route: Route) {
  const project = route.query.get('project') ?? '';
  const github = usePoll(
    () => api.get<GithubView>(`/github${project ? `?project=${encodeURIComponent(project)}` : ''}`),
    `github:${project}`,
    30_000,
  );
  const projects = usePoll(() => api.get<{ projects: ProjectView[] }>('/projects?counts=0'), 'projects', 60_000);
  return { project, github, projects: projects.data?.projects ?? [] };
}

function ProjectFilter(props: { route: Route; project: string; projects: ProjectView[] }) {
  return (
    <label class="field inline">
      <span class="sr-only">Filter by project</span>
      <select
        value={props.project}
        aria-label="Filter by project"
        onChange={(e) => {
          const q = new URLSearchParams(props.route.query);
          if (e.currentTarget.value) q.set('project', e.currentTarget.value);
          else q.delete('project');
          const text = q.toString();
          navigate(`${props.route.path}${text ? `?${text}` : ''}`);
        }}
      >
        <option value="">All projects</option>
        {props.projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

const DAY = 24 * 60 * 60 * 1000;

/** When each repo was last synced, and how to sync when none was. */
function Synced({ view }: { view: GithubView | undefined }) {
  if (!view) return null;
  if (view.repos.length === 0) {
    return (
      <p class="empty-state">
        Nothing has been synced from GitHub yet. Run <code>baton sync</code> from a checkout of a registered repo, or
        add the workflow from the docs so every pull request and issue event runs it.
      </p>
    );
  }
  return (
    <p class="synced muted">
      Synced:{' '}
      {view.repos.map((r, i) => (
        <span key={r.repo} class={Date.now() - r.syncedAt > DAY ? 'old' : undefined} title={when(r.syncedAt)}>
          {i ? ', ' : ''}
          {r.repo} {ago(r.syncedAt)}
        </span>
      ))}
      . Run <code>baton sync</code> in a repo to refresh it.
    </p>
  );
}

const GROUPS: { title: string; hint: string; verdicts: PullVerdict[] }[] = [
  {
    title: 'Needs your approval',
    hint: 'Green, but it changes code nobody has approved, or touches something sensitive. Read it before it merges.',
    verdicts: ['needs_approval'],
  },
  {
    title: 'Ready to merge',
    hint: 'Green and either approved, labelled automerge, or limited to docs, lockfiles and bot dependency updates.',
    verdicts: ['ready_to_merge'],
  },
  { title: 'Waiting on checks', hint: 'Nobody’s move until CI finishes.', verdicts: ['checks_pending'] },
  {
    title: 'Back with the author',
    hint: 'Failing checks, conflicts, requested changes or still a draft.',
    verdicts: ['changes_requested', 'checks_failing', 'conflicts', 'draft'],
  },
];

function PullRow({ pull, project }: { pull: PullView; project: string | undefined }) {
  return (
    <li class={`pull ${pull.verdict}`} data-pull={`${pull.repo}#${pull.number}`} data-verdict={pull.verdict}>
      <div class="pull-main">
        <a href={pull.url} target="_blank" rel="noreferrer noopener" class="need-title">
          {pull.title}
        </a>
        <div class="need-detail">
          <span class="mono">
            {repoName(pull.repo)}#{pull.number}
          </span>
          <span>
            by {pull.author}
            {pull.authorIsBot ? ' (bot)' : ''}
          </span>
          <span class="diff">
            <span class="plus">+{pull.additions}</span> <span class="minus">−{pull.deletions}</span> in{' '}
            {plural(pull.changedFiles, 'file')}
          </span>
          {project ? <span class="need-project">{project}</span> : null}
          {pull.card ? <Link href={cardHref(pull.projectId, pull.card.id)}>card: {pull.card.title}</Link> : null}
        </div>
        <p class="pull-why">
          <span class={`verdict ${pull.verdict}`}>{VERDICT_LABEL[pull.verdict]}</span> {pull.reasons.join(' · ')}
        </p>
      </div>
      <time dateTime={new Date(pull.updatedAt).toISOString()} title={when(pull.updatedAt)}>
        {ago(pull.updatedAt)}
      </time>
    </li>
  );
}

export function Pulls({ route }: { route: Route }) {
  const { project, github, projects } = useGithub(route);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const pulls = github.data?.pulls ?? [];
  return (
    <main class="page">
      <div class="home-head">
        <h1>Pull requests</h1>
        <span class="grow" />
        <ProjectFilter route={route} project={project} projects={projects} />
      </div>
      <ErrorNote text={github.error} />
      <Synced view={github.data} />
      {github.data && github.data.repos.length > 0 && pulls.length === 0 ? (
        <p class="quiet">No open pull requests.</p>
      ) : null}
      {GROUPS.map((group) => {
        const list = pulls.filter((p) => group.verdicts.includes(p.verdict));
        if (list.length === 0) return null;
        return (
          <section key={group.title} class="panel-card" aria-label={group.title}>
            <h2>
              {group.title} <span class="count-pill">{list.length}</span>
            </h2>
            <p class="muted hint">{group.hint}</p>
            <ul class="pulls">
              {list.map((pull) => (
                <PullRow
                  key={`${pull.repo}#${pull.number}`}
                  pull={pull}
                  project={project ? undefined : names.get(pull.projectId)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </main>
  );
}

function IssueRow(props: { issue: IssueView; project: string | undefined; onChanged: () => Promise<void> }) {
  const { issue } = props;
  const { busy, run } = useAction();
  const act = (fn: () => Promise<unknown>) =>
    run(async () => {
      await fn();
      await props.onChanged();
    });
  return (
    <tr data-issue={`${issue.repo}#${issue.number}`}>
      <td>
        <select
          class={`prio-select p${issue.priority}`}
          value={String(issue.priority)}
          disabled={busy}
          aria-label={`Priority of issue ${issue.number}`}
          title={
            issue.priorityFrom === 'board'
              ? 'Set on the board'
              : issue.priorityFrom === 'label'
                ? 'From its labels'
                : 'Default for its kind'
          }
          onChange={(e) => {
            const value = e.currentTarget.value;
            void act(() =>
              api.post('/github/priority', {
                repo: issue.repo,
                number: issue.number,
                priority: value === 'auto' ? null : Number(value),
              }),
            );
          }}
        >
          {([0, 1, 2, 3] as const).map((p) => (
            <option key={p} value={String(p)}>
              {PRIORITY_LABEL[p]}
            </option>
          ))}
          {issue.priorityFrom === 'board' ? <option value="auto">Follow labels</option> : null}
        </select>
      </td>
      <td class="issue-title">
        <a href={issue.url} target="_blank" rel="noreferrer noopener">
          {issue.title}
        </a>
        <div class="need-detail">
          <span class="mono">
            {repoName(issue.repo)}#{issue.number}
          </span>
          {issue.bug ? <span class="tag bug">bug</span> : null}
          {issue.labels
            .filter((l) => l.toLowerCase() !== 'bug')
            .slice(0, 4)
            .map((l) => (
              <span key={l} class="tag">
                {l}
              </span>
            ))}
          {props.project ? <span class="need-project">{props.project}</span> : null}
          {issue.comments ? <span>{plural(issue.comments, 'comment')}</span> : null}
        </div>
      </td>
      <td class="issue-age">
        <time dateTime={new Date(issue.createdAt).toISOString()} title={when(issue.createdAt)}>
          {ago(issue.createdAt)}
        </time>
      </td>
      <td class="issue-card">
        {issue.card ? (
          <Link href={cardHref(issue.projectId, issue.card.id)}>{issue.card.column.replace(/_/g, ' ')}</Link>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act(() =>
                api.post('/cards', {
                  repo: issue.repo,
                  title: issue.title.slice(0, 200),
                  key: `issue-${issue.number}`,
                  links: [issue.url],
                  body: `From GitHub issue #${issue.number}: ${issue.url}`,
                  column: 'backlog',
                }),
              )
            }
          >
            Make a card
          </button>
        )}
      </td>
    </tr>
  );
}

export function Issues({ route }: { route: Route }) {
  const { project, github, projects } = useGithub(route);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const bugsOnly = route.query.get('bugs') === '1';
  const all = github.data?.issues ?? [];
  const issues = bugsOnly ? all.filter((i) => i.bug) : all;
  return (
    <main class="page">
      <div class="home-head">
        <h1>Issues</h1>
        <span class="grow" />
        <label class="check">
          <input
            type="checkbox"
            checked={bugsOnly}
            onChange={(e) => {
              const q = new URLSearchParams(route.query);
              if (e.currentTarget.checked) q.set('bugs', '1');
              else q.delete('bugs');
              const text = q.toString();
              navigate(`${route.path}${text ? `?${text}` : ''}`);
            }}
          />{' '}
          Bugs only
        </label>
        <ProjectFilter route={route} project={project} projects={projects} />
      </div>
      <ErrorNote text={github.error} />
      <Synced view={github.data} />
      {github.data && github.data.repos.length > 0 && issues.length === 0 ? (
        <p class="quiet">No open {bugsOnly ? 'bugs' : 'issues'}.</p>
      ) : null}
      {issues.length > 0 ? (
        <div class="panel-card table-wrap">
          <table class="issues">
            <thead>
              <tr>
                <th>Priority</th>
                <th>Issue</th>
                <th>Opened</th>
                <th>Card</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((issue) => (
                <IssueRow
                  key={`${issue.repo}#${issue.number}`}
                  issue={issue}
                  project={project ? undefined : names.get(issue.projectId)}
                  onChanged={() => github.reload()}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p class="muted hint">
        Priority comes from an issue’s labels (P0 to P3, or a priority label; without one a security issue is high, a
        bug medium, anything else low). Set it here to overrule the labels; a sync keeps what you set.
      </p>
    </main>
  );
}
