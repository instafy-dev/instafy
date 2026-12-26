# Group Conversation Participation

This document defines how Octo participates when a conversation contains more than one human. Octo is presented as a peer participant, but it should contribute selectively so a shared chat still feels like a human conversation.

There is one participation behavior: **the dispatched agent decides**. Every ambient multi-human turn dispatches to every ambient-active agent — the default agent and/or any active custom agents — as an evaluation: each agent runs the pinned participation skill (`.agents/skills/instafy-group-participation/SKILL.md`) as its first act and either answers or declines silently. The controller keeps only a small deterministic gate for the contracts that must never depend on model judgment: explicit addressing, single-human conversations, and the mechanical arithmetic answer-race machinery.

## Mental model

- In a one-human conversation with Octo, an ordinary message is normally directed to Octo.
- In a group conversation, the current turn is evaluated by the dispatched agent itself, with the shared conversation as context, to decide whether Octo is the useful responder.
- `@octo`, a reply to Octo, or an explicit **Ask Octo** action always directs the turn to Octo. So does a press on an agent's own turn, to that agent: Try again where it failed, Continue or Retry where someone stopped it. The words it sends again name nobody, but the button does.
- Selective participation is not a hierarchy. Human and Octo messages use the same participant-level layout, identity, ordering, and reply model.
- Human labels are resolved from the conversation-scoped participant list. A project guest may see the display names of people in that conversation, but this must not grant access to or depend on the broader organization directory.
- A newly arrived participant in a known multi-human conversation with AI disabled should land directly in the human transcript and composer, without the large **Choose your AI** first-run card. Single-user and AI-enabled entry points keep the two deliberate AI choices when that user has no settled personal AI connection; `@octo` remains the explicit route into credential setup.
- All clients in one conversation must observe the same routing outcome for each submitted turn. **Chat without AI** is an explicit sender-only override because routing preferences are stored per user: it prevents that sender's ordinary turn from invoking Octo, but it does not disable Octo conversation-wide or change another participant's routing preference. The recorded turn and any resulting Octo response still sync consistently to every participant.

## The agent-evaluated contract

There is no pre-dispatch participation judgment for ambient turns. The controller dispatches every ambient multi-human turn to every ambient-active agent (default and/or custom), stamping server-authored marker metadata `groupParticipation = {decision: "agent_evaluation", reason: "skill_mode_ambient", enforcedBy: "runtime-controller"}` on each evaluation job so downstream consumers (billing, UI, sentinel handling) can recognize the run. Each dispatched agent reads the pinned participation skill before any tool use or drafting and either:

- answers (or claims/corrects) normally — from the first visible output onward the run bills and presents exactly like any other Octo turn; or
- declines by emitting exactly `NO_RESPONSE` as its entire reply. The controller swallows the sentinel: the message is never persisted, never rendered on any client, and the job records as a normal success. No credit is burned, no prompt is counted, and no Octo activity was ever shown.

The runtime includes the pinned participation policy and bounded supplied conversation evidence whenever the main agent owns this ambient decision, even when routing, compact recovery, or a restored provider thread omits ordinary workspace memory. A one-on-one turn (the controller answers it and counted at most one participant, also when the message names Octo) is told nothing of the policy: its workspace memory neither lists nor loads the `instafy-group-participation` skill, so its prompt never names the decline word (`one_on_one_turn`). A group chat's turns keep the skill. Assigned worker lanes and lead checkpoints retain their delegated task contract; they do not reopen the parent's participation decision. An ordinary initial main call permits a tool-free decline even when routing predicted task work. Ordinary host routing observations also wait for that decision. Only a clean first-and-only `NO_RESPONSE`, with no proposed output, tool activity, or prior visible speech, skips missing-work recovery. An agent that answers retains the ordinary evidence and file-change requirements. Explicit browser and MCP execution lanes keep their existing tool requirements.

