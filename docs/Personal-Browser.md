# Personal Browser

> **Status: desktop release path, enabled by default.** The Electron app uses an explicit environment value of `0`, `false`, `no`, or `off` only as an emergency kill switch. Packaged builds include a platform-matched, checksum-verified `runtime-agent`; Personal turns use a dedicated bounded MCP server and do not expose the browser capability to shell subprocesses.

Personal Browser is the desktop-only browser identity for one Instafy user on one device. It renders a native Chromium surface inside the Electron app, keeps that user's browser state locally, and gives an explicitly resumed local agent a narrow, confirmed control channel. It complements rather than replaces the remote Shared Browser.

While the active Personal Browser surface owns the native page, global status
notifications use a reserved row above that page. The existing notification queue,
actions, keyboard access and passive copy confirmations move into the row. The
native page stays live and its bounds follow the available space. Long feedback
normally scrolls within 40% of the remaining page area. Short panes allow a 64px
row while reserving 64px for the native page; at least 128px below browser chrome
is needed to fit both with padding. A 44px action and a 64px live page already need
108px before padding; arbitrarily shorter panes cannot expose both completely.
Changing pane size or hiding it preserves the queue and its existing expiration rules.
Dismissing or expiring the last notice collapses the row.
Hiding Personal Browser, switching to Shared, or
replacing its owner returns notifications to their normal floating placement.
Moving the same portal container preserves notice timers and focused controls.

Browser and sharing tools use floating dialogs. Shared Studio modals, including
chat image and text attachment viewers in a split workspace, also cover the native
surface. The renderer reports an optional `occluded` bounds flag while those
dialogs are mounted. Nested modals keep the page covered until the last one leaves;
the fullscreen Personal Browser container itself is exempt so its page stays live. Main hides
the WebContentsView and its input shield without changing the page's dimensions
or logical visibility. On the transition into occlusion, the existing bounds IPC
can return a bounded page preview to the same owner renderer. It rechecks owner
and native-page identity after capture; late, oversized and failed previews are
discarded. The renderer keeps this in-memory image while the menu is open and through the
native bounds-restoration reply, so closing the menu does not uncover the
renderer background first. Owner, tab and URL changes invalidate it. Visibility
changes are reported immediately; resizing remains animation-frame batched.
Sharing remains scoped to the same active owner/page;
switching away still invalidates it. This presentation flag grants no new input,
account or agent authority.

For the user-facing profile choices, cross-project/device login continuity, and
the exact scope of Clear Data, see [Browser profiles](Browser-Profiles.md).

The Personal Browser runtime remains private to its controller-attested owner. Project membership, workspace leases, runtime preference and reconnect logic never grant another user runtime discovery, agent control, shell or job authority. The owner can separately choose **Share tab** to relay one local tab to selected space members, then explicitly approve human control or an independent Explore page. This does not share the runtime or export its browser profile. See [Local browser sharing](Local-Browser-Sharing.md) and [Self-hosted runtime security](Self-Hosted-Runtime-Security.md).

## Product model

| Surface | Renderer and location | Browser identity | Intended availability |
| --- | --- | --- | --- |
| **This device (Personal Browser)** | Electron `WebContentsView` using Electron's bundled Chromium, on the user's computer | Persistent local profile derived from the signed-in Instafy user | Desktop app |
| **Workspace (Shared Browser)** | Headed Chromium in the project cloud runtime, rendered through WebRTC, CDP screencast, or HiDPI RFB | Per-project profile that may be shared by project members | Web, mobile, and desktop; remote persistence has its own default-off policy |
| **Google Chrome integration** | The user's separately installed Chrome | Existing Chrome tabs, profile, extensions, and Chrome Sync state | Not implemented; a future extension bridge would be required |

Personal Browser does **not** embed or take over the installed Google Chrome application. A `WebContentsView` is a native Chromium renderer inside Electron, but it has a separate profile. It does not inherit Chrome tabs, cookies, saved passwords, extensions, or Chrome Sync. Trying to reuse the default Chrome profile would cross a much broader security boundary and is not part of this product.

The machine's `~/.codex/auth.json` is a separate concern: it authorizes the AI
model used for an agent turn. Importing that file makes the turn BYOC; it does
not authenticate the browser, copy Chrome cookies, or alter the Personal
Browser profile. Browser sign-in still happens manually inside the visible
device-local Chromium surface, while the AI credential is handled through the
Instafy connection flow.

That Desktop connection is a main-process security boundary. Electron reads only
`~/.codex/auth.json`, sanitizes it to the ChatGPT subscription token fields,
removes `OPENAI_API_KEY` and unknown fields, and sends it directly to the pinned
controller origin configured by the signed desktop build. Main obtains and validates the top-level Studio
frame's signed-in Supabase session itself; renderer/preload callers cannot choose
a different controller origin or supply a bearer token. Preload and renderer
JavaScript can query only whether a usable default login exists and receive only
sanitized credential metadata after connection; neither the local path nor the
credential contents cross the bridge.

## Architecture

The visible browser and the agent control path are deliberately separate:

```mermaid
flowchart LR
    UI["Studio Browser tab"] -->|"bounds and navigation over IPC"| HOST["Electron PersonalBrowserHost"]
    HOST --> VIEW["sandboxed WebContentsView"]
    VIEW --> PROFILE["persistent per-user device profile"]

    CHAT["Personal Browser chat request"] --> CTRL["Controller dispatch"]
    CTRL -->|"exact runtimeId; no fallback"| RUNTIME["local desktop runtime-agent"]
    RUNTIME -->|"dedicated MCP tools; bearer + project header on 127.0.0.1"| RPC["high-level control server"]
    RPC --> HOST
```

The Studio renderer selects **This device (Personal Browser)**, opens the Electron browser host, and starts a desktop runtime. The controller assigns a fresh UUID in the signed runtime token, and Personal Browser sends then carry `browserTransport: "desktop-personal"` with that exact returned runtime ID. The controller validates that the runtime is self-hosted, recent and dispatchable, carries a controller-attested Personal Browser capability, and is owned by the authenticated user who submitted the request. Ownership is immutable for that runtime ID, and an existing ordinary runtime cannot be converted into a Personal runtime. Final-target validation runs even if a caller omits the transport label; leasing is bound to the signed token runtime ID even when controller strict mode is off. Agent bindings, runtime-spread metadata, reconnect recovery, cleanup sweeps, and hosted-runtime selection cannot retarget a Personal Browser job.

If the exact desktop runtime is unavailable before enqueue, the send fails closed. Dispatch holds a database lock through enqueue so a concurrent stop cannot strand a newly queued job. If it disconnects after enqueue, including an idempotent or dev-offline stop path, the controller fails the Personal Browser job with an explicit disconnect error while preserving the target runtime ID. The run fails with the same error just after that stop commits, in a short write that locks the turn's chat and no runtime, so the stop's own transaction never locks a chat while it holds its runtime; that write also gives back a managed-AI reserve the turn left nothing for. If the write is lost, a step of the 10 s idle sweep fails the run instead, from 60 s to 24 h after the stop. The job must never drift to the Shared Browser or another runtime. The controller also excludes ordinary chat, terminal, and Shared Browser jobs when a Personal Browser runtime requests work, leaving those jobs queued for compatible workers. This applies even to an older job targeting that runtime or carrying spread metadata. The runtime-agent independently rejects Personal Browser metadata when its complete project-matched local capability is absent, and a Personal-capable runtime rejects every ordinary job before heartbeat, secrets, or execution.

Hosted runtimes reach the AI proxy over the private Docker origin
`http://proxy:8789`. A packaged Personal runtime runs on the user's computer,
so Electron instead pins `PROXY_BASE_URL` to the desktop build's trusted
controller HTTPS origin. A reverse proxy routes only the four exact authenticated POST
endpoints (`/v1/responses`, `/v1/chat/completions`, `/v1/audio/speech`, and
`/v1/audio/transcriptions`) to the otherwise-unpublished proxy container; all
other controller paths keep their normal upstream. The proxy validates the
short-lived `aud=proxy` controller token before reading the request body. The
external lane additionally requires UUID project, runtime, run, and BYOC
credential claims; a registration token or credentialless job token cannot use
the controller sidecar's managed platform key. The controller-side proxy also
requires the BYOC credential claim globally, even if a reverse-proxy marker is
missing, and hosted startup should fail closed unless controller-backed
authentication is active. Its health endpoint remains private. This reuses the
controller TLS/network boundary and does not require a public proxy port
or a new infrastructure service.

