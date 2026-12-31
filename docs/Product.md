# Product Overview

Instafy Studio is a browser-based AI workspace for chatting with a runtime controller and editing space files. The Studio prioritizes three surfaces: Assistant, Files, and Credits.

## Public entry

The landing page renders immediately, including while a saved sign-in session is being restored.
Entry links go to Studio, which checks authentication before downloading the workspace. Signed-in
visitors see **Open Studio**; signed-out visitors see **Get started** and are sent through login
with their destination preserved. Opening the public homepage itself does not require signing in.

Login sits on the same warm paper as the landing page, with the dot grid behind its card on wider
screens and plain paper on phones. Login offers separate **Create account** and password sign-in
paths. Creating an account sends an email verification code immediately. After verification, users
can set a password or choose **Skip for now** to keep using email codes. Both actions return to the
original destination; password setup never requires another recovery email. Codes work across
browsers and devices and follow the auth server's code length. A password mismatch offers the same
account-neutral guidance for everyone, with email code sign-in as the primary alternative. Existing
users can also use that code path. Password recovery remains available through
**Forgot password?**. Returning users who use **Create account** can also set a password after verifying
their email. Reloading during the optional password step continues the already authenticated
session without requiring a password.
Code errors appear beside the code field, with expired or invalid codes explaining how to
request another. Resend confirmation stays beside **Resend email**, above the alternative
sign-in action, and reminds users to use the latest email.
Password recovery confirmation appears directly below **Forgot password?**.
Valid password-recovery callbacks open the reset form even when the auth server returns them
to the homepage. Recovery intent is preserved before the auth client consumes the callback.

Studio opens directly into the shape of the requested page. The first frame shows a generic
destination label and a noninteractive outline of the chat and composer. It reserves the
saved sidebar width without showing navigation controls until they are ready.
It contains no account names, space names, chat titles, messages or draft text. After sign-in
and notification account checks, Studio starts downloading the workspace and resolving access
in parallel. The last space is remembered with its account. Older saved IDs are accepted only
when the account's own workspace contains that space. Home, Team, account settings and team
settings can open while the remembered space is being checked. Studio waits for access to
the selected space before fetching chat history. Once access is confirmed, a direct link
can load messages while the chat list is still arriving.

“Opening Studio…” waits 500 ms so quick returns stay quiet. Other opening indicators wait
300 ms. Content appears as soon as it is ready, with no minimum wait.
For public routes and sign-in, a longer handoff shows Octo swimming above “Getting things ready…”
on the warm paper canvas. Login forms keep their static mark.

A stalled space check keeps write capabilities disabled and offers Retry alongside automatic
access refresh. A failed space list also offers Retry. Only a successful account-wide lookup
with no eligible space can trigger automatic creation. Older servers can still return a space
through team membership. An incomplete list leaves creation to the person using the app.

When a signed-in desktop window is ready, a validated Studio link goes through its router,
including unsaved-work checks. Cold starts, older clients and active Personal Browser sessions
keep full document navigation. A failed desktop document load offers Try again.

Once the workspace is open, loading stays inside the affected panel. File fetching and editor
initialization use the same local status. Indicators announce their progress and respect
reduced-motion preferences. A failed first chat-history load shows an explicit Retry action instead of looking
like an empty chat. Previously loaded messages remain visible during background refresh failures.

Files, Changes, reviews, and settings/management panels download their code when first opened.
Chat and Home remain immediately available with the workspace. Panel downloads keep navigation
and drawer Close controls available, show a local loading status, and offer Retry or Reload app on failure.
Subsequent visits reuse the loaded panel code.

The shared-browser viewer also downloads when activated. Its loading and retry notice keeps
Close, Back to chat, and the browser selector available. Returning to a loaded viewer reuses
its code, and switching to chat or the personal browser keeps an active shared viewer mounted.

An optional timing observer measures Studio startup and chat, space, and team switches; the
public app sends no timing data by default. Its memory buffer holds at most 32 anonymous samples
containing only the operation, outcome, duration, message-count bucket, narrow/wide viewport, and
whether a loading status became visible in the selected destination (`loadingShown`). Samples
exclude identities, URLs and message content. The flag excludes the anonymous startup frame,
silent checks and later background work. Readiness means the selected chat or panel has
committed and had a paint opportunity, including its code download and any requested reading
position restore. Trusted build-time integrations can subscribe and choose their own opt-in transport.
Run-thread tabs use their displayed message count and wait for their parent chat's initial
history. Explicit chat-history retries start a new timing attempt after a failed navigation.

A turn shows one plain-language activity line above the reply: the current step while it runs
("Looking up places…", "Thinking…" between steps) and what the turn did once it ends ("Built the
map, read 6 pages, looked up 14 places"). The line truncates, with its full text as its title, and
once the turn has a step it opens Details, which holds each command and its output, tool calls,
Octo's notes, reasoning titles and plan updates. The line and Details contain no cancellation
controls. See [Chat activity line](Chat-Activity.md).

A writable chat has one square Stop icon in the composer while jobs are live, including thinking
before any command runs, in every view of the chat that keeps its composer: Chat, the chat's
Browser view, a page (a map too) or a file in front. With an empty draft it replaces
the primary send/voice action; with text or attachments it sits beside Send. Active voice
recording keeps its own controls. The icon has an accessible label and tooltip, with the same
touch target as the other composer controls. With multiple agents it opens an agent choice and
**Stop both** (or **Stop all**).
Escape stops the current set only when no dialog, menu, preview, or other interface owns the key.
The Browser view keeps Escape for the browser, so there Stop's tooltip and spoken status don't
offer it. Stopping a turn owned by someone else, or whose owner is unknown, asks for
confirmation. Read-only viewers and historical/lingering previews have no Stop action.

Stop targets the captured job IDs, never the whole conversation as a fallback. Its request goes
out before the chat redraws for it, which then shows a pending indicator, then a disabled Stop icon
until updated job state arrives; accessible labels distinguish **Stopping…** and **Stop requested**.
The controller's answer, sent once the Stop is committed, is such state: the runs it names as
canceled read canceled at once, so the turn's row says Stopped without waiting for their own
records. Controller acceptance
is not a physical executor shutdown acknowledgment; failures and timeouts remain visible with a
retry for the same jobs. Separately queued messages are preserved and remain eligible for normal
delivery; Stop does not pause the chat's queue. It suppresses the selected plan's follow-up when
all remaining workers were stopped. A muted persisted notice identifies who asked
the agent to stop. You can still read the partial reply while the page holds it in the
[draft cache](Architecture.md#progressive-conversation-replies).

**Retry** sends the original request again. If a browser turn finished and Stop interrupted
the build that follows it, **Continue** can restart that build using the same browser findings
for up to half an hour, without repeating the routing or browser turn. Neither action changes the
composer's draft or adds a duplicate question to the chat. History names the save by the original
request. If the controller refuses the action, the button remains available.

Only the original sender can retry a request they wrote. The chat must be idle and writable,
with the stopped turn still the latest and in view. Opening a search result with newer messages
hidden, undoing a change of that request, or sending a new message removes the option. A site's
Ask Octo or an answer to Octo's question cannot be resent as the person's own words.

For local interaction review without credentials or real cancellations, run:
`pnpm --filter @instafy/frontend exec vite --config tests/fixtures/run-stop-control/vite.config.ts --host 127.0.0.1 --port 5208`
and open `/tests/fixtures/run-stop-control/index.html`. The playground uses the real controls with
simulated jobs and transport, including multiple agents, read-only access, failures, and delays.

Settings lists keep their current-space rows visible during refresh. Automation refresh failures
keep previously loaded rows with a persistent Retry notice; explicit access denial removes the
cached rows. Secret and guest directories withhold protected records after a failed access check
and show Retry rather than an empty-state claim. Switching account or space isolates loading
results and closes space-specific editors.

The hero sits on warm paper with a dot grid: the headline, the entries and the scenario chips stack
on the left, and Cub, a pen-drawn octopus, perches on the example window's top-right corner (on its
top edge on narrow windows and phones). He loads after the page has painted, notices the visitor
before the example's first turn starts, lends Octo an arm while Octo works (a short hook from the
window's ledge onto Octo's tile in the roster beside him), squirts crew ink onto the window's ledge
when clicked or tapped, and, apart from the lent arm's taps on Octo's tile, never rests on the
copy, the entries, the chips, the roster or the window's controls. Under reduced motion he stays on one calm frame, and without WebGL a still of him takes
his place. The header sits plainly on the paper. The landing workspace is an example that never
creates a real session and carries no control of its own: the chips in the hero name the three
scenarios and control the example below, the link below it offers to start a session of your own,
and assistive tech reads the chips as a group called Choose a workspace example. Its three
scenarios advance on their own, each after its own task (11 seconds, or 19.4 for launching a
site), so each finished task rests on screen for several seconds first. Rotation waits while the
pointer is over the chips or the example or focus is inside either, holds for 20 seconds after a
visitor picks a scenario, and never runs under reduced motion, offscreen, or in a hidden browser
tab. Picking a scenario always works, and rotation never moves focus or shifts the layout. Octo's
existing thinking animation appears only beside the example's active work and stops under reduced
motion, offscreen, and in hidden browser tabs. Header marks remain static. The roster sits in the
window's top bar. The window keeps one height (from 1184px wide, the height that fits it in the
first view, so its work happens on screen); a conversation starts directly under the views
and, once it outgrows the window, keeps its newest message in view as the chat does. On wide
screens the window shows the conversation with a file or the Shared Browser beside it, as the
studio does when one is open; narrower windows show one view at a time. The expanded rail names
each scenario's space plainly (Finance, Checkout, Website). Each scenario plays one scripted task
inside the example window (a prompt typed and sent, Octo's run, its result landing in Octo's own
message and beside the conversation, then a teammate's reply; with the composer below the fold
the task opens on the sent prompt). Launching a site adds the browser handoff the studio really
uses: Octo posts the preview link and asks to continue in the browser, Ada's press opens the
Shared Browser beside the chat, she ticks routine browsing and approves the preview's site, and
Octo clicks through the page while Kim's pointer is on it; where one view shows the browser, Ada
then taps Chat to read Octo's report and Kim's reply. The example then rests on the finished
frame, which is also what visitors see under reduced motion, offscreen and in hidden tabs.

