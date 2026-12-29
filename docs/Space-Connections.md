# Home chat and connected spaces

Choose **Home** on desktop or mobile to open the current account’s private
conversation. On a phone you can also tap the chats icon beside the composer,
then **Home**. Back returns to the previous conversation or page.

On first use, choose an active space you own and confirm **Create Home chat**.
That space supplies the agent, files, runtime and billing. Studio remembers one
ordinary private chat per account. If it is archived, hidden, deleted, shared with
someone else or no longer yours, Home offers setup again. Dismissing setup
creates nothing. **New chat** in the sidebar still starts a regular space chat.

Open **More → Activity** for unread updates, recent activity and team filters.
Opening Home chat leaves other updates unread.

## Ask about recent changes

Choose **Connect a space** during setup, or use **Manage connected spaces**
beside **Home chat** in **Activity** later. Check which space will receive the information, select
another space you own and confirm **Connect space**. This saves the connection
immediately. It applies to your one-on-one chats in the receiving space,
including Home if you put it there. A space can have up to eight connections.

Ask “What changed across my spaces, and what needs my attention next?”
In Home, a broad catch-up such as “What needs my attention?” covers shared
chats in the space you chose for Home and any spaces you connected.
Name a specific space or chat to narrow the request.
Octo can answer in the same conversation with links back to the source chats.
Links in the current space show just the chat title. For another connected
space, the link includes its name when available, such as **Design review › Mobile
checkout**. Selecting a source rechecks the connection and opens the chat in its own space.
Use Back to return to the briefing.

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

Apply the public migrations through `20261228105938_space_review_briefings.sql`, then
update the controller, Studio, CLI and runtime agent together. Older controllers
show Activity when you choose Home. No connection or review
schedule is created by the upgrade.

For an interactive turn in the owner's current private Home chat the controller
sets `homeChat: true` on the lease. This guides how the agent interprets the
scope of a general update request. It grants no access. The controller ignores
caller-supplied hints and checks access again when reading or opening a source.
Without this hint, ask about connected spaces explicitly.

| Request | Purpose |
| --- | --- |
| `GET /me/home` | Read the current account's shortcut or a null selection. |
| `POST /me/home` | Resolve or create it using the expected user and chosen project IDs. |
| `GET /projects/:source/connections` | List the owner's active grants. |
| `POST /projects/:source/connections` | Connect `targetProjectId` with optional `includeReviews`. |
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
