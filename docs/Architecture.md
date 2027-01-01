# Runtime Architecture

Instafy Studio is a chat-first filesystem UI backed by the runtime controller. The controller is the source of truth for runs, leases/tokens, and credits; file contents live in the canonical workspace backend (either a local folder or a git-backed checkout flow).

## Core Components
- **Frontend**: React + Vite + Zustand + Monaco.
- **Runtime controller**: orchestrates runs, credits, and workspace filesystem access.
- **Runtime agent**: applies prompts and file edits inside a workspace.
- **AI proxy**: all model traffic must flow through the proxy (`PROXY_BASE_URL`), except a local-engine turn's own traffic, which goes from its agent owner's own signed-in `claude` on their own computer to Anthropic, or to the cloud provider or gateway that sign-in uses ([Local-engine turns](Local-Engine-Turns.md)).

## Build-Time Feature Composition

The public frontend is the complete default application. Optional product
integrations are selected at build time through
`INSTAFY_FRONTEND_FEATURE_MANIFEST`; the default manifest contains the
public-core feature module and the module for
[local-engine turns](Local-Engine-Turns.md), turns that run the person's own
Claude Code. That module offers such a turn only inside Instafy Desktop on
macOS, to a person `CLAUDE_CODE_LANE_USER_IDS` covers, and words such turns
wherever they show. The hosted web app's manifest does not list it yet
([Hosted web release](Web-Release.md)).