## Studio Surface
- **Assistant**: conversational control of the workspace, runs, and file changes.
- **Files**: Monaco editor + file explorer backed by the controller workspace.
- **Credits**: team-scoped credits, plan selection, and Stripe-backed subscription management.

## Chat readability

Chat messages separate paragraphs with 16px of space and use a soft background for inline code.
Code snippets longer than 80 characters or containing a newline appear in a bounded, wrapping
block; short snippets stay inline. This presentation preserves the original message and code
text, including punctuation. Existing fonts, line height, heading structure, list indentation,
and interactive file references retain their behavior. Explicit fenced code blocks preserve
their source whitespace and scroll horizontally when needed.

## Header
On wide screens, a slim global rail selects Home or a team. Above the workspace,
the active space picker, Search and the sidebar toggle share the header. The
selected team is visible in the outer rail. Opening search shows the full team/space path for adjusting search scope.
The controls stay in place when the inner sidebar collapses. The adjacent sidebar
shows **Recent chats** above a row of space tools. The heading opens the current
space's full Chats pane. **New chat** sits beside the heading when expanded and
below the Chats icon when compact.
New chat makes a chat at once, here, in the tab bar and in the phone's More menu alike; in an empty
chat the person started (nothing said in it, here or on another device) it stays there, and with
such a chat open elsewhere it goes to that one, so an empty chat never stays behind beside the new
one. Pressed on another screen, such as Machines, it opens the chat at once, and Back returns to that
screen. A teammate's empty chat, or a tool's thread, is never taken over. A private
chat starts from the composer's Invite menu, where **New private chat** lists the space's teammates.
New chat stays available for the active accessible space when another tab, including personal
Settings, is selected. It is unavailable in Activity or when no space in the selected team is active.
Existing saved collapse preferences are preserved.

The space breadcrumb opens all accessible spaces in the selected team, including
spaces that have never been visited in this browser. The same alphabetical picker
appears in the top navigation drawer, the composer's bottom sheet and the desktop
header. It names the team, marks the current space and shows unread counts. More
than six spaces adds a name filter, and long lists scroll within the popover.
**Browse all spaces** still opens the full directory for its management actions, and
**New space**, the picker's last item, opens the same "Create a new space" dialog as the
directory's New space. The rail's **+** is **New team**.
Expanded inline sidebar shortcuts retain their bounded recent-space list.

Desktop tabs list the open space’s chats. Other spaces retain their own tabs. A **+** after the last tab starts a chat in the
current space, and its tooltip names that space. The action stays reachable at the
edge when tabs overflow; mobile keeps its existing New chat controls.

Desktop drawer headings such as Chats, Files and Changes use the shared 14px
medium navigation typography, matching the sidebar labels and workspace tabs.
Their 48px header frame supplies structure without promoting them to page titles.

Desktop Chats, Files, Changes and the Spaces/Teams directory share the docked-pane
header. With expanded navigation each pane's title and primary controls sit beside
the tabs in the same top row. The tab strip starts at the workspace pane's edge,
including after resizing the list. Chats stays open when selecting conversations; its sidebar entry toggles the pane
without changing the current workspace tab. On mobile, Chats remains a destination.
Chats and Files reveal their filters on demand from the header. The Files filter
matches names and paths in already-loaded folders and states that scope beside the
input. Closing it clears the query; Escape returns focus to its toggle. File
breadcrumbs appear only below the workspace root. In Files, expand a Markdown
file to see its headings. Hover over a shortened heading to read the full text.
On mobile, Files shares the navigation header, with secondary file actions in
its More menu. Collapsed navigation keeps these headers inside the pane so the
team and space pickers remain usable. Phone layouts retain their
full-screen lists and navigation.

Narrow layouts use a single working header for the current chat or page. Activity has
its own header with Search and team browsing. The navigation drawer contains team/space
pickers, Home, New chat and workspace tools. Opening it does not change the page behind it,
and its close control stays aligned with the header's open control. Home has its
own row. **New chat** sits beside **Recent chats** and starts a chat in the selected
space. Recent chats scroll above the labeled space tools. In short landscape
windows the whole drawer scrolls together. The ellipsis opens More. Directories and overflow remain
drill-ins with Back, without stacking navigation drawers. Team overview/settings do not
replace a space's remembered work.

On narrow layouts the working header owns the page title. Activity and management pages omit
the repeated title in their content; sections, team filters, scope labels and page actions
remain visible. Files and Changes retain their action toolbar without another copy of the
title. Desktop panels and standalone panels keep their own headings. The mobile header
provides a semantic page heading for assistive technology.

Navigation uses a solid warm off-white surface in light mode and the dark rail
surface in dark mode. On desktop, the selected Home or team icon connects to
the inner navigation with the same soft curve. The outer organization rail is slightly
recessed and the inner controls use the lighter rail surface; organization color stays
in the identity icons and organization label. Activity and Search omit this connection.
The desktop context header and inner rail share a flat surface without a divider
between them. A quiet border follows the working area's left edge, turns through
the inside curve, and continues beneath the header.
Mobile navigation and its team/space directory or More view keep the neutral
background; dimming and blur belong to the backdrop. Content panels remain neutral,
and floating menus retain their separate surface colours and elevation.

In wide desktop browsers, **Get desktop app** sits above the rail profile as
an icon with a tooltip. Compact desktop browser windows keep
the action in the profile menu. It appears only when a verified desktop release is available.
Mobile browsers show **Get the app · Soon** in the profile menu, linking to the mobile
availability section; iOS and Android downloads are marked coming soon. Native apps hide
these acquisition actions and retain their existing update controls.

The space chip opens an anchored picker of all accessible spaces in the selected team,
**Browse all spaces** and **New space**. Spaces appear alphabetically, with the current space highlighted
in its alphabetical position. More than six spaces adds a name filter. Expanded inline
sidebar shortcuts keep up to six spaces selected by recent visits, remembered per account
on this device, and display that set alphabetically.
Compact navigation provides a scrollable chat switcher and a separate Chats directory.

Space icons use the same numbered unread badges as Home and the full space directory:
chats with unread assistant replies for the signed-in user, excluding the visible chat.
Zero is hidden and counts over nine display as **9+**. These badges describe personal unread
activity, not all unfinished jobs or decisions needing approval.

A space without a name is stored without one and reads **Untitled space** on every surface; its
Settings name field opens empty with a hint instead of the placeholder text. Spaces are named
automatically only after the tool or pack a `/skills import` line sets up (for example
**FreeFinance** or **Bookkeeping**), never from a chat's own words, because everyone with access
sees a space's name. A space made from such a `?prompt=` link takes that name when it is created.
While a space is still untitled, a member who can edit it names it at most once per page load from
its first shared chat: the tool or pack that chat's opening import set up. When that chat's
messages are not loaded, only a title that names a built-in connector or pack counts, such as
**Connect FreeFinance** or **Set up Bookkeeping**; any other title may be someone's own words and
names nothing. A newer chat never stands in for the first one, and a space whose chat list is full
(50 chats) is not named this way, because its first chat may not be loaded. Names picked this way
are cut to 60 characters at a word. A name a person chose is never replaced, and a rename made on
another device is read before writing.