## Local identity and persistence

Electron creates a persistent session partition named from a SHA-256-derived form of a server-attested local profile key. On every open, Electron main reads the top-level Studio frame's current Supabase session, checks that the JWT subject and visible user agree, and sends that bearer directly to the pinned controller `GET /me/session` endpoint. The controller answers only for an interactive sign-in, a Supabase user session or a controller session token; scoped runtime, origin, Git and job tokens and service credentials get 401 even when their subject is a user id. The caller must supply the matching `controllerAccessToken`; main independently resolves the visible session and rejects a missing or mismatched token. It re-reads the visible session after the round trip and derives the partition key only from the controller's authenticated `userId`; the renderer's UI identity scope cannot select a different authenticated profile or controller authority. A missing, changed, mismatched, or unverifiable session destroys the mounted view and revokes its runtime while retaining the correct user's on-disk profile for a later authenticated reopen. Raw user identity is never used as the partition name. Each hook/open also receives a fresh opaque owner binding. Electron serializes ownership-changing operations and conditionally ignores stale owners, so a late completion from an unmounted renderer cannot close, navigate, resume, or reuse a newer binding. Studio pauses/rebinds the view and rotates the runtime capability when the account, project, or renderer owner changes.

A transient Studio renderer remount uses a separate owner-scoped **release** operation instead of destructive Close. Release synchronously revokes the broker generation, clears the runtime ID and owner, hides the view, and suspends the local runtime. The exact in-memory `WebContentsView` may then be reclaimed by the same user/project identity for up to ten seconds, preserving its URL, history, and live DOM without reloading or persisting a token-bearing URL separately. A different identity closes it immediately; an unreclaimed release expires destructively. Main-renderer navigation or failure uses the same revocation boundary, and queued mutations carry the originating main-frame generation, so neither an in-flight nor a queued request from a reloaded renderer can regain control. Page loads are bounded and cancelled on release; runtime shutdown is also bounded and escalates from `SIGINT` to `SIGTERM` and `SIGKILL` so cleanup cannot wedge future browser work.

This means:

- persistent cookies and site storage remain on that device across app/browser restarts, subject to site expiry, server revocation, and session-specific storage behavior;
- the same signed-in Instafy user gets the same Personal Browser profile on that device;
- a different Instafy user gets a different partition;
- projects do not receive the cookie database or encryption material;
- each project still needs its own live control capability and per-origin approval before its agent can read or act on a page;
- **Clear personal browser data** pauses agent control, navigates to `about:blank`, and clears storage, cache, HTTP authentication state and the profile's teammate activity.

The partition is user-scoped, not project-scoped: a login can therefore follow that user between projects on the same device. The stored profile is never exported to teammates, and every project must still receive an explicit session origin approval before its agent can use the logged-in page. Explicitly approved human tab control and Explore use that same logged-in account on this device; share only with people you trust to use it.

### Teammate activity

When a participant takes tab control, or opens Explore, Desktop marks the profile
and records the host names they visit (at most 20, never paths or page content)
in `personal-browser-teammate-activity.json` in Desktop's userData folder, keyed
by the profile's partition. A file that exists but cannot be read counts as a
mark on every profile; the file keeps that state when it is rewritten, until
each profile is forgotten or cleared. While a profile is marked, a routine run asks per site
again on every site except the card's hosts the owner allowed in the start
dialog, because a teammate may have signed in to accounts in it and single
sign-on can carry that to other sites. The routine start dialog names the
teammate's sites and offers **Forget teammate activity**; Clear data removes the
mark too. A teammate cannot approve anything on the owner's device, so the owner
is always the one asked. Ask mode is unchanged.

This is normal local Electron/Chromium profile storage. Do not describe it as zero-knowledge storage or as importing Chrome's protected profile. Page text returned by a snapshot, and task-relevant content derived from it, can still be sent to the configured AI provider during an agent turn even though cookies remain local.

## User authorization and safety

Personal Browser is gated at several layers.

### Feature and control gates

- **This device** checks the agent your message will reach, including an explicit
  @mention. Built-in Instafy AI runs on hosted machines. If the agent needs
  personal AI, choose **Connect your AI** in the browser bar. Adding a local
  Codex login stores a copy on the Instafy server. You can also use a separate
  browser sign-in. If you have a saved connection, go straight to **Choose AI**.
- Review the connection and choose **Use for Octo** (or the named agent).
  This choice applies to that agent across chats. Your account default stays
  unchanged. You can cancel either step and keep browsing manually.
  Connecting an AI never sends your draft or resumes control.
- **Ready** requires a ready browser and agent control. An agent known to need
  an AI connection gets setup instructions instead, even if the device runtime
  is already online. A blocked send keeps your draft in the composer.
