// The wire contract. The web app and the tests import these types; the CLI prints whatever the API returns and keeps no copy.

export const COLUMNS = ['backlog', 'ready', 'in_progress', 'in_review', 'done', 'blocked'] as const;
export type Column = (typeof COLUMNS)[number];

/** The board's flow, left to right. `blocked` sits outside it: it never counts as backward or forward. */
const FLOW: readonly Column[] = COLUMNS.filter((column) => column !== 'blocked');

/** Review and Done are where an agent says the work is finished. */
export const isReview = (column: Column | undefined): column is 'in_review' | 'done' =>
  column === 'in_review' || column === 'done';

/** `to` is further along the flow than `from`. */
export const isForward = (from: Column, to: Column): boolean => {
  const a = FLOW.indexOf(from);
  const b = FLOW.indexOf(to);
  return a >= 0 && b > a;
};

/** `to` is earlier in the flow than `from`: for a human move, the work is not done (Requirement 4.1). */
export const isBackward = (from: Column, to: Column): boolean => isForward(to, from);

export const RELEASE_REASONS = ['done', 'paused', 'blocked', 'session_ended'] as const;

export type ErrorCode =
  | 'claim_held'
  | 'not_holder'
  | 'seq_ahead'
  | 'unacked_comments'
  | 'missing_worktree'
  | 'repo_mismatch'
  | 'token_revoked'
  | 'token_expired'
  | 'payload_too_large'
  | 'idempotent_replay'
  | 'repo_unregistered'
  | 'repo_taken'
  | 'name_taken'
  | 'project_has_claims'
  | 'invalid_request'
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'conflict'
  | 'internal';

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  card?: CardView;
  claim?: ClaimView;
  /** The sequence the refusal is about: the unacknowledged human event, or the card's current sequence. */
  seq?: number;
  /** The project that already holds a repo or a name. */
  project?: { id: string; name: string };
}

export type ActorKind = 'human' | 'agent';
export interface Actor {
  kind: ActorKind;
  id: string;
}

export type CardState = 'claimed' | 'stale' | 'unowned' | 'unclaimed';

export interface ClaimView {
  agentId: string;
  repo: string;
  worktree: string;
  branch: string;
  session: string | null;
  claimedAt: number;
  heartbeatAt: number;
  leaseUntil: number;
  stale: boolean;
}

/** How a claim ended. */
export type ClaimEnd = 'released' | 'taken_over' | 'human_done' | 'archived';

/** Where the last claim was left, so a later agent resumes in the right worktree and branch. */
export interface LastClaimView {
  agentId: string;
  repo: string;
  worktree: string;
  branch: string;
  session: string | null;
  endedAt: number;
  endedBy: ClaimEnd;
  reason: string | null;
}

export interface CardView {
  id: string;
  projectId: string;
  key: string | null;
  title: string;
  /** Left out of listings; present on a single card. */
  body?: string;
  repo: string;
  column: Column;
  pos: string;
  seq: number;
  lastHumanSeq: number;
  lastAgentId: string | null;
  ackedSeq: number;
  reopened: boolean;
  archived: boolean;
  links: string[];
  claim: ClaimView | null;
  lastClaim: LastClaimView | null;
  state: CardState;
  /** The last agent has not acknowledged the latest human event. */
  unread: boolean;
  createdAt: number;
  updatedAt: number;
}

/** The card fields an edit event records, only those that changed. */
export type CardEdit = { title?: string; body?: string; links?: string[] };

/** What each kind of event carries, as the board writes it. */
export type EventPayloads = {
  created: { title: string; column: Column; key?: string };
  edited: { archived: true } | CardEdit;
  moved: { from: Column; to: Column };
  commented: { text: string };
  claimed: { worktree: string; branch: string; session: string | null };
  taken_over: {
    previous: { agentId: string; worktree: string; branch: string; heartbeatAt: number };
    worktree: string;
    branch: string;
    session: string | null;
  };
  released: { reason: string; to?: Column };
  /** The card's last agent read everything a human had written up to `seq`. */
  acked: { seq: number };
};

export type EventType = keyof EventPayloads;

/** An event's type with the payload that type carries. */
export type EventBody = { [T in EventType]: { type: T; payload: EventPayloads[T] } }[EventType];

export type EventView = { seq: number; at: number; actor: Actor } & EventBody;

/** What happens to the board outside any one card's history, and what each carries. */
export type BoardEventPayloads = {
  project_registered: { name: string; repos: string[] };
  /** `name` is the new name. */
  project_changed: { name?: string; addRepos?: string[]; removeRepos?: string[] };
  project_archived: { name: string };
  agent_created: { agentId: string };
  agent_deleted: { agentId: string; revokedTokens: number };
  token_issued: { agentId: string; label: string; expiresAt: number };
  token_revoked: { agentId: string; label: string };
  /** The board refused an agent's write on a card: `action` is what it tried, `code` is why not. */
  refused: { action: RefusedAction; code: ErrorCode; holder?: string };
  /** A sync that changed what the board knows: the numbers that appeared and the ones that closed or merged. */
  github_synced: {
    repo: string;
    pullsOpened: number[];
    pullsClosed: number[];
    issuesOpened: number[];
    issuesClosed: number[];
  };
  issue_prioritized: { repo: string; number: number; title: string; priority: Priority | null };
};

