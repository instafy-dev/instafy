# Hosted Runtime Machines

How hosted runtimes are sized, paused, billed, and attributed. Code:
`packages/runtime-controller/src/runtime/` (sizes.rs, sweeps.rs, ensure.rs,
limit_waits.rs, stop.rs, provider.rs),
`packages/runtime-provider-core/src/allocator/docker.rs`,
`docker/docker-compose.runtime.provider.yml`.

## The model

Two user-facing concepts, deliberately no size matrix:

- **Hosted machine** — a small cloud computer per project. Pauses when
  unused, keeps project files and caches, and wakes for work sent to it.
- **Your machine** — the desktop runtime agent; free, unlimited, offered at
  every ceiling (RAM, credits, capacity, repo size).

## Provider launch admission

One launch per controller process may hold the database fence across a
provider call. Reusing an existing lease skips this queue. A requested machine
without a lease can keep its allocation transaction when the slot is
immediately available, the provider and existing organization are
unchanged and the probe took less than one second. This bound keeps
long lock waits out of the new lease's age. A request
that needs to wait first rolls back and returns the connection to the
pool. It repeats authorization and allocation after admission.

## Sizes

Catalog in `runtime/sizes.rs` (server-validated; clients pick an id, never raw
resource values — `metadata.env.RUNTIME_CPU_LIMIT/RUNTIME_MEMORY_LIMIT` are
always overwritten server-side):

| id | specs | credit burn |
|---|---|---|
| `standard` | 2 CPU · 4 GB | 1× provider rate |
| `boost` | 4 CPU · 8 GB | 2× (ceil) |

The size travels `ensure metadata.sizeId` → lease metadata → billing sweep
(`rl.metadata->>'sizeId'`) and → provider env → compose `cpus`/`mem_limit`.
Per-size credits/hour are exposed in `/credits/policy` (`usage.runtimeSizes`).
The frontend preference is per-project (`runtime/runtimeSizePreference.ts`,
localStorage) with a picker in the runtime menu. Studio sends the chosen size
when a message starts the picked machine or someone presses Start in Machines.
A dispatch reconnect after a stop, a preview wake, automations, worker slots and the
Browser panel start at Standard, and requeue recovery keeps the size the machine had.
A machine that is up keeps the size it launched with: an ensure that reuses a live
lease keeps that lease's `sizeId` and limits whatever the request names
(`keep_the_lease_size` in `runtime/ensure.rs`), so billing goes by the size the machine
really has. A start whose credits cover a Standard machine but not the size asked for
is refused (402 `insufficient_credits`) with words that name the size.

## Container hardening

Runtime containers started from the runtime compose files and by
`instafy runtime start` drop the `SYS_PTRACE` and `NET_RAW` capabilities, and
run under an init as PID 1 (`init: true`, `docker run --init`), which reaps the
processes the agent's tools leave behind (git's helpers, the browser's) and
passes the stop's signal on to the runtime agent. The init reaps only a process
whose parent has exited, so the browser's window manager starts none of its own:
its style leaves the screen's background unset, since any background makes fluxbox
start fbsetbg, which it never waits for. The
runtime agent reads `RUNTIME_ACCESS_TOKEN`, `ORIGIN_INTERNAL_TOKEN` and the
launch metadata `RUNTIME_METADATA` into its configuration at startup. It then
clears those and the other launch credentials (`RUNTIME_TOKEN`,
`ORIGIN_ACCESS_TOKEN`) from its environment, so the processes it spawns, git
and Codex hooks included, do not inherit them. The metadata is cleared because
it repeats the launch environment, which can include browser relay (TURN)
credentials.

Model shells also never receive the runtime's internal credentials. These
include controller and proxy secrets such as `PROXY_CREDENTIAL_LEASE_TOKEN` and
`MANAGED_AI_OPENAI_API_KEY`, which can reach a runtime started from a shell that
holds them, and `RUNTIME_METADATA` as a second layer. An MCP server from Codex
configuration that names one of these variables in `env_vars`,
`bearer_token_env_var` or `env_http_headers` has that entry removed. The
per-job `CONTROLLER_ACCESS_TOKEN`, the proxy envelope key `CODEX_API_KEY` and
granted project secrets are still passed through. The exclusion list lives in
`packages/runtime-agent/src/model_environment.rs`.

A granted project secret never takes one of the proxy route's names
(`OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_ENDPOINT`,
`CODEX_CHATGPT_ENDPOINT`, `CODEX_PROXY_CHATGPT_ENDPOINT` and `PROXY_BASE_URL`,
listed in `runtime_contracts::proxy_route`). A job's secrets share the agent's
process environment with the turn's proxy route: the agent sets them before the
turn starts and again at every refresh (`RUNTIME_SECRETS_REFRESH_INTERVAL_SECONDS`,
15 by default), and the turn's guard reads `PROXY_BASE_URL` as it sets the
route. So the agent never sets one of these names from a job's secrets, and the
controller refuses to save or deliver one. The turn's engine, its direct worker
lanes and its commands always get the proxy's addresses and the turn's grant
under these names, and a runtime's own launch `PROXY_BASE_URL` lasts from one
job to the next.

The browser relay variable `INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON` is
excluded from model shells but stays in the agent's environment, because the
origin server reads it per request. Processes the agent starts with its whole
environment, such as Codex hooks and plugin MCP servers, can still see it.

## Tenant leases

`POST /runtime/ensure` with `scope: "tenant"` and a `runtimeId` attaches the
request's project to a runtime whose active lease is `shared`. It launches
nothing and is not billed; the runtime's own project keeps paying for it.

- The caller needs write access to the tenant project and to the runtime's
  own project, and the tenant project's organization must be allowed to use
  the runtime's provider. Access to the runtime's project is checked again
  when the attach locks the runtime. Access to the tenant project is checked
  once, before the attach, as the `exclusive` and `shared` scopes check
  their project.
- Tenant refusals are uniform with each other: a runtime id that does not
  exist, a runtime whose own project is missing or deleted, and a runtime
  whose own project the caller cannot write to all get the same `404`
  (`code: "runtime_not_found"`). This applies to `scope: "tenant"` only. The
  `exclusive` and `shared` scopes and `POST /projects/:id/runtime/request`
  answer a `runtimeId` as before, for example with `403` for a runtime of
  another project.
- Tenant lease metadata keeps only the string fields `source` and `label`,
  whatever the provider. Every other key is dropped, on the first attach and
  on re-attach: `_instafy`-prefixed keys and launch settings such as
  `runtimeFlavor`, `sizeId`, `env` or `runtimeAgentImage` alike. A re-attach
  without metadata under the same shared lease keeps the stored metadata. A
  re-attach after a relaunch creates a new lease that holds only the metadata
  it sends.
- A tenant lease ends with the shared lease it attached under: releasing that
  lease, as a stop does, or failing its launch releases the tenant leases in
  the same transaction. A dispatch reconnect that forces a new lease ends
  tenant attachments too: it stops the runtime and relaunches it under an
  `exclusive` lease, which tenants cannot attach to. A re-attach reuses the
  project's tenant lease only under the runtime's current shared lease; after
  a relaunch it creates a new one. In an existing database, tenant leases
  whose shared lease was released before this rule existed stay unreleased. No
  migration closes them: the attach never reuses them, and no reader treats a
  tenant lease as live.
- The attach leaves the runtime's origin alone. The response's `origin` is
  the host project's origin for its shared lease, as it is, or absent when
  there is none; `originMode`, `originProtocols` and `originMetadata` are
  ignored.
- Launch-generation readers (requeue relaunch, dispatch reconnect, provider
  route rotation, operator hosted hours) ignore tenant leases, and a
  runtime's status shows only its own project's origin.
- A tenant lease registers no runtime. `POST /runtime/register` answers a
  tenant lease's id with the `404` for a lease that does not exist, before
  it locks anything.

## Idle stop (pause/wake lifecycle)