Every untitled chat is called **New chat**, in the chat list, its tab, Activity and on every device:
never a number taken from its place in the list, which changed whenever the list did. (Older chats
stored as "Conversation 3" keep that name until they are titled.) Activity rows use a chat's real
name, and a run that belongs to no chat is named after its space. The header's way back from a
settings or utility page is the one exception: for an untitled chat it reads **Back to chat**, so it
is not mistaken for the **New chat** command, and for a titled chat it shows the title, with "Back
to <title>" as its tooltip and accessible name. A new chat holding a `/skills
import` line is titled after what it sets up: **Connect FreeFinance** for a built-in connector or
**Set up Bookkeeping** for any other pack. Otherwise the client of the person who wrote the chat's
opening message names it from that message's first line as soon as it is sent, so the chat has a
name while its first turn runs and after that turn fails: the first sentence that says something,
without greetings or "can you help me" openers, links, email addresses, mentions, file paths or
code, cut to about 40 characters at a word with "…" where it was cut, and without a dangling small
word such as "the" or "for" there. The name holds plain words (letters in any script, apostrophes,
hyphens and ending punctuation) and small numbers (a count up to 99, or a year), and ends before
the first other word: a longer number, a word with a digit or another character, or one longer
than 20 characters. Other slash commands, messages that leave fewer than two such words, and
messages that mention a password, PIN, login, secret, token or key, or hold a known key prefix or
a long run of letters and digits, stay **New chat**. When the person has a default AI credential
of their own, the controller's model title then replaces that name once, unless someone renamed
the chat meanwhile. Names come only from the opening message, never a later reply, so a chat whose
earlier messages are not loaded stays **New chat** until they are. A message that only greets or is a
single word ("Hello", "Hey, can you help?", "Test") is not the opening one: the first that says more
is, whoever wrote it, so a chat that began with "Hello" is named after what was asked next. A chat this tab opens by its
address, learns of from a single incoming message, or rebuilds from a saved draft, is not titled
until the chat list has confirmed its title.

**Chats** lists the space's 50 most recently active chats. An older one still opens, with its own
name, agents and goal, from a search result, a link or a reload: the list request names it
(`includeIds` on the controller's `GET /projects/:id/conversations`, at most 20), as it does for as
long as that chat is on screen. When a chat is gone, or the person cannot read it, Studio says that
it isn't available. Opened from inside its space, it leaves the chat on screen as it was. Opened by a
link, or lost while on screen (deleted, or made private), it becomes a **New chat** in its place that
keeps the unsent text with the options chosen for it, and stays private if it was. The words the lost
chat never got come back too, and none of them goes out by itself: a message that was on its way or had
failed, what waited on this device to go out there, and a queued message that was being edited return to
the message box, or to **Next draft** beside other unsent text. No other chat takes its place or the text
in it, and this device forgets which files and previews were open beside the lost one. An address that
still names the lost chat does not bring it back.

A chat started on another device or with a tool never takes the place of one here that holds unsent
text: it is added beside it.

## Scoped search

Focusing Search opens a temporary results page, keeping the workspace mounted so drafts,
tabs and scroll survive dismissal. Desktop search uses the same input and context chips
before and after focus. Narrow layouts open one full results screen and return focus to the
Search button when dismissed. Escape/Close returns to the workspace; Android system Back
also closes search. Selecting a result opens its normal Studio destination.

Search starts within the working space. Empty Backspace broadens it to the team, then all
teams; chip removal buttons and the Scope selector provide the same controls. These changes
do not switch the working space. Activity starts across teams. Personal settings opened with an
active space retain its navigation and default search context; without a space, they start
across teams. Clicking a team/space chip's
picker still performs normal navigation. Desktop dismissal clears the query and restores the
working scope.

Search reads authenticated accessible-space and conversation summaries. It matches recent
chat titles, opened file paths, file names from already-loaded Explorer listings in the
current space, and space/team settings or automation destinations;
it does not search message bodies or file contents. Reads cover up to 200 chats per space
and 40 spaces per request, with explicit coverage, loading, error and retry feedback. Results
initially show 100 rows with Show more; queries still match the full retrieved set. Unloaded
folders are not searched. Explorer listings contribute only safe relative paths in memory;
switching account, working space or workspace origin discards that metadata. Search never
starts runtimes or reads files in the background. Scope/account changes and access refresh
discard stale results.
File results wait for the authorized destination space to hydrate. Listed files open through
the normal file loader; later navigation, account/access changes and workspace-origin changes
cancel pending reads before they can update another workspace.

## Team experience

The global rail keeps Home fixed above a scrollable team list, with New team,
Browse teams and the account controls below it. Browse teams shows the signed-in
account's accessible teams and spaces; it is not a public team directory.
Invitation links continue to use the existing invitation acceptance flow.
Home uses the static Instafy mark with an **Open Home chat** label and tooltip,
in dark ink on light surfaces and white on dark surfaces. A curved background
connects the selected Home or team icon to its sidebar.

The team chip opens an anchored menu for Switch team, Team overview and Team settings.
The space chip beside it changes the working space. The expanded sidebar keeps
Files, Changes, Automations and More in one labeled row. More opens Activity, Extensions,
Secrets, Skills, Your AI, Machines and Credits. The collapsed rail uses available height
to place secondary tools above More. The desktop space picker shows only
the selected team's spaces; Browse teams retains the full team-and-space directory.
Activity hides team tools. With multiple logins the expanded desktop sidebar keeps the
shared recent list available alongside the active account's Activity feed. With one login
Activity uses the full width. Personal settings opened alongside a space keep
the sidebar and its saved expanded/compact state, while profile changes remain account-wide.
Personal settings without an active space use only the global rail.

An empty team's overview and settings can be selected independently of the
current project. They do not display the previous team's space tools or activity.
An unavailable team does not silently fall back to a different team. Personal
spaces have their own overview. Team and Activity context is represented by `teamId` in
the URL, while workspace tools remain scoped to the active project's team.
Returning from Activity restores the team's last visited work in the current window;
browser Back retains its normal chronological history.

**Team** connects the selected team's people, accessible spaces and recent work. Agent profiles
appear only when observed in activity visible to the signed-in account. This is a recent activity
view, not an inventory or health check of every worker. Private conversations keep their existing
access rules. A completed turn does not certify that its task was fixed or released. Opening Team
does not advance the Activity visit marker.

**Team settings → Team profile** exposes the name and picture together. Owners and admins can
edit them; other roles can see why editing is unavailable. Team selection is independent of the
active space, so a new team can have its profile set before it has any spaces. Both New team
entry points offer an optional picture; an upload failure can be retried without creating another
team, or the user can continue without the picture.

Space settings offers **Space appearance**, with an optional emoji and color. These persist with
the space and appear in navigation and the space picker. Existing spaces keep an initials fallback;
editing uses the existing permission to write to the space.

**Your AI** identifies account-owned connections and agent profiles. The Team view shows their
visible work; it does not expose or transfer another person's provider credentials.
In **Your AI → Connections**, a personal ChatGPT account shows the remaining percentage
for each usage window, its reset time when known and when the provider last reported
usage. **Conversation members** shows the tightest current limit beside the agent.
A window drops out once it resets. If there is no current reading, Connections shows
**Usage unavailable**. The next provider report refreshes the figures.

During browser login for ChatGPT, a connection failure or timeout while Studio checks
for approval leaves the current device code pending until its deadline. Keep the dialog
open. Studio continues checking without asking for another code. If the account
is already at its usage limit, Studio keeps the connection and lets you know
you can switch accounts or wait for the reset.

## Switching teams and chats

The team switcher opens the most recently visited space in the selected team, falling back to
alphabetical order. Accessible spaces are cached for the signed-in user during the app session,
so changing teams can use the existing list immediately. Authentication, access changes and
returning to the app refresh discovery in the background. First-time discovery still needs the
controller. Failed discovery preserves the saved list, retries three times with backoff, and
offers Retry. The current-team indicator changes when the destination space becomes active
or the selected empty team's overview opens.
An unmatched space search shows **No matching spaces**, distinct from an empty space list.
Space discovery, organization lists, access summaries and conversation lists have a 10-second
deadline covering authentication and response reads; navigation cancels superseded reads.
Failed conversation-list reads show an error and Retry after the first failed attempt while
automatic recovery continues. Cached chats stay visible during refresh failures.

On desktop and wide browser layouts, **Browse teams** and the space picker open in the same resizable side
panel as **All chats**, Files and Changes. These panels share one slot, so opening one
replaces the other while the current conversation stays visible. Team and space selection
keeps its existing grouped list; choosing a space closes the picker. The close control or
Escape returns to the sidebar. On narrow layouts the picker remains a drill-in inside
navigation, with Back returning to the recent chats list. Browser history remembers the
picker through `workspaceTab=workspaces`.

Open conversation tabs are remembered per space in the current browser. Reopening Studio
without a chat link resumes the selected tab, including a preview or an unsent draft.
The composer waits until Studio knows which chat to reopen. You can type while its messages load.
An unsent draft in another tab stays there while the selected chat loads.
If that chat is unavailable, the usual selection applies. Previously loaded chat
history stays visible while refreshing, including when a refresh fails; transient failures retry
without replacing saved messages with an empty conversation. Recent history is cached in memory
for up to 30 inactive minutes. Inactive chats share a budget of 10 conversations and 8 MiB of
estimated serialized payload, with at most 20 pages (about 1,000 messages) retained per chat.
The least recently visited entries are released first. The active transcript can load additional
pages while being read; leaving it applies the inactive budget. This is a payload budget, not a
cap on total browser memory, and histories are not persisted to disk by this cache.

Studio shows available messages even if the participant list is still arriving or the first
page leaves empty space. It can fetch earlier messages in the background while keeping the
visible reply in place. A slow fetch shows “Loading earlier messages…” above the conversation.
After a restart, the desktop and mobile apps reopen a saved chat where you left off, including
a preview tab. Choose **Jump to latest** to skip loading earlier messages.

Rapid revisits reuse cached data immediately. While visible, the selected chat refreshes its
newest page every 10 seconds. When a full page of messages has arrived, Studio reads one more
page before updating the transcript to keep the reader’s place. If there is still a gap, earlier
history loads on demand from the new cursor so intervening messages cannot be skipped.
Superseded reads are canceled, each read has a 10-second deadline, and sign-out,
account changes or explicit access denial release the affected protected history.

Long transcripts reuse measured row heights and defer offscreen plain-message bodies near the
visible window. Interactive cards remain mounted, and message shells keep scrolling stable.
Geometry is weakly associated with cached messages rather than retaining another history copy.
Draft edits do not retokenize unchanged message content. Browser Find, text selection, and the
keyboard/screen-reader action to read all loaded messages expand the full loaded transcript;
browsers without searchable hidden-content support keep the full renderer.

Reading position follows the first visible message and its offset, including after closing Search,
resizing the sidebar or trimming cached pages. When text wraps at a new width, Studio keeps
the same relative position within a long reply. If the message is no longer loaded, the view
starts at the oldest available message, where earlier history can be requested. Conversations
left at the bottom keep following new messages until the reader scrolls up. If a reply
finishes while you’re in another tab, reopening its tab picks up near the last text you
saw, just like **View** on the reply notification. If you left during **Thinking…**
before the first word appeared, both open at the beginning of the reply.

When you quit Desktop while reading a saved reply, reopening the same tab returns to
that place if the message is still available. A reply grouped with an agent’s work uses
the saved message ID and the offset within the turn. Desktop stores no reply text for this.

## Conversation views

**Home** opens the current account’s [personal space](Space-Connections.md)
directly in its default private chat. The first Home press creates the space.
Accounts with a previous Home shortcut can open the original chat or create
a personal Home. Back returns to the previous page. Each eligible space
has its own **Connected spaces** settings.

**More → Activity** has a global header with its title and Search, without the
last space's breadcrumb. When reached from elsewhere in the signed-in session, a back arrow
returns to that exact page and history visit, including after changing Activity filters. A direct
Activity launch has no return arrow. Mobile keeps the account menu and a separate grid button for
browsing teams and spaces in the same row. Team filters live in Activity and still determine
search scope, starting at All teams. Continue working offers the current accessible chat with
its team and space, restores its conversation views, and follows the selected team filter.

On desktop, the top navigation row and inner sidebar share a flat neutral surface, with the
organization name visible on wide layouts. Organization color remains in its identity accents. Open-chat shortcuts in that row span visited spaces within the selected
organization. When more than one space is represented, each shortcut includes its space name.
Selecting a shortcut navigates to its space and restores that chat's remembered view; changing
organizations shows that organization's own shortcuts. Chats remains the full directory.
Preview chats can be kept open with the pin action or a double-click, and closing a shortcut
does not delete the conversation or its draft. The per-space tab lists remain authoritative;
a per-user browser-session cache holds only the references and labels needed to display
background spaces. Inaccessible spaces are excluded, and a resource reference that is no
longer available falls back to its chat. Background shortcuts do not claim live unread counts.

Participant avatars sit in the selected chat's neutral view bar, above the chat pane when a
resource is shown alongside it. They open the existing participants panel. Compact layouts
show one chat title beside the participants and omit the desktop shortcut strip. While a saved
chat reopens, the title stays blank until its name is known. Compact headers show fewer
avatars with a count for the remaining members. One view bar holds
that chat's files, Browser, Git reviews, diffs and run threads. Files opened from the explorer or
search join the selected conversation's views. Selecting a chat from Chats, or returning from a
shared tool such as Settings, restores its last selected view. Explicit conversation, message,
run and review links still select their requested destination rather than a remembered view.
The **Recent chats** heading and the compact **Chats** icon open the same space history.
On compact screens this dismisses navigation and opens the full Chats destination.
On desktop it toggles the docked explorer. Each chat menu retains New thread,
Rename, lifecycle actions and, for private chats, Invite teammate.

On compact screens, tapping the conversation title or the chat icon beside the
composer opens the same picker. It merges recent chats with open tabs, including
unsent drafts. Tabs keep their draft, reply and approval indicators. The current
chat is highlighted. Selecting it closes the picker. With more than six open tabs
a filter matches chat titles, spaces and account emails. Closing the picker clears
the filter. The space picker and the full history stay available while filtering.
Page titles such as Files and Chats remain plain headings.

The conversation workspace uses one compact header below the desktop breakpoint, including
Chats, Files and Changes. The page or conversation title has a small team/space caption;
the full team and space pickers remain in the navigation drawer. Participants or page actions
stay beside the title. Home, Search and chronological history remain available in More, without
stacking a second context toolbar above the workspace. The single header owns the safe-area inset.
Opening navigation from the header keeps its close control in the same top-left position as
the workspace's open control. The composer opens the bottom-sheet presentation described below. The drawer shows a labeled Home action beside New chat below its team/space row.

Open reviews and runs are retained across chat and space switching for the lifetime of the
Studio session, scoped to the signed-in user and space. Closing an active review or run returns
to a view in the same chat. After a reload, a review or run can reopen via its URL. The saved
conversation layout excludes reviews and runs.
They close with their chat when it is lost while on screen (deleted, or made private), and so do its
diffs and the sheet in which compact screens show a review. If one of them was in front, the
**New chat** in its place is shown; someone on another page stays there. Back, or an old link, does
not open them again.

The expanded desktop navigation is 224px wide so the team/space picker remains readable,
with a resizable Chats/Files/Changes pane
starting at 280px. Its saved pane width is separate from the existing navigation's preference.
This changes how work is organized, not runtime ownership: it creates no isolated runtimes,
Git branches or copies of files.

Within a conversation, Browser, files, 3D models and site previews share a resource pane.
With at least 1024 CSS pixels available to the conversation,
Chat and its existing composer stay alongside that pane. A keyboard-accessible divider adjusts
the width; **Show one view** switches back to tabs. Narrow layouts use the same views as tabs,
without remounting the browser or composer on a resize.
Below the desktop navigation breakpoint, Chat, Browser and file view tabs sit directly above
the composer. They share its measured safe-area/keyboard placement and remain reachable when
scrolling; a chat with no other views adds no row. Wide layouts keep the view bar at the top.
The view tabs fit their labels in the composer's top toolbar. **Chat** stays on the left
while the other tabs scroll. Returning to Chat brings a pending browser approval into view.
Each tab retains its 44px minimum touch height.
Conversation-owned screens without a composer retain their header view bar.
Chat and Browser share one conversation composer and draft. In a single Browser view, AI
requests use the current browser context; selecting Chat returns to the conversation history.
The Browser view contains its webpage tabs: compact browser controls expose a numbered tab
picker beside the address when more than one page exists. Compact Browser options groups Back,
Forward and Reload, keeping room for the address and page picker. A message goes to the
chat's own tab, which that picker chooses; the chat does not repeat the tabs in a strip of its
own, and its view never shows another chat's page. The Browser view tab names the chat's tab in
its tooltip and accessible description, and
shows a violet dot ("Octo is using the browser" to screen readers) while the agent uses the
browser. While a browser is open, the composer's **Ask AI for a new tab** action prepares the
next AI request to ask for another page; it does not immediately create a blank browser tab. A removable **New tab for the
next message** token above the input makes that pending intent visible.

Returning to a saved chat restores its open documents, models and previews, the selected view,
split preference and divider width. Each Studio tab keeps its own layout. A new window in the
same browser can recover up to 50 recent layouts, scoped by account, space and conversation.
If Browser was in front, a new window starts in Chat. Draft-only chats stay in the current tab.
Closing a file view leaves the file and its workspace draft intact. The layout stores file
references and preview IDs and names. It excludes file contents, viewer addresses and credentials.

An open map or site can show its current page title alongside the preview name in the viewer,
tab and [composer](Artifact-Context.md). The live title lasts only for that page. Changes to
separate documents or models in the same chat keep their [file labels](Chat-Activity.md).

Resource tabs use the workspace tab icon, dirty marker and close control, with a quieter
underline to distinguish them from the outer workspace tabs. With a mouse, a view's close control
shows on the selected tab, and on another tab while it is hovered or holds keyboard focus; on a
touch screen, which has no hover, it always shows. Reopening a file keeps its place;
closing the selected file selects the next neighbor, then the previous one. Closing a background
file keeps the current selection. Arrow keys, Home and End select views; Delete closes a focused
file view and restores focus to the selected view. Duplicate filenames include their parent path,
and overflow arrows reveal additional views. Divider movement previews live, saving the width
when the drag ends; keyboard adjustments save immediately.

The Browser view tab has the same close control, and Delete closes it too. Closing it closes only
the chat's view: the browser, its pages and any turn Octo is running in it go on, and the machine
it runs on stays the chat's for the next open. Chat comes forward when Browser was in front and
the next view takes its place beside Chat; focus moves to the selected view, or to the chat itself
when no other view remains. The chat keeps the view closed, after a reload or in a new window too,
until the browser is opened there again: **Open browser** in the composer's "+" menu, a turn's or
a card's browser button, or Octo pausing on the person's own fields brings it back. While it stays
closed, Octo opens no browser there by itself; its browser cards wait for a press.

An explicitly shared native browser tab keeps sharing when its resource pane is hidden. A new
share still starts from the visible browser; stopping it, releasing its owner, switching account
or project, and losing access retain the existing revocation rules. Switching conversations
releases native ownership: the Desktop host still supports one owner browser, so this layout does
not create multiple independent native browser sessions. Shared browser runtimes retain their
existing session identities. Agent jobs retain their original conversation and runtime bindings.

## Navigation and reading positions

Studio uses the browser/React Router history in every shell. Back and Forward retrace visits;
**Open parent conversation** opens the parent as a new visit, and **Home** opens your private Home chat.
Desktop shells expose explicit Back/Forward controls because they do not have a browser toolbar.
Touch layouts below the desktop breakpoint keep three bottom destinations (Home, Chats and
Spaces) only on those overview screens, in both mobile web and native apps. Chats opens the
full history overview, not the compact picker. Conversations (including empty chats and job
threads), editors and settings details have no bottom navigation row. The full history overview
owns its destination bar rather than covering a second one underneath it.
The current destination has one compact rounded accent surface around its icon and label.
Hover and keyboard focus follow the compact icon-and-label group while the full column stays
tappable. Keyboard focus uses a clear outline, separate from the filled selection indicator.

In compact conversations the chat picker opens as a bottom sheet on both touch devices
and narrow browser windows. A single blue dot on the composer’s chat button signals an
unread chat in any signed-in account. Home, the team and space controls and Search
stay along the bottom of the sheet as chats scroll. Home shows the current login's
unread count. Open the space menu for individual space counts. The space name
in the bottom bar shows a chosen picture or icon and omits the automatic initial.
The sheet opens with up to five recent chats where space
allows. Scroll the list or drag the handle up to see more. **New chat** sits
beside **Recent chats** at the top. The heading opens the current space's full
history. When only open tabs are available the heading reads **Open chats**.
The top-left drawer also includes space tools and account controls.
Both presentations share navigation history and team and space pickers.
The sheet leaves the current chat and draft underneath, dismisses by tapping its handle,
backdrop, Escape or a downward drag on its handle, and returns focus to its opener. It stays
above the visible keyboard and respects the bottom safe area. No extra composer row is added.
The handle is also a keyboard-accessible Close button. With it focused, the
Up and Down arrows expand and shrink the list. Team and space drill-ins retain a
bottom Close control while the main toolbar is hidden.
The header keeps the title and shared navigation drawer control;
chronological Back, Forward and return to search results remain in its More menu. Other compact
conversation-workspace areas also keep history in More. Activity, team and account pages retain their
global Home/team/profile controls. Secondary actions, including settings access and new chat,
remain in the working header menu. Global touch pages offer Back and Forward in a compact
history menu beside the profile action. Opening either menu leaves the forward route intact;
opening navigation itself creates a drawer visit.
Ordinary desktop web keeps its browser controls. App controls do not leave the app from its
first known entry; Forward becomes available after visiting a later entry in the current mounted
session. The separate Personal/Shared browser has its own page history.

The mobile drawer keeps team selection and space navigation in one surface. Search does not
autofocus or summon the keyboard on opening; its results stay scrollable when the keyboard is
visible. Back from a drill-in returns one level, and Close returns to the underlying visit.
Opening or dismissing navigation preserves the current Chats, Files or Changes view;
Escape dismisses only the topmost layer and returns focus to the navigation trigger.
The global team button opens its picker directly as one drawer visit, so Back returns to the
global page. Opening that picker from inside space navigation adds a drill-in instead.
Selecting a destination first collapses the owned drawer history and then pushes the destination
once. A different space never inherits the old chat or browser-session target; Back restores the
previous work. Team settings and empty-team overviews retain the selected team independently
of the loaded space. Desktop resize closes the mobile history branch.

The overview dock yields space when a focused text editor and actual viewport occlusion indicate
a software keyboard. Focus with a hardware keyboard alone does not hide it. Chat never adds the
dock, before, during or after typing. The composer keeps its existing editor/control tree and owns
its bottom safe area; no extra Home shortcut or floating navigation control is added to it.
Detection uses viewport geometry, not native keyboard settings: floating keyboards that do not
resize the viewport cannot be reliably inferred. Physical one-handed comfort and iOS accessory-bar
clearance still require device testing; automated target-size checks do not establish thumb reach.

Switching chats through the open tabs or chat history resumes the last reading position in
that conversation. Back and Forward still restore each visit independently. Positions are scoped
to the signed-in account, space, conversation, job thread and artifact filter. Message links open
their target and Jump to latest follows new replies. Restoring a route waits for the matching
space and conversation. A late response from a previous space must not select that chat or
rewrite the destination. Drafts remain conversation-owned and are not restored from history,
put in URLs or shared with other clients.
Navigation history and reading positions stay local to each client, even when clients collaborate
in the same chat or remote browser session.

Back and Forward keep up to 200 chat visits and 200 panel positions in memory until reload.
Chats use message anchors and offsets. Ordinary panels use scroll coordinates and wait up to
ten seconds for delayed content to become tall enough.

The desktop and mobile apps also save up to 50 chat reading positions locally across restarts.
These records contain an account-scoped chat key, message IDs, a timestamp and layout measurements.
Message text stays out of these records. Returning to the bottom clears the saved position.
When you switch chats during a live reply, the app remembers the length and height you
saw and a hash of the job ID. After a restart, it uses that progress only if the same
reply has finished.

On mobile, the sidebar and its Team & spaces/More drill-ins have history entries. Back dismisses
one level; selecting a destination first closes that sidebar history branch and then opens the
destination once. Android's keyboard dismissal remains platform-owned. Native-aware dialogs use
one prioritized Back listener so one press cannot dismiss several registered surfaces at once;
this does not make every application dialog history-aware.

This does not restore an entire
editor session: file and panel tabs currently carry across space switches, while file selection
and explorer state reset for the destination space.

A desktop workspace-picker URL remains the same visit when the window becomes narrow; its
mobile presentation does not add a sidebar-history entry. Dismissal returns to the known prior
app visit, or removes only the picker from a direct-entry URL. Ordinary mobile sidebar drill-ins
still use their own one-level Back behavior.

**Recent chats** uses chat activity and local visits to pick eight conversations
across signed-in accounts. It also shows older unread conversations. The desktop
sidebar orders them by chat activity. Opening a chat leaves it in place, while
a new message can move it up. An older unread chat stays visible while you read it.
Each row shows the chat and space, with an email only for another login. A blue dot
means unread. Full history, Home and Activity stay scoped to the current account.
While a mobile picker is open, updates change dots in place and new rows appear at
the end. Reopening uses the latest order. A failed request offers Retry and leaves
other accounts' rows available.

Selecting a row opens a preview or focuses its existing tab. Another login's
row first checks that the account still has access, then switches to the
addressed space and chat. See [Multiple logins](Notifications.md#multiple-logins-on-web-and-desktop).
The full history reveals search and status filters from its header, alongside
New chat and a desktop Close action. A non-default filter changes
the heading and marks the filter icon; counts live in the filter menu. Starting a chat clears
the search and returns to active chats. Per-chat actions, including closing an open tab,
live in its More menu.

On compact screens, switching chats takes two taps. Open the picker and select a
chat. The title still opens the picker while scrolling hides the composer. On wider
layouts, the Chats button opens the full list beside the active workspace tab.

Browsing existing chats through recents, history or browser Back reuses one preview conversation
tab per space. Wide layouts show its title in italics. Reading, scrolling and focusing the
composer keep it replaceable. Typing, attaching a file, starting voice input or sending a
message keeps the tab open; **New chat** also creates a tab that stays open. Double-clicking a
tab, dragging it or choosing **Keep open** from its menu does the same explicitly. Chats with
drafts, queued or running work, or open job threads remain protected. Replacing a preview only
changes the tab: the conversation remains available in Chats. Previously open tabs stay open,
and the preview state is remembered per space alongside them. Mobile chat selection uses the
same preview behavior without adding another step to the two-tap switching flow.

All workspace tabs can be reordered, including panels such as Machines and Settings and run
threads. Select a tab and drag it to its new position; keyboard users can press Space to pick
it up, use Left/Right to move it, and press Space to drop it or Escape to cancel. Chat title
and unread updates preserve the order of tabs across different kinds of content.

## Activity

**More → Activity** separates **Unread** conversations from **Recent activity**, using flat rows on the
shared panel surface. Failed runs retain a warning icon and a concise failure label while
remaining markable as read. A run someone stopped reads **Stopped**, with no check mark: the
controller records the stop (`run.stopped`), so the chat's row never shows an earlier run's
**Run finished** in its place. A completion, failure or stop retires the matching running entry, and
so does the end of a run that had nothing to tell (`run.quiet`), which has no row of its own. A failed
run is read with its chat: its notification names the row's status but never keeps the chat under
**Unread** once the chat itself is read, and a failed run in no chat is not listed. Nor is a read
update about a chat Activity cannot name, unless it shares that chat's row. A row from a
space other than the open one names its space.

Activity lists each chat once. An unread chat is under **Unread** only, so **Continue working** does
not repeat it, and comes first there when Continue working gave way to it; **Recent chats** leaves
out both; and **Recent activity** leaves out every chat listed above it, stepping aside rather than
reading "Quiet so far" when that leaves it empty. A chat listed above that is running says so on its
own row ("Run in progress"), in place of its In progress row. Rows that follow each other for the
same chat read as one row, the chat's newest state, with no count of the updates behind it: opening
the chat shows them. Past rows that follow each other for different
chats that would read exactly the same (the same name, space and last update) show as one row that
counts the chats and opens the newest; the others stay in Chats. A row never calls an update new:
only **Unread** lists what is unread.

An unread chat's row quotes the newest thing said in it, with the face of the person or agent that
said it, when the page has the chat. Where it does not, the row leaves the words out: a notification
carries none, and an older reply is never quoted under a newer message's time. An agent's steps and
a goal's or an automation's own prompts are not things said.

Narrow panels initially show four unread rows with **View all**; wide panels show up to
eight. Previews can wrap to two lines in narrow panels. When team filters are available,
**All** consistently labels rows **Organization · Space**, even when the loaded page contains
only one organization's activity. Selecting an organization omits its repeated name and keeps
space labels when the feed spans multiple spaces. **Earlier activity** marks the previous
visit boundary; it does not imply that every unread conversation has been read.

Team filters apply to loaded history. When older pages remain, an empty filtered view offers
**Load older activity** rather than implying the team has no activity. Loading failures keep
existing rows visible and offer **Retry**. New chats use the top-bar action, with **Start a
chat** also available in the first-use empty state.

## Settings and skills

Settings categories use a side list when the settings pane has enough room. Opening a
workspace side panel can switch this to a compact picker without changing the selected
category or resetting the form. Form fields and member controls respond to the available
content width as well. Space settings categories follow the URL; returning to Overview
clears the category parameter. Team, space and profile categories and available Voice & audio
subsections follow the URL. A distinct section adds one visit, selecting the same section is a
no-op, and browser Back/Forward and reload restore the selected section. Filters and form edits
do not add history entries.

Settings cards use the shared Studio surfaces and control styling. Lists own one internal
gutter, invitation counts stay beside their heading, and narrow profile forms place Save
below the helper text. Secrets has a labeled **Create secret** action.

Personal profiles include a display name, picture and optional **About** introduction (up to
500 Unicode characters). About is plain text, saved explicitly with the other profile fields,
and can be cleared. A teammate's avatar or name in a conversation or the participants list
opens their profile card; the card shows public profile fields only after the controller
confirms both people still have access to the selected space. Narrow screens use the shared
compact profile dialog, while desktop uses an anchored card. Profile cards are not a public
user directory and do not expose email addresses.

Agent profiles have the same optional **About** introduction. Their separate **Style guidance**
field continues to influence responses; About never enters runtime prompts. Agent profile
cards fetch public fields by exact agent ID and space, with current access required for both
the viewer and the agent owner. A cleared bio disappears from the card.

Lists that mix people and AI mark each AI's name with a quiet **AI** word: the mention picker's
rows, the participants list (which heads its agents **AI**, or **Machines & AI** when it groups
them by machine), the Shared Browser's participant list and agent profile cards. Thread rows and
sentences never carry it; there the rounded square face says it. AI faces and controls with an
accessible name add ", AI" to it, so a screen reader hears "Pia, AI".

Every AI other than Octo that has no picture of its own wears one of Octo's hatchlings on Octo's
tile ([Octo's hatchlings](Brand.md#octos-hatchlings)), and no AI face carries a gradient or an
initial. Plan helpers and saved agents wear one of eight numbered faces. A row's face comes from
the seed it carries, on every surface that draws the row and on every reload. A chat draws the
viewer's own saved agents from their current profile, so a newly picked face shows there at
once; another member's agent keeps the face each of its rows was stamped with, and only its
profile card shows a face picked since. A plan's workstream chips show each helper's face before
its task label. In a narrow chat, agents working together share a single “working” label
beside their names. If some are queued or waiting for approval, the status shows separate counts.
Stacks of faces (the typing row, a thread's branch row and the header roster)
never draw one face twice: a repeat folds into the stack's count, the typing row's "3 working"
or a "+N". Two AIs that share a handle, such as two members' @pia, each show their own face in
the transcript. Two members' Octos are two speakers in the same way: back to back, each one's
reply shows Octo's tile and name. An AI known only by its handle (one a chat names that the
viewer has no saved agent for, in the mention picker, the header roster and the participants
drawer alike; the AI on a mention chip's profile card; or a thread's owner before any of its rows
carries a face) wears the hollow hatchling, unless it is Octo or, in a chat, one of the viewer's
own saved agents.

When reopening a saved chat, Studio briefly keeps the loading indicator while it checks
who is in the conversation. If a saved reply could be from your Octo, Studio also checks
the assistant’s identity before showing the messages. Both checks share a 1.5-second limit.
If the assistant lookup fails or the time runs out, names stay visible for this visit.

The Studio corner-radius scale uses 6px for compact search scope chips, 8px for menu rows,
12px for form controls and profile actions, and 16px for cards and dialogs. People's avatars
remain circular, every AI's face (Octo's included) is a rounded square tile
([One rule for faces](Brand.md#one-rule-for-faces)), and settings category tabs retain their
flat underline. Default selects match input heights: 44px for narrow/touch layouts and 38px
for wider fine-pointer layouts; explicit compact selects keep their existing size.

On mobile, installed skill titles open the skill file directly, the enable toggle remains
visible, and other actions live in the row menu. Skills uses a flat installed list on the
page surface, with separators between rows. Wider layouts retain direct row actions.
**Import custom skill** sends the same `/skills import ... --start` line as the composer,
into the current chat, and keeps you on the Skills panel.

Automations uses a flat empty state on the shared panel surface, with a labeled
**New automation** action and a short explanation of scheduling.

## First run

An empty space opens with the getting-started card in the chat, at message weight. Its AI step
is one decision: **Choose your AI** with **Start with Instafy AI** ("Uses credits.", or the prompts left
today when there is a daily cap) and **Connect AI**. Instafy AI is paid for with credits, so the card
never calls it free. When it is paused the heading stays, the line reads "Instafy AI is paused right
now. Connect your own AI to start; you pay for it directly and Instafy adds nothing." and **Connect
AI** is the one button. The same verb names the act
everywhere: **Connect AI** on the card and in the gate, **Add AI connection** as the modal's
title, **AI connections** as the AI panel's heading. When Instafy AI is offered the line ends
"Next: pick a tool, or just type.", which is what the step below actually asks. Once settled, a
status line above **Start with a tool you already use** names what will answer ("Using OpenAI
API key" or "Using Instafy AI · uses credits") followed by **Change AI**, which reopens the AI
step for Instafy AI and opens the AI panel for a saved connection.

**Connect AI** says what it offers. Where Instafy Desktop can set Claude Code up on this computer, its
line begins "Use your Claude Code login on this computer", and the modal lists that choice first: one
press turns it on, with Desktop's consent, for the agent that answers here
([Your AI's row and wording](Local-Engine-Turns.md#54-your-ais-row-and-wording)). A Codex login that
Desktop finds here is named the same way.

A person whose agents run on their own Claude Code has no AI to connect, so the card skips that step
and reads "Using Claude Code", with **Change AI** opening that agent's settings. It offers only
**GitHub** there: Claude Code can't set up the other tools yet, which the connect sheet says when one
is picked elsewhere, with **Choose another AI**
([The agent's AI](Local-Engine-Turns.md#52-the-agents-ai)).

Typing or sending with no AI connected shows one sentence in the chat, "Connect AI to send this.
Your message is kept.", with a primary **Connect AI** that opens the Add AI connection modal and,
while Instafy AI is available, **Use Instafy AI** ("Use Instafy AI (20 a day)" when there is a daily
cap), never "free", as on the card. "Just chatting with
teammates? Turn the assistant off." appears as a quiet caption below only when the space has
more than one member. The draft stays in the composer. A press on an answer to Octo's question has
no draft to keep, so there the sentence is "Connect AI to send your answer, then pick it again.",
without that caption ([A question with buttons](Chat-Activity.md#a-question-with-buttons)). Any
other button that sends something for the person (Retry, Undo, Resume on the goal bar) shows
"Connect AI to do this, then try again." the same way (`usePressNeedsAi`).
Switching the assistant on with no AI connected shows the same hand-off in the chat: no provider
list is drawn there, **Connect AI** opens the modal. A connection that needs signing in again is
named where a turn failed on it, with **Manage AI**, and nothing else opens for it. An Octo that uses
Claude Code needs no connection, so it switches on at once
([Local-engine turns](Local-Engine-Turns.md)).

The workspace step is four lines: the AI status line, the heading **Start with a tool you
already use**, one wrapping row of the tools that can be picked today, and the closing line
"Or just type what you want below." The row is outline chips of a mark and a name: Notion,
GitHub and FreeFinance, ending in a **More tools** link into the Connect sheet.
Every chip leads somewhere: a tool whose pack is
not published is not on the card at all. The card carries no action cards and no separate
**Connect a tool** caption, and nothing on it sends a message or writes into the composer.

The blank path is the composer itself, which is already on screen asking "Ask for something…":
the closing line points at it, the send button enables on the first character, and typing folds
the card to one row, **Notion**, **GitHub** and **More tools**, which unfolds when the draft is
cleared; history and dismissal hide it as before. The collapsed row is the full row's first tools
in text form, under the same names and in the same order, so typing only drops tools from the end.
Where the repo import is the only tool, the row shows its whole name, **Import from GitHub**.

A member without write access keeps the heading, the closing line and the **GitHub** chip,
whose press opens the import form and sends nothing. The skill chips and **More tools** are
dropped, because their press ends at **Connect**, which sends.

## Composer

The composer uses one compact, rounded writing row on phones and wider screens. It grows
with the draft, then scrolls within the editor. Image upload and other message tools live
in the `+` menu.

On compact touch layouts, an icon-only **Back to chats** control sits at the left of the editor,
with `+` and the primary microphone/send action at the right. The surface has 28px corners and
14px side insets, increasing up to 18px when a bottom safe area is present; it retains the
existing keyboard-aware bottom safe area. The editor stays
mounted as its draft and primary action change, and longer drafts still grow upward normally.

**Connect an AI** in the composer `+` menu, after **Connect a tool**, opens the Add AI
connection dialog that Your AI opens: a ChatGPT sign-in or an API key, each of which
gets an agent of its own. Like **Connect a tool**, it is hidden while the space is
read-only.

**Connect a tool** in the composer `+` menu, next to **Import GitHub repo**, lists the
featured tools that can be selected today (Notion, GitHub and FreeFinance, until the Slack and Discord
packs are published) and ends with **Browse all tools**; the same tools are the chip row on the
getting-started card of an empty space, followed by a **More tools** link. Curation is list
order in one build-time file: connections with nothing to paste come first, then the ones that
ask for a key. The card row is capped at five chips, measured so it holds at most two lines on
a phone; anything past the cap stays in the sheet. Should no featured tool be available, the
menu shows **Browse all tools** alone under GitHub. Both open the Connect sheet: a
**Search tools** box, a **Popular** row of bare marks (a curated list, not a measurement), and
every first-party tool grouped by category (Chat and community, Docs and notes, Code, Finance
and bookkeeping, and so on). Rows show the local installation state or a region such as Austria.
**Installed** means the space has an enabled `SKILL.md` and any required entry point. **Update available**
means that its copy is an earlier version without edits.
Setup in chat checks account access for tools that need it. Instafy AR runs locally
and saves GLB files. For a disabled skill, open **Manage skills** and turn it on.
An ordinary import leaves disabled skills and their files alone. `/skills update` and `--overwrite`
replace the entire folder, including any edits. The replaced folder stays on that machine, in
`.instafy/replaced-skills`, at most until the next time.
For an incomplete copy, save any edits before uninstalling the skill and connecting it again.
If the listing fails, the sheet offers a retry. If the folder contains other files but no
instructions, move it to safety before retrying so the installation keeps your edits intact.
Tools whose skill pack is not published yet are listed only in the sheet, where they show a
**Soon** badge and cannot be selected; the Popular row appears only once at least two of its
tools are available. FreeFinance is available and featured alongside Notion and GitHub.
Typing filters the rows by name, keyword, category or region and hides the Popular row.
Matching packs reported by the space's machine also appear under **Included with Instafy**.
Ask for those skills in chat. Search uses the pack name, title and summary and stays local.
**Import custom skill** lives in the sheet's footer. Choosing a skill opens the confirm stage. It says what the
[plugin](Plugins.md) does, whether its setup asks for values, what it can change outside the space and what
access it has. Version, source, folder and setting names are under **Details**. **Back** shows when the
stage was reached from the list. **Connect** then
sends one line, `/skills import <source> --name <skill> --start`, into the current chat as a
new turn (queued behind an active reply when there is one). If the controller neither starts
nor queues it, the sheet stays open and reports the failure. Nothing is sent by a chip, a menu
row, a search, a Popular mark or a category row. The manual flow waits for **Connect** or **Update**. **Update** first looks at the files again, then sends
`/skills update <source> --name <skill>`, which replaces the plugin's folder and starts no setup.
**Cancel**, **Back** and closing the sheet stop it while it looks.

### A tool suggested for a message

In an ordinary one-to-one chat, ask to connect a plugin by name in your own words.
Studio gives the agent's usual routing step the available plugin IDs. For a clear
request to set up one plugin, the agent can suggest it in chat. Check the name
and access before choosing **Connect**. Studio uses the version in its own
catalog. For an installed plugin, **Continue setup** verifies its files first.
Neither action repeats your original message. Starting setup does not authorize
a browser session or a change to an external account. If the agent misunderstands
the request or your machine lacks this feature, use **Connect a tool**.

Some tasks, such as opening a room scan, also have local suggestions based on
specific phrases and file extensions. These open a sheet before the draft is sent.
**Connect and send** adds the tool and asks the agent to continue the original request in
the same turn. The message in chat keeps the person's own words. **Send only** sends
those words without an install. Closing the sheet leaves the draft alone. A stale
confirmation cannot follow the person into another chat. Setup approval covers adding
the tool. The usual approvals still apply to whatever the person asked it to do.
This needs a machine that understands the named import's `--start --request` form.
Older machines can reject that form. Manual Connect stays available.

### Other connections

GitHub is reached through its chip on the card, through **Import GitHub repo** in the menu and
through the GitHub row in the sheet, all of which lead to the same repo import and device
login. It installs no skill and never shows an Installed badge. **Import custom skill** opens a dialog for any GitHub repo
or skill folder link, a `SKILL.md` link, or a workspace path, whose **Add and start** sends
`/skills import <source> --start` the same way. If GitHub cannot deliver a folder, the
import fails before installation. Retry with the folder link so the skill gets its companion
files. An explicit link to `SKILL.md` can still import the instructions alone.
The runtime copies every folder in the
source that contains a `SKILL.md` into `.agents/skills/`, reports what it wrote in one
message, and then continues the same turn by following each skill's `## Getting started`
section: questions are asked in chat, secrets are requested by name through the secrets card
and never pasted into the conversation, and schedules use the normal automation flow.
Setup skips a separate install when a skill says its command manages dependencies on first
use. Otherwise it installs declared npm dependencies inside the skill folder before running
a companion script. A plain import only copies the skill.

