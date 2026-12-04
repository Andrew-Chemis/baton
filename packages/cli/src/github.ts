// Reads a repo's open pull requests and issues from GitHub's REST API and shapes them as the board's sync expects. The board
// holds no GitHub credential: this runs where one already exists, through the `gh` command when it is installed and
// otherwise with GH_TOKEN or GITHUB_TOKEN.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CliError } from './git.ts';

const exec = promisify(execFile);

/** Fetches one REST path, such as `repos/acme/widgets/pulls?state=open`, and returns the parsed JSON. */
export type Github = (path: string) => Promise<unknown>;

const noGithub = () =>
  new CliError(
    'no_github',
    'Reading GitHub needs the `gh` command signed in (`gh auth login`), or a token in GH_TOKEN or GITHUB_TOKEN.',
  );

async function viaToken(env: NodeJS.ProcessEnv, fetcher: typeof fetch, path: string): Promise<unknown> {
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) throw noGithub();
  const base = (env.GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  const response = await fetcher(`${base}/${path}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'baton-cli' },
  });
  if (!response.ok) {
    throw new CliError(
      'github_failed',
      `GitHub answered ${response.status} for ${path}. Check that the token can read this repository's pull requests, issues and checks.`,
      1,
    );
  }
  return response.json();
}

/** `gh api` when the command exists, because it carries the session's own sign-in; a token otherwise. */
export function githubFrom(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): Github {
  let useToken = false;
  return async (path) => {
    if (!useToken) {
      try {
        const { stdout } = await exec('gh', ['api', path], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        return JSON.parse(stdout) as unknown;
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') {
          const raw = (error as { stderr?: unknown }).stderr;
          const stderr = (typeof raw === 'string' ? raw : '').trim().split('\n')[0];
          throw new CliError(
            'github_failed',
            `\`gh api ${path}\` failed${stderr ? `: ${stderr}` : ''}. Check \`gh auth status\` and that this repository is readable.`,
            1,
          );
        }
        useToken = true;
      }
    }
    return viaToken(env, fetcher, path);
  };
}

type Json = Record<string, any>;

const MAX_FILES = 60;
const MAX_PULLS = 100;
const ISSUE_PAGES = 3;

const clip = (text: unknown, max: number): string => (typeof text === 'string' ? text : '').slice(0, max);
const names = (labels: unknown): string[] =>
  (Array.isArray(labels) ? labels : [])
    .map((l: unknown) => (typeof l === 'string' ? l : String((l as Json)?.name ?? '')))
    .filter(Boolean)
    .slice(0, 50)
    .map((l) => l.slice(0, 100));
const loginOf = (user: unknown): string => clip((user as Json | null)?.login ?? 'ghost', 100) || 'ghost';
const time = (value: unknown): number => Date.parse(String(value)) || 0;

const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

/** One answer from a commit's check runs and its commit statuses: failing wins over pending, pending over passing. */
export function checksOf(runs: Json, status: Json): { checks: string; failingChecks: string[] } {
  const list: Json[] = Array.isArray(runs.check_runs) ? runs.check_runs : [];
  const statuses: Json[] = Array.isArray(status.statuses) ? status.statuses : [];
  const failing = [
    ...list.filter((r) => r.status === 'completed' && FAILED.has(r.conclusion)).map((r) => String(r.name)),
    ...statuses.filter((s) => s.state === 'failure' || s.state === 'error').map((s) => String(s.context)),
  ];
  if (failing.length > 0) {
    return { checks: 'failing', failingChecks: [...new Set(failing)].slice(0, 20).map((n) => n.slice(0, 200)) };
  }
  const pending = list.some((r) => r.status !== 'completed') || statuses.some((s) => s.state === 'pending');
  if (pending) return { checks: 'pending', failingChecks: [] };
  return { checks: list.length + statuses.length > 0 ? 'passing' : 'none', failingChecks: [] };
}

/**
 * What the reviews add up to: each reviewer's latest verdict counts, the author's own never does, and an approval counts
 * fully only when it was given on the head commit.
 */
