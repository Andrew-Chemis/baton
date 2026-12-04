# Architecture

Baton is one DynamoDB table, one Lambda function and a static web app, deployed by one CDK construct. This page explains how
the pieces fit and why the board can promise that one card has one owner.

## Deployment

```mermaid
flowchart LR
  subgraph clients[" "]
    person["Person<br/>browser"]
    agent["Agent<br/>baton CLI + hooks"]
  end
  subgraph edge["CloudFront (one name)"]
    cf["/* → S3<br/>/api/* → HTTP API"]
  end
  person -->|"Cognito ID token"| cf
  agent -->|"baton_… bearer token"| cf
  cf --> s3[("S3<br/>web app")]
  cf --> api["API Gateway HTTP API"]
  api -->|"/api/human/*<br/>JWT authorizer"| fn
  api -->|"/api/agent/*<br/>Lambda authorizer"| fn
  cognito["Cognito user pool<br/>+ admins group"] -.issues.-> person
  fn["Lambda: router + token authorizer<br/>(one bundle)"] --> ddb[("DynamoDB<br/>one table, 3 GSIs")]
  mig["Lambda: migrations<br/>(same bundle)"] --> ddb
  cfn["CloudFormation deploy"] -.custom resource.-> mig
  fn -.JSON logs, EMF.-> cw["CloudWatch<br/>logs, metrics, alarms"]
```

- **Two prefixes, two authorizers.** `/api/human/*` sits behind Cognito's JWT authorizer and `/api/agent/*` behind a Lambda
  authorizer that looks the token's SHA-256 up in the table. The function checks again what the gateway attached, so a route
  wired to the wrong prefix fails closed. The token authorizer always allows and records a verdict, because an HTTP API
  cannot shape a denial: the function then answers `unauthorized`, `token_revoked` or `token_expired` with a next step.
