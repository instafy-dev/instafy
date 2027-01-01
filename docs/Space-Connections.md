# Home chat and connected spaces

Choose **Home** on desktop or mobile to open your private default chat. On a
phone you can also tap the chats icon beside the composer, then **Home**.
Back returns to the previous conversation or page. Switching accounts switches
which Home you open.

The first time you choose Home, Instafy creates a personal space with its
own files, agent settings, runtime and billing. Its default private chat
starts as **General**. You can rename it in chat history. Home still opens
the same chat after you rename it.
You can start other chats there with **New chat**. When the sidebar is
narrow, use **+** beside **Recent chats**. If the default chat is
archived, hidden or deleted, opening Home creates a new private chat in the
same space. Visiting Activity or following a bookmark alone creates nothing.

If you already used Home inside another space, you can still open that chat
or choose **Create personal Home**. This changes the shortcut. Your old
conversation, files, connections and scheduled reviews stay in the original
space. You can reopen the old conversation from that space’s chat list.

Open **More → Activity** for unread updates, recent activity and team filters.
Opening Home leaves other updates unread.

## Ask about recent changes

In Home or another active space you own, open **Connected spaces** from the
space menu or **More** on mobile. You can also use **Manage connected spaces**
in Activity. Check the receiving space, choose another space you own and
confirm **Connect space**. This saves the connection immediately. It applies to
your one-on-one chats in the receiving space. Each space can have up to eight
connections. A new Home starts with none.

You can also ask from a private one-on-one chat in **any space you own**.
For example, ask “What’s blocking the launch in the Design space?” If a
connection is missing, the agent can offer **Connect a space?** in the chat.
Studio shows the suggested space in the question when your message names
it uniquely. Choose **Change** to pick another available space. When no
name matches, Studio can suggest the only available space. If the name is
ambiguous or already connected, you choose explicitly.
Check the names and the scope of access, then press
**Connect & continue**. Studio saves the same one-way connection as the
space menu and asks the same agent to continue in that chat. **Not now**
leaves access unchanged. A typed answer never grants access.

The connection lasts until you disconnect it and covers your other private
chats in the receiving space too. It doesn’t include scheduled reviews.
If the connection succeeded but the follow-up didn’t start, **Retry** checks
that the same connection is active and sends just the follow-up.
If you switch accounts or chats during approval, check
**Connected spaces** in the original space before continuing.

Ask “What changed across my spaces, and what needs my attention next?”
In Home, a broad catch-up such as “What needs my attention?” covers shared
chats in Home and any spaces you connected. In an ordinary space, ask
explicitly about connected spaces to include them.
Name a specific space or chat to narrow the request.
Octo can answer in the same conversation with links back to the source chats.
Links in the current space show just the chat title. For another connected
space, the link includes its name when available, such as **Design review › Mobile
checkout**. Selecting a source rechecks the connection and opens the chat in its own space.
After following a chat link, use the arrow below the title to return to
the previous chat. It shows the chat name and, when you crossed spaces,
the space name. On a touchscreen you can also swipe right across the
conversation. Each step takes you back one link. Opening a chat directly
or reloading it shows no return arrow. You can still use the browser’s
Back and Forward buttons to revisit earlier pages.

In an assistant paragraph or list item, three or more adjacent connected chat links
appear as the first chat and a **+N** button. Expand the group to see the
remaining chats in order. Links separated by prose stay visible. Each link
uses the same access check when you open it.

Home and scheduled reviews use the same `instafy-space-review` skill to
weigh requests against later replies, handoffs and deadlines. Home uses the
same agent, model and reasoning selection as an ordinary chat. A scheduled
review runs with the owner's saved Octo settings. Managed AI follows the
controller's model policy. An interactive update stays in the current chat. Asking what needs attention does not start
a schedule or send a notification.