Setup checks saved access first. When a missing key needs a visit to a known site,
Studio offers **Yes, guide me** and **I’ll provide it myself** beside the key card.
The offer names the destination. Browser help waits for your choice.
See [plugin setup](Plugins.md) for what happens after saving. The person signs in themselves: the walk
pauses at the sign-in, they sign in on the page and choose **Let Octo continue**, and the
agent types no credential. The walk stops on that list: the agent is told never to open, or
ask the person to open, a screen in Instafy's browser that shows the value itself, because
others watching that browser can see it, it often cannot be copied out, and a browser turn
starts from a snapshot of the page. Instead it tells the person to open the same page in a
tab of their own browser and copy the value into its card there. That rule is guidance for
the model, not a block the browser enforces. In that chat the composer stays a chat
composer, even while the browser is shown, so each reply continues the setup instead of
starting another browser task; the walk goes on only through the browser's own controls (see
[Browser Profiles](Browser-Profiles.md)). A skill that declares no address gets no browser;
one that declares several (such as live and demo) gets it once the person has picked one. The
walk does not depend on the runtime running the chat turn, since Instafy's browser starts
on demand, on the space's own machine or as a runtime of its own; the card's button is
disabled, with the reason, only where Studio knows
no browser can open. A card's own where-to-get line still names a screen, never an address. Every later turn in that chat,
including one that only saves a file the setup asked for, picks the setup up at its next
question until the section is done. An opener the runtime answered without the model, such as
an unknown skill name, a failed import or a chat with no AI connected, starts no setup.
The turn that starts a setup carries each installed `SKILL.md` in its prompt, so a model with
only a shell can start it: up to 48 KiB per file and 96 KiB per turn, UTF-8 text only, and
never read through a symlink. A file it cannot carry is named instead, and the model reads it
from the workspace with whatever file or shell tool it has. The carried text does not choose
what else the prompt loads: the workspace files it mentions are not loaded, and project memory
contexts and context cards are matched on the setup instructions alone. When the routing
preflight reads a later turn of the setup as a file write, that alone does not make a file
change required: a question for the person or a step they take in another product is a
complete answer, and it is shown without a retry. Only the caller's own
`runtimeExpectations.workspaceFileChanges` requires a file change there (see
[Multi-Agent Evaluation](Multi-Agent-Evaluation.md)).
`/skills start <name>` runs that section again for one installed skill, and `/skills` is listed in the typed `/` menu
and in **Commands**. The product list is a fixed, first-party list built into Studio, and
**Import custom skill** in Skills sends the same line into the current chat after the user
confirms **Add and start**, without leaving Skills. A [plugin](Plugins.md), as the docs call a skill, is files in a
public GitHub repository or in the space. Its guide names no Instafy command or screen. A table in it lists the values
it needs. Its setup says which questions to ask, which files to write, what runs on a schedule in plain words, and one
thing to try. Studio and Octo supply the import, the start, the key card and the automation. There is no marketplace,
no plugin registry, and no remote code loading beyond files written into the workspace.

