# Studio search

The header search field searches within the selected space when opened from a
chat. On Home, it follows the Home filter: **All teams** starts across all
organizations, and a selected team starts within that team, without a space
restriction. The retained chat breadcrumb does not limit Home search. Removing the space
chip broadens the query to its organization; removing the organization chip
searches all accessible organizations and Personal spaces. Backspace removes
the last scope chip when the query is empty. While composing text with an input
method, Backspace, arrow keys and Escape stay with the input method; they do not
change scope, move into results or close search.

Results include chats, matching messages, known file names, settings and actions.
Message search uses a case-insensitive literal substring of 2–200 characters. It
searches persisted user and assistant text, including older history, and returns
the newest matches first. A message is found by, and quoted in, the words the
chat shows for it: a `/goal` command by what the person typed, not by the
instructions its agent gets. A goal's automatic steps, which nobody wrote, and
lines the chat never shows (`presentation.hidden`), such as the one an Undo
leaves for the agents, are left out. It does not perform semantic search, search attachment
contents or index file contents. File-name discovery remains limited to paths
known to the current workspace.

Results are grouped by type. **Messages · Newest first** orders matching messages
by their creation time (then message ID for ties), including across paginated
results. **Chats · Recent activity** orders chat-title matches across spaces by
their latest message time, falling back to the chat's update or creation time.
Files, settings and actions keep their navigation order; there is no relevance
ranking yet.

Search keeps the query and scope controls above one scrolling results area. Index
coverage and keyboard help follow the results inside that area, so explanatory
copy does not reserve space above the mobile keyboard. Loading, errors and retry
actions remain in the same scroll area. Search actions use the shared button
controls and scope keeps the operating system's native picker, with the shared
form-control appearance. Removing a scope chip retains the query and returns
focus to the input. Pagination actions retain focus while a request is pending
and ignore additional presses until that request settles.

Selecting a chat in the **Chats** explorer opens or focuses its conversation
workspace, including after the last tab was closed. Closing a tab keeps the chat
and its draft available for reopening. A message or a chat found by search opens
also when its chat is older than those that explorer lists
([Product](Product.md)).

The **Chats** drawer is for browsing and managing chats in the current space.
The team/space breadcrumb supplies the scope on every screen size.
Its **Filter by name** field filters the loaded chat titles, retaining thread
context; it does not search message contents. The status menu switches between
Active, Archived, Hidden and Trash. This filter stays separate from the header
search so the list can be narrowed without leaving it. Use the header search to
find words inside messages or search across spaces.

On mobile, one **Chats** navigation header contains the search icon, status filter
and New chat action, with no repeated page heading below it. Selecting Archived, Hidden or Trash
updates that same heading. General Back/Forward controls remain available in
**More** to leave room for the page actions. Opening search focuses an inline
field below the header. Closing the name filter
clears the query; Escape does the same and returns focus to the search icon.
Returning from a chat restores an active name filter visibly without focusing
the field or reopening the keyboard. The mobile Chats page has no drawer Close
button; use navigation Back, the bottom destinations or a chat row. Desktop keeps
the persistent filter field and drawer Close button.

Accessible spaces are those a person owns, those of their teams, and those shared
with them alone: someone who is in a space but not in its team searches it too,
and with the team's scope finds the spaces of that team they are in.
Chat-title discovery reads up to 200 recent titles per space, initially covering
40 accessible spaces. **Search more spaces** reads the next group of spaces;
already loaded spaces are retained until scope, account or access changes.
The remaining-space count makes this partial coverage explicit. Message search
already covers the complete selected scope and has its own result pagination.

Each message result shows its chat, organization/space, role, date and a plain-text
excerpt with highlighted matches. Selecting it opens a contiguous history window
around that exact message and briefly highlights the message. The answer of an
agent's turn is highlighted where the chat always shows it: in the turn's own row,
with its steps, changed files and buttons. A step or a note, which that row keeps
in **Details**, and a failure, which it words itself, get a highlighted row of
their own. Earlier and later history can be loaded from that window. It does not
end inside an agent's turn:
Studio reads on, at most ten more pages, until each turn it shows has ended, so a
finished turn shows its answer. Scrolling up meanwhile loads earlier history once
that is done. A window that reaches the newest message follows
the chat as it goes on. When result selection leaves keyboard
focus empty, the message becomes the focus destination; an already focused
composer or other control is preserved. The temporary tint fades after three
seconds, while keyboard focus remains visible until it moves. The outline has
space around the text, supports forced colors and respects reduced motion.
**Back to results** restores the query, scope, loaded result pages and reading
position. Below 900px, this appears as **Results** beside Forward in the compact
workspace header's **More** menu, replacing that pair's Back action. Touch and
compact mouse layouts keep Back and Forward together, dimming and disabling
unavailable directions. The pair is hidden when neither history direction nor a
saved search is available. Direct entries reach chats through navigation; history
buttons never become chat shortcuts. Their accessible names describe the
destination. The sidebar toggle stays at the far left, separate from the
conversation title and its team/space caption. The title opens a chat switcher;
other secondary actions remain in **More**. Drawer dismissal and parent
conversation navigation remain separate actions. Org and space transitions
preserve the last resolved history controls while the route catches up, without
accepting stale actions.

In compact conversations, the composer's leading hamburger opens a bottom sheet
on both touch devices and narrow browser windows. Its fixed toolbar contains
Home, the team/space breadcrumb, Browse all chats, Search and New chat (+). The
conversation list below it scrolls independently and uses the same team-scoped
chat references as the desktop tabs and header title picker. Selecting another
chat restores its remembered workspace; selecting the current chat dismisses the
sheet. The top-left sidebar control opens the full navigation drawer with tools
and account actions. Both presentations share navigation history and team/space
drill-ins, and leave the current chat and draft underneath.