The [conversation CLI](CLI.md#connected-space-briefings) starts with up to
eight recent shared top-level chats per space. Each includes its title,
activity time, latest run status when available and up to three recent
user or assistant messages. The agent can page through older chats and
read more messages from a relevant conversation under the same permissions.
Each excerpt is limited to 500 characters and can contain sensitive text.
A short summary can still miss work. Check the linked chat before making a
high-impact decision.

## Request a check-in

**Include in space reviews** is off by default. Turn it on when connecting
a space to let your [Space Review](Space-Review.md) in the receiving space
consider those excerpts. An existing review can use them on its next run.
If you have no schedule yet, ask in an ordinary chat there, for example
“Review this space and its connections every morning at 9 Paris time.
Only bring up unresolved work that needs me.” Confirm the saved schedule
in **Automations**, where you can also pause it.

A review can open one private chat with a finding and its sources, or stay
quiet. It does not dispatch the proposed work. You can dismiss that topic,
postpone it or change the schedule in conversation. The usual model,
runtime and credit requirements apply even if there is no finding. See
[Automations](Automations.md#space-review-mode) for the CLI and scheduling options.

## Access and revocation

- The signed-in owner must own both active spaces. Team membership and
  other logins in the sidebar grant no access. Each direction requires its
  own connection. Connections never follow other connections.
- A connected read exposes no private chats, hidden or archived chats,
  child threads, automation logs, files or credentials. It cannot post
  messages or start jobs in the other space. A grant does not change
  local access or make the receiving agent read-only in its own space.
- Use **Disconnect** to stop future reads. Disconnect and reconnect to
  change review permission. Losing the connection blocks source links
  and excludes its evidence from future reviews and reminder delivery.
  Information already copied into replies and model context remains there.
  Treat those chats as sensitive when sharing them later.
- Closing Home, changing accounts or deleting a chat does not revoke a
  space connection or stop a schedule. Manage each from its own control.

## Controller and compatibility

Apply the public migrations through `20261229220000_personal_home_spaces.sql`
before updating the controller. Update Studio, CLI and the runtime agent
together. Studio can still open an existing shortcut on an older controller.
If that controller cannot serve Home, Studio falls back to Activity.

The controller records one customer project per user in `home_spaces` and
the default chat in `home_chats`. Its owner-only organization isolates team
membership and usage. It counts toward `MAX_ORGS_PER_USER` and uses the same
initial subscription and resource limits as a new organization. It is omitted
from the team picker. Studio asks before Home takes the last slot. At the
limit, creation fails without changing the prior shortcut. Allow at least
two slots for users who need both Home and a team. Deleting a chat or the
space keeps its billing organization for reuse. An administrator can raise
the limit without deleting data. No connection or review schedule is created
by the upgrade.

If `POST /me/home` returns HTTP 409 with `home_last_organization_slot`, explain
the effect on team creation and retry with `confirmLastSlot: true` only after
confirmation. HTTP 403 with `organization_limit_reached` means no slot is free.

For an interactive turn in the owner's current private Home chat the controller
sets `homeChat: true` on the lease. This guides how the agent interprets the
scope of a general update request. It grants no access. The controller ignores
caller-supplied hints and checks access again when reading or opening a source.
Without this hint, ask about connected spaces explicitly.

| Request | Purpose |
| --- | --- |
| `GET /me/home` | Read the shortcut or null. `personalSpace: true` signals support and `home.isPersonalHome` identifies an existing personal binding. |
| `POST /me/home` | Send `userId` to resolve or create the personal space and default chat. An explicit `projectId` retains legacy selection semantics and cannot displace an existing binding. |
| `GET /projects/:source/connections` | List the owner's active grants. |
| `POST /projects/:source/connections` | Connect `targetProjectId` with optional `includeReviews`. In chat, Studio includes `requestMessageId` and leaves reviews off. |
| `DELETE /projects/:source/connections/:id` | Revoke this exact grant. |
| `GET /projects/:source/connections/conversations` | List shared activity. Pass `targetProjectId` for one space and its optional `cursor` for older chats. |
| `GET /projects/:source/connections/:target/chats/:chat/messages` | Read a shared chat, with an optional `cursor` for older messages. |
| `GET /projects/:source/connections/briefing` | Compatibility view of four recent chats per connection. |
| `GET /projects/:source/connections/:target/chats/:chat` | Revalidate a source link. |

Scoped job tokens can use only the shared reads (list, messages and the
compatibility view). Lists default to eight chats per space and message
pages to twelve messages. Both accept `limit` from 1 to 25. Each cursor
continues one space or chat and confers no permissions. The controller checks the active
lease, source, owner, private audience and controller-recorded dispatch. A
managed review sees only connections with review permission. A normal prompt
automation, child job or autonomous continuation cannot use a person's
interactive permission. The review and reminder paths also check connected
evidence at submission, listing, scheduling and delivery.

On an eligible interactive turn the controller can set `spaceAccessRequests`
on the lease. When the source has no active grants, `spaceConnectionsEmpty`
lets the routing step offer the picker immediately for an explicit request
that needs another space. Otherwise the agent checks the connected-space
list. A failed lookup or a chat without messages cannot establish that a
connection is missing. Both paths use the same `request_space_access` action
without arguments. Studio supplies the picker and submits the owner's choice
with their session.

The controller checks that the original private
turn is still current and consumes its card in the same transaction as the
grant. The follow-up uses the card’s ID to prevent duplicate sends. Studio
shows a short connection notice in the conversation. It passes the original
question and approved project ID to the agent separately. The picker label
is only used for display.