Feature modules contribute typed assistants, capabilities, routes, native
extensions, runtime families, saved model actions and background Studio runtime bridges.
For example, the optional [Holoprint manifest](../packages/frontend/scripts/providers/holoprint/README.md#enable-the-studio-integration)
adds printer review and placement to the generic 3D viewer. Standard Studio
loads the photo scanner on demand and works independently of a station. The
composition rejects duplicate identifiers. Integration-owned implementation
and branded UI stay in the integration package, while the application depends
only on the generic feature API. This is deliberately a trusted build-time
plugin seam, not a runtime marketplace or arbitrary remote-code loader.

Tailwind scans source files independently of JavaScript imports. A feature absent
from both the public and hosted manifests can add a `tailwind.optional` file to
its directory under `packages/frontend/src/features/`. Those two builds then
skip the directory when generating utilities. Remove the marker when adding the
feature to either bundled manifest. Custom manifests retain the full scan so
they can compose optional modules without losing styles.

## Filesystem Model
- Hosted workers materialize per-space workspaces under `WORKSPACE_ROOT/<project_id>`.
- The hosted workspace gateway (the controller's `HOSTED_ORIGIN_ENDPOINT`) keeps no working
  copy: it reads git objects from a disposable per-space mirror and saves each write as a commit
  on the space's canonical `main` (see
  [Hosted workspace gateway](Git-Service.md#hosted-workspace-gateway)).
- Desktop/local-canonical mode can point directly at the user's chosen folder instead of materializing a hosted checkout.
- Studio and automation should treat the **Origin** as the filesystem API (`/entries`, `/files`, `/raw`, `POST /apply`).
- Do not persist file contents (“snapshots”) into Postgres; the filesystem is the source of truth.
- Large artifacts (images/logs) stay on disk and are referenced by relative path; avoid embedding binary payloads in Supabase/Redis.
- Desktop/Web handoff dogfood scenarios are tracked in `packages/frontend/tests/playwright/journeys/desktop-web-project-handoff.md`.

### Desktop Working Copies
- If a regular workspace was running when you quit Desktop cleanly, the next launch
  can start it again when Studio opens that same writable space. This also applies
  if Personal Browser temporarily took the workspace’s place. Only the ordinary
  workspace restarts. Browser control always stays off. Choose **Stop**
  in Machines before quitting to leave it offline. A forced quit creates no request.
- Desktop remembers only the space, controller origin, user and app version for
  one launch. It checks the current session and resolves a fresh start. It never
  replaces a running worker this way or resumes browser control. Workers with
  local extension launch grants keep their own start rules.
- The Desktop runtime supervisor (`@instafy/desktop-runtime-agent`) registers a **local workspace presence** with the controller (`PUT /projects/:id/workspaces/local`, 60s heartbeats, unregister on stop) so Studio can show where a project's files live on a device. Presence is in-memory in the controller and TTL-pruned (120s).
- The per-project working copy defaults to `<workspace root>/<project_id>`. A user-chosen folder can be bound per project (Desktop app `projectWorkspaceDirs` config → `WORKSPACE_PROJECT_DIR` env → `Config::project_workspace_dir` in the runtime-agent), in which case the runtime works directly in that folder.
- Folder binding validates before accepting: empty folders onboard by checkout; folders carrying a matching `.instafy/space.json` are adopted; anything else is rejected — the origin server also hard-fails on non-empty non-clone roots, so nothing is overwritten.
- Desktop runtimes participate in git-canonical sync only when the controller advertises a reachable remote: set `GIT_REMOTE_PUBLIC_BASE_URL` and the runtime-token response (`POST /projects/:id/runtime/token`) includes `gitRemoteUrl`, which the supervisor wires through as `ORIGIN_GIT_REMOTE_URL`. `GIT_REMOTE_BASE_URL` alone is treated as cluster-internal and is not advertised to external runtimes.
- The `instafy` CLI runtime does not register presence or receive the advertised remote yet (follow-up; it accepts explicit `--origin-*` flags).

## Space appearance

Spaces may store a small optional emoji and color in `projects.icon` and `projects.color`.
Project summaries and discovery lists expose them as `projectIcon` and `projectColor`.
`PATCH /projects/:project_id` accepts either field alongside the optional `projectName`:
omitted fields stay unchanged, and explicit `null` restores the default icon or color.
The SDK's `project-identity` contract lists the supported emoji and palette names; both
the controller and database reject other values. The existing project write permission
applies. Settings → Space → Overview saves this metadata for every client; the fallback
is the space's initial on a neutral background. No image upload or workspace-file change
is involved. Apply the additive `20260908120000_project_identity.sql` migration before
deploying the controller that reads these columns.

## Provider Project Binding

- Provider-owned persistence should reuse the same project filesystem boundary instead of introducing a separate provider state service.
- A provider may declare project access needs up front with a descriptor such as:
  - `required`
  - `purpose`
  - `requestedCapabilities`
  - `preferredPrefix`
- The host should bind that provider to a project once, then pass the granted project context into provider initialization:
  - `projectId`
  - `rootUri`
  - `grantedCapabilities`
  - `grantedPrefix`
- The provider should report one binding status back:
  - `unbound`
  - `bound_read_only`
  - `bound_read_write`
- Read-only discovery may stay available before binding. Mutating provider workflows should require writable project access.
- In Studio, a feature module calls `ensureProjectProviderCapability` before it writes provider state into the project. The first time, and again when more access is needed than was allowed, this opens an approval dialog with the provider's purpose and the access it requests. The call fails unless the person allows it. Studio remembers the answer for that space and provider until it is reloaded or someone else signs in; it is saved nowhere, and no page lists it.
- The approval is a question to the person, not access control: the controller and the space's machine decide what a request may do, and do not know about it.
- The remaining host gap is generic provider-context injection into provider `initialize`. The approval flow exists, but no feature module in this repository calls it yet.

## Provider Request Queue

`POST /projects/:id/provider-tools/call` and `/provider-resources/read` queue a request for the
device a provider is attached on and hold the call open (`timeoutMs`, 5-120 s) until the device
answers through `/projects/:id/provider-requests` (list, claim, complete).

- A held-open dispatch holds no database connection while it waits. It wakes on the request's
  `provider.request.updated` event and rereads the row at least once a second.
- Each request has `expiresAt`, set on the database clock when it is queued. A device may claim a
  request, or claim one it holds again, only before then, and listings stop offering pending and
  claimed requests after it. Every copy of a request carries `ageMs`, its age on the database
  clock, which a device trusts over its own clock. A job's request also carries `triggerAgeMs`:
  the age, on the database clock, of what started its job (`agent_jobs.trigger_received_at`).
- When the wait ends, only an unclaimed request expires. A claimed one stays claimed, and its
  device's later answer is still recorded. A reply that is not the device's own says in its
  `error` what became of the request, then whether a device may act on it: one that ended before
  any device claimed it did not run and never will; one a device claimed may have run, or may
  still.
- A person's own session or the service role dispatches, with project write access. The only
  scoped token that dispatches is a device grant's (below), and only a tool call.
- A request may name one device (`targetDeviceId`) and belong to an agent job (`jobId`). Only a
  device grant's call sets them (below), never a request body. Only the device a request names
  may claim it (403 for any other). `?deviceId=` lists only what that device may act on: requests
  targeted at it or at no device, and not claimed by another.
- A job's request is its requester's alone: other callers do not see it in listings or events,
  and claim or complete it as not found. When the job ends (its runtime's report, a cancel, a
  stop, an expiry sweep, a deleted space) or is steered, its open requests are canceled in the
  same transaction. Those a steer canceled carry `cancelReason` `steered`: a person's words went
  into the job, which goes on. A steered call answers once the runtime took the new words, at
  most 3 s later. A claim of a request whose job has ended cancels the job's open requests
  instead.
- A device may have an owner. The controller applies a device's heartbeats
  (`POST /projects/:id/provider-devices/heartbeat`) in the order they arrive, so a device sends them
  one at a time. A heartbeat may carry the device's tool `catalog` in MCP `tools/list` shape with
  its `initialize` instructions (at most 64 tools, named with letters, digits, `_`, `-`, `.` and
  `/` and distinct with `-`, `.` and `/` read as `_`, as a model reads them; each input schema a
  JSON Schema object; 64 KiB in all); one without keeps the stored catalog. A heartbeat with a
  catalog from a person's own session makes the device theirs, if it is nobody else's. Only a
  person device grants are on for (`DEVICE_GRANTS_USER_IDS`, below) takes a device or publishes a
  catalog; anyone else's are ignored. An owned device answers only to its owner, whoever device
  grants are on for: only their session heartbeats it, lists its requests (`deviceId`) or claims
  and completes requests as it, it takes only their requests, and only they write its catalog and
  `context` (below). Ownership ends only when the owner may no longer write to the space (they
  left it, lost write access or deleted their account): then anyone in the space may use the
  device under the space's rules, and it keeps its owner's catalog and context until someone takes
  it, with a catalog of their own. Taking it revokes the previous owner's grants of it (below).
- In the app, `controllerClient.events.subscribe({projectId, kinds, onEvent})` opens one `/events`
  stream for the kinds it names, with the stream's usual reconnect and refusal backoff. A device
  asks for `provider.request.created`, `provider.request.updated` and `events.resync`. A request
  event's `data` carries `requestId`, `providerId`, `requestKind`, `toolName`, `resourceUri`,
  `status`, `cancelReason` and `targetDeviceId`, never its arguments or result; `events.resync`
  says the stream dropped events, so the device lists its requests again.

## Progressive conversation replies

The runtime sends provisional reply snapshots to `POST /agent/reply-draft`, which publishes
`run.reply_draft` through the existing conversation-authorized `/events` stream. Drafts live only
in memory; the normal durable reply or error remains authoritative. Reloading does not replay
old drafts. Each snapshot carries its job lease attempt, retry segment and sequence so clients
reject stale deliveries. Terminal events end streaming. After a person presses Stop, Studio can
show the last preview as static text under the controller's matching Stop notice. It uses the
same in-memory cache of up to 128 jobs, pruned on new drafts after ten minutes of inactivity.
Reloading, changing accounts or switching projects clears the preview. Only the notice persists.

For a direct reply the existing routing call can supply a short progress sentence. A Luna
routing call set to High uses Low for that step alone. The main turn keeps its selected
reasoning effort. The runtime validates the sentence and sends it as optional `progressNote`
on an empty reply draft. The first answer replaces it. Older clients can ignore the extra
field, and an absent or invalid sentence leaves the ordinary activity indicator in place.
The sentence never enters the saved answer, routing artifact or conversation history.
This adds no model call and grants no permission to use a tool.

When reopening a saved chat mid-reply, Studio holds incoming snapshots until the first history
page arrives. The transcript opens at the latest text in one step. If history fails, the retry
control stays visible. Sending the first message in a new chat still gives immediate feedback.

Only the top-level `summary` of a structured reply is exposed. Plain-text report/write turns
and eligible lead replies can stream natural prose when the provider marks it `final_answer`.
Providers that omit the phase still deliver their durable plain-text reply normally. Planning
turns, worker/internal conversations, commentary, raw JSON fields and runtime sentinels are not
shown, nor is a browser turn whose findings go back to the building turn, which posts no words
of its own. Ambient evaluation/declined turns withhold drafts until that run has durable visible
assistant speech, preserving the participation and billing decision. The first run of a turn that
must run a command or a lookup drafts nothing until it has run one the runtime accepts: without
it, the runtime asks for the answer again, and the next one may say something else.

Studio shows a draft inside its turn's row, in the place the turn's reply takes, under the turn's
activity line and above its cards, so a turn stays one row while its reply is written and the
reply lands where its draft grew. A turn sent again that shows nothing yet is the row of the turn
it tries again ("Trying again…"), so its draft grows there, under that line; a hand-back's grows
in the row of the browser turn it went on from, which is its row too. A turn whose browser step
ended its run on the approval lane shows no draft, since the runtime replaces its reply. A draft
whose turn shows no row yet is a row of its own.

The runtime sends the first snapshot immediately. It can send the next two after 16 ms and
32 ms respectively, then at most once every 200 ms. Each send takes the newest text available,
so a fast reply can grow beyond its first few characters before the final message arrives.
The controller counts those two early updates per job, then requires at least 100 ms between
publications. The 128 KiB draft cap does not truncate the durable final reply.
The controller rechecks the runtime scope/generation and exact active job lease attempt on every
request, then checks lease expiry against the database clock after locking the job. It publishes
while holding that lock to order drafts before completion or cancellation. Old controllers that
do not have the route cause draft delivery to stop without interrupting the job. Draft traffic
does not wake idle lease polls.

The durable steps and reply (`POST /agent/message`) and the job's end (`POST /agent/complete`)
come only from the runtime that leased the job, for every job and whatever `STRICT_MODE` says: a
token that names no runtime is refused with 401, and the job must be `leased` by the token's own
runtime, so another runtime, or any runtime once the job is back in the queue, gets 404 (403 in
strict mode) and writes nothing. Neither checks the lease's expiry, so a runtime whose lease
lapsed while nothing requeued the job still ends it
([Self-hosted runtime security](Self-Hosted-Runtime-Security.md)).

### Time references in agent replies

A controller that renders time references sets `timeReferences: true` on the job lease.
The runtime then gives the same instructions to ordinary chats, Home and scheduled turns.
Older controllers get plain text. The agent supplies the original timestamp with an explicit
offset, elapsed whole minutes and an IANA display zone. Use UTC when the display zone is
unknown. If the starting instant or duration is missing, ask for it or quote the source.

| Reference | Result |
| --- | --- |
| `[[time:2026-03-29T00:45:00Z\|0\|Europe/Paris]]` | Convert the instant to 01:45 in Paris (+01:00). |
| `[[time:2026-03-29T00:45:00Z\|30\|Europe/Paris]]` | Add 30 elapsed minutes to get 03:15 (+02:00) across the clock change. |
| `[[time:2026-03-29T00:45:00Z\|30\|UTC\|start=10]]` | Subtract ten minutes of work from the cutoff to get a latest start of 01:05 UTC. |
| `[[time:2026-03-29T00:45:00Z\|30\|UTC\|window=10]]` | Show both limits together as “start by 2026-03-29 01:05 UTC, finish by 01:15”. |
| `[[time:2026-03-29T00:45:00Z\|30\|UTC\|left]]` | Show the cutoff and time remaining or elapsed as of one controller clock reading for the reply. |

Use the paired `window` form only when the lease also advertises
`timeWindowReferences: true` and the work takes a known positive number of whole minutes.
The controller calculates both times from the same cutoff and supplies both labels.
When the date or UTC offset changes, it prints both dates and zones in full.
Earlier controllers with `timeReferences` still accept the individual times.

Drafts pause before a reference. The controller resolves references in visible agent text
before persistence, previews and notifications. A malformed reference becomes
`(time unavailable)` in a finishing reply. A recommendation can use references in its
opening message only. Invalid input there returns a validation error before delivery,
so the agent can correct it. Unfilled template variables such as `{{deadline}}`
are rejected in recommendation titles and opener prose. Keep literal examples
inside code spans or fenced blocks in the opener. The resulting text is a snapshot. It schedules nothing.

Rendering checks arithmetic and timezone offsets at delivery. Before making a decision,
the agent can use [`instafy time compare`](../packages/instafy-cli/README.md) to compare
several windows against the same instant. The command operates on its input locally.
Identifying the right source, interpreting changes and weighing consequences remain
agent responsibilities. Free-form prose does not go through this calculation.

### Connected chat references in agent replies

When a lease advertises `connectedChatReferences`, a reply can cite a connected
chat with `[[conversation:<conversationId>]]`. The controller supplies the title.
Paged connected reads can return `[[conversation:~<base64url>]]` to copy into
a reply. The target encodes all 16 UUID bytes without padding. A compact target
can include a title but no project ID. The controller checks the title and
access exactly as it does for a full UUID and supplies the displayed title.
Existing `[[conversation:<conversationId>|<title>]]` references still work.
The runtime pauses draft previews before the reference. Before publication, the
controller resolves up to 64 references in a batch. It checks local IDs against
shared chats and the current conversation tree. A connected source requires a
live interactive lease, an owner-only private destination and a current grant to
the visible shared source chat. The controller writes the existing
`[[conversation:<projectId>/<conversationId>|<title>]]` format with the same
title handling as recommendation delivery. The client rechecks access on open.

Older runtimes can supply a space ID and label. A malformed or conflicting space
ID, mismatched title, unknown chat or lost grant produces `(source unavailable)`.
The agent still has to verify that the source supports its claim. Code samples keep their existing syntax. Scheduled reviews
supply sources through [recommendation evidence](Space-Review.md#grounding-and-authority).

## Conversation goals

A conversation goal is persisted in `conversations.metadata.instafyGoal`. Studio
shows that state and sends explicit `/goal` edits; it does not schedule follow-up
turns or apply the runtime's goal updates locally. An explicit start or resume
persists the goal before dispatching its first turn.
Failed saves restore the previous goal only if no newer goal has arrived. An
explicit start or resume is admitted only against the saved goal snapshot; a
delayed dispatch cannot overwrite a newer edit or pause. A failed initial dispatch shows an error without changing
the saved goal or creating a continuation; retry or resume remains explicit.

Studio carries out a `/goal` command at once, also while an agent works. The send
queue and a steer only pass words on, so a command never goes into either. A
command that starts a turn (a new goal, `edit`, `resume`) needs an agent with its
AI and a machine, and takes no images. Its turn waits in the controller's send
queue while that agent has another one, and the queue shows the command, not what
the agent is told. Every other command changes only what is saved, so it needs
none of these.

A goal goes to whom an ordinary message would reach: the agents the command
names, else the one the person is talking to, else the chat's own. The page
remembers whom they are talking to. When it is new to a chat of their own it reads
that from their latest message or run there (`agentTalkedTo`). The turn names
them (`agentSelection`), and the goal's next steps stay with the agent that
finished it. A plain `/goal resume`, which the goal bar sends, goes to the agent
of the goal's latest turn (`latestGoalAgentHandle`). What a blocked or canceled
goal said of its end is told to the turn that sets it going and cleared from the
goal, so later steps don't take it for progress.

The controller binds a user turn to a private goal revision. User edits, new
user turns and Stop invalidate older continuations; Stop pauses the goal even
between jobs. Runtime goal updates require the source job's authenticated owner
and exact revision. Only a fresh user turn may reactivate an inactive goal
through a goal update; automatic continuations cannot resume themselves. Workers
cannot change the parent goal. A message for the people in the chat is no user
turn here: it only asks its sender's agents whether to join in ([Group
conversation participation](Group-Conversation-Participation.md)). It leaves the
revision alone, and they aren't told of the goal. An agent that joins in and
updates the goal takes it over for its person with that update, unless the
revision has changed since the agent was asked. Verified automatic retries and
browser hand-backs do not count as new user input. A final team checkpoint can
inherit its planning job's binding; a planning receipt cannot continue the goal
before that checkpoint. A team without an early checkpoint also holds the goal's
next turn from the moment its workers end until its final checkpoint is queued,
the team is stopped, managed AI refuses its lead, or the recovery of a lost
checkpoint gives the lead up (once the conversation moved on, after 10 minutes
for a refusal, or after an hour for other failures), and never once its workers
ended more than two hours ago. Teams that recovery skips, listed in
`docs/Multi-Agent-Evaluation.md`, never hold it for their lead; a worker's
question holds it until it is handed back to its worker or expires. If the final
lead is refused, or a lost checkpoint is given up, while the planning job still
holds the goal, the goal is blocked with the reason.

A goal's turn that waits in the send queue for a busy agent goes with its goal.
Once the goal is paused, cleared, set anew or stopped, the turn leaves its
person's queue. One that was already on its way out is refused (`goal_changed`)
and leaves the same way, not as a failed message. Taking the turn out of the
queue pauses the goal, unless another turn works on it by then.

A successful goal turn records one durable wakeup in
`conversation_goal_continuations`, in the completion transaction. Completion
normally wakes it immediately; a staggered 30-second sweep recovers interrupted
work. A step that finds the chat busy runs once the turn it waited for
completes, or with the sweep. Claims expire after five minutes. Ordinary
dispatch rechecks conversation and project access, credits, current goal
revision, pending user questions and queued work. It commits the successor and
wakeup result together. Stable message IDs and claim tokens prevent replayed
callbacks or controller restarts from creating duplicate turns. No controller
pool connection is held across dispatch.

A continuation retains the source's write scope, tool limits and runtime
configuration, and selects its agent profile through normal dispatch. Current
profile model, reasoning and credential settings still apply. It does not replay
one-turn approvals or the previous turn's mandatory edit/tool observations.
Routing determines what evidence the next step needs. Browser-control goals require an explicit resume from the
browser so the current page and permissions can be selected. Device grants retain
their existing rule that only the person's own input starts a turn.

A continuation is stored as a message in the name of the goal's owner, and its
text is all the agent is told. Nobody said it, so Studio shows one quiet line in
its place, "Continuing the goal: <objective>" (`automaticGoalStepLine`), which
names nobody. The message carries that line as its `displayContent`, for what
quotes it elsewhere: the record of an Undo, a saved version's name. Message
search never finds one, and it is never unread. There is no Retry under a
stopped one, since Stop paused the goal and the goal bar resumes it. Try again
under a failed one sends `/goal resume`.

Stopping policy remains deliberately simple: an explicit terminal goal update,
a failed or canceled run, the existing 100-continuation limit, or repeated final
output. Tool activity is evidence of activity, not proof of quality. Skills and
the agent decide what work remains; there is no learned quality judge or
unconditional extra review round. Transient dispatch failures get at most three
attempts; permission or configuration refusals leave the goal visibly blocked.

Deploy the migration and controller before the updated frontend. Older clients'
automatic continuation requests are rejected with a refresh message. Jobs that
predate controller goal bindings are not retroactively enrolled: resume an
existing goal explicitly after upgrading. Goal state survives closing Studio;
permissions, cancellation and bounded stopping still govern subsequent turns.

## Agent Job Trigger

Each agent job records when the controller received what started it, on the database clock, and
never from a request body (`agent_jobs.trigger_received_at`).

- The message routes count a send as its person's (`person`) only when their own signed-in
  session says `metadata.input: {"kind": "person"}`, and as input one of their devices relayed
  (`device`) for `{"kind": "device", "deviceId": ...}`, all from the caller's own credential. A
  resend (`retryOfMessageId`), a goal's next turn (`goalContinuation`), a send that says neither,
  and a job token's, the service role's, an automation's and an agent plan's sends have no kind.
- Web chat's composer sends `{"kind": "person"}`. What the app sends on the person's behalf, an
  automatic retry or its local fallback queue's drain, says nothing. Neither does a press on a
  question's button, whose words Octo wrote
  ([A question with buttons](Chat-Activity.md#a-question-with-buttons)).
- A queued message is received when it was queued; Send now, when it is pressed. Any other job
  is received when it is queued.
- Where device grants are on for its sender, a user message also keeps its kind as
  `metadata.trigger`, over any value a client wrote; anywhere else, and for a send with no kind,
  it keeps no such key. Device grants are on for the users `DEVICE_GRANTS_USER_IDS` lists
  (comma-separated ids), for everyone with `*`, and for nobody when it is unset or empty. Any
  other value logs an error and means nobody, so the switch never keeps the controller from
  starting. Local-engine turns are on for the users `CLAUDE_CODE_LANE_USER_IDS` lists, which is
  parsed exactly like `DEVICE_GRANTS_USER_IDS`: unset or empty means nobody, `*` means everyone,
  and any other value that is not a list of user ids logs an error and means nobody.

## Device Grants

A device grant is a person's revocable consent that one of their agents may call named tools of
one of their own devices in turns that person starts in one conversation (`agent_device_grants`).
It exists only where device grants are on for that person (`DEVICE_GRANTS_USER_IDS`, above); for
anyone else nothing below happens, and its routes answer them 404.

- `GET`/`POST /projects/:id/device-grants` and `DELETE .../:grantId` list, make and revoke the
  caller's grants. A grant names their own agent, their own owned device and tools its catalog
  publishes, none named like the broker's own `instafy.messages.search` as a model reads it, and a
  conversation they started. Its turns get the granted tools the catalog publishes when they are
  leased; a device that is no longer its person's gives them nothing until it is theirs again, and
  one someone else took revokes the grant. A new grant replaces their grants to the same agent
  that it could not work beside: those of the same device, and those in the same conversation
  that name one of its tools, of which a turn holding both would serve neither. Their grants to
  one agent are made one at a time, so two made at once cannot both stand.
- Dispatch gives a grant only to a plain one-agent turn in its conversation that its person's own
  message started (`person`, or `device` relayed by the granted device itself), received after
  the grant's `not_before` and less than a minute ago. Such a job holds it in `grant_ids` and runs
  where its person's other turns may: never on another member's own machine. A granted turn
  resumes no provider thread, and its history holds only what its person typed or their devices
  relayed and the replies of their granted turns.
- A job holding grants is leased once, and only within a minute of `trigger_received_at`: never
  again after its lease ends (a runtime stop or a lapsed lease), and the runtime neither replays
  nor retries its turn, since it holds grants: one that ends without its answer fails, saying it
  was not run again. A short rate limit does not requeue it. Only a runtime whose capabilities say
  `grantedTurns: true` leases it: on any other, such as an older build that would run it as an
  ordinary turn, it stays queued. The idle poll's one-read check counts no such job that can no
  longer start, and the idle sweep fails it (`run_once_interrupted`, `start_by_passed`), tells its
  conversation why and cancels its open provider requests.
- The lease gives each grant's tools and one grant token for the job (`device_grant.call`), which
  only `provider-tools/call` and message search take. It lives 600 s, so a granted turn calls and
  searches at most ten minutes after its lease, however long it runs. Each call is checked in
  order: the job is still leased by the token's runtime at its generation, exactly one of its
  grants is of the call's provider and names the tool, that grant still holds, and the turn has
  calls left (120 to the device in all). The request is stamped with the grant's person, device
  and job. A refused call or search answers 403 `grant_not_held`, its message saying why, and a
  call past the cap 429 `grant_budget_exhausted`. A grant the turn may no longer use comes on the
  lease with no tools, only `refused`: why, in words.
- A heartbeat from a person grants are on for may also carry `context`: what the device says of
  its own state now, plain text (no control character but line breaks and tabs) of at most 1,200
  characters. Each heartbeat replaces it, so one without clears it. A grant's instructions are
  the catalog's, then this report, labelled as the device's own with its age and quoted line by
  line. It adds no tool.
- With the grant token and `projectId`, message search checks the token's job as a call's first
  step does, and that one of its grants still holds, in a transaction of its own. It then searches
  as the turn's person, in the turn's space, and only their own words (`metadata.trigger`
  `person` or `device`): no private conversation outside the turn's thread tree. The broker serves
  it as `instafy.messages.search`.
- In a grant's conversation only its person's own messages start turns (anyone else's is
  recorded), and the team plans those turns started go on without the grant. Only they steer a
  granted turn, under the steer rule of browser turns below. Any member may stop one. A stop there
  by any route (a chat Stop, `/stop` or `/interrupt`, or a cancel of a turn or plan group), whether
  or not the turns it names still run, moves the `not_before` of the conversation's live grants to
  the stop and cancels every turn's calls asked before it: a turn asked before then is refused,
  "the device was stopped or resumed after this turn was asked for". Its notices and canceled turns
  say only its cancel reason; the stopper's own words stay only on the plan worker questions it
  ends (`expired_reason`), which no granted turn reads.
- A device's heartbeat status `stopped` is its own stop, the one device status the controller acts
  on. While its last heartbeat says `stopped`, the device serves no grant: the lease, a granted call
  and a grant token's search refuse its grants with `grant_not_held`, "the device is stopped".
  Dispatch still gives a turn the grant, so the turn is the bounded granted turn, which fails
  saying why it has no device: "this turn may use none of its device grants: the device is
  stopped". The heartbeat that changes a device into `stopped` also does two things. It
  cancels the queued and leased turns that hold the person's grants of the device. It also pauses
  every live grant naming a conversation those grants name, exactly as a stop in that conversation
  does, whether or not a turn was running. The heartbeat that changes it out of `stopped` pauses the
  device's own grants, so nothing asked while it was stopped runs with it afterwards. A device that
  stays stopped needs nothing more, since nothing can use its grants meanwhile.
- A grant binds anyone but its person only while it is in force: its person may still write to the
  space and owns the device, and its agent exists. Once they leave the space, lose write access or
  delete their account, its conversation starts anyone's turns again. Only its person revokes it,
  apart from the revocation when someone takes its device; nobody else needs to.
- runtime-agent runs a job holding grants as a bounded turn whose only tool server is
  `runtime-agent provider-mcp`: the granted tools, called with the job's grant token, which only
  the broker's environment holds. It has no workspace, shell, web search or project defaults,
  loads none of the workspace's user or project Codex config (a turn whose config fails to load
  fails), answers in strict JSON, heartbeats every second, and ends only once the broker's process
  group is gone. It registers with the capability `grantedTurns: true`.
- Apply the migrations `20261028140000` to `20261028140008` before deploying the controller that
  reads them. Keep `DEVICE_GRANTS_USER_IDS` empty until the previous controller pool is retired and
  no load balancer still sends it requests: an older controller follows none of these rules and
  acts on no device's stop. To roll back past this release, empty it first and wait more than
  120 s, so that the sweep fails the queued granted jobs and the targeted requests' windows close,
  then roll back.

## Local-Engine Turns

A local-engine turn is a turn of an agent whose owner chose Claude Code as its AI
(`user_agents.provider = 'claude-code'`, with no credential): their own signed-in, unmodified
`claude` on their own computer carries it out, under the sign-in they made in it
([Local-engine turns](Local-Engine-Turns.md), section 11). Every turn of such an agent is one:
its owner's messages to it, its automations, goal wake-ups, resends and evaluations. It exists
only for the users `CLAUDE_CODE_LANE_USER_IDS` lists (above), which is empty by default; the
[README](../README.md#ai-providers) states the condition from Anthropic's terms that comes before
any user id goes into it.

- Dispatch resolves every handle against its own person's agents, so a teammate's message never
  reaches another person's agent. Each target that is a Claude Code agent must be the dispatch's
  person's own, the switch must cover them, and the turn must be one Claude Code can take (no
  browser, team plan, attachments, `/` command or Instafy-only feature); otherwise the send is
  refused before anything is written, never moved to another engine. Its job is stamped
  `engine = 'claude-code'`.
- The job holds no credential, device grant, plan role or runtime pin. It waits, queued, with no
  start window, until a private runtime its person owns in the space, with the attested
  `claudeCode` capability ready, leases it. A computer runs as many such turns at once as its
  capability attests, and no other work beside them. A computer that runs several gives each a
  copy-on-write clone of the space's folder whose save merges into the folder
  ([Local-Engine-Turns.md](Local-Engine-Turns.md) 11.23). It is leased once, and gets no proxy token, model-facing controller token, project secret or history.
  Only the runtime that leased it can complete it or post its steps, as only the runtime that
  leased any job can, while the job is leased
  ([Self-hosted runtime security](Self-Hosted-Runtime-Security.md)). It costs no credits. Nobody
  can steer it; any member with write access may stop it.
- A runtime stop fails the job that runtime leased in its own transaction; waiting jobs have no
  pin and keep waiting. The turn's run, its Home row and its
  failure message are written just after the stop commits, in a short transaction that locks the
  turn's chat and no runtime, and a step of the 10 s idle sweep writes them for a turn whose own
  write never committed. That step runs only while `CLAUDE_CODE_LANE_USER_IDS` names someone.
- A stop treats a Personal or Shared Browser turn, which cannot move to another runtime either,
  the same way: its transaction fails only the job, and the turn's run, with the give-back of a
  managed-AI reserve the turn left nothing for, ends just after the commit, under the chat's lock
  and no runtime's, so the stop's own transaction never locks a chat while it holds its runtime.
  It writes no Home row and no failure message. Its sweep step always runs, from 60 s to 24 h
  after the stop, 32 a tick, and reads `agent_jobs_stopped_browser_turn_recovery_idx`
  (`20261114112320_agent_jobs_stopped_browser_turn_recovery_idx.sql`): apply that migration
  before deploying the controller that reads it, or the step scans every failed job each tick.
- Apply the migrations that add `agent_jobs.engine` and its indexes before deploying the
  controller that reads them. Keep `CLAUDE_CODE_LANE_USER_IDS` empty until the previous controller
  pool is retired and no load balancer still sends it requests: an older controller would unpin
  and requeue such a job. To roll back, empty it first, then cancel the jobs with
  `engine = 'claude-code'` that are still queued, which would otherwise wait, and wait until no
  such job is leased: a running turn keeps its lease until it ends, at most 3000 s after it
  started. Stopping the runtime that runs one fails it at once. Then roll back. With the switch empty, the sweep step above no longer
  runs, so the run of a stopped turn whose own write was lost stays unfinished. The older
  controller stores the `claudeCode` capability a runtime reports about itself as it is,
  unattested, and it stays until that runtime registers again with a current controller: when this
  release is deployed again, keep `CLAUDE_CODE_LANE_USER_IDS` empty until every runtime has
  registered again with the current controller.

## Canonical Workspace Modes
There are two supported canonical filesystem modes:

- **Local-canonical (BYO folder)**: a user-provided folder is the source of truth (desktop/self-host). The Origin runs next to it.
- **Git-canonical** (hosted): an Instafy-hosted git repo is the source of truth; runtimes and Desktop origins keep working copies and publish changes by commit + push, and the hosted workspace gateway serves from disposable bare mirrors and makes each save one commit on `main`.

We do **not** treat “shared-folder canonical” as a first-class product mode. A shared filesystem (EFS/NFS) can still exist inside hosted infrastructure, but only as private implementation plumbing for origins/runtimes. It should not be the user-facing source-of-truth model.

This does **not** require a dedicated public file server. Private storage stays inside the compute network; clients reach files through the Origin HTTP API (direct/reverse-proxy or a tunnel).

### Git-canonical Notes
- Files are at rest in the git service as bare repos; checkouts on runtime and Desktop nodes are working copies, and the hosted gateway keeps only disposable bare mirrors.
- The git service is intended to be load-balancable: `git-edge` (stateless) routes to `git-shard-*` (stateful repo storage). See `docs/Git-Service.md`.
- Studio and agents still use the Origin filesystem API; git is an implementation detail for persistence + reconciliation.
- Concurrency follows git semantics: allow concurrent branches, protect `main` (fast-forward only; no force pushes), and let runtimes merge + retry when pushes are rejected. The hosted gateway rebuilds a save on the new `main` and retries.
- Single-tenant origins (Desktop, workspace runtimes) and the hosted gateway serve the same saved-version routes (`/git/history`, `/git/history/review`, `POST /git/revert-commit`) and unsaved-work routes (`GET /git/recovery`, `POST /git/recovery/restore`, `POST /git/recovery/dismiss`), and decide a restore with the same code (`packages/origin-http-server/src/restore_plan.rs`). Studio's History uses them on both (see [History in Studio](Git-Service.md#history-in-studio)).

### Choosing A Mode
- Use **local-canonical** when one person's laptop or workstation should be the source of truth.
- Use **git-canonical** for hosted or shared collaboration, including self-hosted deployments.
- Avoid inventing a third "shared mount as truth" story when one of the two modes above already fits.

## Event Streaming
- Studio subscribes to controller SSE at `/events` for run updates. Browser clients use an
  authenticated `fetch` stream and send bearer credentials in the `Authorization` header; access
  tokens must never be placed in the event-stream URL. The client requires the SSE media type and
  bounds individual lines and accumulated event data before parsing JSON.
- Each Studio tab, Desktop window and phone holds one stream. A controller node allows one user
  eight at once and refuses another, before reading the database, with 429, the code
  `too_many_event_streams` and `Retry-After`. The client waits that long, doubles the wait on each
  refusal in a row up to a minute, and adds a little jitter, so an extra tab asks about once a
  minute instead of every few seconds. Opening a stream resets the wait.
- The limit is checked right after the token, before the request's space, filters and access, so
  a user at the limit gets 429 even for a stream that would otherwise be refused with 400, 403 or
  404; that answer comes once a stream is free. A refused tab keeps the controller shown as
  available: only its live updates wait, and it fetches its runs again when its stream opens.
- Streams do not share access checks. Each stream checks access for an event it matches, at most
  once per conversation every 5 s and on every runtime, origin, tunnel, workspace or roster event,
  so one user's eight streams on one space can ask for eight database connections for one event.
  That is more than the default pool of 4 (`DATABASE_POOL_SIZE`): the extra checks wait for a
  connection, and other requests on the node wait behind them.
- Supabase is a fallback when the controller is disabled.

## Continuous typing

Pressing Enter or Send before Auto begins delivery commits the whole draft.
In an agent-only group, an unaddressed manual send must resolve to one
enabled recipient. Studio preserves a current recipient. Otherwise its
whole-request check can choose a specialist or use a general default.
Both manual and automatic sends use the same general default. Studio prefers
the user’s most frequent single recipient in the loaded chat, breaking ties
by recency, then falls back to the enabled main assistant. It sends no
history for this preference. The preference stays fixed for the draft, so a
receipt cannot reroute the remaining text. A late Auto decision cannot
deliver a manually submitted draft again.

Studio respects explicit recipient boundaries before asking
`POST /projects/:project_id/composer/decision` to check a plain-text draft.
An explicit address, a clear follow-up or a unique local specialty match
fixes the recipient. These checks can include a short continuation and the
last acknowledged request for that recipient. Studio can reuse up to 400
UTF-16 code units from that request within a continuous stream or for ten
seconds after delivery, regardless of phrasing. For a group recipient with
a matching active turn, it can also use the shorter topic excerpt below.
These checks never need a transcript.

Auto sets `classifyIntent: true` on every check, including speculative ones.
The model identifies the intent of the approved prefix for the chosen agent
in the same response as the readiness, boundary and optional routing decision.
A `revision` changes requested work. A `request` needs a separate answer,
even when it concerns the same topic. Missing or invalid intent leaves the
draft unsent. There is no phrase-based delivery fallback. Controllers still
accept older clients that omit this flag and preserve their response shape.

For group requests, Studio can include `candidates` (2–12 short labels, up
to 160 characters each) and `defaultCandidate` (the zero-based index of the
enabled general recipient). Studio derives specialty labels locally. If the
first specialist is already known, a joint check can still identify later
tasks. Its first recipient must agree, and any prior context is limited
to that agent.

For unresolved group requests the optional `recent` field pairs roster
indices with excerpts of confirmed Auto sends in this chat. Studio keeps
the latest request per recipient in memory for up to five minutes, taking
at most 100 UTF-16 code units each.
It includes the last recipient and up to two others whose acknowledged
run or queued message now matches a running turn. Pausing, holding or
changing scope clears these hints. The check omits private profile
instructions, agent replies and messages from chat history.
The same model call judges completeness and suggests a specialist by index
or identifies general conversation. Only the controller maps a general
decision to the supplied default. Missing defaults and uncertain recipients
can return `clarify`. An invalid result cannot authorize delivery.

With candidates, an empty suffix and an explicit `wholeRequest: false`, the
same check can choose the last numbered word of the first independent
request and its recipient. The controller returns a prefix sliced from the
original text. Omitting the flag or setting it to true preserves whole-draft
routing. Studio rejects cuts inside words, cuts that separate a detected
correction, and prefixes with conflicting recipients. A draft matching
multiple specialties needs a valid split before it can be delivered.
Studio rechecks the proposal against the current draft, roster, runtime and
turn. Only the approved prefix goes to the agent.

With `classifyIntent` and `multiRequest` enabled, a joint check can also
return up to two `additional` independent requests. Each is an exact
consecutive slice of the draft with its own recipient index. Revisions
need a separate decision. The controller and Studio both reject malformed
sequences. Studio previews each request separately, only after the previous
receipt and editor update. It verifies the remaining text, roster and
recipient's turn again. New text invalidates an approval at the end of the
snapshot. A stale continuation falls back to checking the editable draft.
An older controller rejecting the new field at deserialization can still
serve a single decision.

While typing continues, Studio can sample a group draft at a word break,
including when it already knows the recipient.
A sentence boundary with some follow-on text allows an earlier check.
Otherwise the first group check is eligible after 4.2 seconds, with a
usual interval of 2.1 seconds. With autocomplete on, a plain draft in a
single-agent or group chat can start its first prediction after 1.5 seconds
at a word break with at least three words. The usual prediction interval
is also 1.5 seconds. These intervals start when the previous check
begins. If a second request is already being typed, the time spent waiting
for inference, preview and delivery counts toward that interval. During long
streams Studio spreads the remaining background checks over the rolling
minute to reserve capacity for pauses and clear boundaries. When a whole-draft
approval expires because the user kept typing, a word break can trigger
a fresh check. With prediction on, if the user types past a proposed ending,
Studio can request just one boundary and recipient for the actual draft.
For unpunctuated text it usually waits for three more words or a pause.
When the proposed text and recipient still match, a confirmation can
start after two words if the usual split checks already pass.
If a slow check misses an entire sampling interval, the
next moving check also focuses on one cut. A pause after sampling allows
a suggestion alongside the first cut. The earlier ending cannot authorize a send.

When a check returns after typing has passed a proposed request, Studio can
preview that exact text and recipient while checking the new words. This also
works for a forecast if the user typed its ending exactly. The next check
uses the same budget. It sends the actual draft in `prefix`, the proposed
cut in `confirmPrefix` and, for a group, the original `confirmRecipient`
index. It omits batching and autocomplete. The controller asks only whether
the new words clearly begin an independent request. Only a completed
`SPLIT` verdict confirms the preview. If an older controller rejects those
fields, a regular decision must match the same cut, recipient and request
intent. No delivery timer runs during confirmation. A matching verdict
counts time already spent showing the preview toward its 400 ms minimum.
If the proposed split is rejected and typing has stopped, one ordinary
check can select a different boundary or the entire draft. It cannot
deliver the rejected cut.

A split confirmation stays bound to its recipient and that agent’s exact
turn. If another agent finishes an acknowledged turn during confirmation,
the preview can continue when that agent becomes idle with nothing queued.
Changing the roster, replacing a turn or changing the selected agent’s
turn still invalidates the confirmation.

After a group delivery, a joint check may return `wait` for the
remaining draft. Once the draft has been unchanged for 1,550 ms, Studio
can spend one more check from its background budget to judge the entire
remainder as a single request. This check uses `wholeRequest: true` without
batching or prediction. Only a fresh decision for the exact words and a
valid recipient can start the usual preview. Editing the text invalidates
the result. A second `wait` leaves the text editable.

When the draft grows during inference, Studio can use an earlier
cut only if the checked words supply enough context. A new topic after that
cut cannot change the recipient of the first request. Studio suspends
delivery while the remainder has an unresolved route.
The preview still lasts at least 400 ms. A revision of unsent text stays
with its request regardless of the separator.

A separate request can enter the queue behind an identified run before
that run starts. A revision must still wait for the run to start before steering.
If the previous queued request starts during routing or preview, Studio
can continue a new question only when the agent and client message ID
match that exact queue receipt. If the last confirmed run finishes during
the check, an independent question can proceed for the same agent once its
queue is empty. The same applies when returning to an earlier agent whose
exact acknowledged run finished during the check. A steer stays bound to
its original run.
The controller checks project write access and the user's selected personal
connection, then calls the configured proxy. The controller allows one check
at a time and up to 30 checks per user per minute. A missing connection or
exhausted budget cannot fall back to managed AI.

The model may wait or identify an end position in the supplied text. A known
recipient can receive two independent questions in succession. Studio accepts
an earlier model boundary when the checked words support it and the first
request still resolves to that recipient. Later keystrokes cannot authorize
the split. In an unaddressed group request, a second verb after “and” can
describe the same task. The joint check sees both clauses in that case.
When Studio has already isolated one request at a recipient boundary, it sets
`wholeRequest`. The only allowed cut then includes the entire request, so
the model cannot drop a trailing constraint. The controller slices the
original string and Studio verifies the prefix, route,
editor state and turn again before sending. A decision cannot authorize a
tool, add recipients or submit rewritten text. Ordinary dispatch requires
an idle lane. For a busy agent, independent requests join the queue and
revisions steer the exact job. Neither may jump ahead of an earlier queued
message for that agent. Confirmed removal retires the matching queue receipt
and clears the canceled request from routing context. Steering a queued
message binds that context to the turn that accepted it. Only the same
pending steer ID can be reconciled automatically.
An uncertain receipt pauses the draft for review. A queue receipt confirms
acceptance into the queue, while a steer needs an applied message on the
expected job. See [the live benchmark](Onboarding-Benchmarking.md#live-continuous-typing)
for checks against persisted turns and final answers.

## Chat autocomplete

Tab autocomplete is a separate device preference. In manual mode the editor
completion endpoint recognizes the virtual path `.instafy/chat/<id>.md` and requires
the selected personal credential. It screens both the plain-text draft
and the proposed insertion, with one in-flight request per user and a
separate limit of 30 per minute. The tool-free request uses the configured
Instafy proxy. Studio displays the suggestion outside the editor.

Auto uses the composer decision endpoint alone. On eligible plain drafts
it sets `predict: true` together with `classifyIntent`, an empty suffix and
either a single recipient or joint routing. The response can include a
`prediction` on a wait or after approved requests with an unfinished tail.
It contains a short insertion, optionally with `intent: "request"` and
the proposed roster index in a group. The insertion is outside all
numbered cuts. Predictions cannot authorize revisions. The controller
rejects malformed plans. If a valid suggestion repeats a word unique to
routing context, the controller suppresses the suggestion while preserving
any independently validated cuts in the typed text.

After earlier receipts, Studio shows only the portion of the suggestion
that still matches the live draft. It can reuse a proposed route only when
an edit produces exactly the predicted text and the roster, turn and
editor checks still pass. When the user finishes typing before the previous
receipt, only the exact removal of the acknowledged prefix can preserve
that final keystroke. A final request still needs 1.55 seconds of quiet
after the last real edit, including Tab. A different ending or a suggestion
without a prepared route takes the usual decision path. An older controller that explicitly
rejects the new field can still run Auto without predictions.

## Conversation delivery intents

Prompt dispatch uses an existing, authorized project. Interactive clients create
projects through authenticated `POST /orgs/:org_id/projects` before calling
`/dispatch-prompt`.
Only controller/service-role requests can bootstrap a missing project during
dispatch; an anonymous caller's fresh project/session UUIDs cannot create a
project, organization, subscription, credit grant, or agent job. Existing
provisioned sandbox sessions retain their session-bound write access. The
controller checks project write access before initializing organization, billing,
or credit state.
The one-time sandbox credit seed goes only to such a provisioned sandbox, read from
its row (stored `project_type = 'sandbox'` with no owner); a request's
`metadata.project_type`, a session id or the caller never grants it.

The controller is authoritative for explicit composer delivery intent:

- A **queue** intent resolves the target agent lane on the server, persists an idempotent entry,
  and attempts a drain immediately. Busy lanes retain FIFO ordering; an idle lane must not leave
  the entry stranded. **Send now** claims the entry and dispatches it in a task of its own, so a page
  that closes meanwhile does not stop it. A claim left unfinished, as by a controller that stopped
  midway, ends after ten minutes: the message goes back in the queue, and out by itself.
  A message Studio cannot hand over waits in the browser's storage, by person and chat. Each try to
  send it from there carries the same client message id, so the controller stores it once.
- **Steer now** on a queued message uses the queue entry ID, its version, the intended agent
  and the expected active job. The controller offers `canSteer` for eligible single-agent
  messages and rechecks them under lock. It records the saved text as a steer and retires
  the queue entry in one transaction. Retrying the same command returns the receipt.
  Apply migration `20261228144310_queue_steer_lease_end.sql` before upgrading the
  controller. It returns a rejected steer to the queue for manual review, including
  when a job loses its lease.
- A **steer** intent is bound to one expected active job. The controller persists an ordered job
  input and the owning runtime acknowledges it only after submitting the input to that same active
  model turn. Steering never aliases to conversation-wide cancellation. Only the person whose
  prompt started a Shared or Personal Browser turn, or a granted turn (Device Grants), may steer it
  (`browser_turn_steer_forbidden` for anyone else); see
  [Shared-Browser-Authorization.md](Shared-Browser-Authorization.md#steering-an-active-browser-turn).
- A **stash** is owner-private draft state. It is not conversation history and cannot enter the
  job or send-queue state machines. It keeps whom it was written to, and goes to them unless its
  words name someone by the time it is sent. Per-owner/conversation row and serialized-byte quotas
  bound both storage and list responses.

Client-generated send and stash IDs make retries idempotent. Target lane identity, active-job
checks, queue ownership, and stash ownership are controller decisions; browser-supplied handles
are hints rather than authority. Provider-specific active-turn mechanics stay behind runtime
capabilities.

Editing a pending queue item cancels its delivery while the composer is open. Save and Cancel
restore that same row through
`POST /conversations/:conversationId/send-queue/:entryId/restore`, preserving its ID, creation
time and queue position. The request carries the prompt `message`, canonical
`targetAgentHandles`, `status` (`queued` or `failed`), and the exact `expectedUpdatedAt` string
returned by cancellation. The controller rechecks write access and ownership, serializes
restoration with reorder/drain, and rejects a stale cancellation version. Matching retries
acknowledge already-restored or dispatched work without reviving it. Cancel preserves a failed
entry's failed status. Studio leaves an unsuccessful restoration available for retry; it does
not create a second local fallback entry. Older controllers without queue-entry `updatedAt`
remain usable for sending, removing and reordering, but Studio blocks Edit before cancellation.

## Runtime Providers
- Docker provider is the default for local dev.
- Desktop runtime agents can run outside Docker (use `PROXY_BASE_URL=http://127.0.0.1:8789`).
- Hetzner allocator exists but VM bootstrap is incomplete; treat as experimental.

## Local Device Access
- Hardware access should be brokered by the shared local runtime/provider layer, not by the browser UI.
- `@instafy/sdk/hardware-provider` defines the first shared host-hardware contract for serial access (`hardware.serial`).
- `instafy hardware serial list` and `instafy hardware serial probe --device <path>` are the initial headless surface for USB/serial visibility and permission checks.
- Runtime-native IO is lazy and on-demand. Project-specific hardware observations belong in compact agent context cards, not in a runtime-wide inventory, skill file, or `.instafy/host-actions.json`; relevant cards can be injected into runtime prompts as soft hints.
- In Instafy Desktop, Studio lists and probes the serial devices of that computer in Space settings → Connections. It asks Desktop for them.
- Desktop should layer approval UX over the same provider contract. Until then Instafy has no grants for devices: the operating system decides who can open one.
- Docker runtimes only see serial devices that are explicitly mapped into the container. macOS BLE/CoreBluetooth should use a host-native bridge because permissions are tied to the signed app/helper identity.

### Runtime agent images (flavors)

Runtimes can be provisioned with different runtime-agent container images (for example a small “base” image vs a heavier “webdev” image that includes Node/Playwright).

- For the exact canonical managed `instafy-cloud` provider, callers select only
  `metadata.runtimeFlavor: "webdev"`. The controller strips direct image and
  capability environment overrides and fail-closes request metadata/environment
  to an explicit product allowlist. Docker, Compose, BuildKit, process path,
  proxy, build-target, and force-build variables cannot cross the public or
  allocator boundary. The controller binds a protected launch attestation to
  the new lease generation, and the provider maps that attested flavor to its
  configured `RUNTIME_AGENT_WEBDEV_IMAGE`. Production deploys configure the
  registry-verified `repo@sha256:<manifest digest>` reference. The human-readable
  `webdev-<full commit SHA>` tag is informational and is never used as launch
  provenance because registry tags remain mutable.
- An active managed lease cannot change flavor in place; stop it and create a
  new provider generation. Runtime registration cannot spoof the protected
  `_instafySharedBrowserAgentConsent` capability. A space's own machine gets it,
  with a controller-written `browserHost` for its lease generation, only when it
  reports the lazy browser host and its lease carries the controller's
  browser-host attestation; `HOSTED_BROWSER_HOST` also gates its status field,
  its `browser/host*` proxy routes and Shared dispatch to it.
- A dispatch reconnect to a runtime that holds a live lease keeps that lease's
  settings: it asks for the lease's attested flavor, size and browser
  settings, so it reuses a live webdev runtime (or replaces a stale one with
  the same image) instead of being refused. If another start has replaced
  that lease by the time the reconnect reuses the runtime, the new lease keeps
  its own settings. A runtime with no live lease, such as one stopped for
  idling, relaunches at the standard size. It keeps the webdev image and its
  Shared Browser settings only when the launch attestation of its newest own
  launch proves a webdev launch; a stored or client-supplied `runtimeFlavor`
  does not count, and neither does a tenant lease another project attached,
  which launched nothing. The settings carried are the env keys a client may request itself
  (the browser session switch and viewer preferences such as the CDP
  screencast), which pass the request boundary again; resource limits and
  TURN credentials are injected fresh. Otherwise it relaunches with the base
  image. Its size, and so its Boost billing, is not carried. A requeue
  relaunch copies the metadata of the runtime's live lease or, without one,
  of its newest own launch; a tenant lease is never read.
- A `/runtime/ensure` that names its runtime and no `runtimeFlavor` keeps the
  webdev image and the browser settings of the runtime's newest own launch in
  the same way, with its own settings on top. Studio requests the size chosen
  for the space when someone presses Start in Machines or sends a message that
  needs the machine. Editing a draft leaves a paused machine asleep. A request
  that reuses a live lease keeps that lease's size. If a runtime launched with the webdev
  image is up or starting by then, the request gets that launch as it is.
- Custom and self-hosted providers retain their explicit metadata. A
  self-hosted runtime is started outside Instafy, so no allocator reads its
  image. For a custom provider, the request's top-level
  `metadata.runtimeAgentImage`, which is checked only for form, picks the
  runtime image in place of the provider's own `RUNTIME_AGENT_IMAGE`, digest
  pin included; the provider's image applies when the request names none. The
  node pulls an image whose reference names a registry host on every launch,
  and Compose pulls any other image that is missing from the node from Docker
  Hub. The Docker allocator runs `docker compose` with a request's
  `metadata.env` in its environment, so for every provider other than exact
  `instafy_cloud` it takes from a request only the managed launch keys and
  the variables either runtime Compose file passes into the runtime container
  and neither uses anywhere else (`RUNTIME_CONTAINER_ENV_KEYS` in
  `allocator/docker.rs`, kept in step by
  `scripts/check-self-host-compose.test.mjs`). A provider row's `metadata.env`
  travels inside each request and follows the same rule, so `metadata.env`
  never picks the image. Of those keys only the CPU and memory limits, which the
  controller sets from the runtime's size, reach Compose outside the runtime
  container. Docker, Compose, BuildKit, loader and shell variables, the HTTP
  proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`), the
  host directories a runtime mounts, `env_file` paths and the proxy sidecar's
  settings come only from the provider service's own environment and
  configuration. A request for a provider other than exact `instafy_cloud`
  still sets the runtime container's own settings, including its model-proxy
  addresses (`PROXY_BASE_URL`, `OPENAI_BASE_URL` and the `CODEX_*_ENDPOINT`
  URLs), which otherwise point at the proxy sidecar. The Docker allocator never
  builds a runtime image, for any provider: the image must already be on the
  node or be pullable.
- Hetzner user-data templates may include `{{RUNTIME_AGENT_IMAGE}}`; when present, the allocator will substitute `metadata.runtimeAgentImage` (or `runtime_agent_image`) into the cloud-init payload.
- Hetzner templates can also consume dynamic runtime env data via `{{RUNTIME_ENV_FLAGS}}` (shell `-e KEY='value'` segment) or `{{RUNTIME_ENV_EXPORTS}}` (`export KEY='value'` lines). This includes controller lease/origin env plus `metadata.env` overrides such as `INSTAFY_ENABLE_BROWSER_SESSION=1`.

## AI Proxy
All automation must route through the proxy. Do not call OpenAI/Anthropic directly. A
local-engine turn is the one exception: for a turn of an agent whose owner chose Claude Code as
its AI, runtime-agent on that owner's own computer starts their own signed-in `claude`, which
talks, under their own sign-in, to Anthropic or to the cloud provider or gateway that sign-in
uses. Nothing else Instafy runs for that turn calls a model, and the turn holds no proxy token
([Local-engine turns](Local-Engine-Turns.md)).

A job's proxy token is short-lived (30 minutes by default), but its lifetime does not end
the job. Before its next model request approaches expiry, runtime-agent renews it through
`POST /agent/jobs/:job_id/proxy-token`, authenticated with its current machine bearer and
fenced to the original lease attempt. The controller rechecks the exact job, runtime
generation and unexpired lease, derives the project/run/credential identity from storage,
and does not extend the execution lease. Only a scoped proxy token reaches the model
client; provider credentials and machine renewal authority stay outside its environment.
Native Codex helpers share the job's in-memory auth source. Direct HTTP workers resolve
that source for each request, and bounded isolated workers receive a fresh token before
their existing ten-minute execution window. Cancellation, parent shutdown or a rejected
renewal disables the source; an older controller without this endpoint fails renewal
closed rather than falling back to static credentials.

Apply `20261102110000_renewed_job_proxy_tokens.sql` and update controllers before runtimes.
The additive table retains only hashes of renewed managed-job tokens, alongside the
original lease token binding, so requests already in flight can still settle usage under
their original token. Renewal never moves a token into a different job or lease attempt.

Required envs:
- `PROXY_BASE_URL`
- `PROXY_SIGNING_SECRET`
- `DEV_PROVIDER_AUTH_TOKEN` (local provider health/runtime endpoints)
