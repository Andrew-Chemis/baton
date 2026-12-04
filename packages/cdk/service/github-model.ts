// Pure rules over what a GitHub sync reported: where a pull request stands and whose move it is, and how urgent an issue is.
// No I/O. The board never merges anything; it says what a person can merge without reading and what they should read first.
import type { IssueInput, Priority, PullInput, PullVerdict } from './api-types.ts';

/** A change to any of these is read by a person before it merges, whoever wrote it and whatever CI says. */
export const SENSITIVE_PATHS = [
  '.github/**',
  '**/infra/**',
  '**/cdk/src/**',
  '**/terraform/**',
  '**/*.tf',
  '**/migrations/**',
  '**/migrations.*',
  '**/Dockerfile',
  '**/.env*',
  '**/*secret*',
  '**/*iam*',
  '**/auth*',
];

/** A pull request that changes nothing else can merge on green checks alone. */
export const SAFE_PATHS = [
  '**/*.md',
  'docs/**',
  '**/CHANGELOG*',
  '**/*.snap',
  '**/__snapshots__/**',
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/yarn.lock',
];

/** Dependency manifests: safe from a dependency bot, a person's read from anyone else. */
const MANIFESTS = ['**/package.json', '**/pnpm-workspace.yaml'];

export const HUMAN_LABELS = ['needs-human', 'needs-review', 'do-not-merge'];
export const AUTO_LABELS = ['automerge', 'auto-merge', 'safe-to-merge'];
/** More changed lines than this is a person's read. */
export const MAX_AUTO_LINES = 400;

const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** A double star crosses directories and a single one stays inside one; a leading double-star segment also matches at the root. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 1;
    } else if (glob[i] === '*') {
      out += '[^/]*';
    } else {
      out += escape(glob[i] as string);
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

const matcher = (globs: string[]) => {
  const patterns = globs.map(globToRegExp);
  return (path: string) => patterns.some((p) => p.test(path));
};
const isSensitive = matcher(SENSITIVE_PATHS);
const isSafe = matcher(SAFE_PATHS);
const isManifest = matcher(MANIFESTS);

const hasLabel = (labels: string[], wanted: string[]) => labels.find((l) => wanted.includes(l.toLowerCase()));

export interface Standing {
  verdict: PullVerdict;
  reasons: string[];
}

/**
 * Where a pull request stands. In order: what sends it back to its author, what it waits on, then whether a person has to
 * read it. A green pull request can merge unread only when a person approved its latest commit, or it carries an automerge
 * label, or it changes only safe paths (dependency manifests too, from a bot); a sensitive path, a human label, a large diff
 * or an approval older than the last push always asks for a person.
 */
export function standingOf(pull: PullInput): Standing {
  if (pull.draft) return { verdict: 'draft', reasons: ['still a draft'] };
  if (pull.mergeable === 'conflicts') return { verdict: 'conflicts', reasons: [`conflicts with ${pull.baseRef}`] };
  if (pull.checks === 'failing') {
    const names = pull.failingChecks.slice(0, 3).join(', ');
    return { verdict: 'checks_failing', reasons: [names ? `failing: ${names}` : 'checks are failing'] };
  }
  if (pull.review === 'changes_requested') {
    return {
      verdict: 'changes_requested',
      reasons: [`changes requested by ${pull.reviewers.join(', ') || 'a reviewer'}`],
    };
  }
  if (pull.checks === 'pending') return { verdict: 'checks_pending', reasons: ['checks are still running'] };

  const green = pull.checks === 'none' ? 'no checks ran' : 'checks pass';
  const must: string[] = [];
  const label = hasLabel(pull.labels, HUMAN_LABELS);
  if (label) must.push(`labelled ${label}`);
  const sensitive = pull.files.filter(isSensitive);
  if (sensitive.length > 0) {
    must.push(
      `touches ${sensitive[0]}${sensitive.length > 1 ? ` and ${sensitive.length - 1} more sensitive path(s)` : ''}`,
    );
  }
  if (pull.review === 'approved_stale') must.push('approved before the last push');

  if (pull.review === 'approved' && !label) {
    return { verdict: 'ready_to_merge', reasons: [`approved by ${pull.reviewers.join(', ') || 'a reviewer'}`, green] };
  }
  const lines = pull.additions + pull.deletions;
  if (pull.filesTruncated || lines > MAX_AUTO_LINES) must.push(`${lines} lines changed in ${pull.changedFiles} files`);
  if (must.length > 0) return { verdict: 'needs_approval', reasons: must };

  const auto = hasLabel(pull.labels, AUTO_LABELS);
  if (auto) return { verdict: 'ready_to_merge', reasons: [`labelled ${auto}`, green] };
  if (pull.files.length > 0 && pull.files.every((f) => isSafe(f) || (pull.authorIsBot && isManifest(f)))) {
    const what = pull.files.every(isSafe)
      ? 'only docs, lockfiles or snapshots change'
      : 'a dependency update from a bot';
    return { verdict: 'ready_to_merge', reasons: [what, green] };
  }
  return { verdict: 'needs_approval', reasons: ['changes code and nobody has approved it'] };
}

/** A person's move first (review, then merge), then what waits on checks, then what went back to its author. */
export const VERDICT_ORDER: PullVerdict[] = [
  'needs_approval',
  'ready_to_merge',
  'checks_pending',
  'changes_requested',
  'checks_failing',
  'conflicts',
  'draft',
];

const PRIORITY_LABELS: [RegExp, Priority][] = [
  [/^(p0|sev[-: ]?1|critical|urgent|blocker)$|priority[:/ -]+(critical|urgent|p0)/, 0],
  [/^(p1|sev[-: ]?2|high)$|priority[:/ -]+(high|p1)/, 1],
  [/^(p2|sev[-: ]?3|medium)$|priority[:/ -]+(medium|normal|p2)/, 2],
  [/^(p3|sev[-: ]?4|low)$|priority[:/ -]+(low|p3)/, 3],
];

export const isBug = (issue: Pick<IssueInput, 'labels'>): boolean =>
  issue.labels.some((l) => /^(bug|regression|defect)$|^(type|kind)[:/ -]+bug$/i.test(l));

/** A priority label wins; without one a security issue is high, a bug medium and anything else low. */
export function priorityOf(issue: Pick<IssueInput, 'labels'>): { priority: Priority; from: 'label' | 'default' } {
  const found = issue.labels
    .map((l) => PRIORITY_LABELS.find(([pattern]) => pattern.test(l.toLowerCase()))?.[1])
    .filter((p): p is Priority => p !== undefined);
  if (found.length > 0) return { priority: Math.min(...found) as Priority, from: 'label' };
  if (issue.labels.some((l) => /security|vulnerab/i.test(l))) return { priority: 1, from: 'default' };
  return { priority: isBug(issue) ? 2 : 3, from: 'default' };
}
