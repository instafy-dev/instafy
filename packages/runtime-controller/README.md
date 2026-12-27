# Runtime Controller Guide

This document explains how the Instafy runtime controller is structured and how to work with it while we migrate to a conversational, workspace-first workflow.

## Purpose
- Orchestrate conversations, runs, and artifacts against a per-project workspace on disk (either a local-canonical folder or a hosted materialized checkout).
- Act as the single entrypoint for Studio, runtime agents, and automation harnesses.
- Broadcast status and results via server-sent events so the UI stays in sync.
- Expose optional modules (GitHub builds, hosting, etc.) without hardcoding any single deployment path.

## Core Responsibilities
- **Workspace management**: every project lives under `<WORKSPACE_ROOT>/<project_id>`. `WORKSPACE_ROOT` is the controller/runtime root; each project gets its own child directory. File mutations are applied by a project origin (`/apply` via origin). Clients list and read files through origin endpoints (`/entries`, `/files`, `/raw`). When multiple actors can touch the same workspace tree, run a watcher that emits `workspace.file_changed` events through `/events` so connected clients re-read files immediately after a save.
- **Conversation + run lifecycle**: `/dispatch-prompt` inserts conversations/runs, enqueues jobs, and tracks results in Postgres.
- **Runtime coordination**: `/runtime/register`, `/runtime/ensure`, and `/agent/*` coordinate the runtime agents that execute jobs.
- **Origin management**: every runtime launch upserts an `origin_instances` row, injects the origin env block for allocators, and tracks presence/endpoint updates from `POST /origin/register` + `POST /projects/:id/origin/presence/beat`.
- **Event streaming**: `/events` emits `ControllerEvent` payloads (run queued/progress/completed, preview updates, job output) scoped to project, session, or conversation channels.
- **Credits & policy enforcement**: `/credits` forwards ledger calls to Supabase and enforces sandbox credit seeds.
- **Conversation hydration**: leased jobs now include the latest conversation messages and agents should persist assistant replies back to the conversation via `/agent/complete`.
- **Conversation continuation**: dispatch restores provider conversation state saved by an authenticated job completion within the same project, conversation, agent and AI connection. The controller matches the historical job's credential, rather than comparing an upstream provider name with an execution engine such as `codex-embedded`. Managed AI state requires the historical platform job record; changed connections and legacy jobs without a completion snapshot fall back to conversation history. After a new stateful completion, later follow-ups can resume its snapshot. A runtime still verifies that the saved local rollout is available before resuming it. State is selected at dispatch, so jobs already queued before a predecessor completes do not acquire that later snapshot automatically.
- **Apply vs respond**: when an agent finishes without changing files, the controller marks the run as `success` immediately so question/answer flows complete without a review gate.

## Concept Map
- **Project**: primary record keyed by UUID; links to Supabase orgs and the workspace directory.
- **Workspace**: files and artifacts under `<WORKSPACE_ROOT>/<project_id>`; controller guards path traversal before touching disk.
- **Conversation**: ordered sequence of prompts/messages for a project; runs reference a conversation when applicable.
- **Run**: a single automation attempt (prompt generation, deploy, module apply). Runs emit SSE and persist structured results retrievable at `/runs/:id/result`.
- **Runtime**: an execution environment (a hosted runtime agent or a Desktop runtime). Agents authenticate via `/agent/login` and renew work with leases/heartbeats.
- **Events**: JSON payloads with shape `{ kind, project_id, session_id, conversation_id, run_id, job_id, data, timestamp }`. Channels include `session:<uuid>` and `conversation:<uuid>`.

## Typical Flow (Prompt/Deploy)
1. Studio raises a prompt such as "deploy this to a domain" and calls `/dispatch-prompt`.
2. Controller validates credits, ensures a runtime (`/runtime/ensure`), and enqueues a job for the agent.
3. Agent streams progress via `controller.events` and reports artifacts (files, logs) back to the workspace.
4. When finished, the controller writes the run result (preview URL, deployment metadata, etc.) and broadcasts `run.completed`.
5. UI fetches `/runs/:id/result` if it needs the final payload.

## Optional Integration Modules
- **Hosting & domains**: deploy prompts should create/update `preview_deployments` records and persist assigned domains inside the workspace.
- **Analytics/telemetry**: emit structured events (`kind: "deploy.telemetry"`, etc.) instead of embedding provider-specific logic in the controller core.

