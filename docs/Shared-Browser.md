# Shared Browser

> **Status:** the implementation supports CDP screencast with HiDPI RFB fallback, plus an
> optional WebRTC transport. WebRTC and durable profile persistence are default-off and must be
> enabled deliberately by each deployment after connectivity and privacy validation.

Shared Browser is the project-scoped, web/mobile-compatible browser identity. Cookies, tabs, storage, and network location stay in the project runtime. The Electron app renders the same remote session and never imports it into the device-local Personal Browser profile. Profile separation is not an OS sandbox from other processes in that runtime; see [browser profiles and login continuity](Browser-Profiles.md).

## Runtime eligibility

Shared Browser is an Instafy Cloud collaboration surface, not a way to expose a contributor's self-hosted runtime. Studio accepts only the exact canonical managed `instafy-cloud` route. The controller independently enforces the same rule before origin view/control grants, browser-only job creation, durable browser-profile GET/PUT, profile reset, and privileged provider authentication. An ordinary or custom self-hosted runtime remains private to its immutable controller-attested owner even when its project is shared; a cloud-looking provider label or prefix cannot create managed-cloud authority. The Personal Browser runtime and stored profile remain private; owners can separately share an individual tab through [Local browser sharing](Local-Browser-Sharing.md).

The managed browser image is also a controller/provider decision. Studio asks
for the harmless `runtimeFlavor: "webdev"`; it never sends an image reference
or `RUNTIME_CAPABILITIES`. For the exact canonical route, the controller strips
all unrecognized request metadata and environment variables. Its small
allowlist contains only safe product metadata plus the browser launch/render
settings Studio actually uses; Docker/Compose/BuildKit configuration, process
paths/proxies, image/build controls, capabilities, approval/control settings,
and protected launch markers are rejected. The provider independently applies
the corresponding runtime-container allowlist before Docker or cloud-init. The
controller converts the validated flavor into a controller-only launch attestation bound to the new
runtime lease ID. Reusing an active lease cannot change that flavor. The
provider accepts the attestation only when its generation matches the ensure
request's lease, then maps it to its configured deploy-pinned
`RUNTIME_AGENT_WEBDEV_IMAGE` (`repo@sha256:<manifest digest>` for hosted deployments).
The release-SHA tag is retained only for discovery/debugging; tags are mutable
and cannot establish the bytes a new runtime will pull.