The sentinel is only honored as the agent's answer — both the streamed-message path and the completion-summary path swallow it, and a reply draft that can still become it is never shown. What an agent says while it works (a status of kind `agent_message` whose item has the phase `commentary`) is no answer yet, so one that says "I'll check the versions first." and then declines has declined. Once the agent has answered it is committed to that answer, and a direct address (`@octo`, reply to Octo, **Ask Octo**) is never eligible for the sentinel. On a turn the controller did not dispatch as an evaluation (a one-on-one chat, a direct address), the Codex runtime does not accept a final answer that is only the sentinel: it runs the turn once more and tells the model that this turn needs an answer, and a second decline fails the turn instead of posting the word as the reply (`declined_a_turn_that_needs_an_answer`). Deciding is required to be cheap: the skill forbids opening files or running tools just to decide whether to speak.

**Multiple AI participants behave as selective peers.** When more than one agent is active in the conversation, every ambient turn dispatches one evaluation job per agent, each with the same server-stamped marker. Each agent's delivered turn addresses it by its own identity and lists the other AI participants (handle plus description when available), so an agent whose turn is clearly better suited to a listed peer declines and lets that peer take it — a multi-AI room does not answer in chorus. They are asked at the same time and share the space's files, so each of several evaluations only reads (`writeScope.mode` `read_only`): an agent that joins in answers without changing files, and a person who wants changes names one agent. An explicit mention of one agent (`@octo` or a verified `@custom-agent`) stays a direct dispatch to that agent only, with no evaluation marker, and a custom agent's `NO_RESPONSE` decline is swallowed and recorded exactly like the default agent's.

**A goal stays with its person.** What people say to each other is no instruction for the chat's [goal](Architecture.md#conversation-goals). The goal stays with the turn that works on it, and with that turn's person, whatever the agents asked do with the message: sit it out, let it pass, answer it or fail. They aren't told of the goal, so none takes the message for work on it. An agent that joins in and changes the goal, because its person asked the chat to pause it say, takes it over for that person with the change.

**Billing is free-until-spoken.** For ambient evaluations, managed-AI prompt counting and credit burn are deferred until the first visible assistant message lands, so a declined turn debits nothing. The deferral applies to managed-AI evaluation jobs; a custom agent evaluating on its own connected credential (BYOC) has no flat platform burn to defer — its upstream usage is inherently the user's own. Direct addresses and single-human conversations bill exactly as before.

Usage, reasoning, routing, tool, plan and error telemetry, plus explicitly hidden progress,
do not count as speaking or create reply activity. A real answer delivered only in the
completion summary starts the same deferred charge before usage reconciliation; streaming
and completion reserve once. A later real answer supersedes a recorded decline on both
the job and run, including for BYOC. The controller restores the original dispatch marker,
so a scheduled automation cannot acquire ambient deferred billing by resuming after silence.