## HTTP Surface (selected)
| Method | Route | Notes |
| --- | --- | --- |
| POST | `/dispatch-prompt` | Main entrypoint for conversations and module runs on an authorized existing project. Only service-role callers may bootstrap a missing project. Returns `{ runId, promptId, ... }`. |
| POST | `/projects/:id/conversations/blank` | Creates a conversation. Private chats accept `initialParticipantUserIds` and return the IDs committed atomically with the conversation. |
| POST | `/conversations/:id/messages/record` | Records a user or assistant message; human metadata may include canonical `mentionedUserIds`. |
| POST | `/conversations/:id/stop` | Human-only, project-write and conversation-access checked. Accepts `{jobIds: UUID[]}` (1–100 exact IDs); atomically cancels selected queued/leased jobs and returns `{ok, canceledJobIds, canceledRunIds, alreadyFinishedJobIds}`. Foreign/missing IDs reject the entire request. |
| GET | `/events` | SSE stream; filters by `projectId`, `sessionId`, `conversationId`, `runId`, or `kinds`. |
| GET | `/runs` | List runs for a project/session. |
| GET | `/runs/:run_id/result` | Fetch stored result JSON (fallback if SSE missed). |
| POST | `/runtime/ensure` | Guarantee a runtime record exists (creates idle agents when missing). |
| POST | `/auth/session` | Exchanges a signed-in user's Supabase access token for a controller session token, `{ token, tokenType, expiresIn, expiresAt }`. Any other credential, a controller session token included, gets 401. See [Controller sessions](#controller-sessions). |
| POST | `/agent/login` | Exchange shared key for agent token, lease/heartbeat URLs, and proxy envelope. |
| POST | `/agent/lease` | Claim work with a signed runtime ID bound to an eligible registered runtime and its current generation, including when `STRICT_MODE=false`. A held poll returns no jobs. Events and periodic rechecks still check the queue. A short provider retry waits for both its turn and worker holds to end, if present. When only retries are waiting, the controller schedules a recheck for the first one due, allowing one polling interval before the first timer response. It may end a wait early to renew the poll before a retry falls due. The next fresh request must still pass all lease checks. At the final timeout the controller checks for deletion with the current runtime binding and leaves the queue search to the next request. An empty answer to a person's own runtime that holds one of their Claude Code logins at its plan's limit names it in `claude_code_try_again` once they asked for it to be tried again ([Local-engine turns](../../docs/Local-Engine-Turns.md), 11.11). |
| POST | `/agent/heartbeat` | Renew the signed runtime's job lease. Both this route and a full lease poll send a runtime update only when `last_seen_at` is missing or more than 30 seconds old. A lease poll that already saw an overdue timestamp requests a writer lock directly. If a shared check finds an update due, the controller releases the shared lock before requesting the writer lock. Both paths recheck the runtime, generation and timestamp under the writer lock before updating. Job renewal and capacity checks still run on every valid heartbeat. |
| POST | `/agent/message` | Post a step or reply of a job. Only the runtime that leased the job, while it is `leased`, for every job and including when `STRICT_MODE=false`: a token with no runtime ID gets 401; another runtime, or any runtime for a queued or requeued job, gets 404 (403 in strict mode) and writes nothing. |
| POST | `/agent/complete` | End a job with its outcome, under the same rule as `/agent/message`. There is no lease-expiry check: a runtime whose lease lapsed while nothing requeued the job still ends it. A completion that matches no job its runtime holds is logged with the job's status. |
| POST | `/agent/jobs/:job_id/proxy-token` | Renew the proxy token of the runtime's active, unexpired job lease with `{lease_attempt}`. Machine authentication and runtime generation are required; identity comes from the stored job and renewal never extends its lease. |
| POST | `/agent/jobs/:job_id/web-searches` | With `{lease_attempt, deeper_research, starts_over}`, from the runtime that holds an Instafy AI job's lease: the message's routing step read the person's words as asking for deeper research, so the message may run 8 web searches instead of 2; or this lease attempt starts over on a runtime that holds none of an earlier attempt's searches, which no completion charged, so they go back to the message. |
| POST | `/internal/managed-web-search/claim`, `/internal/managed-web-search/settle` | The proxy, with its credential-lease bearer, before an Instafy AI job's searches: how many may run, counted per message across its jobs, none while `MANAGED_AI_NATIVE_WEB_SEARCH` is off, none for a job without its lease or a background check that has not answered; and how many of a check's searches ran, the rest going back. Each check has the proxy's id: asked or settled again it changes nothing more, and one settled before it lands takes nothing. See `docs/Credits-Billing.md`, "Web search for Instafy AI". |
| POST | `/agent/secrets` | Resolve granted secrets only for the signed runtime's exact active, unexpired job lease and current runtime generation, including when `STRICT_MODE=false`. |
| POST | `/credits` | Apply authenticated credit-ledger operations through the controller. |
| POST | `/projects/:id/git/access_token` | Mint project Git tokens. Requires the [Git grant migration](../../docs/Git-Service.md#pausing-new-git-grants). A maintenance hold or unavailable check returns 503. `git.delete` is a 60-second, service-auth-only, single-scope cleanup capability. |
|  |  | Controller no longer serves `/fs/*`; clients should use project origin endpoints (`/entries`, `/files`, `/raw`). |
| POST | `/projects/:id/origin/presence/beat` | Project-scoped presence updates from an origin. |
| ANY | `/origin/:originId/*path` | Proxy to a workspace origin for an exact allowlist of routes, with the origin access token's scopes: reads (`entries`, `files/*`, `raw/*`, `git/status`, `git/diff`, `git/history`, `git/history/review`, `git/recovery`) and writes (`apply`, `git/sync`, `git/revert`, `git/revert-commit`, `git/recovery/restore`, `git/recovery/dismiss`). `POST git/revert-commit` is forwarded only when the request sends an `X-Instafy-Client` label such as `web/1.2.3` (letters, digits and `. _ - / +`, at most 64 bytes); without it the route answers 404, so a client that offers Revert must send the header. The label is otherwise diagnostics only. The browser host routes `GET`/`HEAD browser/host` (`browser.view`) and `POST browser/host/start` (`browser.control`, body at most 4 KiB) are forwarded only while `HOSTED_BROWSER_HOST` covers the origin's space; otherwise they answer 404. A person's own machine without its tunnel answers 503 `origin_needs_tunnel` (see `SELF_HOSTED_ORIGIN_NETWORKS`). |
| GET | `/operator/credential-encryption/census` | Service-role only. Read-only count of stored secrets per table by the key that opens them. See [Rotating the credential encryption key](#rotating-the-credential-encryption-key). |
| POST | `/operator/credential-encryption/reencrypt` | Service-role only. Rewrites stored secrets still under a previous key with the primary key. |

Refer to `src/main.rs` for the complete list, including agent callbacks and admin endpoints (`/runtime/stop`).

The migrations make all of the controller's own tables, so on a migrated database it
changes no schema, and its database role needs no right to change one. For one release, a
controller that starts before `20261225153200` to `20261225153208` ran still makes a missing
table for signing keys, sign-in events or project secrets itself, and logs a warning that
names the migration. Apply them before the next release, whose controller no longer does this.

Conversation Stop acknowledges committed controller cancellation, not executor shutdown.
Runtimes observe lease loss on heartbeat or rejected output, then request local shutdown;
an in-flight tool may take longer to exit, and completed side effects are not rolled back.
Terminal jobs are safe no-ops. The endpoint never broadens its supplied job snapshot and
does not trigger an immediate queue drain. Separately queued user messages are preserved
and remain eligible for normal queue scheduling, including the recovery sweep; Stop does
not pause the conversation's queue. If it selects every live worker
of a plan group, the same transaction persists checkpoint suppression in its trusted
`run_cancellation` notice; later completions and sweeps check that intent under the group's
checkpoint lock. A lead checkpoint committed before Stop acquired that lock is separate
work outside the snapshot. Existing interrupt/cancel routes retain their prior behavior.
The notice records `details.actorUserId`, `agentHandles`, per-job `agents`, `jobIds`,
`runIds`, and `stopRequested`. Run snapshots expose reserved `metadata.initiatingUserId`
derived from the initiating job's controller-authored user ID, never caller metadata.

### Controller sessions

`POST /auth/session` issues a controller session token, signed with `USER_TOKEN_SECRET`, only for a
signed-in user's Supabase access token. Every other credential gets 401. A controller session token
gets `a controller session can only be started from a Supabase access token`, so a client renews by
presenting a fresh Supabase access token, never its session token.

Each session token is accepted until `USER_TOKEN_TTL_SECONDS` (default 900) plus 30 seconds after it
was issued, so a session ends that long after the route last accepted a Supabase access token for its
user. The controller accepts a Supabase access token until 60 seconds past its expiry and does not
check Supabase sign-out. This bounds the session token itself: runtime tokens minted with it (renewed
whenever their runtime registers), Git tokens (up to an hour) and `GET /events` streams opened with it
keep their own lifetimes.

### Invalidation signals on `/events`

Some changes are announced as bare signals so open clients refetch instead of polling. Each is
published only after the change's transaction commits, once per affected project stream, with a
payload of `{ "reason": ... }` and nothing else. Project viewers can include guests without org
or billing access, so a signal must never carry data a viewer could not fetch.

| Kind | Payload | Published for | Delivered to | Clients refetch |
| --- | --- | --- | --- | --- |
| `project.members_changed` | `{ "reason": "project_membership" }` | the project | every viewer of the project | `/projects/:id/members` |
| `project.members_changed` | `{ "reason": "org_membership" }` | every live project of the org | org members only; project guests' streams drop it | `/orgs/:id/members` |
| `credits.updated` | `{ "reason": "ledger" }` or `{ "reason": "subscription" }` | every live project of the org | every viewer of the project | `/credits/status`, `/credits/ledger` |

Delivery rechecks access per event, so a busy org's signals cost database work on every stream
that receives them. `credits.updated` is therefore spaced per org: each controller node publishes
it at most once every 2 seconds, and a change inside that interval is announced by one trailing
publish when it ends. Sweeps publish once per org per pass. A node's broadcast carries signals
only for projects one of its streams watches; the Redis bus still carries every project to the
other nodes. The Studio also folds signals into one refresh about 1.2 seconds after the first
and fetches nothing while its tab is hidden, catching up once it is visible.

`project.access_changed` is different: it targets the affected user only, so their open clients
refetch their own capabilities. A membership change sends `{ "reason": "membership_changed" }`.
Deleting a space sends `{ "reason": "space_deleted", "projectId": "<space id>" }` with no
project, once the delete commits, to each user who could see the space (its owner, its direct
members and its org's members). It reaches every open stream of that user, whatever its space, so
their clients drop the space from their lists and leave it if it is open. Deleting a team announces
each space it deleted that way, then, once the team's row is deleted, sends
`{ "reason": "team_deleted", "orgId": "<team id>" }` the same way to each user who could see the
team or one of its spaces.

### Shared preview sessions

Studio users with write access can invite up to eight people to one live private
preview. The controller takes the conversation from the preview grant or its job.
It checks each person's project, conversation and runtime access on every read and
write. Reopening or replacing the preview requires a fresh invitation.

- `GET /projects/:projectId/conversations/:conversationId/shared-sessions` lists the
  caller's invitations and groups without positions. A targeted `preview.session`
  event tells Studio to refresh that list. Clients also poll to handle missed events.
- `GET /projects/:projectId/previews/:previewId/shared-session` returns the visible
  session and, for joined members, other members' current shared positions.
  The optional `expiredPeerIds` array identifies joined peers whose last position
  expired while sharing. This lets a viewer keep a label without any position.
  A new fix, a replacement grant, pause or departure clears that status. The
  conversation list and notifications omit it.
- `POST` to the same preview route with `op: "invite"`, `inviteeUserIds`, the pane's
  `conversationId` and the non-secret `previewGeneration` returned by `POST …/view`
  starts the group. A stale pane gets 409. Compare this generation with the session
  summary before displaying positions. Keep the viewer URL out of sharing requests.
  Subsequent requests include the `sessionId`. Invited members can
  `join`, `decline` or later `leave`. The organizer can `end` the session or
  `reinvite` people from the original group who declined or left.

Joining leaves location sharing off. Once two people have joined, each member
can explicitly `share` to get an individual `shareId` for subsequent `fix`
requests. A `pause` with that same ID invalidates it and clears the position.
An older device's delayed pause cannot cancel a newer share. Falling below
two joined members stops all sharing. The controller keeps just the latest
position for up to eight seconds in memory. Positions stay out of chat, events
and Redis.

Apply `20261219204000_preview_session_alerts.sql` before updating the controller.
Route discovery and all participants' updates to one process. Its delivery
worker must also handle [group alerts](../../docs/Notifications.md#live-preview-groups).
A different worker cannot verify membership and cancels the alert. Sessions
expire after four hours at most and disappear on controller restart.

### Conversation recipients

Private creation accepts at most 32 UUID `initialParticipantUserIds`. Each target must already
have project access; the request fails atomically with HTTP 403 otherwise. Initial participants
require a private conversation and cannot be added with a scoped job credential. The successful
response includes the normalized committed IDs, allowing clients to fail closed against older
controllers that ignore this additive request field. Adding a participant later applies the same
project-access requirement and never grants project membership.

User-message metadata accepts at most 32 UUID `mentionedUserIds`, derived from selected human
mention identities rather than display text. Record-only and prompt-dispatch paths validate and
deduplicate the list; malformed metadata returns HTTP 400. The transactional notification producer
unions these IDs with the creator and participants, excludes the sender, and filters by current
conversation access. A private nonparticipant or a user without project access receives nothing.
See [Notifications](../../docs/Notifications.md) for preferences, visible automation replies,
recipient read state, and rollout requirements.

### Bug report submission limits

Customer submissions to `/support/reports` and `/bug-reports` share a per-user
ten-second cooldown and a durable rolling limit of 25 accepted reports per 24 hours.
A database advisory lock, indexed database count, and the database clock enforce both
limits across controller instances; an early retry receives HTTP 429 with the remaining
wait rounded up to whole seconds. Customer follow-ups have a separate durable limit of
250 accepted messages per account per 24 hours. Exact idempotent message replays do not
consume the allowance. Service and verified operator submissions are exempt.
Customer report creation accepts an optional UUID `clientRequestId`. Under the same
per-account database lock, an exact normalized retry returns the original report with HTTP 200;
reuse for different normalized/redacted content or attachments returns HTTP 409. The key and
request digest are private database fields and never appear in report DTOs.
Studio also sends `expectedUserId`; when present, the controller requires it to match the
authenticated account before validating diagnostics or persisting the report. This prevents a
draft captured under one account from being submitted under another account after a session
change.
Studio likewise sends `expected_user_id` on customer report-list requests. An account mismatch
returns HTTP 409 before any summaries are selected, preventing an in-flight read prepared under
one account from rendering another account's support inbox. The parameter remains optional for
backward-compatible CLI clients.
Customer PNG, JPEG, and WebP screenshots must have readable matching headers, dimensions no
larger than 8,192 pixels per side, and no more than 25 million pixels. Their accepted attachment
bytes share a database-serialized 32 MiB per-account rolling 24-hour limit. Exact report replays
are resolved before this quota and therefore do not consume or re-check it. Screenshot file names
also reject bidi and non-text control characters before they can reach an operator timeline.

Invalid or repeated attempts remain bounded separately: `/support/reports` accepts
at most five attempts per ten seconds, authenticated before buffering its larger
body, and `/bug-reports` accepts at most thirty attempts per ten seconds. Existing
authentication, project access, payload and screenshot limits still apply. These
limits do not expand service-role or operator access.

Initial customer `message` and `details` text rejects the same bidi and non-text control
characters as follow-up messages; ordinary newlines and tabs remain supported.

Customer diagnostics are sanitized again by the controller before persistence. Sensitive
object keys, stringified JSON, header-style values, token/JWT/private-key patterns, and
colon-delimited credentials are redacted. URL/DSN userinfo is removed and query strings and
fragments are stripped. Scanning is bounded per string. This server-side boundary applies even
when a client also provides a diagnostic preview.

### Support report conversations

Each customer report has a controller-projected, customer-visible message ledger:

- `GET /support/reports/:id/messages` lists the authenticated reporter's latest 100 messages.
- `POST /support/reports/:id/messages` adds a reporter follow-up.
- `GET /bug-reports/:id/messages` lists the same safe projection for a bug-report operator.
- `POST /bug-reports/:id/replies` publishes an explicit support reply.
- `POST /bug-reports/:id/messages/reviewed` durably acknowledges the exact customer activity
  snapshot supplied as `{ customerLastMessageAt }`; an exact retry returns HTTP 200 without
  changing its audit actor, while changed or inconsistent activity returns HTTP 409.

Posts accept `{ body, clientRequestId? }`; `clientRequestId` is an optional UUID and makes an
exact retry idempotent. Reusing it for different content or an actor type is a conflict. Bodies
are trimmed and limited to 4,000 Unicode characters and 16 KiB; spoofing bidi and non-text
control characters are rejected. Customer posts are additionally limited to 30 per minute
outside development mode. Operator replies require an interactive operator session and are
rejected if the customer-visible body contains a credential/token/private-key sentinel. They may
include `customerLastMessageAt` to atomically acknowledge exactly the snapshot being answered;
the snapshot must still be unreviewed, so competing replies to the same work item receive HTTP
409. Omitting it leaves the report in the response queue. A follow-up reopens a resolved report, while
the first support reply advances an open report to `in_progress`. These transitions and explicit
operator status changes append customer-visible system timeline entries.
Customer and support authors share a 5,000-message per-thread cap. Lifecycle events have a
separate bounded 1,000-row allowance. Once that allowance is full, authored messages and status
transitions continue without an extra timeline event, so a report can still be reopened or
resolved without allowing unbounded system rows.

Operator summary/detail DTOs include `customerLastReviewedAt` and `needsResponse`; customer DTOs
do not. `GET /bug-reports?needs_response=true` returns unseen customer activity oldest-first.
Stable pagination uses the previous row's paired `after_customer_activity_at` and
`after_customer_activity_id` query values. The cursor is independent of public replies, so an
operator or agent can explicitly mark a report reviewed even when no customer response is needed.
The general operator list is ordered by `createdAt` then report ID, both descending; pass paired
`before_created_at` and `before_created_id` values for deterministic older pages. A legacy
timestamp-only `before_created_at` request remains accepted. List items omit report details,
reporter identifiers, source IDs, metadata, and logs; their summary `message` is capped at 500
characters. The operator detail route retains the complete authorized record.
Resolving a customer report requires `expectedCustomerLastMessageAt` on the operator PATCH; a
missing or stale snapshot returns HTTP 409, and an exact snapshot is marked reviewed atomically
with resolution. This prevents a follow-up arriving during a fix from being silently closed.
Operator PATCH requests may additionally include `expectedUpdatedAt`; when supplied, any
intervening triage update returns HTTP 409 instead of overwriting labels or other fields.
New operator clients use `PATCH /bug-reports/:id/triage`, which requires a nonempty
`expectedUpdatedAt` from the report they inspected. Missing/null or stale versions return HTTP
409. Resolving a customer report also requires the matching `expectedCustomerLastMessageAt`.
The separate route prevents an older controller from silently ignoring concurrency fields:
it returns HTTP 404, and clients must not retry against the legacy PATCH endpoint. The legacy
`PATCH /bug-reports/:id` remains available for existing integrations with its optional version
guard. Deploy the migration and updated controllers before exposing the new operator clients.
The returned `updatedAt` concurrency version is generated by the controller and advances on
every support-thread or triage mutation. A legacy request `updatedAt` value is accepted and
validated for wire compatibility but is no longer used as the stored version. `resolvedAt` is
likewise validated for compatibility but ignored: the controller derives it only from status
transitions. Explicit JSON `null` clears nullable assignee, duplicate, and GitHub-link fields;
omitting one preserves it.

Customer report lists are ordered by newest customer-visible activity. Items expose `activityAt`,
and list responses add `hasMore` plus `nextCursor: { activityAt, id }`. Pass that cursor back as
paired `before_activity_at` and `before_activity_id` query values to fetch older reports. Message
responses likewise add `hasMore` and `nextCursor: { createdAt, id }`; pass paired
`before_created_at` and `before_message_id` to fetch the next older page. Each page remains in
chronological display order, so older pages can be prepended without reordering.
For backward compatibility, customer report-list requests that pass only the legacy
`before_created_at` cursor continue to filter and order by report creation time. When another page
exists, that mode returns `nextCursor: { createdAt, id }` so callers can continue with paired
`before_created_at` and `before_created_id` values without changing ordering modes.

Customer summaries and details include `resolvedAt`, `hasUnreadSupportActivity`, and
`hasUnreadResolution`. The list envelope also includes `unreadCount`, `unreadResolutionCount`, and
`unnotifiedResolutionCount` across all of the account's reports, independently of pagination.
After detail and the visible timeline have both loaded, the customer can send
`POST /support/reports/:id/acknowledge` with `{ seenThrough }`, using the report's observed support
activity timestamp. The cursor advances monotonically; a stale acknowledgement cannot hide newer
support activity, and a report owned by another account returns the same not-found boundary as
other customer report reads.

Studio uses the [durable notification platform](../../docs/Notifications.md) for
customer-visible replies and resolution transitions and has no resolution toast of its own.
The notification recipient's read state is independent of the report's support-activity cursor.

Older clients can claim a newly resolved report for an in-app alert by sending
`POST /support/resolution-alerts/claim` with `{ expectedUserId }`. The expected identity is required
and must match the authenticated session; a mismatch returns HTTP 409 without claiming anything.
The durable notification migration reserves this legacy claim for each new resolution transition
in the same transaction as its event and delivery jobs, so an older client cannot also toast that
resolution. It leaves the support seen cursor untouched; eligible earlier resolutions retain the
legacy fallback described below.
One conditional database update atomically claims all
currently unread, not-yet-announced resolutions for that account, returning their count and newest
report. Concurrent tabs/devices therefore produce one alert, while the separate seen cursor keeps
the profile unread badge visible until the report timeline is actually viewed. Historical support
activity and resolutions are backfilled as seen/announced only when these columns are first added;
rerunning the migration never consumes later activity.

All customer and operator bug-report route responses include `Cache-Control: no-store`.

The `bug_report_messages` table contains customer-visible text only. Internal notes, agent
reasoning, logs, workspace data, and private runtime context must never be written there. Direct
`anon` and `authenticated` table privileges are revoked; browser clients go through the
report-owner routes. Customer report details expose the affected project as context but do not
expose source runtime, run, or conversation identifiers.

## Persistent agent turns

Apply the public database migrations first, then upgrade all proxies, controllers,
runtimes and Studio. Persistent needs a controller-integrated proxy, including
any runtime override of `PROXY_BASE_URL`. Older authenticated proxies and runtimes
reject the distinct `proxy-persistent` token audience before any model send. See [Persistent reasoning](../../docs/Settings-UI.md#persistent-reasoning)
for the user controls and the kinds of turns that qualify.

The agent profile API accepts `reasoningEffort: "persistent"` only on a personal OpenAI
credential paired with `model: "gpt-6.3-astra"`. Dispatch snapshots the choice by setting
`agent_jobs.persistent_model_requests` to zero. Other jobs keep NULL. Both lease and
renewal bind the signed `proxy-persistent` grant to this job and credential. The controller
supplies `CODEX_AGENT_PERSISTENT_ALLOWED` through job secrets and reserves that name.

Before each model send the proxy uses its credential-lease bearer to call
`POST /internal/persistent-model-request/claim`. The controller checks the active lease,
runtime, attempt, run, project and live credential and serializes reservations on the job row.
There are 50 slots across all attempts. A failed send or lost response still consumes a
slot. The allowance controls the number of model requests, independent of provider
pricing and the managed Instafy AI credit ledger.

## Configuration
Key environment variables (see `AppConfig::from_env` for defaults):
- `DATABASE_URL` — Postgres connection for controller state (required).
- `DATABASE_POOL_SIZE` — max Postgres connection pool size (defaults to `4`). Keep this low when using the Supabase session pooler.
  `/healthz` reports the pool as `x-instafy-db-pool-size`, `-connections` and `-idle`, plus bb8's counters since the last restart: gets served at once (`-get-direct`), gets that waited for a connection, including while a new one opened (`-get-waited`), gets that gave up (`-get-timed-out`) and the approximate total wait in microseconds (`-get-wait-micros`, a lower bound that includes opening a connection and the checkout test). Judge waits from two samples a few minutes apart: average wait = Δ`get-wait-micros` / Δ(`get-waited` + `get-timed-out`). A few long waits after a quiet period are cold connections, not queuing. Without `min_idle`, connections closed after bb8's 30-minute lifetime are reopened only on demand, so `-connections` below `-size` on a quiet controller is expected. The periodic database loops start their ticks at fixed, distinct offsets (`src/background_loops.rs`) so they do not queue behind each other.
- `TMPDIR`: where a proxied upload over 1 MiB waits until all of it has arrived (`/tmp` by default). It must be writable, with room for the uploads that arrive at the same time.
- `SUPABASE_PROJECT_URL` — base URL for the Supabase project; we derive the JWKS endpoint from this unless `SUPABASE_JWKS_URL` is provided.
- Tunnels:
  - `TUNNEL_BROKER_BASE_URL`, `TUNNEL_BROKER_TOKEN` — self-hosted tunnel broker (Hetzner/PDNS). When `TUNNEL_BROKER_HOOK_SECRET` is set, credits are burned via the broker ACL hook and the controller skips the pre-burn for self-hosted tunnels.
  - `TUNNEL_BROKER_HOOK_SECRET` — shared bearer secret for broker callbacks (`/tunnel-broker/hooks/acl`, `/tunnel-broker/hooks/events` and `/tunnel-broker/hooks/preview-auth`).
  - `TUNNEL_DOMAIN`: the domain the broker gives its tunnels, the same value as on the broker. The controller knows a tunnel by it, so people's own machines need it (see the next setting).
  - `SELF_HOSTED_ORIGIN_NETWORKS`: where the controller contacts a person's own machine (Desktop or `instafy runtime start`) for its files. Unset, only through a tunnel under `TUNNEL_DOMAIN`: a request that needs a machine without one gets 503 `origin_needs_tunnel`. If such a machine says it saves to the space's git, as the newest Desktop does, the hosted gateway serves the space's files to its owner instead. `private` also allows the address the machine registered, for a stack that runs entirely on your own network; `pnpm controller:up` sets it for local development. Any other value stops the controller at startup. Hosted machines and the hosted gateway are not affected. See [Where the controller contacts a person's own machine](../../docs/Self-Hosted-Runtime-Security.md#where-the-controller-contacts-a-persons-own-machine).
- `PUBLIC_APP_URL`: the origin Studio is opened at, without a path. Links that leave the app, such as invitations, start with it. Defaults to `https://instafy.dev`, or `http://localhost:5173` under `DEV_MODE`; plain `http` only under `DEV_MODE`.
- `PUBLIC_APP_URL_ALIASES`: every other origin the same Studio is opened at, separated by commas, such as a second domain or the desktop app's start page. A page from `instafy bind serve --preview` can be framed from these, from `PUBLIC_APP_URL` and from the origins its own `bound.json` names in `parentOrigins`. A Studio opened at any origin that is not named here does not show it and offers to open it in the browser. A page that is already running keeps its old list: stop it (`instafy preview close` stops one that `--start` started) and open it again. Each entry is one exact origin under the rules of `PUBLIC_APP_URL`. A wildcard is refused, because users' own sites may sit under it. A loopback host without a port, or with the default one, is refused too, because every app built on a web view can have `https://localhost`. A bad entry stops the controller at startup. Under `DEV_MODE`, with neither set, `http://127.0.0.1:5173` is an alias: the desktop app opens the dev server by that name.
- Private site previews (`/projects/:id/previews`), off unless configured. Unset, without `TUNNEL_BROKER_HOOK_SECRET` (the broker could not ask about viewers), or with a tunnel broker whose `GET /capabilities` does not report private previews for the same domain, every preview route answers 503 `previews_unavailable` and writes nothing.
  - `PREVIEW_DOMAIN` — viewers open `https://p-<label>--<preview>.<domain>`. Use a registrable domain dedicated to user content: the controller refuses to start when it equals, sits under or above, or shares a registrable domain (by the Public Suffix List) with the host of `PUBLIC_APP_URL`, `PUBLIC_APP_URL_ALIASES` or `CONTROLLER_EXTERNAL_URL`. So `preview.example.com` next to `studio.example.com` is refused; a site on one could set `Domain=example.com` cookies the other receives. It may equal `TUNNEL_DOMAIN`, so public tunnels and previews share one user-content domain and one wildcard certificate (see `docs/Previews.md`); under, above or next to `TUNNEL_DOMAIN` is refused. Loopback hosts such as `localhost` are only checked for equality. Every space's previews (and, on a shared domain, every public tunnel) live on this one domain, so unless the domain is itself on the [Public Suffix List](https://publicsuffix.org/), all users' sites share one cookie scope: a site previewed in one space can set `Domain=<preview domain>` cookies that another space's preview receives, and `SameSite` does not separate them. The controller logs a warning at startup when a non-loopback preview domain is not a public suffix; list it before serving previews of sites you do not trust.
  - `PREVIEW_BASE_URL` — the viewer origin with scheme and port instead, for a local stack (`http://preview.localhost:8083`). A bare origin only (no user, path, query or fragment); plain `http` only on a loopback host.
  - `PREVIEW_DENY_PORTS` — comma-separated ports no preview may expose, on top of the built-in list of the runtime's own services at their default ports: VNC 5900, the OpenAI proxy 8789, Chrome DevTools 9222 and 9223, the WebRTC sender 9225, the browser egress proxy 9226, personal-browser control 43127 and the origin server 54332, and the fixed ports of the browser on a space's own machine: VNC 15900, Chrome DevTools 19223, the WebRTC sender 19225 and the browser egress proxy 19226. The list is an accident guard rather than a boundary: the CLI inside the runtime chooses the tunnel's local address itself. If you move one of those services (`INSTAFY_VNC_PORT`, `INSTAFY_PLAYWRIGHT_CDP_PORT`, `INSTAFY_BROWSER_EGRESS_PROXY_BIND`, `ORIGIN_BIND_PORT`), add its new port here. An entry that is not a port stops the controller at startup. An unreadable `TUNNEL_DOMAIN` does too, rather than skipping the overlap check.
  - A preview's own fields live in the grant metadata under `_instafyPreview`, next to `_instafyActiveJob`. Only the controller writes these two keys: the generic tunnel routes drop them from a request and keep their stored values through a status update or revoke. Every other metadata name stays free for clients.
  - `TUNNEL_DOMAIN` — optional for previews, which read it only for the overlap check above.
- `SUPABASE_JWKS_URL` — optional override for JWKS discovery (defaults to `<SUPABASE_PROJECT_URL>/auth/v1/.well-known/jwks.json`). The key set it serves decides which Supabase access tokens the controller accepts, so the URL, configured or derived, is validated at startup and the controller refuses to start when it fails: it must use `https` (plain `http` only to `localhost` or a loopback address, under `DEV_MODE` or with a loopback Supabase project URL, as the local Supabase CLI serves), must be `/auth/v1/.well-known/jwks.json` under the project URL, must not carry credentials, a query string or a fragment, and must be on the project URL's host and port. JWKS fetches never follow redirects and time out after 10 seconds. Error messages name the rule, never the configured value.
- `SUPABASE_JWKS_URL_ALLOW_OTHER_HOST` — set to `1` (or `true`, `yes`, `on`) only when your deployment serves the same Supabase Auth under a host other than the project URL's, such as the project domain behind a custom domain, or an internal gateway. It relaxes the host and port rule alone; the scheme and path rules still apply. An `http` JWKS URL on a non-loopback host, such as `http://kong:8000` on a private network, is refused either way: put TLS in front of it, or run the controller against a loopback address.
- `SUPABASE_JWKS_REFRESH_SECONDS` — interval for refreshing the JWKS cache (defaults to 300 seconds; minimum 30). One refresher task, started with the controller, makes every JWKS fetch after the startup load; requests never fetch. If that task panics, the controller logs an error and restarts it, with the same URL, after 1 second, doubling to at most 60 seconds while it keeps panicking; until it is back, requests with an unknown key id are refused without waiting.
- `SUPABASE_JWKS_ON_DEMAND_INTERVAL_SECONDS` — minimum time between the start of one JWKS fetch and a fetch that a request asks for (defaults to 30 seconds; values under 5 mean the default). An access token whose key id the cache does not hold, such as one signed with a key Supabase has just rotated in, signals the refresher and waits up to 2 seconds for its fetch. Signals coalesce, so any number of such tokens causes at most one fetch per interval; inside the interval they are refused without waiting, and the fetch they asked for happens when the interval ends.
- `CONTROLLER_INTERNAL_TOKEN` — internal bearer token required for privileged automation. When `PROXY_SIGNING_SECRET` is unset, the controller also signs proxy grants with a secret derived from it, so without either one the controller refuses to start, in `DEV_MODE` too (see `PROXY_SIGNING_SECRET`).
- `USER_TOKEN_SECRET` — HS256 key that signs the controller session tokens issued by `POST /auth/session`. Any token that verifies against it is accepted as a session for the user it names, so outside `DEV_MODE` (enabled only by `1`, `true`, `yes` or `on`, in any case) the controller refuses to start when it is unset, shorter than 32 bytes, or the development value published in this repository. Generate it with `openssl rand -hex 32`. The controller checks a session token's signature, audience and expiry, not when it was issued, so a token signed with a leaked value can carry any expiry: replacing the secret is what invalidates it, not waiting out `USER_TOKEN_TTL_SECONDS`. With `CREDENTIAL_ENCRYPTION_KEY` set, rotating it signs every user out, and also changes the idempotency keys the controller derives from it for GitHub imports (`imp:` HMAC keys): an import that was applied but not yet recorded when the secret changes is applied again on retry (identical content).
- `CREDENTIAL_ENCRYPTION_KEY` — base64-encoded 32-byte key that encrypts the stored secrets in `user_credentials`, `project_secrets`, `user_oauth_tokens`, `project_browser_profiles` and `github_device_auth_sessions`. Required outside `DEV_MODE`. Generate it with `openssl rand -base64 32` and keep it in your secret store. Replacing it outright makes those rows unreadable; change it by following [Rotating the credential encryption key](#rotating-the-credential-encryption-key). Before upgrading a controller that ran without it, see [Upgrading a controller without explicit secrets](#upgrading-a-controller-without-explicit-secrets).
- `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` — optional, comma-separated base64-encoded 32-byte keys the controller only decrypts with, so rows sealed under an earlier `CREDENTIAL_ENCRYPTION_KEY` stay readable during a rotation. New values are always encrypted with `CREDENTIAL_ENCRYPTION_KEY`. The controller refuses to start when an entry is malformed, repeated or equal to `CREDENTIAL_ENCRYPTION_KEY`, or when more than 8 are listed, and warns on every start while one of them is the key derived from the published development value. The controller recognises that key by its one-way key id only; it does not know the key and never decrypts with it unless it is configured here or as `CREDENTIAL_ENCRYPTION_KEY`. It is a secret like the primary key: keep it out of runtime and agent environments.
- `INSTAFY_AUTHOR_PSEUDONYM_KEYS` — versioned keys for the author of users' saves in a space's git history, as comma-separated `v<version>:<base64 key>` entries (for example `v1:<key>`; each key 32 to 64 bytes, generated with `openssl rand -base64 32`). A workspace-write token minted for a person who asked for it with their own session (never a job, agent or service-role token, and never the service runtime user) carries `author_name` (their `profiles.full_name` without control, bidirectional or other invisible format characters (the zero-width joiner and non-joiner are kept) and with git's end stripping applied, or `Instafy user`; never the account email) and `author_email`, a per-space pseudonym `p<version>-<20 base32 characters>@users.noreply.instafy.dev` that is an HMAC of the space and user ids under the highest version. No user id or email reaches history. Recommended wherever saves are committed for users, in particular with `HOSTED_ORIGIN_ENDPOINT`. When it is unset or blank the controller still starts, logs a warning on every start, mints no author claims and reports `x-instafy-has-author-pseudonym-keys: 0` on `/healthz`; commits then use each origin's own git identity, so no user id reaches history either way. To rotate, add a higher version and keep every older entry: an address stays resolvable only while the key that made it is configured, so keys are never removed or replaced. A value that is set but malformed (not UTF-8, an invalid entry, a repeated version, or two versions sharing a key) refuses startup, so a typo fails loudly; the keys are never logged. It is not an access credential: keep it in the controller's environment only, and keep it when retiring credentials.
- `AGENT_LOGIN_KEY` — shared secret agents use to mint scoped tokens via `/agent/login`.
- `WORKSPACE_ROOT` — runtime/controller root directory containing per-project workspaces. In local-canonical desktop mode, the source-of-truth folder can live outside this hosted layout. In git-canonical hosted mode, this root holds the materialized working copies.
- `PROXY_SIGNING_SECRET` — the HS256 secret the controller signs each job's grant for the Instafy proxy with, shared with the proxy. When it is unset the controller derives one from `CONTROLLER_INTERNAL_TOKEN`, as the proxy does. With neither, the controller refuses to start, in `DEV_MODE` too: every model call of a job goes through the proxy on the grant signed for that job and lease, and runtimes refuse a model job that comes without one (see [Model traffic goes through the Instafy proxy](../../docs/Self-Hosted-Runtime-Security.md#model-traffic-goes-through-the-instafy-proxy)). Set one of the two before upgrading a controller or its runtimes.
- `PROXY_BASE_URL` — the proxy address the grants name (default `http://proxy:8789`).
- `MANAGED_AI_ENABLED` — enables the platform-managed AI lane. The proxy a runtime calls must be able to complete a credential-less turn: either it holds static credentials itself, with `PROXY_PINNED_MODEL` set to `MANAGED_AI_MODEL_ID` on it (without that, managed turns keep whatever model they ask for on its key, speech and transcription included, and the proxy logs once that the managed model is not pinned), or this controller serves the managed credential lease (`MANAGED_AI_OPENAI_API_KEY`), which it pins to `MANAGED_AI_MODEL_ID`. A proxy with controller integration serves managed turns from its own static credentials only as its `PROXY_STATIC_PLATFORM_CREDENTIALS` allows: unset still does in this release, with a warning, and the next release needs `1` (see [Static credentials with a controller](../openai-proxy-server/README.md#static-credentials-with-a-controller)).
- `MANAGED_AI_OPENAI_API_KEY` (falls back to `OPENAI_API_KEY` in the controller environment) — controller-owned OpenAI API key for the managed lane. The controller serves it through the proxy credential-lease route under the fixed id `4d414e41-4745-4441-8949-4e5354414659` (the proxy's `MANAGED_AI_CREDENTIAL_ID`), so a per-runtime proxy sidecar with no `OPENAI_API_KEY` or `auth.json` of its own (`remote_dynamic`) still serves managed turns. The key stays on the controller; runtime containers never see it. The id is reserved for this lane: no new or updated `user_credentials` row may use it (the `user_credentials_id_not_reserved` check, added `NOT VALID`), the controller treats a stored row under it as absent wherever it resolves a user credential, and it never mints the id into a proxy token's credential claim. Unset keeps the static-proxy path unchanged: managed turns then need every proxy a runtime calls to hold static credentials and `PROXY_PINNED_MODEL`, as described under `MANAGED_AI_ENABLED`. Rollout order matters: every provider host must already run a proxy image built from this change (`RUNTIME_PROXY_IMAGE` in `docker/docker-compose.runtime.provider.yml`) before this key is set on the controller. Setting the key is what makes the controller advertise managed AI and charge for managed turns, and an older sidecar still rejects those turns with `proxy token missing credential_id for BYOC request`.
- `WORKING_STATE_SAVES` (default `on`) lets a running write job save its hosted working folder's unfinished work to canonical every two minutes and at its end, through a one-minute `workspace.persist` grant for its own runtime's origin (`POST /access_token {scopes: ["workspace.persist"], jobId}` with the job's workspace token; the origin exchanges it for a `git.persist` token, never `git.write`, only while the job and its runtime generation hold; Git Edge and the shard let that token create recovery refs and replace or delete a working slot, nothing else), and makes a pre-stop flush end with that folder's own save (`workingState: true`). `off` refuses the grant with 403 `rolling_saves_off` and sends the flush body without the flag, so a stop pushes the folder's `unsaved` copy as before rolling saves (its checkout still gets the durable-stop marker). Slots already written stay on canonical, because nothing deletes them while saves are off, and are listed as unsaved work once their origin stops. `/healthz` answers `x-instafy-working-state: 1` (or `0` when off), so release tooling can tell a controller that saves running workspaces apart from one that predates it.
- `CHAT_CHOICE_BUTTONS` (default `on`) lets Studio show a question the AI ends its reply with as buttons: the controller keeps the question and its options with the stored reply, as `ui.choice`, where the reply's own text ends with exactly the same words. `off` keeps none, so every app shows the question and its numbered options as text, and the person answers by typing. Replies already stored keep theirs. See "A question with buttons" in `docs/Chat-Activity.md`.
- `MANAGED_AI_MODEL_ID` sets the model for managed AI turns (default `gpt-6-luna`). Choose a model OpenAI still serves. The runtime replaces retired ids such as `gpt-4*` and `o3*`.
- Personal ChatGPT logins, including imported Codex logins, default to `gpt-6.3-astra`. OpenAI API keys default to `gpt-6.1-sol` (`OWN_AI_DEFAULT_MODEL_ID` in `runtime-contracts`). Explicit agent models still follow the [personal model compatibility rules](../../docs/Credits-Billing.md).
- `MANAGED_AI_MODEL_LABEL` sets the managed model name shown in the UI (defaults to `GPT-6 Luna`).
- `MANAGED_AI_CHAT_REASONING_EFFORT` sets the reasoning effort of a chat turn on the managed lane, Shared Browser and Personal Browser turns included (default `medium`; `minimal`, `low`, `medium` or `high`, and any other value means the default). The controller sends it in the job's secrets as `CODEX_MANAGED_AI_REASONING_EFFORT`. Empty or `off` sends none, so those turns stay at the runtime's own `high`, as on a person's own login or key. `MANAGED_AI_ENABLED` is on unless it is set to `false`, so on a self-hosted controller a credential-less job on its hosted runtimes counts as managed, and drops to `medium`, even when that lane is the operator's own proxy key. Set this empty or `off` to keep `high` there. Own-login and API-key turns never carry it, and a desktop or other private runtime never runs a managed turn (see `docs/Credits-Billing.md`).
- `MANAGED_AI_INPUT_USD_MICROS_PER_1K`, `MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K`, `MANAGED_AI_OUTPUT_USD_MICROS_PER_1K` set the managed AI rates users are charged (defaults `100` / `10` / `500`, the GPT-6 Luna standard-tier list prices of `$0.10` / `$0.01` / `$0.50` per 1M tokens). Change them together with `MANAGED_AI_MODEL_ID`.
- `MANAGED_AI_DECLINE_WAIVER_UNITS` sets the units of a declined skill-mode ambient evaluation that usage metering does not charge while it records no answer (default `2`; a negative or malformed value means the default). Metering is record-only for now: the value is stamped on the evaluation's platform job record at dispatch and charges nothing yet (see `docs/Credits-Billing.md`).
- `MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH` (default `10000`, OpenAI's $10 per 1,000 searches) — what one web search of Instafy AI costs the person, in USD micros, on top of its tokens at the managed rates, rounded up to credits at `BILLING_UNITS_PER_USD`. A turn's searches are charged on its message as one `managed_ai_web_search` ledger row, which Credits shows as "Web search". See "Web search for Instafy AI" in `docs/Credits-Billing.md`.
- `MANAGED_AI_NATIVE_WEB_SEARCH` (default off) — lets Instafy AI search the web with the AI's own search. With it on, the signed proxy grant of a managed job (no credential of its own, on a run, an intent that runs the AI) carries `native_web_search` when the job is leased and each time the grant is renewed, and the runtime turns search on for that job's ordinary turns, never for its routing step or a browser or granted turn. The proxy serves those searches only with its own `PROXY_MANAGED_NATIVE_WEB_SEARCH` on too. A person's own ChatGPT login keeps search whatever this says. A value that is not a boolean refuses startup. Each search costs the person credits (`MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH`), charged with the turn. The proxy asks the controller before every search (`/internal/managed-web-search/claim`), which counts a message's searches across its jobs and refuses them while this is off: turning it off refuses the next search on every machine at once, and running jobs go on without search (none is stopped, and a grant renewed after that has no search). Each controller node reads it at its own startup, so set it the same on every node: while they differ, a search is let run or refused by the node that answers it. See "Web search for Instafy AI" in `docs/Credits-Billing.md` for turning it on in a test environment.
- `MANAGED_AI_STARTUP_CHECK` — when `true`, controller boot fails unless `PROXY_BASE_URL/healthz` answers and either reports `requiresCredential=false` (the proxy has static credentials such as `OPENAI_API_KEY` or `auth.json`; the check does not require `PROXY_PINNED_MODEL`) or `MANAGED_AI_OPENAI_API_KEY` is set (a `remote_dynamic` proxy leases it). Defaults to on outside `DEV_MODE`. Once the check passes, the controller logs the `platformLane` the proxy reports on `/healthz` (whether the controller's lease or the proxy's static credentials serve managed turns, their kind, and the proxy's pinned model), or that the proxy predates the report. The check probes only the controller's own proxy; hosted runtimes call their per-runtime sidecar, which is why the managed credential lease exists.
- `RUNTIME_IDLE_STOP_SECONDS` sets the background idle timeout for hosted runtimes (default `1800`, `0` disables the sweep's idle stop). Every ten seconds the controller checks boot age, leased jobs and recent editor activity before looking for recent job timestamps. It excludes the standard self-hosted provider IDs early and confirms the hosted provider family before attempting a stop.
- `RUNTIME_LIMIT_RECLAIM_IDLE_SECONDS` — when an organization's hosted runtime limit refuses a launch, the controller stops an idle runtime in another space of the same organization and gives the slot to the waiting space. A runtime only qualifies when it is settled, has no leased or queued work and no open run, and has seen no agent or user activity for this many seconds (default `120`). `0` disables the reclaim and restores the plain `runtime_limit_reached` refusal. A refused space with queued agent work is retried in the background with backoff, and its work fails with a reason after 30 minutes on the limit (see "Waiting on the runtime limit" in `docs/Runtime-Machines.md`).
  Candidate selection orders the remaining slots by oldest runtime update, breaking ties by runtime ID. PostgreSQL can rule out a slot quickly when a recently created, completed job shows activity. Otherwise the controller still checks the entire project's job history, including recent heartbeats on older work, before accepting a slot.
- Shared Browser managed TURN (optional; unset the TURN values to disable):
  - `CONTROLLER_BROWSER_TURN_URLS` — comma-separated `turn:`/`turns:` URLs advertised to WebRTC clients (maximum 4; credentials must not be embedded in a URL).
  - `CONTROLLER_BROWSER_TURN_SHARED_SECRET` — coturn REST `static-auth-secret` (32–4096 bytes). Keep this controller-only and store it as an orchestration secret.
  - `CONTROLLER_BROWSER_TURN_CREDENTIAL_TTL_SECONDS` — derived credential lifetime, default `3600`, allowed range `300`–`86400` seconds. The URLs and shared secret are required together; setting only the TTL is invalid.
  - `CONTROLLER_BROWSER_WEBRTC_PROJECT_IDS` — comma/whitespace-separated project UUID allowlist (maximum 256). Empty/unset allows no hosted WebRTC projects; `*` is the deliberate all-project rollout value.

  The controller validates that browser grants target the selected project's online runtime origin. It derives an expiring HMAC-SHA1 coturn credential bound to that project/runtime on every proxied capabilities and offer request, while the allocator's initial metadata remains only a boot-time safety configuration. Managed sessions overwrite provider ICE data, require authenticated TURN, and negotiate relay-only ICE in both Studio and the runtime sender. The shared secret is redacted from controller debug output and is never sent to the provider, runtime, origin, or Studio.
- `HOSTED_BROWSER_HOST` (`off`, the default, `projects` or `all`) and `HOSTED_BROWSER_HOST_PROJECT_IDS` (comma-separated UUIDs, required with `projects`) choose the spaces whose own managed machine is launched ready to host the Shared Browser on first use. A covered space's new leases carry the controller-owned `_instafyManagedBrowserHost` attestation and launch with the boot-time browser off, CDP screencast on and WebRTC off, even when managed TURN serves the project (root model shells share the machine, and the origin hands relay credentials to a loopback sender); the origin proxy then mints no relay credential for that machine. A machine that reports `browserHost` `{"version":1,"modes":["lazy"]}` on such a lease gets Shared Browser agent consent and a stored `browserHost` for that generation; runtime status then adds `sharedBrowserHost` to its entry while the policy covers the space, and every status response carries `sharedBrowserHostPolicy` (`covered` or `off`). Turning the policy off makes Shared dispatch to a host answer 409 at once. A covered space also keeps its browser sign-ins through the durable profile store, as `BROWSER_PROFILE_PERSIST_PROJECT_IDS` does. Any other value fails startup. See "Browser on the space's own machine" in `docs/Shared-Browser.md`.
- `SANDBOX_CREDIT_SEED_AMOUNT` (default 25) is a one-time grant to the team of a sandbox the controller provisioned (stored `sandbox`, no owner), made at dispatch while that team's balance is zero or below. `SANDBOX_CREDIT_SEED_LIMIT` (default 25) raises that team's daily refill ceiling to at least this value. A request's `metadata.project_type` grants neither.
- `GITHUB_DEFAULT_*` variables — legacy defaults for `/build/dispatch`; omit when running without GitHub integration.
- `RUNTIME_SIGNING_PRIVATE_KEY` / `RUNTIME_SIGNING_PUBLIC_KEY` / `RUNTIME_SIGNING_KEY_ID` — env names for the Ed25519 key pair + optional kid used to sign controller-issued origin and runtime agent tokens.
  - If your orchestration layer can’t pass multiline PEM values (e.g., `--env-file`), use `RUNTIME_SIGNING_PRIVATE_KEY_B64` / `RUNTIME_SIGNING_PUBLIC_KEY_B64` (base64-encoded PEM).
  - Set `RUNTIME_SIGNING_TOKEN_TTL_SECONDS` to control token lifetime (seconds).
- `ORIGIN_INTERNAL_TOKEN` — reused as the bearer credential desktop agents/origins send when registering themselves via `POST /origin/register`.
- Operator access (all unset by default; the service-role bearer always qualifies):
  - `OPERATOR_CONSOLE_ORG_ID` / `OPERATOR_CONSOLE_ALLOWED_USER_IDS` — owners/admins of that organization, or the comma-separated user UUIDs, pass every operator gate (OTA, desktop updates, telemetry, edge downloads, `/operator/*`, bug-report triage) except `/operator/credential-encryption/*`, which reads or rewrites every user's stored secrets and accepts only the service-role bearer.
  - `BUG_REPORTS_OPERATOR_USER_IDS` — comma-separated user UUIDs granted the operator projection and `PATCH` triage on `/bug-reports` only; the list grants nothing on any other operator route.
- Push notifications:
  - `WEB_PUSH_VAPID_PUBLIC_KEY` / `WEB_PUSH_VAPID_PRIVATE_KEY` / `WEB_PUSH_VAPID_SUBJECT` — enable PWA Web Push (service-worker based) notifications.
  - `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_BUNDLE_ID` / `APNS_PRIVATE_KEY` (or `APNS_PRIVATE_KEY_B64`) / `APNS_USE_SANDBOX` — enable native iOS push via APNs.
  - Tip: generate VAPID keys via `npx web-push generate-vapid-keys` (outputs base64url `publicKey`/`privateKey`).

Additional fields include Redis settings for cross-controller `/events` fanout (`REDIS_URL`, optional `REDIS_NAMESPACE`, optional `REDIS_EVENTS_CHANNEL`), agent token TTLs, and GitHub workflow metadata. Keep environment-specific values in your orchestration layer (e.g., AWS ECS task definitions).

### Upgrading a controller without explicit secrets

Earlier releases started without `USER_TOKEN_SECRET` by falling back to a development value
published in this repository, and without `CREDENTIAL_ENCRYPTION_KEY` by deriving the key from
`USER_TOKEN_SECRET`. Both fallbacks now apply only under `DEV_MODE`, so a controller that relied
on either refuses to start after the upgrade. Earlier releases already use both variables when
they are set, so provision them on the release you run now and roll out the new release last:

1. Work out which key encrypted your stored secrets. If `CREDENTIAL_ENCRYPTION_KEY` was already
   set, keep it. Otherwise it was derived from the `USER_TOKEN_SECRET` the controller ran with
   (the published `dev-user-token-secret` when that was unset):

   ```bash
   printf '%s%s' 'instafy:credential-encryption-key:v1:' "$PREVIOUS_USER_TOKEN_SECRET" \
     | openssl dgst -sha256 -binary | base64
   ```

   Use that output as `CREDENTIAL_ENCRYPTION_KEY` so existing rows stay readable. A controller
   with no stored secrets can use a freshly generated key instead.
2. Generate a new `USER_TOKEN_SECRET`.
3. Set both values in one change and deploy it on the release you already run. Never set
   `USER_TOKEN_SECRET` alone on an earlier release: it would derive a different key and make every
   stored secret unreadable. With the key pinned, the earlier release decrypts exactly as before
   and logs nothing about it.
4. Verify: sign in again (sessions signed with the old secret stop working) and use a stored
   credential or project secret to confirm the rows still decrypt.
5. Roll out the new release. It checks both values at startup and, while the configured key is
   the one derived from the published development value, logs a warning on every start. Earlier
   releases never log that warning, so its absence before this step says nothing about the key.

If the controller ever served a network others could reach while `USER_TOKEN_SECRET` was unset,
anyone could sign a session for any user, with any expiry. Treat every session it accepted as
untrusted; replacing `USER_TOKEN_SECRET` in step 3 is what invalidates those tokens.

If the key was derived from the published value, anyone who can read the encrypted rows can
decrypt them, through a service-role key, a database role, a backup or any other SQL read path.
Pinning the key keeps them readable to the controller but does not protect them: re-encrypt them
under a freshly generated key by [rotating the credential encryption key](#rotating-the-credential-encryption-key),
or revoke those credentials and have their owners reconnect them. While the published key is
configured, as `CREDENTIAL_ENCRYPTION_KEY` or in `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`, the rotation
census counts the rows it opens, which is how you prove none remain before removing it.

### Rotating the credential encryption key

`CREDENTIAL_ENCRYPTION_KEY` encrypts the stored secrets in `user_credentials`, `project_secrets`,
`user_oauth_tokens`, `project_browser_profiles` and `github_device_auth_sessions` (AES-256-GCM, a
random nonce per value). The controller encrypts every new value with it and decrypts with it or
with any key in `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`, so a rotation keeps every stored secret
readable at every step. Rotate when the key may have been exposed, including when it is the key
derived from the published development value.

1. Generate a new key with `openssl rand -base64 32`.
2. Deploy `CREDENTIAL_ENCRYPTION_KEY=<new key>` and `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS=<old key>`
   to every controller that shares the database. A controller that knows only the old key cannot
   read values written under the new one, so if old and new controllers serve traffic at the same
   time during your rollout (a rolling or blue/green deploy), first deploy
   `CREDENTIAL_ENCRYPTION_KEY=<old key>` with `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS=<new key>`
   everywhere, then swap the two. Both steps need a release that supports
   `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`. Provision it the way you provision
   `CREDENTIAL_ENCRYPTION_KEY`: from your secret store, into the controller's environment only. If
   your deployment tooling allowlists or audits the variables a controller may receive, add
   `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` there before this deploy, or it will be dropped or refused.
3. Take a census with the service-role bearer (`CONTROLLER_INTERNAL_TOKEN` or the Supabase
   service-role key). It only reads:

   ```bash
   curl -fsS -H "Authorization: Bearer $CONTROLLER_INTERNAL_TOKEN" \
     "$CONTROLLER_URL/operator/credential-encryption/census"
   ```

   For each table and in `totals` it reports `rows`, how many the primary key opens (`primary`),
   how many each previous key opens (`previous`, in `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` order),
   how many no configured key opens (`undecryptable`), and `underPublishedDevelopmentKey`: rows
   the key derived from the published development value opens, while that key is configured as the
   primary or a previous key. It is `null` when that key is not configured: the controller
   recognises the key by its one-way id only and never decrypts with a key it is not configured
   with, so rows still under it after it is removed count as `undecryptable`. Each key in
   `primaryKey` and `previousKeys` appears only as a one-way `keyId`, with
   `publishedDevelopmentKey: true` on the published one.
4. Re-encrypt:

   ```bash
   curl -fsS -X POST -H "Authorization: Bearer $CONTROLLER_INTERNAL_TOKEN" \
     "$CONTROLLER_URL/operator/credential-encryption/reencrypt"
   ```

   Each row that only a previous key opens is rewritten under the primary key in its own
   transaction, under a row lock, after the new ciphertext is checked to decrypt to the same
   value. Rows already under the primary key and rows no configured key opens are never written,
   and nothing else about a row changes, except that a trigger updates `user_credentials.updated_at`.
   The response counts `scanned`, `alreadyPrimary`, `reencrypted`, `undecryptable` and `vanished`
   (deleted during the pass) per table. `batchSize` (rows listed per page, default 100, at most
   1000) and `maxRows` (stop after rewriting that many) are optional query parameters; a response
   with `"complete": false` stopped at `maxRows`, so run it again. The pass is safe to repeat and to
   run while the controller serves traffic; if a proxy in front of the controller cuts a long request
   off, rows already rewritten stay rewritten, so pass `maxRows` and repeat. Neither route logs or
   returns secret values or keys.
5. Take the census again. Continue only when every count in `totals.previous` is `0` and, if the old
   key was the published development key, `totals.underPublishedDevelopmentKey` is `0` (it is only
   reported while that key is still listed, so check it before step 6). A non-zero
   `undecryptable` means rows under a key that is not configured at all: the pass leaves them
   alone, and removing a previous key cannot make them readable. Find their key first.
6. Deploy without the old key in `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS` and take one more census:
   `undecryptable` must not have grown. Once no previous key is left, remove the variable from your
   secret store and from any environment allowlist you added it to. Then destroy the old key.
   Database backups taken before the pass still hold values under it, so treat those backups as
   readable by anyone who holds it.

## Local Development

### Startup service identity

`SERVICE_RUNTIME_USER_ID` optionally supplies the controller's service-runtime
user UUID (plain or base64-encoded). When it is absent and a server-side
`SUPABASE_SERVICE_ROLE_KEY` is available, startup looks up or creates the service
user through the Supabase admin API. `SERVICE_RUNTIME_USER_EMAIL` selects that
identity (default `service-runtime@instafy.dev`); `SERVICE_RUNTIME_USER_PASSWORD`
optionally supplies the password used only when creating it.

The admin user list ignores an `email` parameter, so the lookup pages through it
(200 users a page, at most 50 pages) and accepts only the one user whose email
equals `SERVICE_RUNTIME_USER_EMAIL`, ignoring case and surrounding spaces. It
creates the user only when the whole list shows none, and accepts the created id
only when the response carries that email. If a page cannot be read, the list
does not end within the cap, or two users have the email, startup adopts and
creates no one and logs a warning.

Configuration loading performs blocking HTTP calls, so async startup runs it on
a blocking worker before initializing the database pool. An explicit service
UUID skips admin bootstrap. Without an admin key, or if bootstrap fails, the
existing database lookup fallback remains available. Service-role keys and the
service user's password stay controller-side; they are not browser settings.

The startup regression suite launches the real controller with a cleared
environment and an inert loopback Auth server. It needs neither Docker nor a
database and never uses an existing Supabase account:

```bash
cargo test --locked --manifest-path packages/runtime-controller/Cargo.toml --test startup
```

### Running the controller

1. Ensure Postgres + Supabase stack are running locally with the expected schema (see `supabase/migrations/`).
2. Set the required env vars (at minimum `DATABASE_URL`, `SUPABASE_PROJECT_URL`, `CONTROLLER_INTERNAL_TOKEN`, `WORKSPACE_ROOT`, and an Ed25519 keypair via `RUNTIME_SIGNING_PRIVATE_KEY` / `RUNTIME_SIGNING_PUBLIC_KEY`). Outside `DEV_MODE`, also set `USER_TOKEN_SECRET` and `CREDENTIAL_ENCRYPTION_KEY`; a bare `cargo run` for local work needs both values, or `DEV_MODE=1` on a machine nobody else can reach, because `DEV_MODE` signs sessions with the published development value.
3. Use the provided scripts: `pnpm controller:up` to boot Supabase + the controller, and the matching `*:down` command when finished. It generates a per-checkout `USER_TOKEN_SECRET` (`tmp/user-token-secret`) and `CREDENTIAL_ENCRYPTION_KEY` (`tmp/credential-encryption-key.b64`) unless you export your own. Avoid backgrounding the controller manually; orphaned listeners block Playwright.
4. Run `cargo test` inside `packages/runtime-controller` for unit coverage.
5. Trigger flows from the Studio or harness to observe `/events` and verify run output.

Controller user/session and service-role credentials must be sent as
`Authorization: Bearer <token>`. Standard controller API endpoints do not authenticate those
credentials from query parameters or JSON request bodies. Scoped tokens accepted by these APIs
use the same header; endpoint-specific origin capability transports remain documented separately.
The runtime-token endpoint accepts only the controller's built-in runtime-machine scopes:
`agent.lease`, `agent.heartbeat`, `agent.message`, `agent.complete`, `agent.stop`,
`origin.register`, `origin.presence`, `origin.apply`, `git.read`, `git.write`,
`telemetry.write`, `git.token.mint`, `workspace.lease.read`, and `personal_browser.control`.
Omitting `scopes` issues the standard bundle; empty or unknown scope sets are rejected, and
`personal_browser.control` requires the explicit `personalBrowser: true` request flag.
A scope set that lacks any of the machine's `agent.*` and `origin.*` scopes above, minted without
`runtimeId`, names no runtime: such a token posts to and completes no job, since
`/agent/message` and `/agent/complete` take only the runtime that leased the job.
`ttlSeconds` must be between 60 and 3600 seconds inclusive; omitting it or sending `null`
uses 3600 seconds, independently of the origin-token TTL configuration.

Ordinary callers must create projects through authenticated `POST /orgs/:org_id/projects`
before dispatch.
Dispatch checks existing project permissions before initializing organization, subscription,
or credit records. An already provisioned sandbox retains its session-based access policy.

`pnpm controller:up` inherits the current shell environment. For a local TURN test, export the
three `CONTROLLER_BROWSER_TURN_*` values before starting it; do not put the coturn shared secret
in `$INSTAFY_ENV_DIR/docker/.env.local`, which configures runtime containers rather than the
controller.

## Contribution Guidelines
- Keep new features conversational: expose them as prompt-driven runs that operate on the workspace, then surface metadata via `/events` and `/runs/:id/result`.
- Avoid introducing provider-specific logic into controller routes; instead, persist module configuration (GitHub repo, hosting provider, domain) inside the workspace so agents can reuse it.
- When deprecating legacy endpoints (e.g., `/build/dispatch`), update documentation and TODO items to reflect the new flow before removing code.
- Attach structured logs with `request_id`, `project_id`, and `run_id` when adding new instrumentation so downstream tooling can correlate events.
- On a send's path, and on any other request that runs many statements, use tokio-postgres's typed calls (`query_typed`, `query_typed_one`, `query_typed_opt`, `execute_typed`) with a `typed![...]` parameter list from `src/typed_sql.rs`. Given SQL text, the untyped calls prepare each statement and wait for the answer before running it, so every statement costs two round trips to a database that is often in another region. `src/tests_round_trips.rs` fails when a repeat send, heartbeat or secrets call, or the workspace lease calls in `src/tests_workspace_lease_after_stop.rs`, prepare a statement on their own.
- `src/tests_idle_lease_poll.rs` checks the same round-trip bound for idle lease polls, their rechecks while waiting, and the empty-queue transaction when the runtime's last-seen timestamp is due.
- A queued job pinned to a different runtime wakes an idle peer for lease selection only if the job allows runtime spread. The peer rechecks the queue when dispatch reports retargeted jobs in a `runtime.unavailable` event. Periodic rechecks still cover delayed or missing events. A fresh request performs the full lease and permission checks.
- For a spread plan, a runtime that already handled a sibling yields to a ready, unused peer on the same team. Job selection groups this decision by project and team within one SQL statement so a burst of siblings can share the history lookup. Each subsequent lease attempt checks the current queue, leases and history again. Keep the payload's group text intact for plans without a canonical group UUID.

For deeper integration notes (runtime providers, billing), see `docs/Architecture.md`.