export type RefusedAction = 'take' | 'release' | 'move' | 'heartbeat' | 'ack';
export type BoardEventType = keyof BoardEventPayloads;
export type BoardEventBody = { [T in BoardEventType]: { type: T; payload: BoardEventPayloads[T] } }[BoardEventType];

/** One line of the activity feed: a card event, or a board event that belongs to no card's history. */
export type ActivityView = {
  /** Unique in the feed; not a card or event id. */
  id: string;
  at: number;
  actor: Actor;
  projectId: string | null;
  /** The card as it was named when this happened. */
  card: { id: string; key: string | null; title: string } | null;
} & (EventBody | BoardEventBody);

export interface ProjectCounts {
  total: number;
  claimed: number;
  stale: number;
  unowned: number;
  reopened: number;
  unread: number;
  inReview: number;
  /** Live cards in each column: the project's progress. */
  columns: Record<Column, number>;
  /** Cards in Done that got there, or were last touched, within the past seven days. */
  doneRecent: number;
}

/** The home page in one read: every live project with its counts, and the cards worth a look. */
export interface OverviewView {
  projects: ProjectView[];
  /**
   * Live cards, without bodies, that someone is on or that wait on someone: held (live or stale), unowned, in review,
   * blocked, reopened or unread. Most recently updated first.
   */
  cards: CardView[];
}

export interface ProjectView {
  id: string;
  name: string;
  repos: string[];
  archived: boolean;
  lastEventAt: number;
  createdAt: number;
  counts?: ProjectCounts;
}

export interface AgentTokenView {
  tokenId: string;
  label: string;
  createdAt: number;
  /** Epoch milliseconds after which the token is refused; null for a token made before expiry existed. */
  expiresAt: number | null;
}

export interface AgentView {
  id: string;
  name: string;
  createdAt: number;
  tokens: AgentTokenView[];
}

export interface Warning {
  code: 'branch_reused';
  message: string;
  card: { id: string; title: string; key: string | null };
}

export interface ClaimResponse {
  card: CardView;
  warnings: Warning[];
  /** Human events after the card's acknowledged sequence, so the agent reads them as it takes the card. */
  pending: EventView[];
  /** True when this agent already held the card: nothing was written but the lease. */
  alreadyHeld: boolean;
  leaseSeconds: number;
  heartbeatSeconds: number;
}

/** What CI says about a pull request's head commit. `none` is a repo with no checks. */
export type PullChecks = 'passing' | 'failing' | 'pending' | 'none';
/** `approved_stale` is an approval given before the last push. */
export type PullReview = 'approved' | 'approved_stale' | 'changes_requested' | 'none';
export type PullMergeable = 'clean' | 'conflicts' | 'unknown';

/** An open pull request as a sync reports it. */
export interface PullInput {
  number: number;
  title: string;
  url: string;
  author: string;
  authorIsBot: boolean;
  draft: boolean;
  headRef: string;
  baseRef: string;
  labels: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Changed paths, at most 60; `filesTruncated` says there were more. */
  files: string[];
  filesTruncated: boolean;
  checks: PullChecks;
  failingChecks: string[];
  review: PullReview;
  reviewers: string[];
  mergeable: PullMergeable;
  createdAt: number;
  updatedAt: number;
}

/** An open issue as a sync reports it. */
export interface IssueInput {
  number: number;
  title: string;
  url: string;
  author: string;
  labels: string[];
  comments: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Where a pull request stands. `needs_approval` and `ready_to_merge` are a person's move; `checks_pending` is nobody's;
 * the rest go back to whoever wrote it.
 */
export type PullVerdict =
  | 'ready_to_merge'
  | 'needs_approval'
  | 'checks_pending'
  | 'checks_failing'
  | 'changes_requested'
  | 'conflicts'
  | 'draft';

/** The card a pull request or an issue belongs to. */
export interface LinkedCard {
  id: string;
  key: string | null;
  title: string;
  column: Column;
}

export interface PullView extends PullInput {
  repo: string;
  projectId: string;
  verdict: PullVerdict;
  /** Why, in words a person can act on: "touches .github/workflows/ci.yml", "approved by sam". */
  reasons: string[];
  /** The card whose claim is, or last was, on this pull request's branch. */
  card: LinkedCard | null;
}

/** 0 urgent, 1 high, 2 medium, 3 low. */
export type Priority = 0 | 1 | 2 | 3;

export interface IssueView extends IssueInput {
  repo: string;
  projectId: string;
  bug: boolean;
  priority: Priority;
  /** Whether a person set the priority here, a label gave it, or it is the default for its kind. */
  priorityFrom: 'board' | 'label' | 'default';
  /** The card made for this issue: its key is `<repo>/issue-<number>`, or it links the issue. */
  card: LinkedCard | null;
}

export interface GithubView {
  /** When each repo was last synced; a repo never synced is absent. */
  repos: { repo: string; projectId: string; syncedAt: number; by: Actor }[];
  /** A person's move first, then by age. */
  pulls: PullView[];
  /** Most urgent first, then oldest. */
  issues: IssueView[];
}