The **Skills** page manages the same `.agents/skills` files used by Connect. Installed
skills have enable/disable, file inspection and explicit custom import. The page also lists
included packs and their versions when the machine reports them.
Its primary **Connect a tool** action opens the existing chat's Connect sheet, with no
message sent until the user confirms. The Skills page and Connect sheet do not fetch or
advertise external skill catalogs: repository discovery does not establish compatibility
with Instafy's setup and credential flows. The controller discovery API remains available
to existing integrations. **Browse tools** in custom import returns to the same selected
tool list, preserving the unfinished-import guard.
A skill being installed or included in the selected tool list does not by itself establish
that its credentials or setup are ready.

On clients with voice input, the trailing action is the microphone for an empty draft and
Send or Steer for a text or image draft. Recording and transcription keep the microphone
available until capture finishes. Use **Dictate message** in `+` to start voice input with
an existing draft. Clients without voice input retain the Send control.

### Tab autocomplete

Choose **+ → Tab autocomplete** to opt in on this device. Pause while typing
an unfinished message to see a suggested ending in gray. Press `Tab` at
the end of the draft to insert it, `Esc` to dismiss it, or keep typing.
With no visible suggestion, Tab keeps its normal keyboard behavior.
Autocomplete sends the current plain-text draft to your personal AI through
the Instafy proxy and uses subscription quota or credits. Suggestions stay
outside the editable draft until accepted. Turning autocomplete off also
dismisses suggestions in other Studio tabs in this browser.

