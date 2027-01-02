# Browser profiles and login continuity

A browser's **profile** owns its cookies and site data. Its **runtime** is where
the page executes. Its **viewer** is how you see and control that page. These are
different choices: a native Desktop window can display a remote Shared Browser,
and Personal Browser uses a runtime-agent that runs locally on your device.

## Choose the profile, not just the viewing device

| Profile | Page execution | Who shares its login state? |
| --- | --- | --- |
| **This device** | Electron's bundled Chromium on your computer | Stored for your Instafy account across projects on this device. Explicitly approved tab control or Explore can use that account; the profile stays local. |
| **Workspace browser** | Chromium in the managed project runtime | Project members viewing that same browser, including from web, mobile, and Desktop. Input still requires control permission. |
| **Fresh — no saved logins** | A fresh headless Chromium context on an explicitly enabled self-hosted Linux runtime | Nobody inherits a previous login. The owner-local observation tool starts fresh for each call. |

The browser's Options menu (**Browser options**, or the Personal Browser's
**Browser settings**) offers **This device** and **Workspace** under **Run
browser on**; it is a setting, not a toolbar control. The local tab starts private; **Private** opens its
audience picker and becomes **Sharing** while shared. These labels describe who
can view the tab; private does not mean incognito or erase saved logins.
That choice explains which profile and account state each option uses.
Fresh is a tool capability, not an interactive browser option in that selector.

Personal is separate from installed Chrome, Safari, and the system browser used
for OAuth. It imports neither their profiles nor their cookies. Opening the
Shared Browser does not copy Personal logins into it, and the fresh observer
cannot import either profile.

## Opening and continuing a browser task from Chat