`RUNTIME_IDLE_STOP_SECONDS` (default 1800, 0 disables). A hosted runtime stops
with reason `idle` when ALL durable signals agree, for the whole window: no
leased agent job, no agent_jobs activity for the project, no genuine user
activity in `project_user_activity` (written by the activity endpoint), and
the active lease is older than the window. Studio reports new input once a
minute during continuous editing so it stays inside the default two-minute
[slot reclaim window](#waiting-on-the-runtime-limit). During a run the job
itself protects the space, so Studio keeps the five-minute reporting interval.
The in-memory tracker is deliberately NOT consulted (it is refreshed
by sweep bookkeeping and dies on restart). If `project_user_activity` is not
migrated yet the sweep skips entirely — fail safe, never stop blind.

A periodic stop checks that it still has the selected project, provider and
lease before releasing a hosted runtime. It checks recent activity again,
including attached tenant projects on shared hosts. Requeuing expired work
in one project cannot by itself stop a host serving another project. When
a provider release is already pending, periodic cleanup and slot reclamation
leave it to the original stop and the existing recovery sweep.

Pause semantics: on every idle stop, not only the first one a tab sees, the
frontend marks the project idle-paused (`runtime/idlePauseRegistry.ts`) and
shows the paused notice. The pause gates auto-ensure. Otherwise the
state-driven ensure would relaunch the machine seconds after every pause.
Reading a chat, browsing Machines, tapping the composer and editing a draft
leave the pause in place. Sending a message that needs the machine or
explicitly starting it lifts the pause. A message whose agents all run on
the person's own computer, as Claude Code's turns do, keeps the hosted
machine asleep ([Waiting](Local-Engine-Turns.md#53-waiting)).

## Starting a machine on intent

Opening a space never starts its machine: not at startup, not from the space
switcher, a link or a `?panel=machines` deep link, and not on a reload. Every
time a space becomes the active one the frontend holds its auto-ensure
(`markRestoredAwaitingIntent`, set in the project-change layout effect of
`useHostedRuntimeProjectEffects.ts`). The hold lifts when someone requests
the machine through Send, Start, Reconnect or Try again. A draft can stay
open indefinitely without taking another space's slot. Once the person
presses Send, Studio checks AI access and credits for a turn that needs them
before requesting a machine (`chatSubmitPreflight.ts`).
An automatic start waits until the space's machines have been read, also when the intent came
while the space's access was still being checked, so that it asks for the picked machine
rather than for the space's own one by name. Send, Start, Reconnect and Try again read the list
first and go by what that read got, which the page shows a moment later.
The Machines panel only reads status. One exception remains: the shared
browser dock still asks for a machine itself when it connects without one. In
a space the browser-host policy covers, that request is the space's own machine
through the generic ensure, made only for a press (never for an open restored
on reload), and the browser then opens on that machine (see
[Browser on the space's own machine](Shared-Browser.md#how-studio-opens-it)).
Elsewhere it is a separate browser session runtime, as before.

A space gets one machine however many of these ask at once. On a new space's
first message the Studio's start and the send's dispatch both ask for the
space's machine without naming one. Every ensure that names no runtime finds
or records the space's runtime under a per-space advisory lock
(`pg_advisory_xact_lock`, held until its transaction ends, across replicas),
so the second one waits and finds the first one's record instead of adding
its own. A runtime recorded without a name is the space's own machine, which
the Studio calls "Hosted Runtime", so the Studio's ensure by that name finds
it too and names it. Explicit runtime ids (a Desktop machine, a webdev switch,
a team worker slot) are separate machines, as before. With a hosted machine
picked for the space, the Studio's start names that one, as each message does.
Only the browser dock's request never names a picked browser session: Instafy's
browser opens on the space's own machine.

When a plan requests extra machines for parallel work, the controller
checks that the group has a queued worker eligible for the new machine.
A continuation pinned to a different machine cannot trigger a new slot
unless its routing allows it to spread. A message requiring an exact
machine can never justify an additional slot.
A worker with less than three minutes left on its team clock cannot
trigger an allocation or retry. The lead can still finish its report.
The controller checks demand again after waiting for organization
capacity or releasing a slot. Stopping a plan can prevent later requests.
A launch that has already passed this check may still complete and
incur usage.

A managed worker's group comes from the planner. The controller records
it on the new lease and in a server retry request, outside the settings
a caller can supply. The managed allocator does not receive the group.
Reusing the same lease preserves its group. Recovery of a stopped
worker can carry the binding from that specific generation. Older
managed requests and leases without a binding do not gain one.

When Octo asks for Instafy's browser, Studio never opens the hosted browser
by itself (see [Browser Profiles](Browser-Profiles.md)). It never starts a
machine, never switches the space's own machine to the browser and never
connects to a running browser session on its own: a restart stops whatever
that machine still runs, such as a preview, a dev server or a terminal
session, none of which shows in its status, and the controller does not record
who started a session. The card keeps its button, with the reason, and a press
takes the usual path.

The tab that makes a Stop or Remove holds the space the same way when that
leaves it no live hosted machine, and a Machines-panel takeover holds the
blocker's space, the one whose machine it stops. The hold lifts only when
someone in that tab asks for a machine there with Send, Start, Reconnect
or Try again. It also
stays when the stop answered a 5xx or nothing at all, either of which can
follow a stop the controller committed, and a failed stop lifts it only when
the controller refused the request with a 4xx (see "Cleanup after a failed
release (502)" below).

A platform stop holds every open tab, each time it comes: `idle`,
`credits_exhausted` and `oom_killed` arrive as `runtime.stopped` and hold like
an idle pause, also a later stop of the same machine. A Stop, Remove or
takeover made in another tab or device arrives as `runtime.stopped` too, with
its reason (`user_stop`, `user_remove`, `runtime_limit_takeover` or
`browser_session_runtime_limit_takeover`), its `runtimeId` and
`queuedJobCount`, the work left queued in the space (which includes the turns
the stop requeued). `/runtime/stop` and `/runtime/remove` publish it as soon
as the stop commits, before the provider release, which can take a minute,
and only for a stop that took the runtime out of service: a skipped stop, a
repeat that finds the runtime already stopped, and a refused or rolled-back
request publish nothing. A later stop of a runtime whose provider release is
still pending (a retry, or the runtime agent's own `agent_shutdown`)
quarantines it again and publishes it again under the first stop's reason, and
so does the launch-timeout sweep when it finishes the release of such a stop
(see "Cleanup after a failed release (502)" below). Each tab holds those
reasons like a manual Stop when they leave the space no live hosted machine;
in the tab that pressed Stop or Remove, which already holds the space, the
event keeps the hold that request set, so what the stop's answer says about
the work still shows. A browser session's own recycle of its space's idle
machine (`stopIfIdle` with `runtime_limit_takeover`, see "Stop reasons" below)
is nobody's click and publishes none. A controller from before this event
publishes nothing for these stops. There another tab finds such a stop by the
turn it put back in the queue (the run's `interruption` record, below, while
its `resumeBy` is ahead): every automatic start checks the runs the tab has,
and before it starts a machine it saw go away it reads the space's runs once
(`GET /runs`). Either holds the space like a manual Stop (when the stop leaves
it no live hosted machine). That turn stays queued until a machine takes it
again, so it also outlives a person asking for one: a stop no longer counts
once someone in the tab asks for a machine with Send, Start, Reconnect or Try
again, or once a hosted launch was requested after it. A read that fails or
takes more than 10 seconds finds nothing, and the machine starts as before:
the tab that pressed Stop keeps its own hold, and refusing would leave a
machine that was really lost waiting with nothing to say why. With such a
controller, a stop of a machine with no turn running records no turn, so
another tab where someone already wrote in the chat can still start that
machine again on its next status refresh. Unexpected loss
(`heartbeat_timeout`, `origin.expired` within 20 seconds of a machine this tab
had ready) still recovers straight away, unless the space is held. A machine
that goes away while this tab holds a Stop, Remove or idle pause set since it
last saw a hosted machine come up is that stop: the tab neither starts it
again nor lifts the hold, whether the stop or the loss reaches it first. An
older hold does not count: a machine started from another tab or device after
it, then lost, is recovered as before. Every automatic start reads the holds
once more right before it asks for a machine.

A tab can miss a stop's `runtime.stopped`, for instance while its event
stream reconnects. It then reads the stop only in a later runtime status (the
Machines panel's poll, a refresh on another event), or hears of it only as the
origin expiring a minute later. So every status read checks the machines the
tab saw come up in the space for the `lastStopReason` the status reports (see
"A launch that does not come up" below), before any automatic start, the
loss included, reads the holds. An idle or other platform stop there holds
the space like an idle pause, and so does a reclaim (`runtime_limit_reclaim`)
when the tab has no queued message or open turn there; a person's Stop or a
takeover holds it like their Stop (when it leaves no live hosted machine).
Each stop is read once, the first time a status names it, since the status
keeps naming it until the machine comes up again: no hold is set when a hosted
launch was requested after that stop, when the tab heard the stop's own
`runtime.stopped`, when a hold set since the machine came up already stands
for it, or while a request for a machine is under way. Both holds lift when
someone asks for the machine through Send, Start, Reconnect or Try again.
A Remove counts only when a status read lands during
its release: once released, the removed runtime leaves the status, and its
loss is recovered as before. A controller from before the field reports none,
and every automatic start goes on as before.

Every hosted stop is followed, about a minute later, by `origin.expired` for
the stopped machine's origin. The origin server beats every 20 seconds, and
once its last heartbeat is 60 seconds old, three beats, the origin presence
sweep (every 10 seconds) marks it offline and publishes the expiry, whatever
stopped the machine. One missed or slow beat does not expire a running
machine, and a beat that lands while the sweep is marking it keeps the origin
online. After a stop that expiry is part of the stop, not an unexpected loss,
which is why the recovery above checks the holds first.

## Stop reasons

Sweep stops publish `runtime.stopped` with a `reason`, once the stop is
done. A person's Stop, Remove or takeover publishes it as soon as its
quarantine commits (see "Starting a machine on intent" above).

Before saving a workspace and again before stopping it for a missed heartbeat,
the controller checks that the heartbeat, timeout, runtime state, project,
provider and lease still match the sweep's observation. A change leaves the
decision to a later sweep. A hosted lease must still be active. A release
already in progress stays with its original caller or the cleanup sweep.

For a leased machine the controller accepts an out-of-memory diagnosis only
when the provider confirms the same lease in its reply. An older provider
or one that cannot verify the lease leaves the cause unknown. A timeout then
uses `heartbeat_timeout`.

- `idle` — pause; explained toast; wakes when someone sends work to it.
- `credits_exhausted` — no auto-restart (held like an idle pause); toast
  links to credits. The ensure precheck (402 `insufficient_credits`) prevents
  launching a machine the first billing bucket would kill.
- `oom_killed` — heartbeat timeout whose container the provider post-mortem
  (`/runtime/inspect`, docker `State.OOMKilled`) attributes to the memory
  wall. No auto-restart into the same wall (held like an idle pause); the
  toast offers **Boost** (sets the size preference) or your-own-machine,
  escalating when the project has ≥2 OOM stops in 7 days (`runtime_events`
  query).
- `heartbeat_timeout` — no heartbeat within the configured timeout and no
  confirmed out-of-memory diagnosis.
- `launch_timeout` — the launch never registered within 15 minutes (see "A
  launch that does not come up" below). The Studio handles it like
  `heartbeat_timeout`: a tab that had the space running starts it again. If
  the provider never brings the runtime up, such a tab therefore relaunches
  it about every 15 minutes while it stays open. The sweep's retry of a
  person's stop or a pause for idleness, credits or memory pressure preserves
  the original stop reason (see "Cleanup after a failed release (502)").
- `runtime_limit_reclaim` — the machine was idle and another space in the
  organization was waiting for the hosted runtime slot (see "Waiting on the
  runtime limit" below). The event carries `queuedJobCount`, the work left
  queued in that space (work that landed between the idleness check and the
  stop is requeued); such a space then waits on the limit itself. A studio
  open on the reclaimed space does not relaunch it unless it has work of its
  own there (a queued or running turn, or `queuedJobCount > 0`); otherwise it
  holds the machine like an idle pause until someone requests it again.
  Controllers before this reason was introduced published
  `idle_runtime_limit_reclaim`; the frontend accepts both.

Jobs requeued by any stop are stamped (`payload.requeuedAt`), and so are
turns requeued for a rate limit. A later turn of a message that never started
and still waits for an earlier one is not: it keeps waiting without a stamp
of its own. Stamped jobs expire after
15 minutes **only if the project has no live runtime** — an interrupted run
must not replay days later, but a queued job behind a busy machine is fine.
The stamp is cleared when a job is leased. In a space that is waiting on the
runtime limit (below), the work that wait covers (unpinned, or pinned to the
space's own hosted runtime) is left to its own 30-minute give-up, including
work an idle-slot reclaim requeued. Work in that space pinned to a desktop or
another machine is never retried or given up on by the wait, so it keeps this
15-minute expiry.

A turn a stop cuts off says so on its run. In the requeue's transaction, the
run of each requeued job that was `in_progress` or `awaiting_approval` goes
back to `queued` with `progress_stage` `requeued`, and `runs.metadata` gains
`interruption`: `reason` (the stop's reason, such as `user_stop`, `idle` or
`credits_exhausted`, or `other` when it is not a plain token), `jobId`,
`interruptedAt` (the job's `requeuedAt`) and `resumeBy`, 15 minutes later:
the earliest the expiry may give the turn up, not a deadline, since a space
waiting on the limit or a stop still waiting on its provider release waits
longer. `GET /runs` returns that record after a reload. `/runtime/stop` and
`/runtime/remove` also announce it as soon as the stop commits, before any
provider release and right after a person's stop's `runtime.stopped`, as a
`run.progress` of the stored run stamped with its `updated_at`; other stops
do not, so other viewers see it on their next load of the runs. The
announcement is best effort, a repeated stop announces the same record
again, and a skipped stop announces nothing. It reads the run without locking
it and publishes after the read, and it skips a run a lease has already
resumed. A lease resumes the turn like any queued run (`in_progress`,
`agent:leased`) with a `run.progress` of its own, stamped later, so a viewer
keeps the newer of the two when they cross. `interruption` stays on the run as
history.

The resumed attempt may find its cut-off attempt's work already in its
folder, or run somewhere else: the requeue clears the job's target, so any
runtime of the project that takes untargeted work can lease it. So a write
turn records its folder's `git status` for the job as it begins, in the
checkout's own git directory (which `git status` never lists and no save
publishes), and the job's end removes the record. A turn that lost its lease
keeps it, and a new record removes those older than a week. A lease after the
first (the job's `lease_attempts` above one) that finds the job's record
counts the paths whose status changed since then (by the save's publish
filter) among its turn's files, so a turn that finds the work already done
saves it rather than taking it for a file-modifying request that changed
nothing. What the folder held when the job first began there (the person's
own edits, other turns' unsaved work, the runtime's memory files) is not
counted, and a lease that finds no record counts only what its turn changes.
Those paths count only toward the file-change requirement and the save: the
retry after a transient upstream error and the check for a usable result
weigh what the turn itself produced.

When the expiry gives a turn up, its run fails with `run.completed`
(`outcome` `expired`, `failureCode` `interrupted_run_expired`) and its
conversation gets a controller error message (`kind`
`interrupted_run_expired`, `interruptionReason` the stop's reason). The turns
that still waited for it, had never started and were queued before the stop are
given up with it, each with a `run.completed` and a message of its own: the
later turns of its message, its agent's part of a later message, and what
waited for those. A Claude Code agent's waiting turn stays queued
([Local-engine turns](Local-Engine-Turns.md), 11.22). The
failure of a turn that a person stopped sends nothing that could start the
machine they stopped. A person's stop is a Stop or Remove (`user_stop`,
`user_remove`) or a takeover of the organization's hosted slot from the
Machines panel or a browser session (`runtime_limit_takeover`,
`browser_session_runtime_limit_takeover`). A click sends each of them, with
one exception: a browser session that hits the limit on its own space's
standard hosted machine recycles that machine on its own with
`runtime_limit_takeover`, through a stop that spares a runtime with active
jobs (`stopIfIdle`, `skip_if_active_jobs`). That check counts only live
leases, but the requeue takes every `leased` job of the machine. So the
recycle never cuts off a turn whose lease is live, yet it can requeue a job
queued for that machine and a turn whose lease has expired, which it marks
interrupted; the expiry of either counts as a person's stop. Such a failure
runs no plan checkpoint, and the messages queued in its conversation by the
time of the stop become `failed` in the expiry's transaction, with a reason
their owner sees in the queue. The send queue never sends a failed entry on
its own, so neither the drain nor its recovery sweep picks them up; the owner
can send one now or remove it. A message queued after the stop asks again and
goes out as usual, which can start the machine.

## Recovery of a stalled queue

The sweep checks the 20 most recently updated runtimes outside the
`stopped`, `offline` and `removed` states. It looks for a job targeted at
the runtime that has been queued for over 90 seconds since creation with
no lease attempts. A message requiring that exact machine cannot trigger
recovery on its own. Only then does the sweep count recent registrations. Recovery
requires at least eight registrations in 90 seconds or a hosted runtime
in a serving state with a missing heartbeat or one over 60 seconds old.

Before planning a workspace save and again before stopping, the controller
rechecks the machine, lease and selected job under lock. A changed heartbeat,
a live tenant, a deleted project or a job that moved, was cancelled or is
locked by another writer causes it to defer. A later sweep can select the
machine again. This check does not change how jobs are retried.

## A launch that does not come up

Until a launched runtime registers, it stays `requested` with a `launching`
lease and every ensure reuses that launch, so pressing Start again only waits
on the same launch. Three things end a launch that never comes up:

- An explicit retry. `POST /runtime/ensure` with `replaceStalledLaunch: true`
  (the Studio sends it from the chat's Try again, and from Machines Start on a
  stalled launch) replaces the launch when the runtime is still `requested`,
  was never seen, its lease is still launching, and that lease was requested
  at least 5 minutes ago (`STALLED_LAUNCH_REPLACE_AFTER_SECONDS`, measured by
  the database clock). The old allocation is released through the provider
  (stop reason `launch_retry`) before a new lease launches. If the machine
  registered on that same lease, a job was leased or another retry replaced
  the lease, the stop is skipped. A younger launch, or a request
  without the flag, is reused as before. Ensures the controller starts on its
  own (dispatch reconnect, limit-wait replays, requeue recovery, automations)
  never replace a launch.
- The launch-timeout sweep. After 15 minutes
  (`REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS`) it checks again that the same
  launch is still requested and unseen, before planning a workspace save
  and again before stopping. A request without a lease must still have no
  lease and the same last update. For a stalled lease it stops the launch, files a
  bug report, and publishes `runtime.stopped` with reason `launch_timeout` so
  open tabs refresh at once. Work of the space that waits for a hosted machine
  then [waits as after a failed start](#waiting-on-the-runtime-limit), for
  that machine as it was launched; nothing else would ask for one for it again.
  A person's own computer is never asked for that way.
- A person's own computer that comes back. A message to it while it is off, and
  **Reconnect**, ask for its start too, which nothing can claim: such a computer
  takes no lease. Its own registration ends that start, and its owner gets a new
  token for it meanwhile.

  Work that waited while it was away (stopped, or silent for more than 90
  seconds) starts once it has been back for four minutes. A sleeping Mac wakes
  by itself for up to a minute now and then, sometimes several times in a row,
  and would cut off a turn it began there. Work sent since its return starts at
  once, and so does work sent in the 45 seconds before the controller heard from
  it, as its owner may have opened the lid by then, and everything after its
  owner started it anew, unless it then stays silent for more than 90 seconds,
  as in a long first checkout. In a chat where a message waited, the next one to
  the same agent follows it. A message counts as sent when its person sent it,
  also when the send queue hands it on later. The controller keeps since when
  the computer is back in its runtime's capabilities, as `_instafyBackSinceMs`,
  which no client can set.

  Falling asleep can still cut off a turn that was running when the lid closed,
  or one sent within such a short wake. A message to an AI other than Claude
  Code that was sent in the 90 seconds after the computer fell asleep is put
  back in the queue once the computer is stopped for its silence, and can fail
  15 minutes later.

`GET /projects/:id/runtime/status` reports `launchRequestedAt`, the active
lease's request time, so the Studio can tell how long the current launch has
been coming up without keeping a clock of its own.

A stop's quarantine (see "Cleanup after a failed release (502)" below) leaves
the runtime `requested`, unseen and on the lease it ran on, with that lease's
old `launchRequestedAt`, until the provider release is acknowledged, which can
take a minute or, after a failed release, until a retry. By `status`,
`lastSeenAt` and `launchRequestedAt` alone that is a launch that stalled, so
while it lasts the runtime's status entry also carries `stopRequestedAt`, when
the stop's quarantine committed, and `stopReason`, that stop's reason, such as
`user_stop` or `idle`, or `other` when it is not a plain token. A later stop
of a runtime already quarantined is still that stop and changes neither: the
runtime agent's own `agent_shutdown` once the provider signals the machine,
about 20 seconds into a person's Stop, a person pressing Stop again, or the
launch-timeout sweep's retry. Each records its quarantine under the first
stop's reason and requeues under it. A retry or the sweep releases the machine
and finishes the stop under it; the agent's own stop leaves that to the stop
already releasing it (it answers `release_in_progress`). Both go once the
release is acknowledged (the runtime is then `stopped`) or the next launch
replaces the lease. A launch quarantined after a failed provider call is not a
stop and carries neither, and a controller from before these fields sends
neither.

Those two go with the quarantine, so the entry also names the runtime's newest
stop since it last came up, for as long as it has not come up again:
`lastStopReason`, the same bounded token, and `lastStoppedAt`. While the
quarantine lasts they are `stopReason` and `stopRequestedAt`; after the
release they are the reason and time of the stop's `stopped` record. The
runtime's next registration clears them, and so does a status that reads it
`ready`, `running` or `draining`. They are read from `runtime_events` (the
newest `stopped` record against the newest `registered` one), so a stop older
than the 14-day event retention still counts: `stopped` records are never
pruned. A controller from before these fields sends neither.

The Studio takes such a runtime for a stop when it knows of one newer than
that launch: this tab's own Stop or Remove, a turn a person's stop put back in
the queue (see "Stop reasons"), or the runtime's own `stopRequestedAt` (or,
without a time, `stopReason`) where the status answer carries one for a
person's stop (`user_stop`, `user_remove` or a takeover). Machines then labels
it Stopping, without a spinner, the chat shows no stalled-launch notice for
it, and the automatic starts count it as a machine still in progress, not as
none. A launch requested after that stop is a launch again. The release of
any other stop, also of a machine that crashed or never came up, still reads
as a launch that stalled, so an automatic start or Try again has the
controller retry the release.

## A picked machine that is off

In Machines, people pick a machine for the space, or their own computer for themselves. Agent work
that is pinned to no machine waits for the space's picked machine while that one is up or starting,
and the space's other machines leave it alone. While it is neither, any machine that leases such
work takes it (`runtime/picked_runtime.rs`): after a start that was refused, failed or timed out, or
a person's Stop, nothing but the [limit's own retry](#waiting-on-the-runtime-limit) brings the
picked machine up for it. A person's own computer holds nothing back, as only their own work goes
there.

- A message asks for the picked hosted machine when it finds it off. Until that start is accepted or
  refused, the controller counts the machine as starting, also while a generation that had come up is
  released first, which can take minutes. The release of one that never came up, because its start
  failed or somebody stopped it on the way, holds nothing back: meanwhile other machines take the
  work. Once a start is accepted, the controller publishes `runtime.requested`, so open pages read
  their machines again at once.
- A person's pick stays through all of this, and the next message asks for that machine again, unless
  the failed start left a lease that still reads as a start: then the pick ends, as work would wait
  for that machine until the launch times out. A pick can also be made while the machine is off. Both
  need a machine that a message can start: a hosted one whose provider the controller can call. Any
  other pick ends with the first message that finds its machine missing or not started.
- Ten minutes after a machine stopped, the controller's clean-up takes it off the list, except the
  one picked for the space: the Studio goes on showing that pick. Work that is still pinned to the
  machine by then is let go either way, so that another one can take it. A machine that was started
  after the clean-up read its list is left alone, and a start that names no machine brings back one
  that left the list a moment ago, as it would one that is off.
- While the picked machine is off, a page in a visible tab reads the machine list again and again
  (`resolvePreferredRuntimePoll`), as a start by Machines or by an automation publishes no
  `runtime.requested`. It does so about once a minute for a hosted machine that waits for someone to
  start it, every 15 seconds while another machine stands in, and every five seconds while the machine
  starts and for a person's own computer, which wakes up by itself.
- When the start is refused and other machines take all of the message's work, the notice in the chat
  says so, not that the message waits: "The hosted machine couldn't start, so the sender's computer
  runs this while it's on." or "The hosted machine couldn't start, so this runs on another machine." A
  computer that is asleep, or that only controls its Personal Browser, takes none. The notice's
  `runsOn` (`{"kind": "computer", "ownerUserId": "..."}` or `{"kind": "machine"}`), which the run's
  `runtimeAlert` and the `runtime.unavailable` event carry too, lets the Studio tell the sender in the
  chat that it is their own computer. Studio shows this handoff as a short note asking the sender
  to keep their computer on. The warning and Machines button remain when work still needs a machine.
- The Studio goes by the machine that does the space's work (`resolveEffectiveRuntimeSelection`): the
  Shared Browser's while it is up or starting, else the picked one while that is, else another one
  that is up, a hosted one first, and the Shared Browser's or the picked one again when none is. A
  hosted machine also goes off by itself when it is idle, and the next message starts it. So that the
  page doesn't move to the person's computer and back each time, it goes by that computer only once a
  start was refused: its own request, or one that the controller has on record, which leaves the
  machine `requested` with no launch. Each message still names the picked machine.
- Each machine in the status answer says whether it is up or starting (`isUpOrStarting`), by the rule
  the lease poll goes by (`runtime_is_up_or_starting`). The lease poll also counts a start that a
  message is still asking for; the status answer does not. A person's own computer that is only
  `requested` counts as neither: only that person starts it, and with each start of the Desktop app it
  has a new machine id, so the page goes by the new one.
- The status answer says of the selected machine whether a person picked it (`isPickedByPerson`). A
  computer that connects is selected without that. When the computer a person picked is off, the Studio
  asks whether to use the best available machine instead. It asks nothing about one that had only
  connected. If Studio is waiting for a saved private computer while Desktop restores a workspace,
  it gives the restored worker up to 16 seconds to register before asking. A reported stop or
  failure ends this wait immediately. If Studio is using the private worker that Desktop
  restored, Machines shows the offline choice and the
  current worker separately and skips the prompt. Studio compares the id returned by that restore
  with the effective machine id. A matching name, a Personal Browser worker or a session override
  cannot establish this. The saved choice and the controller’s placement rules stay intact.
- If Personal Browser temporarily takes the place of this computer’s workspace, taking over
  the page or pausing for sign-in lets the workspace restart for the same signed-in user and
  space. The restored worker cannot control the browser. Choose **Let Octo continue** to
  start another browser turn.
- A pick, like a start being asked for, is held in the memory of the controller that took it. It
  ends when that controller restarts, and the clean-up of any other one takes the picked machine off
  the list too.

## An agent's own machine

In Machines, people can pin one of their agents to a machine of the space (**Pin agent**). The
agent's turns run there while that machine is up or starting. While it is off, they go where those of
an unpinned agent go: to the message's own machine or, when it has none, to the space's machines as
above. The pin stays, so the machine gets the agent's turns again once it is back.

- "Off" is a machine that is stopped, offline or removed, one that is being stopped or finishes its
  last work before it quits, and one whose start was refused or failed (`runtime_runs_its_agents` in
  `runtime/picked_runtime.rs`). A message that comes while the machine is starting waits for it. When
  that start times out, the launch-timeout sweep stops the machine and leaves the message to the
  others. When the provider fails it, the clean-up does so about ten minutes later.
- A person's own computer that is off does not count as starting, even after a message or Reconnect
  asked for it: only that person starts it.
- An agent whose hosted machine has gone to sleep may run on its person's own computer, like any
  other agent of theirs that isn't on Instafy AI.
- Nothing starts a machine for the agents that are pinned to it. A hosted machine that went off when
  it was idle comes back with a message of the space, or with Start in Machines while it is still
  listed there.
- A computer gets a new machine id with each start of the Desktop app, so a pin to one lasts until the
  app's next start.
- Each machine in the status answer says whether its agents run there (`runsItsAgents`), and the
  Studio goes by that: Machines lists a pinned agent under the machine that runs its turns, with the
  reason in the chip's title, and the chat's people list and the agent's card name that machine. For
  an agent on Instafy AI while a person's own computer is selected because it connected, that is the
  space's hosted machine. When the person picked their computer in Machines, such a turn is refused
  while that computer is up ([Credits and Billing](Credits-Billing.md#credits-only-managed-ai)); the
  status answer does not say who picked a machine, so the Studio names the hosted machine then too.
  The card shows the last load the machine it names reported while that machine is online or idle,
  and none while it is off or starts.
- A Claude Code agent's turns go by their own rule, whatever it is pinned to
  ([Local-engine turns](Local-Engine-Turns.md)).

## Waiting on the runtime limit

When every hosted runtime an organization may run is in use, an ensure for
another runtime is refused with 402 `runtime_limit_reached`. The runtime
holding the slot can be in another space or in the same one: a space's
standard runtime can hold the slot its Webdev runtime needs. When the
organization is at its limit, the controller checks its other spaces for a
settled machine on an exclusive lease with no queued or active work and no
user or job activity within `RUNTIME_LIMIT_RECLAIM_IDLE_SECONDS` (default
120, 0 disables). Shared machines stay up because another tenant can be
working even when the owner is idle. Among eligible machines the controller
tries the least recently updated one. Before stopping it, the controller
checks that the team has enough credits to start the requested size. If
credits fall short, the idle machine stays up and the request gets 402
`insufficient_credits`. The controller stops at most one machine per request
and checks the same lease is still active before stopping it. If that
frees a slot, allocation retries for the waiting space, including a fresh
credit check because the balance may have changed during release (stop reason
`runtime_limit_reclaim`). That reclaim only runs inside an
ensure. Clients wait for another request for the machine, so the controller
retries for them (`runtime/limit_waits.rs`):

- Every limit refusal of a real ensure (the studio's, the dispatch reconnect,
  requeue recovery, automations) is recorded in `hosted_runtime_limit_waits`,
  one row per space, with the refused request. A user's own request (which
  carries the machine size) is never replaced by a server-initiated one.
- So is a start that was accepted and never came up, once the launch-timeout
  sweep has stopped it, as a failed start (`provider_launch_failed`), with
  that machine's own launch as the request. A retry that is accepted ends the
  wait, and a start that never comes up again begins a new one, so work that
  has waited for 30 minutes by then fails at once with the reason below
  (`wait_again_after_a_start_that_never_came_up`). That counts from when it was
  queued, or from when a stop put it back, but not the launch timeout's own
  stop, which stamps the work it puts back at every timeout. A turn that a
  machine had taken before ran, so it fails as interrupted
  (`interrupted_run_expired`), not as a message that didn't start.
- A sweep on every controller (every 10 s) replays the refused request through
  the ordinary ensure path for spaces that still have queued agent work a
  hosted machine would run (unpinned, or pinned to the space's own hosted
  runtime) and no live runtime that would run it (see the last two points). The
  organization limit, the credit precheck and the reclaim apply unchanged, so
  it never launches a machine a user's own ensure could not.
- Before a retry reclaims a slot or allocates a lease, the controller checks
  that it still owns the unexpired claim for the same organization and
  request, and that at least one queued job still needs the machine. It
  checks again after a successful release. It skips locked rows and leaves
  the wait for another tick if no eligible job is available. The locks end
  before any provider call. Work can still change after allocation commits.
  If a user starts a machine while a retry waits for admission, the retry
  checks its claim and outstanding demand before reusing the lease. A stale
  retry leaves the user's idle timeout, browser settings and origin intact.
  A user can still update settings on a running machine.
- A job that has lost its AI connection, missed its one-minute grant
  deadline or already used its single lease cannot trigger a retry. The
  controller checks when claiming a wait and again at admission, including
  after reclaim. A release already in progress can still finish. If other
  work gets a launch refusal, these jobs keep their own failure reasons
  from idle cleanup. The 30-minute give-up still applies if it runs first.
- A retry checks the machine selected by the request, including a request
  by name. A job pinned to a different hosted machine only counts toward
  starting this one if it allows spread. Unless pinned here, a spread
  worker with a group also needs its parent or a slot for that group.
  Shared and Personal Browser turns still require the exact machine.
  If only other machines have work, the controller checks again after
  30 seconds without counting a provider failure. When work holds
  device grants, its wait stays due behind
  earlier requests because those turns have only a minute to start. A
  locked matching job also stays due. Cleanup can free an ordinary pin
  after its machine has been off for ten minutes. A new launch may then
  need a cold start. A matching job that arrives during the delay can
  wait for the next due sweep. A successful launch still ends the
  project wait, including when some jobs need another machine.
- Retries back off per space: 30 s after the refusal, then 60 s, 120 s,
  240 s and every 5 minutes. At most 5 spaces are handled per tick per
  controller, each at most once, and each retry is one ensure bounded by the
  provider call deadlines below. Spaces holding a job past the give-up window
  are claimed before plain retries, so a give-up never waits behind slow
  launches, and within a tick an organization's next space goes after every
  other organization's first.
- Replicas share the table: a sweep claims one due row at a time, right
  before handling it, with `for update skip locked` and a 20-minute claim
  lease, so a space is retried by one controller at a time and a claim
  abandoned by a dead controller expires. The lease's expiry is also the
  claim's token: releasing, finishing or backing off a wait only applies
  while the row still carries it, so a controller whose claim lapsed cannot
  undo the claim another controller took since.
- The organization limit itself is one decision at a time: an ensure takes a
  per-organization advisory lock (`pg_advisory_xact_lock`) around counting
  the organization's active hosted runtimes and inserting its lease, so two
  replicas launching for two spaces at once cannot both take the last slot.
  The lock lasts only for that database transaction; it is released before a
  reclaim stops another machine and is never held across a provider call.
  Before stopping the machine, the controller checks the lease again,
  even without an origin to flush. It checks for new workspace leases
  and repeats the activity check using the original idle cutoff. This
  catches a ping that committed late. A newly queued Shared Browser
  turn or a message placed on that exact machine also keeps it running.
  Ordinary work arriving after selection can still move back to the queue.
  An explicit Stop still disconnects the browser.
- A launch refused for a reason waiting cannot fix (credits, access, a deleted
  space, a provider this controller no longer offers) fails the affected
  work at once through the same path as the give-up below (failed run,
  conversation message, refund of an unused managed-AI reserve). Once a
  retry selects a machine, its refusal leaves work pinned exclusively to
  another machine queued. That work keeps the wait and the usual deadline.
  The conversation gets the refusal's own message only when it is one the
  studio already shows people (out of credits); any other refusal's text is
  operator detail, so it gets a plain "Instafy couldn't start a hosted machine
  for this space" reason and the refusal goes to the controller log. A
  recorded request that cannot be replayed at all fails its work the same
  way. Before failing jobs the controller checks that the same organization,
  machine request and unexpired claim still apply. It checks again before
  failing a lead queued by the last workers of a multi-agent plan. A changed
  request keeps its queued work and the space's backoff, with at least the
  usual first retry delay from the latest refusal. A job that only a live
  desktop can take right now keeps its wait in case that desktop goes to
  sleep. Conflicts, throttling and 5xx keep backing off until the applicable
  retry limit.
- Work that has waited on the limit for 30 minutes fails with a reason in
  the conversation ("all hosted machines for this team stayed in use for 30
  minutes...") and a Try again, its run fails, and the managed-AI reserve of
  a job no runtime ever leased is refunded, so a message that never ran costs
  nothing (a job that was leased may have called the model, so its charge
  stands, as for any expired requeued job). The clock
  starts when the job was queued (or requeued by a stop), or when the space
  began waiting, whichever is later: a job that sat behind its own busy
  machine gets the full window once it is refused a new one. The studio's
  waiting copy promises this bound. It shows for the page's own refused
  request and for the refusal dispatch records on a waiting message
  (`runtimeAlert`, read by `runtimeLimitWait.ts`), so a reloaded page says it
  too, and so does one that asked for no machine because the person's own
  computer is up. Queued follow-ups in that conversation
  are then dispatched as after any finished turn, and when the failed job was
  the last live worker of a multi-agent plan, the plan's lead checkpoint runs
  first, once per plan, as for a canceled worker.
- The wait ends when the space has a live hosted runtime (an unreleased lease
  or a heartbeat from the last 90 seconds), or when all of the waiting work
  has other live machines that would lease it. The `requested` row dispatch
  leaves behind does not count, and neither does a generation quarantined as
  `cleanup_pending`. The sweep cannot see which machine is picked for the
  space and need not: that one only keeps work from the others while it is a
  live runtime itself (see [above](#a-picked-machine-that-is-off)). A wait
  with no queued work is dropped once it has been quiet (no refusal and no
  retry) for 30 minutes; a refusal after that starts a new wait.
- A private computer never ends the wait. It only holds it up: the work that it
  would lease is neither retried nor given up on. That is its owner's own work
  that is pinned to no machine, on their own AI key or a terminal command. A
  platform AI job, work of somebody else and work pinned to the hosted runtime
  wait on as if the computer weren't there. It counts only with a heartbeat
  from the last 90 seconds, and one that only controls its Personal Browser
  never does. When it goes to sleep before it has taken the work, the wait
  starts over: the launch is asked for again at once, and the work has the full
  30 minutes. Only when other work in the space has been waiting for a hosted
  machine meanwhile does the wait go on as it was, with what is left of its 30
  minutes.

The table ships in migration `20260924120000_hosted_runtime_limit_waits.sql`.
A controller running before it is applied logs one warning and does not
retry; nothing else changes.

## Provider call deadlines

Every call the controller makes to a runtime provider has an overall deadline
that covers auth-token fallback retries and reading the response. A deadline
only stops the controller from waiting; it never cancels work the provider
already accepted. The bounds are code constants in `runtime/provider.rs` and
`runtime/ensure.rs`, not configuration:

| Call | Used by | Deadline | When it expires |
|---|---|---|---|
| `POST /runtime/ensure` | launch | 120 s | Handled like any provider error: the new lease is quarantined as `cleanup_pending`, then a compensating release (up to 15 min) runs outside the database fence. |
| `POST /runtime/release` | stop, remove, the idle, credit, heartbeat and launch-timeout sweeps, idle-slot reclaim, the dev-only offline endpoint | 180 s | The stop fails with 502 (a sweep logs it and moves on) and the generation stays quarantined (see below). The dev-only offline endpoint only logs it. |
| `POST /runtime/inspect` | OOM post-mortem in the heartbeat-timeout sweep | 15 s | The attribution is unknown and the stop proceeds as `heartbeat_timeout`. |
| `POST /runtime/census` | the pool-retirement drain's census | 30 s | The census marks the provider as not answering (`complete: false`); a drain must then hold the node. |
| `POST /runtime/origin` | a stop's pre-stop flush, to find the runtime's origin on its node | 10 s | The flush mints nothing and reports `no_writer` (`origin_not_attested`); the stop goes on. |

An idle-slot reclaim (stopping an organization's idle machine so a waiting
space can launch) runs while that launch holds the controller's single
provider-launch slot, so the tunnel-broker revoke after its release is bounded
as well: after 15 s the controller stops waiting, and the stopped runtime's
tunnel grants stay active until they expire, the same outcome as a broker
error.

No provider call holds a pooled database connection or an open transaction
while it waits, with one deliberate exception: a launch keeps one
runtime, lease and project row guard across `/runtime/ensure`, so a stop or a
project deletion cannot overtake it. At most one such guard exists per
controller process; other launches queue for it outside the pool.

### Cleanup after a failed release (502)

A stop is two-phase. It first commits a quarantine: the lease becomes
`cleanup_pending`, the runtime returns to `requested` with its endpoint and
heartbeat cleared, jobs on it are requeued or failed, and a
`provider_release_cleanup_pending` event is recorded with the stop's `source`
(for example `idle_stop` or `ensure_stale_generation`) and `reason`. Only then
does it ask the provider to release. If the release fails or passes its 180 s
deadline, the stop answers **502** ("runtime provider cleanup is still pending;
retry the stop") and the quarantine stays in place:

- New ensures for that runtime fail closed with 409 ("runtime cleanup is still
  pending; retry after the provider release completes") and late registrations
  are refused, so no second machine starts under the same generation.
- Retrying the stop sends the release again for the same lease. The idle and
  active-job preconditions are not re-checked; they held before the quarantine.
- Cleanup is also retried without a caller: the next ensure for that runtime
  retries the quarantined release before launching, and the launch-timeout
  sweep retries quarantined runtimes whose lease was requested more than 15
  minutes ago and quarantined more than 4 minutes ago (the release's 180 s
  deadline and a minute to finalize, `QUARANTINE_RELEASE_GRACE_SECONDS`). The
  quarantine's own age (the lease's last change) matters because a stop of a
  machine that ran for hours leaves it `requested` on an old lease, and the
  sweep would otherwise stop it again as a `launch_timeout` while the stop's
  own release still runs. The wait is sized to the release, not to a launch,
  because the quarantined runtime still counts toward the organization's
  hosted limit, so another space waiting on that limit waits on the retry
  too. If another stop changes the runtime after selection, the sweep
  defers to a fresh observation. Retrying an existing quarantine leaves its
  original grace period unchanged.
- When the quarantine it retries is a person's stop (`user_stop`,
  `user_remove`, `runtime_limit_takeover` or
  `browser_session_runtime_limit_takeover` recorded on the lease's first
  `provider_release_cleanup_pending`), the sweep finishes that stop and
  publishes `runtime.stopped` with its reason and `queuedJobCount`.
  It also preserves `idle`, `credits_exhausted` and `oom_killed` pauses,
  including the recent OOM count for a memory stop. None of these stops
  creates a launch wait or a launch-timeout bug report.
- When the first cleanup event for that exclusive hosted lease records
  `runtime_limit_reclaim` as both its source and reason, the sweep finishes
  the idle-slot reclaim after the provider confirms release. It reports the
  current count of eligible jobs in the space and records a limit wait if
  work remains. The reclaim does not count as a failed launch or expire a
  prompt. Other quarantines it retries end as `launch_timeout`. The sweep
  checks the lease generation, cleanup state and grace period again under lock.
- Once the provider acknowledges a release, the stop finalizes: the lease is
  `released`, the runtime `stopped`, and a `provider_release_acknowledged`
  event is recorded.

The provider serializes ensure and release per runtime, so a retried release
queues behind any release or late launch still running there. Two stops of the
same lease can therefore both be acknowledged, and they race to finalize it:
whichever locks the runtime first finalizes the lease, and the other gets a
409 ("runtime lease generation is no longer current"). When the 409 goes
to an ensure's stale-generation cleanup, for example one queued behind an idle
stop still waiting on its own release, the ensure takes it to mean the
generation is gone and launches the next lease, unless the other stop removed
the runtime. A prompt sent while an idle stop is releasing the machine
therefore starts it again without a "Workspace startup failed" alert, at the
standard size as after any idle stop. The cleanup stops only the lease its
probe found, so a lease that another ensure launched meanwhile is reused, not
released.

A credit stop can finish a release that an idle-slot reclaim began. It keeps
the provider retry so an unsuccessful first call cannot strand the slot. If
the controller confirms the original reclaim and acknowledgement for that
exclusive hosted lease, the winning credit stop reports the reclaim and
records any queued work as waiting. If the waiting start receives a 409 or
502 after that release was confirmed, it can check the limit and credits
again. It cannot reclaim a second machine. A stop reason alone cannot
trigger this handoff.

The Studio reads both of these answers to a person's Stop, the 502
`provider_cleanup_pending` and the 409 "runtime lease generation is no longer
current", as a stop that took effect: the quarantine was committed, so the
machine is fenced off and its running turn is back in the queue. Machines >
Stop reports the stop as requested, a Machines-panel takeover goes on to ask
for the waiting space's machine, and both keep the stopped space held (see
"Starting a machine on intent"). Remove still shows the error, because the
runtime stays listed until a removal finishes, but keeps the hold as well. Any
other 5xx answer, or none at all (a network failure, or a proxy or browser
timeout during the release), shows the error and keeps the hold too: the
controller may have committed the stop first, and the run record then shows
the requeued turn (the live announcement and a person's `runtime.stopped`
went out when the stop committed). Only a 4xx refusal, such as 409
"provider-managed runtime is missing its active lease generation", 403 or 404,
lifts the hold, since the machine is as it was.

## Deleting a space

`DELETE /projects/:id` answers once the space is marked deleted and its work
is canceled. Its machines are stopped after that, in the background, since a
hosted release can take minutes:

- The space's workspace leases are released, and so are its tenant leases
  on other spaces' machines, which keep running for their own space.
- Every runtime of the space that holds a lease generation, or still runs
  without one, is stopped with reason `space_deleted`, one at a time. A
  hosted machine goes through the usual quarantine, provider release and
  finalization; a Desktop or self-hosted runtime is stopped in the database
  only. Nothing is flushed first: nobody can open the space again, and its
  origin cannot get `git.write` for it. After each stop, work its quarantine
  requeued, or that reached the space after the delete, is canceled. A
  runtime a provider release may still be running for, from a person's Stop
  or a repeated delete, is left to that release.
- Every tunnel grant the space still has is revoked, whatever runtime it was
  issued for, if any.

No `runtime.stopped` is published for these stops. A tab would read an
unknown reason as an unexpected stop and start the machine again; the
space's deletion is what tells open tabs. Once the delete commits, each user
who could see the space gets one `project.access_changed` with reason
`space_deleted` and the space's id on every open stream, whatever space it
is on (see the controller's
[invalidation signals](../packages/runtime-controller/README.md)).

From the delete on, a machine of the space is refused with code
`space_deleted`, whether it was stopped yet or not: `410 Gone` for
registration (and an agent login that raced the delete), lease polls, every
other general agent call, its origin's runtime capabilities and its tunnel
requests and status reports, and `409 Conflict` for a heartbeat and every
call about one of its jobs (its messages, its active-turn inputs and its
secrets), so the agent ends the turn it is running at the first refused
call. Its own `/runtime/stop` and that stop's release retries, a revoke of
its own tunnel, and the receipt of a planning job the controller already
ended still get through. The tunnel broker's credit hook refuses the space
without charging it. Its hosted machines are not billed and do not count
against the organization's hosted runtime limit while they wait to be
released; the platform-wide cap still counts them.

The controller's origin proxy answers `404` for the space, so an origin
access token minted before the delete reads nothing more through it, even
for a hosted gateway origin, whose gateway checks only the token. A git
token already minted for Git Edge stays valid until it expires, bounded by
its TTL, since Git Edge checks only the token's claims.

The agent takes a `410` with code `space_deleted` on its registration or a
lease poll as final. It takes its origin offline, stops its tunnel and
leases nothing more, and it neither stops the runtime again nor uploads a
browser profile. A Desktop, CLI or other self-hosted agent then exits with
status `3`. Desktop takes that status for the deletion it is, not a
failure: it proves the process tree gone without stopping the runtime in
the controller again, shows a quiet "This space was deleted" notification,
and starts no runtime for the space again in that session. An agent that
a provider launched for a lease (`RUNTIME_LEASE_ID` is set) stays up idle
instead, since a hosted container that exits is only restarted; the
provider release removes the machine. One that a self-hosted provider
service launched is not released by the controller either, so it idles
until its operator stops it.

A Desktop that quits after the delete fences its runtime first (`POST
/projects/:id/runtime/:runtimeId/drain`). For a deleted space the
runtime's owner gets the usual `draining` answer with `activeJobCount: 0`,
since nothing the runtime still runs can reach the controller, and the
stopped runtime is not written. A resume answers `410 space_deleted`, and
anyone else gets the `404` of a deleted space.

The idle sweep finishes what that task did not, for example after a
controller restart or a failed load, a failed release, a tunnel revoke the
broker refused, or a dispatch that committed work into the space after the
task's last cancel. For spaces deleted more than 30 seconds ago, each tick
takes:

- up to five runtimes that still hold a lease generation;
- the Desktop and self-hosted runtimes that still run without one, stopped
  in the database only;
- up to five spaces with live tunnel grants, which it revokes until they
  expire;
- up to five spaces with work left (queued or leased jobs, open runs,
  queued messages or active automations), which it cancels as the delete
  does.

While a stop or a failed launch quarantined any runtime of the space within
the last `QUARANTINE_RELEASE_GRACE_SECONDS`, it leaves the space's runtimes
to the release that may still run. The launch-timeout and idle sweeps leave
deleted spaces' runtimes to this step, which runs last in the tick, and so
does the heartbeat-timeout sweep for those that hold a lease generation. A
repeated service-role `DELETE` answers 204 and runs the background stop
again. A delete that Postgres ends in a deadlock with another writer of the
space's jobs runs once more.

## Deleting a team

A team's spaces go with the team's row through foreign keys that cascade,
and with them their runtimes, leases, tunnel grants and origin instances. So
`DELETE /orgs/:id` releases the team's machines before it deletes that row.
It runs in phases, in a task of its own, so a client that goes away does not
stop the delete between two of them:

1. The team's live Stripe subscription is canceled first, with no database
   connection held while Stripe answers. A cancellation that cannot be
   confirmed refuses the delete, and nothing is deleted.
2. One transaction reads who could see the team and each of its spaces,
   marks every space deleted and cancels its work, as a space delete does.
   Once it commits, each space it marked deleted is announced with
   `space_deleted`, as for a space delete, so open tabs drop the spaces even
   if a later phase is refused.
3. Holding no connection, every runtime of the team's spaces is stopped one
   at a time through the deleted-space stop described above. That includes
   the runtimes of spaces deleted on their own before.
4. A second transaction deletes the team, but only while no runtime of its
   spaces still holds a lease generation and no space was added meanwhile. A
   hosted machine's provider release is keyed by its lease generation, and
   only a confirmed release clears it. Each user who could see the team or
   one of its spaces then gets one `project.access_changed` with reason
   `team_deleted` and the team's id.

When step 4 finds a machine still held, for example because its provider
release failed, or a space that is not deleted, the delete answers
`409 Conflict` with code `team_delete_incomplete`. The team stays, with its
spaces deleted, and repeating the delete finishes it. A runtime whose
release failed is left to that release for
`QUARANTINE_RELEASE_GRACE_SECONDS` (four minutes), so a repeat in that window
answers 409 again. Meanwhile the idle sweep's deleted-space step retries the
release on its own. The request waits for the releases, up to the provider
release timeout for each hosted machine, and a client that gives up sooner
does not stop them. A repeated service-role `DELETE` of a team that is
already gone answers 204, and a user's answers 404.

## Caches

`/workspace/.cache` is a per-project host mount
(`<codex-root>/../workspace-caches/<project_id>`) surviving re-provision;
compose points `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `PIP_CACHE_DIR`,
`UV_CACHE_DIR`, `npm_config_cache` at it, so toolchains and registries survive
pauses. The provider service checks caches at startup and every six hours
with a retention period of `RUNTIME_CACHE_TTL_DAYS` (default 30, 0 disables).
It skips the walk when the project cache directory or its regular
`.instafy-ensure-stamp` file was modified within that period. Otherwise it
checks up to 200,000 entries before rechecking the directory and stamp.
A missing stamp still permits a full scan for older installations. The
provider follows a directory link only after resolving it inside that
project's cache. An outside or broken link, a missing metadata result or
an incomplete scan keeps the cache. Internal file links retain their own
modification times for the age check.

A matching running container can be reused without refreshing the stamp.
Timestamps alone cannot prove a cache is unused. Verify active mounts before
replacing the provider or changing its cache root. Real per-org disk quotas
remain future work.

## Workspace durability

Hosted workspaces are meant to be **git-canonical working copies**, not primary
storage: the durable copy is the bare repo on persistent git-shard storage plus
encrypted offsite backups. That holds only when the runtime has a git remote,
which needs both of these:

- The controller has `GIT_REMOTE_BASE_URL` set. It then adds
  `ORIGIN_GIT_REMOTE_URL=<base>/<project>.git` to each runtime's launch
  metadata. Without it the controller logs an error at startup and keeps
  serving.
- The provider's compose file forwards `ORIGIN_GIT_REMOTE_URL` into the runtime
  container. `docker/docker-compose.runtime.provider.yml` does, and
  `scripts/check-self-host-compose.test.mjs` fails when that file drops a
  launch variable the allocator allowlists, except the two documented WebRTC
  variables (`INSTAFY_BROWSER_WEBRTC_SENDER_URL` and
  `INSTAFY_BROWSER_WEBRTC_BIND`) that are not forwarded yet.

If either is missing, the runtime writes files only to the node's disk
(`RUNTIME_REPO_HOST`, which the Docker allocator sets to
`DOCKER_REPO_HOST/<project>`). Each save after a turn is recorded as failed
(`gitSyncStatus: "failed"`, "git remote is not configured for this project"),
and the files are lost when the node is replaced, for example by a blue-green
controller replacement.

With a remote, the origin server's `ensure_git_checkout` clones from it on
runtime start, so a fresh node restores each working tree and a replacement
loses only work that never reached the remote:

- Before each turn the runtime agent brings its checkout up to date: under a
  workspace lease it calls its own origin's `POST /git/sync {"mode":"refresh"}`,
  which pushes parked recovery refs, publishes commits a previous turn left on
  the local branch and moves the checkout to `main`. This runs before the
  project memory scaffold is written, so scaffold copies of files `main`
  already has cannot block the move. In a Desktop folder the copies from the
  turn before can: when the folder could not move, the runtime puts the saved
  versions of its own copies back and tries once more, and the scaffold then
  writes the copies again. A run that cannot get a lease (a
  read-only run, or someone else holds it) refreshes read-only instead: the
  origin fetches with its own `git.read` credential and moves the checkout
  only when it holds nothing unpublished. The outcome is recorded on the turn
  as an `origin/refresh` artifact; a failure never fails the turn. When the
  controller refuses the job the lease outright (403: the job may not write
  the space), its save at the end would be refused too, so a turn that must
  write files (a hand-back, or a turn whose route or sender requires file
  changes) ends before its model starts the work (a routing step, when the
  turn takes one, has only decided that it must write), with "Octo can't
  save changes in this space right now, so it didn't start making them." and
  that record (`turn_that_cannot_save`). Any other turn goes on read-only,
  and a lease someone else holds is no refusal.
- The files the runtime bundles (`INSTAFY.md`, `AGENTS.md`, `CLAUDE.md`,
  `AGENTS.py` and the `.agents/skills/instafy-*` skills in
  `packages/runtime-agent/assets/instafy`) reach `main` through the
  controller's project memory bootstrap
  (`POST /projects/:project_id/memory/bootstrap`, which Studio calls when it
  opens a space). It writes a missing file, and replaces one only while it
  still holds exactly what the bootstrap last wrote, so a team's edit stays.
  Once the checkout holds history beyond the seed commit, the runtime's
  scaffold writes none of these files: its copies would stay in the folder
  as unsaved work, which each rolling save keeps on the folder's slot and
  Studio lists under Unsaved work once the runtime stops. A seed repository
  is still scaffolded and committed by the runtime, and a Desktop folder or
  a runtime without a canonical remote keeps the runtime's scaffold. A
  canonical space gets a changed bundled file the next time someone opens it
  in Studio.
- After a model turn the agent saves the files the model reported plus every
  file whose `git status` changed during the turn, minus paths that are never
  published. A client's `autoSyncAfterApply: false` is ignored: every turn
  saves (only the runtime-wide `RUNTIME_GIT_SYNC_AFTER_APPLY=0` turns saving
  off). Multi-agent write-scoped workers save their files through the same
  checkpoint.
- `/skills import`, with or without `--start`, and `/skills update` push the
  skill files they installed through the same checkpoint. [Git Service](Git-Service.md#embedded-repositories-and-protected-checkpoints)
  lists the import cases it does not save.
- Paths a save leaves out are reported per file: the `origin/apply` artifact
  carries `conflictedPaths`, `rejectedPaths` (each with a `reason`:
  `ignored`, `secret`, `excluded`, `too_large`, ...), `recoveryRef` and
  `gitSyncStatus: "partial"`, and the turn's reply ends with one
  `Not saved: <paths> (kept at <ref>)` sentence per group. `instafy git sync`
  prints the same lines and exits 1.
- A local-engine turn ([Local-engine turns](Local-Engine-Turns.md)) runs on
  its sender's own computer and saves through the same checkpoint, only when
  Claude Code finished it without an error: what changed in the folder's
  `git status` during the turn, minus paths that are never published. Its
  save also leaves out every path with a `.claude` segment, every
  `CLAUDE.local.md` and the `.mcp.json` at the folder's root (names compared
  as a Mac's folder compares them, ignoring letter case, beyond ASCII too),
  Claude Code's own files, which once saved would carry hooks or MCP servers
  onto teammates' computers, and every changed file whose name or content
  holds what looks like a Claude key or token (`sk-ant-` in any letter case,
  with no letter or digit just before it, followed by at least 20 letters,
  digits, `_` or `-`; a bare mention of the prefix still saves) or whose
  content could not be read to check. Those files stay in the folder, and a
  note of the turn names each one, a key in a name replaced, under the reply
  instead of in it, for example
  `Not saved: .claude/settings.json (Claude Code's own files stay on this computer)`.
  A stopped turn's report leaves the same files out, and only these turns'
  saves apply this filter. A turn that failed saves nothing and leaves its
  changes in the folder. When the save of a finished turn fails, nothing is
  failed: its reply still shows, with the note "Claude Code's changes stayed
  on this computer and weren't saved to the space." under it, and its files
  card lists nothing. A folder with neither `.instafy/.git` nor a `.git` of
  its own takes no such turn: nothing there could say what a turn changed,
  so the turn ends before Claude Code starts.
- A save publishes by merging: the checkout's commits reach `main` unchanged,
  as a fast-forward or under one merge commit on the current tip. Files that
  `main` changed too keep `main`'s copy, and the agent's copy goes to a
  recovery ref (`refs/instafy/recovery/<origin id>/<name>`); work that cannot
  be pushed at all goes to one as well. See
  [the origin server](../packages/origin-http-server/README.md#publishing-workspace-runtimes-and-desktop).
- **A stop never publishes dirty files.** Before the controller stops a
  provider-managed runtime (credit stop, a user's Stop or removal, ensure
  replacement, the sweeps), and before it fences the runtime,
  it calls the hosted origin's `POST /git/flush` and waits at most 25 seconds.
  The flush first stores everything on local recovery refs, with no network
  call: finished local commits that are not on `main` as `unpublished`, and
  files no turn saved as `unsaved`. When a job is running on the runtime, or
  was cancelled in the last minute, the request says `turnActive`, and that
  turn's local commits go to the `unsaved` ref with its files and leave the
  branch instead of reaching `main`. Then, best effort and within its time,
  it publishes the finished commits by merge (which retires their local
  copy) and pushes the refs; every fetch, push and connection attempt stops
  at the end of its 18-second budget (a git command still running then gets
  SIGTERM, so it removes its lock files, and SIGKILL two seconds later). Until
  the next refresh, the origin refuses further saves with 503
  `workspace_stopping` (the runtime agent says the workspace is stopping, not
  that a save conflicted), so a checkpoint racing the stop cannot put the
  parked work on `main` as well. When the stop does not happen after all (it
  is skipped after the flush, or refused before its quarantine), the
  controller lifts that fence with the flush's own credential
  (`POST /git/flush/resume`); the fence also lapses on its own after ten
  minutes, so a controller that died mid-stop never blocks saves for good.
  The origin gets `git.write` with one of two short-lived credentials; the
  runtime's machine token still cannot mint `git.write`:
  - the holder of the project's active workspace lease (bound to this
    runtime or to none) gets a 60-second `fs.write` token;
  - when nobody holds such a lease (an idle stop, or a lease bound to
    another runtime, as after a pool cutover) and the controller stops the
    runtime on its own (its sweeps, idle-slot reclaim, stale-generation
    cleanup and the pool-retirement drain, never a stop a user or a runtime
    asked for), the space owner gets a 30-second save-only permission (scope
    `workspace.flush`). It is bound to the project, the runtime, its lease
    generation and its origin, opens `/git/flush` (and its resume) and
    nothing else, and takes no workspace lease, so someone who opens the
    space during the flush gets their own lease as usual. The controller
    exchanges it for `git.write` only while that generation is still active
    (not yet quarantined), its origin online, and the subject still the owner
    with write access; the git token never outlives it. Commits stay
    authored by the origin. Each exchange is logged with the project, runtime
    and origin, never a token.
  Either credential goes only to the runtime's own origin, at the address
  the runtime's provider gives for that exact lease generation on its node
  (`POST /runtime/origin`; the Docker provider answers the origin's
  published port on the node's host gateway, `http://host.docker.internal:<port>`,
  and only when the controller its runtimes call is on the same node:
  `CONTROLLER_BASE_URL` (or `PROXY_CONTROLLER_BASE_URL` when that is unset)
  unset, or naming `host.docker.internal`, `localhost` or a loopback address), and only when that address is on the node or its
  private network. The endpoint the runtime registered itself, with its
  machine token, is never used: a hosted runtime's is a public tunnel host,
  and any runtime could name any address. When the provider places no origin of that generation
  on the node, the stop mints nothing and reports `no_writer` with the
  reason `origin_not_attested`; so does every stop through a Docker provider
  whose runtimes call a controller on another machine.
  Otherwise (no owner, or a requested stop with no lease holder) the
  controller mints nothing and does not call the origin (`no_writer`), and
  the runtime's own shutdown flush keeps the work locally. The origin's
  `unpushedRefs` and `unpushedRefNames` list what is still only on the node.
  Its `leftOut` names the paths git cannot store, whose names are not valid
  UTF-8 or whose saved copy may hold parts of two versions, which only the
  node holds as they are; the controller does not read it.
  The outcome, with whose name it saved under (`lease_holder`, `owner_grant`
  or `none`), is recorded as a `workspace_flush` runtime event, and the stop
  and removal responses carry it as
  `flush: {status, unpushedRefs, unpushedRefNames, error?, reason?}`
  (`status` is `flushed`, `no_writer`, `failed`, `skipped` or `not_running`;
  `unpushedRefs` is `null` when unknown; `error` is a fixed code such as
  `origin_unreachable`, `origin_timeout` or `origin_refused:<status>`, never
  the origin's own text). A failure is logged and the stop goes on; whatever
  was stored stays on the local refs.
- With rolling saves on (`WORKING_STATE_SAVES`, below), the flush body also
  carries `workingState: true`: the stop ends with the working folder's own
  save. The origin then stores no `unsaved` copy of work that save already
  holds, holds back the copy it does store from every push until that save
  settles (removed when canonical then holds every change the copy carries,
  pushed as before otherwise; the copy of a turn on a history unrelated to
  `main` is never held back), raises a stop flag so a rolling save in flight
  gives up (down again when the request ends, also when the controller gives
  up on it), waits for the workspace instead of refusing, and keeps the
  whole stop under 22 seconds. The answer and the stop's `flush` add
  `workingState: {durable, persistedAt, error?}`, and the `workspace_flush`
  event adds top-level `durable`, `persistedAt` and, when the save did not
  land, `workingStateError`: whether canonical holds everything the folder
  held, and since when.
- An idle stop (the idle sweep or an idle-slot reclaim) can
  wait up to 25 seconds on its flush. When someone comes back meanwhile (a
  new workspace lease this runtime serves, or a user's activity ping), the
  stop gives way (`workspace_reopened`) and the origin takes saves again. A
  pool-retirement drain never gives way.
- The idle lease release (a job whose lease ran out mid-turn is requeued and
  its runtime stopped) always flushes with `turnActive`: that turn was
  interrupted, whatever the jobs table shows by then. Only the controller's
  own idle sweep uses the owner's permission there; a client's idle signal
  saves only under a lease holder.
- On the process's own graceful stop of a hosted runtime,
  `flush_workspace_before_shutdown` does the same local step without network
  or credentials: finished local commits are kept on a local `unpublished`
  ref (and stay on the branch for the next refresh to publish), files no turn
  saved on a local `unsaved` ref. When a turn is still running, or one lost
  its lease (a cancel, or a stop's requeue) within the last minute or with no
  job started since (a fenced runtime may be shut down long after its stop),
  its commits are set aside instead of left for the next publish; each job
  counts on its own, as the controller's `turnActive` does, so one worker
  finishing never hides another's cancel. It raises the stop flag and waits
  up to ten seconds for a rolling save to let the workspace go, so an
  unfinished turn always steps back, and stores no `unsaved` copy of work
  the folder's last confirmed save holds. It writes the durable-stop marker
  `.instafy/.git/instafy-stopped-clean` (`durable v1`) only when the folder's
  final state is durable: nothing only this node holds, and canonical holds
  everything the folder held. Its local step has just stored a copy of
  everything canonical does not hold (no `unsaved` copy of work the last
  confirmed save holds, none of work already pushed or dismissed), so it
  takes that to be the case when no local recovery ref is left and that step
  left out no path that git cannot store, whose name is not valid UTF-8 or
  whose saved copy may hold parts of two versions (what policy keeps out,
  such as `.env`, does not count), whether or not its
  process ever saved: a clean folder whose HEAD `main` holds, or a dirty one
  whose `unsaved` copy a controller stop's flush pushed (as with rolling
  saves off, or when the stop's own save failed). Every origin
  start removes it, and so does
  every shutdown before its flush and anything that takes the workspace
  lock (a save, a publish, a refresh), so a marker another runtime on the
  same folder (or the workspace itself) left never outlives a shutdown that
  was not durable or could not run. A sibling runtime that keeps working
  after another's durable stop clears that marker with its next save, so
  while its rolling saves run its edits sit under that marker until its
  next tick that gets a grant (about one save interval while grants
  succeed). With rolling saves off,
  or once its ticks have ended (a refused grant, an expired workspace
  token), a sibling that is then killed without a shutdown can leave its
  edits since its last save under the other runtime's marker, and eviction
  then deletes them with the checkout. The marker sits in a directory the
  workspace can write, so a workspace that writes it itself can lose its own
  unsaved work to eviction; each checkout's eviction reads only its own
  marker. The next publish
  or pre-turn refresh with `git.write` pushes the refs. Work parked only
  locally is lost if the node is replaced before that push. Desktop folders
  are never flushed.
- Residual exposure: a hard node loss mid-run loses the folder's edits since
  its last confirmed rolling save (about two minutes while saves succeed,
  plus files a rolling save defers), work parked locally whose push has not
  happened yet, writes by background processes after a turn ended that no
  controller stop flushed, and what is in no save: gitignored files, files
  below a folder the origin may not enter, a stash, commits on a branch that
  is not checked out, a nested repository's own history (its `.git`), and the
  files of a repository with commits inside a new nested one (none of these
  keeps the durable-stop marker away).
  A node a release retires
  loses the same from its stopped checkouts: the drain (below) stops live
  runtimes with their flush and never wakes a stopped one.

**Rolling saves.** While a write job runs on a hosted checkout, the runtime
saves the working folder's unfinished work to canonical every two minutes and
once more when the job ends, without moving the checkout's HEAD, index, files
or nested repositories. Canonical git is then the only permanent copy and the
node's checkout a cache.

- Each working folder has one save, its slot:
  `refs/instafy/recovery/<working-set id>/working`. The working-set id is a
  one-way hash of a random seed the first save writes to the checkout's
  repository config (`instafy.workingSet`), so runtimes that share a folder
  on a node share one slot, a fresh clone (another node) gets a new one, and
  a turn that copies another folder's visible slot id into its own config
  only renames its own slot. Each save replaces
  the slot under a lease on the exact commit it last confirmed (the shard
  lets only a slot move; every other recovery ref is created or deleted;
  when a push's answer is lost the slot is looked at again, and a commit
  this folder wrote becomes the one it last confirmed),
  and the slot is deleted once nothing is unsaved and nothing waits on a
  local recovery ref. Its commit sits on `main` (the merge base, or `main`
  for an unrelated history), names its last writer in `Instafy-Origin`, and
  passes the same publish filter as every save.
- A tick first asks the origin in process whether the folder changed since
  its last confirmed save (HEAD, the tracked `main`, `git status` without
  taking `index.lock`, then each candidate's size, mode, mtime, inode and
  ctime: a rewrite of the same size whose mtime `tar -x` or `cp -p` put back
  still moves the ctime). A save never takes a file whose mtime or ctime is
  less than a second older than the save's start as read: where the clock
  behind file timestamps ticks coarsely, a rewrite of the same size right
  after the save read it would keep those timestamps, so the next check
  saves again (with nothing new, that save needs no network). A
  publish that moved only `main` onto the folder's own commits counts as a
  change, so the next save drops the slot's copy of that work. Unchanged, it
  ends with no
  controller call. Otherwise the runtime asks the controller for a one-minute
  `workspace.persist` grant with the job's workspace token. The controller
  grants it only for a write job leased by this runtime (or cancelled in the
  last minute), whose user may still write, for this runtime generation's
  own online origin, and checks all of it again when the origin exchanges the
  grant for a git token. That token carries `git.persist` instead of
  `git.write`: Git Edge lets it push only as a rolling save does (create
  recovery refs, replace or delete a working slot) and the shard refuses
  every other ref update, so it never writes a branch or `main`. A rolling
  save takes no workspace lease.
- A tick never adds a path inside a nested repository and leaves out files
  over 2 MiB: both keep the slot's earlier entry (where that earlier save
  changed them and `main` has not changed them since; otherwise the current
  parent's) until the job's end or a
  stop saves them. At a tick and at the job's end, what git cannot store (a
  file the origin may not read, a pipe, or a repository without a commit in a
  new nested one) keeps that entry too: the rest is saved, and the folder does
  not count as `durable`.
  A tick asks the controller for that token with the
  workspace let go, within its own ten seconds, so a stop that comes
  meanwhile takes the workspace at once. A tick also sends at most 16 MiB of
  new content, smallest
  files first, so a small edit lands within its ten-second budget however
  much else the turn wrote; the rest keeps its earlier entry and goes out
  with the next tick, which runs even if nothing changed meanwhile. A tick that finds the workspace busy answers 409 and waits
  for the next one; while a stop's fence is up it answers 503. Ticks never
  overlap and a missed one is not queued.
- Cost, measured with 20 or 200 changed files alike: an unchanged folder
  costs 6 git processes and no controller call; a changed tick about 38 git
  processes, a grant and a `git.persist` token from the controller, one leased
  push and one `ls-remote`; a job's end with nothing new since a save that
  held all of it costs the same 6 and no controller call. About 1,100 git
  processes per runtime-hour of
  continuous edits. Every git command in a checkout first checks that the
  repository config holds only data; that config is parsed again only when
  it changed.
- When the job's body returns, whatever it returned (a terminal command and a
  turn that changed no file included), the ticker stops and the job's own
  save runs, unless the change check finds the folder exactly as its last
  confirmed save held it, with nothing deferred and nothing local-only. A
  save that did not land is recorded on the job as a `working-state`
  artifact (`durable: false` and a fixed error code).
  If a job fails and the last confirmed, unchanged state holds unsaved
  files, the runtime can attach a `workspace/unsaved` receipt with just
  the project, origin and revision. A failed save, a deferred file or
  loss of the lease cannot produce that receipt. The slot may move
  or disappear later. The controller keeps just those identifiers when
  long logs exceed the artifact limit. An automatic rate-limit retry
  skips a turn or team member with that backup, even when no command
  ran. Studio checks the recovery list again before
  offering the copy. A receipt grants no access and contains no paths.
- A slot a person removed (or restored) is gone from canonical while the
  folder's record still names it: its paths are not saved again until they
  change, and a stop that saves the folder, like every shutdown, stores no
  `unsaved` copy of them when the slot already holds everything else the
  folder changed. A stop's flush without `workingState` (rolling saves off)
  still pushes the folder's whole copy.
- `WORKING_STATE_SAVES=off` on the controller turns rolling saves off: the
  grant answers 403 `rolling_saves_off`, the runtime stops ticking, and
  stops ask the origin for no save of their own. A stop's flush then pushes
  the folder's `unsaved` copy as before rolling saves, and the shutdown
  after it still leaves the durable-stop marker. Slots already written stay
  on canonical, because nothing deletes them while saves are off, and are
  listed as unsaved work once their origin stops. A 401 (the job's workspace
  token, minted once when the job is leased and valid for at least an hour,
  has expired) also ends the job's ticks, with one warning, and its own save
  at the end is recorded as `workspace_token_expired`. Between turns nothing ticks;
  a requested stop (a user's or a runtime's) does not save under anyone's
  write access, so the last turn-end save covers the agent's work.

**Recovery refs.** Work that cannot reach `main` is never dropped. It is
committed first to a local ref, `refs/instafy/local-recovery/<name>`, without
any network call, then pushed to `refs/instafy/recovery/<origin id>/<name>` by
the next save, refresh or controller flush that holds `git.write`. The origin
id is the one recorded in the commit (`Instafy-Origin`), so a later runtime on
the same checkout, which has a new origin id, pushes and reads earlier refs
where they belong. A local ref moves to
`refs/instafy/local-recovery-pushed/<name>` only after the push is confirmed.
Each refresh mirrors the space's `refs/instafy/recovery/*` into the checkout,
so an agent can read kept work on any machine with
`instafy git show <ref>:<path>` and merge it
(`.agents/skills/instafy-git-canonical-conflicts/SKILL.md`). Kept work stays
until someone restores or dismisses it; dismissed work is never published
again, and later local commits built on it are published without it. Several
dismissed refs from one chain are handled deepest first, and a dismissal is
marked done only after the branch no longer carries its commits: one that
cannot be applied yet fails that save (422 `dismissal_not_applied`, never a
merge conflict), keeps a stop from publishing, and is tried again by the next
publish. Every publish fetches and applies dismissals before it pushes
anything. A copy parked before a dismissal was seen (by a stop, offline, or in
a run whose dismissal failed) is never pushed as it is: it is replaced by
what is left without the dismissed commits, or retired when the branch
already carries that rest; work that cannot be separated is kept whole for a
person to decide. A
recovery ref never carries a file that may not be published (secrets, legacy
chat uploads, build output): such files stay on the runtime's disk only.

**Checkout lifetime.** The hosted checkout is a bind mount of the node's disk,
`DOCKER_REPO_HOST/<project>`. It survives container stops and re-provisioning
on that node and is lost when the node is replaced; correctness does not
depend on it, because the next start clones `main` again. The provider service
evicts stopped checkouts:

- after `RUNTIME_CHECKOUT_TTL_DAYS` without a start or stop (default 7, 0
  turns idle eviction off), and, oldest first, while the node's checkouts
  together exceed `RUNTIME_CHECKOUT_DISK_BUDGET_GIB` (unset or 0: no budget),
  skipping any used in the last hour;
- never on stop (a stop only starts the idle clock), and never while any
  runtime container of the project exists on the node or a start is in
  progress;
- only when the durable-stop marker `.instafy/.git/instafy-stopped-clean`
  reads exactly `durable v1` (see above): the last stop left nothing only on
  this node, and canonical holds everything the folder held. A crash, a
  kill, a stop that could not save, left local recovery refs or left files
  out (a repository without a commit in a new nested one, say, which git
  cannot store), and a workspace without a canonical remote leave no such
  marker; such a checkout may hold files or commits that exist nowhere else
  and is kept until a later start and durable stop. Both the idle TTL and the
  disk budget follow
  this rule. A marker an origin from before rolling saves wrote says
  `stopped` and keeps its checkout the same way, so a long-lived node never
  loses a checkout from before rolling saves to eviction.

A stop takes the same per-project lock as a start while it runs and marks the
checkout as used, and the sweep reads that mark again once it holds the lock,
so a checkout is never evicted as its runtime stops.

The sweep runs every `RUNTIME_CHECKOUT_SWEEP_INTERVAL_SECS` (default six
hours, 0 turns it off). It reads only that marker, as a regular file and
without following a link, never git refs or the repository config, and keeps
any checkout whose marker it cannot read.

**Draining a node before its pool is retired.** Hosted runtimes run on the
node of the controller that started them, and their checkouts live on its
disk. Canonical git holds their work (rolling saves, and each stop's own
flush), so a stopped checkout is a cache that a later start clones again;
what deleting the node can still lose is the residual exposure above. A live
runtime is stopped first, so its flush runs. Before a release retires the
previous controller pool, the release workflow asks that controller
(directly, with the service-role bearer; user, operator and scoped tokens
get 403) to drain its node. A controller that serves these routes answers
`/healthz` with `x-instafy-runtime-drain: 1`, so release tooling can tell it
apart from one that predates them, and one whose running workspaces take
rolling saves answers `x-instafy-working-state: 1` (`0` when
`WORKING_STATE_SAVES` is off):

- `GET /operator/runtime-drain/census` lists the runtime containers the
  node-local provider holds (`POST /runtime/census`: from their containers'
  `SPACE_ID`, `RUNTIME_ID` and `RUNTIME_LEASE_ID`), joined with the
  database: a runtime is `live` when its container runs the runtime's active
  generation and `orphan` otherwise. It lists no checkouts.
  `complete: false` means a provider did not answer, cannot list its node or
  cut its container list.
- `POST /operator/runtime-drain/fence {fenced, ttlSeconds <= 3600}` makes this
  process start no runtime (503 `controller_retiring`) and skip its own stop
  sweeps and reclaims (`controller_retiring`), which after a cutover act
  through this node's provider on runtimes that may now live elsewhere. It is
  process-local, so the serving controller on the same database is never
  fenced, and it lapses on its own.
- `POST /operator/runtime-drain/stop {runtimeId, projectId, leaseId}` stops
  one live runtime through the safe stop with the drain's source. It is
  skipped as `runtime_lease_mismatch` unless the runtime's active generation
  is `leaseId`, before anything is flushed or fenced. An active turn is
  interrupted (its commits go to a recovery ref and its job is requeued). The
  answer is `{ok: true, statusChanged, skipReason?, flush}`: the stop's
  `flush` as above, with `unpushedRefs` and `unpushedRefNames` for what is
  still only on the node and, with rolling saves, `workingState` (whether
  canonical holds everything the folder held, and since when). Fields a
  caller adds to the request are ignored. `/runtime/stop` takes the same
  guard as `expected_lease_id`.

A drain never starts a runtime and never reads a checkout; there is no route
to flush a stopped checkout (`POST /operator/runtime-drain/flush-checkout`
answers 404).

Every drain action is recorded as a `pool_retirement_drain` runtime event
with ids, statuses and counts only.

**Compatibility: upgrading the provider compose file turns the remote on.**
Before `docker/docker-compose.runtime.provider.yml` forwarded
`ORIGIN_GIT_REMOTE_URL`, a provider runtime never received it, even when the
controller set `GIT_REMOTE_BASE_URL`. With the current file it does, and the
origin server runs `ensure_git_checkout` when the runtime starts. That does not
adopt a tree that already lives on the node: a workspace that is not empty and
has no `.instafy/.git` makes it fail with "workspace root is not empty but
ORIGIN_GIT_REMOTE_URL is set", the runtime agent exits, and the runtime does
not start. A workspace that has run a job usually has files in it. Until the origin
can adopt an existing tree, roll the new compose file out only to fresh nodes or
to runtimes whose workspace is empty. Do not upgrade it in place on a node that
already holds workspaces, including a same-VM rollout.

**Operational invariant:** `GIT_REMOTE_BASE_URL` must be configured for hosted
deployments, and `ORIGIN_GIT_REMOTE_URL` must reach the runtime container.
Without them, workspaces have no durable backing. A dedicated single-attach
workspace volume is structurally incompatible with controller replacement or
multi-node controller pools.

## Import pre-flight

GitHub imports check repo size/language up front (`githubImport.ts`): large
repos and heavy-toolchain languages (Rust/Go/JVM/…) get a heads-up nudging
toward your-own-machine; nothing hard-blocks on GitHub's `size` (it counts
full history, the backend cap counts one ref's archive). Backend archive-cap
errors are rewritten to plain language.

## Enabling idle stop

- Apply the included `project_user_activity` migration before idle stops activate (the sweep
  fail-safes to off without it).
- No env needed for defaults; set `RUNTIME_IDLE_STOP_SECONDS=0` to disable
  idle stops, or override sizes only by editing `runtime/sizes.rs`.