- **One bundle, three entry points.** The same esbuild output serves the API (`index.handler`), the authorizer (the same
  handler, told apart by the event's shape) and the migrations (`index.migrate`).
- **Nothing bills while idle.** On-demand DynamoDB, an AWS-owned key, no NAT, no Secrets Manager. Alarms, custom metrics and
  the dashboard are opt-in.

## The table

| Item          | PK                     | SK          | Indexed as                                                     |
| ------------- | ---------------------- | ----------- | -------------------------------------------------------------- |
| Project       | `PROJECT#<id>`         | `META`      | GSI1 `PROJECTS` (or `PROJECTS#ARCHIVED`)                       |
| Project name  | `PNAME#<name key>`     | `META`      | (uniqueness guard)                                             |
| Repo map      | `REPO#<owner/name>`    | `META`      | (one repo, one project)                                        |
| Card          | `CARD#<id>`            | `META`      | GSI1 `BOARD#<project>` by column and position; GSI2 `REPO#<repo>`; GSI3 `ATTN#<agent>` when its agent has unread events |
| Event         | `CARD#<id>`            | `EVT#<seq>` | GSI1 `FEED#<project>` and GSI2 `FEED`, by time: the activity feed |
| Board event   | `ACT#<id>`             | `META`      | The same two feed partitions: project, agent and token changes, refusals, syncs |
| Pull, issue   | `GH#<owner/name>`      | `PR#<n>`, `ISSUE#<n>` | GSI1 `GITHUB` by project: what the last sync of the repo reported |
| Sync record   | `GH#<owner/name>`      | `SYNC`      | (when the repo was last synced, and by whom)                     |
| Card key      | `KEY#<repo/slug>`      | `META`      | (dedupes `create --key`)                                        |
| Agent, tokens | `AGENT#<id>`           | `META`, `TOK#<id>` | GSI1 `AGENTS`                                             |
| Token lookup  | `TOKEN#<sha256>`       | `META`      | (the authorizer's one read; TTL after expiry)                    |
| Idempotency   | `IDEM#<actor>#<key>`   | `META`      | (TTL 24 h)                                                      |
| Schema        | `SCHEMA`               | `META`      | (version, history, migration lock)                              |

An archived card's GSI1 and GSI2 keys move to `…#ARCHIVED`, so a board read never pays for history. GSI3 is sparse: only cards
whose last agent owes an acknowledgement are in it, which makes `baton check` one query.

## One owner per card

Every card write is a single DynamoDB transaction: the card update guarded by the sequence number it was read at, its new
events, a touch on the project, and the idempotency record. A claim adds a condition that no other holder's lease is live,
and a condition check that the card's repo still maps to its project.

```mermaid
sequenceDiagram
  participant A as Agent A
  participant B as Agent B
  participant API as Board
  participant T as Table
  A->>API: POST /cards/x/claim
  B->>API: POST /cards/x/claim
  API->>T: Transact: update card if seq=7 and no live claim
  API->>T: Transact: update card if seq=7 and no live claim
  T-->>API: A: ok (seq 8)
  T-->>API: B: ConditionalCheckFailed
  API-->>A: 200 claim, lease 10 min
  API->>T: re-read card x
  API-->>B: 409 claim_held: A in /work/x on feat/x
  loop every minute
    A->>API: heartbeat (no event, lease only)
  end
  Note over A,API: heartbeats stop: after 10 min the card shows stale
  B->>API: claim again
  API-->>B: 200, taken_over recorded
```

## Humans steer through events

A person's move, edit or comment is an event with a sequence number. The card keeps `lastHumanSeq` and the agent's
`ackedSeq`; when the first is ahead, the card is unread and in that agent's attention index. An agent cannot pass a card to
review or done while it is unread (`unacked_comments`), so it has to read what changed and acknowledge the sequence it read.
A person moving a card backward marks it `reopened` until an agent claims it again.

## The activity feed

Every card event carries its project, its card's key and title, and two index keys, so one query reads a project's history
and another the whole board's, newest first, without touching the cards. What is not about a card (a project registered or
changed, an agent or token made or removed, a sync that changed something) is a board event in the same partitions, written
in the transaction that makes the change. A write the board refuses an agent with 409 (`claim_held`, `not_holder`,
`unacked_comments`, `seq_ahead`) is recorded too, best-effort after the refusal, so a person sees agents colliding without
reading logs. Heartbeats are not in the feed: one a minute per claim would bury it, and the claim already shows the last one.

## Pull requests and issues

The board holds no GitHub credential and calls GitHub never. `baton sync` reads a repo's open pull requests and issues with
the caller's own `gh` or `GITHUB_TOKEN` and posts them as one snapshot, which replaces what the board held for that repo
(a priority a person set on the board survives). A workflow that runs it on pull request, review, check and issue events
keeps the board current; [agents.md](agents.md) has one.

Where a pull request stands is worked out at read time from the snapshot, first match wins:

| Standing            | When                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `draft`             | it is a draft                                                                                    |
| `conflicts`         | it does not merge cleanly                                                                        |
| `checks_failing`    | a check failed                                                                                   |
| `changes_requested` | a reviewer asked for changes                                                                     |
| `checks_pending`    | checks are still running                                                                         |
| `ready_to_merge`    | approved (and not labelled for a human); or labelled `automerge`; or it touches only docs, lockfiles and, from a bot, manifests |
| `needs_approval`    | everything else: it touches a sensitive path (workflows, IAM, infra, auth, migrations, secrets), carries a human-review label, its approval predates the last push, it is over 400 changed lines, or it changes code nobody has approved |

The rule is in `service/github-model.ts`, pure and tested. The board only advises: merging stays on GitHub, under whatever
branch protection the repo has. A pull request joins the card whose claim is, or last was, on its branch; an issue joins the
card keyed `issue-<number>` or linking it. Issue priority is P0 to P3 from its labels, else high for a security issue,
medium for a bug and low otherwise, unless a person set it on the board.

## Data migrations

The table records its schema version. `service/migrations.ts` is an append-only, numbered list; the construct deploys a
custom resource whose property is the version the code expects, so the deploy that raises it runs what is new. A run holds a
15-minute lock, records each migration as it finishes and resumes after a failure. Migrations rewrite an item only if it has
not changed since they read it, and every card write derives its keys afresh, so migrating next to live traffic is safe.
See [operations.md](operations.md) for recovery.

## The contract

`docs/openapi.yaml` is the API. A test holds it to the router's route table and the service's error codes, and validates
every answer of a full session against it, so the document cannot drift from the code.