With Continuous typing on, the same check can split complete requests,
pick recipients and suggest an ending for the unfinished part. When both
features are on, Studio can start checking at a word break after about
1.5 seconds of typing. You can keep typing without pressing Tab.
If you type or accept exactly that ending, Studio can reuse the proposed recipient
for an independent request. You still get the usual preview and time to
add a qualifier. A different ending or an unconfirmed recipient needs
a fresh check. Gray text alone can never send a message.

If you keep typing past a complete request, Studio can highlight it while
your personal AI checks whether the following words start a new question.
That check takes priority over suggesting more text. If the words add a
detail to the current request, the preview can disappear without sending.
You can pause with `Esc` throughout.

### Continuous typing

Choose **+ → Continuous typing** in a writable, top-level chat with agents only.
This opts the current composer into **Auto-send**. A draft already in the box
starts paused. Click **▶ Auto** to resume. Click **Ⅱ Auto** or press `Esc` to pause.
When a recipient is selected, their handle replaces **Auto** on the same
pause control.

A gray play icon means Auto is paused. An amber triangle means the draft
needs attention. Hover to read the reason, or press **Auto** to see it and
the available actions. Opening the explanation never sends a message or
retries a check. Press `Esc` to close it. If delivery is uncertain, check
the chat and queue before choosing **Resume Auto**.