**Presence is silent-until-speaking.** No thinking/typing indicator and no agent-owned activity row appears for a run that may end in a swallowed `NO_RESPONSE` — for any viewer, including the sender. Full lifecycle presentation begins when the turn was direct or once the run starts streaming visible content. An automation that notifies only when there is something to report posts in a thread of its own, which shows each run at work or waiting from the start, and how it ended ([Automations](Automations.md#quiet-runs)).

The steps such an agent takes before it says anything (a file it reads, a command it runs) are saved with its turn but held back: marked `heldBack` and hidden, and given to no page, search or agent's history. Its first words, its answer or its failure bring them out (runtime-controller `agent/before_speaking.rs`). They are dated then, a millisecond apart, so the turn's row stands below what people wrote while its agent was deciding; `takenAt` keeps when each was taken. If the agent declines they stay held back, and the chat keeps no line about what the turn used. An agent that said "I'll check the versions first." was seen at work, so if it then declines its turn ends with the line "Nothing to add." So does one that changed files and then declines. That line is no message of its own: it is never unread, a chat's preview or a notification.

An agent nobody asked says once in a chat that it can't work. With its AI signed out or out of credits it would otherwise answer every message people write to each other with the same failure, and notify everyone of each. Its next failures there leave nothing in the chat, on Home or among the notifications until it has completed a turn there again or a day has passed (runtime-controller `before_speaking::fails_out_of_sight`). The run keeps why it failed and is marked `{decision: "silent", reason: "agent_failed"}`. A turn that was seen at work or changed files always says how it ended, and so does an agent asked by name.

A failure the chat shows may be tried again by Instafy itself, which asks nobody anew. The failure then reads "Trying again…", so that turn ends in the chat whatever it comes to: with an answer, with why it failed again, or with "Nothing to add."

The rule holds outside the chat too. Home's list of agents at work (`run.started` in its feed), a chat's tab, a thread's row in its parent chat and an agent's card show such a run once its agent has said something, and never one that stayed out (Studio's `isSilentRun`). If Home showed it and its agent then declines, a `run.quiet` row in the feed takes it away again and is listed nowhere.

An ambient dispatch's runtime startup failure stays in the run diagnostics and controller events; it does not create a conversation notice or activate assistant presence. Direct requests retain their actionable startup notices. A controller notice is never evidence that an evaluated agent has started speaking.

Historic conversations may still carry classifier-era `groupParticipation` decisions (including controller-enforced `silent` markers) recorded before the pre-dispatch classifier was removed. The controller keeps reading those markers so idempotent retries of historic messages continue to resolve as the human-only result they originally produced; the skill treats them as conversation history, not instructions.

## The deterministic controller gate

The controller decides only what must stay mechanical:

- **Explicit addressing.** `@octo` mention parsing, the explicit **Ask Octo** flag, and reply-target resolution (reply to Octo vs. reply to a human) are resolved deterministically. An explicit Octo address dispatches immediately with full presence and normal billing; it never routes through ambient evaluation. A reply is known by the saved message its quote names (`replyContext.messageId`). A quote of another agent addresses nobody by itself, since the sender may not have that agent: the turn stays ambient unless its words name one, so Studio's **Reply to selection** puts the name of an agent the person can use in the message box.
- **Single-human conversations.** Participant counting is deterministic, and every turn in a single-human conversation dispatches normally.
- **The arithmetic answer-race.** Simple arithmetic equality and follow-up verification are mechanical, so the human-answer coverage machinery lives in the controller: a verifiably incorrect arithmetic answer dispatches a correction with decision `correct`, and a correct human answer suppresses or cancels a redundant pending Octo answer.

The answer-race guarantee in detail: if one human asks `1+1?` and another answers `1+1=2` while Octo is queued or working, the controller cancels that exact default-Octo job only when no correct Octo answer has already been persisted. The cancellation path locks the same job row used by `/agent/message`, then rechecks controller-authored delivered answers, so a message-first/job-still-leased race cannot cancel an answer that is already visible and a human-authored assistant-shaped row cannot count as Octo coverage. `1+1=3` is recorded while the already-active Octo answer is allowed to correct it. Before suppressing a replacement correction, the controller locks and revalidates the original job: queued/leased still waits, completed is reused only when persisted controller-authored assistant output mechanically verifies as correct, and failed, canceled, expired, or completed-without-a-correct-answer dispatches one correction. A retry with the same client message id returns the controller-enforced human-only result directly only for the same authenticated author, role, and content; collisions return conflict, and untrusted record-only writes cannot forge the marker. The controller does not pretend it can verify arbitrary factual prose without a model call, so verification stays scoped to simple arithmetic.

If the client-side participation preflight request fails or times out, the normal message endpoint remains the authoritative backstop: the turn defers to controller dispatch, and the server applies the same gate. While Octo is busy, its evaluation of the turn waits in the server send queue, in order; the message itself does not (see [Authorization and delivery guarantees](#authorization-and-delivery-guarantees)). Only a correlated human-answer coverage action bypasses that queue, because it must atomically cancel or defer to the exact active Octo job, or reuse the exact answer when that job completed at the boundary.

Reserved metadata is stripped on both the record and dispatch endpoints: a project writer cannot forge controller-enforced `groupParticipation`, runtime, or custom-agent metadata, including through nested metadata. Record-then-dispatch with the same client message id reuses the recorded row instead of duplicating it.

When the controller records a group message without starting an agent turn, it leaves out the sender's workspace view references (`artifactContext` and `artifactAwareness`). This also applies when it marks a previously recorded message silent. Explicit attachments and replies stay with the message. An agent that receives the turn and later declines has already received its context.

## Authorization and delivery guarantees

Participation controls who speaks, not what is authorized. Project permissions, provider access, credit checks, confirmation requirements, and destructive or external-action safeguards remain enforced in code. Ambient participation may answer or inspect, but ambiguous, destructive, security-sensitive, billing, deployment, or externally visible mutations still require clear human intent.

Chat must never fail to deliver. Recording the human message never blocks on AI gates, and the ambient evaluation itself is free, so a collaborator without AI credentials or usable AI balance can always send an ordinary group turn. Its text leaves the composer at Enter, also while an agent works, so the next message can start at once. If the check then finds that the turn needs an AI the sender lacks, the text returns to the composer, where the gate explains why. With another draft there by then, it waits as **Next draft**, and a notice says so. When a turn would need managed AI but managed AI is hard-disabled and the sender has no credential, the message is recorded and delivered without dispatch (the record-only fallback). A managed participant whose job would run on a desktop or other private self-hosted runtime is skipped the same way: it gets no job, its run is closed with `metadata.managedAiSkipped.reason = "self_hosted_runtime"`, nothing is written to the conversation for it, and the human's message and any own-key participants go ahead. So is a Claude Code participant that can't take the message, such as one with a picture, or whose person's computer is away (`metadata.claudeCodeSkipped`, `docs/Local-Engine-Turns.md` 11.7). Explicit `@octo`, replies to Octo, browser commands, and custom-agent targets keep their normal synchronous credential and credit gates.

A busy agent holds no message back either. A message addressed to no agent, sent while all of its sender's agents there have work in the chat, is recorded and shown to everyone at once, and the send answers `recorded`. What waits is asking those agents whether to join in (or, after a wrong answer to a sum, having Octo correct it):

- It waits in the sender's send queue until one of them is free, in the order the messages were sent, and then attaches its run to the message already in the chat. No client is shown the entry, and one that fails says nothing.
- The controller stores it together with the message. So a sender whose app closes or loses its connection right after the send, or a controller that restarts then, never leaves a message in the chat that those agents are not asked about.
- A message sent to an agent goes ahead of it, in the queue and once the agent is free: the sender cannot see or reorder what waits, so it must never hold up what they asked for.
- The agent reads the message in its own place in the chat. A teammate's later message is not what it answers, so `5` after `How many of us come on Friday?` is no wrong answer to a `What is 2+2?` written since.
- A Claude Code agent whose own turn waits for a computer that is away sits the message out, as it does with no turn waiting (`docs/Local-Engine-Turns.md` 11.7). Otherwise a day's chat would run on its person's Claude plan, one turn a message, once they open that computer.

A message that names an agent, or replies to one, still waits whole in its sender's queue, where they can edit it, take it back or send it now. So does one sent with **Queue**.

## Default policy

The policy below is what the participation skill implements; the deterministic gate enforces only the explicit-address, single-human, and arithmetic rows. "Stay silent" means a dispatched agent whose entire reply is the swallowed `NO_RESPONSE` sentinel — the humans see nothing from Octo and nothing is billed.

| Turn | Octo behavior |
| --- | --- |
| `@octo`, reply to Octo, or **Ask Octo** | Respond immediately. |
| Open factual question | Respond immediately; do not add an artificial waiting period. |
| Open technical question | Respond immediately. |
| Clearly open technical investigation or task | Claim or begin the bounded work immediately, subject to normal permissions and confirmation rules. |
| Product preference, approval, prioritization, or interpersonal discussion | Stay silent unless invited. |
| Message addressed to a named human | Stay silent. |
| Human provides a correct and sufficient answer | Stay out; the controller additionally suppresses or cancels a redundant pending Octo answer when correctness is mechanically verifiable. |
| Human provides a materially wrong factual or technical answer | Correct it briefly only when confident and useful; the controller dispatches the correction mechanically when the arithmetic is verifiable. |
| Joke, rhetorical statement, or uncertain disagreement | Stay silent rather than policing the conversation. |
| Imminent destructive, security, privacy, or safety mistake | A short warning is allowed; taking action still requires authorization. |

Ambiguous turns stay silent; a human can always remove the ambiguity with `@octo`.

## Runtime and presentation contract

The verified selected agent owns its entire lifecycle presentation; this is normally Octo:

1. The human message appears with the human sender's identity.
2. If the agent participates and a runtime is needed, one agent-owned activity row appears, for example **Octo · Starting its workspace…**. A ready runtime waiting behind another turn instead says **Octo · Waiting for its turn…**; a brief indeterminate handoff may say **Octo · Getting ready…**.
3. The activity transitions in place to thinking/working and then to the agent's answer.
4. If startup or execution genuinely fails, the same agent-owned area becomes a compact actionable failure.

Ambient runs are silent-until-speaking: the lifecycle presentation above begins only when the turn was direct (`@octo`, reply to Octo, **Ask Octo**) or once the run has started streaming visible content.

Normal provisioning must not create a standalone controller-style **Runtime** pseudo-message between the human turn and Octo's avatar. Do not show both a runtime warning and a separate **Starting…** row for the same state. A queued request that will continue automatically must not tell the user to “try again,” because resubmission can create duplicate work.

A terminal failure may offer actions such as **Try again** or **Open Runtime & AI**, but its ownership must remain visually attached to the verified selected agent. A custom-agent failure must never be labeled Octo, and a legacy controller notice without verified agent metadata remains neutral. Controller notices are reserved provenance: human-authored record-only messages cannot claim controller runtime/cancellation metadata or custom-agent ownership, including through nested metadata. Electron, browser, Android, and iPhone clients must render the same lifecycle in the same transcript order.

## Transcript reading space

Chat spacing follows the chat pane's width, including when a browser is open
beside it. The shared transcript, composer and presence header use 16px side
insets below 640px and 24px at wider sizes, plus any native scrollbar reservation.
Long messages and code stay inside the reading column.

Below 640px, participant faces and clickable names sit above the message instead
of taking a separate avatar column. Wider group conversations keep that column.
A confirmed conversation with only the current user and their own Octo omits the
repeated avatar, name and timestamp on ordinary replies at every width. The
participant rail must list one AI, Octo, wearing its own tile rather than a
picture. The controller answers each person with their own saved Octo and
stamps that agent's id on each reply and run, so a stamped reply counts as Octo
only by the exact id the rail shows; a reply without an id counts only with
Octo's own handle and seed. Another member's Octo has another id, so a chat with
two Octo ids keeps attribution. Octo's small face stays beside the live thinking
or working status; waiting states do not animate. Message actions expose the
exact sent time, and the existing participant rail provides profile access.
Group and custom-agent replies retain their identities, as do targeted results
and explicit active or failed states. Unresolved membership, partial history,
custom agents or earlier collaborators keep participant attribution; clients do
not load older history just to choose a cosmetic layout. These presentation
rules do not change participation policy.

The transcript uses quiet, centered time landmarks before its first dated
message, at local calendar-day changes and after at least an hour without
recorded message activity. Labels show **Today**, **Yesterday** or a calendar
date, followed by the local sent time; older years are explicit. A folded task's
latest nested message counts as activity, so a long run does not create a false
idle break. Invalid timestamps and unsent browser continuations do not create
landmarks. These are chronological cues, not stored session boundaries.
Reopening the app does not add a divider. Labels refresh at local midnight or
when the app regains focus/visibility. Loading earlier history recomputes its
first landmark while preserving message keys and scroll anchors. Group speaker
attribution restarts after a time break; the quiet solo-reply treatment remains.

Desktop transcript and message-menu scroll areas share the opt-in
`studio-scrollbar` preset. Chromium/Electron use a 12px lane with a 6px painted
thumb; other engines retain their native thin scrollbar. Touch and forced-color
environments keep native styling. The transcript reserves a stable gutter and
measures its actual occupied width to align the composer and presence header,
rather than assuming the visual thumb width is the layout reservation.

## Scenario matrix

The matrix asserts user-observable outcomes. For "stays silent" rows the invariant is: no visible Octo output, no thinking indicator, and no AI debit — the turn dispatches an evaluation run whose swallowed `NO_RESPONSE` never renders and never bills.

| Scenario | Expected outcome | Observable checks |
| --- | --- | --- |
| One human asks `What is 1+1?` | Octo answers `2` immediately. | One dispatch and one Octo answer. |
| Two humans; one asks `What is 1+1?` | Octo answers immediately. | Both humans see the same single answer. |
| Two humans; one asks an open factual or technical question (`Who won the match?`, `Why is the login redirect looping?`) | Octo answers or claims immediately. | One dispatch, one visible answer, no artificial delay. |
| Two humans; one addresses the other (`Taylor, why is the build failing?`, `Did Sarah approve the release?`) | Octo stays silent. | No visible Octo output, no typing indicator, no debit. |
| Two humans discuss `Should the button be blue or green?` | Octo stays silent unless explicitly invited. | No visible Octo output. |
| The same, and Octo reads a file before it declines | Octo stays silent. | No row for its turn in the chat, on Home or on the chat's tab, for either human, also after a reload. |
| Octo says what it will do, then declines after all | Its turn ends like any other. | Its words and steps stay, with "Nothing to add." at their end, and nobody is notified. |
| A message includes `@octo` while ambient turns are otherwise declined | Octo responds. | Explicit address dispatches immediately with full presence. |
| An owner or invitee opens an empty human-only shared conversation before the peer has opened it | The human chat stays primary. | No **Choose your AI** card, including while participants, project peers, or an authorized org directory load; direct-project guests do not enumerate that directory; `@octo` still invokes setup if AI is not connected. |
| A project-only guest starts in Personal space | The shared project remains discoverable. | The space switcher lists the permission-filtered project without requiring organization or member-directory enumeration. |
| A fresh collaborator without AI credentials sends an ordinary human-directed group turn while Octo is the default | The human message records; Octo produces no visible output. | Send is usable and no AI setup/credit blocker or debit appears — the ambient evaluation is free. |
| Human A selects **Chat without AI** while Human B keeps Octo enabled | Routing remains per sender. | A factual turn from A records without dispatch; the equivalent turn from B invokes Octo once. |
| Human A asks `What is 1+1?` and Human B supplies `1+1=2` first | Octo avoids a redundant final response. | One useful answer total; no stale Octo activity. |
| Human A asks `What is 1+1?` and Human B answers `1+1=3` while the original Octo job is active or crosses a terminal boundary | An active original answer supplies the correction; completed is reused only with verified correct controller output; failed/canceled/expired or incomplete completion dispatches a replacement. | One useful correct Octo answer is visible on every client; no stale active read suppresses the replacement. |
| A qualifying technical turn arrives while the runtime is cold | The turn queues and continues automatically. | One Octo-owned startup state; no standalone Runtime card or duplicate request prompt. |
| Two humans; one writes to the other while an agent has work in the chat (`Dana, can you check the header too?`) | The other reads it at once. | One copy of the message, no entry in the sender's queue. The agent is asked once it is free, and its run joins that message. |
| Participation preflight is unavailable while Octo is busy | Deliver the message and preserve normal same-agent ordering. | The turn defers to controller dispatch: the message is in the chat, its evaluation waits in the server queue, and no overlapping Octo job is leased. |
| Runtime startup reaches a terminal failure | The verified selected agent shows an actionable failure. | Failure replaces Starting; custom-agent identity is preserved, unverified legacy notices stay neutral, and the visible **Runtime** button by the composer opens the **Runtime & AI** menu directly onto a usable repair control. |
| A project writer forges controller/runtime/custom-agent metadata in a record-only message | The content remains an ordinary untrusted assistant entry. | Reserved fields are stripped recursively; it cannot render a controller warning/cancellation card or claim a selected-agent identity. |
| Electron, Android, and iPhone show the same group conversation | Routing and ordering agree across clients. | One copy of each message, stable participant identity, usable scrolling, keyboard avoidance, and safe-area padding. |

## Test strategy

Use complementary layers:

1. Table-driven skill/contract tests cover every transcript in the scenario matrix deterministically.
2. Controller tests cover the deterministic gate (explicit addressing, reply targets, single-human dispatch), exact job/run correlation, sentinel swallowing, and the guarded state transition used to cancel or reuse an arithmetic answer. The database-backed `group_participation_job_lock_fences_human_octo_answer_races` regression proves human-first cancellation, Octo-first delivery winning the same job-row lock, and terminal revalidation. A completed job is reused only with a correct controller-authored answer; completed-without-answer, completed-with-wrong-or-human-authored output, failed, canceled, and expired jobs release the turn for one replacement correction. Live cross-client timing across the active/completed boundary remains a release check because the database test does not exercise transport or rendering.
3. Two-user Playwright tests verify the shared transcript, participant identity, typing state, and one-copy delivery.
4. A real-model smoke verifies one open factual turn, one open technical turn, one human-directed silent turn, and one explicit `@octo` turn.
5. Physical-device sign-off verifies Electron, Android, and iPhone layout, keyboard, scrolling, safe areas, and Octo-owned runtime lifecycle. Native evidence is valid only after proving the client loaded the current embedded/test bundle rather than a retained production OTA bundle.

Live-model tests are useful integration evidence, but they are not the only policy gate: the mechanical contracts (explicit address, reply targets, arithmetic coverage) must also have deterministic fixtures.

## Existing footholds

- `packages/frontend/tests/playwright/orgs/org-invite-link-conversation-tabs-ai.spec.ts` already puts an owner and a distinct guest in one public chat and verifies an unmentioned factual question plus shared Octo reply.
- `packages/frontend/tests/playwright/orgs/org-multi-user-chat.spec.ts` verifies two real users can continue one AI conversation.
- `packages/frontend/tests/playwright/orgs/org-multi-user-typing-indicator.spec.ts` verifies human typing presence.
- `packages/frontend/tests/playwright/smoke/chat-assistant-toggle.spec.ts` distinguishes human-only recording from assistant dispatch and verifies `@octo` override.
- `packages/runtime-controller/src/tests.rs` includes `group_participation_job_lock_fences_human_octo_answer_races`, which holds the exact Octo job lock while competing cancellation, delivery, and terminal revalidation paths cross it.
- Single-account cross-client smoke coverage verifies browser/Electron transport only; it is not proof of multi-human participation.
- `packages/frontend/scripts/tri-client-local-camera-smoke.mjs` provides Electron and Android WebView control plus device screenshots. Its physical iPhone lane is currently Camera/XCTest-oriented, so the full three-client group-chat check remains a manual release step.

See `docs/Testing.md` for the cross-client operator procedure and `docs/Multi-Agent-Evaluation.md` for routing after Octo has been selected to participate.