- The desktop feature is enabled by default. `INSTAFY_DESKTOP_PERSONAL_BROWSER=0` (or `false`, `no`, or `off`) is an emergency installation-level kill switch.
- Opening the browser leaves `agentControlEnabled` false. Choose **Resume** to give
  Octo control or **Yes, guide me** for a [guided plugin setup](#manual-steps-and-continuation).
- While control is resumed, Electron places a transparent native `WebContentsView` input shield above the Personal page. Pointer, wheel, drag, context-menu, and keyboard input cannot race agent mutations, and the browser bar's human navigation controls are disabled in both Studio and Electron main. A thin violet line marks the top of the page while someone else has control. It is one pixel high while the AI is idle and two while the AI is working or another person has control. Under AI control, clicking the shield opens a **Take over** dialog; canceling keeps agent control. Under participant control, it opens **Take back control**; the existing toolbar identifies the person, and taking back leaves them watching. Following viewers see the same edge cue without losing local pan/zoom; it disappears for their own control or independent browsing. The same dialog is available from the toolbar control icon. Escape synchronously revokes the broker and then suspends the Personal runtime. Pause removes the shield and returns focus to the page only after already-dispatched native operations settle.
- Pause synchronously revokes the broker binding before waiting on navigation or runtime shutdown, then stops the Personal Browser runtime and invalidates in-flight work. Resume creates a fresh broker token; every restarted/started Personal runtime receives a fresh runtime ID. A request that races revocation fails with `401 stale_token`; a paused but still-current operation is rejected with `423 agent_control_paused`.
- Closing the Personal Browser, changing project/account/renderer identity, clearing its binding, or stopping the app invalidates the live capability.
- The frontend owner lease is also conversation-scoped. Changing conversations
  revokes control and clears manual-input guidance before the next owner can
  reclaim the same page/profile. This does not erase cookies or copy them into a
  conversation; it prevents a previous conversation's handoff from continuing in
  the new one.

### Mac computer use

On macOS, Desktop can let an agent press selected buttons in **Instafy** or work
in one open window of TextEdit, Calculator, Preview, Stickies, Freeform or Dictionary.
Select **Browser → This device**. If prompted,
[connect your AI](#feature-and-control-gates), then choose **Resume**.
Wait for agent control to start and stop tab sharing first.
Choose **Instafy → Use a Mac App…** or open Browser settings and choose **Use a Mac app…**.
You have one minute to select an app and a separate minute to review the window.

**Control Instafy itself**

Choose **Instafy**, check that the window says **Studio**, then choose
**Allow for 5 Minutes**. You can leave macOS Accessibility off. With the sidebar
open, send “Collapse the sidebar in Instafy and tell me which sidebar button
you see now” to Octo in **This device**. In split view, target **Browser**.
Review **Collapse sidebar** and choose **Allow Once**. Octo can then see
**Expand sidebar**. Reopening it needs another approval.

Studio reports only visible, enabled buttons with the following accessible names.
Which buttons appear depends on the current layout.

- **Collapse sidebar** or **Expand sidebar**
- **Show side by side** or **Show one view**
- **Expand browser** or **Exit expanded browser**
- **Jump to latest**, including the **New messages** and **Reply in progress** variants
- **Open composer actions** (opens the menu only)

The Studio snapshot excludes chat text, drafts, the actual window title, embedded
pages and other windows. The agent cannot type, send messages, change account
settings or approve requests through these controls. The isolated preload checks
the same button and its label again after approval. If the button moved behind
another control, changed state or was replaced, the agent needs a fresh snapshot.
Reloading Studio or navigating away ends access.

**First use and permission recovery for other Mac apps**

Open the document or window before choosing the app. These apps require macOS
Accessibility. If access is already on, Instafy goes straight to window review.
Installing Instafy and using the browser don't trigger this setup. You can leave
Screen Recording, System Audio, Camera and Microphone off for all Mac computer use.

1. If setup appears, choose **Request Access**. Follow the macOS prompt or click
   **Open Settings** to go to **Privacy & Security → Accessibility**. Turn on
   **Instafy**. If it’s missing, click **+** and select Instafy in Applications.
2. Return to Instafy. It checks access automatically. **Test computer use** repeats
   the check using only Instafy itself. The test reads no document and changes nothing.
3. Check the app and window title before choosing **Allow for 5 Minutes**.
   Send your Mac task to the browser on this device. In split view, target Browser.

If you decline or leave access off, no window is shared. You can retry in the
same dialog or choose **Cancel** and continue browsing. Setup expires after five
minutes. If it expires, choose **Use a Mac App…** again. The macOS switch stays
on until you turn it off in Settings. It never replaces approval for a window.

Only share a window whose contents you are comfortable sending to the AI. Text and
control descriptions can appear in the space. The helper filters secure fields and
likely credentials, but cannot recognize every kind of private information.

**Approvals and stopping access for either choice**

For up to five minutes, any agent you send a task to on the current Personal Browser
connection can see the approved Studio buttons or the selected app's window contents.
The native dialog shows each proposed action and any replacement text. **Allow Once**
approves just that action. **Stop** ends the grant. If you don't answer within
30 seconds or the five-minute grant expires first, Instafy skips the pending action
and window access ends. Instafy explains what expired and how to start again.
Dismissing that message never grants access. Routine browsing never approves a Mac action.

**Stop Mac Access** in the menu bar or **Stop** in the browser pane returns the connection
to page tools for the next turn. Pausing agent control also revokes the connection.
Changing owner or runtime, hiding the browser pane, starting a tab share, minimizing
Studio, locking the screen or putting the Mac to sleep ends the grant.

During the grant the broker offers only `mac_snapshot` and `mac_act`. It refuses the
page routes. Each action needs a fresh snapshot ID and index. For Instafy, the
approved Studio window's main frame supplies button identifiers. Desktop maps them
to fixed `AXButton` labels and accepts only `press`.

For other apps, a Swift helper uses the macOS Accessibility API for a single running
system app and holds the approved window and control references in memory. It captures
no screen images and sends no global key or pointer events. A snapshot lists up to
128 accessible controls. A control may support pressing, changing a numeric value,
scrolling or replacing an entire editable field. Text longer than 512 UTF-16 units is
withheld and cannot be replaced. The helper checks the window, document and control
again before acting. No renderer method accepts app IDs, text, controls or commands
for the helper. The renderer can only request the chooser or stop access.

Run `pnpm --filter @instafy/desktop-app smoke:mac:studio` on macOS to check Studio
controls in an isolated Electron window. See the [Mac smoke tests](../packages/desktop-app/README.md#mac-computer-use)
for setup and TextEdit checks.

### Origin approval

In Ask mode, the first agent navigation to, or interaction with, an HTTP(S) origin shows a native Electron confirmation. The positive choice is **Allow for this session**. Approval is held in memory for the current project/browser session and is cleared when the browser closes, its identity changes, or browser data is cleared.

The user can navigate manually without granting agent access. Cross-origin agent navigation and link activation require approval for the destination origin, unless routine browsing was explicitly granted as described below. A routine run shows no site prompt, unless its profile is marked by teammate activity.

### Routine browsing and stricter approval

The setting is available in Browser settings before Resume and also applies to Chat's
**Open browser and continue** handoff. Until the person chooses, Studio defaults to
routine only on a Desktop that reports `approvalPolicyVersion: 2`, where routine is the
owner tier and the checkbox reads **Let Octo browse and read without asking for each
site**; on an older Desktop it defaults to Ask, and the checkbox keeps the label
**Allow routine browsing without asking each time**. An explicit choice is kept on either.
When Studio opens this browser by itself for Octo's card, it asks for routine only from a
policy version 2 Desktop and only when the person has not chosen Ask; otherwise it uses
Ask, so an automatic start never requests the earlier routine below. A card start passes
the card's hosts (at most three) as `knownHosts` to a policy version 2 Desktop in routine;
an older Desktop ignores the field and never receives it. Only a person on their own AI
connection gets that automatic start: with Instafy AI, a card resolves to Instafy's
browser instead, because dispatch refuses a turn on this device's runtime, and that card
waits for a press unless Studio may open Instafy's browser on the conversation's own
machine by itself (see [Browser Profiles](Browser-Profiles.md)). Existing active control
keeps its approval mode. Older Desktop hosts without routine-mode support use Ask mode.

When the browser turn that continued a card Octo builds from finishes and read a page,
Studio hands its findings back to the building lane once, as quoted page data and never as
the person's words or consent;
it waits while a manual step is pending here, and a turn that stopped for one is not handed
back (see "Hand-back" in [Shared Browser](Shared-Browser.md)).

Desktop reports `approvalPolicyVersion: 2` in its status. On such a host
"routine" is the owner's tier, the same for a press, Resume, **Let Octo continue**
and a start Studio makes by itself. Electron shows one native confirmation per
run. **Cancel** keeps the browser under your control with Resume available.
**Ask me each step** starts the run in Ask mode, and **Allow** starts routine. When Studio passes the card's
hosts as `knownHosts` (at most three valid host names; others are dropped), the
dialog lists them.

Routine shows no per-site prompt, including for an address the agent types
itself, unless the profile is marked by teammate activity (see above). What it
does:

- **Free, never prompted:** reading (snapshot and status, always redacted),
  scrolling, following a plain link (the clicked element is the link itself,
  an `http(s)` address that is not a same-page anchor, a download or a risky
  address, not a link that declares a request or script such as `data-method`,
  `data-turbo-method`, `hx-post` or `onclick`, not an entry in a credential row
  or dialog, and not labelled with a purchase, transfer, delete, cancel,
  sign-out, sharing, key, download or message word), tabs, `<summary>`,
  menu and popup openers, menu and section toggles (a control naming the
  region it controls with `aria-controls`, a `data-bs-toggle` collapse,
  dropdown, offcanvas or sidebar toggle, a whole name such as "Menü
  ein-/ausklappen" or "Toggle menu", or an unnamed hamburger icon; judged by
  the control's own names, never by the label of its form's submit button),
  neutral menu, tree, tab and navigation items, page
  numbers, privacy-preserving cookie dismissals (Reject all, Necessary only,
  Close, Alle ablehnen, Nur notwendige, Schließen; a bare Decline or Ablehnen
  asks), clicking into a field, typing
  into a search field, submitting a search that uses GET to the same site or no
  form, and Tab, Escape, PageUp, PageDown, Home, End and arrow keys outside
  value controls.
- **Asks ("Allow once"), titled by category:** every other click (buttons,
  icon-only and script-driven controls, checkboxes, selects, rows), every other
  submit including every POST form, Enter on a field that is not proven to be
  search, arrow keys on sliders and option lists, Backspace and Delete outside
  a field, and risky addresses.
  Typing outside search asks once per form on the page, or once per field
  outside forms; Space, Backspace and Delete in a field, and arrow keys in an
  editable combobox, share that approval. `type` with `submit` asks once to
  fill in and submit, and that dialog shows the exact text (up to 300
  characters) the agent will type; the submission asks again only when typing
  changed what kind of step it is or where the form goes.
- **Risky addresses** are judged by the address: sign-out and unsubscribe,
  an action word next to an id or token (delete, remove, cancel, confirm,
  approve, accept, join, forward, verify, activate, reset, revoke, unlink,
  löschen, stornieren, kündigen), invite, magic and reset links with a long
  random token, export and download paths, and file extensions such as csv,
  xlsx, json, pdf, zip, ofx, qif, mt940, camt and DATEV. Search terms never
  count. The check runs on the agent's `navigate`, on links, and on navigations
  the page starts and redirects, in both modes. The address an approved step
  opens, with the same query, is not asked about again before the next page
  loads; a redirect to another risky address is held until the person allows
  it. When the person denies a navigation the page started, the agent's next
  operation fails once with `navigation_denied`.
- **Refused in every mode:** see the step categories below.

Denials are final for that step: `activation_denied`, `typing_denied`,
`form_submission_denied`, `navigation_denied` and `origin_not_approved`.
If the first browser action is denied, the runtime keeps the agent's answer
and skips automatic retries. This also applies if a later step is denied.
A new user request can ask for approval again.

**Form steps are judged by what the browser submits.** The page bridge runs the
shared form rules (`@instafy/browser-action-policy/formSubmission`, the same
ones the Shared Browser runs) and reports the submission a step makes: a submit
button's `formaction`, `formmethod`, `formenctype` and `formtarget` over the
form's own, Enter through the form's default button (a disabled one blocks it;
Enter in a checkbox, radio, date field or select clicks the first enabled
submit button, as Chromium does), a click followed up its event path to the
submit button it reaches (a label of one, or anything inside one that passes
the click on, through slots and however deep), addresses resolved against
`<base href>` (an action of only spaces is the page itself), an empty target
taking the `<base target>`, and `method="dialog"`, which sends nothing. The
step rules, the link-only and private-address checks, the site prompt and the
dialog all use that submission:

- A form sent to another site is held to the rules of a link to it before
  anything asks, and in Ask mode that site is allowed in this tab first; the
  dialog then says where the form goes ("The form is sent to shop.example,
  another site.").
- A same-site GET search is free only when its submission is a known GET of
  the page's own site in the same tab, to an address that is not risky.
- A form step whose submission opens another window is refused before any
  dialog with `new_window_blocked`; the tab's window-open handler denies any
  window a page opens by itself.
- A field or select inside a submit button submits through that button when
  clicked and through the default button on Enter, which can go elsewhere: its
  form steps are refused before any dialog with `form_submission_unclear`.
- The page's keydown handlers run before the bridge's Enter or Space does
  anything. When they move the submission the step was judged by (another
  default button, a new `formaction`, `formmethod` or `formtarget`), the key
  stops there and nothing is sent; the step fails as a changed target.
- The bridge's own Enter performs implicit submission as the browser does: it
  clicks the default button, or submits a form without one from its only text
  field, and sends nothing when that is blocked. It no longer calls
  `form.requestSubmit()`, which skips the default button and its overrides.
- After typing with `submit`, the submission the form now makes is checked
  again before Enter, and asks again when it goes elsewhere.

`packages/browser-action-policy/formSubmissionCases.json` is one table of form
steps both browsers run; the Electron smoke takes each through the built page
bridge in real Chromium and checks the request it sends.

On a Desktop host without policy version 2, routine keeps its older meaning: Electron requires one native confirmation before enabling routine mode. It permits
ordinary navigation, searches, clicks, non-sensitive field filling and form
submissions, including Enter/Space activation, across sites in the
current project/browser control session without repeated site/action prompts.
Recognized consequential controls and URLs still ask; secret-entry blocks and
fresh-target validation remain.

Pause, Escape, closing, clearing data, or changing the user/project/renderer
revokes this grant. A later Resume shows the start confirmation again; no
permission is saved to the browser profile or shared with teammates.

Uncheck the setting to use **Ask** mode. It keeps the per-site prompt, and every
agent activation of a button, link, submit-like input, or form submission shows a
native **Allow once** confirmation, independent of its label. Explicit
same-origin URL navigation is also confirmed after that origin has already been
approved, and typing outside search asks once per form as in routine, so Ask is
never freer than routine. Form ownership is part of the fresh-target check in
either mode, so a changed association requires a new observation.

A desktop host without `approvalPolicyVersion` used an earlier routine that
also clicked ordinary controls and submitted non-sensitive forms without asking;
Studio requests routine from such a host only on the person's explicit choice.

A website can still attach side effects to a free control, such as a link or
menu item with a click handler, or a GET address that is not on the risky list.
Keep Ask mode when every activation needs human review.

The text-based high-impact classifier remains defense in depth for custom controls and activation keys, not a proof that every consequential control is detected. Keep adversarial coverage against real applications and conservative classifier updates in the release loop.

### Step categories and refusals

Electron main classifies every agent click, typing step, submission and key
press before it runs (`actionPolicy.js` in the private workspace package
`@instafy/browser-action-policy`, shared with the hosted Shared Browser; the
redaction rules live in `redaction.js` beside it). The classifier works on
the element's structure: tag, role, whether the target is the link itself,
the link's address and `download` attribute, the owning form's method, action,
password field, editable-field count and submit labels, and the enclosing page
area (dialog, search, navigation, menu, tree, tab list or pagination). An
element is in a credential context when the nearest heading before it, its
dialog title, its table column header or its row names a credential. Label
words in English and German only add risk, and so do the words that buy, pay,
order, send, delete, cancel, confirm and save in French, Spanish, Italian,
Portuguese and Dutch ("Comprar", "Finalizar compra", "Eliminar conta", "Je
valide ma commande"); verbs match whole words and credential nouns also match
inside compounds such as Zugangsschlüssel. A word that is also a headline's
verb or an English word ("elimina", "paga", "acquista", "commander", "payer")
counts only where a button puts its verb, first in one of the control's names
or right after an "and" ("Elimina account", "Paga ora", "Sì, elimina",
"Prenota e paga", "Payer 49,90 €"), so a news link "Governo elimina
portagens" or "Commander of the Order of the British Empire" stays
navigation; Dutch "verzenden" counts last ("Bericht verzenden"), so
"Verzenden en retourneren" does too.
Bookkeeping compounds such as Buchungsschlüssel or Steuerschlüssel are not
credential words.

**Refused in every mode, with no dialog.** The agent receives a 403 and must stop
and tell the person:

- `step_refused_secret`: a reveal, show, view or copy control (including
  Anzeigen, Einblenden, Kopieren and eye or copy icons) in a credential context,
  next to masked text in its row or a small container, or labelled with a
  credential word. A link to another page counts only when its own label names
  a credential, so "View invoice" beside a masked card number stays a link.
  Masked card or account numbers that end in visible digits (`•••• 4242`) are
  not masked secrets;
- `step_refused_sign_in`: a sign-in form's submit, a "Log in" or "Anmelden"
  button inside a form with a password field, a "Continue with …", "Sign in
  with …" or "Mit … anmelden" control naming an identity provider (Google,
  Apple, Microsoft, SSO, passkey, ID Austria and similar), and typing the
  account identifier: an email field, a field marked as the username, or the
  text field right before the password in a form with a password field, and a
  username field of an email-first sign-in. Other fields of a sign-up form,
  header sign-in buttons and plain links to a sign-in page stay allowed, so the
  agent can reach the sign-in page and hand it over;
- `step_refused_upload`: file inputs.

Password, code and payment fields stay blocked as before.

**Category titles.** When a step asks, the native dialog title names its
category: purchase or payment, money transfer, send a message, sharing or access
change, key or password change, download or export, delete/cancel/sign out,
"May show a secret" (a row or entry in a credential context), or "Change
something" by default. When a control's accessible name and visible text differ,
the dialog shows both. The visible text is what the control draws: its rendered
text, or for an icon-only control its text without an svg's metadata or title
(the shared `controlNameRulesInPage` rules the Shared Browser runs too), and text
that is only a media type ("image/svg+xml") never names a control or a tab. After a key or password step, or a step that may show a
secret, the page stays withheld from the agent until a new page loads, and so
does the page that step opens. Withholding starts before the step runs, so a
pause or rotation after the click cannot leave the page readable. It is kept
per document: a single-page app stays withheld across its own route changes
until a real page load or an agent `navigate`.

**Ask mode** also asks for selects, checkboxes, switches, menu items, focusable
and script-driven controls unless they are structurally free (tabs, `<summary>`, menu openers,
neutral menu or navigation items, page numbers and privacy-preserving cookie
dismissals), and asks for Enter on any editable field that is not a search
field, because a chat box can send on keydown without a form. Routine frees
only the structurally free steps listed above.

Snapshots include `<summary>`, menu, tree, tab, switch, checkbox, radio and
option roles, `aria-expanded`/`aria-haspopup` openers and elements with an
`onclick` handler, so script-driven menus are addressable. The security
fingerprint gains only structural fields; whether a menu is open and heading
text stay out of it, so opening a menu does not cancel a pending approval.

The case table in `packages/desktop-app/test/fixtures/risky-steps/cases.json`
and the fixture pages beside it (English and German, and a shop page in each of
French, Spanish, Italian, Portuguese and Dutch in `shops/`) hold synthetic
values only; the canary key is assembled by script at run time.

### Sensitive input is hard-blocked

Agent typing into the following classes of fields is rejected, even after origin approval:

- passwords, passcodes, PINs, and password-manager fields;
- one-time codes, OTP, 2FA/MFA, and verification/security codes (a field marked
  `autocomplete="one-time-code"` with a sign of a code, or the only field of its
  form, as the Shared Browser judges it: the mark alone is put on a planner's
  stops too, and those are typed into);
- card numbers, CVV/CVC, expiration values, cardholder fields, and payment-like fields.

Detection checks input type, autocomplete tokens, accessible labels, names, placeholders, IDs, and related descriptors before and after focus. The user may Pause (or press Escape) and complete these steps manually in the visible browser; the agent cannot type them through the RPC.

### Secrets are masked before the agent sees a page

Every page observation the agent receives is redacted in Electron main before it
leaves Desktop, in Ask and routine mode and on every site. This covers the
snapshot's address, title, visible text and control names, the `status` address,
title and load error, and Desktop's own log messages.

- **Known key formats** are masked in place as `[redacted secret]`: provider API
  keys and tokens (OpenAI- and Anthropic-style `sk-` keys, payment `sk_`/`rk_`
  keys, webhook secrets, GitHub, GitLab, Slack, AWS, Google, npm, Hugging Face,
  Shopify, Notion and SendGrid tokens), JWTs, PEM private keys and `Bearer`
  values.
- **Unknown formats:** a value of 20 or more characters that mixes letters and
  digits and looks random is masked anywhere on a credential page, and elsewhere
  within about 120 characters of a word such as key, token, secret, Schlüssel,
  Zugangsdaten or Client Secret. UUIDs and 32/40/64-character hex values are
  masked on a credential page or within about 32 characters of such a word,
  unless they are labelled as an id or commit ("Token id …").
- **Codes:** six to eight digits, or two groups of three or four, right after a
  code word such as code, PIN, TAN, OTP or Bestätigungscode are masked. The
  groups may sit apart by a space, or by one line break or tab, as a page's
  text reads a code drawn in boxes or cells of its own. Words that only
  contain "code", such as Postcode or Steuercode, do not count.
- **Addresses** stay navigable. Fragments and ordinary paths are kept; a query
  value on a key such as `token`, `code`, `key` or `state` is masked only when it
  is long and random, and a path segment only after an action word such as
  reset, invite, magic or verify.

**Secret screens.** The page computes four yes/no answers inside its isolated
world and never returns the values it tested: whether a heading, dialog title,
label or table header names a credential; whether a read-only field holds a
key-like value; whether a code block holds one; and whether masked text such as
`••••` sits next to a reveal or copy control. Open shadow roots are searched too.
A page is a secret screen when a read-only field holds a key, masked text sits
next to a reveal or copy control, or a credential context shows a key-like value
in text or a code block. The snapshot then carries `secretScreen: true`, an
empty `text` and a fixed message, while the masked control names stay so the
agent can tell the person which control shows the value. Pages that only show
example keys, such as documentation, are masked in place instead. On a withheld
page every random-looking value, UUID or hex run in a control name is masked as
well, because a control such as a click-to-copy chip can be named by the value
itself.

A secret screen stays withheld until a new page loads, even after the value is
hidden again. This also covers a dialog that shows a value without changing the
address. If redaction fails or the page's answers are missing, the page is
withheld and its control names are dropped.

Redaction is a heuristic. It can miss a value in an unknown format with no
credential word nearby, a value split across elements, or text in an image.
Native dialogs, which only the person sees, keep the unmasked labels.

### Renderer restrictions

The `WebContentsView` uses context isolation, sandboxing, no Node.js integration, normal web security, disabled DevTools, no `<webview>` attachment, denied popups, and no insecure mixed-content override. The Personal Browser session denies permission requests and downloads.

## Agent control protocol

The Electron main process starts an HTTP server on an ephemeral `127.0.0.1` port and binds it to one project. It creates a random 32-byte session bearer capability. Requests are accepted only when all of the following match:

- loopback `Host` header and the server's exact port;
- no browser `Origin` header;
- constant-time bearer-token comparison;
- `X-Instafy-Project-Id` equal to the active binding;
- one of the fixed high-level routes below.

Every broker binding has a monotonically increasing generation. The server revalidates that generation after reading a request body, immediately before operation dispatch, and before returning success. Pause, identity changes, data clearing, and close rotate the generation so a slow request authenticated under an older profile cannot act on the next one. Separately, Electron main owner-validates and serializes open, navigation, Pause/Resume, clear, close, and Personal runtime start operations.

Snapshot targets carry a renderer-local element identity plus a canonical security fingerprint covering role, type, labels, destination, form context, and sensitive-input metadata. Click, type, and press pass that expected pair into the same isolated renderer script that performs the mutation. The script re-resolves the snapshot index and rejects an identity or fingerprint mismatch before dispatching a click, changing a value, or emitting a key event; type and press recheck again after focus. There is no main-process “inspect now, send native input later” gap, so DOM reordering or focus handlers cannot retarget an approved action.

The desktop launcher strips ambient values for these names, then passes the active capability through explicit protected runtime options:

- `INSTAFY_PERSONAL_BROWSER_CONTROL_URL`
- `INSTAFY_PERSONAL_BROWSER_CONTROL_TOKEN`
- `INSTAFY_PERSONAL_BROWSER_PROJECT_ID`
- `INSTAFY_RUNTIME_AGENT_BIN`

Every job, including a Personal job, strips these values from the Codex shell environment. Runtime startup captures the capability in a trusted process-local store and removes it from the parent environment before worker threads start. A Personal turn uses a fresh, non-persisted Codex thread and registers one required `instafy_personal_browser` Streamable HTTP MCP server. The trusted runtime places the bearer only in that turn's ephemeral in-memory transport header and adds the project header. The server offers eight page tools, including manual-input handoff, and four tab tools during browsing. A separate [Mac window grant](#mac-computer-use) replaces them with two native tools. Personal MCP configuration is never serialized through the thread-refresh operation. The shell tool is disabled for the turn. The token never enters command arguments, subprocess environments, rollout events, learned memory, or files, and current logging paths do not emit it.

The model sees these dedicated tools, not Node, Playwright, a shell helper, or an exposed CDP port:

```text
instafy_personal_browser.status
instafy_personal_browser.snapshot
instafy_personal_browser.navigate / click / type / press / scroll
instafy_personal_browser.request_human_input
instafy_personal_browser.list_tabs / open_tab / select_tab / close_tab
```

| MCP tool | Purpose |
| --- | --- |
| `status` | Read readiness and whether control is resumed; URL/title stay redacted until control is enabled and the current origin is approved |
| `snapshot` | Read the redacted URL, title, bounded visible text, and indexed interactive descriptors; `secretScreen: true` means the text is withheld |
| `navigate` | Navigate the visible page to an absolute credential-free public HTTP(S) URL, never a link-only site |
| `click` | Click one target by its fresh snapshot index |
| `type` | Type bounded text into a non-sensitive editable target, optionally submitting with Enter |
| `press` | Apply one allowlisted key to a fresh observed target inside the same guarded renderer turn |
| `scroll` | Scroll the visible page by bounded CSS-pixel deltas |
| `request_human_input` | Highlight one to eight fresh observed fields, revoke agent control, and ask the user to fill them directly |
| `list_tabs` | List the open tabs; a tab's address and title show only when its site is allowed in that tab |
| `open_tab` | Open one public HTTP(S) page, never a link-only site, in a new visible tab and show it (at most three agent tabs) |
| `select_tab` | Show one open tab; every other tool acts on the tab on screen |
| `close_tab` | Close a tab the agent opened; the person's own tab cannot be closed |

A snapshot's text keeps the page's line breaks and table cells, as the Shared
Browser's does, and names what it cannot hold in the same words: a canvas as
"[picture with no text]" (its label is page text, masked as the rest is) and a
frame as "[frame not read: <site>]", after the page's text; a frame's page is
never read. A frame's site is an address, never page text, so it is added only
after the text is masked and judged, and a random-looking ad server's name
makes no secret screen. Past 60,000 characters the text ends with "[Text cut
here: about N more characters.]". A control lists `expanded` for a toggle, and
`checked` or `selected` only when the page shows it chosen (never on a secret
screen, and never for the suggestion a field's list highlights as a person
types). A text area is never named by what it holds. The list holds the
controls in view; `omittedControls` counts those drawn above or below it,
which scrolling reaches, and any past 500, never one in view that no click
reaches or one off to a side scrolling never shows. `leftOut` says how many
there are for each reason, as the Shared Browser's reading does for its own:
`outsideView` and `listFull`.

### Agent tabs

While the person has resumed control, the agent can open up to three tabs of its
own beside the person's tab, for reading several pages in one turn. Tabs exist
only in the visible browser, so the rules are the ones a person sees:

- **Visible and marked.** `open_tab` creates a tab and shows it at once. Every
  page tool acts on the tab on screen, and the tab on screen is the only one the
  agent can read or act on: there is no background or hidden reader. Studio shows
  a tab row once the agent has opened a tab, with the agent's tabs marked
  **Octo**. The person shows or closes tabs from that row after pausing.
- **Approval per tab.** Site, navigation and typing approvals, the latest
  snapshot and withheld pages belong to the tab they were given in. In Ask mode a
  new tab asks for its site even when another tab already has it. A denied site
  closes the tab the agent just opened. A tab that is not on screen never shows a
  dialog; while the agent has control, a navigation its page starts that would
  ask (a risky address or a site not yet allowed in that tab) is stopped.
- **One control for every tab.** Pause, Escape, **Take over**, Clear data,
  closing and every identity change end the agent's control of every tab at once
  and clear every tab's approvals. The agent's tabs stay open for the person to
  look at, take over or close; Clear data and closing the browser close them.
- **Tabs the agent drives.** While the agent holds control, it drives the tabs
  it opened, the tab on screen when the person resumed and every tab it shows
  with `select_tab`, the person's own tab included, until the person takes
  control back. A tab of the person's that stays in the background is not
  driven. Every page load in a driven tab is the agent's, and so is the page
  it loads: that page's frames and its own requests are held to the rules
  below too. A page the person opened keeps working as it is while the agent
  reads it (a local app's scripts, requests and frames go on), but navigating
  away from it is the agent's. Once the person has control again (Pause,
  Escape, **Take over**), none of the rules below stop their browsing.
- **A page the agent opened stays the agent's.** While the person has
  control, a page the agent opened keeps running, and so does every page it
  goes on to open by itself or through a link in it. Nothing is stopped then,
  but such a page that loads from, or sends a request to, a private or local
  address is marked: after the next Resume the agent does not read or use it
  (`private_address_blocked`, before anything asks), and `status` and
  `list_tabs` show no address or title for it. A page the person opens from
  the toolbar (address bar, Back, Forward, Reload) is theirs, as before.
- **Public pages only, in every tab.** `open_tab`, `navigate`, a link the
  agent clicks (or presses Enter or Space on) and a form it submits to another
  site open only public addresses: a loopback, private-network, link-local or
  local host name is refused with `private_address_blocked` before anything
  asks, and so is a name that resolves to one. Every page and frame request of
  a driven tab, each redirect hop included, resolves its host the same way in
  the session's request filter and is cancelled before it connects when it is
  not public (frames only in a page the agent opened); a local name written
  with a final dot (`localhost.`) is still local. A redirect or page-started
  navigation to such an address is stopped without a prompt. A page the agent
  opened sends none of its own requests (scripts, images, `fetch`,
  WebSockets) to an address literal or local name that is not public; a
  WebSocket's name is resolved too before it connects, because its handshake
  reports no connected address.
- **The address actually connected to.** Chromium resolves the name again when
  it connects, so a name can answer with a public address for that check and a
  private one for the connection (DNS rebinding). Every response reports the
  address Chromium connected to (`ip` in the `webRequest.onHeadersReceived`
  details; Electron's typings list it only for `onBeforeRedirect`, so the
  Personal Browser Electron smoke checks that it is there). A response from an
  address that is not public is cancelled before the page renders or receives
  it: a page load in a driven tab (the agent gets `private_address_blocked`),
  and a frame or the page's own request (scripts, images, `fetch`) of a page
  the agent opened, so such a page cannot read a private address through a
  name that changes its answer later either. Nothing from such a
  response is shown, read or followed, but the request itself has reached that
  address by then. A response from the HTTP cache made no connection and
  reports no address, so the check before the request stands. Through a proxy
  the address is the proxy's own, and the proxy resolved the name, so again
  only the check before the request applies. A service worker's own requests
  belong to no tab and are not checked. A WebSocket reports no connected
  address, so a name that changes its answer between Desktop's lookup and
  Chromium's connection is not caught for a WebSocket.
- **Optional site policy.** Instafy ships no site denylist. The bundled
  `instafy-web-research/references/link-only-sites.json` has an empty `sites`
  array; a valid empty policy permits public sites subject to the other
  browser permissions and checks. Provider-native research uses the provider's
  access policy. A self-hosted build may configure `no-agents` rules, which
  refuse a matching site and configured translator, cache or archive copies;
  a missing or unknown kind is also restrictive. Desktop bundles that file,
  the one runtime-agent embeds, at build time. The matching is
  `@instafy/browser-action-policy`'s `linkOnly.js`, shared with the Shared
  Browser and `instafy web read`. Desktop enforces the bundled list: sites a
  space adds to its own copy of the list are enforced by the readers that run in
  the space (`instafy web read`, the Shared Browser), but no Personal Browser
  channel carries a space's files, so Desktop does not read that copy. A
  `no-reuse` rule permits reads while marking content for restricted reuse.
  For a `no-agents` rule, `open_tab`, `navigate`, links to the site, and
  every page load or redirect hop of a driven tab, and every frame of a page the
  agent opened, that would land on one are refused with `link_only_site`,
  before any prompt or lookup. A copy nested in another wrapper (a
  translator's copy of an archive's copy) counts, and a page or frame of a
  driven tab whose answer says it is a copy of a link-only site (an archive's
  Memento `Link: <…>; rel="original"`, which names the page even at a short
  address such as `archive.ph/AbCdE`) is stopped when the answer arrives,
  before the page renders. On a page that is
  already on one, because the person left a tab there, `snapshot`, `click`,
  `type`, `press`, `scroll` and `request_human_input` are refused the same way;
  in a tab the agent holds, `status` and `list_tabs` give only the site's name
  (`linkOnlySite`), and the agent may still navigate the tab elsewhere or close
  one of its own. A tab of the person's that the agent does not drive, and
  every tab while the agent is paused, shows nothing of its page, as for any
  other site. A form the agent submits to such a site is refused before it
  asks, like a link. Without a
  valid policy, every agent-driven step on a web page fails closed with
  `link_only_list_unavailable`; an empty `sites` array is valid. The person
  opens a restricted site themselves and may
  use **Send page to Octo**, which is their own action. A refusal of a link-only
  site ends that address, not the task: it tells the agent to go on with the
  maker's, venue's or reviewer's own site, and to give the person the plain link
  only when they asked for that site.
- **Stopped pages are reported.** A page Desktop stopped in a driven tab leaves
  the browser ready and is reported once, to the agent's next page step in that
  tab, which then does not run and says so: the refusal is the earlier load's,
  not that step's (`navigate` and `open_tab` report their own; a stopped first
  page of `open_tab` closes the new tab again).
- **Limits.** At most three agent tabs (`agent_tab_limit`); changing the tab on
  screen never runs alongside another step (`browser_busy`); a tab share is
  scoped to the page on screen, so showing another tab ends it, and the agent
  cannot open or show another tab while the person is sharing
  (`tab_share_active`). Tab tools never fill forms, sign in or download.

### Manual steps and continuation

**Take over** in the surface dialog pauses agent control for a manual step, even
when the AI has not requested one. After control returns, **Let Octo continue**
appears in the existing browser toolbar; no extra takeover header is added.
Whenever the agent holds control of the Personal Browser, with or without a
turn of the conversation on screen working, a compact **Octo is reading** row
under the toolbar lists the pages it is reading (host and title, as text) with
one **Take over** button: the same Pause as the dialog, which revokes the broker and so every
tab at once. Like the toolbar's Pause, every Take over also stops Octo from
reopening the browser by itself in that conversation. A host with several tabs reports them as `tabs` in its status
(`id`, `url`, `title`, `active`, optional `openedBy: "agent"`); the row lists
the agent's tabs and the tab on screen. A one-page host leaves `tabs` out, and
its page is the one listed. The row never shows another owner's status.
The agent can also call `request_human_input` with fresh snapshot indices. The native host applies fixed amber outlines to the actual editable
elements, so they move with scrolling and reflow; replaced elements do not inherit
old highlights. Guidance contains only generic field labels and an expiring
request identity, never field values or DOM-derived text. The broker is revoked
before input returns to the user and the current runtime is suspended. The native
`humanControlReady` status additionally requires every active host operation to
finish; revocation alone is not sufficient. Until then, manual input and Resume
remain blocked. A 15-second drain timeout reports an error but keeps the shield
locked rather than falsely claiming control has returned.

When a sign-in handoff pauses a browser that replaced the normal workspace on
this computer, Desktop can start that workspace again while the person signs in.
Desktop revokes browser access immediately. If the controller confirms within
one second that it has blocked new jobs on the browser worker, the current turn
gets up to 14 more seconds to report the handoff before the worker stops.
An ordinary pause skips this wait. The workspace can check installed files
after saving a key while browser control remains paused.
Opening a browser by itself creates no request to start a workspace.

After a request for manual input, finish the whole step on the page, including
any verification. The bar under the address field keeps **Let Octo continue**
visible through redirects while the request is valid. Use it when you're
ready to resume. Studio keeps **Ask me each step** if you chose it, so
Desktop can still ask before letting Octo read the signed-in site.

In a [plugin walkthrough](Plugins.md) you started with **Yes, guide me**, Octo
can continue once after sign-in. Choose **Stay in control** to opt out.
For a sign-in handoff on the setup site, Desktop looks for interaction with
the page, a change to a matching `Secure`, `HttpOnly` cookie and a return to
the exact approved HTTPS return address. A connector may also require a
particular visible action on that page. Desktop checks locally for remaining challenges
or visible secrets and checks again on the newly started worker before
granting access. The signal to Studio contains only the handoff ID. The
browser must be visible, unshared and idle. This is a hint that sign-in
finished. Only a successful provider check verifies the connection.
If Octo is still waiting, choose **Let Octo continue**.

Automatic and manual continuation both start a fresh browser turn. During a
manual step the toolbar hides Resume and Retry agent control. Retrying waits up
to 30 seconds for a fresh runtime. Studio never sends through a stale runtime.
You can still use Pause during startup or press Escape to revoke control.
If startup fails before Studio can identify a fresh runtime, use Pause to
return to manual control before retrying. When control resumes, the agent
takes a fresh snapshot of the page and the old highlights disappear.

A handoff expires after 10 minutes. A continuation within that window for the
same project, browser profile, owner and approval mode keeps the card's hosts
without repeating the routine start confirmation. A new host requires confirmation.
The kept mode applies once to the matching `handoffId`. A different mode
uses the usual confirmation rules. Turning agent control off, clearing data,
closing or releasing the browser or changing owner or project cancels it.
During guided sign-in, Escape on the page stops automatic continuation.

Studio binds each attempt to the current `handoffId`, including toolbar Resume
and the status pill. Navigation clears Desktop’s field hints. Studio keeps the
manual step pending through redirects, Escape on the page and attempts refused
before Desktop reads the handoff. A new browser card stays blocked until you
continue, pause from Studio, clear data, close the browser or let the request expire.

Enter passwords, codes and payment details only on the site. The continuation
message omits them, but Octo can see content the page displays after you resume.
Keep keys hidden until **Enter key privately** opens **Private setup**. This
separate view uses your signed-in profile, restricts navigation to the setup
origin and blocks agent control, tab sharing and page previews.

For a supported connector, open your connection and reveal its key in this view.
Choose **Save key** after checking the site, space and named agent. Only that press
allows Desktop to read one visible key with the registered prefix on the approved
settings page or a child page. It sends the key directly to the signed-in controller
for encrypted storage, then discards the page. Studio receives a status only. The
transfer uses no clipboard, never overwrites an existing value and refuses ambiguous
keys. The named agent then checks the connection. The grant belongs to that
agent in this space. Its jobs can use the key through the existing secret
environment, including jobs outside this plugin. If the private page still
has focus, focus **Save key** in Studio and press Enter.

Choose **Paste instead** to use the masked form. Manual copying uses the system
clipboard. Replace its contents after you paste. Closing private setup or hiding
the browser destroys the view. If private setup is unavailable, use a separate
unshared browser tab to copy the key.

The MCP endpoint rejects unauthenticated callers, arbitrary tools, unknown argument fields, oversized request bodies, and stale capability generations. A refused argument and a step that failed answer as a failed tool result (`isError`), never a protocol error: its words are its text and its `structuredContent.error.reason`, beside the host's code (`error.code`, such as `activation_denied`) when it has one. A code cell that prints a step's `r.structuredContent`, as a successful step's text tells it to, then reads why the step failed: a protocol error reaches the agent with no structured content, which read "undefined". A tool the server does not offer is still a protocol error. The host applies the same target, URL, key, sensitive-input, origin-approval, and one-shot activation confirmation checks to MCP calls as it does to visible browser operations. The legacy Rust request client remains available for low-level diagnostics, but it is not exposed to the model or its shell.

The Rust client also disables proxy discovery for this loopback request so `HTTP_PROXY`, `HTTPS_PROXY`, or system proxy configuration cannot receive the bearer or project header.

Codex's own MCP transport, which carries the model's Personal Browser tool calls, uses the default proxy handling of its HTTP client: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and the macOS or Windows system proxy, with no built-in loopback exemption. The desktop launcher and runtime-agent's own start-up therefore add `localhost,127.0.0.1,::1` to both `NO_PROXY` and `no_proxy`, keeping any entries the user already had. Before it registers the MCP server, a Personal turn checks the broker URL against that same proxy configuration and refuses to start if a proxy would still receive it.

This is intentionally higher-level than CDP. The agent receives structured page evidence and bounded actions, not a general debugging socket into Electron.

## Searching from the address bar

Words typed in the Personal Browser's address bar that are not an address open a
search on the engine the person picked, as in any browser: "best ramen tokyo"
and "ramen" search, while "example.com", "localhost:3000", "192.168.1.1" and
anything with `http://` or `https://` open as addresses. Privileged schemes
(`javascript:`, `file:`, `data:` …) and anything with a user name or password
stay refused, never searched for.

- The engines and their search links are the `instafy-web-research` skill's data
  (`references/search-engines.json`), which Desktop bundles like the link-only
  list. Desktop checks the list (https only, one `{query}` after the host, a
  public name, no port or credentials) and builds each search's address itself;
  Studio sends only the words (`personalBrowserSearch({ ownerId, query })`). A
  list that does not check out offers no search.
- The person picks the engine under **Search with** in the browser's settings
  menu; Desktop keeps the choice on the device (`personalBrowserSearchEngine` in
  its config) and falls back to the list's default.
- These are the person's own searches in their own browser. Octo never searches
  through them, and an explicit site policy may restrict an engine's pages. The Shared
  Browser's address bar does not search.
- A Desktop that predates search keeps the old address bar: a single word opens
  as a host name.

## Send page to Octo

**Send page to Octo** in the Browser toolbar adds a copy of the page on screen to
the person's next chat message, like a paste. It is the person's own action and
gives Octo no access to the browser.

- Studio calls `personalBrowserReadPage({ ownerId })` only for that press. Electron
  main checks the caller is the Studio window and the current owner, reads the
  page once in its isolated world (the snapshot reader, up to 60,000 characters),
  and masks the address, title and text there with the snapshot rules
  (`maskSentPage` from `@instafy/browser-action-policy/pageCapture`). Only the
  masked copy crosses the bridge: at most 50,000 characters, cut after masking so
  a key at the limit is never half sent.
- A secret screen, a page whose checks failed, or a page the agent's snapshots
  withhold comes back with no title or text, and Studio does not attach it.
- The read leaves agent control, origin approvals, the broker, the agent's
  snapshot targets and the withheld-page marks exactly as they were. Nothing is
  kept, and the next press reads the page again. It works whether control is
  paused or resumed, and in Ask and routine mode alike.
- Only `http` and `https` pages are sent; a page that loads mid-read is refused.
- Up to 200 of the page's web links go too, each its text and address, listed
  in the page by the shared reader's `pageLinksInPage` and masked with the page.
  `javascript:`, `data:` and other non-web links are dropped, and a link to a
  link-only site (Desktop's bundled list) carries the site's name. Without that
  list, and on a secret screen, no links are sent.

Studio turns the copy into a Markdown chat attachment that records the address,
title, read time and which browser it came from, with the page's text inside an
`untrusted_page_content` block (see
[Chat attachments](Chat-Attachments.md#pages-sent-from-the-browser)).

## Shared Browser fallback

Shared Browser remains a separate user-selected transport. It runs inside an isolated project cloud container and is streamed into the same Browser subtab. New runtimes use an Instafy-owned address/Go/history toolbar over viewport-only Chromium. CDP screencast supports normal and compact widths, with HiDPI RFB/noVNC as the final safety fallback; an allowlisted WebRTC runtime may become the normal-width preference while compact Studio deliberately remains on CDP for true responsive reflow. Every lane stays on the same runtime and project/team profile. Durable project/team profile persistence is separately gated and default-off. See `docs/Shared-Browser.md`.

Remote profile persistence is independently default-off behind the controller-owned `BROWSER_PROFILE_PERSIST_PROJECT_IDS` allowlist. The controller strips protected persistence settings from client/provider runtime metadata, injects them only for exact allowlisted project UUIDs, and enforces the same policy at token issuance and the profile API.

The UI may recommend or let the user select Shared Browser when Personal Browser is unsupported or disabled. Once a Personal Browser task is submitted, however, execution is pinned and must not silently fall back to Shared Browser.

An explicit Personal/Shared choice is remembered per signed-in user on that device. Both transports use the same single-row Browser toolbar with an in-field **Go** action, and the primary **Chat / Browser** tabs are the only return control; there is no duplicate Back-to-chat button or transient privacy toast covering narrow controls. Returning to Chat hides the surface without closing the Personal page or disconnecting the mounted Shared viewer. The empty Browser-mode composer condenses to one row and expands around the same mounted editor as soon as a draft or richer state appears. Browser feedback uses a full-width row instead of truncating errors inside the address bar. Switching transports exits Shared fullscreen but preserves its background connection, capability document, and page state. Shared page targeting, including **New shared site**, is deliberately unavailable while Personal Browser is selected so a Personal request cannot inherit a stale remote page target; only those targeting controls are disabled, not the Shared session itself.

## Product limits

- One page on screen at a time. The agent can open at most three visible tabs of its own (see Agent tabs); there are no window RPCs.
- No Chrome extensions, Chrome Sync, existing Chrome tabs, or imported Chrome profile/password state.
- No downloads, permission-granting flows, popups, or new windows (a form that targets one is refused with `new_window_blocked`).
- No screenshot RPC. Snapshot returns structured text and interactive descriptors, not image bytes.
- No general CDP, Playwright, arbitrary JavaScript, filesystem, or Electron debugging access.
- Desktop Electron only; web and mobile continue to use Shared Browser.
- One desktop runtime is supervised by the app at a time.
- High-impact detection is heuristic and needs further adversarial coverage.
- The desktop shell tracks the currently supported Electron line and must be upgraded as Electron support windows move.
- The packaging workflow builds the Rust runtime on each target OS, stages it as an Electron extra resource, finalizes its platform/architecture/size/SHA-256/source-commit manifest over the post-sign bytes, and self-invokes `runtime-agent --version`. Packaged launches ignore renderer, config, and environment binary overrides.
- Release artifacts should pass platform signing, updater-checksum verification, and final
  installer/archive extraction. Do not publish Linux AppImage metadata until an equivalent signing
  and final-installer verification path exists; a source-tree Electron smoke is not an installer
  smoke.

## Local test procedure

Build the local runtime executable first:

```bash
cargo build --manifest-path packages/runtime-agent/Cargo.toml --bin runtime-agent
```

With the local controller/proxy prerequisites running, launch the developer desktop app. A development build can still select an explicit local runtime executable:

```bash
INSTAFY_RUNTIME_AGENT_BIN="$PWD/packages/runtime-agent/target/debug/runtime-agent" \
pnpm dev:desktop
```

Manual smoke sequence:

1. Sign in to Instafy and open a project in the Electron app.
2. Open the Browser subtab and select **This device (Personal Browser)**.
3. Navigate manually to a test site and, if needed, sign in manually.
4. Choose **Resume** and approve routine browsing once; navigate and search without further routine prompts.
5. Send a browser task and verify the controller targets the exact Personal Browser runtime ID.
6. Switch Chat ↔ Browser and confirm the native view remains usable; briefly remount/reopen the same Studio conversation and confirm the released native page is reclaimed paused rather than reset.
7. Verify Pause produces no agent action and no hosted fallback.
8. In Browser settings, uncheck routine browsing before Resume. In this stricter Ask mode, exercise a harmless link, button, and form submission and verify **Allow once** appears for each activation.
9. Verify password, OTP, and payment-field typing is rejected while manual typing still works.
10. Restart the app and verify the local login persists; then use **Clear personal browser data** and verify it is removed.

Relevant automated checks:

```bash
pnpm --filter @instafy/desktop-runtime-agent exec vitest run
pnpm --filter @instafy/desktop-runtime-agent lint
pnpm --filter @instafy/desktop-runtime-agent build

cargo test --manifest-path packages/runtime-agent/Cargo.toml --lib
cargo check --manifest-path packages/runtime-agent/Cargo.toml --bin runtime-agent

cargo test --manifest-path packages/runtime-controller/Cargo.toml \
  personal_browser_jobs_require_and_preserve_the_explicit_desktop_runtime
cargo test --manifest-path packages/runtime-controller/Cargo.toml \
  personal_browser_metadata_accepts_snake_case_alias

pnpm --filter @instafy/desktop-app test
pnpm --filter @instafy/desktop-app lint

pnpm --filter @instafy/frontend exec vitest run \
  src/screens/studio/components/__tests__/PersonalBrowserSurface.test.tsx \
  src/screens/studio/components/__tests__/personalBrowserBridge.test.ts \
  src/screens/studio/components/__tests__/personalBrowserSubmitRouting.test.ts \
  src/screens/studio/components/__tests__/useChatSubmitDispatch.test.tsx

pnpm --filter @instafy/frontend test:e2e:desktop:personal-browser

pnpm quality:frontend:required
```

Before publishing a desktop package, run a real packaged Electron smoke. Browser-only Playwright
cannot validate `WebContentsView` composition or the bundled runtime binary. The verifier should
reject archive traversal, escaping symlinks, special files, extra app bundles, and any bundled
`auth.json`, then validate platform signing and launch the extracted executable.

If the smoke exercises BYOC, import `~/.codex/auth.json` only through the visible sealed Desktop
connection flow. Never copy it into the application, repository, environment, or uploaded
artifacts. Use disposable local state and verify that the turn is pinned to the exact Personal
runtime, uses BYOC without a managed-credit debit, respects sensitive-input blocks, and fails
closed after Pause.

## Release verification

Packaged release verification should prove all of the following:

1. The platform-specific bundled binary passes manifest verification,
   `--version` self-invocation, and a secret-free
   `personal-browser capabilities` self-query from the packaged resources
   directory. That compiled contract must expose exactly one required
   `instafy_personal_browser` MCP server, no project MCP servers and zero local
   execution environments. The allowlist has twelve browser tools plus, on macOS
   only, the two Mac tools that require a separate native grant.
2. A real packaged Personal Browser turn completes through
   `instafy_personal_browser` MCP tools without a command-execution event, while
   a poisoned runtime override proves the bundled runtime was selected.
3. The desktop runtime registers the controller-assigned owned runtime ID, uses
   a run-scoped BYOC proxy token, and disappears after Pause without Shared or
   managed-AI fallback.
4. The disposable page's safe field changes while password, OTP, card, and
   activation state remain unchanged; the proof observes exactly one origin
   approval and no failed Personal Browser MCP call.
5. Each platform package satisfies its signing, extraction, and updater-checksum gates before the
   exact extracted executable is launched.
6. Test cleanup removes the disposable local profile, runtime, and credential.

The wider defense-in-depth suite remains required engineering work. It covers
Escape emergency pause, pointer/keyboard locking, origin and activation denial,
capability rotation, runtime death, sign-out, data clearing, updater behavior,
token/log redaction, DOM reorder and focus-time retargeting, representative
authenticated sites, and equivalent live Windows behavior. Unit, component,
controller, runtime, and source-tree Electron tests cover many of those cases.
Deployment-specific canary accounts, runners, publication gates, and recovery procedures are
maintained separately.