Press **Enter** or **Send** to send the whole draft before Auto starts
delivering it. This also works while Auto is paused. Ordinary text goes
to one enabled agent without needing an `@mention`. Auto stays on for the
next draft. Turn off Continuous typing in **+** to send everything manually.

While Auto-send is on, your personal AI checks fragments of the plain-text
draft through the Instafy proxy. These checks use subscription quota or
credits. A connected ChatGPT subscription uses Luna for the checks, with no
additional key to configure. Studio previews a complete request before sending
the original wording, typos included. Keep typing during the preview. Editing
the beginning invalidates the preview. Acknowledged words turn gray until the
row can clear upward. Only the unsent part remains in the editable draft.

In a group, type naturally. With a designer and a database engineer enabled,
try `what colour would suit a bakery logo then why are my postgres joins slow`.
Studio previews the recipient before sending. Start a request with a handle
such as `@sage` to choose someone yourself. After a database question,
`would caching help here` can stay with the database engineer even after
the composer clears. Asking about a signup screen color can switch back to
the designer. You can type independent questions in a row without
punctuation or a special connecting word. The same check can identify up to
three complete requests and choose a recipient for each one.
Supporting details and corrections belong with the question they change.
Studio can start checking at a word break while you keep typing. A sentence
ending alone never triggers a send. After each confirmed send, Studio
previews the next approved request if it still matches. If you edit it or
add a constraint, the remaining text may need a fresh check.