**Home** always opens Home. When reached from elsewhere in the signed-in session,
Home's return arrow goes back to that exact page and history visit, including
after changing Home filters; a direct Home launch has no return arrow. General
Back and Forward remain chronological history controls. Home's team filter,
expanded unread lane, loaded activity page count and visible-row count belong to
the originating visit; Chats retains its name/status filters. Their scroll
positions are restored on return. Saved list coordinates contain no fetched
content, are isolated to the account, and are cleared on reload; returning
refetches authorized content.

The mobile team avatar opens the team list directly. Current-team and unread
indicators remain in the list, with team overview and settings beside its
heading. Accounts with more than five teams can search the list by name or slug.
Home's compact **Recent chats** shortcuts follow chats opened during the
current Studio session, across teams, with team/space labels. They resolve
against freshly loaded Home activity, so deleted or inaccessible cached names
are not resurrected; older chats outside that activity remain discoverable via
Chats and search. The shortcuts follow Home's selected team filter.

In live chats and chats opened from search, scrolling up starts loading older
messages within two screens of the top. On touch screens, Studio fetches the
page during the swipe and inserts the older rows once scrolling settles. The
message you are reading stays in place even if you scrolled during the request.

Scrolling down near the end of a historical message window automatically loads
the next page while preserving the reading position. Search-result reveals and
restored visits do not start additional newer-page requests by themselves. If a
newer page fails to load, an inline **Retry** action retries that same page.
**Latest ↓** below the messages jumps directly to ordinary live chat history
without adding a Back step. After all newer pages have loaded, scrolling to the
actual end also resumes live chat and removes Latest automatically. Loading the
last page alone does not skip the remaining messages. Latest stays available
while reading history or if a request fails. Both ways of resuming live chat
replace the older-message destination, so Back returns to the search and Forward
opens latest messages. Results remains available in the compact header's More
menu. Electron and native shells also expose app history controls on the search
screen. Direct message links offer the same history controls without inventing a
search to return to. These checkpoints live only in the current Studio session and are
cleared on reload or account change. Results are fetched again when returning,
so a checkpoint does not bypass authorization.

What you send while reading an older window, typed or by a button such as **Undo**
or **Retry**, also goes to the latest messages, where it shows. So does a message
that finds no AI: **Connect AI** shows there, and typed words stay in the composer.
Back returns to the search as it does after **Latest ↓**. What Studio sends by
itself, such as a queued message or an automatic retry, leaves you where you are.

When you scroll up while the assistant is writing, **Reply in progress ↓**
appears in a clear row above the composer. A saved reply or a teammate's
message shows **New messages ↓** in the same row. The row keeps the button
clear of message text without moving the conversation.
Replies that arrive out of order still count. In an expanded draft the action
appears beside **Draft** even if the chat underneath is already at the bottom.
Select it to collapse the editor, keep your draft and jump to the latest message.

Studio waits until it restores your reading position before showing the action.
It clears when you catch up, including when you return from Browser already at
the bottom or the entire chat fits on screen. Loading older history and sending
your own message do not trigger the indicator. If you scroll up or switch chats
while sending, the confirmation leaves your focus and reading position alone.

Historical search views retain **Results** and use the same action for new
messages. The duplicate **Latest** action stays hidden while it is shown.

The conversation's presence controls stay fixed while message content fades
beneath them. Exact-message reveals land below that fade, with room around the
highlight. Forced-colors mode uses a solid system-color header instead.

## Controller and database

Apply the ordered migration
`supabase/migrations/20260910120000_conversation_message_search.sql` before rolling
out the controller and frontend. It adds a trigram content index and a stable
conversation/timestamp/message-ID index; existing message records remain the
source of truth and require no separate indexing service or client backfill.
Plan index creation for the size and write load of the database.

- `GET /search/messages?q=...` accepts `projectId`, `orgId` or `personal` scope
  constraints, plus `cursor` and `limit` (default 30, maximum 50).
- `GET /conversations/:conversationId/messages/context?messageId=...` returns
  the canonical target and surrounding messages. `before` and `after` each
  default to 20 and are limited to 50. Responses include boundary message IDs
  for paging in either direction.

Both endpoints require an interactive user session. Project membership,
organization membership, private-chat participation and the viewer's hidden or
deleted chat state are checked on the server. Access is checked again for every
page and message-context request. Search does not start a workspace or model run.
Responses are marked `Cache-Control: no-store`; excerpts are plain text with
UTF-16 match offsets, rendered without HTML injection.
Message search also takes a device grant's token, which searches as its turn's
person and only their own words (Architecture.md, Device Grants).

Older controllers report message search as unavailable while the other result
types remain usable. Deploying only the frontend does not enable message search.
The shared request/response types and URL helpers are exported from
`@instafy/sdk/conversation-search`.

## CLI access

`instafy conversation grep "retry failure" --json` searches the same persisted
message text in the linked space. Use `--org <id>`, `--personal` or `--all` to
broaden it, and `--cursor` to request another page. A result's conversation and
message IDs can be passed to `instafy conversation context <conversationId>
<messageId> --json` to retrieve surrounding history. Both commands require the
CLI's signed-in user session and retain the controller's access checks. They do
not grant unattended runtime credentials additional access.

The older `conversation search` command still offers bounded title/preview and
recent-history discovery. Local file contents can be searched with `rg` in the
workspace. See the [CLI guide](CLI.md) for arguments and exit codes.