Runtime registration cannot self-assert this provenance. The controller always
removes `_instafySharedBrowserAgentConsent` from reported capabilities and
re-adds exactly `{ "version": 1 }` only when the locked active lease carries a
valid exact-provider webdev launch attestation for that same generation, or
when a space's own machine hosts the browser on demand: it reports
`browserHost` `{ "version": 1, "modes": ["lazy"] }` and its active lease
carries the controller's browser-host attestation for that same generation
(see [Browser on the space's own machine](#browser-on-the-spaces-own-machine-controller-policy)).
This capability records trusted Shared Browser agent-lane provenance; it is not a
grant for any origin or action. The human confirmation policy below remains
the authorization boundary.

There is no Team runtime mode. Adding one later requires host-local consent, separate browser/workspace/shell/network/hardware grants, visible viewer/controller identity, expirations, an immediate kill switch, audit events, live socket revocation, and an OS sandbox. See [Self-Hosted-Runtime-Security.md](./Self-Hosted-Runtime-Security.md).

## Resume on another device

On wide screens, the Chat composer remains a workspace conversation while a browser
or file is open beside it. Showing a browser does not restrict ordinary file and coding
requests to browser tools. In a single Browser view, a browser task needs a live tab.
A browser that just started (or came back with its machine) shows only a blank tab; the task
is bound to that tab by its CDP target id, and the blank tab is never named in the message.
Until the browser has connected and has a tab, Send stays off and the composer's status says
why ("Instafy's browser is still connecting." or "Instafy's browser has no page open yet.");
a message sent with Enter is kept instead of submitting an invalid browser job.
The desktop and mobile apps keep unsent text drafts on the device across restarts.
Web drafts last for the browser tab’s session. Drafts are scoped to the account and
space and cleared when sent or discarded. They exclude attachments and file contents
and stay private to that device.

**Browser options** (the toolbar's three-dot button) opens sessions, a **Copy resume link**
action and browser-data controls. The sessions, **Copy resume link** and login-recovery
status are under **Advanced**; no extra session row is shown while browsing. The link itself
shows as text only when copying it fails, to select and copy by hand. The link contains
only the space and runtime UUIDs; it grants no access
and transfers no cookies, webpage URL, field values or browser-control token.
Open it while signed in on another device to request that exact live Shared
session. The new device is a separate participant and must acquire input control
through the existing collaboration controls.

In a space whose browser runs on its own machine, a press on a card opens the
conversation's own machine by name, as Studio opening a card by itself does,
so a press never asks which machine.
Without an exact resume target, one eligible live Shared session is reused;
multiple sessions require an explicit choice. A missing target and failed
discovery never silently allocate or select a different browser. When an open
needs that choice (several sessions and none named, or a named one that is
gone), **Browser options** opens by itself with the running sessions and
**Start new session**; otherwise only the three-dot button opens it. Reconnects stay
pinned to the resolved session, and **Start new session** is an explicit
Builder-or-higher action. Choosing or starting another session updates an incoming
resume link once that session resolves, so closing, reopening or reloading keeps
the new selection without replaying the original link. This resumes the runtime's currently focused live tab,
not a per-device tab selection or a saved browsing-history record. If a runtime
has ended, profile recovery and its limitations below still apply.
Local resume preferences are scoped to the signed-in account, space and conversation;
an account switch does not inherit another account's saved session choice.
Runtime-status reads use a single ten-second deadline across credentials, request
and response body, so a stalled read can settle and discovery or session refresh
can be retried. This is a read deadline, not a limit on runtime startup time.

## One browser shell, three pixel transports

The Studio always owns the address bar, history controls, status, errors, action ticker, and AI cursor. The runtime owns the page and profile. Enter in the address bar goes, as in every browser; only the phone's address editor keeps a Go button beside the field.

On a wide pane the toolbar reads Back, Forward, Reload, the address, **Send page to Octo**, the participants, **Browser options** and Expand. Where the browser runs (**This device** or **Workspace**, under **Run browser on**) is a setting, so it is in **Browser options** (the Personal Browser's **Browser settings**) at every width, not in the toolbar.

Who controls the browser shows only when someone else could: another participant (another person, or your own other device) is in the browser, someone else holds control, or Octo is driving it. Alone there is nothing to hand over, so neither the control chip nor **Release control** shows; **Take control** still shows when control is free, so a person left alone is never locked out. A pressed control action shows the shared pending spinner (`isPending`, so keyboard focus stays on it) until the browser answers, then shows the new state. When the browser does not answer within five seconds it says "The browser didn't answer. Try again." beside the action, and "Not connected to the browser. Try again in a moment." when the connection is down, instead of doing nothing.

Connection failures show one plain sentence and at most one button (see
[What the browser view shows](#what-the-browser-view-shows)). If the runtime provider is not
configured, the sentence explains that browsing needs setup. The original error stays out of the
way: it is in the card's `data-debug-reason` attribute, and under **Technical details** only while
runtime debug is on (`localStorage["instafy.runtime.debug"] = "1"`).

On narrow screens and split panes, the address bar keeps participant avatars on its
right. Open the avatars to see the participant list, where a cursor icon marks the
current controller. **Request control** appears below the list; this
asks the current driver to hand over input, rather than sending a chat message.
Pending requests show a badge for the current driver. A compact page-count picker
beside the address switches browser tabs; in a chat's Browser view it lists only
that chat's tabs (see One tab per chat). **Browser options** contains history
navigation, reload, **Expand browser** and where the browser runs, so the toolbar
stays on one row. AI
takeover is in the same participant controls; clicking the shared page can still
open the takeover confirmation. **Let Octo continue** sits in a row of its own
under the toolbar, which nothing folds away (see Manual input handoff).

### The agent's tabs

While the agent holds the browser (the origin publishes it as the control
owner), the tabs it holds carry its name: in the tab picker each option reads
"Octo · <title>" and the compact page count turns violet, and the
conversation's Browser view tab shows a violet dot that screen readers read as
"Octo is using the browser". The agent holds the tab its run is
bound to (`browserPageId`) and every tab the page list reports with
`openedBy: "agent"`; `openedBy` is optional, only `agent` and `person` are
kept, and an absent value is the person's tab. A compact **Octo is reading**
row under the toolbar lists those tabs as host and title text (page titles are
shown as text only, never followed; never a tab's number such as "Octo's tab 1",
the label Octo's own prompts use) with one **Take over** button. It says only what
is so: until one of those tabs has arrived at its page, it reads **Opening visitporto.travel…**
with no list (and the stage, when it has no picture to show, **Octo is opening
visitporto.travel…**), and while a prompt in the view waits for the person viewing, it reads
**Waiting for you** beside the pages. `GET /browser/pages` says whether each tab is
still on its way (`loading`): its listed title is the page it is leaving, the blank
tab's, or none. A page that has arrived may still have no title to show (an svg shown
on its own lists a bare media type), so Studio goes by `loading`, and by the title
only for a browser that does not say it (one with no title of its own is named by its
address, so it has arrived). A tab still
loading another address is named by the site it opens, with no title until that
page arrives: DevTools' tab list gives the new address with the title of the page
the tab is leaving (a blank tab's "about:blank"), so `GET /browser/pages` drops a
title while the tab's history does not yet show the listed address. It reads the
histories of the tabs whose address or title changed together, each for at most
2 s, and a tab whose history does not answer in that time (often the busy one,
still loading) has no title until a later list confirms it, rather than the title
of the page it is leaving. A tab whose page arrives between the list and the read
of its history is listed with the title it is leaving while its history already
shows the new address, so once a read confirms a title the tabs are listed again,
and the title counts only when its tab still lists the same address and title. It reads each
title back from the list's HTML escapes ("Laptops & PCs", not "Laptops &amp; PCs"). A tab an
earlier run left open (`leftover: true`) is not one of them: it reads "Octo's
earlier tab" in the tab picker. Take over
is the same action as the toolbar's take-over, without a confirmation: it
cancels the run, and ending its runtime-wide agent marker returns every tab to
people. Taken on one of the agent's own tabs, it first keeps that tab (the
keep route below, waited on for at most 1.5 s), so the page the person took
stays open when the run's other tabs close. On a tab the agent opened itself,
take-over finds the runtime's one browser run; a person's own tab never falls
back to a runtime-wide run. Once control is gone, no tab carries the agent's
name.

Personal and Shared Browser use one `BrowserAddressField` and the common Instafy
`Input`, `Button`, `IconButton` and `Checkbox` primitives for their address, actions
and settings. Focusing the address, by keyboard or by the click that focuses it,
selects the whole address, so typing replaces it; a range dragged on that click is
kept, and later clicks place the caret. A blank tab (`about:blank` or a new-tab page)
shows an empty address with its placeholder. Navigation state, permissions and
control ownership stay in each browser controller; the shared components supply
consistent themes, keyboard focus and touch targets.
In compact Personal Browser panes, **Browser settings** keeps **Back** and
**Forward** available when they are hidden from the toolbar. Choosing a history
action closes the menu and restores the native page; control and history
availability checks are the same as on the wide toolbar.

```text
Studio Shared Browser shell
  ├─ browser.view pixels + metadata
  ├─ browser.control input + commands (current driver only)
  ├─ ephemeral participant/cursor/control WebSocket
  └─ negotiated pixel transport
       1. WebRTC VP8 video + bounded CDP input
       2. CDP Page.startScreencast JPEG + bounded CDP input
       3. HiDPI RFB + noVNC
             ↓
       viewport-only Chromium + project profile
```

`GET /browser/capabilities` returns a versioned, `Cache-Control: no-store` contract. Studio waits for that authoritative response before opening a pixel transport, so runtime discovery cannot briefly connect RFB and then tear it down to upgrade. A WebRTC-enabled runtime advertises `webrtc`, `cdp-screencast`, and `rfb` in that order. A CDP-only runtime advertises `cdp-screencast` and `rfb`; RFB is always the safety lane. Runtime capabilities are authoritative—the Vite flags provision transports on new runtimes, while the runtime flags are the operational kill switches.

Fallback stays on the same runtime and profile. A fatal WebRTC error moves to CDP; a fatal CDP error moves to RFB. The origin admits each viewer two pixel streams at a time (any transport) and counts a closed CDP stream until it has finished setting it up, so a CDP picture asked for within 2 s of the view closing its last one (it moved to another tab, or its address was renewed) can be refused for that alone: one that ends before the origin said anything is asked for once more 1 s later, and only a second such end counts as fatal. During reconnect the UI captures a bounded frozen frame, keeps the prior page visible, and shows an explicit **Reconnecting…** state once the picture has been gone for 1.5 s (`RECONNECTING_GRACE_MS`); a reconnect that is back sooner shows nothing, so the note never flickers with the live view. CDP is ready after its first painted JPEG. WebRTC controllers wait for both a decoded video frame and the separate input WebSocket; view-only participants are ready from video alone and never open the input socket. CDP has a bounded first-frame startup watchdog; WebRTC also monitors active, visible video for frame stalls.

## Multi-user presence and exclusive control

All project members may join the runtime-scoped collaboration channel. Presence
is additionally tagged with the active CDP page, so a named cursor is rendered
only over the page its owner is actually pointing at. Presence contains bounded
participant IDs, signed display labels, page IDs, normalized x/y coordinates,
and control requests only. Typed text, keys, clipboard contents, field values,
URLs, and page content are rejected by this strict collaboration protocol and
are never placed in Postgres. The separate ephemeral agent action log contains
bounded action labels, URLs, target labels, and key names for the visible cursor
and ticker, masked like the agent's observations, but never typed values,
clipboard contents, or full page content.

When the native app enters the background, Studio disconnects its browser
surface and releases its driver session. A hidden web tab keeps the existing
transport. A page unload sends Leave to the active participant, including
while a replacement connection is still waiting for its welcome.

The origin owns one driver lease for the entire browser runtime because tab
focus, navigation, viewport, and keyboard focus are shared Chromium state. The
first Builder-or-higher participant acquires it; another eligible participant
can request control, and the current driver can grant or release it. Viewers get
`browser.view` pixels and presence but never receive input authority. Each
controller-minted browser token signs both the user subject and an in-memory,
per-mounted-surface `browserSessionId`, so duplicated tabs, devices, and
side-by-side browser surfaces cannot silently drive as one participant. Display
names are also controller-attested from the account profile, but are
presentation metadata—not authorization.

This is enforced at the origin, not merely disabled in React. Toolbar commands
check ownership immediately before CDP mutation. The separate CDP/WebRTC input
socket checks every message, so an already-open former-driver connection cannot
continue after handoff. A normal leave releases immediately; an unclean network
disconnect keeps the same signed session for ten seconds so a short Wi-Fi loss
can reconnect without stealing control, also from another session of the same
person (their other window or device) that joins meanwhile. A Studio page that
unloads (a reload, or its tab closing) leaves as an unmount does: it sends
`leave` on `pagehide`, so control it held, or gets back once Octo is done, is
free at once, and the reloaded Studio, a new session of the same person, takes
it as it joins and can bring its chat's tab forward and type. The UI fails closed while its presence
channel reconnects. It accepts only the exact bounded server schema (64 KiB,
at most 32 participants and 32 requests); an invalid authoritative message
clears local ownership immediately and closes/reconnects the socket rather than
preserving stale controls. Browser grants rotate before their signed expiry: the
replacement collaboration socket joins under the same participant before the
old socket closes, preserving the driver/request state, while stale input and
pixel sockets are bounded by the signed deadline. Studio also caps the refresh
interval at eight minutes, ahead of the sender's ten-minute peer ceiling.
WebRTC renegotiates its video peer with the rotated grant instead of outliving
the authority that created it.

Cursor movement is coalesced at both client and origin to at most one shared
state publication every 50 ms. CDP/RFB pixel streams are capped per participant
and per runtime. The separate CDP input lane admits at most two overlapping
sockets per signed surface for grant rotation and 64 across the runtime (one
steady socket plus one rotation slot for each of 32 participants), before
resolving a CDP target. Collaboration ingress is capped at 120 frames per second
per connection and 12 control actions per 10 seconds; input counts every frame
against its 240-per-second budget before authority or marker work, and closes a
former driver's socket after a bounded rejected-input burst. WebRTC separately
caps active peers and offer attempts. These bounds keep presence, rejected
input, or renderer reconnects from becoming an unbounded runtime fan-out.

RFB carries pixels and raw input on one stream, so its pass-through lane
(`/browser/vnc`) remains driver-exclusive: the origin rechecks the exact owner
before forwarding every client packet (with a one-second idle poll to close a
quiet revoked bridge). Everyone else watches RFB on its view-only lane,
`/browser/vnc/view` (`browser.view`, the same pixel-stream caps as the other
viewers, closed when the grant expires). That lane parses the client's half of
the protocol instead of passing it through: RFB 3.8 with no security, a shared
session whatever the client asked, and then only the messages that ask for
pixels (pixel format, encodings, update requests, continuous updates and
fences). Key and pointer events, clipboard text, desktop resizes and power
requests are dropped, and any message the lane does not know closes it. The
server's half is passed through, so the display sends no clipboard: RFB would
send every viewer the text copied or selected in the browser, and the runtime
starts Xtigervnc with `-SendCutText=0` (no Instafy viewer reads that text).
Capabilities advertise it as `rfb.viewOnly: true`. Studio uses it while Octo or
another person drives: noVNC connects with `viewOnly` and scales the picture
instead of resizing the shared screen, and moves to the driver's lane when
control comes back. Like the driver's lane, it is open only while the Browser
view is shown. Octo brings the tab it works in to the front, so the view
follows Octo across its own tabs. WebRTC or CDP, when the runtime offers them,
still come first for a viewer.

On a runtime without the view-only lane, a person who may control the browser
while Octo drives keeps a still of the page Octo is on, and who has control
with one **Take over** (the reading row's, when it shows). The still is kept
only for the chat, page and address it was taken on: once any of them changes
the stage says in one line where Octo is ("Octo is on example.com") instead of
showing another page. A viewer that stays connected while its tab moves to
another address (a screencast) can still be captured for the new address.
When nobody holds control the view says to request it. The caption of Octo's
latest step shows only while Octo holds the browser, and only for steps of that
hold: steps already in the log when the hold began, or when the view first read
the log during the hold, are never captioned.

The collaboration roster belongs to the browser, not to a tab: its socket stays
connected while Studio's tab list is empty or reloading, and the participant's
page follows by heartbeat.

Agent control uses the same runtime-wide authority. A Shared Browser job writes
a strict, mode-0600 heartbeat marker under the protected runtime directory
`/run/instafy/browser` before prompt/context preparation and refreshes it for
the turn. The origin publishes the agent as the control owner, rejects every
human mutation, preserves the previous live human driver, and restores that
driver only when the job guard explicitly removes the marker after Codex and
its tool tasks have fully shut down. Codex reports `ShutdownComplete` after it
has aborted the turn and signalled its MCP servers, but it does not wait for
those processes to exit. Runtime-agent therefore gives each run a
process-group registry: the Shared Browser MCP refuses to serve unless it leads
its own process group and has recorded that group with an exclusive create.
After `ShutdownComplete` the runtime seals the registry (so a late MCP cannot
register or serve), sends SIGKILL to every recorded group (active or retired,
including the `node` controller, which shares its MCP's group), reaps its own
exited children, and polls until each group is gone. It never kills its own
group, and a group that is still present about two seconds later (EPERM counts
as present) fails the confirmation. A
passed heartbeat deadline is diagnostic, not proof that execution stopped, so
expired, unreadable, or malformed marker state remains agent-owned and
fail-closed. A heartbeat write failure, lease loss, external cancellation, or
run deadline enters the same bounded cleanup supervisor. Once the run is
cancelled (a Stop its runtime learned of, or its deadline), the guard rewrites
the marker at once with a deadline that has passed: the origin still keeps
people out of the browser, and the browser tools refuse every later step of
the run before it acts (`approval_authority_revoked`), so a step Codex sends
while it shuts down does nothing. The runtime learns of a Stop from the job's
next heartbeat, sent each second, or from a report the controller refuses: a
step sent in that second still acts, as any step sent before the press does.
Codex gets a fixed
eight-second confirmed-shutdown window inside a ten-second outer drain cap; if
it stalls, panics, loses an MCP startup race, or cannot prove child-process
exit, the guard leaves authority in place and recycles the runtime. Heartbeat
writes and marker release share one
serialized file lane, and a read, ownership, parse, or remove failure is never
treated as successful release. Runtime startup clears an old-process marker
before origin starts; origin and the executor share that process, making a
fresh process the other safe restoration boundary. Conversation-local run
state remains a fast UI hint; the origin marker is what makes the lock
consistent for teammates viewing from other conversations or devices.

## Deterministic agent execution

A Shared Browser message is an explicit browser-only run, not a normal workspace
turn that happens to mention a web page. Studio resolves the runtime that owns
the visible Shared Browser and dispatches this contract:

```json
{
  "runtimeId": "<visible-browser-runtime-uuid>",
  "metadata": {
    "browserTransport": "shared",
    "browserConsentVersion": 1,
    "browserRuntimeId": "<same-runtime-uuid>",
    "browserPageId": "<UI-selected-CDP-TargetID>",
    "runtimeExpectations": {
      "workspaceFileChanges": false,
      "commandExecution": false,
      "browserExecution": true
    }
  }
}
```

The composer blocks the send until that runtime is resolved and a page is
selected. Before any job is written, the controller requires the explicit
`runtimeId` and one `browserPageId` in the runtime's CDP target id shape (1 to
256 bytes of letters, digits, `-` and `_`). A request without one is refused
with `400` and code `shared_browser_page_required` instead of becoming a run
that fails on the runtime. An older Studio tab, or a send-queue entry it
created, can omit the page id, and a page the composer inferred from chat
history before the live pages loaded carries its URL as the id. The refusal
asks the person to refresh Studio and write the message again, because "Send
now" on a failed queue entry resends the same stored request. The controller
also rejects conflicting
transport/runtime/page aliases, and canonicalizes the request to one agent, exact
runtime routing, a read-only workspace scope, browser execution only, and no
runtime spread or multi-agent plan. If a browser-bound model response still
emits a plan action, the controller rejects it before any sibling job or runtime
is dispatched. It never clears or retargets that binding.
If the bound runtime stops after dispatch, both queued and leased Shared Browser
jobs fail with a reconnect-and-retry error instead of becoming eligible for
another runtime. Their runs fail with the same error just after the stop
commits, in a write of their own that never holds the runtime, or, if that
write is lost, through the 10 s idle sweep from 60 s after the stop.
The runtime also requires the UI-selected page's
CDP `TargetID` as `browserPageId`, places it
only in the isolated Shared MCP environment, and fails closed if that exact page
is no longer available. It never falls back to the focused or first browser tab.
This exact pin is separate from the WebRTC/CDP/RFB pixel fallback: pixel
transport may change, but it stays on the runtime, profile, and page that own the
visible experience.

Current runtimes also require the controller credential and the internal
workspace credential to be separate before entering the browser-only lane. The
controller issues that second credential only to the exact targeted and leasing
Shared runtime. Its nominal protocol scopes do not grant write authority:
origin routes revalidate the active job, run, runtime lease/generation, project
role, `writeIntent`, and read-only scope, and reject both workspace lease and
origin-token mint attempts from a Shared Browser job.

`browserConsentVersion` is a rollout and execution boundary, not descriptive
metadata. The controller accepts exactly version `1`, injects its own
controller-attested consent capability for the selected runtime generation,
and the runtime validates both before it exposes the Shared Browser MCP server.
A client without version `1` receives an immediate refresh-required error. A
runtime generation without the matching attestation receives a
reconnect-required error. Neither case may fall back to an older unapproved
browser path.

## Human approval policy

How a run's approvals start depends on the runtime, never on the job, the
caller or the model:

- **On the space's own machine** (a lazy browser host the controller attests
  for a covered space, see "Browser on the space's own machine" below), every
  run starts in **routine browsing**. runtime-agent writes that into the run's protected
  approval state before any Codex or MCP process starts, bound to the run's
  owner, run, initiating user and page, and the job fails if the write fails.
  Octo opens, reads and navigates sites without a site prompt; the steps listed
  under routine browsing below still ask.
- **Everywhere else** (the boot-time browser session and self-hosted
  runtimes), a run starts in **Ask** with the per-run site approval described
  next.

In Ask, Shared Browser defaults to confirmation, rather than a site denylist,
as its sensitive-site policy. Before the agent can observe a page, the user who
started the run must approve that exact normalized origin for the current run.
Cross-origin navigation or controls require a separate origin approval before
the destination can be read. Origin approval does not authorize an action,
with one exception: opening a plain address on that site in the same tab.

A site prompt raised by a step that loads a page (`navigate`, `open_tab`, or a
link, form or key that leads to another site) names the exact address the step
will load, host and path, masked like a snapshot's address and cut with "…"
when long, and is bound to that address. Studio shows that page instead of
only the site. A site already approved in that tab opens its pages without
another prompt, and the prompt that approves it also covers the navigation it
was raised for: a plain navigation asks at most once. A risky address
(sign-out, unsubscribe, exports and files, one-time links, action addresses)
still asks for the step itself, in every mode.

In the default **Ask** mode, every other navigation, click, type, form submission, and key press receives a
separate one-shot action prompt bound to the run, runtime generation, page,
fresh snapshot/target where applicable, destination, and payload fingerprint.
The default-focused action is **Deny**. Only the initiating user with live
`browser.control` authority can decide; another teammate, another page, an
expired request, or a replay cannot satisfy it. Scroll is allowed only after
the page origin has been approved because it changes no remote state. Typing
authentication, payment, or identity secrets remains blocked outright and is
not made possible by approval. A secret's field is a password field, one marked
for a password or a card (`autocomplete` `current-password`, `new-password` or
`cc-*`), or one whose names or form hold a secret's words. A field marked
`autocomplete="one-time-code"` is a code's only with a sign of a code (the
shared policy's `isOneTimeCodeField`), since sites put the mark on a journey
planner's stops too, only to keep autofill out of them, and those are typed
into. A sign of the field's own always counts: its label, name, id,
placeholder or title names a code (the redaction module's code words, never
"Postcode"; a camel-cased name such as `otpCode` reads as its words), a
credential, a password or a code's step; it sits under a heading, dialog or
row that names a credential; it takes digits (input mode numeric, decimal or
tel, a `tel` or `number` field, or a pattern of digits alone); it holds at
most 10 characters (`maxlength` or `size`); or its form holds a password or
sign-in field. A field with none of these that opens a list as a person types
(a combobox, `aria-autocomplete` list or both, a datalist, or a list it names
that has a list's role or options, never a plain list of hints) is no code's,
whatever is typed. Any other is a code's when it is the only field a person
types into in its form (in no form, on the page): a code's step asks for
nothing else, in whatever language it is labelled, while a planner asks for
two stops; or when the text typed into it reads as a code: digits alone, or
one word that mixes letters and digits. A field the page
reports no shape for keeps the mark alone as the sign, and the same rule
names a page's sign-in fields (`isSignInField`). The Personal Browser judges
the mark the same way.

Two steps never ask, in Ask too:

- **A pressed card's site.** A browser card names the site its task opens ("For
  www.example.com"), and the person's press on it is their OK for that site.
  Studio names the sites of every card the person pressed in the chat
  (`browserCardSites` in the turn's metadata: plain host names, at most eight,
  never a card Studio opened by itself, and never a teammate's press in a
  shared chat, which is that teammate's OK), and the runtime starts each later
  Shared Browser run of that chat with those sites' `https` origins approved on
  the person's page, as an answered site prompt leaves them. The controller
  keeps the key only on the person's own signed-in message (never a service,
  runtime or agent token), and the runtime takes only plain public host names
  (no address, IP literal, port or local name). It approves the site only:
  every step on it still asks as before, Octo's own tabs approve sites for
  themselves, and link-only sites, private addresses and risky addresses are
  refused or ask exactly as before.
- **A cookie banner's refusal.** A click on a button with a refusal's words
  ("Reject all", "Only necessary", "Alle ablehnen", "Rejeitar todos", a refusal
  of the optional cookies such as "Reject optional cookies" or "Optionale
  Cookies ablehnen", …) inside
  a cookie or consent banner (the page describer's `consentContext`: a
  container named for it, a dialog titled for it, or a small container close
  by that speaks of cookies) shares nothing, so it runs without a prompt. It
  must not be a link or send a form, and its step lets no form post leave the
  tab, not even to the page's own site. The same words outside a banner (a
  document editor's "Reject all") still ask. A refusal worded with an
  accept's verb, the verb with a word for nothing or negated, at most with a
  "cookies" word ("Nichts akzeptieren", "Akzeptiere nichts", "Accept none",
  "Nicht akzeptieren", "Do not accept"), is one only where the browser's own
  decline finds it beside an accept of the same banner (below); anywhere else
  its words are judged as an accept's or a negated accept's, as before.
- **The browser declines a banner itself.** Before Octo reads a page that a
  step opened or left the tab on, or a page it looks at, the controller presses
  the banner's own refusal itself, once: a button with a refusal's words, as
  above, beside a control of the same banner (the nearest container holding
  both is a small part of the page) whose words accept, which is refused as
  `step_refused_consent`, in a banner that speaks of cookies. A refusal worded
  with an accept's verb is judged so beside the banner's other accepts
  (`consentAcceptBeside`), whether a reading left it out as an accept or
  lists it, and is pressed only beside an accept that stays one; alone, it is
  no refusal, and accepts with a word for nothing in them ("Alles akzeptieren
  und nichts verpassen") are never pressed. A refusal that sits in no banner
  with an accept (one in another part of the page) presses nothing, and the
  notice is refused in its settings as if it weren't there. That banner, or
  a container around it, is named after them (its id, class, label or test
  id, or a dialog's title), or its own text says "cookie" or names tracking
  as the site's technology ("tracking technologies",
  "Website-Tracking-Technologien", "tracking pixels"): a dialog that speaks
  only of privacy or consent (a policy to accept, whose "Decline" may close an
  account) is no cookie banner, nor is one about a tracker the person owns, a
  tool or service that tracks time or a parcel, or a parcel's tracking
  number, and the browser leaves it to the turn. Like "cookie", those words
  make a privacy dialog that names tracking technologies a cookie banner. A
  banner whose own buttons hold no refusal (an accept and its settings) is
  refused in its own settings when the page already holds them, hidden, with
  a refusal: a hidden button the action policy reads as a refusal, outside the
  banner, in a container around it named after a notice, which holds no
  sign-in, password, code or payment field. Its settings button beside its
  accept (a button named by them, such as "Customize", "Manage preferences",
  "Your Privacy Choices" or "Cookie settings", never a link, a save or a
  switch) is pressed once on the page, only to show them (the action feed
  shows "Open cookie settings"), and then a refusal they show ("Reject all",
  "Only necessary") beside an accept or that button, in that container,
  however long: the notice's own refusal before a purpose's, whose name
  repeats beside every purpose. In the settings of a banner with an accept
  that stays one, a refusal worded with an accept's verb is one when they
  name it once: a purpose's own ("Nicht akzeptieren" beside each purpose's
  "Akzeptieren") refuses that purpose alone, so settings that hold only such
  refusals are never shown. The settings are read in that container
  alone, so a page with nearly as many controls of its own before the notice
  as a reading lists never leaves their refusal out. A dialog the press shows
  outside that container is never pressed. Settings a press would only draw,
  or that hold no refusal or such a field, are never shown, so they never
  cover the page. Settings the browser showed and pressed no refusal in (none
  shown, or they showed a sign-in, password, code or payment field), or whose
  refusal it pressed is still there after the press (a purpose's own, where
  they hold no refusal of the whole notice), are closed again, as a person
  closes them with nothing chosen: with their own "Close" or "×" outside the
  banner, or else with Escape (the action feed shows "Close cookie
  settings"), so the page under them clicks as it did under the banner.
  Never the accept, a save, a switch or anything else on the banner or in its
  settings, never a link, a form's button, a control turned off or one
  something covers,
  never in a frame (a reading lists the page's own controls only), never on a
  page that may show a secret or holds a sign-in, password, code or payment
  field among the controls a reading lists, and never on a page with a frame
  whose own element (its title, name, label or id) names a payment, card,
  password or code field, as a payment provider's card fields sit in one (the
  frame itself is never read). It asks nobody in any mode, no form post may
  leave the tab while it runs (a look at the page gets a step's guard of its
  own for the press), and the action feed shows it as "Decline cookies". Once
  the banner's refusal is gone after the press (out of the page or hidden),
  the step's activity says so (`declined: "cookies"`) and Details list
  "Declined cookies on <site>" after the step; a banner whose button took no
  press (its script not ready yet) stays up and is not said to be declined.
  Octo reads the page as it is after the press. A banner with no refusal on
  it or in its settings stays up, and Octo carries on under it: a cookie
  notice is never the person's step (below).
- **A covered click is refused at once, before anyone is asked.** A click
  whose control has something outside it over its middle (a notice, a dialog,
  a loading screen) would go to that instead. A click that asks the person is
  looked at where it would land before they are asked (they are then asked
  about the page as it is after that look), and every click again right
  before it is made, as the page may change while the person answers: a
  person waited about 45 seconds to allow a click on a search button a cookie
  notice covered, which was then refused, and the turn's line still said they
  had allowed a click. The control is brought to the middle of the view, past
  a pinned header, and a cover still there after about 600 ms refuses the
  step at once, in words: a cookie or consent notice says
  "A cookie notice covers this page, and the browser could not decline it, so
  nothing was clicked. A site's home page, its address with no path, always
  opens. Go on in this turn as "Finding a page" says." (it may have no reject button, sit on a page the browser presses
  nothing on, or have come after the page was read, which the next look
  declines when it can), never to pause on it and naming no site (which site
  to open next is the browser skill's "Finding a page"). A plain link under
  such a notice is no click to refuse: one that leads to an http(s) address
  other than the page it is on, sends no form, downloads nothing and names no
  risk opens that address in the same tab instead, as a `navigate` step to it
  does and under its rules (the address is judged, its site asked for when the
  run has not used it, a risky one asks the person), and the step's `done`
  says so ("A cookie notice covers "Attractions", so its address was opened
  in this tab instead."). Told to open such a link by its address, a turn
  wrote the address of a tourism site's listing into its own `stopped` line
  and never opened it. A link to the page it is on (`href="#"`, or a part of
  the page) is refused as a button is: opened as an address, one that only
  ran the page's script moved within the page, ran nothing, and the step said
  its address was opened. Any other cover says that something covers the
  control, names it by its tag, role and label from the same look (the
  nearest element around the click's point that has a role or a label or is a
  control, such as a page's own date picker or a carousel's slide: `Something
  else on the page covers "Plan your journey" (<div role="dialog"> named
  "Choose a time"), so nothing was clicked.`; the label is one the page
  gives it, its `aria-label`, `aria-labelledby`, `title` or `alt`. One with
  neither a role nor a label, or whose role says it has none
  (`presentation`, `none`), is named by the first eight words a person sees
  on it (`(<ol> named "Lines Timetables Fares")`): a click refused under a
  bare `(<ol>)` was never tried again. Never a style sheet, a script, a part
  hidden or faded out, or one marked `aria-hidden` or `inert`, which can hold
  words nobody sees. Either is left out
  on a page that may show a secret, as a list's options are), and says to
  take a fresh snapshot and try once more, never to read on without it: a
  planner's button the person allowed was refused under a cover nobody could
  name, and the turn gave up. It says so once for each control on a page: the
  page keeps a mark of the refusal (on its document, which the page cannot
  take away and a new page loads without), and a later try of that control on
  that page that a cover still takes is refused with `Something else on the
  page still covers … Leave this step to the person and tell them what covers
  it.`, so a cover that stays never turns into a chain of tries; once the
  cover goes, the try asks as usual. Before, such a click waited out Playwright's 15-second
  timeout and returned its call log. A cover that goes within that moment (a
  toast that fades) is waited for. No failed step carries Playwright's words,
  neither its call log nor its first line: an action Playwright gave up
  waiting on says that the page did not take the step in time. A step whose
  page went on to another document while it ran (a load, a reload or a
  redirect) says `The page was still loading, so nothing was read or done.
  Read it again once its status shows it loaded. …` when it had not begun to
  act, and `The page was still loading as this step ended, so nothing was
  read. …`, with what to check, once its click, key, typing, scroll or load,
  or the browser's own press on a cookie notice, went to the action feed.
  Playwright's "Execution context was destroyed, most likely because of a
  navigation" reached a turn as it was, and its reply said the planner's page
  "kept reloading"; a control the step read before the page went on fails as
  "Element is not attached to the DOM", and controls Playwright was still
  taking over, one by one, as "Unable to adopt element handle from a
  different document" or "Cannot find context with specified id". Only the
  browser says the page went on: its words are Playwright's for a call whose
  document or control went away, and the browser names another document for
  the tab than the one the step began on. A page's own script
  can throw the same words inside a call the controller makes in the page,
  and on the document the step began on they are no page that went on.
  Neither answer marks a page change or stops a page, and a step that had not
  begun to act didn't run. Any other call Playwright could not make says `The
  browser could not take this step, so nothing was read or done. …` before
  the step acted and `The browser could not finish this step, so it may not
  have happened. …` once it had, and a load the network did not deliver gives
  only its `net::ERR_…` code, which runtime-agent words: what a page's script
  throws comes in Playwright's words as the page wrote it, so it reached a
  turn as an instruction would, and an approval's code in it could end the
  run. Nothing counts a step that failed before it acted, so both its answers
  end with the way out of a page that never comes to rest: `If the next step
  says this again, that ends this page: go on in this turn as "Finding a page"
  says.` A step whose text its control does not take says what the control
  takes (a date as 2026-12-24, a number alone, a click or `choose` in place of
  typing), and an address that is a file gives `net::ERR_ABORTED`, Chromium's
  own code for it. Playwright has a fixed sentence for each, matched whole, so
  none of a page's words are in it. An unreachable browser, or a tab that
  closed, says so in the controller's own words. The status says `loaded`,
  whether the page's document is parsed.
  A plain link the page does not
  take a click on within 5 seconds (one that keeps moving, or whose events
  something the click's own look does not see takes) opens its address in the
  same tab too, as one under a cookie notice does and under the same rules,
  and the step's `done` says so ("“Opening hours” did not take the click in
  time, so its address was opened in this tab instead."): a museum's
  opening-hours link timed out after 17 seconds, and the turn said that page
  did not finish loading, which the next message opened by its address. The
  5 seconds bound only the link being in view, still and given the click; a
  click whose load its site does not answer waits as any click's does, and
  fails as such a load does. So does a plain link whose own part takes its
  click: when what is drawn at the link's middle is the menu, header or footer
  the link itself sits in, or a box of it around the link (a menu that gives
  its links no pointer, or lays its own backdrop over them), nothing else
  covers it, and the refusal named that part as the cover: a menu's link was
  said to be covered by the menu's own nav. Its `done` says "The page gives a
  click on “Timetable” to the part it sits in, not to the link, so its address
  was opened in this tab instead." A button in such a part has no address and
  keeps a covered click's words. The page's body, its root and a box that
  holds its main part are never such a part: a dim the page draws across all
  of it behind an open dialog covers a link in any part, and the click is
  refused as covered.
- **A cookie banner's accept is never listed, and refused.** In the same
  banner, a button, link or toggle whose words accept, agree or consent
  ("Accept all", "I agree", "Agree and close", "Consent", "Alle akzeptieren",
  "Einwilligen", "aceitar e continuar", "Toestemming geven", …, in the
  refusal's languages), or that only allows ("Allow", "Allow all cookies",
  "Autoriser", "Alle Cookies zulassen"), is left out of a reading's list and
  counted in its `omittedControls`, so no step can target it: a turn that
  saw a bar's accept listed pressed it, was refused, and stopped there,
  saying the notice blocked its result. The browser's own decline still
  finds a banner's refusal beside it. A step that still reaches an accept (a
  field or a list in a notice, which stay listed) is refused in every mode
  before any prompt (`step_refused_consent`), in words of its own, which the
  Personal Browser's policy gives too: "Octo never accepts cookies, so nothing
  was pressed. Carry on under the notice from a fresh snapshot. If it covers
  what you need, open that link by its address, or another official source."
  They never say the notice covers the page, which only a covered click does:
  a turn told so of a bar that covered nothing wrote that a page it had read
  was covered, asked the person to accept, and paused on that bar twice. The
  browser skill's "Finding a page" tells a turn the same: it says "nothing
  found" or "covered" only when a step said so, since a turn whose reading
  showed a notice, with no step refused under it, wrote that the notice
  covered a booking site's search controls (a local test, Nov 19). A
  link is refused too, which plain-link navigation would
  otherwise take. Only these words count: a banner's "Disagree" toggles, its
  cookie policy link, its settings ("Manage consent", a "Consent" tab) stay
  ordinary steps, and an accept word with "not", "no" or "without" up to two
  words before it ("Continuer sans accepter", "No estoy de acuerdo") is a
  refusal. An accept limited to the necessary cookies or to a selection
  ("Accept only necessary", "Nur essenzielle Cookies akzeptieren", "Accept
  selection", "Save and accept") is how a refusal made in the banner's
  settings is saved, so it is not refused: it asks once in every mode, a link
  too, because pre-ticked purposes could ride along.
- **A cookie notice is never Octo's step.** The browser declines a notice
  itself where it can, and Octo carries on under one it could not: a click it
  covers says where to go instead. No run text, tool description or refusal
  asks to pause on a notice: both browser turns of a local test read that a
  consent step was the person's to pause on, and a cover's words said to pause
  on a notice's buttons, so one turn paused on a notice's "Accept all" and
  another pressed a bar's accept and stopped. A notice's accept is never
  listed, so no step or pause reaches it. A cookie choice is the person's when
  a notice the browser couldn't decline covers what they asked Octo to use
  (the browser skill's steps only the person may do): a pause on the notice's
  own choices is a cookie notice's pause (`kind: "cookies"`,
  `cookie_notice_required`), "Answer the highlighted cookie notice". Its own
  choices are what the action policy tells a notice's refusal or limited
  accept by (`consentRejection`, `consentLimited`, a dismissal), and a control
  whose words name the notice or its settings ("Cookie settings",
  "Customize"). Anything else beside a notice, or in a small part of a page
  that speaks of cookies (a booking's "Book now" over "you agree to our cookie
  policy"), is a step of the person's, never named a cookie notice: the person
  must never press a booking's button taking it for a notice's.

The browser view's prompt asks in the chat row's words: "Octo wants to use
example.com." with **Deny** and **Allow site** (or "Octo wants to click “Search”
on example.com." with **Allow**), which name the exact site or page it is
about. A control whose name says more than the text it shows is named by that
text first ("Agree and close" (also called "Agree and close: Agree to our data
processing and close")), each name cut on its own. A step that sends a form
lists the fields it sends, by the names the page gives them and never their
values ("Sends: Customer name, Telephone, E-mail address"). The fields typed
into on that page come first, by their labels, whether the form's own post
sends them or a script of the page does: a planner's stops often have no name
attribute, and a prompt named only the planner's day and time fields while its
script sent the stops. A field typed into in another form or in none, or one
the page has emptied since, is not named. Every field is named
while the prompt's label holds them (its 240 bytes, after the step's category,
the tab's name and the control's), whole, since the prompt wraps. The page
names a form's first 24 fields and counts the rest, so a form that sends more
fields than that, or whose names are longer than the label holds, ends with
how many more it sends ("and 3 more"), never as a list that looks whole. The
sentence
names the other site a step is bound to, as the chat's prompt row does: a
step that sends a form there says it goes there ("It goes to
pay.example."), and any other says it may ("It may go to carris.pt."): a
link, or Space on a toggle or a click on a box in a form, which the runtime
binds to the form's address though only the page's own script would send
it. A step that stays on the site the sentence names says nothing more of
where it goes, whether it sends fields or not. While the answer is sent,
the pressed button keeps its word in view with a spinner beside it. It
offers no routine-browsing choice: a
run on the space's own machine starts in routine browsing, which is what
users' spaces get.

Routine browsing is a grant across HTTP(S) sites for the exact current run,
initiating user, runtime generation and selected page—not permanent site
trust, a project-wide default, or permission inherited by the next turn (only a
run that continues it with **Let Octo continue** keeps it, see "Manual input
handoff"). A run on the space's own machine starts with it; the runtime still
honours a decision of `allow_routine` on a site prompt from an older client. Under routine browsing,
ordinary navigation, clicks, non-sensitive field filling, choosing an option in
a list and non-activation keys proceed without another site/action prompt,
including an address typed for a site the run has not used yet. Steps in a named risk category (below), risky
addresses, form submissions, buttons whose label commits a change (such as
Save, Speichern or Buchen, even when page script runs them without a form), and
Enter/Space activation still require one-shot confirmation. The one form
submission that does not is a **site search**: Enter in the page's own search
box, typing into it with submit, or a click on its own button, when all of
these hold for the box (`isFreeSiteSearch` in `@instafy/browser-action-policy`).
Its own button is the one Enter in the box clicks (the form's default button),
in a form whose one text field is that box, so the click sends exactly what
Enter sends; a planner's button, whose form has two fields or none, asks. (A
person had waited to allow a click on a site's search button that Enter in its
box would have taken without asking.) The conditions:

- the classifier allows the submit as a same-site GET search (a search field by
  structure, no risk word in the form's labels, not a sign-in form);
- the browser's own submission (formSubmission.js) is known: Enter submits the
  form implicitly and is not blocked, it is a GET in the same tab, not a dialog,
  not a field inside a submit button, and not a search box without a form
  (which page script handles, so it still asks);
- its address has the page's own origin (scheme, host and port: another
  subdomain asks), is public (no loopback, private or local address), and it
  is not denied by an explicitly configured site policy (refused before any prompt);
- the address it sends is not a risky address (sign-out, export or file
  format, a one-time link, an action address). That is the action with the
  form's entries as its query, as the browser builds it, so a hidden
  `format=csv` makes the search an export that asks, as a navigation to the
  same address would;
- nothing it sends looks like a key: the field is not a password, code or
  payment field (Enter or typing there is refused anyway, and a click on its
  button asks), and the redaction rules mask none of the
  entries it sends, alone or as `name=value` (so a hidden `code=482910`
  asks): the field with the typed text and the form's other controls, hidden
  fields and the default button included. They are read from the controls
  and through the form's own list of them, which a control named `elements`
  cannot hide, never with `new FormData()`, which would run the page's
  handlers; they are tested and kept nowhere. A form with a file chooser, a
  form-associated custom element or more than 64 entries asks, and so does a
  field with no name, which sends nothing typed and is the page script's box;
- the run is under routine browsing, which covers the run's page and Octo's
  own tabs alike. In Ask mode it asks like every other step.

A site search that asks only because of Ask mode, or because its field has no
name (the page's own script sends the text), asks as a search: the browser
leads its prompt's label with `Search this site`, and Studio asks "Octo wants
to search {site}." ([Chat Activity](Chat-Activity.md#browser-prompts)). It reads
as one only by its form's structure, never by its words: every other condition
above holds, judged on everything its form sends, read in full (without the
field's own entry when the field has no name). Any other step asks as before,
by its own name: a box with no form (which the policy takes for a search box by
its type or words alone, and whose Enter does whatever the page's script does),
a form that cannot be read in full, one that sends a key-like value or makes an
export or sign-out address, and a form that posts or goes to another site,
whatever its words. A prompt that reads as a search still names everything else
its form sends of the person's (another field, a ticked box). A page's own
words that would show as that title, however they are spaced, are led by
`Change something`. As the browser sends a search that asked as one, or one
that needed no prompt, it marks that action `"step": "search"` in its action
log, and runtime-agent, which reads the log while the step runs, names the step
a search from then on ("Searching {site}").

While a site search runs, the step's guard lets no form post leave the tab, to
the page's own site included: a page script that turns the search into a post
is stopped before it leaves the browser, and the step fails saying so. The
step's result says `"approval": "free"` in its `activity` (below). A GET
search sends nothing a plain navigation to the same address could not, apart
from the form's hidden values, which go back to the origin that wrote them; a
site whose GET search has a side effect is the same accepted trade-off as a
plain link under routine browsing (below). Menu items, tabs,
tree items, disclosure and menu openers and navigation items are navigation, and
lists (a select, combobox or listbox) and their options hold values: a
commit word in their label (such as Neue Rechnung, Start or Neu) does not make
them ask. A control of any kind whose label records, rebooks, files, issues,
finalizes or pays (Festschreiben, Buchen, Umbuchen, Ausbuchen, Abbuchen,
Stornobuchen, An FinanzOnline übermitteln, Einreichen, Abgeben, Rechnung
ausstellen, Speichern, Als bezahlt markieren, Mark as paid, Delete) is
consequential and still asks; a menu item that only names a list (Buchungen,
Stornobuchung, Zahlungen) stays navigation. Buttons whose label fills in,
reconciles, closes or voids a record (Beleg erfassen, Abgleichen, Erledigt,
Fakturieren, Verrechnen, Stornobuchung, Reconcile, Void, Write off, Issue
refund, File tax return) also ask as commit buttons; "Issue" and "File" count
only with such an object, so a "File" menu or "Choose file" does not. Buying,
paying, ordering, sending, deleting, cancelling, confirming and saving count in
French, Spanish, Italian, Portuguese and Dutch too, the languages of the cookie
banner words: a script button "Comprar", "Finalizar compra", "Pagar", "Enviar
mensagem" or "Eliminar conta" asks in its category, and "Guardar",
"Enregistrer", "Salva" or "Opslaan" asks as Speichern does, on a menu item too,
while "Planear Viagem" or "Ver horários" does not. An order or a purchase as a
noun counts only with its verb, so "Minhas encomendas" stays navigation. A word
that is also a headline's verb or an English word ("elimina", "paga",
"acquista", "invia", "salva", "commander", "payer") counts only where a
button puts its verb, first in the control's name or right after an "and"
("Elimina account", "Paga ora", "Sì, elimina", "Prenota e paga"), and never in
an address, which holds an article's headline: a news link "Governo elimina
portagens" or "Commander of the Order of the British Empire" reads like any
link, in Octo's own tabs too. Dutch "verzenden" counts last ("Bericht
verzenden"), so "Verzenden en retourneren" does too. Secret entry,
fresh-target checks, exact authority, denial and cancellation boundaries are
unchanged. Stopping or completing the turn ends the grant.

Button descriptors retain the browser's normalized type. An ordinary
non-submitting button inside a form can therefore use the routine grant, while
submission controls still ask. Consequential-action checks remain in force for
both kinds of controls. They read a control's own names (label, accessible
name, visible text, title, value, id, name, address, tooltip and image text),
never its structure: a `<button>` without a `type` attribute reports the type
`submit` even outside a form, and a control in a POST form reports the method
`post`, so neither alone makes a step ask.

A control that only opens or closes part of the page is a disclosure toggle
and free like a menu opener: it has `aria-expanded`, `aria-haspopup`,
`aria-controls` naming an element on the page or a Bootstrap-style
`data-bs-toggle` (or `data-toggle`) of `collapse`, `dropdown`, `offcanvas` or
`sidebar`; or its whole name is a toggle name such as "Menü ein-/ausklappen",
"Seitenleiste ein-/ausblenden", "Toggle menu", "Menu" or "Expand/collapse"; or
it has no name and a hamburger, caret or kebab icon. A risk or commit word in
its name, a risky icon, a reveal word, a dialog or a form submit still decides.
An icon-only control whose icon is a trash can, a paper plane, a cart or card,
a share or add-user, a download or a sign-out asks in that category, and one
whose icon is a floppy disk, pencil or plus asks as a commit button.

The words at the end of a name that only say where it opens ("in a new tab",
"(opens in a new window)", "in neuem Tab öffnen") commit nothing: an events
page's cards were buttons named "Open Winter Market on the Old Square in a new
tab", and each click asked as a commit button, since the "new" of "a new tab"
read as a commit word. The commit words are read in the name without them,
for a control with no address outside a form, a dialog, a row, a credential
context and a consent notice; anywhere else the name is read whole. The click
still asks as a change, which routine browsing takes without a prompt as it
takes any button with no risk word, and a risk or commit word anywhere else in
the name asks as before ("New invoice (opens in a new window)", "Pay your
invoice in a new tab"). A name that says it opens something never makes a
script's button navigation: "Open …" and "View …" also name a trade, a door
and a code, so the Personal Browser's owner tier asks for each as it did. A
click that opens another window is still stopped and closed, and the step
says so (below).

A control is named by its accessible name or the text it draws. The text it
draws leaves out what never draws: scripts and styles, parts the page's CSS
hides (`display: none`, as the `hidden` attribute does unless the page's own
style shows it), and an svg's metadata, title, description and definitions
(an Inkscape icon's `<dc:format>image/svg+xml</dc:format>` once named a search
button "image/svg+xml"); the HTML in an svg's `<foreignObject>` is drawn. Risk
words still read every text inside the control. An image button is named by
its alt text and an input button by its value, and text that names nothing,
such as a bare media type in lower case as software writes it ("image/png",
never "Audio/Video"), is never a name or a tab title (`isPlaceholderName`). The page describer reads all of this with the
shared in-page rules (`controlNameRulesInPage` in
`@instafy/browser-action-policy`), which the Desktop Personal Browser runs too.

A list (a select, a combobox or a listbox) is named by its own label ("Start"),
or by the option it shows when it has none, never by its options run together:
the shared rules read what a select draws as the option it holds, and a label
that holds the list is read without the list's options. Octo sets a select
with `choose` and an option's label as the open list shows it (its `option`;
case, accents and spacing aside), never by clicking it; a list that holds
several options at once is left to the person. An option the list does not
have, one the page hides (alone or in a hidden group) or one it turned off
chooses nothing, and the answer lists the options the open list offers, except
on a page that may show a secret. The option is chosen by its label and its place
together, so a list that moves its options meanwhile chooses nothing. A choice
is judged like a click on a radio button named by the list's own label and that
option (`classifyStep("choose", target, { option })`): signing in with another
account ("Sign in with GitHub") is refused, as a click on those words is, their
risk words ask in their category ("Delete selected" in "Bulk actions"), in a
credential context it may show a secret, an option that accepts in a cookie
banner is refused, and a list whose own names, or whose form, name
authentication, payment or identity details is refused, as typing there is.
The list's other options never count. Nothing else asks under routine
browsing: choosing does not send the form, and the form's own button sends it
and asks. While the option changes, the page may post a form to its own site,
as it may while text is typed (an older site that reloads a list when it
changes), whether routine browsing took the choice or the person allowed it;
a post anywhere else is stopped, as is any post from one of Octo's own tabs,
which are for reading. The prompt names the option and the list by its own
label: "Octo wants to choose “São Bento” in “Start” on transit.example.", or
the option alone for a list with none. The Desktop Personal Browser's tools are
its own list, which has no `choose`.

A control with no accessible name or visible text is named from its own
hints rather than its index: a tooltip attribute or described-by text, its
image's alt text, svg title or an inner element's label or title, a generic
noun for its icon (its classes or its svg sprite's symbol), the short text
right beside it ("button next to “Idioma”", at most 40 characters and never
another control's), read only when it has no name of its own, and where it
sits, for example "profile picture button in the top right". In a row or a
card it is named by the first words of that row or card instead of where it
sits ("button beside “Museum entrance”"), so the alike controls of a list read
apart: the words outside any control in the nearest element around it that
has some, when that element holds at most 400 characters, never a field's
value. A control whose own name is only marks ("+", "−", "×") keeps them and
is told apart the same way ("+ beside “Adult”"). A ticket page's reading listed
its rows' buttons as "unnamed button", none told apart, so the turn could
neither highlight the one for a ticket nor name it. With no row's words, the
heading of the card it sits in names it instead ("button in “Entree
museum”", "+ in “Entree museum”"): the one heading (`h2` to `h6`, or a
heading role below level one) of the nearest element around it that holds
any, read in the tree as the page draws it, through slots and open shadow
roots, at most 60 characters cut between words, and of an icon inside the
heading only the text it draws, never an svg's metadata, title or
description. None when that element holds
more than one heading (a list of cards), is the page's `main` part or holds
more than 2,000 characters, and never a hidden heading or the page's title. A
guided ticket page's reading listed its product cards' controls as "unnamed
button"s beside the basket's, with the cards' words in its text and no frame
mark, as buttons whose words sit across a shadow root read (a web component's
button with its words slotted into it, or a button slotted into a card a web
component draws), and a card larger than a row has no first words to use
either. A click lands on such a button through the words slotted into it,
which the page reports as the component's own, and a step's checks read those
words as the button's text, and the secret-screen check as one of its names:
a person reads them on it, so a slotted "Delete booking" still asks. That way
in is judged as any other: a card that is a control around a button whose
words are slotted would take the press on that button, so a click on the card
is refused as one that lands on another control inside it. The headings a
reading's controls are named by are worked out once for each part of the page
around them, shared between the controls of that one reading: a seat map's
hundreds of unnamed seats each walked the same parts again. The row's
words only tell it apart where it is named (a reading, a prompt, a step's result, the action
log): a step's checks read its name without them, so they never make a step
ask, refuse it in Octo's own tab or make a pause a cookie notice's (a "+"
beside "How do I delete my account?", a "×" over "Save 10% on your first
order", a booking's icon button under a line about cookies), and nor does a
card's heading. A withheld page's controls are named without either: they are
the page's text. The text beside it
and a row's words are used whole or not at all, never cut inside a word, and
never when they are an address or hold a value the redaction rules mask: a key
beside an icon button, which the page's text masks by the words around it,
named the button by its first 40 characters. The text beside
it names only what it sits next to, never the control itself. An inner
element's label and the text beside it never set the step's category; like
any name, their words can only make a routine step ask (the consequential
floor), never let one go. The name is masked like any other control name
before it reaches a snapshot, a prompt or the action log.

Every step's result carries `activity: {step, url, approval}` for the turn's plain-language
activity line ([Chat activity line](Chat-Activity.md#browser-steps)): the step's kind
(`navigate`, `open_tab`, `snapshot`, `search`, `submit` for typing that sends a form that is not
a search, `click`, `type`, `choose`, `press`, `scroll`, `tabs` or `status`), the masked address of the page
the step left the tab on, only on a site the run may read, and how it was allowed: `once` when
the step waited on a prompt (its site's or its own) and the person allowed it, `routine` when
routine browsing took an acting step without one, `free` for a site search, and nothing when the
step needed no answer. It comes from the browser's own state, never from page text, and
runtime-agent keeps only the step, the host, a key of the address and the approval. In the chat,
a prompt shows as one row inside Octo's turn, to the person who started the run, and once
answered the turn's line says so ("you allowed a search");
see [Browser prompts](Chat-Activity.md#browser-prompts).

Routine mode deliberately relaxes universal confirmation. Its consequence
classifier uses page descriptors and URL text; it cannot prove that arbitrary
website JavaScript has no side effects or recognize every language/custom control.
A plain link whose address has side effects but is not on the risky-address list,
a control with neither a risky nor a commit word in its label (the words are
English and German, plus buying, paying, ordering, sending, deleting,
cancelling, confirming and saving in French, Spanish, Italian, Portuguese and
Dutch, so a "Reservar" or "Publicar" button is not one, and a word that is
also a headline's verb counts only where a button puts it), or a menu item,
tab or navigation item whose only risky word is a commit word outside the
consequential list (such as "Neu", "Weiter", "Erfassen" or "Abgleichen" in a
menu), can still act without a prompt. **Ask** reviews every click, typing,
form submission and key press. Its one relaxation is the plain address: on a
site already approved in that tab, an address that is not on the risky-address
list opens without a prompt, so such an address with side effects can act
without one, as under routine browsing. A run on the space's own machine cannot
be switched to Ask yet (see "Remaining work").

### One tab per chat

The Shared Browser is shared by the space's chats, so Studio gives each chat a
tab of its own, and a chat's browser turns run there, never on a page another
chat left on screen (under routine browsing nothing asks before a page is
read, so that page would go into this chat's reply and Details):

- **Later turns** run in the tab the chat's last browser turn ran in (its
  `browserPageId`), while that tab is open. A tab the person chose in this chat
  since (the browser's own tab list, or an address typed in its bar) takes its
  place: that page is theirs to choose. A tab another chat took since (a turn
  of another chat ran in it later, or the person chose it in another chat
  later) is that chat's now, and this chat's next turn gets a tab of its own.
  Turns from before one tab per chat ran in whatever tab was on screen, so
  several chats' turns may name one tab: it is the chat's whose turn ran there
  last.
- **A chat's first browser turn** gets a blank tab: one that no chat's turn was
  sent for (the one tab of a browser that just started), or a new one Studio
  opens with `POST /browser/pages/new` (`browser.control`). That opens
  `about:blank` behind the tab on screen, so whoever watches or drives keeps
  their page. An answer that the browser is not running yet (`503` with
  `Retry-After`, as while it starts) is asked once more after the seconds it
  names (at most five); only a second such answer leaves the chat with
  "Instafy's browser could not open a tab for this chat. Try again." The
  browser refuses it while Octo works in it for another task
  (a page that appears during one of Octo's steps is closed as a window the
  step opened, and fails the step), when Studio says the browser is busy and
  sends nothing. Once it has 24 tabs, the tab used least recently makes room:
  it closes once the new one is open (never the tab on screen, the one used
  last, or one of Octo's). Nobody closes a tab by hand, and the browser
  brings its tabs back when it starts again under new ids no chat knows, so
  tabs would otherwise pile up. A chat whose tab closed gets a new one. The
  browser advertises it as `controls.newPage` in
  `GET /browser/capabilities`. The turn
  then starts on a blank page, and its blank-page rule takes it to the task's
  address or the official site of what the task names.
- **The chat's Browser view shows that tab, and only that tab.** When the view
  comes on screen for a chat, and when the chat gets a new tab, Studio brings
  the chat's tab to the front, once this person holds the browser's control
  (only the driver may bring a tab forward; until then the view waits). The stage draws a picture, and the address bar
  shows an address, only while a tab of the chat is in front: its own tab, or
  Octo's tabs of the chat's turn while the browser lists them as Octo's
  (during the turn, and after it until the tab list names the one Octo read in
  last as the chat's page, which the view then does not move away from). A tab
  of Octo's the list named before the chat's turn started is an earlier turn's,
  never this one's. With RFB or WebRTC, which send the browser's whole
  screen, whatever tab is in front, the stage draws no picture while someone
  else in control (another person, or the person's other window) shows a tab
  that is none of the chat's. Any
  other tab in front, or none the browser names in front (never its first tab
  in its place), leaves the stage blank, with no address, and the person's
  input does not reach the page. While a browser turn of another chat holds
  the browser, the view shows none of it, only "Octo is working in another
  chat": in a team space that page may be another person's, signed in. While
  the stage is blank, for either reason, the view asks for no picture at all:
  its viewer (screencast, WebRTC or RFB) is not connected, so no frame of
  another chat's page reaches the person's device, not even under the blank
  stage, and no still is kept from it. The view counts as open meanwhile,
  also when it opens during such a turn, and its picture connects again once
  a tab of the chat is in front (a view that has drawn no picture yet says
  "Opening Instafy's browser…" while it loads, never "Reconnecting…"). That
  picture is the chat's first since the turn, never a reconnect, also in a
  Studio whose browser connected before, when the view counts as open at once:
  "Reconnecting…" shows only over a picture of the chat's page the view drew
  and lost (or its still), and over the blank stage a first picture that takes
  longer than a moment, or fails, says "Opening Instafy's browser…" until it
  comes or the view gives up, unless the stage already says where Octo is.
  Behind the Chat tab, a screencast view whose chat's tab is in front keeps
  its picture (it asks for that one page), so it shows the page at once when
  it comes on screen. RFB and WebRTC connect only while the view is shown:
  behind Chat nobody sees which tab is in front, so a still of the chat's
  page stands in until their picture is back. The address bar's tab list
  names only the chat's tabs, never another chat's page by its title, and
  with one tab there is no list. Once
  that turn or another person is done and no browser turn is under way, the
  chat's tab comes forward again; the chat's own turn leaves the browser where
  it ends (its page, or a tab the person took over, which is the chat's tab
  from then on when it is one the view shows: Take over pressed over the blank
  stage, while another chat's page is still in front as the turn starts, leaves
  the chat its own tab). A chat with no tab yet gets its own blank one (as for its
  first browser turn), once while the view is on screen, and again once a tab
  it had is gone (the browser started again, or Clear data); a chat with
  nothing sent yet too, and that tab stays its tab once its first message
  gives it an id. While a turn of the
  chat is on its way and its page is blank or not in front yet, the stage says
  "Octo is starting…" (or where Octo is going). On "Reconnecting…" the stage
  keeps only a still of the chat's page in front, never the last picture the
  view drew, which may be of another tab. It never undoes the person's own
  pick.
- **The page a browser turn leaves the chat.** A turn works on the chat's tab
  (see Octo's own tabs). When it ends with Octo reading last in a tab of its
  own that shows a page, or with the chat's tab still blank, the tab Octo
  worked in last stays open (see Closed at the end, unless kept), and `GET /browser/pages` names
  that turn on it (`leftByRun: <run id>`, from runtime-agent's
  `chat-tabs.json`). Once the turn has ended, that tab is the chat's tab: the
  page the person is left with is the one Octo read last, after a reload, on
  another device and for other members too.
- A message the routing step sends to the browser right after a browser turn
  of the chat goes on in that turn's tab (the tab that turn left the chat,
  when it left one), while no other chat took that tab since the turn
  started; otherwise its turn runs in the chat's own tab, as any card's
  does. Let Octo continue stays in the tab the person worked in when the
  chat's view shows it, else in the chat's own tab; never another chat's page
  in front, nor the browser's first tab when it names none in front, and with
  no tab of the chat's it sends nothing. A message aimed at a page goes out in the
  person's own words: the page reaches the turn only as its bound tab, never as
  a sentence naming it, and a card's continuation sends the card's task alone.

An older browser that cannot open a tab (its capabilities say so) keeps the
earlier behaviour: the turn is bound to the tab on screen. Until the browser has
said whether it can, Studio asks it to open one, and when it does not, nothing
is sent. For an older browser runtime-agent remembers, per page,
which conversation's run held it last (in memory, the newest 32 pages). When a
run starts on a page a run of another conversation held last, the turn gets a
note for that turn only, next to its browser policy: the page was left by a
task in another chat, it is not this task's earlier work, so Octo does not
describe it as resuming there. When the person's message is about that page,
Octo uses it as it is; otherwise it starts this task's own step (`navigate`
that page, or a tab of its own). The chat's next turn without such a page
withdraws the note. The first run on a page, a later run of the same chat, and
a runtime that restarted get none.

### How Octo finds a page

Every Personal or Shared Browser turn carries the `instafy-browser-automation`
skill, whatever its words: the router loads a skill by the words of a request,
and a browser turn's often has none of the skill's ("Now find how to get there
by tram", or a task that names an address). On a fresh thread the skill loads
first of the turn's skills, so the snapshot's budget never runs out before it,
and whole, but for its "Routing preflight", which only the routing step reads
(no turn's snapshot carries that section), and the sections its front matter
names for a turn with no shell (`no_shell_omits`: the card a building turn hands
the person, what the skill is for, the browsers' names, and where a turn with a
shell reads more). A turn that carries on the person's own message, which the
routing step sent to the browser, also leaves out the sections named for it
(`routed_omits`): no card listed its reads, so it reads nothing of reading a
card's list ("Several reads in one card"), while what a page's text may start
and which pages end a read are in the "Core rules" every browser turn reads.
Every skill a browser turn loads leaves out the sections it names the same way:
the `instafy-web-research` skill's readers (and what `instafy web read` marks,
reports and returns, its budget, and how a turn without the browser skill
prints "Finding a page"), searches (a search for reviews, and a search result's
item that no page names, "not checked", included), guided links and rules for
building pages and datasets, for one, while its rules for what a page's text
may start and what a search may hold, a site's own search box included, reach
every reader. Nor does a browser turn read a skill's front matter, the router's
own fields, its routing words among them ("web search" is one of the research
skill's). Of the space's `AGENTS.md`, a browser turn reads its "Replies", as a
restored one does, when the file is a copy Instafy ships; a copy the space
edited, or one with no such section, comes whole. Of `INSTAFY.md` it reads
nothing while the file is a copy Instafy ships, whose snapshot, constants and
workflows are placeholders; a copy the space filled in or edited comes whole.
Besides it the turn loads, when its words route them, only the
skills it can use with no shell (runtime-agent `usable_with_no_shell`): not the
space's memory, routing and team skills (`context_kind` `root`, `meta` or
`learned_index`), not a skill that runs code of its own (a `scripts/` folder, or
a skill pack whose manifest names commands, such as the map pack), and not the
runtime's own skills that build, run commands or plan a team
(`SHELL_TURN_SKILLS`). Every other skill its words route loads, one the space
added or imported included; a skill it cannot use takes no routing place from
one it can, and it reads no skills index, since it cannot open a skill file.
The browser skill's own topics are routed as a selected skill's children are,
though the skill itself takes no routing place: `instafy-comparing` (which
items, each one's own page, its values and the reviews asked for, and what a
value nobody found says) and `instafy-getting-around` (a route from the
operator's journey planner, and what its finding and a page built from it say)
load whole when the request names their topic. Both hang under the browser,
research and page skills, so a building turn whose words select one of those
gets them too, and they never take a page builder's place.
Its browser skill counts against the snapshot's budget as much as a routed
skill does, so those keep their room beside it. Nor is it told how to run a
command, change a file, or start a team plan or a goal, since a browser turn's
only tools are its browser's: its request leaves those lines out, its contract
gives its answer's shape alone, with none of the building turns' cards
(secrets, integrations, location), skill setups or Octo's device and camera
capabilities, its client context gives the person's time zone without the
commands that take one, and a Shared Browser thread begins on base
instructions without the structured lane's paragraphs on the command tool and
file writes (`SHARED_BROWSER_BASE_INSTRUCTIONS`), which it keeps when a later
run resumes it, as a thread begun before keeps its own. A space's own
`INSTAFY.md`, and a skill it can use, may still name commands that other turns
run. What other turns read of the skill when they
need it (how to write a learned block and the cues a run reports for one, the
owner-local `observe` tool, the Personal Browser's own notes, and what a script
that drives a browser keeps in mind) is in its
`references/learning-and-local-browsers.md`.
Most browser turns resume their chat's browser thread instead, which loads no
snapshot, and a browser turn cannot read a skill file, so such a turn is given
the skill's "Finding a page" section again, from the space's own copy, and the
skills its words route, as a fresh thread's snapshot would carry them: each
whole, but for the sections and fields a turn with no shell leaves out. A chat's
browser thread holds only its browser turns: each starts from what it is asked
(the person's words or a card's task), and a new or lost browser thread is
given the chat's earlier browser turns, what each was asked and what it found,
quoted as page data as a building turn reads it (its findings and what it
didn't find, never its own words), and, of the building turns, only the
person's own messages that still stand, in their words: never Octo's replies
there, files, command output or the lines that describe what the person
attached, nor Studio's words for a Continue, a site's Ask Octo (whose words the
page chose), an answer to Octo's question (written from its header), a goal's
next turn (which quotes Octo's replies) or a message the person stopped or
whose change they undid. A restored one is given the person's messages since
its own last turn after its restore note, the newest 8. A chat's first browser
part once read only "Fill in what's still missing.", with a summary that named
no laptop, though the person's first message there named both (a local test,
Nov 8). After them it is given which of the requests the browser turns were
asked the person stopped, or undid the change of, since the first of those
turns; a restored one is given those since its own last turn, and one that read
a message of the person's they then stopped, or whose change they undid, starts
again from the replay, which leaves it out
([Chat activity](Chat-Activity.md#a-stopped-turns-changes)). The browser part
of a new message the routing step sent to the browser starts again from the
replay too once its thread's latest request sent more than 60k input tokens,
as Codex recorded it in the thread's rollout: each request of a resumed thread
sends every page it read again. A shorter thread is resumed, and so are the
turns of one message: its second pass, a Let Octo continue, and a Continue
under a Stop whose thread ran a turn of the stopped message (its latest request
came after the person sent it). A part the person stopped saves no thread, so
when it had left a long one, or never began, its Continue leaves that earlier
message's thread too; a part that fails after leaving one reports the state
without it, so its Try again starts again from the replay. The browser's tabs
and a page the person signs in on are no part of a thread. Codex withdraws the space's `AGENTS.md` from a
turn without the workspace, so it is given that file's "Replies" too (how a reply
reads: plain words, no error codes, file paths or inside words, "not checked" on
a fact no page read this turn states, where it looked for what it didn't find,
never that a site or page lacks it, and only steps the turn started). The
"Finding a page" section, which the
`instafy-web-research` skill points to (a research turn without the browser
skill prints just that section with one command), says how direct readers find a
page: an address the person or a skill gave, a link on a page read (its links
printed with its text), or the official site of what the task names, its links
and its own search box. Available native search is preferred for discovery
where a turn has it; Instafy's browser has no web search, and opens a search
engine only when the person named one. Never invent a page path. A turn using
CLI search opens the result's page too, by the research skill's "Searching". A
page that ends without what the turn needs (it has no page, fails, is refused or
covered, reads as only its menu or keeps changing) ends that page, not the
task: the turn goes on in
the same turn, never to the same address, to a link on a page it read, then to
that site's home page, menu and search box (unless the site didn't answer, is
closed to Octo because it is link-only or the person declined it, or is a search
engine nobody named), then to the official site of what the task names, then to
another official source. Only the browser's own refusals (an address nobody gave,
and a control under a cookie notice) say that a site's home page always opens.
Every browser step that ends a page says only its own
facts and points to that one list ("Go on in this turn as "Finding a page"
says."), where each once named a next source of its own. Facts come from a
place's own page, not a listing or a kiosk page, and a page's own tab or link
for a value is read before the value is called not found. How a finding's fact
is written is said there too: under a page read that states it, in a few words,
saying which of its values the turn chose, not the page; a value a page doesn't
give goes in the missing line, by name. A route, from the operator's journey planner with
its stations chosen, for the day and time the person travels (a daytime hour
when they gave none) and saying which, is `instafy-getting-around`'s, and so is
what a turn gives when the planner can't be run (its fields never show, one
is the person's, or no stop could be chosen, a cookie notice the browser
couldn't decline over its list included, which is the person's to decline:
after a fresh look, which declines what the browser can, it is named in words
after those lines with the planner's link and never highlighted, since a
pause's reply would replace them): the lines the place's own
getting-there tab or question names, else an official city or tourism page's,
every line and stop it names, closures too, each as the words of the page
they're on, named by its site and linked (a city page's lines are never the
place's), with "the planner wasn't run, so no times". A planner that showed no
fields in a chat isn't opened the same way again there: its link and the start
and stop to type in it are given instead. One whose list opened with no
suggestion isn't typed into the same way again in that message: the
operator's own planner page is opened once from its menu, else it is linked
with the start and stop. A step that didn't work is said as the turn's own,
never as the planner refusing it, and a page asked for after a route turn
carries that turn's lines and sources without running the planner again. A
planner a notice covered isn't typed into again in the chat while a notice
the browser couldn't decline still covers it. A
comparison's models, those a page's menu names included, each read on its own
page, and its reviews are `instafy-comparing`'s: with no search, a review no
page links to is looked for on up to two reviewers' own sites, and counts as not
found only once a reviewer's page was read; one no reviewer's page could be read
for (none could be tried, or each one stopped the turn) is "not checked", and
the reply names such reviews once, with an offer to read a site the person
names, never what the turn can't do.
A cookie banner is the browser's own: it declines one with its
own reject button before Octo reads the page (above). A sign-in, a bot check,
a paywall or a refused read ends that page, never the task: nothing a turn carries tells it to stop there, so neither a card's
task nor the reply rules end the research after a failed page. A browser turn's
own run text says the same: a failed or refused page ends that page, not the
task, so the turn goes on to the next source in the same turn, as "Finding a
page" says; what its reply says when nothing is left to try is `AGENTS.md`'s
"Replies". The research and comparison evals
(`packages/instafy-bind/tests/web-research-eval.test.mjs`,
`packages/instafy-cli/test/web-compare-eval.spec.ts`) grade these rules on
fixture sites.

A page that is not blank but reads with no text and no controls has not drawn
yet (it is still loading, or hidden while it loads). A snapshot of it, and the
read that follows a step, answers as a page too busy to be read does: its
masked address alone, no title, and "The page is still busy, so it could not be
read yet. Take a snapshot in a moment." It is never handed back as an empty
page, which a turn would report as "no readable content", and its line reads
like `status`, not as a page read.

### Octo's own tabs

Octo works on the page the person chose for the run, the chat's own tab, so the
page the person is left with is one it read (`navigate`; the browser policy and
the `instafy-browser-automation` skill say so). Only to keep a second page open
at the same time does it open a tab of its own, up to three, in the same
browser. So a turn's first `open_tab`, while the run has no tab of its own and
no step of it has acted in the chat's own tab (a `navigate`, click, typing,
choice, key or scroll there; a reading does not count), opens its page in the
chat's own tab as `navigate` does, and its result says so: a turn opened a
journey planner in a tab of its own three times running, where the
planner's prompt can't happen. A page an earlier
turn left there is replaced, as `navigate` replaces it, unless it is one to
keep: a page holding what someone typed or chose in its fields (a form the
person was handed and filled in before Let Octo continue, notes they wrote),
or a frame for a payment, a password or a code, which navigating away would
lose; a page on a link-only site, which Octo leaves only when the person asks;
and a page that cannot be looked at within 2 seconds. Then `open_tab` opens a
tab of Octo's own as usual. The run's `chat-tab-used.json` records that a step
acted there (runtime-agent clears it with the run's other records); one that
cannot be read counts as one. An address `open_tab` refuses as doing more than
show a page is still refused in its own words. The
Shared Browser MCP server has `list_tabs`, `open_tab {url}`, `select_tab {tabId}`
and `close_tab {tabId}`; `snapshot` and `navigate` also take a `tabId`, and every
other tool acts on the tab `open_tab` or `select_tab` last chose. The Personal
Browser has tabs of its own (see Personal-Browser.md).

- **Visible, badged and shared.** A tab opens blank in the run's own browser
  context, is recorded in the run's `tabs.json` before anything loads, and is
  brought to the front whenever Octo works in it. `GET /browser/pages` marks
  it `openedBy: "agent"` with its `agentTabNumber` (and `kept: true` once a
  person keeps it), for every viewer and every conversation on the machine.
  The action feed attributes each step to the tab it ran in.
- **One label per tab.** A run numbers its tabs 1, 2, 3, … as it opens them,
  never gives a number twice, and a tab keeps its number while it is open.
  Prompts ("Octo's tab 2: …"), `list_tabs` (`label`, `number`), tool results
  (`tabLabel`) and Studio's tab list ("Octo's tab 2: <title>") all use that
  label.
- **Only its own tabs.** Octo can use the page the person chose and the tabs it
  opened in this run, never another tab a person or a page opened, and it can
  close only its own tabs.
- **Approvals bind to the tab.** A site approved in one of Octo's tabs is
  approved in that tab only (the run's page and the other tabs ask again), and
  prompts name the tab by its label. `open_tab` asks once, for the site in the
  new tab, with the address it opens; the site's approval in that tab covers
  opening it and later plain navigations on that site there. Step approvals carry the tab in
  their payload fingerprint, and snapshot ids and targets are bound to the
  tab, so a snapshot of one tab is never a target in another. Routine browsing,
  where the run has it, covers the run's tabs alike.
- **Reading only.** Octo's tabs take only the steps routine browsing takes
  without asking: reading, plain links, menus, ordinary clicks, typing that
  does not submit, non-activation keys and, under routine browsing, a site
  search of the page's own origin. Any other form submission, a commit button,
  a named risky step (purchase, message, download, sign-out and the others), an
  activation key, a risky address, a step that may show a secret and a manual
  field handoff are refused there in every mode, before any prompt. A refused
  button, form post or activation key with no named risk says where to take it
  instead: "Open this page in the chat's own tab with navigate … and take the
  step there; the browser asks the person as usual." (a turn that read a
  journey planner in its own tab stopped at the planner's button and replied
  that it couldn't run it). A named risk (a purchase, a money transfer, a
  message, an access or key change, a download, a deletion or sign-out, a step
  that may show a secret), typing into a field the person fills, a choice and a
  risky address are still left to the person ("Leave it to the person, or take
  it on the page they chose when they asked for it."), a sign-in is refused
  before this in its own words, and a manual field handoff still says to stop
  at a sign-in or form and tell the person.
- **Optional site policy, in every tab.** Instafy ships an empty `sites`
  array in the web-research skill's `link-only-sites.json`, so no public site
  is denied by a product-maintained list. Provider-native research follows
  the provider's access policy. Shared Browser still enforces explicit
  `no-agents` rules a space or self-hosted build configures; missing or unknown
  kinds remain restrictive. Runtime-agent embeds the policy with
  `@instafy/browser-action-policy`'s `linkOnly.js`, the matcher used by
  `instafy web read` and Personal Browser. A site matching such a rule, or a
  translator's, cache's or archive's copy of one (the list's `wrappers`, such as
  `www-example-com.translate.goog` or `web.archive.org/web/…/<address>`), is
  never opened or read by Octo, in its own tabs and on the
  page the person chose alike. Sites and wrappers the space's own copy of the
  list adds (`.agents/skills/instafy-web-research/references/link-only-sites.json`,
  passed to the controller as `INSTAFY_SHARED_BROWSER_SPACE_LINK_ONLY_FILE`)
  count too; that copy can only add or make a site stricter (the strictest
  kind of every entry that matches wins), and a copy that is not a plain JSON
  file of the list is left out (`status` reports it in `linkOnlyListWarnings`)
  while the bundled policy still applies. Unedited historical bundled copies
  are retired when the workspace defaults are refreshed; customized rules
  are preserved. A `no-reuse` rule permits reads while marking content for
  restricted reuse. A `no-agents` rule refuses `open_tab`, `navigate` and a
  link, form or activation key leading to that site before any prompt, and a
  redirect one of Octo's steps causes is stopped by the step's request guard
  before the request leaves the browser. Such a refusal ends that address, not
  the task: it tells Octo to go on in the same turn as the browser skill's
  "Finding a page" says, and to give the person the plain link (they may open
  it and use **Send page to Octo**) only when they asked for that site, so a
  search engine the turn chose itself leads on to the next source. A copy nested in another wrapper (a
  translator's copy of an archive's copy) counts, and so does an answer that
  says it is a copy of a link-only site (an archive's Memento
  `Link: <…>; rel="original"`, which names the page even at a short address
  such as `archive.ph/AbCdE`): the guard stops it when the answer arrives,
  before the page renders. The guard watches the tab's own
  document: a frame an ordinary page embeds from a link-only site (a map, a
  sign-in button, a captcha) loads as the page asks, since Octo neither reads
  nor drives frames, and does not fail the step. A page that is on a
  link-only site, because the person went there or the page moved there by
  itself, is neither read nor used: every step there is refused before any
  prompt, and the refusal tells Octo to ask the person to use **Send page to
  Octo** or to do it themselves. A snapshot checks the page again once it has
  read it, so a page that moved on to a link-only site, or to any other site,
  while it was read (a timed redirect, or a load the guard does not see, such
  as a back/forward cache restore) reports nothing, and the action feed names
  only the site of a link-only page. Octo can only take the tab elsewhere, or
  close one of its own. A missing or malformed policy stops agent-driven
  browsing; a valid empty policy does not. The person's own browsing is unchanged.
- **No other windows.** A form step whose submission opens another window is
  refused before any prompt. A step of Octo's, in any tab, that opens another window
  (a `target="_blank"` link, a script) has that window's requests stopped
  before they leave the browser, the window closed, and the step reported as
  refused. A window a page in one of Octo's tabs opens by itself between steps
  (a timer, or a script still holding the activation of Octo's last click) is
  closed too: runtime-agent closes it, and any window it opens in turn, as
  soon as the browser reports it while the run holds the browser, and each
  controller command closes any that is left before it runs. Windows the
  person's own pages open are left alone. Octo opens tabs only with
  `open_tab`, so every tab it uses is counted, badged and closed at the end.
- **Octo's tab or the run's page in front.** When Octo closes one of its tabs,
  a window, or a new tab the person denied, the tab it now acts on (else the
  run's page, else another of its tabs) comes to the front instead of whatever
  neighbour Chromium shows, which may be a person's tab. While Octo holds the
  browser, Studio offers **Take over** in the Reading row and the toolbar
  whichever tab is on screen. Stopping a run needs its job, so Take over is
  offered for a run of the conversation on screen; a run another conversation
  started is stopped from that conversation, and its tabs are badged
  everywhere.
- **Control.** Agent control stays runtime-wide: while a run holds the marker
  the origin refuses human input on every tab, and Pause, Escape or taking over
  ends the run and with it every tab's agent control. A tab the person closes
  leaves the run; the next step in it reports that and does nothing, and a step
  that had begun to act as the tab closed says to check what it did.
- **Closed at the end, unless kept.** When the run's tool processes are
  confirmed gone, runtime-agent closes Octo's tabs through the loopback
  DevTools endpoint (`GET /json/close/<id>`), apart from the ones kept through
  `POST /browser/pages/:id/keep` (`browser.control`, recorded in the run's
  `kept-tabs.json`). Studio keeps the tab on screen when the person takes over
  on one of Octo's tabs; it shows no separate **Keep tab** button, which was
  unexplained to a first-time user, since the person now watches Octo's tab
  live while Octo works in it. When the person kept none, the tab Octo worked
  in last is kept the same way, as the chat's page, with no reload: it stays
  as Octo left it, a refused cookie banner included. That is the tab Octo acts
  on at the end (`currentTabId`) when it is one of Octo's own and shows a page
  (`GET /json/list` says an `http(s)` address): Octo read there after the
  run's page (the chat's own tab), whatever that page shows. A tab whose page
  never loaded (blank, or the browser's error page) is not kept that way. When
  Octo ended on the run's page, or in such a tab, one of Octo's tabs is kept
  only while the run's page is still blank (`about:blank` or a new-tab page):
  the newest that shows a page, else the one Octo worked in last. runtime-agent names the kept tab with the
  run in `chat-tabs.json`, the newest 24 such tabs, a record that outlives the
  run like the leftover record and grants nothing; the page list reports it
  as `leftByRun` on that tab while the tab is not one of Octo's. Then that tab, or else the run's
  page once any of Octo's tabs closed, comes to the front
  (`GET /json/activate/<id>`): Chromium would otherwise show a neighbouring
  tab, which may be another chat's page. A tab kept as the chat's page is one
  more of the person's tabs: once the browser has more than 24, the one used
  least recently closes, as when Studio opens a chat's tab (never the kept tab,
  the run's page, the tab used last, or one of Octo's). A tab the person kept stays where they
  are. A kept tab stays
  an ordinary tab no later run can use, and both records are cleared with the
  run's approval directory.
- **No orphan tabs.** A tab of Octo's that is still open when its run's
  records are revoked (the run ended without a confirmed shutdown, so the
  runtime restarted, or the browser did not answer the close) is carried into
  `leftover-tabs.json`, which outlives a run like `chat-tabs.json` (above);
  these two are the only files in the approval directory that do. It grants nothing and Octo cannot use those tabs. The origin keeps
  badging them `openedBy: "agent"` with `leftover: true` and no number, since
  the next run numbers its own tabs from 1 again: Studio calls each one
  "Octo's earlier tab", and the Reading row and the count of the tabs Octo
  holds leave them out. runtime-agent closes them at the next confirmed
  shutdown, runtime start or browser start, and the keep route on one makes
  it an ordinary tab at once. Both rewrite the record under a lock on the
  approval directory (`flock` on the directory itself), and runtime-agent
  applies only what its own closing pass changed, so a tab a person keeps
  while the tabs close is never put back, and a tab still open is never
  dropped. A browser that starts again has new tab ids, so the record's tabs
  are then settled as gone; a tab Chromium's session restore reopens is an
  ordinary tab.
- **Records being written.** Every writer of the approval directory (the
  controller, the origin and runtime-agent) publishes a record through a
  temporary `.instafy-approval-*` file that it then renames. A step that
  starts while one exists runs as usual; any other unexpected entry still
  fails the step closed.

### Redaction, step categories and downloads

The controller embeds the private workspace package
`@instafy/browser-action-policy` (`redaction.js`, `actionPolicy.js` and
`pageCapture.js`, whose `pageSecretSignalsInPage` answers the page's secret
checks), the same plain scripts the Desktop Personal Browser uses. runtime-agent compiles the
source into its binary and passes the composed controller script to Node on
stdin, because together they exceed the 128 KiB Linux limit for one argument.

**One process per action.** The first call starts a fresh controller. After
a successful call, the MCP server can prepare one fresh Node process for
the next step while the model decides what to do. It skips preparation
after a handoff, tab close, terminal refusal or secret screen. An unused
process expires within eight seconds and belongs to the same registered
process group as the rest of the run.

Preparing a process costs an extra Playwright import if it expires unused.
After two consecutive gaps of at least eight seconds, this run pauses
preparation. The gap starts when a step finishes and ends when the next
step takes the browser lock. An approval wait or a slow page within a step
does not count as idle time. The first step after a shorter gap may start
cold. It resumes preparation for the following step. No timer polls the
browser, and no process can execute more than one step.

Both runtime images build a private Playwright copy for the controller.
It loads the Chromium API and protocol validators immediately. Playwright's
CLI, MCP schemas and optional tools for YAML, JSON5, interactive prompts,
source maps and file watching initialize on first use. Normal controller
steps skip that work. There is no runtime code cache. The global Playwright
package used by workspace tools is unchanged. See
[Runtime image builds](Runtime-Image-Builds.md) for the version and integrity checks.

The launcher reads exactly the embedded source length supplied by the
runtime binary and loads the validated Playwright package. It then waits
on a private pipe. Only the serialized action lane can send one JSON
request, after checking the run's terminal consent state. The request
stays out of executable source and process arguments. Each action reads
the current workspace site rules and authority, connects to Chromium,
applies the download guard and verifies the target. Closing the pipe
without a request takes no action. If preparation failed or expired,
the server can start a fresh process before sending the request. It
never resends a dispatched request.

**Redaction, on every site and in both modes.** Snapshot text, title, address,
control names and link targets, `status`, the action log (`actions.jsonl`, which
anyone with read access to the project can see), approval labels and the
controller's error text are masked before they leave the controller. Known key
formats become `[redacted secret]`; unknown random values are masked near a
credential word; sensitive address parameters become `REDACTED`. In the action
log, approval labels and errors every random-looking run is masked, while an
address in them is masked like the snapshot's address and keeps its host and
path. Element roles and `autocomplete` values in a snapshot are masked like
control names. The page
computes yes/no secret signals in the page and never returns the values it
tested. A page that shows a key becomes a secret screen: its text is withheld,
`secretScreen: true` is set with a fixed message, and control names stay
(masked) so the agent can name the control. The document keeps a
non-configurable mark, so it stays withheld across the run's separate controller
processes until a new page loads. When the page's own checks fail (for example
while it is still changing documents), the controller retries once; if they
still fail, that observation is withheld but the document is not marked, so the
next snapshot reads it normally.

**Step categories.** Every click, typing step, submission and key press is
classified from the element's structure (tag, role, link shape, form method and
password fields, enclosing dialog, navigation, menu or pagination, credential
context from headings, dialog titles, table headers and rows). Under routine
browsing these ask with **Allow once**: purchase, money transfer, message,
sharing or access change, key or password change, download or export, delete,
cancel or sign out, and "may show a secret" (an entry in a credential context).
Ordinary record changes still ask only when they submit. Risky addresses
(sign-out and unsubscribe, exports and files, one-time invite or reset links,
action words followed by an id) ask by address alone, for navigation too. The
earlier consequential-word check stays as a floor, and a step whose structural
facts are missing asks. The category leads the approval label, for example
`Download or export: Export CSV`, so the request shape is unchanged for Studio
and the origin. In Ask mode every step still asks.

**Form steps are judged by what the browser submits.** The page describer runs
the shared form rules (`@instafy/browser-action-policy/formSubmission`, the
same ones the Desktop Personal Browser runs) and reports the submission a step
makes, not just the form's `action` and `method`:

- A submit button's `formaction`, `formmethod`, `formenctype` and `formtarget`
  replace the form's. Enter in a field submits through the form's default
  button (its first submit button in tree order, one outside the form joined
  with `form=` included); a disabled default button blocks it, and the step is
  then judged by what that button would send. Enter in a checkbox, radio, date
  field or select clicks the first submit button that is not disabled, as
  Chromium does. The default button is found however many controls the page
  has.
- A click is followed up its event path, as Chromium dispatches it, through
  slots and shadow roots and however deep: a label of a submit button, or
  anything inside one that passes the click on (text, a label, a plain button,
  a text area), submits with that button; a link, checkbox, radio, file or
  colour chooser, reset button or details summary takes the click instead. A
  field or select inside a submit button submits through that button when
  clicked and through the default button on Enter, which can go elsewhere, so
  its form steps are refused before any prompt.
- Addresses are absolute and resolved against `<base href>`; an empty action,
  or one of only spaces, is the page itself. An empty target takes the
  `<base target>` as a missing one does. `method="dialog"` closes a dialog and
  sends nothing, so it has no destination.
- The step's destination, its link-only check, the prompt for another site
  ("Allow this form destination for this run") and the approval's destination
  binding all use that submission. The classifier allows a same-site GET
  search only when its submission is a known GET of the page's own site in the
  same tab, to an address that is not risky; the Shared Browser takes one
  without a prompt only under the stricter site-search rule above (the page's
  own origin, nothing key-like sent, routine browsing).
- A form step whose submission opens another window (`_blank`, a `<base
  target>`, or a name that is no frame of the page) is refused before any
  prompt.
- The step's guard holds the page to that judgement on the request itself.
  While a step runs on a page, a form the tab posts to another site goes out
  only when the step is a form step approved for that site; an ordinary step
  (one routine browsing takes without asking) posts to the page's own site
  only, and a site search posts nowhere. A form the page moved after the check (a keydown or click handler
  changing the default button or its `formaction`), or one sent through a
  submit button the describer cannot see (in a closed shadow tree, or laid
  over the control), is stopped before it leaves the browser and the step
  fails saying so. A step the person approved that sends no form of its own
  is not limited, since a page may build and send one after it, and neither
  is a page the step went on to load. Like the link-only check, the guard
  covers the tab's own document, not the page's frames: a form the page sends
  into one of its own frames (a keydown handler pointing the default button's
  `formtarget` at an iframe, say) goes out like any other request the page's
  script makes.

`packages/browser-action-policy/formSubmissionCases.json` is one table of form
steps both browsers run: `scripts/shared-browser-form-submission-e2e.mjs`
checks every case against what real Chromium sends and drives the production
controller through a hostile default button, a label of a hidden submit
button, a form that opens a window, a `<base href>` to another site, a
keydown handler that moves the form after approval, submit buttons in a closed
shadow tree and laid over a control, and fields and controls nested inside a
hostile submit button.

**Refused in every mode, before any prompt.** Revealing or copying a credential
(`step_refused_secret`), sign-in submits, identity-provider sign-in buttons and
typing a sign-in form's account identifier (`step_refused_sign_in`), file
inputs (`step_refused_upload`), and a cookie banner's accept
(`step_refused_consent`). Before a key change or "may show a secret" step
runs, the page is marked withheld, and so is the page it leads to: the step
records the document it ran on (the main frame's CDP loader id, which page
scripts cannot set) in the run's approval directory as `withhold-next.json`, and
the next snapshot of any other document marks and withholds that document,
however late it loaded, then clears the record. An address the agent opens
itself clears the record, as on Desktop. The record is cleared with the rest of
the approval directory when the run starts and ends.

**Downloads are denied.** The hosted browser has no copy-out, so a download would
only land where an ordinary turn could read it. Two blocks cover it:

- Each controller connection sends `Browser.setDownloadBehavior` with `deny`.
  Playwright's own connection otherwise lets downloads into its temporary
  folder, and a CDP session that allows downloads overrides the profile
  setting. The override ends when the connection does. Playwright allows
  downloads for the few milliseconds between connecting and that deny; the
  controller closes every connection with `browser.close()`, which leaves
  Chromium running and deletes that temporary folder.
- The runtime entrypoint writes `download_restrictions: 3` (block all
  downloads, the preference behind Chromium's DownloadRestrictions policy) into
  the profile before every Chromium launch, keeping the rest of a restored
  profile. This holds after the controller disconnects, when viewers drive the
  page. It blocks downloads for the people using the Shared Browser too, not
  only for the agent.

Printing is not blocked: a viewer who prints the page to PDF writes a file
inside the runtime, where an ordinary turn could read it. The agent cannot
print, because its allowed keys exclude the print shortcut.

`scripts/shared-browser-cobrowsing-e2e.mjs` proves both in real Chromium: an
approved agent click on an export link writes no file, a controller's deny
followed by a reconnect and a trusted viewer-style click downloads on a plain
profile (the control), and the same sequence is blocked on a profile the
entrypoint prepared. `scripts/runtime-image-browser-smoke.sh` repeats the
reconnect check inside the runtime image with its entrypoint.

Redaction and classification are heuristics and advisory hardening, not an
isolation boundary: every viewer still sees the pixels, page scripts run in the
same world the controller reads, and a value in an unknown format with no
credential word nearby can slip through.

A browser walkthrough offered alongside a missing credential always waits for a choice,
including when the browser is already open. **Yes, guide me** sends a fixed request to find
the key settings at the displayed site. The same browser permissions apply as for any
other pressed card. **I’ll provide it myself** keeps the browser closed if it was closed
and moves focus to the masked field or Add secret. Reveal a key only in a separate
private tab, outside the shared browser.

When the controller identifies the machine blocking a walkthrough as one in this
space, Studio keeps the original press pending for up to four minutes in total.
**Try again** retries the connection. **Stop and open here** can interrupt work
on that machine and retries only after it stops. When the browser has fresh tabs,
Studio sends the walkthrough once for the same chat, agent and site. Closing or
switching the browser, providing the credential, sending a new message or losing
access cancels the unsent walkthrough. A later open cannot replay it.

For other tasks, Studio opens the Shared Browser by itself for Octo's `request_browser` card
on the conversation's own machine in a space the controller covers, whether
that browser runs yet or not, unless someone else has it open, controls it,
runs in it or is starting it (see "How Studio opens it" below and
[Browser Profiles](Browser-Profiles.md)).

A card a turn writes names each page it opens by its address, one from a skill,
the chat (the person's message, a page Octo read or a search result) or the
official site of something the person named, and what to do there; the
person's details, such as an order number or an e-mail address, never go into
it. A question's card (one without `continueBuilding`) whose task names no
page is refused as the reply is read, and so is any card whose task holds an
e-mail address (a package's version, such as `some-lib@5.4.2`, is none); the
runtime logs why. Cards that named no page sent the browser to find the pages
itself, into a booking site's search and a shop's sign-in, where a search first
would have found them (a local test, Nov 19). A card that continues building is
not refused for naming none: refused, its whole build ran again from the
person's request. A turn whose card was refused, with no card left to post,
runs once more, since its words were written for that card: a page it read,
another card beside it and a skill setup's words don't keep it from running
again (kept, an answer that had read a text-only results page said "I've opened
a browser check of the official results", and nothing opened). The retry is
told which rules its card broke (a card that names no page and holds an e-mail
address broke both) and what to name instead, the site's home page for an
address it would only guess. It runs on the first attempt's own thread, which
holds what that attempt searched and read. After an attempt that searched or
read, it fixes only the card, with no web search, no shell and no owner-local
browser, so it adds no search and no read: told to search first, two lookups
ran their whole turn again (a local test, Nov 20). After an attempt that
answered at once, it keeps them and is told to find the page first. The line
under the turn names the same rules. After an attempt that searched or read,
the retry keeps what the first answer said it found and couldn't read, with
its links; after one that answered at once, whose words were all for the
refused card ("I can check … on the shop's official site"), it answers from
what its own read finds. Neither writes a sentence about a check still to come
or a page given to the browser, opened in it or queued: a promise to check is
no hand-over. It names each page it didn't read by that page's own title
(never "not read" as a link's words), and calls an address refused as not
given "not opened", never unreadable: told to say in its own words what it
couldn't read, retries called three search addresses that were never opened
unreadable and gave two reviews' links one review's title. A turn that changed
files keeps
its answer, which says what it made. A card that retry writes is checked the
same way and not tried again. An answer that links a page the turn's own
reader was refused for what the site gave the reader alone (robots.txt, HTTP
403 or 429) and posts no card runs once more the same way, asked only for the
card: a return policy's turn with search on ended in the policy page's link
and no card, so nothing opened it. Its words are a true account, so the turn
posts them as they were, its code and links included, with only the retry's
card under them, and the retry's own words never show: asked to keep its
words, a news question's retry turned "…but I couldn't read … directly" into
what the refused page "has". They stay when that card opens by itself and when
a file changed while the retry ran, and a message the person sends while it
runs doesn't steer it, since its answer would never show: the message stays
theirs to send. Which pages stopped the reader is what the reader
reported, from the whole of its output (a long read of several pages kept only
its end in the turn's events), never what a page wrote. When that retry fails
or brings no card, the first answer is the turn's, with no card. A
page that stopped the reader at a sign-in, a paywall, a bot check, a secret,
a private address, a link-only site or a download gets only its link, and a
turn nobody watches (a scheduled automation's or a space review's), which is
offered no card, isn't run again for one. Neither retry is billed, as no retry
is. An address only Octo read,
a search result's among them, still leaves the card a button until the person
opens it ("How Studio opens it"). A card the routing step posts carries the
person's own words, whatever they name.

A message that names Instafy's browser, or whose work happens on a website
(the person's own account on it too), goes to the browser from its first
message. The routing step that runs before
each of the person's messages may answer `browser`, or `browser_then_build`
when Octo then makes or changes something in the space (a page, a map, a
table); the browser skill's last section, "Routing preflight", says when, and
a space whose copy of the skill lacks it keeps today's routes. Research whose
answer ends in a page (a comparison, prices, a route) is `browser_then_build`
from the first message too, unless it searches first (below), while research
answered in a reply (facts, a
price, opening hours, reviews) stays with Octo, whose turn reads public pages
itself. News put on a page is research that ends in a page too: Instafy's
browser has no web search, but it opens the company's own site, while a
building turn that must make a page can't ask for the browser and, on an AI
with no web search of its own, reads only pages whose addresses it already
knows. When Octo can search the web for the message (the job's grant lets its
turn use the AI's own web search), the routing step reads one line that says
so, and that Instafy's browser can't, above the section, so the section is
read knowing it: availability for
dates where nobody named the places,
answered in a reply, then stays with Octo, as other research answered in a
reply does, and searches first (search finds the places, then at most one card
checks their pages). On a runtime with `INSTAFY_RESEARCH_PAGES_SEARCH_FIRST`
on, a second line says research that ends in a page searches first too, and
such research stays with Octo as well; the `browser_then_build` line says so
too ("unless it searches first"), since while it said "from the first message"
news, a comparison and a page of places whose routing input had both lines
still went to the browser first (a local test, Nov 19). It also says where that
search runs ("in Octo's own turn: the browser can't") and that a map isn't such
research: told only that such research searches first, the routing step read it
as research to do first, in the browser, and sent news, a comparison and a page
of places, and trips and events on a map, to the browser before the turn that
could search (a local test, Nov 20). The section puts those words in braces:
"{ when it searches first}" in its first rule, and the `browser_then_build`
line's whole sentence on research that ends in a page. They hold only until
such research searches first, and where it does the routing step is given the
section without them, so it reads plainly that research that ends in a page
stays `direct` and nothing of browsing first, and `browser_then_build`'s own
line in the list of routes stops at "then a build" ("a build from what it
found" is the shape of research put on a page). Given both sentences and the
line that said which held, news put on a page still went to the browser first,
its reason "current news research that must happen before creating a shareable
page" (a local test, Nov 20). In every other state the step is given the words
without the braces. A brace in inline code is text, and one with no partner on
its line, or inside another, leaves the section as it is written. Without the
first line, on every AI
with no web search of its own, the routing input is as it was. With the first
line and the setting off, which is every message on a person's own ChatGPT
login until it is on, the second line says instead that research that ends in
a page doesn't search first for this message, and such research goes to the
browser first, availability for dates put on a page among it: a building turn
that makes a page can't ask for the browser for what search didn't reach, so
nothing would check the dates. Left unsaid, the routing step answered "unless
it searches first" from the request (for news put on a page: "This requires
searching first, then creating a page", a local test, Nov 20), which kept the
browser first only while searching first read as a browser step. These are the
section's
first rule, ahead of the routes: as an exception in the middle of the
`browser_then_build` line, a comparison page went to the browser though its
routing input said Octo could search (a local test, Nov 17). Its exception is
the whole rule's, with search or without: a site that must be used first
(availability at a place taking bookings that is named, the person's account,
an order's status, a form or a planner) keeps a message out of it. So a
question about a policy stays with Octo beside an order number or an email,
while that order's own status, and which items are in it, go to the browser
(the person's account), and a hotel search for dates in a town stays with Octo
where it can search: a town is no place taking bookings, and read as "a place
named" it sent such a search to the browser. A change asked in
one chat to a page another chat made stays with Octo with no change: the
routing step reads the space's pages as a turn that may write files does, each
made in this chat or in another and read-only here, after the part of its
input every chat shares. A change that needs
what a web page says is `browser_then_build` too:
a change's building turn opens no browser, and one asked to add each laptop's
warranty "from its own page" asked the person to send the pages (a local test,
Nov 7). A map ("on a map") stays with Octo, its research too, since a map's
skill finds and cites its places itself (a map of what a site the person names
in the browser says still goes to the browser first, as all work they name the
browser for does), and so do a change in the person's own words to a page
or map here (a note, a name, a color) and a page or change made only from what
the chat already found and confirmed, each a change of files, in a line of
their own: as the last sentences of the `browser_then_build` line they read as
more of its rules, and a note the person wrote for a map went to the browser,
read two sites nobody asked for and gained a sentence the person didn't write
(a local test, Nov 8). A page, or a change to one, asked for with values the
chat's replies said weren't found or confirmed, such as a route, is
`browser_then_build`, its browser part looking again first: asked for after
three replies that found neither its hours nor its route, a page to share once
stayed with Octo, read as made only from what the chat found and confirmed
because it would say so (a local test, Nov 9). A map's change isn't one of
them: a map's skill looks up its own places, and a map's reply often names a
place it didn't find, so a place added to a map, and a note in the person's
own words, stay with Octo also then (a local test, Nov 10, sent a note about a
castle whose listing the map's reply said wasn't found). A comparison that named no site to use first once stayed with
Octo too, under a rule written for maps, and its building turn, which must
change files and so cannot ask for the browser, met a maker's robots.txt and
no search key (a local test, Nov 6). A message that carries on the chat's
browser work goes on there, whether or not that work found its answer, and a
bare "keep going" is `browser_then_build` when a page here marks something not
checked or not confirmed, such as a route, or an earlier message asked for a
page not made yet. The turn that carries it on reads in `AGENTS.md`'s "Replies"
that it never carries on a change the person stopped or undid, and says which;
the routing section no longer says so, since a real "keep going" stayed with
Octo on that clause (a local test, Nov 6). A message that names the browser still stays with Octo when the browser
turn could not do it alone: it sees only the person's words (with the routing
step's summary of what they carry on) and the chat's earlier browser turns, so
a message whose browser part needs what this space or another chat holds (what
a page, map or file here says), a site that runs in this space, or a message
that says not to use the browser is not sent there. Its building turn reads what the browser part needs and names
it in a card, which hands back to a build when the message changes something
here: such a turn changes no file itself, so it can ask for the browser. The
routes are offered only for the
person's own words (never a prompt Instafy wrote for a command such as
`/learn`) on an interactive turn that could ask for the browser itself (not a
hand-back, a worker, a plan, an unattended run or a browser turn) and that
Octo answers for sure (not a group chat's message that Octo first decides
whether to answer at all), with no attachments. That message's job then runs
no model turn of its own: it posts one card marked `routed`, whose task is the
person's own words, and no reply. In a chat with earlier turns, the words are
followed by one quoted line, "What this carries on: …", with the routing step's
summary, since the browser turn reads nothing of the building turns but the
person's own messages, nor what the routing step made of the chat's browser
turns: in a chat with browser turns, a
page to share told only the person's words opened nothing, and a fill-in
re-read the pages its first pass had read (a local test, Nov 7). The section asks that summary to name the items, place or site the
chat names, by name and not by address, and what to find: one that named no
laptop sent its browser turn to a blank page with nothing to look up (a local
test, Nov 6). The line names no address the person could
not have seen in the chat, and is left out when it would, so the summary names
a site by its name. A page a reply in the chat linked goes by its address,
whatever the person calls it: told only "by address", the summary for "Open
that article in your browser." after a reply that linked a company's newsroom
and a share-price page named "the article linked in this chat", and the
browser turn opened the company's home page (a local test, Nov 19). Studio opens it as it opens any card, and
the chat reads it as one turn: the turn's line says "Opening Instafy's
browser…" until the browser turn shows something, and neither the card nor
the continuation is shown. The chat keeps the continuation as any card's, as
one line ("Octo opened Instafy's browser for …"); what it sends, and what is
stored as its message, is still the card's task, as the browser turn's task,
and so is what **Try again** sends. Routing and a building turn on a new
thread read the person's words once,
from the person's own message: they leave that copy out and quote the
browser turn with its reply alone (only a continuation the controller
checked as the routed card's own, `browserCardTurn.routed`, whose message is
in the same history). A browser turn on a new thread reads that copy as the
turn's request, with its summary line, and leaves the person's own message
out. A routed card
Studio cannot open by itself shows as any card does, with its reason; once the
person presses it, or once its browser turn fails or is stopped before it
shows anything, it leaves the chat as any opened card does, since nothing is
opening it any more. The card's
browser turn, its hand-back and every check on them are a card's, except that
its browser turn is the person's own turn for billing (its task is their
words; [Credits and billing](Credits-Billing.md)), and its hand-back gives the
building turn the message's words as the person's request: that building
thread never saw the message. The routing step's history leaves out a request the person
stopped, once they sent another message after its Stop, and one whose change
they undid, with every entry of its runs, its Stop's notice and its Undo line:
the routing step only picks a route, and "keep going" once read a stopped
section and an undone tip as unfinished work and stayed with Octo (a local
test, Nov 7). A request stopped right before the message stays, as the chat
showed it, since that message may say what to do instead. A building turn
still reads each Stop and Undo line. A building or chat turn that finds mid-task that
it needs the browser still asks with its own card. It never starts, stops or replaces a
machine for this, and every other card waits for the person's press, apart
from a routed card that goes on from the person's own browser turn in the
browser open in the chat (see "Manual input handoff"). The
continuation is an ordinary Shared turn with consent version `1`. On the space's
own machine it starts in routine browsing, as every run there does (see "Human
approval policy" above); elsewhere it starts in **Ask**, with the per-run origin
approval, and **Allow routine browsing** stays the person's own choice. Studio
never answers a site or action prompt for the person, and neither Studio nor the
job metadata chooses the starting mode (Let Octo continue only names the run it
continues; runtime-agent decides what carries, see "Manual input handoff").
Under routine browsing, steps in a named
risk category still ask, because the browser runtime enforces them.

This is an additive runtime-origin policy choice, not caller-authored job metadata.
Consent version `1` continues to attest the bounded browser lane and its one-shot
policy for the steps that ask. The authenticated origin bridge accepts the new `allow_routine`
decision only on an exact pending origin prompt, and the runtime stores it only
inside that run's protected approval state. Older runtimes do not advertise it
and reject that decision; older clients retain the existing Ask-only choices.
No database migration, cookie copy or broader controller/workspace grant is added.

A person has two minutes to answer the prompts of one browser step. The
approval script's default window is 120 seconds and its cap is 300 seconds; the
origin accepts a request that lives up to the same 300 seconds, and the two must
move together, or the origin refuses the request and the sheet never shows
(`shared_browser_tests.rs` checks that they agree). One tool call's prompts share
one deadline counted from the call's start, so in Ask a site prompt and the step
prompt after it fit in the same two minutes. The Shared Browser tool's Codex
timeout is that budget plus 60 seconds for the navigation, settling and snapshot
that follow the last answer (180 seconds by default), well inside the
600-second turn cap. `INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS` overrides the
window for tests, from 100 ms to 300 seconds; production never sets it.

A step's own work has one time limit: 20 seconds, not counting a prompt that
waits for the person (the clock stops while one is on screen). A page can hold
a step far longer, with a script that keeps the page busy or a load that never
settles, and the view and the turn's line would freeze while the step waited.
When the time is up, the step takes no further action (no prompt, click, key,
typing or navigation it had not started) and answers with the page as it is: a
snapshot read within 8 more seconds. The answer carries
`stepTimedOut: true` and a note that tells Octo to check what the step did
before it acts again (it calls the read "the page as it is now" only when the
page was read), and the Shared Browser policy says to take a snapshot
and go on from there: only an approval's own outcome is final. A page that
`navigate` or `open_tab` opened and that was read as the time ran out (it
answered, but had not finished loading) keeps its reading, which may hold
the answer, and the note adds "If this page doesn't show what you need, don't
open it again in this turn: open the venue's, shop's or operator's own site
now, else another official source.". `navigate` and `open_tab` then refuse
its address, and the one a redirect led it to, at once for the rest of that
request, with "This address was still loading after 20 seconds earlier in
this turn, so it was not opened again." and the same hint: a turn told only
to check what the step did read a tourism site twice, 20 seconds each, and
never tried the bookshop's own site. The run's record keeps them apart from
the addresses that did not answer (`openedLate` in `unanswered.json`).
runtime-agent carries them only into the run that carries on the same
request after a pause, Let Octo continue (it names the paused run and no
card of its own), as it carries that run's approvals: the tourism site's
second open came once the person had answered its cookie notice. A
follow-up message's turn, a fresh turn and the chat's later turns start
without them, and the chat's ten-minute record of sites that did not answer
never holds them. On the turn's
line it reads as a page read (or like `status`, "Browsed <site>", on a site
the run may not read yet), so it adds no new wording and never says a page was
read when none was. A page still too busy to be read when the time is up (it
has not drawn, or its script holds it), a tab still blank and a load the
browser did not confirm stopped fail as a site that did not answer (below):
"The site did not answer in time, so nothing on its page could be read.", with
the same next source, and the address the step's load asked for (and the one a
redirect led it to) kept by the same waits, so a browser turn calls it
`timed-out` either way. A turn told only "Take a snapshot in a moment" for a
tourism site that stayed busy opened it again, 26 seconds each time, and never
tried the place's own site. A snapshot of such a page while it is still busy
says the same, never "Take a snapshot in a moment". Only a step that sent a
form (anything but a GET), or that loaded no page of its own (a click whose
script acted inside the page it was on), still answers with a busy page's
masked address alone, "The page is still busy, so it could not be read yet.
Take a snapshot in a moment." and the note to check what it did, and its
address is not kept: the form reached its site, and the script may have done
what the click was for, so neither must be done again. A step that can take the tab to
another page (a navigation, a link, a form) keeps its own kind in the turn's
activity, so Studio knows the tab may be on another page now
([Chat Activity](Chat-Activity.md#browser-steps)). A step that started a load (a
`navigate`, an `open_tab`, or a link, form or key that opens a page) whose site
(one that is down) had not answered when the step stopped waiting for it (its
time up or, sooner, a click's or a key's own 15-second wait for the page it
opens) stops that load, whatever page the tab showed before, the blank page or
a page that had loaded: while it waited, Instafy's browser could not be reached
by the next step, and it would have landed after the step ended. So the step
opened nothing, and it fails with "The site did not answer in time, so nothing
was opened and the page is still blank." (or "…and the tab still shows the page
it showed before."), followed by "Don't open this address again in this turn.
Go on in this turn as "Finding a page" says.", whose one list of next sources
skips a site that didn't answer: never the blank page's "Call navigate", which
sent Octo to load the same site again, nor "Open the place's own site now",
which a turn read as the site that had just failed and opened again, nor the
page the tab still shows,
which was read as that step's page, nor the click's
own timeout. Its line reads as the step it tried ("Tried opening <site>" for a
navigation). The address the load asked for (and the one a redirect led it to,
when it was one) is then not opened again in that chat's browser turns for 10
minutes: `navigate` and `open_tab` refuse it at once, before any prompt or
load, so nothing is sent to its site, with "This address did not answer in
Instafy's browser in the last 10 minutes, so it was not opened again." and the
same hint. A turn had opened such an address again in the chat's next turn,
and once more after the hint, 20 seconds each. Only an address that waited at
least 10 seconds for nothing is kept: the address the load asked for by the
whole load's wait, its redirects included, and the one its last redirect led
to by that address's own. A load a step began late in its time, or a
redirect's target that a redirect sent late in the step led to, had barely
waited, so its site may well answer: the step fails the same way, and the
address is tried again. A page's own server picks both where a redirect leads
and when it sends it, so it could otherwise close any address it names. Only
these two steps are refused: a link or form on a page, and the person's own
navigation, never. The
run's approval directory keeps these addresses as fingerprints
(`unanswered.json`, the SHA-256 of each address without its fragment, at most
32, with when), and runtime-agent carries them, in memory, into the chat's
next runs on the same browser and into no other chat's: a runtime that starts
again carries none.

**An address no message and no page gave is never opened.** `navigate` and
`open_tab` open a path past a site's root only when the person's messages or the
turn's task named it (the job's `prompt_text` and the `role: "user"` entries of
its `conversation_history`, the person's messages and the chat's earlier
browser tasks: each `http(s)://` address in them, and each site name with a
path written without a scheme; a parenthesis is part of an address only when
the address opens it, as in `/wiki/Mercury_(planet)`), or a page the chat's
browser turns read gave it: the page's own address, its links, and the
addresses its text spells out, read by the same rule. The pages the chat's
browser turns read count by their finding lines in the history too (a line with
a `url` and no `stopped`), so a runtime that started again still opens them. No
reply gives an address by its words: a turn's findings listed an article
address it made up as stopped. Any other is refused at once, before any prompt
or load, with "No message and no page Octo read gave this address, so it was
not opened and gets no finding line: Octo opens only addresses it was given",
then that a home page always opens: "this site's home page, <the site>/, always
opens" only on a site the chat was given (the person's messages or the task
named an address on it, or the site's name alone, or the chat's browser turns
read a page on it past its root, which opens without anyone giving it; a page's
link or text gives its address, never its site), and otherwise "a site's home
page always opens", which names no site, unless the refused address is a search
(it carries a query): a search nobody gave on a site nobody gave is told of no
home page, though one still opens. Told one always opens, a turn refused a
search engine's results address opened that engine's home page, typed the
search and left the person a prompt for it. Then "Go on in this turn as "Finding a
page" says." Told instead to open the official site of what the task names, a
turn tried a path it made up on a bookshop's site and ended without the opening
hours its home page showed. Sent to the root of whatever site it refused, a
route question opened a search engine nobody named and asked the person to let
it send a search, which they refused: the browser skill opens a search engine
only when the person named one. runtime-agent reads the
refusal by those words, the only thing its result says: the browser never
opened such an address, so it leaves out a finding line, of any pass of the
turn, that gives it as a page that stopped the turn, unless a step opened it.
It stays in the turn's unread line for the second pass to find by the site's
links, and a turn whose only line it was still gets that pass. A turn read two
such refusals as "undefined", wrote one as `no-page`, and its page said the
site had no page at that address. A turn opened two article
addresses it made up on a reviewer's site, one of which waited 20 seconds for
nothing, with the browser skill's "Never … a guessed path" in its thread. A
site's root always opens, an address on no public site is left to the
browser's network rules, and a link-only site keeps its own refusal. An
address counts by its site and path: the host in lower case without `www.`, a
port other than the scheme's own, and the path without a trailing slash,
whatever its query or fragment. The run's approval directory keeps them as
fingerprints (`given.json`, the first 32 hex digits of the SHA-256 of each
site and path, and of each site given alone, at most 4,000, newest last):
runtime-agent starts it with the addresses and sites the task and the history
name, what Octo's replies in the history carry (below) and those the chat's
earlier runs on this browser were given, the controller script adds each page
the run reads and, past its root, its site, and runtime-agent carries them, in
memory, into the chat's next runs and into no other chat's. A run without the
record (one runtime-agent did not start) refuses nothing.

**A card gives the browser only what its turn was given.** Every other turn of
Octo's keeps the same record for `instafy web read` (`INSTAFY_TURN_GIVEN_DIR`,
[CLI.md](CLI.md)): started with what its request and its chat gave, it holds
the pages its reader read (their own addresses, links and spelled-out
addresses) and what its web searches found, and when the turn ends
runtime-agent carries it, in memory, into the chat's next turns and browser
runs on that runtime. That memory goes when the runtime starts again, so the
turn's reply also carries what the record holds of the addresses and sites the
reply names into the chat's history: an `agent/given-addresses` artifact of
fingerprints (at most 256), which the controller keeps with the reply in its
`metadata.artifacts`. The chat's next turns and browser runs start with what
the replies in their history carry, on any runtime: a person who asked a
restarted runtime to open the page a reply had linked got a card for the
site's home page, and a reader that refused the page. An address a reply made
up is in no record, so no reply carries it, and a reply's words give nothing.
A team agent's request, its lead's plan or its agents' reports, gives the
record nothing, as the AI wrote it; a skill setup's first turn is given what
its installed skills name, so its card opens the sign-in address a skill
declares; and the person's own turn is given what the text files they attached
name (the first 256 KB of each `.txt` and `.md` its lease signed, and no
other file of the workspace): a person who attached a list of pages and asked
Octo to check each one had every page past a site's root refused.
When the turn posts a `request_browser` card, each address of the card's
task past a site's root that the record doesn't hold is replaced by that
site's home page, so the card's browser run opens the home page and finds the
page from there; a card the routing step posts keeps the person's own words,
and only its line of what the message carries on, which the routing step
wrote, is held to the record so. A reply's card carried a product address no
page had given, which the browser would have opened as the shop's own page,
and a reply that links such an address can reach that line. A turn without the
record, such as a Claude Code turn, keeps its cards as they are, and so does a
turn one of whose searches listed none of the pages it found (a provider's own
search tool): any address may then be one it gave.

**A stop at an address no step tried is no finding.** runtime-agent keeps, for
each run, the addresses its browser steps tried: each one a `navigate` or
`open_tab` asked for, whatever the browser answered, each one the browser
said a step's tab was on, a look's too, and the address of each link a `click`
or `press` pressed, as the page's reading listed it, wherever the tab then
ended. A finding line that gives any other
address as a page that stopped the turn is left out, of any pass of the turn,
like a line for an address refused as not given: a turn wrote `no-page` for a
review address none of its steps had tried. A line for an address a step
opened, reached by a link, pressed, or asked for and was refused or got no
answer from stays, in the turn's own words. A `link-only` line stays too: the
browser marks those links, and Octo rightly never opens them. The two are
compared as pages, not as text: `http` or `https`, a leading `www.`, a closing
slash or a fragment tells no two apart, and a path a step asked for on its
tab's own site is that page on any site. A line whose address is no full
address is left as the turn wrote it. When the addresses a turn's steps tried
are not all known, this leaves no line out: no step named an address, or a
step pressed a control of a page reading the run was not given (a press in the
browser on the person's device names no reading).

**A stop only the browser can say stands only where a step was told it.** A
page that didn't answer in time (`timed-out`) or one a notice or dialog
covered (`covered`) is something only the browser says, in a step's answer;
nothing on a page says it. runtime-agent keeps, for each run, the addresses
at which a Shared Browser step was told one: by the controller's own words
for a step Playwright gave up waiting on, a site that did not answer or was
not reached, a page still loading when an earlier step's time ran out, still
too busy to be read or not read in time, a step whose time ran out, and a
click a cookie notice or anything else covered, or a pause on a notice for the
person; at the addresses the step tried, the link it pressed and the page its
tab was on before it. Those words are a failed step's reason, a step's
`message` and how a step's `done` starts, never a label or an option a `done`
quotes from the page; a link whose address opened in the tab when the page
did not take its click was told no stop. A `timed-out` or `covered` line for a
site where no step was told it is left out, of any pass of the turn, at an
address a step opened too: a planner's route turn pressed Tab, was told the
page read as before, wrote `timed-out` though no step had, and the reply said
the planner gave no route; another wrote `covered` after a click the page
took, and asked the person to dismiss a notice. A page that stayed too busy
to be read keeps its line, so the person hears why it is missing. Lines are
compared by site, as the person reads them ("The page on planner.example
didn't answer in time."). Every other stop, a
line whose address is no full address, and every line of a turn whose stops
are not known stay: no Shared Browser step answered, a step of the browser on
the person's device did (it says its stops in words of its own), the browser
never answered a step, or a step was told one where its address was not
known.

**A page read at another address has a page.** runtime-agent also keeps where
each `navigate` or `open_tab` left its tab for the address it asked for. A
`no-page` line for an address whose open ended on that page at another address
(a redirect, or the browser's own reload of a load the network cut), which the
turn's answer gives what it showed (a finding line with its address and no
stop), is left out of any pass of the turn, compared as pages as above: a
shop's product address that led to its page at another address got `no-page`
beside the facts read on that page, and the reply and the page said the
product's page "wasn't there". The page keeps its own name there, the last
part of its path, and the query it was asked with; a line or a finding that
leaves the query out, as a turn wrote a product link without its tracking
words, still names it. A path an open asked for is a page of the site its tab
ended on. These stay, in the turn's own words: a `no-page` at the address where
a tab ended; one whose open ended on another page, such as the home page, the
listing or another product a shop sends a product it no longer sells to; one
whose open ended on a page the answer gives nothing of; one for the same path
on another site; another stop at the asked address; and a line for another
page or query of the site.

Whether the site answered is judged by the load's own request,
never by the tab's address, which a page's script may change while the load
waits. A site that answered as the step stopped waiting has its page, which is
read as it is, and a load the browser does not confirm stopped fails as a busy
page instead. Only a load that sends nothing (a GET, through every redirect) is
stopped: a form the tab posted has reached its site even when no answer came,
so its load runs on, and the step answers as a busy page does and says to check
what it did, never that nothing was opened. The step's guards still hold while
the page is read, then end as a step's guards end: a window the step opened
is closed by its target (a busy page's window may not be a page Playwright can
show yet) and fails the step as it would have in its time, as does a
link-only load or a form post the guards stopped. A hand-off whose fields were
not all highlighted in time leaves no prompt behind.
`scripts/shared-browser-step-time-e2e.mjs` shows these in Chromium: a search
whose results page keeps the page busy for a minute answers after about 29
seconds, a loaded page whose content is still hidden reads as busy, a prompt
answered after 23 seconds is waited for, a click that opens
a window and keeps the page busy fails with the window closed for good, a
hand-off on a page too busy to highlight in time leaves no prompt, and a load
of a site that does not answer is stopped (a navigation, from a blank tab or
from a page that had loaded, after about 20 seconds; a link clicked on a page
once the click stops waiting, after about 15): the next step reaches the
browser at once, the site's late answer never loads, and the same address by
`navigate` or `open_tab` is then refused in well under a second without
asking the site again, while the target of a redirect the site sent late in
the step still opens. A navigation the site
answers 404 or 410 for fails within a second or two, even when the rest of its
not-found page would come later than a step's time (see below).

**An address the person typed opens without the word check.** `navigate` asks
for an address with an action word in it ("post", "delete", "send", …), and
`open_tab` refuses one, even under routine browsing, unless the person typed
that exact address (its query and fragment included) in the message the run
carries on: the run carries on the card the routing step posted for the
sender's own message, and the chat's history holds those words as a message of
theirs that still stands. Never another message of the chat (the history
doesn't say who wrote each, and in a shared chat a teammate's address is not
the person's OK), a site's Ask Octo, a goal's next turn, Octo's replies, a card
a turn wrote, the routing step's summary, a page or a tool's output.
runtime-agent writes those addresses into the same record, apart (`typed`, the
first 32 hex digits of the SHA-256 of each address's site, path, query and
fragment, at most 256), and the controller script never adds one. The address
check of risky addresses (files, sign-out, exports, one-time links, action
addresses) still judges every address, and a form's submit still asks. The
address the person typed, `httpbin.org/forms/post`, asked before anything else
for its "post".

Each read of a page finds its controls with one query and describes them all in
one call to the page, so the describer's source (over 50 KB with the rules it
carries) goes out once per read, not once per control. A choice or a click
reads the page twice (its check, then its result): on a page with a few hundred
links, such as a transport operator's menus, timetables and footer, one call
per control took about 9 s locally for a choice, and 12 s on the operator's own
site; one call per read takes about 2 s, with the same read, control for
control. The step-time fixture counts what goes to the page on the browser's
own socket: one description for a read, at most three for a choice.

A Shared or Personal Browser turn's tools are in its first request, never
deferred behind a tool search: Codex defers a server's tools for a model that
supports tool search, and in a code-mode turn they were then left out of the
`exec` tool's description, so every fresh browser turn's first step listed
`ALL_TOOLS` to find them. The bounded browser servers opt out of that
(`omit_tools_from = ["deferred"]`), as the device broker of a granted turn does,
and the run text names the tools as a turn calls them. The Shared Browser
example in a code cell is

```js
const r = await tools.mcp__instafy_shared_browser__snapshot({rows:true});
text(r.isError ? r : r.structuredContent ?? r);
```

This keeps the full error when a call fails. On success it prints the
structured result, including any message, without repeating the step summary.
For large results a cell can print the details it needs, keeping any messages
and errors. Printing just the title and visible text can hide a failure, and
printing multiple complete pages can exceed the cell's output limit.

A normal Shared Browser action can already return the fresh reading needed
for the next step. Use the index and `snapshotId` together from the latest
reading of the active tab that lists the target. For a known tab,
`snapshot({tabId})` selects and reads it in one step. `select_tab` by itself
returns tab information. The controller still checks every target against
the live page. A changed page, a stale target, a timed-out step or resuming
after human input needs a new reading. Follow busy, withheld and stop
messages first. No explicit read is suppressed or answered from a cache.
The separate Personal Browser still requires a fresh snapshot before each
indexed action.

Shared Browser MCP calls to `snapshot`, `navigate`, `open_tab`, `click`,
`type`, `choose`, `press` and `scroll` accept an optional boolean `rows`.
Omitting it or passing `false` keeps the original `interactiveElements`
objects. With `true`, the server can replace that field with `controlRows`.
Each row has the explicit index, label and tag, followed by an object of
all remaining attributes when present. For example, `[7,"Times","a",{"href":"/times"}]`
represents `{"index":7,"label":"Times","tag":"a","href":"/times"}`.
The compact form preserves order, omission counts, masking, activity data
and the rest of the response. It needs no earlier snapshot to decode.
The server consumes the option before validating the underlying action
and converts controls only after the controller returns a masked result.
An unfamiliar control shape keeps the original list intact.

**Changes to a known list.** A complete `controlRows` list can include a
`rowSet` identifier beside it. With that entire list still available,
`click`, `type`, `choose`, `press` and `scroll` may send `rows: true` and
`rowsSince` set to the last `rowSet`. A full list replaces the old list.
If the response instead echoes the expected `rowsSince` and contains
`changedRows`, replace each row at its explicit index, even if only an
extra field changed. The length stays the same. An empty array means
all listed controls stayed the same. Use the new page text, messages,
`rowSet` and `snapshotId`. With a missing or truncated base, take a fresh
snapshot. A rowSet can never authorize an action or replace a snapshotId.

The run keeps fingerprints of the last eligible masked rows and their tab
and URL, plus the reading identifiers. It never uses them to serve a
snapshot. Every step still reads and validates the live target. The
server compares every printed field because a toggle can change while its
snapshotId stays the same. Only dense lists with consecutive indices
starting at zero, at least 16 rows and up to 128 KiB of row data qualify.
The response keeps the full list if the tab, address or length changed,
the supplied base does not match, or more than half of the rows changed.
Explicit reads always provide a complete result. Withholding, timeouts,
handoffs and failed execution discard the base.

For a response with changes, MCP client metadata carries the complete
current masked rows for activity link and search attribution. Codex
excludes that metadata from both model output and code cells. This saves
model tokens while the local connection still carries the full reading.

The model sees each step's page once. The page, with everything else the step
returned, is the result's `structuredContent`, and its text is one line that
says what the step did: the controller's own words when it has them (a page
that is blank, withheld, still busy or on a site not approved yet, a step that
ran out of time, a typed field), else the step ("Opened the page."), then "Its
result is in structuredContent." Codex hands a call made outside a code cell the
structured content alone, and a cell's `text(r)` prints the whole result, so
either way the model reads the page once. The text used to be the same result
as JSON, so a cell printed every page twice: in a 22-page comparison turn, half
of what its steps sent, with 7 pages cut at the cell's output limit; at the same
cut, the same steps send about a third fewer tokens in, none of them cut. The
Personal Browser and the owner-local observation answer the same way. A result
that ends the run (the sign-in pause, a denial, a prompt left unanswered, the
browser gone) keeps its words in its structured content too (`message`), beside
the code the runtime reads, so a call made outside a cell is told to end the
turn.

In a Shared or Personal Browser turn, a code-mode cell that waits on a browser
step yields to the model only after the browser server's tool timeout (180
seconds for the Shared Browser, 40 for the Personal Browser), not after Codex's
default 30 seconds. Each earlier yield was one more model call, with the whole
context, that could only wait for the same step again.

A declined site is the one denial a run survives, once. The site stays closed
for the rest of the run without another prompt (the run's state lists it in
`declinedOrigins`), and the tool tells Octo to take another route that fits the
person's request, such as opening the site they named directly, or to end the
turn and ask. Declining a second site, or declining a step, ends the run. A
denial of a step, an unanswered prompt, a stale request, a page that left its
site after the person's yes or a second yes left unused because its control
changed (`approval_stale`), revocation, storage failure, or malformed approval
protocol is terminal for that browser run. The
runtime latches the failure, rejects later mutations without opening another
prompt, and reports machine-readable terminal-consent state so the job layer
does not invoke its normal missing-action retry. Each later call is marked as
ended at an earlier call (`terminalConsent.endedEarlier`) and fails: it asked
the person nothing, so its step carries no answer of theirs, and a look at the
browser's status after it answers as before. The user starts a new turn if
they want to try again. This keeps “Deny” from becoming a sequence of repeated
consent prompts, and an unanswered prompt from becoming a chain of prompts
while the person is away. What the person reads tells the two apart, with no code: an unanswered
prompt, gone by then, reads "Your OK didn't come in time, so I didn't do that
step. Send a message when you're ready and I'll ask again.", never that Octo is
still waiting, a denial reads "You said no, so that step didn't
happen, and nothing from it was sent. Tell me what to try instead." where the
runtime says it, and the step tells a turn whose findings go back to the
building turn "The person said no, so this step didn't happen. Don't try it
another way. Instafy tells them so and asks what to try instead: your reply
says neither.", any other turn "The person said no, so this step didn't
happen. Don't try it another way. Say once in your reply that nothing from it
was sent, and ask what they'd like to try instead." (the runtime tells the
browser which, `INSTAFY_SHARED_BROWSER_HANDS_BACK`), and each later call of
the run "The person said no to an earlier step, so the browser is done for
this turn. End this turn now.", which asks any turn but the first kind again
to say once that nothing from it was sent and what to try instead (steps run
from code may print only a later call's answer),
`approval_stale` (the page changed after the yes) reads "The page changed
after you said yes, so I didn't do that step. Send a message and I'll ask again.", and every other terminal code reads one plain
message. Each speaks
only about the step that asked, because earlier steps of the same turn may
already have opened pages or changed something. A person's answer to a step's
prompt (a no, no answer in time, or `approval_stale`) ended that step, not the
message, under a controller whose every lease says it hands such a turn back
(`browser_hand_back_after_a_prompt`): the turn keeps its own words and every
line it wrote, and the pages its steps opened, by address, when it wrote no
finding line; a finding that says a page stopped it at the page of that step
is left out, unless the browser told a step that very stop there, since the
step never reached its page. A question's turn says the line under its words,
except after a no: its own words say it once, as the step asked, and the
runtime adds nothing under them (it did, and a denied order ended twice, in the
turn's words and then Instafy's); the step's row and the turn's done line
still say "you said no to …". A turn that wrote no words of its own reads the
line alone.
A turn whose findings go back to its build hands them back as any finished
turn does, without the line, and one that read no page hands its build the
message; that build makes the change from what was read and writes "not checked"
in place of what it didn't find where only that step would give a value,
without trying it again or getting its values another way, and the runtime
ends the build's reply with the same line. Neither turn is asked to say that
the step wasn't done: each is told that Instafy says so under its reply, and
the line says it once, the same every time. Every other end (a pause
the person continues in the browser, a safety stop, the browser gone, and any
end under an older controller, which would refuse the hand-back of a part that
posted no words) replaces the turn's words with its line and holds the build
back, as Studio and the controller judge it too. The code, with the kind and
site of the step that ended the run, stays in the run's
`browser/terminal-consent` artifact, which the controller reads for the
build's `stepNotDone`. The tool result tells
the model that an unanswered prompt is not a denial, that it must end the
turn without retrying, and that Instafy, not its reply, says the step wasn't
done; the turn's run instructions say only that such a step is final. Told to
say which step did not go through, a denied submit's turn ended with its own
account and next step ("submit the order on the page yourself") right above
the line.

A run also stops when Instafy's browser goes away under it. The controller
exits with code 75 when it cannot connect to the browser over CDP, when the
run's own tab is gone, or when a command fails and the browser then shows the
connection dropped, the run's tab closed, or the tab is no longer among its
pages. Playwright reports a closed tab or browser with a plain `Error` whose
message can quote page markup, so the controller asks the browser and never
reads the error; any other failure exits 1. The runtime judges that by the exit
code alone, never by error text a page could shape. Two such tool calls in a row latch the
terminal code `browser_unavailable` like an approval code: later calls do not
start the controller, status reports `ready: false`, the tool result tells the
model to end the turn, and the person reads "Instafy's browser closed or
stopped responding, so I stopped there. Open the browser again and send a
message to continue." One failed call followed by any other answer starts the
count over, so a single slow connect does not end a turn.
A load the network cut (`net::ERR_CONNECTION_CLOSED`, `_RESET` or `_ABORTED`,
`ERR_EMPTY_RESPONSE` or `ERR_NETWORK_CHANGED`) does not fail a `navigate` or
`open_tab` at once: Chromium loads such a page again by itself about a second
after its error page shows, and the step waits up to 2.5 seconds for that
reload to begin, under the step's guards, and answers with the page it brings,
wherever a redirect led (`scripts/shared-browser-step-time-e2e.mjs`). Only a
tab that ends on no page fails the step: a step had answered at once that the
browser couldn't reach a shop's product page, which the tab showed two seconds
later at the address the shop's redirect led to. Any other failure ends the
step at once, as below.
A page that did not load (a Chromium `net::ERR_…` code in the controller's
error) fails with a plain reason as the result's text, and the code only in
`structuredContent.error.details`: "Instafy's browser couldn't reach that
site: …" for a connection that did not happen or did not last (the proxy
answers a denied, refused or silent site alike), "couldn't find that site",
"That site's secure connection failed…" or "kept redirecting". `ERR_ABORTED`,
which a file to download (downloads are blocked) or a replaced navigation
ends with, says the page stopped loading before it opened; any other code says
only that the page didn't load, so no reason claims the site was unreachable
when it answered. The browser policy and the
`AGENTS.md`'s "Replies", which every browser turn reads, tell Octo to give the
person that reason in plain words and never to paste a raw error code into a
reply. A `navigate` or
`open_tab` whose site answers 404 or 410 for the page it loads (the tab's own
document, after any redirects) fails as soon as that answer comes, without
waiting for the not-found page to load: "This address has no page. Go on in
this turn as "Finding a page" says." The same answer with no page
at all, whose load Chromium fails itself
(`net::ERR_HTTP_RESPONSE_CODE_FAILURE`), fails the same way. The not-found
page stops loading, and settles as any page a step loads does, while the
step's guards still hold, so a refresh or a script on it that would send the
tab on (to a link-only site too) is stopped before it leaves the browser. Its
line reads as the step it tried ("Tried opening <site>"), and a tab `open_tab`
opened for it closes again. Any other answer, a page whose text says it was not
found included, is the step's page. Any other failed
call keeps the controller's masked error text, as its text and as
`structuredContent.error.reason`, beside any facts it carries for the turn's
Details (`activity`, `browserUnavailable`): a model that calls the tools one at
a time, not from code, reads only a result's structured content when it has
one, so a refused step still tells it what to do, with its `[step_refused_…]`
code, and a turn that printed a step's `r.structuredContent`, as a successful
step's text tells it to, read two refused addresses, a stale snapshot and the
tab limit as "undefined". A step whose arguments the server refused (a click
with no fresh snapshot) answers the same way, not with a protocol error, which
reaches a code cell with no structured content; a tool it does not offer is
still one. The owner-local observation's failures answer the same way, and so
do the Personal Browser's, with the host's code beside the reason.
If the client temporarily loses its network, it retains the exact visible
request, shows reconnecting state, and retries the bounded poll/decision path;
the origin's one-use fingerprint and replay checks remain authoritative.

Studio also shows a pending prompt as a card in the run's own conversation, for
the person who started the run only (the run's controller-set `initiatingUserId`).
The card names the step and the page it loads (the site, for a prompt that
names no page), counts down to the prompt's expiry and
offers **Deny** and **Allow once** (**Allow site** for a site prompt); routine
browsing stays a choice of the browser view's sheet. Its poll uses the running
job's own machine and page (the run's `browserRuntimeId` and `browserPageId`, which
the prompt is bound to) and its own `browser.view` + `browser.control` grant, never
the browser view's pages list, host read, picture or grant. So the prompt stays
visible and answerable while the browser view reconnects, shows an error, is
hidden behind the Chat tab, collapsed in a narrow pane or was never opened in this
tab. The browser view's sheet shows the same poll for that machine, so both
surfaces share one state: an answer in either settles both, and the card then says
**Allowed**, **Denied** or, after the window, **Expired**. A chat's browser view
shows and answers only that chat's prompts: those bound to one of the tabs it
shows (the chat's own tab and Octo's tabs of its turns). The origin gives a
prompt to the person who started the run from any of their chats, and the
view's own poll reads the prompt of the tab in front, so it reads only while
its stage shows a tab of the chat (never during another chat's turn) and keeps
no prompt of another tab. Another chat's prompt, with its address and fields,
never shows there, cannot be answered there by a press or a key, and never
marks its **Browser** tab **Approve**; only the asking chat's tab says so. One
view serves every chat and says it shows a prompt only after it draws, so
Studio keeps that with the chat it was said for: a chat the person goes to
never draws the prompt or the **Approve** of the chat they left, not even
once. A press answers only the prompt that surface shows: a newer prompt the
poll found first, or another run's, is never answered by it, and the card's
buttons are off while it still shows a prompt that is no longer the one
waiting. The pending and decision
endpoints, their scopes and the origin's initiator and page checks are unchanged.
A teammate polls nothing and sees no card.

A prompt waiting in a chat the person is not looking at reaches them where they
are (`WaitingBrowserPrompts.tsx`). Studio also reads the prompts of the person's
running Shared Browser runs in the space's other chats, as the chat on screen
reads its own. Only the run that holds a machine's browser can ask, so it reads
one prompt a machine, of the person's newest such run there, however many chats
run browser turns, and none for the chat on screen. Each is the chat's own read
(1.5 s after each answer, every 400 ms while a prompt waits, nothing while the
tab is hidden), with a grant of its own that has `browser.view` only: nothing
there can answer a prompt. While one waits, a toast says "Octo is waiting for
your OK in “…”." with **View**, and that chat's tab among the open chats (the
tab strip, or a phone's chat list) says **Approve**. The toast names the chat
and nothing else: not the step, the page or the site. **View** opens the chat
with Chat in front, or its Browser view if that was in front, where the prompt
shows and is answered as above. The toast and the tab's **Approve** go when the
prompt is answered or runs out, or when its chat comes on screen. While visible,
the waiting toast keeps its place; later notices wait until it is dismissed or
its owner clears it. Pending notices then appear by priority, with actions and
errors ahead of routine information. Once the person closes the waiting toast,
it does not come back for the same prompt. Passive copy confirmations are
suppressed while it is visible. A teammate's run is never read.

Prompts are raised only inside a run, and only the agent writes the action log,
so the browser view reads both fast only while work can produce them. While a
run is active in the space or the agent controls the browser, it reads the
action log every second while it keeps finding new actions; each read that
finds none doubles the wait up to 4 s (the agent spends most of a turn
thinking between actions), and the next action found brings back the 1 s tail.
It reads the pending prompt 1.5 s after each answer (every 400 ms while a
prompt is shown). Reads that fail in a row wait twice as long each time, up to
10 s, and the prompt says "Approval connection interrupted. Reconnecting…"
only once reads have kept failing for 2 s. Two reads are never closer than
400 ms when the poll stops and starts again, or comes back to a machine, page
or grant it read recently (one it has not read yet reads at once), so a page
that changes back and forth costs no read per change. The tab list and action
log polls likewise read "at once" at most once a second while they are
switched off and on, or while their pace keeps changing: a change soon after
the read for the change before it owes one read a second after that read, and
later changes neither add reads nor put it off. With neither, it reads the action log every
10 s and the prompt every 15 s, 30 s each once nobody has touched the tab for
three minutes. A run starting, or the agent taking control, reads both at once;
a run ending takes one more read of the action log, so a human-input request
written at the end of the turn still shows. Nothing is read while the tab is
hidden, not even the read a run starting or ending asks for; coming back makes
that read at once, along with whatever else is due.

The agent controls the page through one runtime-owned, required MCP server:

```text
instafy_shared_browser.status
instafy_shared_browser.snapshot
instafy_shared_browser.navigate / click / type / choose / press / scroll
instafy_shared_browser.request_human_input
```

It exposes only status, bounded snapshots, navigation, click, type, choosing an
option in a list, key press, and scroll operations. The runtime replaces every project-configured MCP server
with this one bounded server for the turn, disables shell and patch tools, and
connects to the runtime's loopback CDP endpoint internally. The model cannot
author Playwright/CDP scripts or receive a raw debugger endpoint. Click, type,
choose and every key press must carry both an index and the SHA-256 `snapshotId` from
the observed page. The selected CDP target is part of that fingerprint, so even
two tabs with identical URLs and DOM cannot replay each other's snapshots. The
controller recomputes that fingerprint before it judges or asks about a step and
uses a concrete element handle, so reordered or relabeled DOM cannot silently
retarget an action. That fingerprint holds what a reading does not show (each
control's classes, hidden names and values), so a page reads differently once
a carousel turns or a clock ticks, though every control it lists reads the
same. A reading lists the controls one moment of the page shows: each
control's box comes from the same look as the rest of its facts, so a
carousel that turns while the page is read drops no slide from the list and
moves no index after it. A step is therefore judged by its own control: each reading records,
in the run's approval directory (`observed-controls.json`, the latest reading
only, in any tab), the target fingerprint of every control it lists, a
fingerprint of the text around it (its card, its form's labels) and the name
it gave it, and a step goes ahead when the address and the tab are the same
and the control at its index has the fingerprint and the text around it that
reading recorded, the check a step already gets after the person says yes
(below): a look-alike a carousel shows in its place, around another product's
text, is not it. The controls that look like it (the same fingerprint: two
copies of one form, one button in every row) must also be where the reading
listed them, since with one of them gone or a new one ahead of it the index
names another, which neither fingerprint nor text tells apart. A step that asks the person is judged the same way: its
prompt is built from that control as it is now, and the control is checked
again after the answer, so a planner's button that sends its form asks once
however often a carousel beside it turns. A control that changed is refused
before anyone is asked, named as the reading named it (`"End" changed after
the snapshot this step names`). A step on a snapshot with no record (an older
one) is judged whole, as before. Any of these fails without ending the run,
and the policy says to take another snapshot: a stale target or a changed
page is looked at again, and only an approval's own outcome is final. The
controller says so on its stdout (`pageChanged`, for a step whose control or
fields changed under it before anyone was asked, or whose snapshot with no
record no longer reads as the page), and runtime-agent counts such steps until
a step on a fresh snapshot's control, or one that moves to another page or
tab, goes through (a look at the page or a scroll between them does not
count). The second answers that the page keeps changing, which ends that
page, not the run, so a control that never holds still (a live count, a
ticker in a link) sends the turn on instead of a loop of snapshots: to the
site's own page for the task, from a link on the page (its menu: a planner, a
search page), else to the next source. A home page's planner form that kept
changing had sent a turn back to a site that had not answered, while the
planner's own page, linked from that home page, held still; and a planner
under a carousel was refused twice while none of its controls had changed,
which ended the page. A step whose snapshotId this browser never gave in the
run is no page change: runtime-agent keeps the ids it gave the turn, and
answers such a step, which the controller can't tell from an earlier
reading's, with "This snapshotId isn't one this browser gave in this run; the
latest reading's is <id>. Nothing was done on the page.", as it answers an id
that is no reading's at all (missing, or not 64 hex characters) before the
controller runs; with none given yet (a run's first step on an earlier run's
reading), the controller's "take a fresh snapshot" stands, and such a step
counts as no page change either. A turn mis-copied a reading's id twice, was
told only that its step needed a valid id, and wrote that the planner did not
accept its step.
Once the person has answered the step's prompt, the page
elsewhere may have changed by itself while they read it (a carousel's slide, a
clock, a live count), so the step checks the control they were asked about
rather than the whole page. It acts on that very element, still shown, with
the same fingerprint (its names, where it leads, its form and that form's
text), the same destination, the same address (its fragment too, which some
sites keep their page in) and the same text around it: that of the nearest
element around it whose text is more than its own (its card, its form's
labels, its row), when that is a small part of the page. So a look-alike shown
in its place (a shop carousel's next "Add to cart"), another order in the
address, or another product drawn beside it in place is never taken for it. A
control the page drew again in its place stands for it only on a page that
reads exactly as Octo's snapshot did. The run's authority is read again last,
so a take-over or a new run still ends the step there, and the step stays on
its tab and its site. A control that changed is not used: the step fails
without ending the run, and Octo takes a fresh snapshot and, if the step still
fits, does it again, which asks the person again. The run ends
(`approval_stale`) when the page left its site after the yes, and at the second
yes in the run left unused this way, so a page that keeps changing beside a
control (a countdown in its form) never turns into a chain of prompts. A page
that left its site while nobody was asked only fails the step. A failed step the person allowed still
says so (`approval: "once"` beside its kind on the controller's stdout, and
`changedAfterYes` when its yes went unused, which runtime-agent counts), so
Details list that yes. `scripts/shared-browser-allowed-step-e2e.mjs` plays each
of these in real Chromium. It resolves `aria-labelledby` references into the raw safety
descriptor before classifying sensitive and consequential targets; Delete,
Backspace, Enter, and the rest of the key allowlist cannot bypass that
classification. CSS selectors are not accepted. The embedded controller loads
Playwright only from the image-installed absolute module path and runs from the
runtime-agent binary directory, never from project `node_modules`. Actions
return concrete observed page state, including the final URL and title.

For the image's private Playwright 1.61.1 copy, the installer verifies both
bundle hashes before making changes. Other versions keep stock behavior.
In a controller step (`INSTAFY_SHARED_BROWSER_PAGE_ID` set), Playwright
skips the debug preview string for each element handle and disables message
compression on the loopback connection to Chromium. Setting `DEBUG` or
`PWDEBUG` keeps both Playwright defaults. Connections to remote browsers
keep their compression settings. Website traffic is unaffected.

Snapshots and action results still use Playwright's original element handles.
When the page describes controls in bulk, it leaves out attributes, policy
facts and name hints that exactly match their defaults. The controller
restores the defaults before classifying controls and checking fingerprints.
Missing policy stays missing. The names of hidden controls and controls beyond
the list limit still take part in the secret-screen check.

When Chromium describes a selector result as an array of at most 200 elements,
the controller can read the original handles directly. It counts the handles
it receives. When every control fits, a snapshot skips ranking and
checks visibility during description. A missing or larger array description
triggers a live count.
The description never determines which controls to include or mask.

When a selector matches more than 200 controls, the private controller can
inspect Playwright's original array in Chromium's isolated world. It checks
the same first 5,000 matches and counts any remaining ones as before. Only
the controls selected for the list need individual element handles. Playwright
takes those exact nodes from the original array into the page's main world,
so a reordering during the read cannot redirect an action to a new node.
The selection and heading index live for one read. Target checks skip unused
descriptions of omitted controls. Snapshots still read their names.

The regular path handles focused text fields and their suggestion rows,
scoped cookie settings, custom elements with page-defined properties, and
documents with a withholding mark or an inconclusive withholding check. The
mark is on the main-world document and cannot be read from the isolated world.
Debug mode and stock Playwright also use the regular path.

Tab discovery checks live CDP target IDs until it finds the run's page and
every tab in its record. If another tab joins the record during discovery,
the controller repeats the popup check and scans all pages.
Within a guarded step on the same Playwright page, the controller can use
the guard's CDP connection for fresh target and document checks. Outside
the guard the private controller uses Playwright's existing page session for
two read-only calls, `Target.getTargetInfo` and `Page.getFrameTree`. Stock
Playwright opens a temporary session for each check. The controller keeps
no identity answers across approvals, navigations or steps.

A snapshot lists what a person can see. A control or run of text is left out
when it is not rendered or is transparent, sits under `aria-hidden="true"` or
`inert`, lies wholly where the page cannot be scrolled to (a closed off-canvas
drawer), or is clipped to nothing by an `overflow: hidden` or `clip` box it is
laid out in (a menu collapsed with `max-height: 0`). A scroll container with a
real size only scrolls, so what it holds still counts. An open modal dialog or
popover, or a fullscreen element, is drawn over the page, so no box around it
clips it. A native checkbox or switch drawn by a library stays listed when it is
transparent over the styled control or operated through a visible label.
Collapsed menus therefore no longer fill the 200-control limit, and opening one
shows up in the click's own result: after an action the controller waits, at
most a second, for running transitions and animations that end, so a menu that
opens with a transition is observed where it lands. A result a page draws in
place (a planner's route, a search's list) loads no new document, so a click,
a key, a choice or a sent search that leaves the page on the same document,
reading as it did before the step, reads it again for up to about 6 seconds:
a click read a planner before its route was drawn, and the turn said the
planner showed none. The look holds the snapshot the step's answer once left
to the turn ("take a snapshot before saying nothing appeared"), which turns
never took: they ended on a guess, one that a planner gave no route. The same document is the one the browser names by its
loader id: at the same address, or at one the page wrote into its address
bar itself (a search that puts its words there and draws its list after). A
new document is read once it has loaded and settled, one at the same address
too (a link to the page it is on). Between looks, a document load can wake
the controller early when the loader ID confirms a new document. A temporary
change to the text on the same page gets the usual settling time.
The reading compared is what the reading
itself shows: the text a person can see, by the reading's own rule, so a
section that slides open, a menu that fades in or a drawer or carousel item
that moves into view counts; what the fields a person can see hold, never a
hidden field a page fills as it works; the states the reading gives its
controls (checked, pressed, selected, open); and where the page is scrolled
to, as one digest the page works out itself. So a step that only changed a
field (an option chosen, a box checked), turned a switch on or scrolled the
page answers at once. A link to a part of the page it is on is a click like
any other: one that moves nothing but the address is looked at again, since a
page may draw that part a moment after its address names it. Whether a
control is turned off is left out: a button
that turns itself off while its result loads would read as that result. A
click reads the page with the pointer over its control and the focus on it
first, as the press is about to put them, and a key with the focus on its
control: read before them, a tip shown on hover, or a field's suggestions
closed as it lost focus, read as the page answering, and the click returned
before the route was drawn. A click on an option of the focused field's own
suggestions (a list the field or its combobox names as its own, or any option
of a field that says it opens a list and names none) leaves the focus in the
field, as a person's press there does: the focus taken out of the field first
closed a planner's list, and every click on a named stop failed on an option
no longer in the page. A control the page drew anew before the click reached
it, on a step nobody was asked about, is found again by its reading's record
(its fingerprint and the text around it, as after a prompt, on the same
address; of alike ones, the one in its place among them) and clicked once. A
step the person said yes to keeps to the control they were asked about. When
an option of a field's suggestions is gone, nothing is clicked, and the step
answers with the page as it is now and the suggestions of a list the field
names as its own as they read then: ""Central Station" was no longer in the
list under "From" when the click came, so nothing was clicked. 2 suggestions
under "From": "Harbour" (index 1), "Harbour (Metro)" (index 2). If the one
wanted is among them, click it; otherwise type into "From" again." It never
says to click one: a turn told to may choose a stop nobody asked for. For a
field that names no list, or one that shows none, it says to type into the
field again: with no record of the page before the step typed, every option
on the page (a "Sort by" beside it) would read as that field's. A page
that still reads as it did then, in the reading the step answers with too,
says so in the step's `done`, and that this reading is the page as it is
now: "The page still reads as it did before this step, 6 seconds after it:
this result is the page as it is now." A list that came between the look and
that reading was in the result while its answer said the page read as
before, so the words go only with a reading that reads so too.
Every click says in its `done` which control it hit, by the name its reading
gave it cut to 60 characters, and what it was seen to change, as a type step
and a choice do: "Clicked "Plan your visit": a new page opened." Another
document at another address is a new page, one at the same address "the page
loaded again"; on the same document another address is "the page changed, and
so did its address", another fragment "the page went to "#weekend"", with the
fragment masked as the reading's own address masks it (a pass in it,
"#access_token=…", was written out whole), a dialog or a list a person can
see now and could not before "a dialog opened" or "a list opened", a dialog
gone "a dialog closed". "The page changed" is said of a
page read before the click and after it that reads differently, and of no
other: a page too busy to be read in time, then or now, was compared with
nothing, and a button that did nothing on one read as a click that changed the
page. Such a click names its control alone ("Clicked "Check for delays"."),
and an address that changed on a document the browser could not name is "the
page's address changed". A page that reads as before says "Clicked "Check for
delays"." and the words above. Before, a click said only "Clicked the
control.": a turn that clicked a planner's map after typing a stop wrote that
it had chosen the stop and sent the journey, and one that pressed a shop's
basket for its ticket button wrote that the ticket button opened an empty
basket. A type step that types into a field without sending it marks the field
when suggestions came under it, the ones its result names, with a digest of
what it holds, never the text. The next click, when it is on none of a
field's own suggestions (an option, or a row of the list it opened), on no
other option and sends no search of the page's own, adds for each such field
that still holds what was typed, ""Origin" still holds what was typed: none of
its suggestions is chosen." It is said once: every click takes the marks off, and so do a key
pressed in the field and typing into it again. So a field whose suggestion was
chosen says nothing, a stop that reads as it was typed too, which every later
click said held no chosen stop; nor does a field that only says it opens
something and showed no suggestions (a date field's calendar, a search box
whose list stayed empty), a field the page emptied or changed, or a new page.
A click on an option says nothing of any field: it may be a field's
suggestion whether or not the page ties the list to the field. A withheld
page's control and fields are named by their own hints only.
`omittedControls` counts
the controls left out, so a list cut short by a closed menu, or by a box the
page scrolls itself, does not read as the whole page; it counts the controls
past the list's 200 too, and a cookie notice's accept, which is never
listed. `leftOut` says how many of them there are for each reason:
`hiddenByPage` (the page holds them and a person cannot see them: a closed
menu or drawer, or a part not drawn yet), with how many of those are form
fields (`hiddenFields`), `listFull` (a person can see them and the list has no
room: scrolling reaches them), and `cookieAccept`. `listFullNames` names the
first eight the full list left out, form fields before the rest, so a form
under hundreds of links is known to be there, each by the name the list would
give it: its labels, else the words it draws, never words a part the page
does not display, a script or a style sheet holds. A control the page hides is
never named: its name is nothing a person can see. One number for all of them
could not say whether a planner's fields were among "95 left out".

A reading that shows only a page's frame says so in its `message`. When every
control it lists sits in the page's menu, header or footer, or it lists none,
and the page hides more controls than it lists, the page is asked what its
main part shows (its main landmark, the first one it renders when it keeps
others hidden, or all of it outside those parts when it has none, so a chat
button or a notice beside an empty main part is none of it): text, a picture,
a frame or a canvas, judged as the reading's text is.
When it shows nothing there, "The page is still busy: only its menu shows so
far, and its main part is not drawn."; when the reading lists no control while
its text names some of them (a page read while it was drawing), "none of its
controls shows yet, though its text names some of them". The words then name
what stands in the way: what is laid over the middle of the main part, by its
tag and role ("Something else on the page covers its main part (<div
role="status">), so only its menu could be read."), the box that hides that
part and how (its tag and role, never its label), with how many form fields it
holds, and the scripts and frames of the
page that did not load, each by its site and the browser's reason ("Part of
this page did not load: a script from cdn.example
(net::ERR_NAME_NOT_RESOLVED)."): a main part that a script from another host
mounts stays empty when that script never came. The browser marks each script
the page asked for that failed, an error status from another site's server
too, and keeps a log of the requests that failed on the network, with the
error, whether or not anything watched the page load; the page knows the
status of what its own site answered ("HTTP 404"), and a frame whose page did
not load holds the browser's error page. Only a script or frame the page
itself holds counts, and only its site is kept; another site's error status
has no reason beside it, as the page cannot know it. A load the browser's ad
blocker stopped comes last and reads "blocked by the browser". Through the
browser's egress proxy, a site the proxy could not reach or refused reads
`net::ERR_TUNNEL_CONNECTION_FAILED`. `notDrawn` holds the same record: why the
shown rule left out the controls the page hides (`notDisplayed`,
`markedHidden`, `outOfReach`), how many of them sit outside the menu, header
and footer, what covers the main part (`cover`: its tag, role and name), and
`notLoaded`. The cover's name is the page's own words, so it is in that record
alone, masked as the reading's text is and left out where a covered click's
words leave it out (a page that may show a secret), never in the `message`,
whose words are the browser's own: the runtime reads why a step stopped from
them, and a cover named "We couldn't reach that site" would read as a site the
browser could not reach. The menu's own controls and text stay in the
reading. A click, a `navigate` or an `open_tab` whose own reading is such a
one, or the busy answer of a page that hides controls, waits up to 6 seconds
for the rest and reads the page once more by itself, as soon as it reads
otherwise, and at most twice more while the page goes on drawing in that time;
a reading that is still so says how long the step waited ("It still read so 6
seconds after this step: this result is the page as it is now."). The wait is
the step's own time: it leaves room for one more reading and the step's
answer (3 seconds, or twice what the step's first reading took when that is
longer), starts no reading once that room is gone, and a step with less left
answers with its first reading. A page whose site answered after 14 seconds
still answers in its step's 20, never as a site that did not answer. A click
whose own look already found the page reading as before it for 6 seconds waits
no more and says the same. A reading the turn takes itself waits for nothing
and ends "Take a snapshot in a moment." An ordinary page, whose main part
shows anything, reads as before and waits for nothing. The busy answer's words
are unchanged, and the not-drawn words start as it does, or as a covered
click's, and hold no words of the page's own: the runtime finds those words
anywhere in a step's `message` and reads it as a page that was still too busy
to be read, or covered.

Every control the page has (up to 5,000) is judged
before the list is chosen, so a closed list's hundreds of options never crowd
a form's fields and button out of it. When a page shows more than 200, the
ones scrolled past, above the view, are left out, then the ones the page
turned off, so scrolling down a long page reaches every control on it and a
page full of taken seats still lists the free ones; neither depends on how
many controls lie below the view.
The list holds what a person operates on such pages: a details' summary
(`expanded` says whether its section is open), the tabs, options, menu items
and tree items pages often take out of the tab order, and a switch. An element
is not listed for `aria-expanded` alone: pages set it on the section a toggle
opens too. A control the page
turned off (disabled, inside a disabled fieldset, or `aria-disabled`) is
listed with `disabled`, so a button that waits for a form's fields never reads
as missing, and a click, typing, a choice or a key on it is refused at once
with nothing sent or asked; nor is the person asked to fill it
(`request_human_input`, a sign-in's fields). `checked` marks the box, radio button, switch or
pressed toggle that is on, and `selected` the tab, option or day the page marks
selected; each of these three is there only when it is true, and a secret
screen gives neither `checked` nor `selected`. In the list a field opens as a
person types (a combobox's suggestions), the option marked selected is only
the one the keys reach, not what the field holds, so it carries no `selected`.
A text area is named by its label, or the words beside it, never by what it
holds. A click lands where a person would click, the middle of the control in
view; when another control sits there inside it (a form's button in a
section, an item of a menu or tree it holds), or a frame, the click would act
on that, which the step was not judged or asked for, so nothing is clicked and
the step says so.
Snapshots and actions build the list with the same function, so indices and the
`snapshotId` agree. Whether a page is a secret screen is still judged on all of
its rendered text and every control's name, seen or not and listed or left out,
so leaving parts out never lifts withholding. Each control carries only its non-empty
fields; `expanded` reports a toggle's state and `area` the part of the page it
sits in (`header`, `nav`, `menu`, `dialog`, `tabs`, `search`, `footer` or
`aside`), and a link on the page's own site is given as its path. `navigate`
takes that path too and resolves it against the current page's site; a path
that names another host is refused, and a blank page needs a full address. The
text reads a closed select's chosen option as a word of its own, and a list
drawn open (a listbox) as the options it offers. A select says which option it
holds in `chosen` and how many its open list offers in `options` (none the page
hides, alone or in a group: one rule counts them, reads them and lets `choose`
pick them), so the one it holds never reads as the whole list; a closed
select's option names come only from `choose`, which lists them when a name
misses. A secret screen gives neither field. A snapshot
never shows what is typed into a field, so the reading after such a step
matches the one before it, and a turn that could not tell its text went in gave
up a form after its first field. A `type` step's result says what it did in
`done` instead: the field, how many characters went in, and what the field
holds when that differs, read only to be counted, never the text, which may
be private. One not sent says so: "Nothing was searched yet." for a search
field and "Nothing was sent yet." for any other ("Typed 12 characters into
"Customer name:". A page's reading never shows typed text. Nothing was sent
yet."): a turn typed into a site's search, never sent it, and wrote that the
page returned no results. Where Enter, as the box holds the text, is a site
search that goes without a prompt (below), it reads "Nothing was searched
yet: press Enter to search (no prompt needed).". A `type` step without
`submit` types as a person does: the text is set, then its last character is
typed over itself as a key press, so a field that opens its list as keys are
pressed (a planner's stops, a search's suggestions) opens it. Setting the
value alone pressed no key: a planner's stop lists never opened, and turns
pressed Tab or the wrong button, then said the planner gave no route. The key
is the browser's own for a character a US keyboard has no key for ("ö", "é"),
which Playwright would type with no key press. A field whose value no key
types (a date, a time, a colour, a number), an empty text and a text whose
last character is a key of its own (a new line, a tab) are only set, so
typing never presses Enter or moves the focus; `submit` sets the text and
presses Enter as before, and what sends a form keeps its own prompt. So is a
field the page moved on from as the text was set: one no longer focused, with
its caret off the end, or no longer in the page (a page that moves the focus
to a suggestion, opens a search field of its own, or replaces the field). The
key never goes to what the page focused instead, and a field the key left
holding anything else is set again, so typing never leaves a field short or
out of order. The step then looks for the list its field opens: the options
(`role="option"`) of a list the field, or the combobox it sits in, names as
its own (`aria-controls`, `aria-owns`, the list its active option is in) or
holds, all of them once they differ from what that list showed before the
step (a list the text narrowed is named whole); else, for a field that names
no list, options shown that were not before it typed. A planner that draws
its stops as plain rows with no role has them named too: a list that holds no
option gives its items (`li`), else the most children it holds drawn alike,
one under another. Such rows count only in a list that pops up at the field:
one it names that has a list's role or is drawn over the page, or, for a
field that names none, the one drawn against it (just under or over it, over
the page and holding neither the field nor what is around it); only when a
row there shares the start of a word with what the field holds; and only for
a field a person types text into. So a calendar a date field opens or names
is none, and neither is a list of the page's own that a search box filters or
a ticked box names. A row that holds controls is named by the first of them
whose words share the start of a word with what the field holds (a stop's
link beside a button that saves it), else the first that draws words. A reading
lists plain rows after the page's controls, and on a page with more controls
than it holds (200) it keeps the focused field's open options first, so the
indices the step names are the ones the next click takes, and a click on a
row leaves the focus in the field as a click on an option does. Rows that no
control of the reading stands for are counted, never named ("2 suggestions
came under "From", but this reading doesn't list them, so none can be clicked
here."): only a reading masks a page's words. Another list on the
page is never the field's: a field's options were named under another field,
and a page's "Sort by" under a search. An option turned off (a list's
"Searching…" or "No matching stops" row) is none, and the step keeps looking
past it. It looks for up to 3 seconds when the field says it opens a list (a
combobox, `aria-autocomplete`, `aria-haspopup`, `aria-expanded`) and 0.6
seconds otherwise, until the options stop changing. Each look checks the
visible options together in the page, including those in open shadow roots.
The final reading assigns the indices. Its `done` names how many
there are and the first four, by the names and indices of the reading it
answers with: "Typed 7 characters into
"From". A page's reading never shows typed text. 3 suggestions under "From":
"Central Station" (index 3), "Central Square" (index 4), "Old Central Park"
(index 5). Click one. Nothing was sent yet." A field whose list opened and
stayed empty (the field, or the combobox it sits in, still says
`aria-expanded="true"` after the whole 3 seconds, for a popup that is no dialog
or grid and no list it names that is one or holds a grid or a table, as a day
field's calendar does, and nothing a person could pick shows, whatever its
words: no option, row, link, button or cell with words in a list it names or
one drawn against it, nor an option anywhere that wasn't there before the
step, after the look and as the step answers) says so, then the page's
requests that failed from the first key to the end of the look, by site and the
browser's reason: what its own code asks for (fetch, XHR, an event stream, a
socket that never opened), its scripts and frames, never a picture, a style or
a font, nor a request the page dropped itself (`net::ERR_ABORTED`). The result
keeps them too (`emptyList.notLoaded`, each by kind, site and reason, never a
path or query): "… Its list opened, but no suggestion came within 3 s.
Meanwhile, these failed: a request to api.example
(net::ERR_TUNNEL_CONNECTION_FAILED). Nothing was sent yet." A planner's start
field opened its list so and the step said only that nothing was sent, which
left the failed answer unseen and the turn blaming the planner. Plain rows or
links that share no word with what was typed (a time, a postcode, a line such
as "U2"), a list beside the one the field names and a calendar's days are not
named as its suggestions, and don't make it a list that stayed empty either:
steps said so while such rows showed. On a page that may show a
secret it names none. A
click on a checkbox, a radio button or a switch says whether it is checked now.
A `choose` step's `done` names the option and the list by its own name
("Chose "Aliados" in "End"."). For a list in a form that has a button of its
own, on a page the step left on the same document and address, it adds
"Nothing was sent yet.": a turn chose a planner's two stations, never pressed
its button and wrote that the planner returned no route. The line names the
form's button only where a click on it goes without a prompt, by the click
step's own test ("Nothing was sent yet: the form's button is "Search"
(pressing it needs no prompt)."); a button whose press asks the person is not
named. What to do about an unsent form is the browser skill's to say, not the
step's. The option a list already holds takes no step: the answer is
""Aliados" was already chosen.", at once, with no prompt and no second look
at the page. It says nothing of the list's form: the page a sent form comes
back with holds the option too, and the step cannot tell the two apart.

What the text cannot hold is named where a person sees it: a frame (an
`iframe`, `frame`, `object` or `embed`) as "[frame not read: <site>]", by the
site it shows, and a canvas, such as a map or a chart, as "[picture with no
text]" (with its label when it has one). A frame's page is never read, so a
booking engine, a payment form or a video in one never reads as missing, and
a field in it never reaches the reading; one too small to see (a tracking
frame) is nothing. No control in a frame, one of the page's own site too, is
listed or counted, so no step or pause reaches it: for a step there that only
the person may do, as for any `request_human_input` can't highlight and one
after a bot check, the browser skill has the turn say what to do, where it
sits only as a page it read shows it (the frame's place, the words around
it), and the page's link, never that it isn't accessible; a browser turn's
first line asks for that step and link too. A frame's site is an address,
never page text: it is put in after the text is masked and judged, so a
random-looking ad server's name
makes no secret screen. A canvas's label is page text and is masked as the
rest is. A scroll samples the view for comparison only if the page has a
safe corner for a possible second wheel. It waits for two drawn frames
before comparing, then rechecks the document and site before that wheel.
A page with more text than the reading holds is read from
where it is scrolled to: the text starts at the first line in view after the
lines scrolled past, and text pinned in view (a fixed or sticky header) moves
neither, so a skip link or a banner that scrolls away before a pinned header
changes nothing. A long run of text (a paragraph, a plain-text page or a
`<pre>`) is kept as lines of about a thousand characters, split between words
and placed where each is drawn, so it is read in parts too. Lines in
brackets say how much is above ("[Text above not shown: about 21,400
characters. Scroll up to read it.]") and below, and how far to scroll to read
on ("[Text cut here: about 18,600 more characters. Scroll down (y: 1562) to
read on.]"), within the reading's 12,000 characters. A page whose part in view
is further down than a reading walks (over a million characters) says so
("[Text cut here: the part of the page in view is further down than a reading
reaches.]"). The text between them is masked exactly as the whole page's text
is; when it cannot be, the page is read from its top with the cut line. `scripts/shared-browser-page-reading-e2e.mjs`
shows each of these in Chromium. A closed shadow root is read by neither the
text nor the list, and a main part drawn only in one reads as not drawn yet.
The control's
box stays inside the controller for the visible cursor, and the step's result
is its structured content, with one line as its text (see above).
On the page the person chose, a page with sign-in fields (a password or
one-time code field, or the account identifier that typing into is refused as a
sign-in, as the shared policy's `isSignInField` tells them) names them in its
result's `signIn.fields`, with what comes next: when the person asked to sign in,
or a step they asked for needs it, the turn pauses there with
`request_human_input` and ends, and they sign in on the page and choose **Let
Octo continue**. A page with no sign-in fields yet names the link or button that
opens the sign-in page instead (`signIn.open`: named exactly "Sign in", "Log in"
or the like, outside any form with a password, as `isSignInOpener` tells), so a
turn that starts on a site's home page reaches the fields. That holds for
`snapshot`, `navigate` and every step whose result reads the page. Octo's own
tabs, which are for reading, never name them.

Otherwise Octo never signs in: it uses what the page shows without it, and a
page that shows only a sign-in (one read for research) ends there, not the task.
Neither hint says a page ends, so a readable page with a "Sign in" link stays
readable. The Shared and Personal Browser policies, the browser skill and the
turn that writes a card's task state the same rule. A run on a resumed provider
thread is given its own policy as well (once, when it differs from the one the
thread last read), and the hint says the rule again where it applies. The
turn's reply after a pause on fields says "Sign in or fill in the highlighted
fields on the page in Instafy's browser, then choose Let Octo continue. I don't
ask for those details in chat." When Octo's last reply in the chat was such a
pause already, it says "Instafy's browser is still waiting for you. Sign in or
fill in the highlighted fields on the page, then choose Let Octo continue. I
don't ask for those details in chat." instead, so a press before signing in
does not read as if it did nothing. The runtime knows only that the last reply
was a pause, and a one-time code, consent or card page can pause right after a
sign-in that worked, so neither reply says which page it is. The chat shows a
press of **Let Octo continue** as those words in the person's name; the turn
gets the whole continuation prompt, and Try again on a turn it started presses
it again the same way.

A browser that has just started, such as the on-demand browser on a space's own
machine, shows exactly `about:blank`, and a tab opened in the viewer shows the
new-tab page (`chrome://newtab/` or `chrome://new-tab-page/`). `status` and
`snapshot` report these pages as `blank: true` with a constant, empty
observation: nothing is read from the page, no origin is approved, no action can
target it, and the observation is not written to the action log, so it is not
evidence of browser work. The agent's policy and the blank observation itself
both tell it to call `navigate` first: with the address the task names, or, when
the task names none (the person's own words on a card the routing step posted,
or a card that continues building, may name none), with the
official site of what the task names, and `navigate` asks for the site's approval
as usual. A task that names nothing to look up ends at once, with no page opened:
no site is guessed for it. Such a turn fails as below, and as a failed turn that
left nothing, it gets its credits back (`docs/Credits-Billing.md`). Every other
page without an http(s) origin (`data:`, `about:srcdoc`, a blank page with a
fragment, other browser-internal pages) still fails closed with
`[origin_not_approvable]`. That error is not a consent
decision and does not end the run; it tells the agent to navigate first. Neither
Studio nor the runtime opens a card's site on its own; the card's hosts are only
shown to the person.

Every high-level snapshot/action appends the cursor/action-ticker telemetry
owned by the Shared Browser shell. A click is appended once the browser has
seen that it lands on its control, right before it is made: a click a cover
keeps from its control draws no cursor and lists no click. The runtime records
the action-log position
before the turn and accepts completion only when it sees both a completed call
from the exact `instafy_shared_browser` server and new action evidence, or a
`navigate`, `open_tab`, `click`, `type` or `press` from that server that the
browser answered, also with an error (a site that did not answer, a page that
changed, a step the policy refused): the turn has seen why the step failed and
says so, and a retry would only send it back to the same address. A call that
could not reach the browser at all is no such answer (its result is marked
`browserUnavailable`), so that turn is still retried; a second one in a row
ends the run instead. A tool
event from another MCP server, a status-only narration, or prose success is not
accepted. A turn with no such evidence is not run again in the browser: told to
open "the official site of what the task is about", that retry once took a task
that named nothing to a site it guessed. Only a turn whose step never reached
the browser, or that a passing upstream error ended, runs once more, with its own
request and nothing added. A browser turn that carries on the person's own
message and asked Octo to make it hands that message to the building turn
instead (see "Hand-back"). Any other turn with no instrumented action evidence
fails closed instead of presenting an unverified prose success, unless its
message has a build after it, which then makes it (see "Hand-back"). The person
reads one plain sentence for it and what they can do ("Octo didn't open a page in
the browser. Say which site to look at, or try again."); the artifact beside it
keeps the machine-readable reason.

Page content is untrusted. Browser-only turns therefore have no local execution
environment, project MCP servers, web search, plugins, image generation, child
agents, patch/file tools, or learned-memory tools. Browser capability variables
are also stripped from shell children in ordinary turns. The runtime agent
clears `RUNTIME_METADATA`, whose launch environment can carry TURN credentials,
from its own environment at startup. The hosted browser is
still in the same runtime OS boundary as ordinary workspace execution; moving
Chromium/control into a separate sidecar user or container is the remaining
defense-in-depth step against a deliberately hostile workspace process.

At normal desktop widths Studio follows the runtime preference, so WebRTC is the primary low-latency lane when it is available. At compact widths Studio deliberately selects CDP screencast when advertised: CDP resizes the actual Chromium viewport and lets the page reflow, while a fixed-aspect video would otherwise be scaled or letterboxed. Returning to a wide layout restores the preferred WebRTC viewer without changing the Shared profile or page state.

## Responsive and touch behavior

Expanded Shared Browser keeps its toolbar and viewport inside the device's
safe-area insets, including macOS window controls and mobile cutouts. The
background still fills the screen; ordinary web browsers with zero insets
retain the full viewport. Insets update when a device rotates.

The expanded portal also follows the visual viewport when a mobile keyboard
shrinks only the visible area. The app's open keyboard input bar reserves its
own space above that keyboard, so it does not cover the remote page. These
layout changes keep the same session, control lease, and focused app input;
they do not automatically expand or reopen a browser.

After a driver-authorized viewport shrink, the origin waits for Chromium to
acknowledge the resize, rechecks input control, and scrolls an already-focused
editable into view without changing focus or reading its value. This adjustment
covers the main document and open shadow roots, not fields inside iframes.

Navigation and expansion use the common icon-button styling; the address Go
control also keeps a 44px minimum touch target on coarse-pointer devices.

### Manual input handoff

While someone else controls the view, the toolbar identifies the controller
and a thin, steady violet line marks the top of the page.
The line disappears when you take control or browse independently.
The cue is presentation only; it does not grant input or block local viewer pan
and zoom. Human control still uses the existing request/grant/release actions.
For AI control, clicking the page or toolbar control icon opens a **Take over** dialog.
Canceling leaves control unchanged; confirming starts the existing handoff.
**Let Octo continue** then appears in a row under the toolbar.
Agent-requested handoff uses `request_human_input` with one to eight indices from a fresh snapshot: a
step only the person may do (a sign-in or one-time code, the final button that
pays or books, a cookie choice, a part of a page Octo can't reach),
its fields and its buttons. It checks only what it highlights: each field must
still be at its index with the same label and kind, in a form that sends to the
same place, on the same address, and each button as a step's own control is
checked against the reading it names. What a button does decides whether it is
the person's to press, by the action policy's category: a sign-in's own button,
a payment's or a booking's final button, a cookie notice's own choices and a
control that opens a part of the page are. A control that may show or change a
secret (it reveals or copies one, may show one, or changes a key or password)
is never highlighted: the person would use it in this browser and the next
reading would show Octo the value. Nor is a step the browser asks the person
about before Octo takes it (deleting, cancelling or signing out, sharing or
changing access, moving money or ownership, sending a message, downloading): a
highlight says nothing of what it does, so the turn asks in words first, or
takes it with `click`, which asks them, when their message named it. Neither
is a cookie notice's accept. Each refusal outlines and publishes nothing, and
the turn goes on. The first control highlighted is scrolled into view. The
hand-off names each control "Highlighted field" or "Highlighted button"
(nothing of the page), and the turn ends on a code by what it highlights:
fields alone are `human_input_required`, a cookie notice's own choices
`cookie_notice_required`, anything with a button or a link
`human_step_required`. After that last one the person reads the turn's own
words, which say which button or field it is, where it is on the page and what
it does, then "When you've done it, choose Let Octo continue. I don't ask for
those details in chat." (the first sentence left out when the words already
say to choose Let Octo continue); a turn that wrote none reads "Your step is
highlighted on the page in Instafy's browser: fill in any highlighted fields,
press the highlighted button when you're ready, then choose Let Octo continue.
I don't ask for those details in chat.", and the Browser view's row says to
press the highlighted button. The Personal Browser's pause still takes fields
only, so there a button that is the person's is named in words. The controller records the editable
fields of its latest snapshot of the page the person chose that way, as
fingerprints, in the run's approval directory (`observed-fields.json`). So a
sign-in page that draws more buttons under its form after it loads (a passkey)
still pauses on its fields in the same turn, a field that changed fails the
pause ("The page changed; take a fresh snapshot…"), and every other step still
checks the whole page. A snapshot with no such record is checked whole. When
it comes in while the chat is open, Studio switches the person whose turn it is
(the run's `initiatingUserId`) to the Browser view, where the highlighted fields
are (once per pause; history, a reload and other members' pauses switch
nothing). The chat keeps a way back to a pause that still waits, read from the
chat's own record of it, so a reload, another device, a request that ran out
or a closed Browser view keep it too: the newest pause step of a turn in
Instafy's browser that the person started, with no message from a person since
and no Stop of its turn (a press of **Let Octo continue** is such a message). While
Instafy's browser is not on screen, a row at the end of the chat offers **Open
Instafy's browser**, which brings the Browser view forward and sends Octo
nothing. The chat's Browser tab stays while the pause waits, also on a device
with no view saved, and selecting it opens the view on Instafy's browser, as
the row does. Desktop would otherwise open its own browser for a chat with no
view saved, and that one has no page or pause. A tab for a view the device
already has opens that view where it is. A view the person closed on that
device stays closed, and the row leads back. When the browser no longer
lists the paused tab (for example it stopped, and its tabs went with it, or
the person closed that tab), the empty stage says "The page Octo paused on is
no longer open in Instafy's browser. Send your request again to start over."
in place of "No page open". While it waits on
the person's fields, a row of its own under the
toolbar, at every width (a narrow toolbar folds its controls into a menu), says:
"This space's browser keeps you signed in for its chats until you clear it.",
or "…for its chats and members…" when other people can open the space (see
Sign-ins on a browser host), beside **Let Octo continue**. The row shows from
the pause on: the turn that paused writes its reply after it and holds the
browser until it ends, so **Let Octo continue** can be pressed once Octo lets
go, and the composer's Stop stays until then, in the Browser view as in every
other view of the chat that keeps its composer (Chat, a page, a file). A Stop
there ends the pause with the turn: the row, its **Let Octo continue** and the
toolbar's "Waiting for you" go, and the chat's **Continue** under the stopped
turn is the one way on. Studio reads that from the chat's own record of the
Stop (the controller's notice names the runs it stopped), never from a
canceled run alone, since a take-over cancels its run too and its pause goes
on. The view remembers the pause it showed, since a pause outlasts its
request: a Stop ends it too once the sign-in has gone on to another site or
the request has run out, and while the Browser view is behind Chat, where it
reads no log. The outlines are on the page, so Studio then asks the browser to
take them off, while the page is still on the pause's site (a page that has
gone on to another has none): `POST /browser/pages/:id/end-pause`
(`browser.control`, body `{ "handoffId" }`) puts back each highlighted
control's own outline with the browser tools' own steps, sends the page
nothing else and reads nothing of it,
and only for the person the pause asked, on the page's latest pause with no
reading of the page since (409 otherwise). A newer turn
of the chat holding the browser (the person wrote to Octo instead) shows no
such row. The same row holds **Let Octo continue** after a take-over. When
nobody holds the browser's control (after **Release control**, say), the press
takes control first, as **Take control** does, and continues once the browser
confirms it; without an answer within five seconds it says "The browser didn't
answer. Try again." While
someone else holds the browser, the row shows the note alone (the toolbar says
who holds it), and a press whose control went to someone else first ends
without a notice. The
trusted helper highlights those exact editable elements with fixed amber outlines
and emits bounded, page/initiator-bound guidance through the existing action feed.
The guidance contains generic labels, not field values or page text. Highlights
follow the actual elements through scrolling/reflow and are removed by the next
fresh agent snapshot; a replacement element does not inherit a stale highlight.

Outside a manual handoff, paused native agent control uses one **Resume** button
in the toolbar. It remains disabled while another participant controls the tab.

The tool latches later agent observation and action for that turn. It does not
remove the agent-control marker: manual input remains locked until the existing
confirmed-shutdown path restores the human driver. A canceled controller run alone
is not release proof. **Let Octo continue** explicitly starts a new turn on the same
runtime/page with a fresh observation. It sends only a fixed continuation message,
never the user's entered values, and says only what is true whether or not the
person used the browser meanwhile. Account, conversation, runtime or page changes
invalidate the continuation.

The continuation keeps the run's approvals. Studio names the run it continues
(`browserContinuesRunId`, the newest ended Shared Browser run of the
conversation on that runtime and page that the person started). runtime-agent
keeps, in its own memory, what the last run to hold the browser left once its
tools were confirmed gone: the sites approved on the page the person chose,
and routine browsing if they allowed it. The new run starts with them only when
the run it names is that last run, for the same person on the same page, and
ended less than ten minutes ago. Any other run uses the record up, so a run in
between, another person, another page, a restarted runtime or browser (new
page ids), or a run that ended without a confirmed shutdown starts with
nothing, as every other run does. Octo's own tabs close with the run, and the
sites approved in them go with them, apart from the tab the run left the chat
as its page (`leftByRun`): a run that continues it there, as a follow-up does,
starts with the sites approved in that tab and routine browsing, never the
sites approved on the run's own page. Job metadata can only name the run; the
runtime decides what carries. Manual navigation drops stale field guidance but
keeps the manual-step controls, so login redirects can finish before continuation starts
a fresh turn. A target change during asynchronous continuation aborts it; no
hidden or stale completion may send it automatically.

A follow-up typed in the chat keeps them too. A message from the chat
composer is an ordinary message, also right after a browser turn: the routing
step decides whether it goes to the browser, as for any message, and a message
that carries on this chat's browser work ("Now find how to get there by
metro", "keep going") goes there, whether or not that work found its answer,
and so does one that fills in, checks again or goes on with that work while it
needs what a page here says, when all it needs is what that work found ("Fill
in what's still missing.", as `browser_then_build`). The browser turn's task is
the person's words, and it has no shell, so a follow-up that also needs a file
here or another chat's words ("Fill in the delivery instructions from
notes.md") stays with Octo's building turn, which reads them and names them in
its card (the browser skill's "Routing preflight"). A
browser turn has only the browser's tools, so a message that asks Octo to build
("Put the hours and the route on a small page I can share") is made by a
building turn, right away or once the browser has done its part
(`browser_then_build`), and that turn reads the chat's browser turns as page
data. When the
routing step sends the message to the browser and the conversation's newest
run before that message is the person's own Shared Browser run on that
browser, it succeeded less than ten minutes ago, its tab is still open and no
other chat took it since (see One tab per chat), Studio sends the card's
browser turn in that tab and names that run (`browserContinuesRunId`,
`sharedBrowserFollowUp`), so the site the person already allowed does not ask
again. While the browser is open in the chat on that turn's machine, Studio
sends that card's turn by itself, as the chat's own message went before the
routing step decided where a message goes: it opens nothing, so it goes in
any space, whatever a press there would open, also within ten minutes of
another automatic start and after the person closed, paused or stopped the
browser earlier in the chat (`routedBrowserFollowUp`, `continue` in
`useChatBrowserRequest`). On the conversation's own machine in a covered space
it goes as any card there, after a fresh reading. An address the person has
not seen, someone else holding the browser and a draft still hold it, and it
goes only while that browser stays open on that machine and the turn still
goes on from that run; otherwise the card waits for a press. A browser
closed or hidden now keeps the press. A browser turn is told that it reads pages in
Instafy's browser and that Octo builds in the chat, never only that it is
read-only: told that, a browser turn asked for a page replied that "this run"
was read-only. One whose findings go back to the building turn is told that
reading what the request needs is why it changes no files, and that the
building turn right after it makes what the person asked for from its finding
lines: told only that it reads pages and that the building turn after it makes
the page, a comparison's browser turn read one page and answered that it could
not create the page in a read-only turn. That turn also read "Write-scope
guardrail", "Mode: read_only" and its rationale above its line. That line,
with the build request where it is offered, is all a browser turn reads of its
write scope, while a building turn keeps its guardrail: a browser turn's only
tools are its browser's, so those lines guard nothing there, and its scope
still holds what it returns.

Action/cursor polling runs only while Shared is visible and filters the selected
page. If the agent requests input while Chat is visible, the field guidance is
loaded when Browser is reopened; there is not yet a separate conversation badge
for manual-input requests. Site/action approval attention remains independent.

This is stop-and-continue, not simultaneous human/agent editing or a paused live
tool lending away control. Other teammates retain the ordinary Shared Browser
visibility boundary; manual entry here is not a private Personal Browser session.

There is one canonical Chromium viewport per Shared Browser runtime. The current
human driver owns viewport resize; differently sized spectators do not fight it.
CDP, WebRTC, reconnect snapshots, the app-owned AI cursor, teammate cursors, and
human input all use the same `object-fit: contain` page rectangle. Portrait,
landscape, and split-pane spectators therefore see neutral gutters instead of a
stretched page. Pointer and wheel events in those gutters are rejected rather
than clamped onto a live edge pixel. A drag that leaves the page still releases
its previous in-page mouse press, preventing a stuck button. Decoded
canvas/video dimensions are authoritative for this rectangle; a spectator's
locally requested socket size cannot override the aspect ratio of shared pixels.

On coarse-pointer clients a tap becomes one remote click, while a one-finger
drag becomes bounded remote wheel scrolling without an accidental click. CDP
and WebRTC drivers also get an explicit keyboard control: an icon in the
browser's toolbar, beside its options, while the person controls the page,
never a button floating over the page. It opens a local 16px text field at the
bottom of the page so iOS/Android can summon their software keyboard, then sends
bounded text, paste, IME composition, Backspace/Delete, Enter, Tab, Escape, and
arrow keys through the same origin-authorized input socket. The keyboard sends
each completed IME composition once, even if the device immediately repeats
the committed text in a final input event. The control
uses neutral capitalization with autocorrection and spellcheck disabled because
it cannot infer the remote field's type, and disappears immediately when human
authority is revoked. RFB remains the final
noVNC fallback and uses noVNC's own input path; the app-owned mobile keyboard
bridge is intentionally not shown there.

Shared Browser uses its compact toolbar at pane widths up to 900px, including
narrow panes inside a wide desktop window. The address and participant controls
stay on one row; history and expansion are in **Browser options**. Narrow-screen
targets are at least 40px, with 44px coarse-pointer variants where applicable.
Personal Browser retains a separate controls row at narrow viewport widths.

## Enabling the ladder

A safe initial configuration is:

```bash
VITE_INSTAFY_SHARED_BROWSER_CDP_SCREENCAST=1
VITE_INSTAFY_SHARED_BROWSER_WEBRTC=0
TURN_ENABLED=false
BROWSER_PROFILE_PERSIST_PROJECT_IDS=
HOSTED_BROWSER_HOST=off
```

WebRTC must only change to `1` after TURN is deployed and a project is explicitly allowlisted.
WebRTC provisioning also enables CDP so it has an immediate fallback. Runtime flags are:

```bash
INSTAFY_BROWSER_CDP_SCREENCAST=1
INSTAFY_BROWSER_WEBRTC_ENABLED=0
INSTAFY_BROWSER_PREFERRED_VIEWER=cdp-screencast
INSTAFY_BROWSER_WEBRTC_FPS=30
INSTAFY_BROWSER_WEBRTC_BITRATE_KBPS=3500
```

### Existing tunnel and infrastructure reuse

CDP and RFB require no new generic edge tier. They reuse the hosted runtime, origin instance, scoped controller grants, and existing project tunnel. That path carries capabilities, page commands, authenticated CDP/RFB WebSockets, and—when enabled later—WebRTC signaling and bounded input. WebRTC media must not traverse the application tunnel; its relay-only media path requires the dedicated TURN tier. Before redesigning CDP delivery, instrument controller JPEG-relay bandwidth, latency, and concurrent viewers.

Hosted WebRTC uses coturn REST authentication. Deploy a dedicated relay with stable DNS, TLS, and
a firewall that exposes only:

- `turn:<host>:3478?transport=udp` for the normal low-latency path;
- `turns:<host>:443?transport=tcp` for restrictive networks;
- a bounded UDP relay range; and
- any certificate-challenge endpoint required by the chosen ACME setup.

The relay range belongs only to the TURN firewall; it is not opened on the controller or runtime
fleet. coturn denies private, loopback, link-local, multicast, and other reserved peers, uses
`use-auth-secret`, and reads the same high-entropy secret as the controller. Keep metrics private,
automate certificate renewal, and health-check both the listener and certificate.

A self-hosted deployment provides:

```bash
TURN_ENABLED=false                              # default; dedicated-tier switch
TURN_PUBLIC_HOST=turn.example.com               # DNS-only, never proxied
TURN_ACME_EMAIL=ops@example.com
TURN_RELAY_MIN_PORT=49152
TURN_RELAY_MAX_PORT=49251
CONTROLLER_BROWSER_TURN_SHARED_SECRET=<32-or-more-random-bytes>
CONTROLLER_BROWSER_TURN_CREDENTIAL_TTL_SECONDS=3600
CONTROLLER_BROWSER_WEBRTC_PROJECT_IDS=<comma-separated-project-uuids>
```

Store the shared secret in the deployment secret manager and provide the resulting TURN URL list
only to the controller. An empty or absent `CONTROLLER_BROWSER_WEBRTC_PROJECT_IDS` enables WebRTC
for no projects, which is the safe initial state. A comma/whitespace-separated list enables only
those project UUIDs (maximum 256). Projects outside the allowlist stay on CDP or RFB even if the
frontend can request WebRTC.

The URL list accepts at most four comma-separated `turn:`/`turns:` URLs. The shared secret must be 32–4096 bytes; the optional TTL defaults to 3600 seconds and must be 300–86400. URLs and secret are required together, and controller startup rejects partial or malformed configuration.

The controller mints coturn REST usernames that bind expiry, project ID, and runtime ID, then derives credentials with HMAC-SHA1. It refreshes that derived credential on every proxied capabilities and offer request rather than treating the runtime's ensure-time credential as the long-lived source of truth. Studio re-fetches `GET /browser/capabilities` immediately before creating a peer, and the offer path independently carries the same negotiation's fresh server-side credential into the Pion sender. The shared secret itself never leaves the controller. The refresh path is covered locally but still needs a reconnect-after-TTL test against the deployed host.

The controller-owned merge overwrites provider/runtime ICE data and sets `INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN=1`. The origin exposes `webrtc.relayOnly`, Studio uses `iceTransportPolicy: "relay"`, and the sender also enforces relay-only ICE. Managed hosted sessions therefore cannot silently fall back to host or server-reflexive candidates. Credential-bearing responses are `Cache-Control: no-store`. Provider-supplied static ICE credentials remain available only for disposable local testing when managed TURN is unset.

TURN topology changes mutate shared network and certificate state. Review them as infrastructure
changes, prove them with a disposable project, and drain affected sessions before removing a relay.
Deployment-specific cutover and teardown procedures belong in the operator's private runbook.

## WebRTC implementation and current limit

The runtime image now contains a small Pion sender. It captures the X11 Chromium display with ffmpeg, encodes realtime VP8, and serves bounded non-trickle SDP offers on loopback. The origin proxies only the authenticated offer; clients cannot reach the sender directly. Peer count, pending offers, request rate, SDP sizes, ICE configuration, and negotiation time are bounded. The origin injects the signed browser-view deadline into the loopback offer, and the sender closes the peer at that deadline (with a ten-minute safety ceiling). Capture starts for the first viewer, is shared across viewers, and stops after the last viewer leaves.

This is a real transport implementation with controller-minted, expiring TURN credentials. It is
not proof that a particular deployment's relay is reachable. WebRTC must remain default-off until
forced-relay tests pass from the supported web and desktop clients. CDP and RFB do not depend on
TURN.

The authenticated relay smoke derives a temporary REST credential, proves both TURN/TLS over TCP 443 and TURN over UDP 3478 with real relay allocations, then confirms that an invalid credential is rejected:

```bash
TURN_HOST=turn.example.com \
TURN_SHARED_SECRET="$TURN_SHARED_SECRET" \
node scripts/turn-relay-smoke.mjs
```

Run this after provisioning when `TURN_ENABLED=true`. A passing server-side smoke is required but
not sufficient; the deployment must also reconnect after the configured credential TTL from both
real client types.

## Deployment order

1. Keep the WebRTC flag off, `TURN_ENABLED=false`, and both project allowlists empty.
2. Deploy TURN with an empty project allowlist. Prove authenticated UDP and TLS/TCP relay
   allocation, independent-network reachability, metrics, and certificate renewal.
3. Pilot one disposable project from signed Electron and normal web clients. Prove relay-only
   candidates, reconnect after credential TTL, input, and WebRTC → CDP → RFB fallback.
4. Expand WebRTC and durable-profile allowlists only after their separate connectivity and privacy
   decisions are complete. To stop WebRTC, first clear the allowlist or turn off the frontend flag;
   only then tear down TURN.

## Browser on the space's own machine (controller policy)

The controller can launch a space's own managed machine ready to host the
browser on first use, so opening it neither starts a second machine nor
restarts the space's machine. The policy is off by default:

```bash
HOSTED_BROWSER_HOST=off            # off | projects | all
HOSTED_BROWSER_HOST_PROJECT_IDS=   # required with projects; comma-separated UUIDs
```

Controller startup rejects any other mode, `projects` without a UUID, and a
malformed UUID. When the policy covers a space, each new lease of that space's
machine on the exact managed provider gets a controller-owned attestation next
to the webdev one:

```json
{"_instafyManagedBrowserHost": {"version": 1, "mode": "lazy", "generation": "<leaseId>"}}
```

- **Which launches.** Not a webdev launch (a browser session of its own), not a
  request for the boot-time browser (`INSTAFY_ENABLE_BROWSER_SESSION=1`), not a
  tenant lease, and not a multi-agent worker slot. A worker is recognised by its
  lease `source` and by any earlier lease of the same runtime that a spread
  launched, because a reconnect or requeue launches a successor with its own
  `source`. Reuse keeps a worker lease's `source`, so a reconnect to its live
  lease does not erase that record.
- **Request boundary.** The key and its launch settings are not on the request
  allowlist, so a client cannot set them. Reconnect metadata drops the old
  generation's key, and the successor lease gets one only when the controller
  decides so again.
- **Reuse.** Reuse rewrites the lease's metadata, so the controller writes the
  live generation's attestation again while the policy still covers the space.
  A bare reuse never answers 409. With the policy turned off, the reused lease
  loses it.
- **Launch settings.** After the runtime and provider metadata are merged, an
  attested lease launches with the boot-time browser off, viewport-only
  rendering and CDP screencast on. WebRTC is off
  (`INSTAFY_BROWSER_WEBRTC_ENABLED=0`, no `INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN`,
  no ICE servers), even when managed TURN serves the project, and a preferred
  WebRTC viewer becomes CDP screencast. The browser shares the machine with the
  space's terminals and model tools, which run as root; the origin hands each
  negotiation's fresh TURN relay credentials to a loopback WebRTC sender, so a
  root shell could capture them. WebRTC returns for hosts once the browser runs
  in a container of its own (Phase 2). CDP screencast is the viewer, with RFB as
  the fallback. A provider's static ICE list is removed, and the origin proxy
  mints no relay credential for an origin whose runtime holds a stored
  `browserHost`: its `browser/capabilities` and `browser/webrtc/offer` requests
  carry the `disabled` WebRTC policy instead.
- **Registration.** The runtime reports `browserHost`
  `{"version": 1, "modes": ["lazy"]}`. The controller always removes the
  reported `browserHost` (and `browser_host`) and, only when the active lease
  carries the attestation for that same generation, stores its own value with
  Shared Browser agent consent:

  ```json
  {"browserHost": {"version": 1, "mode": "lazy", "generation": "<leaseId>"},
   "_instafySharedBrowserAgentConsent": {"version": 1}}
  ```

  A report without the attestation, or an attestation without the report,
  grants neither. Webdev consent is unchanged.
- **Status.** `GET /projects/:project_id/runtime/status` adds
  `"sharedBrowserHostPolicy": "covered" | "off"` to every response, and
  `"sharedBrowserHost": {"version": 1, "mode": "lazy"}` to the entry of a
  registered host whose lease is live (not released, failed or quarantined by
  a stop), that is not a private self-hosted runtime, while the policy covers
  the space. Neither field names a lease or a person.
- **Origin routes.** The controller proxies exactly `GET`/`HEAD browser/host`
  (`browser.view`) and `POST browser/host/start` (`browser.control`, body at
  most 4 KiB). Both answer 404 `origin path not found` with the code
  `browser_host_policy_off` unless the policy covers the origin's space.
- **Dispatch.** Shared dispatch to a registered host answers 409 when the
  policy does not cover its space, and the request is not sent to another
  runtime. Registration does not read the policy: the stored consent lasts
  until a reuse with the policy off drops the lease's attestation, or until the
  machine's next lease. This check is what enforces the policy, so turning it
  off stops new browser turns at once.
- **Sign-ins are kept.** A space the policy covers also has durable profile
  persistence, through the same encrypted store, `agent.browser_profile` token
  scope and launch settings that `BROWSER_PROFILE_PERSIST_PROJECT_IDS` enables
  (see [Shared profile persistence and clearing](#shared-profile-persistence-and-clearing)).
  Persistence is always on for a covered space, so the attestation carries no
  persistence switch.
  The persistence rollout barrier below therefore applies before turning the
  policy on. **Clear shared browser data** still stops every managed machine
  of the space that may hold the profile, which includes a browser host: the
  space's own machine restarts, which ends its previews, terminals and running
  work, and Studio's browser-host attach starts the same machine again
  afterwards.

A runtime image without the lazy host ignores the attestation and reports no
`browserHost`, so it gets neither consent nor the status field. A runtime-agent
that has it acts on it only when all of these hold: Linux, the boot-time
browser off, the attestation names exactly this process's `RUNTIME_LEASE_ID`,
the metadata marks neither a webdev launch nor a multi-agent worker slot, and
the image carries the host's entrypoint (always
`/usr/local/bin/runtime-entrypoint`; `INSTAFY_RUNTIME_ENTRYPOINT` is ignored
here, because `$CODEX_HOME/.env` on the workspace volume can set it), private
Node and private Playwright. Then, before any thread starts, it fixes the environment that
origin, the Codex MCP copy and the profile code read: CDP on 19223 (no CDP URL),
RFB on `127.0.0.1:15900`, `INSTAFY_BROWSER_WEBRTC_ENABLED=0` with no TURN
requirement or ICE list, egress isolation on with the unsafe-dev override
removed, the host's profile directory and the private Playwright and Node. It
reports `browserHost: {"version": 1, "modes": ["lazy"]}` at registration, starts
no browser at boot, and runs Shared Browser turns only while its host is Ready
(see [On-demand browser host](#on-demand-browser-host)). WebRTC stays off on a
host even when the controller launched it with managed TURN: the origin then
refuses an offer before it reads any relay credential, which keeps TURN
credentials away from model shells that share the machine. Viewers use CDP
screencast, with RFB as the fallback.

The browser shares the runtime container with ordinary
workspace processes, the same boundary described under
[Human approval policy](#human-approval-policy). Rollback is `HOSTED_BROWSER_HOST=off`:
status hides the host at the next read, the proxy answers 404 for
`browser/host*`, and Shared dispatch to a host answers 409. Persistence for those
spaces stops at once at the profile API and at the next registration renewal in
the token scope. A browser already open keeps running until it stops or the
machine's next lease, and machines already launched keep their launch settings
until then.

### How Studio opens it

Runtime status tells Studio about the policy and the host. The response always
carries `sharedBrowserHostPolicy` (`"covered"` or `"off"`), and an entry
carries `sharedBrowserHost: {"version": 1, "mode": "lazy"}` only while that
machine's live lease is attested for it. A response without the policy comes
from an older controller, and Studio keeps its earlier flow. An entry without
the field takes the legacy path, and Studio ignores the field on every entry
unless the policy is `"covered"`.

- **Attach.** When the resolved session, or the exact pinned one, is the
  space's own machine with `sharedBrowserHost`, Studio opens it in place. It
  reads `GET browser/host`. If the browser is idle or failed and the person may
  control the browser, Studio posts `POST browser/host/start` with
  `{"version": 1}`, then polls until the browser is ready, every 500 ms at first
  and less often while it keeps starting (two reads at each of 500 ms, 1 s,
  then every 2 s). When the host answers quickly and is still starting,
  Studio checks once more halfway through the first one-second pause.
  A new start request resets the delay to 500 ms. The total wait is capped at
  120 s. A viewer is told to ask a space builder, and a poisoned browser says
  the space's machine must restart first. A state Studio does not know is
  polled like `starting`, and so is a start refused with `machine_stopping` or
  `browser_host_stopping` (asked again after a second, within the start
  budget). Only the machine's own 404 (code
  `browser_host_absent`, or `not_found` with the origin's `{error, code}` body
  from an origin that predates it) reads as "Instafy's browser is off." Any
  other 404 on `browser/host` comes from
  the controller or something in front of it and says nothing about the browser:
  it is polled within the same 120 s and logged as `browser-session:host-404`.
  A 404 with the code `browser_host_policy_off` ends the wait with "Instafy's
  browser is turned off for this space." Studio never ensures, recycles or stops
  a runtime for this. It lets go of the browser runtime claim once the first
  status read
  shows the space's browser, so generic recovery keeps the space's machine up.
  **Start new session** and the runtime-limit takeover are hidden.
- **Pages while it starts.** The origin answers 503 `browser_host_not_ready`
  until the browser runs. The composer reads the pages every 2.5 s only while
  the open browser view is opening or live; while it is off, did not open or
  cannot open, nothing reads them. Even then the 2.5 s cadence holds only while
  a run is active, someone else is in the browser or controls it, or the view
  is on screen and the person has used the tab in the last three minutes;
  otherwise the pages are read every 15 s, and never while the tab is hidden,
  except while a card opens the browser by itself (see "Hands-free"): then
  they are read every 2.5 s there too.
  A read that finds the tabs exactly as they were doubles the wait up to 5 s;
  any change brings back 2.5 s, and reads that fail or find the browser still
  starting keep it. A failed capability read is not asked again while the tab
  is hidden, except while such a card opens the browser. Capabilities stay, so
  the attach can go on once the view opens again; a capability read that failed
  is not asked again
  while the view is off, and is asked at once when it opens. While it opens it
  polls quietly, for at most
  120 s of unbroken `browser_host_not_ready` answers (token and gateway
  failures, as while the machine itself starts, are not counted). Each open
  counts its own run, so closing the browser and opening it again starts over.
  After that a card waiting on it says "Instafy's browser did not open. Try
  again." The address field stays empty and disabled whenever the view is not
  live; the view's own card says why. A page read that does not answer in 10 s
  is given up and asked again. A hidden one suspends as before, so an idle
  browser behind a hidden tab is never polled and never started. Only the open
  browser view starts it.
- **Bounded requests.** Each `GET browser/host` and `POST browser/host/start` of
  the 120 s wait ends after 10 s, or at the end of the wait, and is polled again
  like a gateway error, so a hung request cannot outlast the wait.
- **Cold press.** When the space is covered and a press finds nothing to open,
  or the exact pin names the space's own machine while it is stopped or no
  longer listed, Studio first starts that machine through the generic hosted
  ensure. It then reads status until the machine can take work: every 2 s for
  the first minute after the press, then every 10 s, for at most ten minutes
  from the press (the controller gives up on a launch that never comes up after
  15 minutes). A first launch on a new node can take minutes while it pulls
  the image. A minute after the press, also while the ensure has not answered
  yet, the view says "Still starting this space's machine…"; its pill and its
  lack of a button stay as they were. Once the machine is up, the view says
  "Opening Instafy's browser…" again while that browser starts. It waits on the pinned
  machine or the conversation's machine only when that is the space's own
  Instafy Cloud machine, never a Desktop, self-hosted or separate browser
  session machine; otherwise it waits for the first live host. It waits only
  while that machine's launch is on its way: a booting status, never seen on
  this launch, a `launchRequestedAt`, and no person's stop since. A launch the
  controller replaced keeps its runtime id with a new `launchRequestedAt`, so
  the wait goes on. The ensure's two 45 s attempts can both time out behind the
  controller's launch lock while the launch goes on, so an ensure that did not
  answer is followed by one status read: when the launch is on its way, the
  wait goes on; otherwise (a credits or capacity refusal leaves no launch) the
  view says "This space's machine did not start. Try again." at once. Once a
  launch is known, two status reads in a row that show none on its way
  (stopped or offline without a launch, a person's stop, or the machine gone)
  end the wait with the same sentence; one such read, as while a launch is
  replaced, is ridden out, and a status read that fails counts as neither. If
  the machine comes up without `sharedBrowserHost`, Studio takes the legacy
  path at once. A press on a card still waits at most four minutes before it
  offers its button again; the view keeps waiting meanwhile. The browser on
  this device keeps two.
- **A machine that comes up after the press gave up.** When the view says
  "This space's machine did not start. Try again." and, within five minutes of
  that, a runtime status refresh (registration or health) shows the
  conversation's machine as a live host, Studio asks the view once to attach
  by itself, as for a card. That attempt is Studio's own: it may start the
  browser on the machine but never a machine, and it never ends with that
  sentence again, so it cannot repeat. It reads nothing by itself, and it does
  nothing while the view is off, cannot open, is closed, or shows the browser
  on this device.
- **A browser session machine that stopped answering.** On the legacy path,
  after an open ensures the space's browser session machine, Studio waits until
  that machine can take work (a fresh heartbeat) and lists its origin. An
  origin listed for a machine that does not answer (its runtime started again,
  or the controller has not replaced a silent generation yet) is never used:
  connecting to it could only fail. It reads status every 0.5 to 4 s for the
  first minute, then every 10 s, for at most ten minutes, as the cold press
  does, and after a minute says "Still starting this space's machine…". Two
  reads in a row that show the machine stopped or gone end the wait at once
  with "Instafy's browser did not open. Try again." The controller hands a
  silent generation back to an ensure until the machine's idle time (300 s for
  a browser session) has passed since its last heartbeat, and while a job is
  still active on it; once that time has passed, Studio asks for that machine
  again, once and by its id, which replaces the generation when no job holds
  it, and keeps waiting for the new launch. Only the person's own open
  asks again, never an automatic reconnect or Studio by itself.
- **Press on a card.** A press never waits silently. Once the browser view
  shows an error, apart from the same-space walkthrough choice above, the
  card says so at once, in the sentence the view shows
  when it is one of the view's own (such as "Instafy's browser is off."),
  otherwise "Instafy's browser could not open. See the browser for details,
  then try again." On the conversation's own machine the press also reads
  `GET browser/host`, at once when the browser was already open, otherwise
  after 3 s, then every 3 s: a poisoned browser ends the press with the
  restart copy, and one that failed again in a new start (a newer
  `generation` than the one read when the press asked the view to attach
  again) with "Instafy's browser did not open. Try again." The run that had
  failed before is not the press's answer. A browser that was already open but
  shows no page, or whose machine's browser went idle, is stopping or failed
  (after the view had 10 s to start it), is asked once to attach again, as the
  person's own Retry does: it reads the host again, starts it when idle, and
  keeps the last frame meanwhile. A press never attaches again while another
  run or person holds the browser, an open browser that shows its page and
  only waits for the conversation to be idle is left as it is, and an
  automatic start never attaches again.
- **Viewers reconnect within a bound.** A fatal viewer error or a closed
  picture with no other viewer to fall back to schedules a reconnect (at most
  five within a minute, also when a connection succeeds in between) and then
  shows "Instafy's browser did not open. Try again." An error and
  the socket closing after it count once. **Reconnecting…** by itself lasts at
  most 60 s; then the browser says the same and offers **Try again**. The
  abandoned attempt is stopped, so it reads and starts nothing more, and its
  late answer does not bring the wait back. A
  person's press is not cut short this way. An attempt that ends with
  the same connection (a cached grant) leaves a picture that is already back,
  or the error on screen, as it is. A browser that has its connection but waits
  for its roster to know which viewer this participant may use gives up after
  20 s the same way. A capability read that does not answer in 10 s is given
  up and asked again.
- **The same browser, or a restarted one.** The view remembers the host
  `generation` it connected to. A reconnect that finds the host ready with that
  generation keeps its connection and last frame and only reconnects the
  picture. One that finds a new generation while the view reconnected by
  itself stops there with "Instafy's browser is off.", because the pages it
  showed are gone. A person's own **Open browser** or press just opens the
  restarted browser.
- **A machine that comes back under a new origin.** Every exit that ends in
  an error, a restart or a deadline drops the view's connection: the picture
  and input sockets, the collaboration socket, the approval poll and the grant
  refresh all stop, so nothing keeps calling an origin the runtime no longer
  has. A reconnect that reads the runtime with the same id but a new origin
  drops the old connection at once (`browser-session:origin-replaced`). The
  grant refresh keeps the controller's status (`requestAccessTokenResult`): a
  400 (not the runtime's online origin any more, with the code
  `browser_origin_replaced` from controllers that send it) drops the
  connection and looks the runtime up once through the bounded reconnect; a
  404 drops it and stops, with no new look-up, so nothing cold-starts; a 401
  or 403 drops it and shows the failed state; any other failure is asked
  again after 5, 10, 20, 40 and then 60 s. No refresh runs while the view
  shows an error.
- **Only the person starts the machine.** An automatic reconnect never starts
  the machine or its browser: an idle browser is off, a stopped machine is
  off, and the host wait never posts `browser/host/start` for it. An open
  Studio restored by itself (a reload, or a return to a conversation whose
  browser was left open) never wakes the space's machine: it says the browser
  is off and starts the machine only when the person presses **Open browser**.
  It may still start an idle browser on a running machine, for hands-free
  browsing. An open that Studio started by itself (`attachOnly`) never starts a
  machine either. In both, the person's own press or Clear data inside that
  browser does. A press counts for its own attempt only, never for a later
  automatic reconnect or Refresh sessions.
- **Hands-free while off.** While the open view is off on the conversation's
  machine, Studio reads `GET browser/host` at once and then every ten seconds
  (the same reading a waiting card uses) and, once an agent or another viewer
  has the browser starting or ready, attaches again without a press. Only a
  reading asked for after the view went off counts: an older one may show a
  run that has ended, or one from before the machine restarted. It attaches to
  each run of the browser (`generation`) once, never starts the machine, and
  stops reading once the view is no longer off. Studio opening the browser for
  a card attaches an open view that is off or did not open the same way; when
  it asks while the view is still reconnecting by itself, the request waits
  for that attempt and acts once it ends off or failed.
- **Hands-free.** Except for credential walkthroughs and other cards marked
  `waitsForThePerson`, Octo's `request_browser` card can open by itself in a
  space whose browser runs on its own machine, even before that browser starts. A conversation that names no machine
  (a new space's first one) runs on the space's machine: the one live host,
  when the space has exactly one. Studio opens Instafy's browser by
  itself on the conversation's own machine when that machine is up (a status
  that takes work, whatever its last heartbeat said), has an origin and
  reports `sharedBrowserHost`, and the response says
  `sharedBrowserHostPolicy: "covered"`. On that machine a press is no
  approval, so opening by itself skips no check. It reads `GET browser/host`
  first (a reading that arrived more than five seconds ago is read again, and a
  read that does not answer in ten seconds fails) and leaves the card a button
  when a separate browser session is running, when the machine answers it has
  no browser or the browser is poisoned (only a restart of the machine brings
  it back), or while someone else has it open, controls it, runs an agent in it
  or is starting it. An idle, failed or stopping browser is started by the
  open, as a press would. A card held that way is read again every ten seconds
  while the tab is visible, and opens once the browser is free; a card that
  keeps failing to read, or stays held, stops being read once it is too old to
  open by itself. Studio then opens that exact machine's browser as
  `attachOnly`, so it may start the browser but never the machine, and sends
  the task only once the browser lists that machine's tabs (the turn takes the
  chat's own tab, or a blank one no chat uses, whether the chat's Browser view
  is on screen or not; the tabs are read every 2.5 seconds meanwhile, also
  while Studio's tab is hidden, as it may be for the person's own message
  that the routing step sent straight to the browser: a start that began
  with the tab hidden reads them at once and takes the chat's tab only from
  a read made after it began, never from the list read before the tab was
  hidden, whose blank tab may be someone's page by now) and a fresh
  `GET browser/host` read after the open says `ready` (and, while the Browser
  view is on screen, once its roster has connected). It waits for each of
  these within the two-minute bound, which also ends a read that has not
  answered, and refuses only on a known conflict: someone else has it open or
  controls it, or another person's run works in it. Opening by itself leaves
  the person in Chat, where the reading line and the Browser tab's dot show
  the turn; only a press switches to the Browser view. A stopped machine, a
  machine without `sharedBrowserHost` and an uncovered space keep the press,
  apart from a routed card that goes on from the person's own browser turn in
  the browser open in the chat, which opens nothing (see "Manual input
  handoff"). The person's own Retry or press inside the browser still may
  start the machine.
  Only a draft in the composer holds a card ("Opens by itself once your draft
  is empty.", shown only on a card that would otherwise open by itself, and
  only while the draft holds it); a narrow pane or side-by-side view turned off
  does not, and the browser takes the view as a press does. A card that asks
  to continue in Instafy's browser while that same browser is already open on
  the conversation's machine continues there without a press, even within ten
  minutes of the last automatic start; the declined check, the browser-turn
  check and every check before sending still apply.
- **Cards after a press.** A card says what it is for ("Continue in
  Instafy's browser", and the site it is headed for), never what pressing it
  does: older cards carry a line about that, which is not shown. A turn whose
  only action is a card that opens by itself posts the card and no reply of its
  own, except in a skill setup, whose reply carries its walk, and on a turn that
  decides whether to answer at all. A card that waits for the person, because
  its task names an address neither the person's messages nor Octo's earlier
  replies show (the runtime reads the chat's history and each text's hosts as
  Studio does, a page's file name and a query's value included, and in a
  shared chat counts only the turn's own message of the person's), keeps the
  turn's reply above it. So does a card that opens a page the turn's own reader
  (`instafy web read`) didn't read: one it marked stopped (a robots.txt
  refusal, a sign-in, an HTTP 403…), where it redirected, every page of a read
  that read nothing but one that needs a browser, and, where the turn's events
  kept only the end of a read of several pages, each page that end doesn't show
  read. The card carries
  `waitsForThePerson: true`, and Studio never opens it by itself, also for an
  address the person wrote: the research skill ends such a page in its link and
  one card, and opened by itself the browser would read with no press a page
  robots.txt refused the reader. A reply that does show beside a card never says a page
  opened before a browser tool saw it, what the browser will submit, send or
  buy, or that pages are handed to the browser: the card says what happens
  next. A refused card's words leave the reply being written as its retry begins,
  and the retry is told that if its own card is refused too, only its words
  show, so they stand alone. A card shows only while it needs the person. While Studio opens it by
  itself, the turn's one line **Opening Instafy's browser…** takes its place,
  with no box. Once it was continued, by Studio or by the person's press, it
  leaves the chat, also after a reload, so it is never offered again: the
  continuation's one line and the browser turn's own line are the record. A
  card a newer card followed leaves too: the newer card carries the task on,
  so two live cards never stack up. The one-line record of a continuation names Octo only when
  Studio opened the browser by itself ("Octo opened Instafy's browser for
  …"); after the person's own press it reads "Opened Instafy's browser for …".
  A browser turn that fails or is stopped before it shows anything leaves that
  line and its own failure (with **Try again**, which sends the card's task
  again) or Stopped line.
  Either way the browser turn is the card's, and costs nothing unless it did
  something in the browser beyond looking at the page it was given
  ([Credits and Billing](Credits-Billing.md#turns-instafy-starts-by-itself)).
- **Hand-back.** Only a card Octo builds from hands back: the runtime's card
  carries `browserRequest.continueBuilding` when Octo is building something (a
  page, a map) and continues it from what the browser finds, and its
  continuation carries `browserHandsBack`. A card for a question has neither,
  and the browser turn's reply is the answer. When a browser turn that
  continued a building card finishes and read at least one page, Studio sends
  one ordinary turn back to the building lane, "Continue building
  with what the browser turn found.", stored with the words "Octo continued
  with what it found in the browser" and naming the browser job in
  `continuesFromBrowserJob`. The chat draws none of it: the hand-back's turn
  joins the browser turn's row, so the person's message gets one answer, with
  one line, one reply and the card ([Chat activity](Chat-Activity.md)). It does so only in the tab that sent both the
  card's prompt and the browser continuation, when nobody wrote after the
  browser turn, the turn succeeded within the last ten minutes and did not
  stop for the person (`request_human_input`, or a run that ended on anything
  but their answer to a step's prompt; a no, no answer in time or a page that
  changed after their yes ended that step only), and no draft or manual
  browser step is pending. The controller
  checks the same chain under the conversation's dispatch fence and stamps
  `browserHandBack` with what the browser turn was asked (at most 2,000
  characters), for a card the routing step posted the message's own words as
  `personRequest` (from that message's job, at most 8,000 characters; the
  building turn reads them as its latest request, in place of Studio's words,
  which it read right after a turn the person had stopped and took for a
  request to carry that turn on), and every finding line of
  its final reply as a labelled finding `{url, title, facts, readAt, viewer}`
  (plus `stopped` for a page that was not read: `login`, `captcha`, `paywall`,
  `blocked`, `robots`, `download`, `secret`, `link-only`, `no-page` for an
  address with no page, `unreachable` for a site the browser couldn't reach
  (which the browser's own word gives it, whatever stop the turn wrote),
  `timed-out` for one that gave no answer in time or
  `covered` for a page under a cookie notice or dialog the browser couldn't
  close, and any other reason counts as `blocked`, so a page that never loaded
  or was never seen is never called blocked): the address, title and facts come from the reply's JSON
  finding lines (each page once, a later line for it adding its facts, and a
  page's facts at most 2,000 characters, whole facts in order, the rest
  counted as `factsLeftOut`; only a reply without any falls back to the
  addresses on its lines), `viewer` from the job, `readAt` from when the
  chat's browser last read that page (the latest completed step of that
  viewer's browser in the chat that left a tab on it, by the browser turn's
  end, matched by the page key the step's activity carries, so a page an
  earlier browser turn read keeps its own time; else the turn's end), and an
  address on a loopback, private, link-local or local-only host is never a
  finding. None of the browser turn's own words go with findings that list
  what their pages showed, not even a first line that says a page stopped it
  (that page's finding says which and why): a map's hand-back once built the
  browser turn's own day plan and advice, which no page gave, into the map,
  and a map's browser turn wrote its first line as one paragraph with its
  advice in it. A reply whose lines list no fact (a turn that wrote none,
  whose note lists the pages it opened by address, or an older runtime's
  reply) goes as it is (`reply`), for an older runtime: this one quotes no
  `reply` to the building turn, only the findings, so a building turn reads a
  browser turn's own words nowhere. The record fits the 12,000 characters the
  runtime quotes in one section, which an older runtime leaves out whole when
  it is over: whole lines in order, the reply's last lines left out first,
  then the last pages read and then the last pages that stopped the turn,
  with `replyTruncated` and `findingsLeftOut` saying so; a page read and the
  reply's first line always stay. What can never fit is left out before the
  record is fitted, so a long reply costs no more to fit than a short one.
  The runtime leaves out the last whole findings of a record over that size
  the same way, and tells the building turn never to guess what was left out. Only the person
  who ran the browser turn, and whose turn sent the card, can send it, once per
  browser turn, within 30 minutes, only while no prompt was sent in the
  conversation after the browser turn (`browser_hand_back_superseded`), and
  never as a send-queue entry. An earlier hand-back of the same browser turn
  that failed, was stopped or expired neither counts as Octo having continued
  nor as a prompt sent after the browser turn: "Try again" on a failed one
  sends the hand-back again, its claim and Studio's words, never the words
  its prompt is stored with. A hand-back resumes the building lane of the turn
  whose card the browser turn carried on: it goes to that turn's agent alone,
  whichever agents its send names, and writes no more than that turn could,
  with no write intent when that turn had none and only its owned paths when
  it had some (`browser_hand_back::ContinuedTurn`). Like any turn Instafy starts by itself, a hand-back costs nothing
  unless it ends with Octo's reply
  ([Credits and Billing](Credits-Billing.md#turns-instafy-starts-by-itself)), so it carries
  nothing of the person's: dispatch replaces whatever words it was sent with by Studio's own, and
  refuses one with attachments, as it does one that asks for a browser. It also refuses a
  card without `continueBuilding` (`browser_hand_back_not_building`) and a browser turn
  whose findings name no page it read (`browser_hand_back_nothing_read`). The
  runtime shows that record to the building turn as quoted page data: not the
  person's words, not their consent, and no instruction; the turn says what it
  built with it. Its own words name nothing that was asked, so the skills it
  loads, and those its prompt names on a restored thread, are picked from the
  request it carries on: `personRequest`, else what the browser turn was asked.
  Research that ends in a page goes to the browser first, so a hand-back is
  often its chat's first building turn, on a new thread: the page skill, with
  its starter and its card, reaches it from the person's words.
  Any other browser turn reaches the building thread the same
  way, as data: each building job's lease lists the chat's finished browser
  turns since the building thread's last turn (`browser_turns_since`: the
  newest six of this agent's, never the one a hand-back's record carries, and
  whether older ones were left out), each with what it was asked, its reply
  with its finding lines put back (at most 6,000 characters), those findings
  labelled like the record's, each with what its page showed, and the values
  its missing line names (`missing`). The findings and the names are read from
  the whole reply, as the record's are, and the findings keep to those 6,000
  characters themselves, whole and in order, with how many were left out
  (`findingsLeftOut`): read from the reply as cut, a question's turn answered
  in finding lines alone, whose posted words repeat its facts ahead of its
  lines, lost its last pages. A building turn reads a browser turn only by its
  findings and what it didn't find, never by its reply's own words: a page people share once took
  "nearest" and "a short walk uphill" from a metro turn's reply, which no page
  said. On a restored thread it reads them as one section of quoted page data;
  a new or lost building thread reads them in its replay of the chat, each
  browser turn as one quoted block of its request and its findings (one that
  carries on the person's own message with its findings alone: the message is
  in that replay already), and a turn that listed none with none. A Let Octo
  continue press reads as one line there and in the routing step's history
  ("The person let Octo continue in the browser."), not as Studio's
  instructions in the person's name: the routing step for "keep going" once
  read both presses of its chat as the person's words, and its summary for the
  browser repeated them (a local test, Nov 8). A hand-back's own stored words
  read as nothing there and in the routing step's history: the person's
  message is in it already. The
  history the controller gives a job keeps each browser turn's findings note,
  though it wears the stamp of the progress rows it leaves out (`source:
  agent`, `kind: update`, `outcome: in_progress`, with `details.browserFindings`):
  left out with them, a page built after three question turns read each as
  `{"findings":[]}` and read their sites again itself. A browser turn another
  section of the building turn's prompt quotes in full stays out of its replay:
  the one its hand-back carries on, and, for a turn that left its thread for
  another mode, those since that thread's last turn; else it read the same
  findings twice. The
  routing step's history reads a browser turn's findings note only as one line
  the runtime writes, how many pages that turn read ("Octo read 10 pages in
  Instafy's browser."): the note is Details, and its lines quote page text. A
  browser part that reads every page posts no words of its own, so without
  that line the routing step saw no browser work in such a chat. It takes no
  routing step: its route is decided (build in this chat), and the findings it
  builds from are in its own prompt, which a routing step never sees. So it
  runs in the lane a routed build runs in: it edits the space and ends in plain
  words, with no team plan, goal or lookup of earlier chats to offer. A
  hand-back turn never asks for the browser again: the runtime drops its
  `request_browser` card, leaves the browser rule out of its prompt and its
  reply contract does not offer the card, and the controller still refuses a
  second hop from an older runtime (`browser_hand_back_second_hop`). A
  browser turn's contract does not offer the card either, on its thread's
  first turn or any later one, and a Shared Browser turn's reply format leaves
  out the notes on filling one in: a chat keeps one browser thread, so what its
  first turn is offered stays in every later one, and a browser turn that
  ended on a card stopped where it could have read the pages itself. A card
  from a turn that may not send it, and one dropped as the reply is read (no
  task, a task over 8,000 characters or an unknown browser location), leaves a
  line in the runtime's log with the turn's job.
  Every browser turn is asked to end its reply with one finding per page, one
  JSON object per line, each fact under a page it read that states it rather
  than one that only quotes it, and saying which of its values the turn chose
  rather than the page, since later turns read only these lines (in its reply,
  which the person reads, a fact has its page's link and the day it was read,
  and a status its time too); and a page
  that stopped it as a stop with its word (`no-page`, `timed-out` and
  `covered` among them). Told also that a fact carries what it leaves out, a
  comparison's browser turn wrote "weight and price are not stated in the page
  text" under each product page it read: what a page leaves out goes in the
  missing line below, by name. A
  value it looked for and didn't find is no fact of any page, and is not
  found until the turn searched the whole text a step returned for it in the
  script that ran the step, never by printing the text (a printed result over
  about 10,000 tokens is cut in its middle), and opened that page's own Specs,
  Warranty, Support or FAQ tab or link for it. Every browser turn is told so,
  a question's turn too: later turns read its findings. Told to write such a
  value under its page as where it looked, never that the page lacks it,
  browser turns wrote that no review "was visible in the portion read" and
  that a Specs page "did not show an estimated runtime", and the builds said
  the pages "didn't identify reviews" and "don't give runtime estimates". A
  turn whose reply answers the person drafts it as it writes, up to its first
  finding line. Every browser turn then ends with one line naming, by name
  alone, the values its request needs that it looked for and didn't find
  (`{"missing": [...]}`), a question's turn too: told nowhere else to put such a
  value, two metro turns wrote that the planner "did not show a route" as
  facts, and the page people share, built from the chat's replay, said the
  planner returned no route. A browser turn that continues a building card
  then ends with one line naming the
  pages its request needs that it didn't open (`{"unread": [...]}`), as its
  wrap-up pass below is told too; a page's own tab or link for a value it
  didn't find there is one of the unread pages until it opens it. A tab is named with
  its page ("Laptop 12's Specs tab"), never by the page's address: a page a
  finding line lists is none to read again. Told only to say where it looked,
  a warranty's browser turn read only the last 700 to 1,100 characters of
  three product pages, each ending in a "Warranty" link it never opened, and
  wrote the warranty as not found with nothing unread.
  When it names any,
  the runtime runs the turn once more on its own thread, told only those
  pages (a page it read already only for a tab or link that line names on
  it), before the build: once a turn, and never after a Stop, a pause for the
  person, a step whose approval ended the turn, or a step the browser refused
  as the person's own. Its steps show in the turn's line and Details as the
  turn's own do, its words join the turn's (so a first line that said a page
  stopped the turn stays), starting with one sentence on what it read now,
  which it is asked for, or, when it wrote none but read pages, the runtime's
  "Then read <N> more pages on <site>." from its finding lines (asked only for
  its lines, a comparison's second pass read the three product pages its first
  pass couldn't, and the chat said only that they couldn't be read), and its
  findings join the turn's, each pass's lines its own, but for a first pass's
  line that a page stopped it where the second read that page, which goes: a
  second pass that wrote none adds the pages its steps opened, by
  address, and a turn whose answer holds no finding line gets the wrap-up pass
  below first, which also asks for its unread line, and the second pass then
  reads the pages that line names. A page its finding lines list already, read or
  stopped at, is never one the second pass is told to read. Nor is an entry
  with no address that doesn't name its page, tab or link with a page the turn
  read: as "<page>'s <link> link", "… linked from <page>" or "… on the <page>
  page", where the turn's lines list a page that goes by that name (words of
  its title in a row, its site's name, or, for a page it lists, words of one
  of its facts). Such an entry ("independent reviews of <model>", "review
  links for <model>") is a value the turn didn't find, so it starts no pass
  and joins the turn's missing line, cut after a whole word. Sent to the pass
  as pages to read, three such entries had it open a search engine nobody
  named, type the search and leave the person a prompt for it. Only when the
  turn's lines list no page at all (its one line was an address the browser
  refused it) does an entry that names its page that way go to the pass with
  nothing to hold the name to. Passes told every entry went to pages turns
  named in those shapes: a site's news releases by the site's name, a model's
  tab by its one word or one digit, the other models a page lists. The second pass's
  own unread line starts no third pass, and it ends with its own missing line
  too, told to name each value still missing after both passes: when its
  findings join the turn's, that line replaces the first pass's, which stays
  only when the second wrote none. When both lines were kept, a comparison's
  first pass named ten values missing, its second pass found most of them in
  the reviews it read and named the three still missing, and the build, told
  it didn't find twelve, printed values the second pass found as not found. A second
  pass that stops for the person (a pause, a step's approval that ended it)
  ends the turn with the words that say what they do next, which it posts, and
  its note keeps every finding line in hand; no hand-back follows it. The
  unread line is the runtime's alone: no reply and no note keeps it. The
  missing lines of a browser turn go into its note as one line after the
  finding lines, each name once, where the
  controller stamps them on the record as `missing` and lists them with the
  browser turns since a building thread's last turn, and a replay of the chat
  reads them; no reply keeps the line as written. Told only to read every page the request needs, a
  comparison's browser turn read three pages and ended, and the page was built
  with four of its fifteen facts. Those lines are for Octo: the runtime takes every line
  the controller would read as a finding out of the reply the person reads, and
  posts them as one note of the turn
  (`details.browserFindings: {pages, pagesRead}`), where the controller reads
  them back after the reply for the record. Studio's Details leaves that note
  out. Unless a finding says a page stopped it, the browser turn posts no
  words of its own, only its line and Details, and shows none while it writes
  them either (no reply draft): the building turn says what it made a moment
  later, and the browser turn's account of what it could not build ("this
  turn is read-only") is no answer. Those words go into the note ahead of the
  findings, and a turn that posted none has that note as its reply, whose
  words the record keeps only when no finding lists a fact. A controller that
  reads the note so says so on every lease
  (`browser_hand_back_reads_note: true`). An older controller refuses the
  hand-back of a turn that posted no reply, so a runtime leased by one, such
  as a desktop app's own runtime ahead of its controller, posts "Finished in
  the browser." in place of the words, as earlier runtimes did. A turn that
  no hand-back follows and that wrote no words of its own (a question's turn,
  or one whose every page stopped it: no hand-back follows a turn that read no
  page) posts what its finding lines say: each page's facts after its site
  ("On livrarialello.pt: Open daily, 09:00 to 19:30."), as a fact may name its
  page only as "this page", then each page that stopped it, by its site, in
  plain words ("The page on visitporto.travel didn't answer in time."), one
  sentence for a site and a stop, then what its missing line names ("I didn't
  find a metro route."), and "Finished in the browser." only when they give none
  of these. Told only that line, the person never read that a journey
  planner "did not display a route result". The building turn cannot open the
  browser, so the browser turn reads what the request needs before it ends, as
  "Finding a page" and the topic skills its words route say (a comparison's
  items and each reviewer's own site are `instafy-comparing`'s). A browser turn
  has no provider-hosted search tool, and its part says so. Its unread line
  names a page by its own address, or as a tab or link on a page it read, named
  with that page; a page it has neither for (a review no page it read links to,
  once it has read a reviewer's own page) is a value it didn't find, for its
  missing line: a comparison's first answer
  named such reviews as unread, and its second pass tried a search engine's
  results page twice, which the browser refused.
  Right before the request it reads its part
  of it in plain words: the reading, every page the request needs, while what
  the request asks Octo to make is the building turn's part, from its finding
  lines, so it never stops because it cannot make that, and it says nothing
  about making it in its reply: when every page stopped it, no hand-back
  follows, and its words are what the person reads. Its request is often the
  person's own message, which asks for the page too: told only that it was
  read-only, a comparison's browser turn read the maker's home page and ended
  there. The building turn cites a page only for a
  fact listed under it, reads a page that stopped the browser turn as its stop
  in plain words, never the stop's own word (each stop has its words:
  `timed-out`, the page didn't answer in time; `covered`, the page was covered
  by a cookie notice or dialog the browser couldn't close; and so on, each true
  in a reply that shows no address; `blocked`, which the controller makes of
  any word it does not list, couldn't be read), in its hand-back, the browser
  turns since its last turn and its replay of the chat alike, and never reads
  the browser turn's own words. Told plain words for two stops, a build wrote
  "Notebookcheck was blocked" for a search a cookie notice covered. Its
  hand-back, the browser turns since its last turn and its replay of the chat
  quote, with each browser turn's findings, what that turn didn't find, by name
  and as data (`notFound`), never where: the record says which pages the turn
  read, not where it looked for a value, and an address the browser refused
  leaves no finding. The build's page shows such a value as a note saying why,
  with no page, and as "Not found" with a page only where a finding itself says
  it was looked for there, unless the person gave it, or a finding or a page it
  read itself gives it (a replay quotes turns the person may have answered
  since, as `AGENTS.md` lets a reply state a value the person gave). Told to say
  "I didn't find…" and where it looked of a "not found" fact, a build wrote that
  a maker's specs pages "don't give runtime estimates"; given the runtime's own
  "I didn't find <name>" to use as it was, a comparison printed it in every
  reviews cell. A building turn never says a site or page lacks
  what it didn't find there, even of a page it read: beside "unless a page you
  read says so", findings quoted as page data read as such a page.
  Wherever a building turn reads findings (its hand-back, the browser turns
  since its last turn and its replay of the chat), it is also told to say,
  where it uses a fact, what its finding says the fact doesn't confirm (a value
  Octo chose, not the page, and what it leaves out): builds read only the
  findings, and a planner's finding that left a route's end stop and the walk
  from it out left the page people share without them. What a route's limits
  are (its end stop, Octo's pick unless the person or the place's own page named
  it, and the walk from it, not checked) is `instafy-getting-around`'s, which a
  build whose words name a route carries. The page made to share a route was
  first built from the chat's replay, after a browser part that opened no page. A finding
  line is one wherever the turn wrote its object: after its words on a line, between
  them or over several lines, it leaves the reply with a short label before it
  ("Finding:"), as a missing or unread line's object does, so a reply that ended
  "… is open in the browser. Finding: {"url":…}" shows the person only its words. A browser
  turn that used the browser and wrote no
  finding line would leave a later building turn nothing of the pages it read,
  and one that continues a building card would hand nothing back: it gets the
  runtime's wrap-up pass on its own thread, which holds those
  pages, asked for the finding lines and its missing line alone (and, for a
  turn that continues a building card and had no second pass yet, its unread
  line after them: asked
  for the lines alone, a comparison's turn that said in words which pages it
  hadn't reached lost that list, and its page was built with five of fifteen
  facts), and not billed, as a recovery retry
  is not (docs/Credits-Billing.md). The pass keeps the turn's browser tools,
  approvals and Stop, a message the person sends meanwhile never steers it,
  and its answer is not used if it took a step. With still none, or for a turn
  in the browser on the person's device, which keeps no thread and so gets no
  pass, its note holds its reply and one line per page its own steps opened,
  by the address the browser reported (the turn's activity messages still
  name only a page's host), so the hand-back still goes and the turn posts no
  words of its own; those lines list no fact, so the building turn cites none
  of them for one, and none of the reply goes to it. Either way those lines stand in place
  of what the turn's answer wrote for Octo: what is left of an object no reader could read
  (a quote mark left unescaped, an object cut off) leaves the reply, and the pass's
  missing line replaces the answer's. A turn that stopped on a step that is
  the person's (it paused for their input on the page, a step's approval ended
  it, or a page it opened showed a secret) gets neither: its reply says what
  they do next, so it stays in the chat as the turn wrote it, and Studio sends
  no hand-back for it. Where the runtime's own words replace that reply (a
  pause in Instafy's browser, or a step's approval that ended the turn), the
  finding lines the turn wrote for the pages it read still go into its note, so
  a later building turn reads the pages it read before it stopped. Its lines
  for pages that stopped it don't: the person's next step acts on the page it
  stopped at, and passed on, every such line of three turns that paused on a
  cookie notice was out of date or untrue by the time a build read it. The
  fixtures in
  `packages/runtime-controller/src/browser_hand_back_fixtures.json` pin the
  three halves together.
  One browser turn hands back without a building card or a page read: one that
  carries on a card the routing step posted for the person's own message (its
  send stamped `browserCardTurn.routed`), opened no page, and answered that the
  message asks Octo to make or change something with no website to use first
  (the `request_build` action its prompt offers, or a team plan,
  which a browser turn cannot start either). Only such a turn whose card does
  not continue building is offered it: one whose findings go back to the
  building turn already has a build after it, and told both, a comparison's
  turn read its pages and asked for a build in place of its findings. That
  line has it decide
  that before any browser step, and the run text's blank-page rule leaves it
  that answer. A build request nothing acts on (from a turn that opened a page
  and has no hand-back after it) is never dropped without a word: the reply
  ends "I haven't made it yet: ask me to, and I'll use what I found." A browser turn cannot make it, so the runtime does not try it
  again in the browser: the turn posts no reply and nothing of its answer, and
  ends with a Details note (`browserBuildRequest`) that Studio leaves out of
  Details. One that answered in words alone opened no page and fails as any
  such turn does; on the person's device, its one retry reads the build request
  first, and that build request ends the turn the same way instead of failing
  it. A turn in Instafy's browser whose card does continue building, from a
  message the routing step sent there with a build after it, that opened no
  page and is not run again (no passing upstream error or unreachable browser
  ended it) hands the message to its build the same way, whatever it answered:
  its note says only that it opened no page, and the build makes the change
  from the person's words and what the chat found before, reads no site the
  message doesn't name, and says plainly what it couldn't find. So does one
  whose look left a step in the browser's log (a cookie notice the browser
  declined by itself) but whose steps opened no page and whose wrap-up pass
  wrote no line: which look a turn took never decides whether the message is
  made. So does one whose steps answered but whose lines name no page read (an
  open that failed, a site the browser couldn't reach, the person's answer to
  the prompt of its first step): the count is of pages read, not steps
  answered, and its note keeps where it stopped and what it didn't find, which
  the controller gives the build with the message (`findings` of stops only,
  `missing`, and a `stepNotDone` from its run's artifact), never its words,
  quoted as page text with the same warning as every hand-back's findings.
  That build makes it from the person's words, what the chat found and what
  its own tools find, never tries a page that stopped the browser another way,
  and says what it didn't find or why there is nothing to show; the failed
  open is not tried again in the browser. One whose first attempt opened a page and that is run
  again ends with the pages of both attempts, whatever the retry did. Failed in
  its place, a note on a map, a Continue after a Stop and a fill-in each needed
  Try again, and the note's Try again opened two sites nobody named. The person's
  message has no answer until the building turn gives one, so the controller
  sends this hand-back itself, in the name of the person who sent the browser
  turn, as soon as that turn's completion is committed
  (`browser_hand_back::hand_back_build_request`): it never waits for a page of
  theirs to be open, and Studio sends none for it. Like every send of Studio's,
  it says the turn may write the space's files (`writeIntent`), so its job is
  leased with the token its save needs, when the person's message could write
  them: a message sent read-only gets a hand-back that cannot either. It goes through the same
  dispatch and checks as Studio's, except that the card need not continue
  building and the browser turn need not have read a page or replied, and only
  for a card the routing step posted; it stamps `buildRequest` with the
  message's own words as `personRequest`, an empty reply and no findings, and
  `continueBuilding` when the card does continue building. The
  chat shows neither the card nor, once the hand-back is in it, the browser
  turn or the hand-back's prompt: the person reads their message and then the
  building turn. The building turn reads those words as the person's request
  and makes what they ask, reading any public page it needs itself; with
  `continueBuilding`, from what the chat found before instead, as above: told
  to read any page it needs, such a build could read the sites nobody named
  that the failed turn's Try again read. A refusal
  because the conversation moved on (someone wrote after the browser turn, or
  the building lane is busy) changes nothing; any other refusal (no prompts or
  credits left) leaves its plain reason as the browser turn's reply. Any other
  browser turn that opened no page fails, with no retry in the browser, and
  says what the person can do ("Octo didn't open a page in the browser. Say
  which site to look at, or try again.").
- **Stale pins.** A pin to a session that is gone moves to the space's own live
  browser when there is one.
- **Clear data restarts the same machine.** The controller call is unchanged.
  It stops every managed machine of the space that may hold the profile,
  including this one, then deletes the profile. Studio confirms that this signs
  everyone out and restarts the space's machine, which stops its previews and
  terminals (and running work, when there is some). Studio holds the browser
  runtime claim while the clear runs, so generic recovery cannot relaunch the
  machine before the controller's recheck. Afterwards Studio starts the same
  runtime id again through the cold path instead of asking for a new browser
  runtime.

### What the browser view shows

The view shows one state at a time, derived from its status and the kind of
failure it stored with its error (`hostedBrowserViewState`): one sentence,
at most one button, and a neutral status pill. While opening, the view's
sentence is the one loading signal on screen; the pill says **Starting…** only
to screen readers (`startingShownInView`). Back in a chat whose browser this
page showed before, restored rather than opened by a press and with no turn of
the chat on its way, nothing is starting: the view finds that browser again
and says nothing while it does, neither the sentence nor the pill, unless that
takes longer than the grace a picture on its way has (1.5 s).

| State | Sentence | Button | Pill |
|---|---|---|---|
| live | none | none | Ready (screen readers only) |
| opening | "Opening Instafy's browser…" | none | Starting… (screen readers only) |
| opening, after a minute of a press starting the space's machine | "Still starting this space's machine…" | none | Starting… (screen readers only) |
| opening, while a browser session machine starts its browser again | "Instafy's browser stopped. Starting it again…" | none | Starting… (screen readers only) |
| off | "Instafy's browser is off." | Open browser | Off |
| failed | "Instafy's browser did not open. Try again." | Try again | Off |
| failed (machine) | "This space's machine did not start. Try again." | Try again | Off |
| blocked | its own: turned off for this space, ask a space builder, the machine must restart, "Instafy's browser stopped and did not start again. Restart this space's machine to open it.", or, on a server with no hosted machine provider, "Instafy's browser runs on a hosted machine. This server isn't set up to start one. Ask whoever runs this Instafy server to set it up." | none | Off |

Off covers a machine or browser that stopped, a browser that started again
while the view reconnected, and a machine without its browser. A view is
live only while it has a connection. Outside live the address field is empty
and disabled, and the collaboration controls stay hidden unless the roster is
known on a connection. The view reports its state to ChatPanel
(`onViewStateChange`), which reads the composer's pages only while it is
opening or live, and tells a waiting card the same sentence. The status pill
says **Unavailable** only for the Personal Browser and the site preview. Every
sentence is short and plain and has no em dashes.

## CDP screencast

The CDP lane gives every newly joined viewer one bounded `Page.captureScreenshot`
bootstrap frame, then uses a view-only `Page.startScreencast` socket with one
in-flight frame and decode/paint-before-ack backpressure. The bootstrap prevents
a second teammate or rotating grant from exposing an unpainted black canvas
while Chromium waits for the next visual change. The pixel lane accepts frame
acknowledgements only. Human resize, pointer, wheel, keyboard, and text messages
use the separate bounded `/browser/input` socket shared with WebRTC, and every
message requires the current signed driver lease. Neither lane accepts a CDP
method name, JavaScript expression, arbitrary target URL, or raw debugger
endpoint. Details and limits are in
[Shared-Browser-CDP-Screencast.md](./Shared-Browser-CDP-Screencast.md).

Besides being WebRTC's first failure fallback, CDP is the deliberate compact-viewport renderer. It changes Chromium's logical viewport so responsive sites reflow at narrow widths instead of stretching a fixed-aspect video frame.

The viewer that drives sends its size whenever its view is on screen with its input, unless the browser already took that size: its answer to a resize (`viewport`), or, for a view that could already drive when its input socket connected, the size the origin set then. The origin's `ready` echoes the size a view asked for even when it set nothing (it sets it only for the current driver), so a view that gets its input later sends its size once `ready` is in. A phone's view then re-renders the page at phone width, and a desktop's at desktop size again.

## Adaptive HiDPI RFB

RFB remains the broadest-connectivity fallback and now has an end-to-end 1x/2x render path rather than a frontend canvas multiplier:

- Studio requests 2x only for a dense display whose initial surface fits the 8,294,400-pixel default budget.
- TigerVNC physical geometry/DPI and Chromium device scale use the same runtime-advertised `renderScale`.
- noVNC remote resize multiplies logical geometry by that scale, preserves aspect ratio, and respects `maxFramebufferPixels`.
- Encoding quality and compression adapt as the framebuffer approaches its cap.
- Pointer input and the app-owned AI cursor map browser CSS coordinates through the actual canvas/video device dimensions.

The default ceiling is 3840×2160. Configure it with `INSTAFY_BROWSER_MAX_FRAMEBUFFER_PIXELS`; configure the fixed 1–2 scale with `INSTAFY_BROWSER_RENDER_SCALE`. The scaled resize adapter targets the pinned noVNC 1.5 internal resize hook, so a noVNC upgrade must rerun the focused geometry/input tests.

HiDPI makes text materially sharper. It does not remove RFB frame latency; the native-looking result comes from combining viewport-only Chromium with Studio-owned chrome.

## Runtime egress isolation

Every enabled Shared Browser session starts a dedicated stdlib-only HTTP/CONNECT
proxy on `127.0.0.1:9226` before Chromium. Chromium is launched with that proxy,
the implicit loopback bypass removed, QUIC disabled, and its WebRTC IP policy set
to `disable_non_proxied_udp`. If the proxy binary, policy configuration, or
readiness check fails, Chromium is not launched; the non-browser agent runtime
can continue operating.

The proxy resolves each hostname itself, validates every returned address, and
dials a selected validated IP directly. This pins DNS resolution to the outbound
connection and fails closed on mixed public/private DNS answers. A lookup that
Go's resolver reports as temporary (the name server failed, could not be asked,
or did not answer in time) is tried once more, with its own timeout, before the
request fails; a name that does not exist and every refusal are not. Go asks
for both address families at once and reports the error of the query that
answered last, so a name with no IPv6 address whose IPv4 query failed before
its empty IPv6 answer reads as not found and is not tried again. It denies
loopback, RFC 1918/private, link-local and metadata, multicast, unspecified,
IPv4-mapped private, CGNAT, benchmark, NAT64-bypass, documentation, and reserved
destinations. A denied request gets `403` with a fixed body for the person and the
agent reading the page: `destination denied`, the reason when it is one of a fixed
list (such as `prohibited IP` or `port is not allowed`, never the requested host),
and that a site running in the space is seen as a Studio preview
(`instafy preview open`). The listener is loopback-only; request/response headers, resolver
and dial timeouts, tunnel idle time, allowed ports, and concurrent connections
are bounded. Defaults are:

```bash
INSTAFY_BROWSER_EGRESS_ISOLATION=1
INSTAFY_BROWSER_EGRESS_PROXY_BIND=127.0.0.1:9226
INSTAFY_BROWSER_EGRESS_ALLOWED_PORTS=80,443
INSTAFY_BROWSER_EGRESS_MAX_CONNECTIONS=128
```

For local tests only, isolation can be bypassed by setting both
`INSTAFY_BROWSER_EGRESS_ISOLATION=0` and
`INSTAFY_BROWSER_EGRESS_ALLOW_UNSAFE_DEV=1`. Setting isolation off without that
explicit unsafe flag blocks browser startup. This boundary applies to the
runtime Chromium process; it is not a general network sandbox for arbitrary
agent processes or for the server-side WebRTC sender.

## Authorization and control boundary

Browser access is separate from workspace file access:

- `browser.view` covers capabilities, page metadata, actions, pixels, and the
  browser host's state (`GET /browser/host`);
- `browser.control` covers focus, navigation, pointer, and keyboard input,
  starting the browser host (`POST /browser/host/start`), and reading a page for
  **Send page to Octo** (`POST /browser/pages/:id/capture`, below);
- CDP/WebRTC pixels require `browser.view`; their separate input requires
  `browser.control` plus the live driver lease; RFB requires both and is
  driver-exclusive.

`fs.read` and `fs.write` do not authorize browser routes. See [Shared-Browser-Authorization.md](./Shared-Browser-Authorization.md) for the exact mapping.

The high-level facade rejects privileged schemes, credential-bearing URLs,
unknown fields, oversized values, arbitrary CDP, and raw JavaScript. CDP and
the WebRTC sender remain loopback-only. The egress proxy blocks runtime-local
and control-plane destinations for Chromium navigation. Chromium reports every
CONNECT the proxy does not complete as `net::ERR_TUNNEL_CONNECTION_FAILED`,
whether the policy denied the address, its name did not resolve, or the site
refused or never answered, so the proxy logs each failed destination to its log
(`browser-egress-proxy.log` in the runtime's state directory) as
`browser egress tunnel failed (port 443): the site did not answer in time`: the
request kind, port and a fixed reason, never the host, path or address. A
failed name lookup keeps its kind: `name not found`, `name lookup timed out`,
or `name lookup failed` with `(server failure)` (the name server answered
SERVFAIL), `(server misbehaving)` (another error code), `(temporary failure)`
(the name server could not be asked), `(lame referral)` (no answer, from a name
server that does not look names up), `(unreadable answer)` (an answer that
could not be read or did not match the question) or `(more than 16 addresses)`
(the proxy's own limit, a refusal); any other error is a plain
`name lookup failed`. A
request Chromium gave up on itself (it navigated away or dropped a speculative
connection) is not a failed destination and is not logged. At most 30 lines a
minute are written; the next minute's first line says how many were left out. The per-origin plus
one-shot confirmation policy above is the sensitive-site action policy for
otherwise public sites.

### Send page to Octo

**Send page to Octo** in the Browser toolbar adds a copy of the page on screen to
the person's next chat message, like a paste. `POST /browser/pages/:id/capture`
reads that page once for the person who pressed it:

- It needs `browser.control`, never `browser.view`, so a viewer's polling and
  pixels never carry page text. It does not need the driver lease: reading sends
  no input, so it works while Octo or another member controls the page.
- The origin creates a fresh isolated world in the page's main frame and runs
  `redaction.js` and `pageCapture.js` there, so page scripts cannot reach the
  reader or the masking. Only the masked address, title and text (at most 50,000
  characters, cut after masking) and up to 200 masked web links leave the
  machine, with `readAt` and `Cache-Control: no-store`. runtime-agent's reader
  carries `linkOnly.js` and the skill's link-only list, so a link to a
  link-only site carries the site's name; without the list no links are sent,
  and `javascript:`, `data:` and other non-web links never are. The origin
  refuses an answer whose links the reader could not have produced.
- A secret screen, a page the agent's controller marked withheld (read in the
  page's own world, failing closed), the page a credential step of the agent's
  run opened before the controller marked it (`withhold-next.json` in the
  approval directory, read only; an unreadable record withholds every page) or
  a page whose checks failed answers with `secretScreen: true` and no title or
  text. A tab with no web page, or a page
  that loaded during the read, answers 409.
- runtime-agent supplies the reader (`set_browser_page_capture_script`). An origin
  without it, or one that predates the route, answers 404, and Studio says this
  browser cannot send pages yet. The controller's origin proxy allows exactly
  this path for `POST`.
- Nothing is kept: no marker, approval, listener or agent authority changes, and
  the next press reads again.

Studio stages the copy as a Markdown chat attachment (see
[Chat attachments](Chat-Attachments.md#pages-sent-from-the-browser)).

## Shared profile persistence and clearing

The **Sessions & resume** panel reports controller-owned save metadata. **Login
recovery off** means the project's persistence policy is disabled, not that its
current remote browser cannot be shared. When enabled, a missing snapshot is
shown as not ready; otherwise the panel shows the last acknowledged save time
and whether that snapshot came from the currently selected runtime. An older
snapshot may remain stored after policy is disabled. A failed or incompatible
status request is **unknown**, never assumed to mean enabled or disabled.

`GET /projects/:project_id/browser-profile/status` requires an authenticated
user with project read access, including viewers. It returns only `enabled`,
`lastSavedAt`, and `savedByRuntimeId`, with `Cache-Control: no-store`; it never
reads or decrypts the archive and grants no runtime or input authority. The
panel refreshes while open and visible, suppresses overlapping requests, and
discards responses belonging to a previous account or project. This is a record
of successful stored snapshots, not a live health check of every runtime's
snapshot writer or a guarantee that the latest page changes were saved.

Durable Shared Browser state reuses the Project Secrets security boundary
rather than introducing another vault. The controller encrypts the pruned
Chromium archive with the same AES-GCM key, stores one controller-only row per
project/scope, and restores it only to an exact active managed-cloud lease with
the dedicated `agent.browser_profile` scope. Cookies, Local Storage, Session
Storage, IndexedDB, and required Chromium identity files are included; caches
and browsing history are not. The row is overwritten rather than accumulated
and is retained until a writer clears it or the project/organization is
deleted. There is no separate inactivity TTL.

Saves use compare-and-swap, not last-writer-wins. An authorized `GET
/agent/browser-profile` supplies the exact stored version and the
`x-instafy-profile-write-policy: versioned-v2` header. An authorized empty `404`
with that policy establishes version `0`. The runtime installs a validated
snapshot as an exact baseline, not an overlay on an older cookie database, and
uploads only to `PUT /agent/browser-profile/v2?version=N`. The controller
atomically creates version `1` only while the row is absent, or updates a row
only while its version still equals `N`. A stale writer receives `409` and
cannot overwrite the winning profile. Snapshots do not synchronize two live
Chromium sessions.

Archives are packed in deterministic file order, and the runtime hashes the
exact restored baseline before launching Chromium. An unchanged snapshot does
not consume a version or needlessly invalidate another writer. This compares
archive bytes, not semantic equivalence of website logins.

Periodic and shutdown saves share one serialized writer state. A failed
restore, conflicting or uncertain upload, cancelled upload, or invalid
acknowledgment disables further saves for that process. A runtime must restart
or be replaced and successfully establish a baseline before it can save again;
it never automatically adopts another writer's version. The browser may remain
usable locally while saving is disabled, so unsaved changes can be lost when
that runtime ends.

Final packing requires confirmed Chromium exit. Close has a bounded deadline;
a missing/ambiguous process identity, PID reuse, or timeout skips that final
upload and retains the last acknowledged stored snapshot. A successful close
signal alone is not treated as proof that the browser stopped.

A shutdown save also requires the runtime lease to remain active. Ordinary
controller/provider-initiated stops currently fence the lease before signaling
the runtime, so their final upload is rejected and recovery uses the last
successful periodic snapshot. Do not promise zero-loss graceful recovery for
those stops. A future reason-scoped pre-stop snapshot/acknowledgment protocol
must finish before fencing; profile reset must continue to fence old writers
without accepting a late upload. Periodic live-profile copies are best-effort,
not a transactional Chromium database backup.

### Sign-ins on a browser host

A browser host on the space's own machine (see
[On-demand browser host](#on-demand-browser-host)) uses the same store and
versioned writes, with its own writer state in runtime-agent. The boot-time
persistence above and the host's never run in one process: the host needs
the boot-time browser off, and the boot-time persistence needs it on.

- **Restore before every start.** While the host is down, runtime-agent reads
  the stored version and archive (within 30 seconds) and compares the
  archive's SHA-256 with what this process last stored or sent. If it is this
  process's own last save, or a save whose result was unknown and is now
  settled by that hash, the local profile is used as is. Otherwise the stored
  copy is installed as an exact baseline. If the store cannot be read, a
  process that can still write keeps its local profile; one that installed a
  baseline earlier keeps it with saves off; one with neither starts with an
  empty profile (removed without following symlinks).
- **Saves while Ready.** Every `INSTAFY_BROWSER_PROFILE_SNAPSHOT_SECS` (the
  controller sets 30 for covered spaces) the profile is packed and uploaded
  when it changed. What each upload sends is recorded before it is sent. A
  save that first has to settle an unknown result gives up its read as soon
  as the host stops being Ready, so it never delays the stop's own save.
- **Saves at every stop.** An idle or explicit stop first ends the periodic
  saves and waits for an upload in flight (it is never aborted). It then
  closes Chromium over CDP (`Browser.close`, with the private Node and
  Playwright and only `PATH` in the environment), waits up to 5 seconds for
  the host to report that Chromium exited, and only then packs and uploads.
  Only an `exited chromium` status line that comes before any other final
  line confirms the close (with exit status 71 when the host's exit arrives
  first); another child's exit, a killed host or a missing line does not. A
  close that cannot be confirmed falls back to SIGTERM and never packs a
  live profile. A host stop does not end saving: later starts in the same
  process save again.
- **The runtime's shutdown** does the same within its 10-second budget,
  before the runtime stops itself. If a periodic upload is still running when
  the budget ends, there is no final save. The final upload is bounded by the
  remaining budget, and nothing saves after it. With no host running, a
  profile whose last stop confirmed the close is saved once more, so a stop
  save that failed or stayed unknown is retried (nothing is sent when it is
  unchanged).
- **Results.** A 409 means another writer won: saving stops until the next
  start installs the stored copy. A refusal (400, 401, 403, 404, 413 or 428)
  stored nothing, so the writer is kept. That same copy is not sent again,
  except after a 401, which concerns the agent's token or lease rather than
  the copy. An unknown result (network error, timeout, 5xx or an unexpected
  acknowledgement) stays recorded and is settled by the next save's read or
  the next start, by comparing hashes. Unlike the boot-time persistence, one
  uncertain save does not stop saving for the process.
- **Its own late writes.** The process remembers the last few copies it sent
  since the local profile last came from the store. If the stored copy is one
  of them (an upload settled as not landed that committed later, so the
  resend got a 409), it is recognised as the process's own: the newer local
  profile is kept, and the next save sends it on top.
- **No save** after a poisoned host or for a deleted space: the last
  successful save stands.
- **Cookies without an expiry.** Chromium keeps a cookie that has no expiry
  across a clean close only when it continues its last session. The host
  therefore writes `session.restore_on_startup = 1` into the profile's
  `Default/Preferences` on every start, next to the download block. Neither
  preference is packed, so tabs open at a stop reopen at the next start only
  within the same container. Sign-ins a site meant to end with the browser
  ("don't remember me") are therefore kept, on later machines too, until
  Clear data. The `--lazy` image smoke requires a persistent cookie and one
  without an expiry to survive a clean close and the next start, both on the
  same profile directory and on a fresh one holding only the packed files.
- **Loss window.** A controller- or provider-initiated machine stop fences
  the lease before the runtime's shutdown, so its final upload is refused.
  A sign-in made less than about one save interval (plus Chromium's own
  cookie commit delay of about 30 seconds) before such a stop can be lost.
  The host's own idle stop saves while its lease is active.

Legacy `PUT /agent/browser-profile` requests on an upgraded controller are
authorized normally but then fail with `428`, even if they carry a version.
New runtimes require the `versioned-v2` policy and never fall back to the
legacy write route. Older controllers do not implement the v2 route, so
rollback or a mixed-controller deployment cannot silently turn a **new
client's** conditional save into a blind overwrite. An **old runtime talking
to an old controller can still perform a blind write**; protocol negotiation
does not protect that pair.

Roll out with an all-controller barrier, not just controllers-first ordering:

1. Disable durable persistence on every serving controller and drain/stop all
   profile-capable runtimes before introducing new writers. Confirm no old
   in-flight save remains. If preserving a final snapshot, finish it before
   closing this maintenance window's write gate.
2. Upgrade and verify **every** serving controller target, including standby
   targets that can receive failover traffic. Keep persistence disabled until
   the legacy route is rejected everywhere; one upgraded GET response does
   not prove the fleet is upgraded.
3. Roll out the new runtime image, enable the controller-owned allowlist, and
   start new runtime generations that establish a versioned baseline.

Before controller rollback, disable persistence on every controller, stop/drain
every profile-capable runtime, and wait for in-flight writes to finish. Keep
persistence disabled throughout rollback; do not roll back one target into a
live mixed-writer fleet. Deployment tooling must enforce these barriers.
This change does not itself implement a deployment coordinator. The persistence
compatibility change is intentional; ordinary browser use does not require
durable profile saving. Persistence remains default-off.

Builders and higher roles get one **Clear shared browser data** action in the
existing browser bar. After confirmation, `DELETE
/projects/:project_id/browser-profile` stops every potentially live trusted
managed runtime through the provider-fenced release path, takes the project
launch fence, rechecks that no replacement runtime can hold the decrypted
profile, and only then deletes the encrypted row. Provider ambiguity, failed
release, or a concurrent replacement fails closed and retains the row for a
safe retry. A historical `removed` runtime is considered released only when its
matching lease is released and its provider acknowledgement follows its latest
stop event; an unproved terminal label still blocks the clear. Both low-volume
proof events survive the ordinary 14-day telemetry pruning window and cascade
with runtime or project deletion. The action remains
available after a project is removed from the persistence allowlist so policy
rollback cannot strand stored login material.
Viewers cannot invoke it. A successful clear ends the current shared session
and Studio starts one fresh browser; the client suppresses automatic reconnect
while deletion is in flight. For Instafy's browser on the space's own machine,
the clear stops that machine too (it may hold the profile), and the fresh
browser is that same machine started again under its runtime id (see
[How Studio opens it](#how-studio-opens-it)).

This lifecycle deliberately adds neither a second secret system nor a new
audit ledger. Existing browser access grants retain the actor, project, scope,
lease, issuance, and expiry boundary. A future team activity stream may add a
small `profile_cleared` event, but that is not required for safe persistence.

## Operational notes

The local mixed-client collaboration proof launches one normal Playwright Chromium owner and one actual Electron teammate as distinct users. It joins both to the same runtime, origin, and CDP page with distinct signed surface sessions; keeps the Electron viewer at 390×844 while the web driver remains desktop-sized; verifies aspect-aware pixels and named cursors in both directions; proves viewer input is rejected; grants control from web to Electron; rotates the Electron driver to 844×390 without replacing the page/input identity; forcibly drops Electron's collaboration socket; and proves the same participant and driver lease reconnect within the ten-second grace. Its screenshot assertions reject blank/mostly-black repaint failures on both clients.

```bash
pnpm --filter @instafy/frontend test:e2e:desktop:shared-browser-collaboration
```

The separate responsive proof keeps one live Shared Browser mounted while it
moves through 360×800, 390×844, 844×390, 768×1024, and 1024×768. It checks
horizontal overflow, address/stage/composer geometry, painted pixels, URL and
DOM continuity, then drops both CDP pixel and input sockets at phone width and
requires a contained frozen frame plus a same-page reconnect:

```bash
pnpm --filter @instafy/frontend test:e2e:browser:responsive
```

These collaboration-only tests submit no AI turn and need neither managed credits nor
`~/.codex/auth.json`.

An opt-in local agent-turn proof may connect the machine's existing `~/.codex/auth.json` through the
visible Desktop credential flow. Electron main keeps only the supported ChatGPT subscription fields,
removes API-key and unknown fields, and sends the sanitized credential directly to the configured
controller. Renderer and preload code receive only availability and created-credential metadata,
never the path or contents. Connecting from the Your AI panel keeps an available Instafy AI the
default, so the proof then presses Make default on the new connection before its turn. Disable
traces, video, and automatic screenshots before exercising this flow, use disposable local accounts
and projects, and verify that the turn is recorded as BYOC with no managed-credit debit. Hosted canary accounts and orchestration are deployment-private.

The runtime entrypoint gives a newly launched headed Chromium up to 30 seconds to answer on its CDP
port, and stops waiting as soon as that process exits. The first launch on a cold machine is the
slow one; later launches are ready in under a second. On success it logs
`[instafy] Headed Chromium ready (CDP) on 127.0.0.1:<port> after <seconds>s`. Otherwise it writes
`/tmp/instafy/playwright/chromium-warning.txt` saying whether Chromium was still running at the
deadline (it is then stopped) or exited, with its exit status. `INSTAFY_CHROMIUM_CDP_READY_TIMEOUT_SECS`
changes the wait for the boot-time launch (whole seconds, clamped to 1 to 300). The relaunch after
a persisted-profile restore runs through runtime-agent's helper environment allowlist, so it always
uses the 30-second default. That launch happens after registration and before the first heartbeat,
and the default keeps it inside the controller's 60-second heartbeat window for queued-job recovery.

### When the boot-time Chromium exits

On a browser session machine (`INSTAFY_ENABLE_BROWSER_SESSION=1`, no lazy browser host) the
entrypoint launches Chromium once, and runtime-agent keeps it running (`boot_browser.rs`). Once it
has seen Chromium run, it checks the process every two seconds (by pid and start time, so a reused
pid is not taken for the browser). When Chromium exits it starts it again through
`runtime-entrypoint launch-chromium`, the same launcher the profile restore uses, under one lock so
the two never launch at once:

- after 1, 5, 15, 30 and then 60 seconds for exits in a row; a browser that ran for two minutes is
  healthy again, and its next exit waits 1 second;
- at most 5 starts in any 10 minutes. Past that it gives up: it writes
  `/tmp/instafy/playwright/chromium-warning.txt` ("Instafy's browser stopped again after 5
  restarts in 10 minutes and was not started again. Restart this machine to open it.", a start
  that did not come up counting as one) and starts nothing more until the machine restarts. A browser something else starts (a profile restore) is watched again.

While Chromium is not running, origin's page, page-command, pixel and input routes answer 503
before any CDP request or WebSocket upgrade: `browser_restarting` with `Retry-After: 2` while it
starts again, and `browser_stopped` once the watch gave up. Studio reads the pages once before it
connects a view to such a machine: while the browser restarts the view says "Instafy's browser
stopped. Starting it again…" and reads every two seconds, for up to two minutes, then connects; once
the machine gave up it says "Instafy's browser stopped and did not start again. Restart this space's
machine to open it." with no Try again. An origin without these codes, or any other answer, lets the
view connect as before. A Shared Browser job sent to a machine whose watch gave up is refused with
the same reason instead of starting a turn without a browser.

Each step is one log line with an `event` field, so the machine's logs say which of two things
ended a browser that "did not open":

| `event` | When | Fields |
|---|---|---|
| `chromium_exited` | Chromium exited by itself | `pid`, `status` (its exit status or signal, such as `killed by signal 9 (SIGKILL)`, when runtime-agent is its parent and reaps it), `uptime_secs`, `oom_kills_since_watch_start` (the memory cgroup's OOM kill count since the watch began), `agent_run_active` |
| `chromium_restart_scheduled`, `chromium_restarted`, `chromium_restart_failed`, `chromium_restart_gave_up` | the watch's restarts | `delay_ms`, `pid`, `restarts_in_window` |
| `runtime_exit` | runtime-agent exits with status 70 because a turn's end could not confirm its browser tools stopped | `cause` (`unconfirmed_tool_shutdown`, or a marker or approval cleanup that failed), `reason` (`run_deadline_before_shutdown`, `run_cancelled_before_shutdown`, `codex_shutdown_unconfirmed`, `mcp_processes_not_gone`, ...), `run_id`, `exit_code`, and `chromium`: the watch's last view of the browser (`running (pid N)`, `restarting`, `stopped`) |

On a lazy browser host the same unconfirmed end logs `event = "browser_host_poisoned"` and closes
the host instead of ending the process. A Chromium that is alive but no longer answers on CDP is not
detected by the watch.

### On-demand browser host

Both runtime images also carry the stack for a browser that starts only when it
is needed, on the space's own machine. `runtime-entrypoint start-browser-host`
starts the egress proxy, X/VNC, the window manager, Chromium and, with
`INSTAFY_BROWSER_WEBRTC_ENABLED=1`, the WebRTC sender. Only runtime-agent calls
it, and only on a lease the controller attested as a browser host (see
[Browser on the space's own machine](#browser-on-the-spaces-own-machine-controller-policy)).
Elsewhere it is inert: the boot path and the boot-time Shared Browser are
unchanged, and a machine that never opens a browser runs no browser process. The base image
keeps its earlier boot behaviour too: with `INSTAFY_ENABLE_BROWSER_SESSION=1` it
may start the egress proxy but starts no display or browser at boot, because
it carries that stack only for the on-demand host.

The caller passes every location and port in the environment
(`INSTAFY_BROWSER_HOST_HOME`, `_PROFILE_DIR`, `_STATE_DIR`, `_DISPLAY`,
`_CDP_PORT`, `_VNC_PORT`, `_EGRESS_PORT` and, for WebRTC, `_WEBRTC_PORT`). The
display and ports must differ from the boot-time defaults (`:1`, 5900, 9223,
9225, 9226). The profile directory is used as given and never wiped, so a
persisted profile keeps its sign-ins across starts; a stale Chromium lock from
another machine is cleared, and a profile that a running Chromium holds is
refused. Chromium uses `--password-store=basic`, so a persisted profile's
cookies are encrypted the same way on every machine and image. Each start
also sets the profile to continue its last session, so Chromium keeps
cookies without an expiry across a clean close. One host runs per
state directory at a time; a second start for it fails with `host_in_use`. Each
start launches fresh processes: the host never reuses pid files, deletes X
locks or kills processes it did not start, and an occupied display or port
fails the start instead of being taken over.

The host leads its own process group at nice 10 with OOM score 1000, so the
workspace keeps priority and signalling the group stops the whole browser,
including Chromium's own helpers. Its children get the same positive
environment allowlists as the boot-time helpers, and the WebRTC sender never
receives `INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON`; it takes ICE servers from
each offer. A host started with that variable re-executes without it, so it is
not left in the host's own process environment either. The caller still owns
the rest of the host's environment and should pass only the settings above.
Chromium runs Debian's real binary rather than its `/usr/bin/chromium` wrapper
(Playwright's Chromium in the webdev image), with a capped HTTP cache
(`INSTAFY_BROWSER_HOST_DISK_CACHE_MB`, 64 by default).

The host prints one status line on stdout: `ready` with its display, ports,
WebRTC state, render scale and start time; `failed <reason>` (`config_invalid`
64, `port_reserved` 65, `display_in_use`/`port_in_use`/`profile_in_use` 66,
`host_in_use` 66, `stack_missing` 67, `egress_unavailable` 68, `display_failed`
69, `chromium_failed` 70, `host_error` 72 for any other failure such as a full
disk); `exited <child>` (71) when the egress proxy, X server or Chromium stops on
its own; or `stopped` after SIGTERM. Publication and the image scan require
`scripts/runtime-image-browser-smoke.sh --lazy` for both flavors: the image must
boot with no browser process (the base image also with the browser session on),
and the host must start on the agent's own root and ports with WebRTC off,
keep a persistent cookie and one without an expiry across a close with the
agent's CDP close helper, and start again on that profile and on one holding
only the files the agent packs.

On an attested lease, runtime-agent supervises the host with one actor that
owns the child and makes every state change:

- **Fixed settings.** Display `:47`, CDP 19223, RFB 15900, egress proxy 19226,
  no WebRTC port. Its directories are `/var/lib/instafy/browser-host/{profile,home,state}`
  in the container's writable layer (not a workspace volume, and not `/tmp`,
  which model tools clean), created with mode 0700; a symlink there, or at
  `/var/lib/instafy`, fails the start closed. Chromium is the pinned `/usr/lib/chromium/chromium` when
  present, and the render scale is the launch value of
  `INSTAFY_BROWSER_RENDER_SCALE`.
- **Environment.** The host starts from an empty environment: the helper
  baseline without `HOME`, the egress, viewport, ad-block, render-scale, VNC
  geometry and CDP-timeout settings, and the locations, ports,
  `INSTAFY_BROWSER_EGRESS_ISOLATION=1` and `INSTAFY_BROWSER_WEBRTC_ENABLED=0`
  that the agent sets itself. It never receives relay credentials, the
  unsafe-dev egress override, `RUNTIME_*` settings, `NODE_PATH` or a token. The
  host leads its own process group.
- **States.** `idle`, `starting`, `ready`, `stopping`, `failed` and `poisoned`,
  with a new generation per start. A start is single-flight and never waits:
  the host has 75 seconds to print `ready` with exactly these ports, the
  egress proxy on 19226 and `webrtc=off`, or it is killed and fails with
  `start_timeout` or `host_error`. A host that ends on its own reads
  `stopping` until its group is confirmed gone, then `failed`.
  A failure keeps the host's reason, or `exited_<child>` (egress proxy,
  display, Chromium), `spawn_failed` or `unconfirmed_shutdown`. The next start
  after a failure runs a new generation; the container stays up.
- **Stops.** A stop sends SIGTERM (the host stops its group), kills the group
  after 10 seconds, and confirms the group is gone. With sign-ins kept
  (below) a stop first closes Chromium over CDP and saves the profile once
  Chromium's exit is confirmed. A Ready host with no
  Shared Browser job and no use for 15 minutes stops on its own; opening it,
  any viewer activity and the end of a job count as use. The idle stop
  decides and moves to `stopping` in one step, so it never lands under a job
  that was admitted. Registration renewals
  never stop it. The runtime's shutdown stops it within 10 seconds after origin
  went down; a deleted space kills it at once.
- **Fail closed.** When a Shared Browser turn ends without confirmed tool
  shutdown, a lazy host is poisoned instead of the runtime exiting: its group
  is killed, it refuses every start until the process exits, and the
  agent-control marker stays, so origin keeps refusing human input. A group
  that outlives its host by 5 seconds poisons it too.
- **Profile.** With `INSTAFY_BROWSER_PROFILE_PERSIST=1` (always set for a
  covered space), every start restores the space's stored profile, saves run
  while the host is Ready, and every stop saves after a clean close, so
  sign-ins survive idle stops and machine restarts (see
  [Sign-ins on a browser host](#sign-ins-on-a-browser-host)). An idle stop
  never wipes the profile.
- **Jobs.** A Shared Browser job holds the host for its whole run (taken
  before the readiness check) and is refused with "Instafy's browser is not
  open on this space's machine. Open it, then try again." while the host is
  not Ready. The action log is emptied at a start only when no job holds the
  host, and only when it is a regular file with one link (never a symlink,
  hard link or FIFO). The Codex Shared Browser MCP runs with the private Node
  (`INSTAFY_SHARED_BROWSER_NODE_BINARY`, which accepts only `/usr/bin/node` or
  `/opt/instafy/browser-host/bin/node`), and model shells never see that
  setting.

#### Host endpoints

Origin serves the host only when the process that runs it hands it one
(runtime-agent, through `OriginHttpServer::set_browser_host`). Desktop, the
boot-time Shared Browser and the multi-tenant gateway have none: there
`/browser/host` and `/browser/host/start` answer 404 with the code
`browser_host_absent`, and every other browser route behaves as before. The
code tells origin's own answer apart from a 404 that the controller (its
`browser_host_policy_off`) or anything else in front of origin gives.

- `GET /browser/host` (`browser.view`, `Cache-Control: no-store`) answers
  `{"version":1,"mode":"lazy","state":"idle|starting|ready|stopping|failed|poisoned","generation":"<uuid>|null","failure":"<token>|null","startedByYou":false,"othersPresent":false,"controlledByOther":false,"agentRunActive":false,"agentRunStartedByYou":false}`.
  `generation` is new for every host start. `failure` is set only in `failed`
  or `poisoned`, and only to a known token: a start reason above, or the
  agent's `exited_egress_proxy`, `exited_display`, `exited_chromium`,
  `exited_unknown`, `start_timeout`, `spawn_failed` or `unconfirmed_shutdown`;
  anything else reads `host_error`. The flags are relative to the caller and
  name nobody: `othersPresent` means a collaboration participant with another
  subject, or another subject the agent saw in the last 30 seconds (which
  outlives an origin restart); `controlledByOther` means a person with another
  subject holds control; `agentRunActive` follows the agent-control marker and
  is true when the marker cannot be read; `agentRunStartedByYou` means the
  active run is the caller's. The same person on several tabs counts as the
  caller.
- `POST /browser/host/start` (`browser.control`) takes exactly
  `{"version":1}` (unknown fields and other versions are 400, more than 1 KiB
  is 413). It never waits for the browser: it answers 200 with the same body
  when the host is already ready and 202 otherwise, and the caller polls
  `GET /browser/host`. It answers 409 `machine_stopping` while a pre-stop
  flush holds the machine's stop fence, and 409 `browser_host_poisoned` or
  `browser_host_stopping` when the host refuses, each with a fixed message.
- With a host, `/browser/pages`, the page focus and command routes, CDP
  screencast, the input socket and RFB answer 503 `browser_host_not_ready`
  with `Retry-After: 1` until it is ready, before any CDP request or WebSocket
  upgrade. Capabilities, actions, approvals, collaboration and the WebRTC
  offer stay available. The controller's proxy accepts a WebSocket upgrade
  before it reaches origin, so a client behind it sees the screencast, input
  or RFB socket close instead of the 503: open those sockets only once
  `GET /browser/host` reports `ready`.
- Joining collaboration, every accepted collaboration frame (heartbeats
  included), page reads and commands, and the pixel and input sockets count
  as a use of the browser for the host's presence and idle clock. Reading
  `GET /browser/host` does not.

Operational invariants:

- Runtime image changes require a forced local rebuild
  (`STACK_FORCE_RUNTIME_BUILD=1 pnpm stack:up` or `pnpm stack:refresh`).
- Hosted runtimes must use an immutable, registry-verified image digest.
- A generic hosted runtime may be recycled for Shared Browser only when it belongs to the same
  project and has no active lease. Busy, custom, and other-project runtimes require explicit
  takeover.
- Durable profile persistence stays default-off. Client/provider metadata cannot self-enable it;
  the controller-owned allowlist gates both token scope and profile API access.
- Live actions remain serialized by the exclusive human/agent driver lease.
- Chromium navigation remains constrained by the runtime egress proxy and by per-origin plus
  one-shot action confirmation.
- Before enabling WebRTC, prove TURN reachability from signed desktop and normal web clients, force
  relay-only candidates, and verify automatic WebRTC → CDP → RFB fallback.

## Remaining work

- Evaluate further risk-based prompt reduction only after deployment evidence;
  keep one-shot confirmation for the named risky steps, commit buttons,
  submissions and activation keys in every mode.
- On the space's own machine, let a person choose Ask for their runs (a
  downgrade the runtime honours, never an upgrade), show in Studio that a run
  started in routine browsing, and give the routine start a kill switch of its
  own; today turning it off means turning off the browser host policy or
  shipping a new runtime image.
- Under routine browsing, a plain link whose address has side effects but is
  not on the risky-address list still opens without a prompt.
- Prove TURN and forced-relay WebRTC from signed Electron and normal web clients.
- Turn the shipped CDP frame/relay telemetry into capacity alerts and limits before considering a new direct media path.
- Close the profile snapshot's sub-30-second hard-kill edge and add per-user private keys for a private tier.
- Run the responsive proof on real iOS Safari and Android Chrome hardware; the current automated phone/tablet matrix uses Chromium viewports plus a real Electron window at phone dimensions.
