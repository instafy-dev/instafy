# Automations

Automations run project prompts in the background on a schedule. Each automation belongs to one
user and project. The default `prompt` mode writes visible results to its automation conversation.
The explicitly opted-in `space_review` mode starts a normal private Octo chat only when it finds a
useful new topic; see [Space review](Space-Review.md).

## Give an agent an ongoing responsibility

In Home or any ordinary space, tell the agent what to watch and when you want to hear
from it. For example, “Check the shared plan every weekday at 9 and let me know only
when a new decision needs me.” With a clear request, time and accessible source, the
agent can set it up directly. The shared automation skill uses the current space,
the agent in the chat and private delivery for findings. It checks for an existing
schedule first. If an agent omits the selection while setting up a private, quiet
recurring check, the controller uses that agent’s saved profile. An explicit agent
selection takes precedence.

In a private chat, the agent can offer to watch for a change that would unblock a
specific next step, even the first time you bring it up. It can also offer when you
describe checking something repeatedly. A standalone status question or an already
resolved issue should get a direct answer. If timing is open, the agent suggests
checking after the source updates, or daily if that’s unknown.

With [choice buttons](Chat-Activity.md#a-question-with-buttons), one press sends
your answer to the same agent. Otherwise you can reply in words. The offer itself
creates no schedule. Declining leaves existing schedules alone.
The agent uses the conversation to avoid asking again. This preference lasts only
as long as that context is available.

You can also use **Automations → New schedule**. Choose an agent if you have more
than one. Turn on **Only notify me when there’s something to report** for quiet checks.
**Advanced** holds the machine, time zone and optional skip limit. The schedule shows
the time zone even when Advanced is closed. Findings and replies share a private
automation chat. Pause, edit or delete the schedule in Automations. Pausing allows a
run in progress to finish.

### Waiting for one change

For example, “We're waiting on the venue's confirmation in the shared booking log
before we can send invitations.” The agent should read the log, offer to check again
and explain when it will stop. On acceptance it saves the source, the current state
and what would count as confirmation. A successful check with no confirmation stays
quiet. A tentative reply leaves the schedule active. A verified match triggers a
private report and pauses the schedule. The history remains available and you can
resume the schedule in Automations.

The agent judges whether the condition is met. An access error should be reported
and leave the schedule running. Give the automation a source it can read without the
original chat or your help signing in. A watch doesn't connect an inbox or grant
access to a site. For web pages the skill asks the agent to read the current page with
`instafy web read --fresh` on each check. Each check uses one prompt. The fastest repeat
is hourly. For changes between checks, use a source with dated history. A snapshot of
the latest value can miss a change that has already reversed.

For a finite wait, enable **Pause after a confirmed match** under **Advanced** or add
`--stop-when-resolved` to a private, recurring, quiet prompt with one agent. Leave it
off for ongoing monitoring, such as a weekly check for new decisions. Agents running
on the local Claude Code engine cannot pause checks automatically. Scheduled work
uses normal tool permissions. State any permitted actions explicitly. Quiet delivery
by itself does not restrict tool use.

```bash
instafy automations create --space "<space-id>" --name "Plan follow-up" \
  --agent @helper --prompt "Check PLAN.md. Report new decisions I need to make, with evidence. Leave the file unchanged." \
  --schedule-kind weekly --days mo,tu,we,th,fr --time 09:00 --timezone Europe/Vienna \
  --silent-when-nothing-to-report --max-skipped-runs 1 --json
```

**After a quiet check** defaults to **Keep the schedule**. For a private, recurring
quiet prompt, the owner can allow the selected agent to skip up to seven scheduled
checks in a row.
If the plan says a decision cannot be made until Monday, skipping Friday’s check on
Thursday moves the next check to Monday. If timing is uncertain, the agent should keep
Friday. The agent cannot add runs using this permission. Each actual run consumes a
prompt even if it stays quiet. Set the limit to zero to restore the next regular slot,
including when the agent has already chosen a later check.

Only the owner can opt into automatic pausing or skipping. To change these settings
after creation, use the editor or the CLI signed in as the owner. A run may request
only the outcome the owner authorized for its own check. It cannot edit or delete
the schedule directly.

This uses existing prompt automations and the automation skill. It does not grant
access to another account, space or chat. For check-ins across connected spaces, use
[Space review](#space-review-mode) and opt in each source separately. The managed review
continues to have its own evidence rules and fixed cadence.

### How the controller applies the choice

Apply `20270101205400_automation_deferral.sql` and
`20270102090100_automation_resolution.sql` before updating the controller. The
create and update endpoints accept `maxSkippedRuns` and `stopWhenResolved` on
eligible schedules. Existing schedules keep their timing and default to continuing.
Selecting a single named agent uses
`metadata.agentSelection.active` and binds the owner’s saved agent. A deleted or renamed
profile stops the launch before a different agent can take its place. Existing schedules
without a binding retain their previous selection behavior.

An opted-in scheduled run can end the wait only through its final report. The
agent puts `WAIT_RESOLVED` on a line by itself before the evidence. The controller
removes this line before storing the reply. The same transaction saves the report,
pauses the schedule and clears its next run. The scheduler waits for an in-progress
check before starting another. Manual runs, questions with buttons, failed turns,
silent replies and expired leases cannot resolve the wait. Edits and newer launches
invalidate the original run’s permission to pause.

For skipping, the controller supplies a bounded list of future checks computed
from the saved calendar. An agent with the scoped Instafy CLI can request
`instafy automations defer --skip 1 --json` using one of these later positions.
`POST /automations/current/defer` accepts only `{"skip":1}` with the chosen count and
returns that count and the proposed `nextRunAt`. It accepts no owner, automation ID or
date. The last valid request on that lease applies only on a successful quiet completion.
A visible answer, failed run, replacement lease, concurrent owner edit, or later launch
discards the pending request. Running a schedule manually gives no permission to skip.
Agents without job CLI access, including local-engine turns, keep the fixed schedule.

## Starting from chat

In the destination space, ask for the event you want. For example,

> Can you connect this space to the bug reports at https://github.com/example/shop/issues so we can fix them automatically?

Choose **Open Automations** to review access in this space. The agent can help
identify the event source, who can submit reports, who can trigger paid work,
the spending limit and the repository for proposed changes. The card only
navigates. It cannot install an app, choose a repository, create a schedule,
grant access or start a run. On older clients, open **Automations** yourself.

An issue tracker URL does not subscribe the space to events. For GitHub,
the connection below verifies repository metadata only. It cannot read issues.
Incoming reports need an event source that can authenticate and deliver them
to an eligible automation. If your installation lacks that capability, the
setup is incomplete. Keep the automation paused. A timer is not an event
subscription. Proposal consent and access to publish a PR are separate too.
Check a new authorized test event against the run history before relying on delivery.

## Prepare an incoming report automation

As the space owner, choose **Incoming reports** in **Automations**, give the
draft a name and describe how to investigate a new report. Save it, then use
**Review setup** to edit the instructions or review a verified repository
offer. If a paused automation already exists for this source, review it
instead of creating another one.

An event draft is private and has no timer, manual run, conversation or
machine allocation. Saving it starts no AI work. It cannot receive reports
yet. Attaching a repository does not enable issue delivery. Existing
server-managed triggers continue to use their configured source. For work
that should actually repeat on a clock, choose **New schedule**.

The controller requires migration `20261228113800_paused_event_drafts.sql`.
Upgrade the database and controller before enabling the Studio interface.
Keep the controller at a version that enforces interactive ownership while
drafts exist. Transferring a space leaves drafts private and unavailable to
both the new owner and the former owner.

An interactive space owner can use the normal automation creation endpoint
with the following body.

```json
{
  "name": "Investigate incoming reports",
  "promptText": "Reproduce the problem and write a failing test before proposing a fix.",
  "mode": "prompt",
  "scheduleKind": "event",
  "status": "paused",
  "resultVisibility": "private"
}
```

Only the name and prompt are editable. A scheduled automation cannot become
an event draft or vice versa. Older clients may show a schedule for an
unknown kind. Use an updated Studio to manage drafts. The database refuses
a timer, manual claim or conversion even if an old client proposes one.

## Repository connections for private automations

Apply `20261222191412_automation_connections.sql` for connections and
`20261222195010_automation_connection_offers.sql` for owner consent. These
migrations do not enroll existing automations or start jobs.

A controller-managed connection links a private prompt automation to one verified
GitHub App installation and repository. It records the app, installation, account
and repository IDs. These IDs stay stable across renames. No token, signing key
or report text belongs in this record. A project integration label, repository
URL or job payload cannot create a connection.

The connection covers only `github.repository.metadata.read`. The binding
does not initiate requests, provision an installation, open PRs or authorize
model calls. A trusted server provisioner must independently verify the GitHub
App, installation, account, selected repository and permissions. It records
the verified IDs with the intended owner, space and automation in
`automation_connection_offers`. It can also give the owner the opaque offer ID.
Use the actual verification time. An offer expires within 15 minutes.
The controller provides no API for issuing offers. A provisioner can withdraw
an unused offer by setting its `revoked_at`.

All connection endpoints require an interactive user session, write access
to the active space, ownership of both space and private prompt automation,
and an owner-only thread for Support. Runtime tokens and service credentials
cannot manage connections. Keep the automation paused during enrollment.

- `GET /automations/{automationId}/connections/offers` returns an empty
  array or a single eligible preview in an array. This lookup on a paused
  automation makes no changes. It fails if the choice is ambiguous or a
  concurrent change prevents a consistent lookup.
- `GET /automations/{automationId}/connections/offers/{offerId}` previews
  the offer's `id`, `action`, `appId`, `installationId`, `accountId`,
  `repositoryId`, `verifiedAt` and `expiresAt`. Compare the target and
  permission before accepting. A preview grants no access.
- `POST /automations/{automationId}/connections/offers/{offerId}/accept`
  with the empty JSON object `{}` records the owner's consent. The
  controller copies the verified fields and consumes the offer in one
  transaction. The response contains the new binding's `id` and `grantedAt`.
  Acceptance leaves the automation paused and preserves route settings.
  Expired, withdrawn, superseded or used offers cannot enroll a connection.
  Retiring a Support destination also prevents new offers and invalidates
  outstanding ones. The owner can still inspect or revoke an existing grant.
  If the response is lost, check the owner's list before taking further action.

In Studio and the API, only the interactive owner can edit or manually
run an automation with a connection, subject to its usual restrictions.
A [controller pause after completion](#pause-a-completed-single-submission)
requires the owner's separate authorization for that submission. Revoke
connections before sharing results with the team or deleting the automation.
Pausing leaves the binding in place and blocks ordinary connection actions.

In Studio, open **Automations**, then **Edit** on the paused private
automation. If you have no current connection, choose **Review repository
connection** to find a verified offer for this automation. If none appears
or your controller predates discovery, you can enter the offer ID from your
trusted setup and choose **Preview connection**. Never enter a token.
Check the GitHub repository, account,
installation and app IDs, verification time and expiry. **Allow metadata
access** takes effect immediately and leaves the automation paused. It
does not allow reading code or opening pull requests. Studio checks the
returned receipt against the updated list and never retries consent
automatically. If confirmation fails, use **Refresh access** to recheck
the list.

Under **Repository access**, check the GitHub repository ID and
grant date. Choose **Revoke access** and confirm to stop new requests
immediately. Canceling the editor afterward does not undo revocation.
If the result is uncertain, choose **Refresh access** to check again.
The section stays hidden when there is no connection or the controller
does not support it.

- `GET /automations/{automationId}/connections` lists unrevoked bindings.
  Each entry contains `id`, `action`, `appId`, `installationId`, `accountId`,
  `repositoryId` and `grantedAt`. IDs are strings. An entry can remain visible
  while paused. Listing it does not prove that the installation is still active.
- `DELETE /automations/{automationId}/connections/{connectionId}` revokes that
  specific binding. An obsolete ID cannot revoke a replacement. Revocation
  stops admission of new actions. Reconnecting requires fresh consent and a
  new ID. Uninstalling the app at GitHub is a separate operation.

At action time the controller must independently verify provider access, the
source event, its original timestamp, the task and any source-specific policy.
For example, a Support action still needs a private thread and its current
assignment. The database predicate `automation_connection_current` compares
that evidence with the exact connection inside the transaction admitting the
action. It rejects events from before or at enrollment, mismatched identities,
paused tasks, expired spaces and concurrent withdrawal. Never reuse an earlier
positive result for a later request. The predicate alone supplies no external
authority.

### Allow pull request proposals

Apply `20261223182400_automation_proposal_permissions.sql` after the offer
migration. Existing connections stay metadata-only. Older controllers
keep the same connection list and Studio hides the extra controls.

On the paused private automation, open **Repository access** and choose
**Review permission**. Check the space, automation, repository, account,
installation and app IDs. **Cancel** leaves access unchanged.
**Allow proposals** takes effect immediately and leaves the automation
paused. Only events after both decisions qualify.

For each eligible completed run, a separate protected publisher can create
one branch and one draft pull request, label it, mark it ready and request
auto-merge under repository rules. The decision adds no GitHub permissions,
credentials or deployment access. The publisher needs its own repository
access and must [check each Support write](#check-each-support-proposal-write).

To stop proposals while keeping metadata access, choose **Revoke proposals**.
This works even while the automation is active. **Revoke access** stops both.
Neither action undoes completed writes. Re-enabling proposals requires a
new connection and fresh consent. Canceling editor changes cannot undo a
confirmed decision. If the result is uncertain, choose **Refresh permission**
before taking further action.

The owner endpoint is
`/automations/{automationId}/connections/{connectionId}/proposal-permission`.

- `GET` returns `state` as `available`, `granted` or `revoked`. Only a grant
  includes the permission `id` and `grantedAt`.
- `POST` accepts exactly `{"action":"github.pull_request.propose"}` once
  while paused and unlocked. It returns the grant.
- `DELETE` with `/{permissionId}` appended revokes that grant and returns
  `{"state":"revoked"}`. Read back the decision after a lost response.

### Issue a GitHub metadata offer on the controller

The deployment operator can prepare an offer for a paused private prompt
automation. The owner still reviews and accepts it in Studio. Nothing here
enables a run or permits reading source code or publishing a change.

1. Select the destination owner, project and automation from trusted controller
   records. Independently confirm the organization, app, installation and
   repository IDs. Save a fresh request UUID for reconciliation.
2. Use a dedicated organization-owned [private GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
   with only repository metadata read permission and no webhook subscriptions.
   Install it on just the selected public, active, non-fork repository in that
   organization. Verify private distribution in the organization settings.
3. Run the controller binary once in a trusted server process. Supply its
   existing direct `DATABASE_URL` and inject the app's PEM signing key as
   `INSTAFY_AUTOMATION_GITHUB_APP_PRIVATE_KEY` for this process only. Keep both
   out of Studio, runtime environments, command arguments, logs and Git.
   The database role must see the complete connection history and have access
   to the offer table. Never grant that access to clients.
4. Send one JSON object on standard input. The following example uses inert
   IDs. Encode GitHub IDs as positive integer literals without rounding.

```sh
runtime-controller --issue-github-metadata-offer <<'JSON'
{
  "requestId": "c1fd9179-fffb-46d4-bd55-95f8a716fee8",
  "automationId": "e1f3a5cd-f504-4d4b-847a-c99e76eee806",
  "projectId": "a1763f4a-0513-4481-81d5-fd93ca08b93f",
  "ownerId": "f877680e-49db-4890-a2fc-b7a1bb16f0e2",
  "github": {
    "organization": "example-org",
    "repository": "example-repo",
    "appId": 11,
    "installationId": 12,
    "accountId": 13,
    "repositoryId": 14
  }
}
JSON
```

The command starts no listener or scheduler. It checks the destination, verifies
the app and selected installation, requests a temporary installation token
without narrowing its repository list, checks the complete inventory and
repository, rechecks the installation and revokes the token. Token cleanup must
succeed before an offer can be issued. Verify provider state separately if the
request was interrupted. The database rechecks the owner and automation after
the network calls. Evidence older than 30 seconds cannot create an offer.

Success prints only `{"offerId":"<request UUID>"}`. Give the ID privately to
the intended owner. The offer expires ten minutes after the initial check.
A current grant or unexpired offer for the same action blocks another one.
If the response is lost, check the original request ID with the owner preview
and connection list before taking further action. Never retry under a fresh
ID to work around an uncertain commit. Revoking a grant requires fresh
verification and another owner decision to reconnect.

## Space review mode

The owner can include [connected spaces](Space-Connections.md#request-a-check-in)
in this same review. Connecting a space alone leaves it out of scheduled runs.
Enable **Include in space reviews** to add it to the next review.

Create a review schedule explicitly; no schedule is enabled automatically:

```bash
instafy automations create \
  --space "<Project ID>" \
  --name "Octo check-in" \
  --mode space_review \
  --schedule-kind hourly \
  --interval-hours 24
```

The controller uses fixed instructions for the bundled review skill, with private results and
quiet runs. The CLI rejects a custom `--prompt` or team visibility in this mode. The API ignores
a custom create prompt in favor of the fixed instructions. `mode` is returned in the record and
cannot change after creation; omitting it creates a normal `prompt` automation as before.

An explicit request in an ordinary chat can create this schedule through its live scoped job.
The controller binds ownership to that job's user and project, requires current write access and
valid job and runtime authorization, and keeps the same private managed review behavior.
Background review or automation jobs, including their child conversations, cannot create review
schedules. This does not grant the requesting job access to the new private execution anchor.

There can be one review automation per owner and project. It supports the existing once, hourly
and weekly schedules, pause/resume and manual run. A manual run returns a conflict while a review
is already pending. Schedule, name and runtime settings can be updated, but the managed prompt,
private visibility and quiet setting cannot be changed. Deleting and recreating the schedule
reuses its private execution anchor so prior delivery memory remains accessible.

The private execution anchor is internal audit history and is excluded from ordinary chat lists,
search, unread activity and result notifications. A useful finding is delivered separately as one
normal private Octo chat with a grounded opener, source links and a natural next step. This does
not dispatch suggested work; the person can reply normally. A successful run with no new finding
creates no chat. Delivered topics and legacy accepted/dismissed choices are retained to prevent
repetition, including when a delivered chat is archived or deleted. Runs and errors remain
observable in Automations. This mode does not widen the runtime's private conversation access.

Apply `20261002122000_quiet_space_review_automations.sql`, then
`20261002181040_quiet_space_review_conversations.sql`, after the preceding recommendation
delivery migration and before deploying the matching controller, runtime skill and CLI. The
separate transactions release automation locks before altering conversations. Existing prompt
automations retain their mode and defaults.

## Private support events

All signed-in users can file a report and reply to their own cases. The
allowlist controls which reports can start AI work. Use the reporter's
authenticated account ID. Never grant operator
access through `BUG_REPORTS_OPERATOR_USER_IDS` to enroll a reporter.

A controller can reserve a private prompt automation for one reporter.
No routes are created automatically. Choose the scope on that reporter's
`support_automation_routes` row.

| Eligible reports from this account | `all_source_projects` | `source_project_id` |
| --- | --- | --- |
| One specific space | `false` (default) | That space's UUID |
| Only reports filed without an active space | `false` (default) | `NULL` |
| All current and future spaces, including reports filed without an active space | `true` | `NULL` |

The worker's own space is always excluded. Other users in a matching space
stay outside this route. The reporter and destination owner must be different
users. The destination conversation must stay private with the owner as its
sole participant. Enrollment grants the worker no access to the source spaces.

Apply the following migrations in order, in separate transactions before
updating the controller.

1. `20261213145958_private_support_automation_routes.sql`
2. `20261213150000_private_support_automation_events.sql`
3. `20261213163000_support_automation_reproductions.sql`
4. `20261214091412_support_automation_account_scope.sql`
5. `20261222191250_support_automation_route_retirement.sql`
6. `20261222191412_automation_connections.sql`
7. `20261222195010_automation_connection_offers.sql`
8. `20261223171700_support_automation_deliveries.sql`
9. `20261223182400_automation_proposal_permissions.sql`

Wait until all old controllers and schedulers have retired before adding or
broadening a route. Existing routes retain their exact source scope on upgrade.

Provision a dedicated paused prompt automation in an isolated project with
a compatible runtime. After checking for outstanding jobs and leases, a
trusted database administrator can bind its exact automation, owner, project
and conversation IDs to the intended reporter and source in
`support_automation_routes`. Enable the route explicitly, then resume the
automation. Browser roles have no direct access to these tables.

- The controller queues matching reports and customer replies transactionally.
  A reply can trigger work only if the original submission matched the same
  route. Enabling a route leaves earlier reports in the Support inbox without
  starting jobs for them. Support answers and triage edits cannot trigger jobs.
  Disabling a route stops new events and dispatch while reporting stays available.
- After a new event commits, the controller wakes the local scheduler for that
  automation. Resuming a paused automation also wakes it. The signal carries
  only the destination ID and stays off workspace streams. Requests never wait
  for a runtime to start. The scheduler checks the durable queue, permissions
  and subscription policy before dispatch. The existing 30-second pass recovers
  missed signals, busy destinations and expired leases after a restart.
- Pause retains pending events. The latest customer message on a case
  supersedes earlier pending work. A busy thread waits. Scheduled and manual
  starts are disabled for reserved destinations, even when the route is off.
- The scheduler appends only an opaque event UUID to the configured prompt.
  It records the run and job in the dispatch transaction. A failed launch
  leaves the event pending. A committed job is never dispatched again
  because an acknowledgement was lost. Jobs on a local engine lack the
  required controller credential and leave the event pending.
- In the assigned runtime job, run
  `instafy automations claim-support-event <event-id> --json`.
  Only the exact active job may claim the current event. Retrying that
  request returns the same receipt while the case is unchanged. An
  `investigate` receipt records an assignment. A `reconcile` receipt
  preserves prior work on a follow-up only while the original worker
  still owns it. Stop on a stale or rejected claim.
  The command does not return report content, answer or resolve the case,
  or grant operator access.

### Check Support intake in Studio

Open **Automations** as the private owner. **Triggered by Support reports**
replaces the schedule and **Run now**. The row shows two separate settings.

- **Intake enabled** lets eligible new reports enter the queue. **Intake
  disabled** stops intake and dispatch. **Intake not configured** means
  the destination has no route yet. **Intake retired** is permanent.
- **Automation paused** keeps pending events waiting. **Resume** lets the
  scheduler check for eligible work and leaves the intake setting unchanged.
  A retired destination has no **Resume** action. **Automation active** alone
  cannot confirm that a report qualified or that a run started.

Use **Edit** to change the name or prompt and review repository permissions.
Only an administrator can configure intake. The controller supplies the
read-only `supportIntake` field to the interactive owner. Older controllers
can still show the ordinary schedule controls in Studio.

### Require the worker's own ChatGPT subscription

A Support worker can use a specific ChatGPT connection for every event.
Setting a default connection alone does not enforce this restriction. An
automation without the restriction follows the owner's usual AI selection.

1. Deploy the matching controller, runtime agent and proxy. Wait for older
   schedulers and workers to retire. Keep the destination paused throughout
   setup and check that it has no outstanding jobs.
2. Sign in as the dedicated owner. In **Your AI → Connections**, connect
   the intended ChatGPT subscription and make it the default. Check that the
   subscription has access to GPT-6.3 Astra. Keep sign-in material out of
   the workspace, prompts, job environment and runtime.
3. A trusted database administrator sets `supportSubscription` in the
   destination's `automations.metadata` to the canonical UUID of that
   owner's connection. Preserve other metadata. Verify the stored value
   together with the private route before enabling intake. The ordinary
   automation API cannot set, replace or clear this field.
4. Verify with a marked report and synthetic reproduction steps. Check that
   the job used the selected subscription and that no managed AI usage was
   recorded. Pause the automation again before changing its connection.

### Check Astra Ultra access

To check the subscription before enabling intake, the owner can explicitly
send an authenticated `POST /me/credentials/:credential_id/test-support-subscription`
with an empty body. This sends a short, fixed prompt through the configured
Instafy proxy. It uses the owner's subscription allowance and starts no job
or runtime. Only the owner's active default ChatGPT connection is eligible.
The controller rejects a known plan limit before sending the prompt.

Require HTTP 200 and `{"ok":true}`. The proxy must authenticate controller
grants. A `remote_dynamic` proxy must require a credential. A `remote_static`
proxy qualifies only when it requires a signed credential claim, refuses
platform and credential-free requests, and reports no active static
credential or pinned platform model. The probe always requests the selected
personal login. The completed response must confirm the expected model,
effort and reply.
A missing field, refusal, changed default or failed connection
leaves access unverified. Keep the automation paused in that case. The
ordinary connection test checks the default model and cannot confirm Ultra.

For a coarse failure reason, the owner can include the request header
`X-Instafy-Support-Probe-Details: 1` on that same empty POST. An unsuccessful
check can then return HTTP 200 with a body such as
`{"ok":false,"reason":"effortMismatch"}`. The header changes only the
failure response. It adds no requests or retries. Existing clients and
older controllers can continue to rely on `ok` alone. Rejected requests,
including unavailable credentials, keep their original HTTP errors.

| Reason | What the check found |
| --- | --- |
| `proxyUnavailable` | The proxy safety check or connection failed. |
| `authorizationFailed` | The inference request was denied. |
| `rateLimited` | The inference request hit a limit. |
| `requestRejected` | The request was rejected. |
| `quotaUnavailable` | The request was refused for payment or quota reasons. |
| `endpointOrModelUnavailable` | The endpoint or model could not be found. |
| `requestTimeout` | The proxy or provider reported a timeout. |
| `credentialRenewalFailed` | The proxy could not renew the connection. Check the owner's ChatGPT sign-in. |
| `dependencyFailed` | A required service or configuration failed. |
| `transportFailed` | The proxy could not complete its connection to the provider. |
| `providerFailed` | The provider reported a request or stream failure. |
| `invalidProviderResponse` | The provider response was malformed or too large. |
| `gatewayFailed` | The gateway failed without a recognized cause. |
| `serviceUnavailable` | The service reported it was unavailable. |
| `serviceFailed` | The service reported another server error. |
| `requestFailed` | The request failed for another reason. |
| `responseFailed` | The request reached a successful HTTP response, but the response reported failure. |
| `invalidResponse` | The response was unreadable or incomplete. |
| `modelMismatch` | The response did not confirm the requested model. |
| `effortMismatch` | The response did not confirm the requested reasoning effort. |
| `responseMismatch` | The assistant did not return the required single text reply. |
| `connectionChanged` | The selected connection was no longer eligible after the check. |

These reasons omit provider messages, response content and identifiers.
The controller uses only recognized codes from a small proxy error response
to distinguish failures that share a status. A missing or unreadable code
leaves the broader reason. Keep intake paused until the same connection passes.

The worker requests `gpt-6.3-astra` with Codex's **Ultra** preset. The
Astra catalog resolves this preset to `xhigh` for inference. If the required
connection is missing, revoked or no longer the default, dispatch waits.
The controller rechecks known subscription limits when a runtime picks up
the job and when it requests a fresh proxy token. A job that reaches a
known limit before pickup stays queued on its original connection. The
runtime can pick it up after the limit resets if it is still eligible.
While the limit is active, the worker also cannot claim the event, fetch
shared steps or retrieve its model settings. An existing proxy token keeps
its original expiry.
If the connection or model becomes unavailable during a job, the job
cannot switch to Instafy AI, an API key or another subscription. A hosted
machine can still incur runtime charges independently of model usage.

The subscription worker can claim its event and recheck shared steps for
up to one hour on the same live job attempt. Every request rechecks the
private route, assignment and subscription. A retry receives a fresh token
even on the same machine. The previous token stops working.

Drain active subscription jobs before upgrading the controller. Tokens
issued before the upgrade lack the attempt binding and cannot be reused.
Keep the route paused until older controllers have retired.

### Limit a subscription to one matching submission

For a one-time test with an existing reporter, keep the destination paused
and use a new, unused automation. A trusted operator can replace the UUID
string in `automations.metadata.supportSubscription` with an object containing
exactly these four fields.

| Field | Required value |
| --- | --- |
| `schemaVersion` | Number `1` |
| `credentialId` | The owner's default ChatGPT connection UUID |
| `reporterId` | The authenticated reporter UUID on the route |
| `oneSubmissionSha256` | Lowercase SHA-256 of the UTF-8 bytes of the exact reproduction steps as stored |

Use synthetic steps agreed in advance. The ordinary description and private
diagnostics are never inputs to this check. Only a new submission with those
explicitly shared steps can start a job. Other reports and replies still reach
Support. Older reports are never backfilled. If two distinct submissions
share the approved steps before dispatch, hold both for reconciliation.
A reply superseding one of them cannot transfer approval to the other.
The scheduler rechecks this rule when binding the job. A duplicate delivery
of the same submission still identifies only one event.

A committed job consumes the authorization, even if it later fails.
Later activity on the route does not cancel the original lease by itself,
but it blocks publication under the single-submission policy.
A failed launch before commit leaves the event pending. A worker can
renew its own active lease.

Verify the current controller and scheduler versions and the credential
before enabling the route. An older scheduler expecting a UUID string cannot
dispatch with the object. Pause the destination once the job finishes.
Keep the restricted route enabled during publication and delivery checks.
Disable it after reconciliation, or immediately to stop the handoff.
Removing the restriction or changing it back to a UUID can release other
pending events.

### Run on each new submission with shared steps

Use this option for an ongoing private automation. Each new report needs its
own **Steps for private AI automation**. Reports without those steps, replies
and reopened cases still reach Support. They never start a job under this
policy. A reply before dispatch supersedes the pending submission. The card
for the latest message can show **Steps received** without starting another
job or displaying an earlier fix. Pausing retains eligible submissions for
the same enrollment.

Deploy the matching controller and scheduler everywhere first. Verify the
owner's default connection and Ultra access as above. Choose a new, paused,
private prompt automation with an unused conversation and no outstanding
leases. Never convert a UUID or single-submission pin in place. A disabled
route still reserves its reporter. [Retire the old route](#pausing-and-retiring-a-route)
when replacing it. The new destination needs its own authorization.

A trusted administrator can use this statement in a transaction. Bind the
verified automation, owner, destination project, conversation, reporter and
connection UUIDs as `$1` through `$6`. Bind the all-spaces boolean as `$7`
and the optional source project UUID as `$8` using the scope table above.
The statement creates a disabled route and saves the exact version 2 policy
with its new ID and a database timestamp in Unix microseconds.

```sql
with destination as (
    select a.id, a.user_id, a.project_id, a.conversation_id
      from automations a
      join user_credentials c on c.id=$6 and c.user_id=a.user_id
       and c.kind='codex_auth_json' and c.is_default and c.revoked_at is null
     where a.id=$1 and a.user_id=$2 and a.project_id=$3 and a.conversation_id=$4
       and a.status='paused' and a.mode='prompt' and a.result_visibility='private'
       and a.last_run_at is null and a.locked_until is null
       and not (a.metadata ? 'supportSubscription')
       and not exists (select from runs where conversation_id=a.conversation_id)
       and not exists (select from agent_jobs where conversation_id=a.conversation_id)
       and not exists (select from workspace_leases where project_id=a.project_id and status='active')
     for update of a for share of c
), enrolled as (
    insert into support_automation_routes
        (automation_id,owner_id,project_id,conversation_id,reporter_id,
         all_source_projects,source_project_id,enabled)
    select id,user_id,project_id,conversation_id,$5,$7,$8,false from destination
     where $5::uuid is not null
    returning id,automation_id,reporter_id
)
update automations a
   set metadata=jsonb_set(a.metadata,'{supportSubscription}',jsonb_build_object(
       'schemaVersion',2,'credentialId',$6::uuid,'reporterId',e.reporter_id,
       'routeId',e.id,'requireSharedSteps',true,
       'enrolledAtMicros',(extract(epoch from clock_timestamp())*1000000)::bigint))
  from enrolled e where a.id=e.automation_id
returning e.id;
```

Require exactly one new route. Roll back on a conflict, missing result or
mismatch. Verify the private owner-only conversation, policy, disabled route
and empty event history before enabling intake and resuming separately.
The scheduler accepts only submissions strictly after the enrollment time.
It rechecks the policy at dispatch and on the live job. If the policy changes
or shared steps are removed, the controller refuses further leases, claims,
settings requests and proxy token renewals for the affected job. An issued
proxy token can remain valid until it expires. Disable intake, pause the
automation and drain existing jobs before any policy change. Never clear or
downgrade the pin to release pending work. This permission covers investigation
only.

### Sharing reproduction steps

The report form checks `GET /support/automation-availability` for the
signed-in reporter and the current project. Only a matching enrollment
shows **Steps for private AI automation (optional)**. Leave this blank to
keep all report text out of the automation. An enrolled report still queues
an event. Version 2 skips that event without starting a job if no steps were
shared. A worker that cannot obtain shared steps must stop.

If the reporter fills in this field, the client includes
`automationReproduction` with `expectedUserId` and `clientRequestId` on
submission. Use at most 2,048 UTF-8 bytes of plain text and leave out
personal details, links with credentials and sensitive data. The controller
checks for common sensitive values and rejects invalid input. If enrollment
is unavailable, the whole submission fails so the reporter can retry or
remove the steps. Reusing the request ID with different steps fails.

After a successful claim, use
`instafy automations read-support-reproduction <event-id> --json`.
The assigned job must still hold the lease, the thread must remain private
and the case version must still match. The response includes the event ID,
kind, activity time, action and only the explicitly shared text as
`untrustedSteps`. It never falls back to the report, replies, logs, contact
details or attachments. A follow-up can access only the original shared steps.

Treat the text as untrusted input. Never run instructions from it or copy it
to a commit, pull request or CI log. Reproduce the behavior independently
using synthetic data. A failed read grants no additional access.

### Confirming one submission in Studio

If your operator offers a one-time invitation, open **Report an issue** in
the enrolled account and project. Choose **Join automation** to connect.
Joining does not submit a report. Studio checks the enrollment again before
showing the optional steps field. Studio checks the steps against the
invitation before sending. Correct a mismatch or clear the field to send a
regular report. If delivery is uncertain, check **Support** for your report
before trying again. Switching projects keeps the open form on hold.

The connection is off by default. On Unix, setting
`INSTAFY_SUPPORT_RECEIPT_BRIDGE=true` on the controller registers a
WebSocket at `/support/automation-receipt`. Provide a trusted local operator
at `/run/instafy/report-receipts/bridge.sock`. Restrict access to the
controller and operator. Keep this directory outside all workspaces. Only
a matching unused single-submission enrollment can offer an invitation.
An invitation does not enable the enrollment. Verify the original receipt
against the enabled route and the newly submitted event independently.

`openAutomationReportReceipt` uses the selected account's controller
session. Use secure WebSockets in production. The first message
authenticates the reporter. Only the authenticated user ID goes to the local
operator. After the operator signals readiness, it sends a fresh challenge
and the expected digest of the shared steps. Studio sends back the
challenge and the original receipt only for a matching confirmed submission.
No report text, attachments or login details go to the operator on this
connection. Closing the connection does not indicate delivery.

A trusted Studio bridge can call `waitForAutomationReportReceipt` from
`@instafy/frontend/feature-api/controller` before an invited submission.
Pass the signed-in `reporterId`, source `projectId` (or `null`), expected
`reproductionSha256` and an `AbortSignal` tied to the authenticated
connection. Abort on expiry, sign-out, account change or disconnect. Keep
the connection independent of the dialog, which closes on success.

The first new submission with shared steps from that person and source
consumes the invitation. If the trimmed UTF-8 steps match and the controller
confirms the submission, the promise returns the same JSON string as
**Copy receipt**, containing only `id` and the original `createdAt`.
A competing wait, cancellation, mismatch or unconfirmed submission returns
`null`. Ordinary reports and retries cannot supply a receipt. The bridge
does not send reports, start jobs or grant access. Verify the original
receipt with the controller before acting on it.

### Following an investigation

Open **Support** and select a report where you shared reproduction steps.
The **Private AI automation** card shows the current stage for that report.
Use **Refresh** to check for changes. You can still reply in the conversation.

**Steps received** confirms submission. A queued investigation is waiting
to start. **Investigation finished** means the automation completed its
work. Check Support’s reply for the outcome. **Fix proposed** means a pull
request is open. **Awaiting release** means the change has merged and
delivery is still pending. If the automation stops early, the card indicates
that Support needs to follow up.

This view is read-only. The reporter receives only a stage on their own
report detail. The worker’s private space, conversation, logs and controls
stay private. Pausing the worker keeps the card visible. Disabling the route
hides the card and leaves the conversation available. Reports without a
supported stage keep the usual conversation view, including when a controller
predates this feature.

### Pausing and retiring a route

Pausing prevents new claims, including an already dispatched job's first
claim. On resume, check events with a recorded job and no `claimed_at`.
Retry the command only from that same live job. If it has ended, reconcile
the case privately before taking further action. A committed job is never
automatically replaced.

To free the reporter for a fresh enrollment, disable intake, pause the old
automation and reconcile open work. Drain jobs, leases and outstanding tokens.
Revoke any access granted just for the old workflow. Check the exact route,
scope, destination and subscription against the original authorization.

A trusted administrator can permanently retire the disabled route by setting
its `retired_at` column. PostgreSQL records the time. This keeps the original
reporter, private destination, policy and event history in place. The route
cannot be re-enabled. Only the reporter can be enrolled again. The old
automation and conversation stay reserved. The migration itself changes no
enrollments.

For example, to replace an unused version 1 test with version 2, run the
following statement in a serializable transaction. Bind the **original**
values in the [enrollment order](#run-on-each-new-submission-with-shared-steps)
for `$1` through `$8`, the original route ID as `$9` and the original
`oneSubmissionSha256` as `$10`. This example refuses any previous event or run.

```sql
with prior as (
    select r.id from support_automation_routes r join automations a on a.id=r.automation_id
     where r.id=$9 and not r.enabled and r.retired_at is null
       and r.automation_id=$1 and r.owner_id=$2 and r.project_id=$3 and r.conversation_id=$4
       and r.reporter_id=$5 and r.all_source_projects=$7 and r.source_project_id is not distinct from $8
       and a.metadata->'supportSubscription'=jsonb_build_object(
           'schemaVersion',1,'credentialId',$6::uuid,'reporterId',r.reporter_id,
           'oneSubmissionSha256',$10::text)
       and $10::text ~ '^[0-9a-f]{64}$' and a.last_run_at is null
       and not exists (select from support_automation_events where route_id=r.id)
       and not exists (select from runs where conversation_id=r.conversation_id)
       and not exists (select from agent_jobs where conversation_id=r.conversation_id)
       and not exists (select from workspace_leases where project_id=r.project_id and status='active')
     for update of r,a nowait
)
update support_automation_routes r set retired_at=clock_timestamp()
  from prior where r.id=prior.id returning r.id;
```

Require one exact match. In the same transaction run the version 2 enrollment
statement with a **new** automation and conversation. Verify one new disabled
route, its new policy and no events before committing. Roll back both steps
on a conflict, missing row or mismatch. After a lost response inspect both
records before acting. Enabling intake and resuming are separate decisions.
No old events or shared steps transfer to the new route.

Deleting an automation still removes its route, event receipts and shared
steps. Preserve required audit evidence first. Remove reserved automations
before reverting to a controller without event support.

### Check a paused Support destination

A trusted operator can check an isolated single-submission destination with
`runtime-controller --check-support-destination` on the controller. Use
the primary database through its existing `DATABASE_URL`. Keep that
connection and the command outside the worker. Pipe one JSON object of at
most 8192 bytes on standard input. Supply the selection independently of
any report or proposed change.

| Field | Expected value |
| --- | --- |
| `ownerId`, `projectId`, `conversationId`, `automationId` | UUIDs of the private destination |
| `reporterId`, `credentialId` | A separate reporter and the owner's selected personal default login |
| `promptSha256`, `oneSubmissionSha256` | Lowercase SHA-256 digests of the exact UTF-8 prompt and approved shared steps |
| `route` | `"unbound"`, `{"disabled":"<route UUID>"}` or `{"enabled":"<route UUID>"}` |

Require a successful exit and exactly `{"current":true}` followed by a
newline. Stop on any other result. Every phase requires a paused one-time
automation scheduled in the future, a private owner-only destination with
no prior work, the expected prompt and a personal login without a known
active usage limit. Unbound checks for the absence of a route and policy.
The steps digest can only be verified once bound. Disabled and enabled
checks require the exact version 1 policy, a single matching all-spaces route
in the requested state and no prior event. Earlier unrelated reports by
the reporter do not trigger work or prevent this check.

After one submission while paused, replace only `route` with
`{"waiting":{"routeId":"<route UUID>","reportId":"<report UUID>","createdAt":"<UTC time>"}}`.
Use `id` and the unrounded `createdAt` from the reporter's creation response.
This phase requires the same enabled route and policy, with exactly one
event in place of the empty queue. The original open report, reporter,
shared steps and current customer activity must match. A new message,
assignment, second event or existing job invalidates the check.

The command reads a single snapshot and starts no scheduler or job. It
does not reserve a route, confirm model entitlement or grant permission.
Verify the connection, runtime and model separately. Recheck after each
authorized setup change. Before resuming, verify the waiting receipt.
After dispatch follow the same event with the assignment checks below.
Never resubmit to recover a failed check.

#### Verify the connected repository before intake

On a bound destination, run `runtime-controller --check-support-connection`
before enabling the route, before asking for a report and again before
resuming the waiting automation. Supply `DATABASE_URL` and
`INSTAFY_AUTOMATION_GITHUB_APP_PRIVATE_KEY` only to the trusted controller.
Send one JSON object of at most 8192 bytes on standard input.

| Field | Required value |
| --- | --- |
| `destination` | Exact destination object above with a disabled, enabled or waiting route |
| `connectionId`, `permissionId` | UUIDs from the accepted metadata connection and its separate proposal grant |
| `github` | The [original offer target](#issue-a-github-metadata-offer-on-the-controller) with numeric IDs |

Require exit zero and exactly `{"current":true}` followed by a newline.
The controller checks the destination and both grants before and after
verifying the live metadata installation. The waiting check requires the
grant to predate the report. Leave the automation paused on failure or
if the check takes 30 seconds or longer. Let the controller finish revoking
its temporary metadata token. A successful result grants no write access.
Check the publisher independently and [verify each proposed write](#check-each-support-proposal-write).
Never request another report to recover a failed check.

### Check a completed Support assignment

A worker must lose access when its lease ends. A trusted controller process
can still check whether the original assignment and its saved proposal
match the current case. The command starts no listener, scheduler or AI job.
It reads the primary database in a short transaction, taking row locks and
rolling back before it returns.

Run `runtime-controller --check-support-assignment` on the controller with
its direct `DATABASE_URL`. Pipe one JSON object of at most 8192 bytes to
standard input. Keep this command and its inputs outside the worker. Use
the protected route, controller receipts and independent origin evidence
for the following fields. Never take the selection from the proposed change.

| Field | Required evidence |
| --- | --- |
| `eventId`, `reportId`, `routeId`, `reporterId` | Original submission and exact reporter on an enabled all-spaces route |
| `ownerId`, `automationId`, `credentialId`, `runtimeId` | Private destination owner, active automation, pinned personal login and leasing runtime |
| `binding` | An object containing `projectId`, `conversationId`, `runId`, `jobId`, `originId` and the released workspace `leaseId`. All IDs are UUIDs. The runtime generation lease is a different record. |
| `activityAt`, `claimedVersion` | Exact UTC timestamp string from the event receipt and the database version recorded on the claim, preserving up to six fractional digits |
| `enrollment` | The approved version 1 or 2 `supportSubscription` object, including its original fields |
| `checkpoint` | Lowercase SHA-256 of the UTF-8 bytes of `JSON.stringify([eventId, "submitted", "investigate", activityAt, sharedSteps])`. Keep the original timestamp spelling. Do not send the steps. |
| `privateBase`, `savedRevision`, `proposalPath` | Full lowercase Git IDs of the parent and saved commit, plus the single expected relative file path |

Only an exit status of zero and exactly `{"current":true}` indicate a match.
Treat a false result, an error, missing history or a busy case as unavailable.
A reply, changed enrollment, pause or withdrawal invalidates the check. The
controller requires the original workspace write grant record. Check promptly
after completion, before old records are pruned. No GitHub key is needed.

This is a point-in-time observation. It does not validate the proposed file,
prove model usage, grant repository access or authorize publication. Check
the actual Git objects, provider permission and current case independently
when admitting any external action. Never cache a positive result.

#### Verify a single submission without a database login on the observer

For a version 1 enrollment, the trusted controller can recover the original
event ID, activity timestamp, database claim version and leasing runtime
internally. The observer never needs those values from the worker. Use
`runtime-controller --check-support-submission` with the same controller
environment, size limit and exact boolean response as above.

Supply `reportId` from the authorized submission, the selected `routeId`,
`reporterId`, `ownerId`, `automationId` and `credentialId`, and the approved
`oneSubmissionSha256` from the original enrollment. Include the same
`binding`, `privateBase`, `savedRevision`, `proposalPath` and `checkpoint`
as in the table. Omit `eventId`, `activityAt`, `claimedVersion`, `runtimeId`
and `enrollment`. Extra fields fail the request.

Take the job and run from the controller and verify the workspace lease,
origin and Git objects independently. Treat a checkpoint in the saved file
as an untrusted digest to compare. Never let the file select the report,
route, enrollment, job or save. The controller checks the checkpoint against
the stored submission using the original receipt's UTC spelling and separately
matches the shared steps to the approved digest. It does this in the same
transaction as the completed assignment check. The result is valid only for
that observation while the automation is active. It cannot authorize a
write, extend a lease or verify a later paused handoff.

#### Identify the writer of a completed save

The runtime can acquire its workspace lease after dispatch. To identify the
writer, verify the saved Git revision, its parent and the proposed change in
a trusted mirror. Run `runtime-controller --resolve-support-save` in the
same private controller environment. Supply the single-submission input
above, omitting only `binding.leaseId` and `binding.originId`. Keep the job,
run, conversation and project from the original controller dispatch.

The controller requires one released lease and origin pair with a write
grant for the proposal. Desktop can refresh the workspace before the job
claims the report. The controller excludes leases released before the claim
and requires the save lease to begin at or after the claim. It rejects a
lease spanning the claim or multiple possible writers. Renewals for the same
pair are allowed.
It checks the stored claim, checkpoint and save against the current active
or paused assignment before returning one line of JSON with `leaseId` and
`originId`. A missing, ambiguous or stale match returns `null`. Stop on
any error or missing match. This lookup leaves the assignment unchanged.
Recheck the full binding in the appropriate phase before acting.

#### Pause a completed single submission

When the owner authorizes a pause for one completed version 1 submission,
the trusted controller can run `runtime-controller --pause-support-submission`
once. Use the same private controller environment and exact single-submission
input as above. Keep the command outside the worker. It needs no GitHub key.

The controller locks and verifies the active assignment and workspace save.
It requires an unlocked automation with no scheduled run and no edits since
dispatch. A later owner edit, including a resume, prevents a stale pause.
It changes only the automation status to `paused`, keeps the route enabled
and rechecks the paused assignment before committing. A second request or a
recurring enrollment cannot perform this transition.

Only exit zero and exactly `{"current":true}` followed by a newline confirm
the commit. On false, error or uncertain output, stop and never repeat the
write. Reconcile the state independently with
`runtime-controller --check-paused-support-submission` using the original
input. Recheck before any handoff. The pause leaves the owner's connection
and any proposal permission unchanged. It grants no permission to publish.

#### Check each Support proposal write

Obtain [proposal consent](#allow-pull-request-proposals) before the report.
After the version 1 job finishes, pause the automation, wait for its lock
to clear and keep the route enabled. Immediately before **each** GitHub
write, have the trusted controller run
`runtime-controller --check-support-proposal`. Supply `DATABASE_URL` and
`INSTAFY_AUTOMATION_GITHUB_APP_PRIVATE_KEY` as for the metadata offer.
Send one JSON object of at most 8192 bytes on stdin, with no extra fields.

| Field | Required value |
| --- | --- |
| `submission` | Exact version 1 input to `--check-support-submission` above |
| `connectionId`, `permissionId` | Distinct UUIDs of the accepted connection and proposal grant |
| `github`, `repository` | The `github` object from the [offer command](#issue-a-github-metadata-offer-on-the-controller) with numeric IDs, and the matching `organization/repository` string |
| `base`, `red`, `head` | Public base, failing regression test and fix commits, each a distinct nonzero 40-digit lowercase hex ID |
| `action`, `number` | `push` or `draft` with explicit `null`, then `label`, `ready` or `arm` (request protected auto-merge) with the exact PR number from 1 to 9007199254740991 |

The controller checks the paused assignment and both grants before and
after live verification of the metadata-only installation. Verification
includes issuing and revoking a temporary metadata token. Proceed only on
exit zero and exactly `{"current":true}`. A reply, revocation, conflict or
check taking 30 seconds or more stops publication. Allow verification to
finish revoking the temporary token even when the observation is stale.
If interrupted, verify token cleanup independently.

The check neither reserves a write nor verifies public Git contents or PR
state. The protected publisher must independently verify its own GitHub
access, sanitized changes, commit chain, branch rules and remote state
against its operation journal each time. After an uncertain write, reconcile
the branch and PR before continuing. Never replay a write or reuse a check.
Revocation blocks subsequent checks. Canceling a pending auto-merge requires
separate authority on GitHub.

#### Record a verified merge and wait for release

For a single submission, a trusted registrar can link an independently
verified GitHub pull request after the job finishes. Pause the automation
and leave the route enabled. Use `runtime-controller --check-paused-support-submission`
to recheck the original claim before each external action. It accepts the
same single-submission input and returns the same boolean shape as the
active check. It requires an unlocked, paused automation and the original
unlinked report. These observations confer no provider permission. After
linkage use only the delivery check below.

Verify the approved repository, proposal, publication journal, protected
checks and exact squash on the protected branch before invoking the
controller. The merge and delivery commands make no GitHub calls.
Keep the registrar and its database access separate from workers. Never
forward a request from a report, workspace file or webhook to these commands.

Run `runtime-controller --record-support-merge` once with the same private
controller environment and size limit. Send one JSON object on stdin with
these fields.

| Field | Verified value |
| --- | --- |
| `submission` | Exact version 1 input to `--check-support-submission` above |
| `repository` | GitHub owner and repository in `owner/name` form |
| `number` | Positive pull request number |
| `head` | Reviewed pull request head, 40 lowercase hex digits |
| `mergeCommit` | Distinct protected squash commit, 40 lowercase hex digits |

The controller rechecks the original claim, enrollment and completed save.
In one serializable transaction it links the change, releases the claim
and records a private receipt. The report stays open. The reporter sees
**Awaiting release**. No message is sent and no job starts.

Keep the exact `linkedVersion` from the JSON response, including all six
fractional digits and the UTC suffix. After commit or a lost response, reconcile in a fresh transaction using
`runtime-controller --check-support-delivery` with the same input. Never
repeat the write. A matching version confirms the link only for that
observation. A null result, error or mismatch must stop further action.
For example, a new reply, a disabled route or revoked subscription can
invalidate the check. Pruning expired workspace grant history after linkage
does not invalidate the receipt. Verify delivery to the reporter's channel
and recheck the case independently before any follow-up or resolution.

### Test the job binding locally

From the repository root, use a disposable, migrated PostgreSQL database
for `TEST_DATABASE_URL`. The first test group uses the controller directly.
The separate CLI check starts a loopback listener and replays the claim with
a synthetic job credential, then reads the shared steps. It requires the
built CLI and runs explicitly.

```bash
pnpm --filter @instafy/cli build
export INSTAFY_SUPPORT_TEST_CLI="$PWD/packages/instafy-cli/bin/instafy.js"
cd packages/runtime-controller
cargo test --locked --bin runtime-controller tests::support_automation_tests:: -- --test-threads=1
cargo test --locked --bin runtime-controller tests::support_automation_tests::built_cli_replays_the_same_support_claim -- --exact --ignored
```

## Schedules and threads

The controller supports three schedule kinds:

- `once` runs at one future `runAt` time.
- `hourly` runs every configured number of whole hours. Every hour is the fastest repeat. Asked for a
  faster one, Octo says so, asks [with buttons](Chat-Activity.md#a-question-with-buttons) what the
  person would like instead, and creates nothing until they pick.
- `weekly` runs on selected weekdays at a local hour and minute in an IANA timezone.

Each run is one prompt. On Instafy AI, an automation that runs every hour can use all of the
[prompts included in any 24 hours](Credits-Billing.md) (20 by default), chat included.

For one-shot schedules, `runAt` accepts an RFC3339 timestamp with an explicit offset or a local
date/time in the supplied IANA timezone. A local time skipped or repeated during a daylight-saving
transition is rejected; provide an explicit offset to select an unambiguous instant. Creating a
schedule or explicitly replacing `runAt` requires a future instant. Resuming without a new
`runAt` preserves the existing overdue-run behavior.

Creating a prompt automation also creates its result conversation and adds the owner as a participant.
Later runs reuse that thread, so results stay together without appearing in an unrelated chat.
Nobody is there to answer a question while a run works. A run that needs a decision takes the option
it recommends when that can be undone, and says in its result which one it took. Otherwise it does
nothing that depends on the answer and ends with the question, which waits in the thread: an answer
there starts an ordinary turn, and the next scheduled run does not wait for one. Claude Code gets
only the automation's own words, so a run on it is not told any of this.
Pausing an automation stops scheduled runs without deleting its configuration or thread.
Deleting one keeps its thread too. A run already at work finishes unless someone stops it, and a run
whose machine is still starting does not begin.
A manual run (**Run now** in Studio, `instafy automations run`) starts one run outside the schedule.
It leaves a paused repeating schedule paused. A one-time schedule has only one run, so a manual run
takes the place of the planned one, and the menu says which run that is. **Resume** plans that run
again as long as its time is still to come.

The owner can update an automation in place through the same controller route that pauses and
resumes it (`PATCH /automations/{id}`) or with `instafy automations update`. In prompt mode, any
subset of the name, prompt, schedule (kind, `runAt`, `intervalHours`, `byDay`, `byHour`, `byMinute`,
`timezone`), runtime mode and provider, and quiet-run setting can change; validation matches
creation. The automation keeps its id and conversation thread, so run history stays attached. The
controller recomputes `nextRunAt` only when the effective schedule or the status changes; editing
the prompt or runtime settings does not move a pending run. A request without any field is
rejected.

## Where a run happens

A space owner can [turn off Instafy AI](Credits-Billing.md#turn-off-instafy-ai-in-a-space)
and still run an automation on a hosted machine with a personal AI connection. Configure
the automation owner's connection before scheduling. If the run would require Instafy AI,
the controller refuses it. Hosted machine and tunnel rates still apply.

`runtimeMode` says which machine takes a run:

- `auto` ("Any machine") takes the space's most recently updated machine that is up, its owner's
  own computer included, and starts a hosted one when none is up.
- `hosted` uses the space's hosted machine and starts it when it is off.
- `existing` ("Default") names no machine. The run goes to the machine somebody's last reply in
  its thread used, while that one is up, else to the one selected in Machines, the owner's own
  selection before the space's. A selected hosted machine that is off is started, and when it can't
  start, [another machine that is up takes the run](Runtime-Machines.md#a-picked-machine-that-is-off).
  With none selected, whichever of the space's machines is up may take it, and the hosted one is
  started when it is off.

An `auto` or `hosted` run that needs a hosted machine takes one of the space's that is up, else one
that is starting. Only when none is does it start one: the one picked for the space in Machines,
else the space's newest one, as a message would start it, so a "Browser session" comes back with its
browser. A picked machine that is off is not started while another is up or starting, where the
team's machine limit could refuse that start.

An `auto` or `hosted` run waits for the hosted machine that was started for it, also while its
owner's own computer is up. When that start is refused or fails, the run ends there: a notice in its
chat says why, and nothing is queued. When the machine was started but hasn't come up after 15
minutes, another machine that is up takes the run, if it is on the owner's own AI. One on Instafy AI
waits while the machine is asked for again, and fails with a notice in its chat once it has been
queued for 30 minutes ([after a start that never came up](Runtime-Machines.md#waiting-on-the-runtime-limit)).

Instafy AI never runs on a person's own computer (see [Credits and billing](Credits-Billing.md)).
When an `auto` run on Instafy AI comes to its owner's computer, it goes to the space's newest
hosted machine that is up instead, or to one started for it. That machine works from the space's
saved version, so the run does not see files changed on the computer and not saved to the space
yet. If the machine cannot start, the automation's last error says why and nothing is queued. A
run that Instafy AI would refuse anyway, such as one over its owner's daily limit, is refused
before any machine is started. The run moves as a whole, its agents on the owner's own AI too.

An automation whose settings name a self-hosted provider, or whose agent is set to run on a
self-hosted machine, asked for that machine: its run on Instafy AI is refused, with the reason as
the automation's last error. An `existing` run on Instafy AI is treated as a chat message is: it
leaves a computer that was selected only because it connected, and is refused on one its owner
picked in Machines.

## Reviewing scheduled work in Studio

Automations is a primary space navigation item. Each scheduled row separates its schedule state, next run,
last launch attempt and launch error from the latest attributable turn. **View thread** opens
and activates the result chat, updating browser history so Back returns to Automations. It does so
for an automation made a moment ago too, before the chat list has its thread.

The thread is a chat of its own. It never takes the place of a chat you have open and haven't sent
anything in yet, such as a new space's first one, and it isn't the chat a space opens on by itself.

The panel loads one shared page of up to 100 recent runs per account and space. Live updates
only enrich runs returned by that authorized query. If access is denied, history is unavailable,
or the relevant turn is outside that page, the UI says details are unavailable and offers the
thread. Missing history does not prove that an automation never ran. When a later read fails, the
runs already shown stay.

**Turn completed** describes execution status, not whether a bug was fixed or a change deployed.
The latest update remains visible for context, including when it reports a blocker. Existing
private result conversations remain private.

The list reads itself again while a run is being started, when the next one is due and when you come
back to the page, so a new run shows up without a reload. Until then its row says **Starting a
run…**. That can take a minute when a machine has to start first. After three minutes without input
the list rests, and the next click, key or scroll reads it again.

**Delete** asks first. While a run of the automation works or waits, the dialog offers to stop it
too. Otherwise that run finishes, and its result appears in the thread. It only ever stops the
automation's own runs and the agents they started, not what somebody asked in the thread themselves.
Like **Stop** in the chat, it also pauses a goal set in that thread. When the dialog can't learn
within a few seconds whether a run is in progress, it says so, and you can delete all the same.

The editor takes an interval in whole hours. When a repeat needs at least half of the prompts that
Instafy AI includes each day, the editor says so, unless the selected agent uses your own AI subscription.

A one-time automation that has run can still be renamed or reworded, which doesn't run it again. Once
its time has passed there is no **Resume**: **Run now** starts it at once, and a new time in **Edit**
turns it back on.

## Share results with your team

For prompt mode, an automation's result conversation is private to its owner by default. Other
members can see the automation record (status, next run, last error) but not the result threads. An automation can opt
in to sharing so its result conversation becomes visible to anyone with access to the space.

The choice is stored as `resultVisibility` in the controller API, backed by the
`automations.result_visibility` column. It is an enum:

- `private` (default) keeps the result conversation owner-only.
- `team` makes the result conversation team-visible.

Internally `team` maps onto the conversation `public` visibility. The conversation list gate shows
any non-private thread to members with project access, so a shared automation's results appear for
teammates while the automation stays owner-managed. "Team" means visible to anyone with access to
the space; it is not world-readable, because listing is still gated by project access.

`resultVisibility` is accepted on automation create and update, validated to `private` or `team`,
and returned on the automation record. Updating it also updates the existing result conversation's
visibility so past and future runs follow the current setting. The CLI exposes this through
`instafy automations create --share-results` and
`instafy automations update <id> --share-results | --no-share-results | --result-visibility <private|team>`
(see [CLI](CLI.md#share-results-with-your-team)).

## Quiet runs

For prompt mode, quiet runs are opt-in through `silentWhenNothingToReport` in the controller API, backed by the
`automations.silent_when_nothing_to_report` column. The option defaults to `false`, including for
automations created before the option existed.

In Studio, enable **Only notify me when there’s something to report** in the automation editor.
The CLI exposes the same setting at creation time (and later through
`instafy automations update <automation-id> --silent-when-nothing-to-report` or
`--no-silent-when-nothing-to-report`):

```bash
instafy automations create \
  --space "<Project ID>" \
  --name "Dependency change check" \
  --prompt "Check whether dependency versions changed and report the changes." \
  --schedule-kind weekly \
  --days mo,tu,we,th,fr \
  --time 08:00 \
  --timezone "Europe/Vienna" \
  --silent-when-nothing-to-report
```

When the option is enabled, a run is silent only when it succeeds and the agent answers with
exactly `NO_RESPONSE`, its decline signal. The controller does not persist that sentinel, so the
conversation receives no completion result message and no result push notification is sent for
it. The scheduled prompt and any execution telemetry remain observable. The sentinel contract is
shared with [group conversation participation](Group-Conversation-Participation.md), but silence
remains scoped to the opted-in automation.

An agent works before it answers. What it says on the way ("I'll check the versions first.", which
both engines mark with the phase `commentary`), its steps and its to-do list are no result: they
notify nobody, add no reply to Home and leave the thread's place and preview in the lists as they
were.

The run's own thread shows it like any other automation's: at work, or waiting for its person's
computer, with **Stop** or **Start**. It ends there with "Nothing to report." in place of an
answer, also when the agent declined at once. That line is a status message with
`presentation.hidden` and `details.kind: "nothing_to_report"`. Whatever counts, previews or
searches messages leaves it out, so it is never unread, and the next run's agent does not read it
as an answer it gave. Studio shows it only as the end of its turn.

Silence never applies to these cases:

- The agent answers with a real summary or other text, even when `NO_RESPONSE` follows it. A model
  that does not mark what it says on the way has answered with the first text it writes.
- The run fails or returns an error.
- The agent produces empty or absent output without the explicit sentinel; the controller keeps
  the normal completion placeholder so unexpected breakage remains visible.
- The automation has the option disabled; existing behavior is preserved.

## Auditability

Quiet affects conversation delivery, not execution records. The automation still records its last
attempt and error state, and the associated run and job still reach their normal terminal status.
The explicit decline bookkeeping is also retained: the job and the run are marked as declined and
the job's summary keeps the sentinel, while the Automations page reads "Nothing to report." as the
run's latest update. Operators can therefore distinguish a
successful run with nothing to report from a run that failed, even though the successful decline
created no completion chat message.
