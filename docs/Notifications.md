# Notifications

The controller owns a durable, account-scoped notification center. Conversation
replies, support replies and resolutions, failed runs, and automation outcomes use
one event ledger and delivery queue. **More → Activity** combines conversation replies,
support updates and automation outcomes in one account-wide feed. Alert preferences live in
Your settings → Notifications. Source cursors and the event ledger are reconciled
using explicit observed snapshots, rather than clearing whatever arrived most recently.

## Storage and transaction boundaries

Quiesce and drain every old controller source writer and sender, including
in-flight direct sends, before installing the notification triggers. Apply
`20260905120000_customer_visible_bug_report_messages.sql` followed by
`20260906120000_durable_notifications.sql`, then start the updated controllers.
The notification migration is additive and replayable. It does not backfill old
messages or resolutions and does not acknowledge existing unread support activity.
Existing support activity keeps its report badge; it does not acquire a new center
entry or external delivery job merely because the migration runs.

Old binaries send conversation pushes directly after message commit. Once the
new triggers are installed, that same commit also creates a durable delivery job.
Even if the old sender stops before the first new worker starts, the queued job
can send the already-delivered activity again. Old payloads also do not honor the
new privacy or category preferences. A schema-first rolling deployment therefore
does not provide a safe cutover. A deployment that cannot quiesce old writers
needs a separately reviewed staged gating mechanism.

Source-table triggers insert the versioned event, recipients, and endpoint delivery
jobs in the same PostgreSQL transaction as the product change. An outbox insertion
failure rolls back the source mutation; delivery is never scheduled by an HTTP
handler's detached task. A producer idempotency key identifies each source message
or terminal run. Support resolutions use a per-report sequence, so reopening and
resolving again creates a new event even within one transaction.

Only `support` messages from the customer-visible `bug_report_messages` ledger
produce `support.reply`. Only `open` or `in_progress` to `resolved` transitions
produce `support.resolved`. The sole recipient is the report owner. Internal
notes, triage statuses, customer followups, and system ledger entries do not
produce customer support notifications.

When a new reply or resolution appears in the signed-in account’s unread
Support list, Studio refreshes the matching open conversation. Your unsent
reply keeps its text and focus. Sending waits until the refresh finishes.
If Support resolved the report, the button changes to **Reply and reopen**.
Other reports and repeated notifications leave the draft alone.

For each new durable resolution, the source transaction also reserves the legacy
support-resolution alert claim. Cached clients and old claim endpoints therefore
cannot show a second toast for it. This reservation neither reads the report nor
suppresses the durable event's delivery; the support seen cursor stays independent.
Eligible resolutions from before the notification migration retain the legacy
claim fallback. Event/outbox failures roll back the reservation with the source
transition.

Human conversation messages notify the creator, explicit participants, and
selected human mentions, excluding the sender and deduplicating overlapping
recipients. Every recipient must still have current project and conversation
access. Viewing a public conversation does not itself subscribe every project
member. A mention does not grant private access or enroll someone for future
replies. Private **Invite and send** explicitly enrolls the selected teammate
before sending.

Human mentions use the composer picker's selected user IDs. The picker offers the
organization's members, the project's members and the people already in the chat.
A guest can't read the organization's members, and the project lists only its
guests, so a guest finds the owner among the people in the chat. The controller
accepts at most 32 UUIDs in message metadata `mentionedUserIds`, normalizes and
deduplicates them, and preserves the same source key for human-only and agent
dispatch messages. Plain text such as `@taylor` without a selected person is not
a globally resolvable username; display handles can be ambiguous.

Private-chat creation accepts `initialParticipantUserIds` and verifies each
target's existing project access before committing the conversation and its
participants together. Studio exposes the new chat only after that request
succeeds and its response confirms the intended `initialParticipantUserIds`, so
its first message cannot race a separate invitation. An older controller that
ignores the field cannot release the composer without this confirmation.
Invitations never grant project access, including in personal projects.

For automation conversations, the owner receives the terminal automation event.
Other authorized conversation participants receive visible assistant replies as
`conversation.reply`. Quiet runs and telemetry remain suppressed, also when the
agent spoke on its way to the decline, planned with a to-do list or took steps
([Automations](Automations.md)); automation control failures still notify only
the owner, without fanout to project members.