export function reviewOf(reviews: Json[], author: string, headSha: string): { review: string; reviewers: string[] } {
  const latest = new Map<string, Json>();
  for (const r of reviews) {
    const who = loginOf(r.user);
    if (who === author) continue;
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED') latest.set(who, r);
  }
  const by = (state: string) => [...latest].filter(([, r]) => r.state === state);
  const asked = by('CHANGES_REQUESTED');
  if (asked.length > 0) return { review: 'changes_requested', reviewers: asked.map(([who]) => who) };
  const approved = by('APPROVED');
  if (approved.length === 0) return { review: 'none', reviewers: [] };
  const onHead = approved.filter(([, r]) => r.commit_id === headSha);
  return onHead.length > 0
    ? { review: 'approved', reviewers: onHead.map(([who]) => who) }
    : { review: 'approved_stale', reviewers: approved.map(([who]) => who) };
}

async function pullOf(github: Github, repo: string, listed: Json): Promise<Json> {
  const number = Number(listed.number);
  const sha = String(listed.head?.sha ?? '');
  const [detail, files, reviews, runs, status] = (await Promise.all([
    github(`repos/${repo}/pulls/${number}`),
    github(`repos/${repo}/pulls/${number}/files?per_page=100`),
    github(`repos/${repo}/pulls/${number}/reviews?per_page=100`),
    github(`repos/${repo}/commits/${sha}/check-runs?per_page=100`),
    github(`repos/${repo}/commits/${sha}/status`),
  ])) as [Json, Json[], Json[], Json, Json];
  const author = loginOf(listed.user);
  const paths = files.map((f) => clip(f.filename, 400)).filter(Boolean);
  const changedFiles = Number(detail.changed_files ?? paths.length);
  return {
    number,
    title: clip(listed.title, 300) || `#${number}`,
    url: String(listed.html_url),
    author,
    authorIsBot: listed.user?.type === 'Bot' || author.endsWith('[bot]'),
    draft: listed.draft === true,
    headRef: clip(listed.head?.ref, 255),
    baseRef: clip(listed.base?.ref, 255),
    labels: names(listed.labels),
    additions: Number(detail.additions ?? 0),
    deletions: Number(detail.deletions ?? 0),
    changedFiles,
    files: paths.slice(0, MAX_FILES),
    filesTruncated: changedFiles > Math.min(paths.length, MAX_FILES),
    ...checksOf(runs, status),
    ...reviewOf(reviews, author, sha),
    mergeable:
      detail.mergeable === false || detail.mergeable_state === 'dirty'
        ? 'conflicts'
        : detail.mergeable === true
          ? 'clean'
          : 'unknown',
    createdAt: time(listed.created_at),
    updatedAt: time(listed.updated_at),
  };
}

const issueOf = (raw: Json): Json => ({
  number: Number(raw.number),
  title: clip(raw.title, 300) || `#${raw.number}`,
  url: String(raw.html_url),
  author: loginOf(raw.user),
  labels: names(raw.labels),
  comments: Number(raw.comments ?? 0),
  createdAt: time(raw.created_at),
  updatedAt: time(raw.updated_at),
});

/** The body of `POST /github/sync` for `repo`: every open pull request (the 100 most recently updated) and open issue. */
export async function snapshot(github: Github, repo: string): Promise<{ repo: string; pulls: Json[]; issues: Json[] }> {
  const listed = (await github(
    `repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${MAX_PULLS}`,
  )) as Json[];
  const pulls: Json[] = [];
  // Four at a time: each pull request costs five requests, and GitHub slows a client that sends many at once.
  for (let i = 0; i < listed.length; i += 4) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- batches on purpose, to stay under GitHub's secondary rate limit
    pulls.push(...(await Promise.all(listed.slice(i, i + 4).map((p) => pullOf(github, repo, p)))));
  }
  const issues: Json[] = [];
  for (let page = 1; page <= ISSUE_PAGES; page += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a page is asked for only when the one before it was full
    const batch = (await github(`repos/${repo}/issues?state=open&per_page=100&page=${page}`)) as Json[];
    // The issues endpoint lists pull requests too; they carry a `pull_request` key.
    issues.push(...batch.filter((raw) => raw.pull_request === undefined).map(issueOf));
    if (batch.length < 100) break;
  }
  return { repo, pulls, issues };
}