For routing or splitting group requests, the draft check can choose among
up to 12 enabled agents. It receives short labels based on
their handles, public names, bios and recognized specialties. For context,
it can also receive short excerpts of requests already sent with Auto to
the last recipient and up to two other agents still working. Those hints
expire after five minutes and clear when you pause Auto or leave the chat.
Private agent instructions stay local. For general messages without a
current recipient, Auto and Send prefer the enabled agent you’ve addressed
most often in this chat, then the main assistant. If recipients conflict,
Auto keeps the draft for review. Name one agent to resolve the conflict.

The same AI check decides whether you are changing an answer in progress
or asking for a separate answer. For example, after asking for a long list,
`could you reduce the length to three bullet points` can steer the agent
while it works. A separate question queues behind that agent's current
answer. If the agent already has messages waiting, new messages keep their
place in line. **+ → Correct last message** starts a follow-up when the
editor is empty.

If you cancel a worker reply or queue edit and text remains in the editor,
Auto stays paused. Review the text and click **▶ Auto** to resume or clear
the editor to start fresh.

Pausing or typing a cancellation such as `actually wait` keeps unsent text in
the editor. It cannot recall a message already sent. Use **Stop** when offered
to interrupt the matching job. After an uncertain delivery, check the chat and
queue before resuming. Use manual sending for attachments, commands, sensitive
details and other drafts that require review. Turn the mode off **before**
typing anything you do not want your personal AI to check.

### Delivery actions

The composer exposes three one-shot delivery actions:

- **Steer** adds the message to the matching agent's active turn. While that turn is active,
  `Enter` and the primary send control steer it. If the agent is starting up, the controller
  waits up to ten seconds for that turn to accept input. You can send another text
  correction to the same turn right away. Studio delivers the corrections in order.
  If a correction is unconfirmed, Studio keeps it and any waiting corrections as drafts
  in the original chat, preserving any new text in the editor.
  A turn that is using a browser can be steered
  only by the person who started it. Teammates can queue a message instead. Studio marks the
  message as pending until the agent accepts it. If the turn rejects it, use **Copy message**
  to reuse the text. Studio never resends it automatically.
- **Queue** saves the message for the matching agent's next turn. Use `Cmd+Enter` on macOS or
  `Ctrl+Enter` elsewhere. If there is no matching active turn, the controller may dispatch it
  immediately rather than leave an idle queue entry behind.
- **Stash** saves a private draft without creating a transcript message, run, or job. Use
  `Cmd+Shift+Enter` on macOS or `Ctrl+Shift+Enter` elsewhere, or choose **Stash draft** from the
  composer actions. The composer's **+** menu lists only what can be done now: **Queue message**
  and **Stash draft** appear once there is a draft they can take, never as disabled rows, and the
  menu carries no keyboard tip (the send button's label says what `Enter` does). Stashes never auto-send, remain private to their author, and are capped per
  author and conversation at 50 drafts and 5 MiB of serialized draft data.

If Queue or Steer receives no confirmation within 30 seconds, Studio unlocks the composer
and keeps the draft. Check the chat and queue before sending again.

`Shift+Enter` always inserts a newline. When no matching agent is active, ordinary `Enter` sends a
new turn. A queued message's edit action is named **Edit**, reserving **Steer** for genuine active-
turn input.

In the main chat, queued messages appear as muted previews at the end of the conversation.
A clock and **Queued** label distinguish them from delivered messages. A warning marks a queue
that needs attention. Select a preview to edit, send now, remove or reorder messages by dragging
or using the keyboard. Long previews show up to three lines. The queue opens above the composer
without resizing it. Views without the live conversation keep the queue button in the toolbar.
If a queued text message is for one agent who is still working, choose **Steer now**
beside **Queued** to add it to that agent's current reply. The same action is
available when you open the queue. Steering can redirect the current reply. Leave the
message queued if you want the agent to finish its task first. Other agents keep working,
and other queued messages keep their order. If the agent can't
accept the steer, check the chat and queue before retrying.

Each queued send has its own ID so repeating a prompt counts as a separate request even
when Studio has to check whether the controller saved it.
A message the controller could not queue waits on this device instead, for the person who wrote
it and in its own chat, wherever they go meanwhile. It goes out when that chat is open, no agent is
at work there and its message box is empty. It leaves the queue only once the controller has it.
While the controller is away, no AI is connected or no credits are left, Studio tries again by
itself, at most 30 seconds apart, and soon after that has changed. A message waits for
**Send now** if the controller refused it, Studio can't send it as it is, or its question about
inviting someone was closed. The reason shows beside it, and it holds up no other message.
If Instafy AI refuses a message because the prompt allowance ran out, it and those behind it
stay queued until you choose **Send now**. The queue shows when more prompts are due. If the
time or availability is unknown, **Check again**
refreshes the status without sending anything. Once the controller confirms availability,
**Send now** appears. Returning to chat and saving an edit both leave the message queued.
Stashed drafts remain a separate, private collection.
Escape closes the queue or stash overlay and returns focus to its trigger, unless focus has
already moved elsewhere, for example into the composer to keep typing.

Editing a queued message requires an empty composer without image attachments; an existing
draft must be stashed or cleared first. Save and Cancel restore the message's original place
among the remaining queue entries. While editing, the main composer action and desktop Enter
save the queue edit; only the explicit **Send now** action dispatches it immediately. If it
can't go out yet, the message returns to its place in the queue with its new words.
The controller restores server entries atomically using
their original ID and position, so an edited message cannot briefly dispatch from the tail.
If restoration fails, the edit remains available for retry rather than creating a second entry.

## Scope Guardrails
- No preview/publish UI.
- No custom domains or domain purchase flows.
- GitHub repository import is available for onboarding existing code into a space.
- Broader integrations such as issue/PR workflow automation and hosting are future, opt-in, and must be driven by conversation runs.

## Notes
- The filesystem is the source of truth; the controller reads/writes under each space workspace.
- Keep UI copy aligned with the chat + filesystem focus.
