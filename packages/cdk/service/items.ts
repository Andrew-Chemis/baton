// What is stored. The wire shapes live in api-types.ts; card-model.ts turns one into the other.
import type {
  Actor,
  BoardEventType,
  Column,
  EventType,
  IssueInput,
  LastClaimView,
  Priority,
  PullInput,
} from './api-types.ts';

export interface ClaimItem {
  agentId: string;
  /** `<agentId>#<worktree>`: what the claim conditions compare. One shared token serves many sessions, so the agent id alone cannot. */
  holder: string;
  repo: string;
  worktree: string;
  branch: string;
  session: string | null;
  claimedAt: number;
  heartbeatAt: number;
  leaseUntil: number;
}

/** Stored as it is sent. */
export type LastClaimItem = LastClaimView;

export interface CardItem {
  PK: string;
  SK: 'META';
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK: string;
  GSI2SK: string;
  GSI3PK?: string | undefined;
  GSI3SK?: string | undefined;
  type: 'card';
  id: string;
  projectId: string;
  key?: string | undefined;
  title: string;
  body: string;
  repo: string;
  column: Column;
  pos: string;
  seq: number;
  lastHumanSeq: number;
  lastAgentId?: string | undefined;
  ackedSeq: number;
  reopened: boolean;
  archived: boolean;
  links: string[];
  claim?: ClaimItem | undefined;
  lastClaim?: LastClaimItem | undefined;
  createdAt: number;
  updatedAt: number;
}

export interface EventItem {
  PK: string;
  SK: string;
  type: 'event';
  cardId: string;
  seq: number;
  at: number;
  actor: Actor;
  eventType: EventType;
  payload: Record<string, unknown>;
  /** Where the card was and what it was called when this happened, so a feed page is one query. */
  projectId?: string | undefined;
  cardKey?: string | undefined;
  cardTitle?: string | undefined;
  /** The project's feed. */
  GSI1PK?: string | undefined;
  GSI1SK?: string | undefined;
  /** The whole board's feed. */
  GSI2PK?: string | undefined;
  GSI2SK?: string | undefined;
}

/** A board event that sits in no card's history: a project or agent change, or a write the board refused. */
export interface ActivityItem {
  PK: string;
  SK: 'META';
  type: 'activity';
  id: string;
  at: number;
  actor: Actor;
  eventType: BoardEventType;
  payload: Record<string, unknown>;
  projectId?: string | undefined;
  cardId?: string | undefined;
  cardKey?: string | undefined;
  cardTitle?: string | undefined;
  GSI1PK?: string | undefined;
  GSI1SK?: string | undefined;
  GSI2PK: string;
  GSI2SK: string;
}

export interface ProjectItem {
  PK: string;
  SK: 'META';
  GSI1PK: string;
  GSI1SK: string;
  type: 'project';
  id: string;
  name: string;
  nameKey: string;
  repos: string[];
  archived: boolean;
  rev: number;
  lastEventAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentItem {
  PK: string;
  SK: 'META';
  GSI1PK: string;
  GSI1SK: string;
  type: 'agent';
  id: string;
  name: string;
  createdAt: number;
}

export interface AgentTokenItem {
  PK: string;
  SK: string;
  type: 'agent-token';
  tokenId: string;
  sha256: string;
  label: string;
  createdAt: number;
  expiresAt?: number | undefined;
}

export interface TokenItem {
  PK: string;
  SK: 'META';
  type: 'token';
  agentId: string;
  tokenId: string;
  createdAt: number;
  expiresAt?: number | undefined;
  revokedAt?: number | undefined;
  ttl?: number | undefined;
}

export interface IdempotencyItem {
  PK: string;
  SK: 'META';
  type: 'idempotency';
  fingerprint: string;
  status: number;
  body: string;
  expiresAt: number;
  ttl: number;
}

interface GithubKeys {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  repo: string;
  projectId: string;
}

export interface PullItem extends GithubKeys, PullInput {
  type: 'gh-pull';
}

export interface IssueItem extends GithubKeys, IssueInput {
  type: 'gh-issue';
  /** Set on the board; a sync never changes it. */
  priorityOverride?: Priority | undefined;
}

export interface GithubSyncItem extends GithubKeys {
  type: 'gh-sync';
  syncedAt: number;
  by: Actor;
}