A reply nobody sees in the conversation never notifies. Messages marked
`presentation.hidden: true` (at the top level or under `details`) and a
multi-agent plan helper's own messages (`multiAgentPlan.role` of `worker`) stay
out of the transcript, so they raise no `conversation.reply`, no reply row in
Activity and no unread badge. The lead's reply carries the plan, and
a helper's question to a person (an `action_request` with a
`userInputRequestId`) still notifies.

A message nobody wrote never notifies either. A [goal's](Architecture.md#conversation-goals)
next step, a scheduled run's prompt, the turn that continues a browser card and
the one that hands back what it found are stored in a person's name, though the
controller or Studio sent them. Studio's unread counts leave out the same ones
(`isPromptNobodyWrote`). A goal its person goes on with by hand is their own
message and notifies.

`notification_event_types` is the versioned registry. V1 events store an empty
payload; display text comes from static templates, not source content. To add a
category of product events, add a registry entry, its authorization rule and
transactional producer, and matching controller/client templates. Never copy
message text, logs, diagnostics, prompts, paths, secrets, or agent reasoning into
the notification ledger or external envelope.

### Browser pauses

When a browser turn pauses for a manual step, its final reply can tell the
person who started it where to continue. Tapping the push opens the matching
chat. For Shared Browser, choose **Open Instafy's browser** in the chat.
For Personal Browser, return to the original computer in Instafy Desktop.
Opening the notification never grants control or resumes the agent.

Only Web Push and APNs show these hints. In-app and local notifications on
Desktop keep the ordinary reply text. Push delivery uses the existing
conversation reply, its recipients and its preferences.
The step itself sends no extra alert. Other participants get ordinary reply
previews. With previews hidden, everyone gets generic text. The controller
checks the structured pause again before delivery. A newer prompt, including
automatic continuation, a Stop or ten minutes without a response ends the
hint. The provider cannot queue the hint for later delivery. A banner already
displayed by the OS can remain.

### Live preview groups

The controller checks preview and conversation access before sending
`preview.invited` to selected guests and `preview.joined` to the organizer.
Joining keeps location private. Sharing requires a separate action. GPS updates,
pauses and reconnects never produce notifications.

Group alerts use conversation preferences and the ordinary notification queue.
During the four-second push delay, the foreground app can acknowledge the alert
in a visible group card, the matching preview or a displayed toast elsewhere in
the active space. A Browser view alone cannot acknowledge an invitation. Arrivals
within that window share one organizer alert. Acknowledgement suppresses pending
push delivery. Muting local alerts leaves external channel preferences in effect.

Only in-app notices can include names and site titles. Push previews are generic
by default. With previews enabled the alert describes the invitation or arrival
without identifying a participant, site or location. The ledger records the
conversation, addressed accounts and an opaque key. These receipts stay out of
Activity, its unread count and Mark all read.

Delivery requires current access and the matching live membership change. Pending
deliveries expire after three minutes or when the group ends. Web Push and APNs
receive zero storage lifetime. The OS may keep an already displayed notification.
Tapping one opens the chat for the signed-in recipient. Studio checks the group
before offering **Join**. See [Starting a group from the conversation](Previews.md#starting-a-group-from-the-conversation).

Apply `20261219204000_preview_session_alerts.sql` before updating the controller.
A queue failure leaves a successful group action intact. All participants and the
delivery worker must use the same controller process. A worker on another process
cannot verify the live group and suppresses the alert. Routing requests by user
alone cannot ensure delivery when workers share the queue.

## Delivery and retries

Each controller polls the shared outbox every five seconds. Claims use bounded
`FOR UPDATE SKIP LOCKED` leases with fresh fencing tokens, so multiple controllers
can work concurrently. The worker processes at most eight jobs concurrently,
with 90-second leases and a 60-second whole-attempt deadline. Expired leases
recover after crashes and count toward the retry budget.

Delivery is **at least once**. A provider can accept a request immediately before
a controller loses its connection. Retries keep the same `eventId`; clients use
that identity for presentation deduplication. This is not a promise of exactly
one physical OS banner under every crash or browser-storage failure.

Web Push owns presentation on subscribed browsers, including when the page is
focused; the center does not also show a toast for that channel. WebKit requires
each received push to display a notification and can revoke permission for silent
pushes ([WebKit's Web Push requirements](https://webkit.org/blog/12945/meet-web-push/)).
Repeated envelopes use the same notification tag with `renotify: false`, allowing
the browser to replace an existing notification without another alert. A retry
after the user dismisses the original can still produce another OS notification.
Native APNs foreground handling instead uses the in-app presentation path.

Transient failures retry with exponential backoff and jitter; jobs stop after
eight attempts or seven days. Attempts retain bounded internal result codes,
not provider bodies, endpoint URLs, or tokens. Expired endpoints are removed only
if they still belong to the recipient and were not re-registered after the
attempt began. Terminal failures remain in the job/attempt ledger.

Immediately before delivery, the controller rechecks current report ownership,
project and private-conversation access, category/channel preferences, unread
state, and endpoint ownership. Revoked access also hides existing center entries.
Displaying an in-app toast, reading, or archiving before a job is delivered
cancels its pending external presentation. A queued toast is acknowledged only
when it actually becomes visible; the center entry remains unread until read.
A notification about the conversation open on screen (its target names that
`conversationControllerId`: a reply, a failed run, an automation outcome) shows no
toast while the app is in the foreground; the chat already shows it, so the
center marks it seen instead. Opening a chat through the switcher or sidebar also
dismisses any visible or queued reply notices for that chat. Its Chat and Browser
views both count as open because the reply belongs to the turn on screen.
Files and previews leave the reply notices in place. An in-app toast starts
under the chat's view bar (Chat | Browser) when that bar is at the top of the
screen, and under the address bar of the Browser view, a preview or the browser in
the desktop app while one is on screen. Across, it sits over Studio's workspace (or
the search that takes its place), right of the navigation beside it, so never over the
sidebar or its drawers, and left of the participants drawer while that is open over the
workspace's right edge (with less than a phone's width, 320 px, left beside that drawer,
it spans the workspace, as on a phone). Placement follows banners that move that
bar without resizing it, the navigation opening, collapsing or being resized, and the
participants drawer opening and closing (`toastClearance.ts`, `BrowserChromeShell.tsx`). When a
keyboard leaves too little height below the bar, the notice moves into the visible
viewport and scrolls. When that viewport ends above the device edge, placement
does not subtract the bottom safe-area inset again. Extremely short viewports
(for example, landscape Safari with expanded browser chrome and the keyboard)
may not fit a full control; closing the keyboard restores the notice and draft.
In the mobile Chats list, notices occupy a separate row below the scrollable list
so the top chats remain reachable.
In Electron's active native Personal Browser, notifications occupy a reserved row
above the live page instead; see [Personal Browser](Personal-Browser.md).

Short copy confirmations are passive, politely announced feedback without a tab
stop. They never replace active errors, Undo actions or waiting approvals, and are
suppressed instead of queued behind them.

An `info` or `success` notice with nothing else is never shown. It is for progress
the screen shows by itself, such as a machine that starts. Anything a person has to
know needs more:

- why a press did nothing ("Send or remove the images in your draft before editing
  a queued message.") is a `warning`;
- a failure is an `error`;
- a result shown nowhere else gets one of the presets below.

`statusBehavior` provides four lifetime presets for the shared status provider:

- `acknowledgement`: a short, passive confirmation (2.2 seconds by default).
- `informational`: visible reading time, paused while hovered, focused, clipped,
  or in a hidden document. Touch-only screens ignore simulated mouse hover.
  Without an explicit duration it allows 5–30 seconds
  according to message length; existing explicit durations remain supported.
- `actionRequired`: persists until dismissed, acted on, or hidden by its owner.
  Waiting approvals must be hidden when the request resolves or becomes stale.
- `deadline(expiresAt)`: an absolute offer deadline. Hover, focus and waiting in
  the queue do not extend it, and an expired action cannot run.

The trash Undo offer keeps its six-second deadline. This is a client offer limit,
not a backend expiry or a concurrency guarantee. Undo also checks that the local
conversation still has the expected lifecycle state before restoring it.
Active errors and actions are protected from unrelated replacement. Pending
notices are deduplicated, with priority for actionable work. Routine timed
background notices are bounded to five and discarded after a minute waiting.
Persistent approvals/recovery and deadline actions are retained until their owner
clears them or their deadline expires; the noise limit cannot silently discard an
unseen approval. A queued notice is never acknowledged as presented until it is
actually shown. Legacy
callers keep their explicit durations and the default five-second allowance.

The worker's `NotificationTransport` interface accepts an account-bound, static
envelope and returns a classified delivery result. Its registered implementation
dispatches Web Push and APNs through `notifications::deliver_notification`. A future email adapter can implement the same
result contract with a separate verified-address registration flow; email is not
implemented here.

## Channels and privacy

External delivery requires both a user-enabled device registration and server
category/channel preferences. Disabling push leaves in-app notifications intact.
Preferences cover support, conversations, runs, and automations for Web Push,
APNs, and local browser/Electron presentation. Hide lock-screen previews defaults
to enabled. Opting into previews reveals only a static event description, never
the report or conversation text.

Web Push uses VAPID and RFC 8291 `aes128gcm` framing. Registration requires a valid
HTTPS endpoint on port 443 and correctly sized P-256/auth keys. Every delivery
resolves and checks all destination addresses, pins the validated addresses into
a fresh HTTP client, disables proxies and redirects, and bounds request duration.
Loopback, private, link-local, metadata, reserved, and tunnel address ranges are
rejected. Browser database roles cannot bypass registration validation by writing
endpoint tables directly.

iOS uses APNs. Android token registration is explicitly disabled until an FCM
adapter is implemented and verified. Historical Android tokens can still be
removed from the controller during sign-out. Android does not call the native FCM
register/unregister methods, so builds without Firebase configuration can sign out
safely. iOS continues to detach its OS token before server cleanup. Android's durable
in-app center remains available.

Registrations and presentation state are scoped to the authenticated account.
Switching between retained logins keeps their registrations. Signing out or
replacing the login in a slot closes its local presentation gate and requests
removal of its registration. External envelopes include `accountId` so clients
can validate the recipient before presentation and again on activation.
Offline sign-out can delay server cleanup. Generic lock-screen content and
account checks limit exposure until cleanup succeeds.

### Device alert switch

Settings → Notifications offers **Notifications on this device** separately from
account-wide category and channel preferences. Turning it on requests permission
when needed and completes device registration before showing it as enabled.
Turning it off disables local alerts and unregisters this account's push endpoint;
it does not revoke operating-system permission or change another device's setting.
Failed push cleanup stays visible with a retry action. Blocked permission shows an
off, disabled switch with instructions and a read-only permission recheck. Android
push remains unavailable; its in-app category preferences are still editable.

Eligible browsers can offer notifications after a new AI reply. On iOS the
offer follows the third new answer. History, progress and computer handoffs
do not count. The offer appears above the chat without moving the conversation.
If another notice keeps the offer queued until it expires, the next eligible
reply can offer it again. Only **Enable** starts the permission request.
Dismissing the offer leaves the device switch available in Settings.

### Multiple logins on web and Desktop

Open the account menu and choose **Add account** to sign in again. The same
menu lists other signed-in accounts. A switch reloads Studio with the selected
login, after checking for unsaved work. Each tab keeps its own selection.
If Back or Forward reaches a Studio visit from another login, Studio opens
the current account's starting page and leaves its selection unchanged.
Signing out leaves other logins available on the sign-in screen. Only keep
accounts signed in together on a device you control. Anyone with access to
that browser profile can resume those accounts.

Each login keeps its own notification settings, projects, chats and Activity feed.
The original login keeps its existing storage key. New logins have separate
sessions and sign-in verifiers. Switching is unavailable in the native mobile
app, in embedded Studio, and for injected controller credentials.

The expanded Studio sidebar combines recent chats from signed-in accounts.
It shows each chat's space and adds an email for a different login. Unread
dots reflect the owning account's inbox and reply notifications. Opening the
list or canceling a switch leaves replies unread. A switch rechecks the
destination with the owning login. When the user confirms leaving unsaved
work, Studio verifies the login and destination again before discarding edits.

The browser remembers up to 24 visits per login and controller using only
space IDs, conversation IDs and visit times. A saved visit alone cannot
display a title or provide access. The controller's `GET /me/recent-chats`
returns the latest 24 personal root chats, accessible visits supplied in
`includeIds`, and older unread conversations. It checks project and private
chat access and excludes hidden, deleted, archived, automation and internal
chats. A lookup with `conversationId` checks one destination. Each request
uses one login. Only the local UI combines the results.

Upgrade the controller with the frontend. If a controller lacks this route
or cannot return the list, the sidebar offers Retry and omits that login’s
shortcuts. The full history stays available. Studio keeps the list in memory
between drawer openings, refreshes the current login on notification changes
and checks other signed-in logins every 30 seconds while active.

With a Studio window open and Desktop in the background, the app checks each
enabled login's newest 25 unread events every 30 seconds. The operating system
can delay checks. Other logins start at the first successful notification
snapshot in the current window so old unread items do not generate a burst
of alerts. The app applies each account's device and category settings and
marks an event seen only after the native shell confirms presentation.
An open Desktop chat must have window focus to mark incoming replies read.
Minimized windows can still report visible chat rows to Electron.
Older Desktop shells continue to use the active login.

Web Push is opt-in per login on this browser. The default login keeps the
app's existing service worker registration. Additional logins use the same
worker script with separate push-only scopes. Each login registers when
opened with alerts enabled. If a browser cannot register an additional
subscription, the other subscriptions stay intact. The activity feed
remains available. A tab defers local presentation only when the controller
and worker both confirm ownership. Tags and presentation claims include
both account and event so a shared event cannot replace another login's alert.

On a click the worker prefers a tab already showing the account. Otherwise
it asks a Studio tab with the retained login to switch. A cold start opens
Studio and checks which accounts are available before sending the destination.
The tab validates the event and any switch the same way as Desktop. Only an
activation from the app's own worker can request this switch.

Clicking a Desktop alert returns to the window that presented it. Studio checks
that the login still exists and that its controller still lists the exact event
and destination before switching. The account selector stays out of URLs.
A copied link cannot change logins. A signed-out account, revoked destination,
or canceled switch leaves the event unread. Choosing another chat or moving
to another page cancels a pending alert lookup. If Studio asks you to leave
unfinished work, it checks access again when you confirm. A failed check
preserves your drafts.

## Home and navigation

**Home** opens your [private chat](Space-Connections.md). **More → Activity** opens
the account-wide feed on web, mobile and Desktop. Visiting the chat does not
mark the feed seen. Activity shows unread updates under Unread and read updates
under Recent activity, newest first. Conversation replies share a row with the conversation
summary. Support updates group by report and automation outcomes by automation identity.
A failed run's notification does not keep its chat unread by itself: the chat is
shown with its failure, so it is read with the chat, and a failed run in no chat
is not listed. Nor is a read update about a chat Activity cannot name ("New conversation
reply", "Run failed"), unless it shares that chat's row. The Octo badge counts unread destinations using the same grouping. Unknown and
account-wide support updates appear under All, not an inferred organization.
Older unread support reports remain visible even when they predate the ledger.

The **Mark all read** action in Activity applies only to the currently loaded, filtered unread rows,
using their exact notification IDs. It does not mark new arrivals or other teams
read. Legacy support rows without a safe notification snapshot clear by opening
the report; they are excluded from Mark all read. Older pages retain their loaded
boundary as new activity arrives. Failed loads remain retryable and are not
presented as an empty account. Existing external alerts and
toasts continue to use the controller-owned event ledger and preferences.

The profile picture opens an account popover on desktop and a compact sheet on
narrow screens. Both offer Your settings, Support and Sign out. Support unread
badges appear in Activity. Device
alert permission and channel controls live together under Your settings →
Notifications; the account menu does not toggle device permissions. Profile,
Appearance and Notifications remain visible as category tabs on narrow screens.
Appearance choices (System, Light and Dark) live under Appearance.

The server owns monotonic seen/read/archive timestamps; a stale device cannot
unread or unarchive a notification. Existing API read-all/archive operations
remain compatible. Toasts are transient presentation, not durable state.

`POST /me/notifications/inbox/ack-snapshot` acknowledges at most 100 explicitly
supplied notification IDs for the authenticated account and conversation. The
`expectedUserId` must match that account. An optional `expectedLastMessageId`
advances the legacy inbox cursor only when that exact observed message is still
latest; a concurrent reply leaves it unread and returns `inboxAcknowledged: false`.
The original `/inbox/ack` remains available to older clients. New clients use the
separate snapshot route so older servers reject it without silently acknowledging
newer activity. Mutation callers pin their account and access token across async
work and reject a substituted controller credential.

Reading a normal conversation acknowledges the persisted message IDs actually
visible in the chat viewport while the document and chat pane are visible.
Offscreen messages and messages covered by a dialog are not acknowledged. A
new message that lands while its conversation is open in Chat or Browser
view counts as read when the document is visible. Desktop also requires
window focus for both kinds of acknowledgement. Opening a conversation does
not automatically mark its history read. The
account-pinned `POST /me/notifications/conversation-read` endpoint accepts a
`conversationId`, at most 100 `messageIds`, and `expectedUserId`; it rechecks
current access and marks only that user's matching `conversation.reply` events
seen and read. It does not use a server-latest timestamp: concurrent arrivals,
including backdated messages, stay unread until displayed. This cancels their
pending external delivery only after those specific messages are read; support
cursors remain independent.

An agent's message among them also reads what its run came to, which some people
are told in place of the reply: an automation's owner (`automation.completed`,
`automation.failed`), and everyone in a chat whose turn failed (`run.failed`).
Activity shows an automation in one row, so reading one outcome reads the earlier
ones of that automation too, and so does reading the notice that a run could not
start.

A failure that is kept out of its chat notifies nobody: an agent nobody asked
says once that it can't work, and its next failures there stay out of sight
([Group conversation participation](Group-Conversation-Participation.md)).

Canonical targets contain UUIDs only. Support targets use
`/studio?supportReportId=<report-id>`; conversations use
`/studio?projectId=<project-id>&conversationControllerId=<conversation-id>`.
Service-worker, native push action, browser, and Electron clicks route through
validated navigation. Clicks append `notificationEventId` and
`notificationAccountId` UUIDs to the resource target. Authentication preserves
these IDs without fetching report metadata while logged out. The destination
opens and acknowledges the notification only for the matching signed-in account;
successful acknowledgement removes the receipt from the URL and refreshes the
Activity feed. Delivery alone never marks an event read. Explicitly reading a durable
support update advances its source cursor only when that update is still the
report's current support activity. Reading a conversation notification similarly
advances its source inbox only when its exact source message is current; unrelated
and newer updates remain unread.

Report detail acknowledges exact loaded support message IDs and the observed
`resolutionNotificationId` returned with that detail snapshot. It does not use a
timestamp range to mark durable events read, so concurrent or backdated replies
remain unread. The existing customer support cursor still records the displayed
report timeline. These additions require no database migration.

## Configuration and operational verification

Controller configuration:

- Web Push: `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, and
  `WEB_PUSH_VAPID_SUBJECT`.
- APNs: `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, and
  `APNS_PRIVATE_KEY` or `APNS_PRIVATE_KEY_B64`. `APNS_USE_SANDBOX` selects the
  default environment for new registrations without an explicit environment.
  Stored production/sandbox registrations retain their selected environment.
- FCM: unsupported; no Android delivery configuration is consumed.

Keep credentials in the deployment secret store. Inspect only whether required
keys are present on the running controller; never print secret values. Presence
alone does not prove valid credentials, entitlements, bundle identity, network
egress, or successful delivery. This repository and automated test results do
not establish deployed VAPID/APNs configuration.

Before a production rollout, verify:

1. The two migrations are installed and the running controller has the required
   VAPID/APNs keys, reporting presence only.
2. A real browser/PWA receives an encrypted push while closed, opens the exact
   report, and synchronizes read state with a second device.
3. A provisioned physical iPhone receives sandbox/production APNs as appropriate,
   resumes the report from a cold start, and respects preview preferences.
4. Packaged Electron notification clicks focus the window and open the target.
5. Sign-out, switching accounts, revoking membership, re-registering a token,
   disabled categories, and OS notification denial behave as expected.
6. A provider outage retries without losing the event, and a controller restart
   recovers leased jobs without creating a second event.

## Automated verification

Run `python3 scripts/test-durable-notifications.py --controller-test notification`
for the disposable PostgreSQL simulation and the notification controller tests.
The script creates and cleans up its own database; without `--controller-test`
it runs only the SQL simulation on a private Unix socket. Tests never require production
provider credentials. Transport contracts use HTTP mocks and the published
RFC 8291 encryption vector; these are not physical-device or live-provider tests.

The PostgreSQL simulation checks source rollback, producer idempotency,
concurrent leases, authorization revocation, preference isolation, monotonic
reads, crash/retry recovery, migration replay, and the support reply → resolution
→ reopen → second resolution flow. The HTTP lifecycle test separately exercises
center pagination, account isolation, read state, preference persistence, safe
deep links, and support-cursor independence through the real controller router.

See [Testing](Testing.md) for package-level TypeScript, ESLint, frontend, Rust,
and migration checks. Invoke installed package binaries directly in environments
where a package-manager hook is unsafe.

Recorded outcomes and remaining verification boundaries are in
[Notification implementation verification](Notification-Verification.md).
