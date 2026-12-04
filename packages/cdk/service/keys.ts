import type { Column } from './api-types.ts';

export const projectKey = (id: string) => ({ PK: `PROJECT#${id}`, SK: 'META' });
export const projectNameKey = (nameKey: string) => ({ PK: `PNAME#${nameKey}`, SK: 'META' });
export const repoKey = (repo: string) => ({ PK: `REPO#${repo}`, SK: 'META' });
export const cardKey = (id: string) => ({ PK: `CARD#${id}`, SK: 'META' });
const eventSort = (seq: number) => `EVT#${String(seq).padStart(8, '0')}`;
export const eventKey = (cardId: string, seq: number) => ({ PK: cardKey(cardId).PK, SK: eventSort(seq) });
/** Sort-key bounds of the events after `since`: a BETWEEN, because the card's own META item sorts after every EVT# key. */
export const eventRange = (since: number) => ({ lo: eventSort(since + 1), hi: 'EVT#99999999' });
export const cardKeyItem = (key: string) => ({ PK: `KEY#${key}`, SK: 'META' });
export const agentKey = (id: string) => ({ PK: `AGENT#${id}`, SK: 'META' });
export const AGENT_TOKEN_PREFIX = 'TOK#';
export const agentTokenKey = (agentId: string, tokenId: string) => ({
  PK: agentKey(agentId).PK,
  SK: `${AGENT_TOKEN_PREFIX}${tokenId}`,
});
export const tokenKey = (sha256: string) => ({ PK: `TOKEN#${sha256}`, SK: 'META' });
export const idempotencyKey = (actor: string, key: string) => ({ PK: `IDEM#${actor}#${key}`, SK: 'META' });

export const boardPartition = (projectId: string) => `BOARD#${projectId}`;
export const columnPrefix = (column: Column) => `COL#${column}#`;
export const boardSort = (column: Column, pos: string, id: string) => `COL#${column}#${pos}#${id}`;
export const PROJECTS_PARTITION = 'PROJECTS';
export const ARCHIVED_PROJECTS_PARTITION = 'PROJECTS#ARCHIVED';
export const AGENTS_PARTITION = 'AGENTS';
export const repoPartition = (repo: string) => `REPO#${repo}`;
/**
 * Where an archived card's board and repo index entries move, so the live board's queries never read archived cards. A repo
 * or project id cannot contain `#`, so the suffix cannot collide with a live partition.
 */
export const archivedPartition = (partition: string) => `${partition}#ARCHIVED`;
export const attentionPartition = (agentId: string) => `ATTN#${agentId}`;

/** Every event on the board, newest last: the feed a person reads to see what the agents did. */
export const FEED_ALL = 'FEED';
export const feedPartition = (projectId: string) => `FEED#${projectId}`;
/** Sorts by time; `id` keeps two events of one millisecond apart. */
export const feedSort = (at: number, id: string) => `${String(at).padStart(15, '0')}#${id}`;
export const activityKey = (id: string) => ({ PK: `ACT#${id}`, SK: 'META' });

/** What a repo's last GitHub sync left: one item per open pull request and issue, and the sync's own mark. */
export const githubPartition = (repo: string) => `GH#${repo}`;
const number8 = (n: number) => String(n).padStart(8, '0');
export const pullSort = (number: number) => `PR#${number8(number)}`;
export const issueSort = (number: number) => `ISSUE#${number8(number)}`;
/** Every synced pull request and issue on the board, by project. */
export const GITHUB_INDEX = 'GITHUB';
export const githubIndexSort = (projectId: string, sort: string) => `${projectId}#${sort}`;
