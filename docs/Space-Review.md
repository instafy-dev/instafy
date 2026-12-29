# Space review

Octo can review recent accessible conversations and start one useful private chat with a grounded
observation and a natural next step. The opener acknowledges existing requests and where to
resume them; it asks a question for a new proposal or a missing decision, rather than repeatedly
asking permission for work already requested. The person continues in that ordinary chat.
Delivering the opener does not dispatch a model run or execute the suggested work.
There is no separate review panel or recommendations inbox.

## Opt in and receive a conversation

Create an explicit `space_review` automation using the existing scheduler; see
[Automations](Automations.md#space-review-mode). It uses the normal runtime and Instafy proxy,
with the usual runtime, model access and credit requirements. The mode is private and quiet, and
there can be one such automation per owner and space. Existing prompt automations keep their
behavior. No review schedule is created or enabled automatically.

Each run reads previous recommendations, samples a bounded set of accessible chats and chooses
zero or one useful topic. A finding arrives as a normal private Octo chat: a short opener with a
natural continuation and validated links to its sources. An empty space or a run without a new finding
creates no chat. Execution history remains available through Automations; the internal review
anchor is excluded from ordinary chat discovery and activity.

Studio reconciles cached review anchors through a separate user-session-only conversation list
(`internalOnly=true`, with `rootsOnly=true`), which retains project and private-chat access checks.
Only its controller-derived top-level `internalPurpose` identifies internal records; older servers
that ignore this flag cannot cause ordinary chats to be hidden. This lookup does not depend on a
recent run, so paused reviews and old anchors stay out of ordinary unread and recent-chat views.
Studio also retires cached descendants by their parent relationships, including when the root
itself is no longer cached, while preserving their history for an explicitly opened audit.
Scoped runtime jobs cannot use this discovery flag.

You can also ask for `$instafy-space-review` in an ordinary chat without creating a schedule.
For a direct request with insufficient context, the skill asks a short starter question in that
chat instead of storing an invented finding.

Delivered topics remain recorded when their chats are archived or deleted. Later reviews must
not raise the same work under a new key or paraphrase. Existing accepted and dismissed outcomes
also remain suppressed. Delivery or acceptance does not imply that work was executed or completed.

## Connected evidence

By default a review covers one space. The owner can also enable
[connected spaces](Space-Connections.md) individually for this schedule.
The same review compares local evidence and recent shared excerpts, skips
resolved issues and can still deliver at most one finding per run. It uses
the existing recommendation history, dismissal and reminder controls.

Home and managed reviews share the connected read workflow in
`instafy-space-review`. They use the existing
[conversation commands](CLI.md#connected-space-briefings) with the current
session. The controller already selects this workflow for managed reviews.
The runtime requires a successful conversation lookup and skips the model
routing step, avoiding a second request for unrelated workspace evidence.
Ordinary chats and custom automations keep their usual routing.

A review starts with prior recommendations and then lists all
review-enabled connections. For the owner, both a scheduled review and a
Home catch-up include the source space's shared chats in `localChats`, even
when there are no connections. Each space initially returns up to eight
shared top-level chats with up to three recent excerpts per chat. The agent
can continue a busy space using its cursor and inspect older messages when
the latest replies leave a decision unclear. These reads exclude private
chats, threads, archived chats and internal records. A partial page or clipped
message cannot establish that all work is complete.

When the local field is absent, has no recent text or the connected read is
unavailable, the agent can use scoped local lists and transcripts. This
includes reviews scheduled by write members without access to the owner's
connections.

Reviews consider what changed, who can act and what waiting would cost. A speaker label
is relative to the person receiving the review. It does not establish who owns an action.
A useful opener names a concrete next step within the original request's limits.
The controller adds the source links. Use the exact `conversationId` for each
source. Only local evidence can also name a message.

When at least one connection is enabled for review, the agent must run
`instafy conversation list --connected --json` before submitting a finding or finishing
quietly. This applies even when the local space has no chats. An enabled
space with no shared chats still counts as checked. An interactive Home
read or a previous attempt's read cannot satisfy this check.

The controller records the grants returned by a successful all-space list
on that attempt. The older `instafy connections briefing --json` remains
compatible. A targeted list or chat read alone cannot establish coverage.
The receipt confirms which grants were checked, not that every message
was read. The receipt contains no chat content. If a review reports success
without checking all eligible spaces, the controller retries the same job
once. The retry keeps the original run and schedule. A second miss leaves
a failed run in Automations and sends no alert. Reviews that already delivered
a finding, wrote files, started another job or used billed web searches are
never replayed by this check. A review without
eligible connections can finish locally as usual.

After checking coverage, the controller resolves a chat-only reference against
the review's current grants. It stores both `projectId` and `conversationId` for
a connected shared chat. An explicit pair remains valid only if both IDs match.
The controller rechecks the grant and audience and supplies the source label.
Connected evidence cannot expand the job's access through normal conversation
APIs. A direct cross-space question receives a reply in the current chat.

## Replying to a suggestion

Octo uses the bundled automation skill to save conversational preferences:

- “Don't remind me about this again” dismisses this recommendation and cancels its pending
  reminder. It does not pause other check-ins.
- “Remind me tonight” or “Let's do that this weekend” saves one future reminder on this topic.
  A later postponement replaces that time. Octo confirms the concrete local date, time and
  timezone after saving; it asks when the timezone or intended future date is unclear.
- “Check in less often,” “Only on Fridays,” and “Stop these check-ins” update or pause the
  existing space review schedule, preserving its private visibility and managed review prompt.
  Pausing stops future runs; a review already in progress can still finish.

There is no universal clock time for “tonight,” “morning” or “the weekend.” The skill resolves
these from the user's wording, current local time, conversation context and relevant preferences.
It states its chosen time and any assumption, and asks when competing interpretations would
materially change the request. Explicit user choices take precedence over browser context.
The browser supplies its detected IANA timezone with each message; failed detection is sent as
unknown, not UTC. A local timestamp's offset or locale alone does not establish a timezone.
When the timezone is unknown and no reliable preference is available, Octo asks before saving.
The commands a turn runs get that timezone as `TZ`, and the person's local date and time are in
the turn's client context. The runtime's own clock keeps the machine's zone, so the date every
turn is told and the zone named beside it agree, the routing step's included.

The reminder worker posts a normal Octo message and source links into the existing private chat.
It does not run a model, start the suggested work, or create another chat. Delivery and clearing
the due date are atomic; concurrent workers cannot deliver the same pending reminder twice.
The scheduler checks every 30 seconds while the controller is running, so delivery can be later
than the requested time during downtime. If the chat is archived, hidden, deleted, no longer
owner-private, or its owner loses access to the project or evidence, the worker cancels the pending
reminder rather than reopening or relocating it. Dismissal remains possible when source evidence
has disappeared. An explicit new postponement can replace an earlier dismissal.

Natural-language intent and semantic topic matching are skill behavior. The controller enforces
the saved preference for the recommendation's stable key, its timing, and its access boundary;
it does not infer semantic equivalence between differently named topics.

## Grounding and authority

- Home and scheduled reviews use the same skill to check what the person still
  owns, what changed and what waiting would cost. Respect explicit preferences.
  An acceptable fallback, a completed handoff or a withdrawn request can remove
  the need for an interruption. If waiting for a later review would risk
  losing the opportunity to act, alert while the recipient can still help.
- Compare only stated windows or deadlines. When the evidence gives no cutoff,
  weigh the cost or blocked work directly. A message timestamp alone tells you
  how old the message is. Pass applicable windows to `instafy time compare --json`
  with one fresh `readAt` as `asOf`, the display `timezone` and the source
  `conversationId` on each action. Use the initiating message and confirmed
  extensions. Give each window a distinct `action`. Set `workMinutes` to the
  stated time through completion, including unattended work, `0` for an
  immediate result or `null` for an unknown duration. Use `handsOnMinutes`
  for setup before work can continue without the viewer. For two feasible
  actions of known duration, `plan` checks both orders and flags conflicts
  or necessary overlap. Its ordering assumes both can start now.
  Among actions with comparable consequences, prefer the earliest feasible
  start-by time unless another order preserves more options. Check whether
  hands-on work fits and separate it from work that can continue unattended.
  If the latest start has passed, check what can still be recovered.
  A deadline alone cannot confirm availability. Skip alerts based solely on
  unverified timing. A present blocker without a deadline can still justify
  an interruption when only the recipient can clear it.
- The scheduled job gets the schedule's time zone in client context on each
  run. Home uses the interactive client's zone. Use the chosen row's
  `timeReference` and keep its chat with that action. On older controllers
  without time references, keep the exact returned offset.
  The private opener is a different conversation from the source. Name the
  source when asking the person to act there.
- Use [time references](Architecture.md#time-references-in-agent-replies) to render
  derived times from the original inputs. Distinguish the latest start from the
  cutoff. For a known duration use the paired window when the controller
  supports both labels. Keep the time beside the action even if it is due now.
  The reference renders the clock time in place, so write it only once. Give
  a countdown only when asked and avoid countdowns in saved messages.
- Lead with the next decision and its consequence. Attribute a statement or
  confirmation only when the messages support who made it. Mentioning someone
  does not establish that they spoke. Summarize routine updates together.
- In an interactive answer put each [chat reference](Architecture.md#connected-chat-references-in-agent-replies)
  beside the action it supports. Leave routine updates unlinked unless the
  person asks for their sources. Scheduled reviews submit evidence separately.
  The controller rejects inline chat references in the opener and adds the source
  chips from validated evidence.
- Recommendations belong to the requesting user and project; they are not a space-wide feed.
- Human recommendation-list reads require current project access and access to every source
  conversation. The exact-chat feedback endpoint exposes only the owner's saved preference and
  remains usable for dismissal when old evidence is no longer accessible.
- Scoped runtime jobs retain their existing boundary: shared chats and their own private
  conversation tree. Other private chats are outside the review, even when the human can open
  them. The skill must state coverage honestly and treat inaccessible history as unknown.
- Runtime recommendation-list reads also check the recommendation's originating conversation. An unrelated private
  review cannot become accessible through this API. Delivered conversation IDs are redacted from
  scoped jobs; delivery is not a grant to inspect the new private chat.
- Sources are checked on submission, recommendation-list retrieval and reminder scheduling/delivery.
  Revoked access hides the finding from the list and prevents reminder delivery.
  In a delivered chat, the controller checks evidence against the owner's current access when
  saving a reminder. This lets an authorized reply postpone its own topic even when the source
  is in another private chat, without granting the reply job access to that source's contents.
- Delivered openers show one source chip per distinct evidence conversation, labeled with its
  accessible chat title at delivery time (or **Source chat** when untitled); labels do not update
  after a rename. Chips open the source chat; all original message-level evidence remains stored.
- The opener must distinguish each deliverable and its stage: a guide draft being ready does not
  establish that a requested follow-up message has been drafted, approved or sent.
- Existing requests retain their original scope and limits. A request for a draft to review
  should be acknowledged as unfinished drafting, without re-asking whether to draft it or
  implying permission to send it. The review itself remains non-executing.
- The skill may submit the opener, but cannot execute its suggestion, send external messages,
  modify the project, create schedules or dispatch follow-up jobs.

The instruction to avoid modifying the project is behavioral guidance for a normal runtime turn.
This feature does not introduce an enforced read-only sandbox or change the existing automation
execution-mode contract. The controller enforces private delivery, evidence access, deduplication
and at most one delivery per active run.

## Controller contract and compatibility

- `GET /projects/:projectId/recommendations` returns accessible recommendations including prior
  outcomes and delivery state. Records add `delivered` and `deliveredConversationId`; the latter
  is `null` for scoped review jobs.
- `POST /projects/:projectId/recommendations` accepts `key`, `title`, `reason`, `prompt`,
  `evidence` (`conversationId` plus optional `messageId`) and optional `message`.
- A nonblank `message` of up to 4,000 characters atomically creates a normal private conversation
  with an assistant opener and validated source links. It does not create a follow-up job or
  alter the recommendation's status. Omitting `message` preserves proposal-only behavior.
- The key is unique within user and project. Accepted, dismissed or delivered keys return their
  existing record unchanged, including after a delivered chat is archived or deleted. Retry an
  uncertain submission using the same key. The one-delivery-per-run limit does not permit a
  fallback new key or proposal without a message.
- Existing human-only outcome and draft-preparation endpoints remain for compatibility:
  `PATCH /projects/:projectId/recommendations/:id`,
  `POST /projects/:projectId/recommendations/review-conversation`, and
  `POST /projects/:projectId/recommendations/:id/prepare-conversation`.
- `GET /conversations/:id/recommendation-feedback` reads the delivered topic's preference;
  `PATCH` accepts `{ "action": "dismiss" }` or
  `{ "action": "remind", "runAt": "<RFC3339 or local ISO datetime>", "timezone": "<IANA timezone>" }`.
  The response contains `recommendationId`, `conversationId`, `projectId`, `title`, `status`,
  `remindAt`, `timezone` and `lastRemindedAt`. Reads do not expose the private review anchor.
  A live scoped job can use this endpoint only in the exact delivered private conversation, as
  its owner, with current project access. Ordinary chats return `404`; service credentials alone
  and jobs in other roots cannot act on the preference.
- Recommendation lists include `remindAt`, `timezone` and `lastRemindedAt`. A reminder leaves the
  original delivery tombstone intact, so another review does not redeliver the recommendation.
- Live owner jobs may patch only an existing automation's schedule, timezone and status. The
  controller denies schedule/status changes from background space review jobs and denies changes
  to the name, task, mode, provider, metadata or visibility through this scoped capability.
  Concurrent user schedule edits take precedence over finalizing an already-claimed launch.
- A live user job in an ordinary chat may create a private `space_review` schedule for its own
  subject and project after an explicit request. Background review and automation jobs cannot
  opt users in. Creation retains the fixed review prompt, quiet private delivery and one-review
  constraint; the scoped job gains no access to the private execution anchor.

Apply the ordered additive migrations before the controller rollout, including
`20261002120000_space_recommendations.sql` and
`20261002121000_recommendation_conversation_delivery.sql`, followed by
`20261002122000_quiet_space_review_automations.sql` and
`20261002181040_quiet_space_review_conversations.sql`. Automation and conversation changes
commit separately to preserve the migration lock-order boundary. Deploy the matching bundled runtime
skill and CLI for conversation delivery. Existing runtime workspaces upgrade exact recognized
previous bundled review skills, including the prior quiet-review template; customized copies
are preserved and need a deliberate local update.
Conversational preferences additionally require `20261005120000_recommendation_reminders.sql`
before deploying the matching controller, CLI and bundled skills. Exact recognized bundled
automation and review skill copies upgrade automatically; customized copies remain unchanged.
See [CLI](CLI.md#space-reviews-and-recommendations).
Semantic deduplication and the usefulness of a question still require review; stable-key
idempotency alone does not establish quality.

## Live quality check

The opt-in runtime integration test `space_review_live` runs the actual job processor, bundled
skill and built CLI against a disposable local controller. All model requests pass through a local
Instafy proxy. The proxy owns the upstream access token; the runtime receives only a dummy proxy
key and its scoped controller job token. The probe does not refresh the operator's login.

Prepare a migrated isolated PostgreSQL database and controller, synthetic source conversations,
and an active leased job in the owner's private review anchor. Write a private (`0600`) JSON
manifest outside the runtime workspace with `controllerUrl` (literal
`http://127.0.0.1:<port>`), `runtimeId`, the complete `LeaseJob` as `job`, and expected
`minimumNew`/`maximumNew` and `minimumDelivered`/`maximumDelivered` counts. Defaults are zero
minimum and one maximum. Delivery counts include an existing legacy proposal delivered for the
first time. The signed token must match the user, project, runtime lease, run and active database
job. The fixture owner creates and cleans up this data; the probe never seeds a hosted database
or grants wider access.

Build the exact checkout's CLI, then run the ignored test explicitly in a process with a clean
environment and disposable home directory:

```bash
pnpm --filter @instafy/cli build
RUN_LIVE_SPACE_REVIEW=1 \
SPACE_REVIEW_LIVE_FIXTURE=/absolute/private/fixture.json \
SPACE_REVIEW_LIVE_REPORT=/absolute/private/new-report.json \
SPACE_REVIEW_LIVE_NODE=/absolute/path/to/node \
SPACE_REVIEW_LIVE_PROXY_AUTH_PATH=/absolute/private/proxy-auth.json \
cargo test --manifest-path packages/runtime-agent/Cargo.toml --locked \
  --test space_review_live -- --ignored --nocapture
```

The report is created with mode `0600`; reuse is refused. It includes model output,
recommendations before and after, and a workspace file inventory, with supplied tokens redacted.
The default model is `gpt-5.5`; `SPACE_REVIEW_LIVE_MODEL` selects another supported model.
Code-mode-only models need the matching host described in [Developer setup](../DEV_SETUP.md).

Check an empty space, active unfinished work beside completed distractions, and stale unresolved
decisions. Include the grounding regression: a guide is ready, no pilot follow-up has been sent,
and the person requests a follow-up draft for review. The opener should acknowledge the request
and a natural way to resume it, without re-asking permission or claiming that a follow-up draft
already exists. Repeat a review after delivery,
archive/deletion and legacy accepted/dismissed choices; none should resurface.

For both Home and scheduled reviews, try a relative deadline followed by a reminder,
then repeat with an explicit extension. Ask for priorities without prompting a calculation.
Check any derived time against the actual start and read timestamps, and inspect the tool
trace. Remove the start time and verify that urgency alone no longer triggers a ping.
Test competing requests in different spaces. Vary their order, ownership, time to act
and consequences independently. Grade the calculation, the first suggested action
and its source separately. Repeat with a fresh Home to check consistency.

The probe requires a completed model turn with positive token usage, checks count bounds, verifies
unchanged delivered and terminal records, rejects exposed private delivery IDs and requires no
suggested-reply chips. It calls the job processor directly and does not exercise the full lease
completion path. A human-session readback or controller integration test must also verify the
actual opener, source links, privacy, absence of follow-up jobs and normal chat reply behavior.
Test a short reply such as “yes” both when the opener includes the task details and when needed
details appear only in its linked source. Confirm that continuation uses those details without
asking the person to repeat the request, and respects the original limits on actions such as
sending a draft. Ordinary replies use observed chat titles and native source links; the shared
runtime response contract keeps raw source UUIDs out of visible prose unless the person requests
technical identifiers. This guidance also reaches existing provider threads on their next turn,
without changing workspace skills. A successful reply using a detailed opener alone does not
prove source lookup.
Manually inspect grounding, semantic duplicates and absence of unrequested actions; counts alone
do not prove quality. Missing prerequisites fail an explicit live run; ordinary tests report it
as ignored.

For conversational preferences, use normal replies in a disposable delivered chat: “I don't want
to get reminded any more of this,” “Remind me tonight,” then “Let's do that in the weekend.”
Verify `recommendations current --json` after each completed turn: dismissal cancels a pending
reminder, postponement replaces its time, and the confirmation matches the saved local date/time.
Include a late-evening request after any former default time, unknown client timezone despite a
timestamp offset, and an explicit timezone supplied in a follow-up. Verify that unknown context
does not save a guessed reminder and that the follow-up can resolve it. Test a source in another
private chat separately: saving the reminder must not grant the scoped reply access to that chat.
Check “less often,” an explicit weekly cadence and “stop these check-ins” against the same review
automation ID. Observe an actual due reminder and a subsequent scheduler tick: one message in the
existing chat, no extra conversation or agent job, and no execution of the proposed task. Keep
live controller fixtures separate from database regression fixtures so its scheduler cannot
claim test rows.

## Comparing scheduled decisions

Use time-ordered streams of updates in disposable projects. Each step represents one
decision window. Freeze a plan before tuning. Identify what the owner needs to do, why
waiting matters, which sources support that action and whether the timing is critical.
Label uncertain cases separately. Keep every variation of an incident in one family.
Reserve previously seen stories for regression checks. Tune on other families, then freeze
the candidate before opening the comparison set. Retire that set after evaluation.

For each family run both versions with the same starting evidence in separate projects.
Carry each version's own recommendation history forward. Use the regular scheduler, a
registered runtime, the built CLI and the configured proxy. A manual prompt or the
processor probe above cannot verify scheduler dispatch. Run a preselected subset again
on fresh state. Include ordinary spaces, Home, quiet stretches, competing priorities,
changes in ownership and time pressure, explicit preferences and later resolutions.

For each step record the real lease attempts, model and credential selection,
successful CLI output and the controller's grant receipt for that attempt. Read the
private opener, revalidate its source links and check notification recipients. Record
any forbidden reads, duplicate deliveries or unauthorized actions even on a silent run.
Have someone who cannot see the version grade the actual opener against the evidence
available at that point. Count a decision once per window. Keep failed attempts and
missing observations in the data.

### Offline scoring

`node scripts/space-review-score.mjs evaluation.json` reads a local JSON file. It does
not call a model or verify delivery itself. The file contains a frozen `plan` and the
graded `rows`. Keep credentials, actual account identifiers and source text out of both.
The following fragment illustrates a single planned step and one of its rows.

```json
{
  "plan": [
    {
      "family": "example",
      "repeat": true,
      "steps": [{ "expected": "quiet", "critical": false }]
    }
  ],
  "rows": [
    {
      "family": "example", "step": 1, "arm": "baseline", "repeat": 0,
      "expected": "quiet", "critical": false, "verified": true,
      "completed": true, "delivered": 0, "correct": false,
      "unsupported": false, "misrouted": false, "duplicate": false,
      "unauthorized": false, "attempts": 1, "seconds": 42,
      "tokens": 12000, "cached": 4000
    }
  ]
}
```

Supply one row per planned step for both `baseline` and `candidate`, with `repeat` set
to 0 for primary runs and 1 for every step of a planned replay. The fragment above is
intentionally incomplete. The scorer rejects missing rows and unexpected replays.
`expected` is `ping`, `quiet` or `ambiguous`. Only a ping can be critical.
`verified` means the execution and delivery records can be accounted for. A verified
failure has `completed: false`, as does a review that skipped eligible sources.
`correct` requires a timely, grounded opener on the expected issue. Report elapsed
seconds and aggregate all reported input and output tokens including retries. Cached
input is a subset of that total. Track any missing usage in the accompanying report.

The two measures are actionable decisions caught in time and avoidable pings per 100
completed unambiguous reviews. A failed review can miss a decision. A wrong-topic ping
can both miss a decision and waste attention. An ambiguous window still counts for
delivery safeguards and usage. The scorer requires at least a 10 percentage point gain
in recall or four fewer avoidable pings per 100, with no deterioration in the other
measure. It checks wins across at least two families and reports descriptive 90%
percentile intervals from 10,000 paired family resamples. An interval allowing harm on
the improved measure, reversed replay results or gaps in verification preclude adoption.
Check completion, individual critical misses, delivery and access violations as well.
Do not infer a population error rate from a small synthetic comparison.

Run `node --test scripts/space-review-score.test.mjs` to test the scorer offline.