[Personal browser plugins](Plugins.md#browser-only-guides) require a one-person chat and an
unshared Desktop tab on this device. Studio checks the selected skills and destination before
opening a browser and checks privacy again before dispatch. After sign-in, continuing or retrying
keeps the task private. Retry a device task on that device. Pressing a card in a personal tab
does not approve its sites for later use in the Workspace browser.

Octo opens Instafy's browser on its own when a page needs it: one that
`instafy web read` can't read (it needs JavaScript or a sign-in), one the person
wants to see, or a provider's screens to walk the person through. Any other public
page is read with `instafy web read`, with no card. Every interactive Chat turn
carries that rule, whichever skills it loaded, and the browser skill and the skill
router say the same. When an interactive browser is not attached to the turn, Octo
returns an **Open browser and continue** card. In the desktop app, for a person on their own AI connection, Studio
presses it by itself once the turn is finished, in the browser on this device. In a space
whose controller policy covers it, Studio also presses it by itself for Instafy's browser
on the conversation's own machine, which starts that browser on demand, on the web as in
the desktop app. Everywhere else the card waits for the person's press. Either way the
task goes to that exact browser once it is ready, and the chat records a one-line notice
("Octo opened Instafy's browser for dashboard.stripe.com") in place of the task, which the
record keeps as the dispatched prompt. The host in the notice, and on the card, comes from
the task's text: it is where the task is headed, not a page the browser has loaded. Studio
starts a card by itself only:

- in the desktop app's browser, for a person on their own AI connection; or in
  Instafy's browser on the conversation's own machine, when the controller covers the
  space and reports that the machine starts the browser on demand, the machine is
  running, and nobody else has that browser open, controls it, runs an agent in it or is
  starting it (see [Shared Browser](Shared-Browser.md)). That browser need not be
  running yet: the open starts it, as a press would. Studio opens only that exact
  machine's browser and never starts the machine for it, and it leaves the person in
  Chat: only a press switches to the Browser view. It never opens a separate
  browser session by itself: the controller does not record who started one, so Studio
  cannot tell the person's own session from a teammate's. Nor does it open a new one,
  which would start a machine or switch the space's own machine to the browser and stop
  whatever it still runs, such as a preview, a dev server or a terminal session, which
  Studio cannot see;
- in the tab whose prompt started the run that sent the card, by the person who sent
  it; never for history, another viewer or device, a reload, an automation, a space
  review or a multi-agent worker;
- for the newest card, within ten minutes, with nothing written after it, and never
  for a card a browser turn sent;
- for addresses the person could have seen: in their own messages, or in replies of the
  conversation they could read from before the turn that sent the card. A skill setup's
  address counts once a reply has shown it. Tool output, status lines, reasoning, request
  cards and hidden rows do not count. An address Octo read on a page or in a tool's
  output, such as a search result, leaves the card to the person, who sees its host
  first, and so does an address Studio cannot compare: localhost, an IPv6 literal, an
  internationalized host, a host written with a fullwidth dot, or an address that does
  not parse;
- once the tab is visible, once per card, at most one start that opens the browser per
  conversation in ten minutes, and never after the person closed, paused or stopped the
  browser there. The person's own message that the routing step sent straight to the
  browser does not wait for the tab to be visible: they just sent it from that tab, and,
  as with any reply, its browser part goes on while they look elsewhere. A site's Ask
  Octo still waits, and so does a resend of one (Try again, or Studio's own after a
  failure), since a resend repeats the words of the message it sends again. Started with
  the tab hidden, the turn takes the chat's tab only from the browser's tabs as read
  after it began, never from the list read before the person looked away, which may show
  a blank tab that is someone's page by now. A card that continues in Instafy's browser
  while it is already open on the conversation's machine opens nothing, so the ten-minute
  window does not hold it;
  every other check, and every check before the task goes out, still applies;
- when no one else is using the browser and the composer holds no draft. The layout
  never holds a card: in a narrow pane, on a phone, or with side-by-side view off, the
  browser takes the view by itself, as a press does, and the chat stays one tab away. A
  draft holds a card that would otherwise open by itself, and only then does the card say
  "Opens by itself once your draft is empty." A card Studio leaves to a press keeps its
  own reason, and the draft's reason goes away once the draft is sent or cleared, or a
  newer card arrives.

Once the browser is ready and before the task goes out, Studio checks again: if someone
wrote after the card, another run started, a draft appeared, or someone else holds the
browser, the task is not sent and the card keeps its button. For Instafy's browser on the
space's machine, Studio also waits, within the same two minutes, until the browser shows
that machine and a fresh reading after the open says it is ready (and, while the Browser
view is on screen, its roster has connected); it refuses only when someone else is known
to have it open or in control, or another person's run works in it. If the roster cannot
connect at all, the card keeps its button with "Studio could not check who else is in
Instafy's browser." Instafy's browser that needs the space's machine to restart also
leaves the button, with the reason. While someone else has it, the card says "Instafy's browser is in use. It
opens here by itself once it is free.", and Studio reads it again every ten seconds while
the tab is visible and opens it once it is free, for as long as the card is recent enough
to open by itself. Where Studio does not start a card, it keeps its button, with the
reason when there is one, such as "A browser session is
already running in this space. Open it when you are ready." or "This restarts this space's
cloud machine as the browser, which stops anything still running on it." A draft or a
browser in use only holds the card: it is looked at again once that clears. A failed start,
or a continuation the controller did not take, leaves the button and says why, and leaves
no notice. A continuation the controller put in the conversation's send queue, behind a
run that took the lane first, counts as sent: the notice stays and the card leaves the
chat. A pressed or opened card stays out of the chat from then on, also after a reload, so
displaying an old message never runs it again. **Try again** on a failed
browser run sends the card's task again through the browser, with the card it continues,
never the notice text. A browser Studio opened by itself grants nothing a press does not.
On the space's own machine, Instafy's browser starts every run in routine browsing, pressed
or not: Octo opens, reads and navigates sites without a site prompt, while purchases,
transfers, messages, sharing or access changes, key or password changes, downloads,
deletions and sign-outs, save or confirm buttons and submissions still ask. The runtime
decides this, never the card or the job. Elsewhere Instafy's browser starts in Ask with the
per-run site approval, as a press does. In the browser on this device, it asks for routine
browsing only from a Desktop whose routine is the owner tier (approval policy
version 2: reading and plain links free, forms, purchases, messages and credentials still
ask), and only when the person has not chosen Ask; on an older Desktop it uses Ask, so it
never requests the earlier routine that submits ordinary forms. A start, pressed or
automatic, also gives an owner-tier Desktop in routine the hosts the card shows (at most
three) as the run's own sites; they are not recorded with the prompt, and an older Desktop
never receives them. The card shows the host its task is headed for. The card says nothing
about which browsers exist, because the Workspace browser starts on demand, on the space's
own machine or as a runtime of its own; Studio disables the button, with the reason, only
when the Workspace browser is known not to open and there is no Personal Browser. Until
then it counts as available.
A skill setup offers the same card once, to walk to the provider screen that lists a value
the skill asks for (see [Product](Product.md)). In a chat opened with
`/skills import <source> --start` or `/skills start <name>`, the composer stays a chat
composer for the rest of that chat, even while the browser is shown: a reply goes out as a
chat turn, and is never aimed at the open page because of its words. Only the browser's own
controls (the card's button, **Let Octo continue**, a new browser page) carry the walk on. When
the chat's opener is older than the loaded messages, a chat titled the way Studio titles a
connector's setup (such as "Connect FreeFinance") counts as one too. On Personal and Shared
Browser turns the agent is told to pause at a sign-in or one-time code step with
`request_human_input`, so the person completes it on the page and chooses **Let Octo continue**,
and never to open, or ask the person to open, a screen, dialog or field that shows a
credential value: it stops on the screen that lists it, names the control that opens it, and
asks the person to open that page in a tab of their own browser to see and copy the value.
That is turn guidance for the model, not a block the browser enforces.
Paused native control uses the existing Resume flow with the Browser settings
approval choice. Until the person chooses, it defaults to routine on a Desktop reporting
approval policy version 2 and to Ask on an older one; an explicit choice, either way, is
kept for presses, Resume, Retry and **Let Octo continue**. Already active control keeps its
settings. A pending manual step must be finished with **Let Octo continue** before another task can start.

Studio first reuses the browser location saved for this conversation on this
device. For a new conversation, it uses the user's explicit location preference,
otherwise **This device** in supported Desktop builds and **Workspace** on web
or mobile. An explicit request for either location overrides that selection for
the conversation without changing the user's default. An unavailable saved
Personal Browser does not silently become a different Workspace profile.

Browser location and the exact Workspace runtime binding are stored locally per
Instafy user, project and conversation, so closing the Studio tab does not erase
them. A live tab keeps its own runtime selection. The controller still checks
access and availability; an expired runtime cannot be restored from an identifier.
If a hidden browser becomes unavailable, polling pauses while its confirmed
session selection remains saved. Reopening retries that session or offers an
explicit choice if it has ended; it does not silently switch browsers.
This record is not synced across devices. Use the existing resume link for a
Workspace session on another device.

Switching locations retains the mounted browser surfaces. The Shared RFB viewer
still disconnects its combined pixel/input socket when hidden, but can keep its
last painted frame in memory until the replacement framebuffer has decoded. A
connection handshake alone does not remove that preview. Closing, clearing data
or changing the authenticated browser session invalidates it; it is never saved
as workspace state. Native Personal visibility is restored without an extra
animation-frame delay. These presentation choices grant no input authority.

The skill carries task-relevant context, such as the site and work already done,
into the browser turn and inspects current state before continuing. This does
not save page snapshots or export cookies. A native app restart preserves the
profile, but not the open page or unsaved form contents; the agent may need to
navigate back using the conversation context. Site-specific carts and login
expiry still follow the site's behavior.

## Remembering addresses

The existing address bar in both **This device** and **Workspace** suggests
recent sites. Focus an empty field or clear it to see recent visits; type to
filter by page title or address. Select a suggestion to open it, or enter a new
address as usual. Arrow keys select suggestions, Enter opens the selection,
and Escape dismisses the list. On desktop, Tab moves from the field to
**Clear recent sites** without completing or navigating to the highlighted
suggestion. Shift+Tab returns to the field; Tab again continues through the
toolbar. Clearing history or pressing Escape from that action returns focus
to the field.
An address draft belongs to the tab being edited. Switching tabs replaces it
with the new tab's address and clears local validation feedback; redirects in
the same tab leave a focused edit alone. A delayed navigation failure stays
with its originating tab and cannot mark another tab's address invalid.
If the browser connects before it can open this chat's tab, the view shows the
failed attempt with **Try again**. That action retries the chat's own tab once,
when you hold control; it never opens another chat's page or restarts the machine.
Suggestions show site icons with a globe fallback. Icons load directly from the
site's `/favicon.ico` without a referrer; no third-party favicon service is used.

On phone widths, tapping the address opens a full-screen editor with the same
suggestions. **Back** cancels editing, **Clear address** shows recent visits,
and **Go** or a suggestion opens the page and closes the editor. Invalid
addresses stay editable. The header and suggestions fit above the on-screen
keyboard. Desktop keeps the dropdown even inside a narrow browser pane.

Studio remembers up to 100 observed page addresses and titles locally for your
Instafy account, and shows up to eight matches. Both browser locations use this
list. Draft addresses and unconfirmed navigation commands are not recorded.
History is not synced to other devices or shared with other participants.
**Clear recent sites** in the suggestions removes this list without clearing
cookies or site data. Clearing a browser profile does not clear this list.
Address recall does not restore open tabs or unsaved page contents.

## What survives a change?

- **Personal, another project on the same device:** the same user's profile is
  reused, but the new project must receive fresh agent control and browsing
  approval. A previous project's routine-browsing grant is not inherited.
- **Personal, close/reopen or app restart:** persistent cookies and site data can
  survive. Signing out of Instafy revokes browser control; it does not erase that
  user's disk profile. Another account gets a different profile.
- **Shared, another viewing device or pixel transport:** it is the same remote
  browser, not a copy. Use **Sessions & resume → Copy resume link** to select the
  exact running session on another signed-in device. Multiple sessions require
  a choice; an unavailable target does not silently create a replacement.
  WebRTC, CDP screencast, and RFB do not select new profiles.
- **Shared, replacement runtime:** recovery requires enabled durable persistence
  and a usable saved snapshot. Persistence is default-off and controller-owned.
  A space whose own machine hosts the browser (`HOSTED_BROWSER_HOST`) has it on,
  so its sign-ins are kept: the host restores the stored profile at every
  start and saves it while open and after a clean close at every stop,
  including its idle stop.
- **Shared, separate active runtimes:** there is no live cookie synchronization.
  A stored snapshot is not a continuously shared browser session. Conditional
  saves reject stale writers rather than overwriting a newer profile. After a
  conflict or uncertain save, a boot-time browser's process stops saving until
  it is replaced or restarted with a successfully established baseline. A
  browser host on the space's own machine settles an uncertain save by
  comparing the stored copy's hash, and after a conflict installs the stored
  copy at its next start.
- **Fresh, another observation:** there is no login continuity.

Site expiration, session-cookie behavior, and server-side logout still apply.
Persistent profile storage cannot guarantee that every site's login survives a
restart. Cookies follow domain/path rules, while localStorage and IndexedDB are
origin-scoped; sessionStorage also depends on the browser's page session.

## Viewing and sharing control

Both interactive modes have an **Expand** control, including compact layouts.
It fills the app viewport; it does not create a different browser, profile or
OS window. Collapse returns to the docked browser with the same page.

On the space's own machine, Shared starts every turn in routine browsing. Elsewhere it
asks for each site and step (a pressed card's site and a cookie banner's refusal
never ask; see docs/Shared-Browser.md). Personal
Browser keeps the routine choice in Browser settings. Until the person chooses, it is on for a Desktop reporting approval policy version 2 and
off (Ask) for an older one; a choice either way is kept. On a version 2 Desktop
the setting reads **Let Octo browse and read without asking for each site**:
reading, tabs, menus and plain links go ahead, while forms, other buttons and
messages still ask. On an older Desktop it reads **Allow routine browsing without
asking each time**, confirms once when control starts, and also covers ordinary
clicks and non-sensitive forms. Uncheck it before Resume for stricter Ask mode.
Routine browsing does not change cookie sharing.
Recognized high-impact actions still ask and secret entry remains manual; a
website can attach unexpected side effects to an otherwise ordinary control.
See each mode's policy for scope and revocation.

When Octo needs help, a short instruction appears below the page. Complete any
sign-in and verification on the site, then choose **Let Octo continue** at the
bottom right. After a redirect the footer stops referring to the previous
page’s highlighted fields. A guided setup may explicitly offer to resume once
after verified sign-in. Choose **Stay in control** to keep that step manual.

**Take over → fill highlighted fields → Let Octo continue** is a sequential handoff.
The browser must confirm that agent operations have stopped before manual input
is enabled. **Let Octo continue** sends a fixed message without entered values and
starts a fresh browser turn on that page; the chat shows it as "Let Octo continue".
Shared page contents are still visible to project members; expansion and manual
input do not make a Shared page private.

When the page has specific highlighted controls, Studio briefly dims and
desaturates the area around them. An **Octo paused** bubble points at the first
control if there is room. The cue leaves clicks and focus with the page. It
disappears on a click, a change in target position or after ten seconds. The
outlines and Studio instructions remain useful without the cue, including in
forced colors. A sign-in redirect or a verification challenge with no known
target gets instructions in Studio without guessing where to point.

## Clearing data

**Clear Personal Browser data** clears your Personal cookies and site storage on
this device across all projects. It does not clear another Instafy user's
Personal profile, your Studio sign-in, Shared Browser, or installed Chrome/Safari.
Agent control is paused before the clear.

**Clear Shared Browser data** affects the project browser for everyone. It
requires Builder-or-higher permission, stops managed runtimes that may hold the
profile, and deletes the durable snapshot only after that shutdown is confirmed.
When Instafy's browser runs on the space's own machine, that machine is one of
them: it restarts, which ends its previews, terminals and running work, and
Studio's browser-host attach starts the same machine again afterwards. It does not clear Personal
Browser. A failed shutdown leaves the saved profile in place so the clear can be
retried safely.

## Security and verification

Personal keeps its profile on this device. Explicit [local tab sharing](Local-Browser-Sharing.md)
can grant selected members viewing, human control, or an independent Explore page
using that account, without exporting the profile or granting runtime access. Shared grants
access to authenticated pages to project members; use a project-appropriate
account there. Even without a cookie import/export feature, page content an
agent observes may enter the configured AI provider's context.
The current Shared profile boundary does not isolate Chromium from other
processes inside the same project runtime; stronger OS isolation requires a
separate execution boundary, not just a different profile directory or viewer.

The local Electron persistence smoke uses a disposable website and profile. It
sets real persistent and HttpOnly cookies over HTTP, checks their server-side
echo, and covers reopening, application restart, project changes, account
isolation, separate Studio storage, and explicit clearing. It uses no real
website account and submits no AI turn. This is a Personal proof, not proof of
Shared snapshot recovery or cross-runtime synchronization.

For the execution and authorization details, see [Personal Browser](Personal-Browser.md),
[Shared Browser](Shared-Browser.md), and
[self-hosted runtime security](Self-Hosted-Runtime-Security.md).
