# Chat activity line

## Before sending to more than one agent

In a chat with no other people, pressing **Send** or Enter on an ordinary text
message addresses one enabled agent. A follow-up stays with the agent you
addressed. If there is no such recipient and several agents are enabled,
Studio can ask the connected AI to choose one after you press Send. This
uses a short request on that connection, even with continuous typing off.
The message goes through whole, even when Auto is on.

For general messages without a current recipient, Studio prefers the enabled
agent you’ve addressed most often in this chat. It counts your direct messages
in the loaded history and breaks ties by recency. With no history it uses the
enabled default agent. The same preference applies if routing is unavailable.
If there’s no safe choice, Studio keeps your draft. To address multiple
agents explicitly, turn Auto off and name them in the message.

Select an agent’s **@tag** in your draft to see its provider and account or include
a previous reply. With a keyboard, focus the tag and press Enter or Space. Escape
closes the menu. A single recipient at the start of the message can be changed here.
Parallel mentions stay inline. Studio shows a separate hint for dependencies, a
pending second draft or a problem with the selected AI. A follow-up
with no name can still go to the last agent addressed. The **To** menu lets the sender change
that recipient. If a primary AI is known to be at its limit, the agent's owner can see when
it resets and which backup has room, including when both agents would use the same AI.
The preview accounts for attached images and missing sign-ins. The sender
can change AI or stash the draft for later. The hint comes from `GET /me/agents` for the
owner's session. Dispatch checks again when the message is sent. The receipt shows what ran.

- For file work, try `@build Fix totals.js, then @review check the rounding.` The reviewer
  can inspect saved files. An explicit “then” waits for success, even for read-only work.
  Stopping the first turn or hitting its limit skips the dependent step. Independent work
  can still run. See [Local-engine turns](Local-Engine-Turns.md).
- For an answer the next agent needs to read, use **Split into drafts**. Send the first
  part, then choose **Use draft** and add the previous reply. Studio places an editable
  quote, including saved paths and revision when available, in the message. It marks
  incomplete saves and shortens long replies. Quoted mentions cannot address more agents.
  Only send the quote if it is appropriate for the chat and the next AI. The two agents
  keep separate sessions.
- You can give one agent several steps in a single message. For example,
  `@build fix the total, then @build test the edge cases` goes to that agent as one turn.
  If another agent needs to work in between, as in
  `@build fix, then @review check, then @build summarize`, splitting holds the last
  assignment as a separate draft. The unsent part uses the same
  tab, account, space and chat as the composer draft. Nothing sends it automatically.

To [follow one artifact](Artifact-Context.md#follow-one-artifact-in-chat), open its tab and choose its name beside **All messages**. The filter keeps requests and replies together. Switching back brings you to your previous reading position.

## Asking for feedback

The row under a reply leads with the saved artifact when Studio recognizes one.
Choose **Compare versions** directly on the row to see the two versions for that
turn. For a new copy, **Checking versions…** may appear while the plugin verifies
the original. Models have linked views, maps show changes to saved
features, and documents highlight edited lines or cells. **More change actions**
reveals related files and **View technical changes**. **Undo** still covers the
whole change, including the files behind the menu.

A document or 3D model keeps its filename even in a chat with a map. Changes confined
to one page under `sites/<name>/` use its preview title when known. Other files,
unsaved work and deletions keep the file review. Expand the row to inspect individual
files. [How plugin comparisons work](Artifact-Context.md#review-a-saved-change).

1. To create an agent, open **+ → Add agent** beside the message field. You can
   use the same account or another one. Type `@` to choose an existing agent.
2. Open the saved reply’s **Message actions** menu and choose **Ask @handle for feedback…**.
   Studio remembers the last reviewer you asked directly in this space on this
   browser. If you haven’t picked one yet or that agent can’t review this save,
   Studio tries the agent you just added from chat in this tab, then another
   available agent. If you have only one agent, you can ask it about its own work.
   This starts an editable message. Try “Does this invitation
   make it clear where to meet?” or “How could I make this map easier to read?”
   Nothing runs until you send. The agent has its usual chat permissions.
3. For an earlier version, open that reply’s menu. The draft identifies the saved versions to compare. For
   older saves with only the final version, it names up to twelve files or asks about
   all the changed files. Resolve partial saves in the file card first.
4. Select the **@tag** in your draft to change the recipient, include the original
   reply, check the account or set either option below. Changing the recipient
   updates the suggestion only after you send. Both options start off and
   apply only to this message. The tag shows a dot when an option is on.
   - **Read only** asks the controller for a read-only workspace and prevents Instafy
     from saving edits from the turn. Local tools can still affect files on the machine.
     Editing the text does not change this setting. Turn it off to allow fixes.
   - **Require a different provider** checks the actual provider against the one
     that made the original change, including any backup. Another account with
     the same provider does not qualify. If the check fails, the draft stays open.
     This option works independently of **Read only**.
5. After another agent comments, open that reply’s menu. **Draft with feedback…** quotes the reply
   for the original agent. Long replies offer **Draft with excerpt…**. You can ask for an opinion,
   request a fix or change the recipient. If the agent saved another edit, you can ask
   for feedback on that version.

Manual retries keep explicit restrictions and the selected agent. Older read-only
drafts stay read-only. If the original inputs are missing, start from the saved edit
and reattach them.

If the agent’s login fails, the sender can use **Choose another login** to open
that agent in **Your AI**, or **Manage logins** to add one. Save the choice and retry
the original message. Instafy never switches accounts automatically for this failure.

A saved edit can still need testing. When the runtime reports a blocked test command,
look for the note below the files and run the relevant tests locally. “Changes saved”
only confirms the save. It says nothing about whether the tests passed.

Keep the instructions for a sequence at the start of the message, beginning with a handle.
In `@north fix, then @east and @west check`, both agents need North to succeed.
With a preamble, all recipients get the whole message and no success dependency.
Block quotes and names in backticks are text. They do not select extra recipients.

## Reading and writing replies

When an assistant returns files or 3D models on their own, each has the same
open control as a site preview. Choose a row to open it beside the conversation.
File links in sentences stay compact. On a supported phone, **View in AR** is
a separate action.

On narrow screens, a multiline draft gets the full width of the editor. Its controls
move below the text. When the keyboard leaves less room, scroll inside the draft.

After you send, a thin line marks quoted text in your message. **Show quote** expands
a copy of the preceding agent reply when the source and text match. A long selection
from a message can also be expanded in place. Your instructions stay visible. A
source button opens the original message when available. These shortcuts affect
only the display. They never shorten what you send.

**Explain more** and **Summarize selection**, in the menu of selected text, ask the agent whose
words you selected. If you can't use that agent, they ask the one you are talking to, or Octo when
you are talking to none. For a person's words they ask the agent you are talking to. In a chat with
teammates the message names the agent, so that it answers. **Reply to selection** puts the quote in
the message box for you to go on. Where your reply wouldn't reach the agent whose words you quote,
and it alone, that agent's name stands after the quote. Take the name out to write to the chat
instead.

The agent you are talking to is the one your last message in the chat named, or went on with. In a
chat of your own that holds after a reload and on your other devices too, unless the chat's agents
have changed meanwhile. In a chat with teammates a message that names nobody is for everyone again
after a reload.

Open an inline chat link to see that conversation. On a narrow chat, a count such as
**+2** reveals the remaining links in a group. Use **View changes** next to code, or **More change actions → View technical changes**
on a saved artifact, to inspect a diff without starting a review.

A turn that made or changed a web page offers **View page**, which shows the page itself. A link to a page in a reply
opens it the same way ([Previews](Previews.md#a-pages-own-file)).

## During and after a turn

A turn in chat shows Octo's reply and one plain-language line that says what the turn did:

```
Built the map, read 6 pages, looked up 14 places ›
```

While the turn runs, the line says "Thinking…" until the turn's first step ("Starting workspace…" only while the space's machine
starts), then names the current step ("Looking up places…", "Reading pages…") and says "Thinking…" when the model works
a while between steps. Details holds everything
else: each command and its output, tool
calls, Octo's notes, reasoning titles and plan updates. This page describes where the words come from and why they
can be trusted.

If a reconnect attempt fails while the machine is still starting, the message
can remain queued. Studio keeps the activity line for up to 20 seconds. If the
machine still hasn't connected, a recovery card replaces the line. Once the
turn starts, its warning clears without waiting for the reply to finish.

## In Studio

The line sits in the turn under Octo's name, above the reply (`TurnActivityLine.tsx`). Its words
come from `turnActivity.ts`, a pure module that reads the turn's steps:

| Turn | Line |
|---|---|
| While Studio checks and sends a message | When you press Enter or click Send in an idle chat, your ordinary text message appears with `Sending…` as the composer clears. You can start the next draft while Studio checks who should reply and whether the workspace is ready. This preview gives way to the matching message or queue entry. Sending the same words twice keeps both messages. A reply from the matching run can confirm delivery even if the request stalls. If the connection drops or the 30-second deadline expires, it checks recent messages for the same sender, chat, text, client message ID and run. A stored message that started no agent, as one for teammates can, has no run and counts too. An unconfirmed text message returns to the composer or waits in **Next draft** if you started typing again. Check the chat before sending again. Studio never sends such a message again by itself. Only one that [waits on this device](Product.md#delivery-actions) goes out again by itself, under the same client message ID. |
| From acceptance until the first step | `Thinking…` while the turn waits for its lease or the first model step, including internal retries. A stopped workspace shows `Starting workspace…` until the model begins (`resolveWorkspaceStarting`, `resolveTurnRuntimeReady`). After five seconds queued behind another chat, the line says `Waiting for another chat's reply to finish…` without identifying the chat (`anotherChatWaitStartsAt`). A group evaluation stays silent until it speaks. |
| The sender’s computer takes over from a hosted machine | The single agent’s activity line can remind the sender to keep their computer on. Other readers see where the turn runs. The handoff adds no message row. Notices with a machine action keep their controls. |
| A skill import with `--start` | `Adding skills…` until the import receipt arrives, then `Setting up Writer…` in place of `Thinking…` while that turn runs. The receipt confirms only the import. Running steps and requests for approval take precedence. The Skills panel shows progress and **Open chat** while setup is underway in the active chat. |
| **Set up again** (`/skills start <name>`) | `Setting up skill…` between steps while that turn runs. Starting an installed skill needs no new import. |
| Running a labelled step | its running label, for example `Looking up places…` (the newest running step wins; in a chain, its first command that is not quiet) |
| Running an unlabelled command or tool | `Working…`; a file edit says `Editing files…` |
| A runtime status is the newest thing | `Saving your changes…`, `Trying again…` (the runtime sending the turn's request again), until anything newer arrives. A retry for evidence the answer lacked (a look the routing step asked for), or after a browser card that was refused before it was posted, reads `Working…`, since nothing failed that the person saw. A dropped stream that Codex sends again by itself leaves no message: the line keeps its step, then says `Thinking…` as after any pause. A step still running from before the turn's save never names the line again; after a retry, it does |
| The model is working with no step running, after the turn's first step | `Thinking…` (never its reasoning titles or notes), once there has been no step for 3 seconds; until then the line keeps the step before it |
| A request in the turn waits on the person viewing | `Waiting for you`, only for the person who can answer: a Shared Browser prompt of the turn's run ([Browser prompts](#browser-prompts)) |
| Done | what it made leads (the latest outcome), then the two "what it did" groups that did most (pages, places, files; the later one when they tie): `Built the map, read 6 pages, looked up 14 places`. Pages opened and read read as one phrase, counted across their sites, so the line counts every site Details lists: a comparison's research that opened pages on frame.work, pcworld.com, phoronix.com and tomshardware.com and read two on pcmag.com reads `Opened 19 pages on 5 sites`, and one that opened two pages on frame.work and a review on phoronix.com reads `Opened 3 pages on 2 sites`, never some of the sites and nothing of the others. One site's opens and reads are one phrase too: `Opened 3 pages on frame.work`, never `read a page on frame.work, opened 2 pages`. A page read is a page the browser had open, so the phrase says opened when the turn opened any page, and pages only read say so: `Read 5 pages on 3 sites` (only words that end with the site, such as `opened {n} pages on {host}`, can say how many sites instead). When one other group did as much as the second one named, and the first place is clear, the line names both, in the order they ran: `Searched phoronix.com, searched pcworld.com, opened 4 pages on frame.work`; with more groups tied, the later one keeps the place. When the step that answered (the last group) is one of the two, it leads; otherwise the bigger leads. On one site the two read in the order they ran (`Searched visitlisboa.com, read 2 pages`); on another site the step that answered leads: `Searched carris.pt, opened 2 pages on metrolisboa.pt`. Only a step that ended counts: one still running when the turn ended found nothing yet, whatever its label's `when` says. Of a step's commands, only those its exit status is about count (its last command, and those joined to it with `&&`; see "Matching a command"): a step that read two sources before its last command worked never adds "read 2 sources". In a step that worked, a command of what the step did that ran in a loop, or beside a run of the same command its result is about, counts without a number: a map turn whose six places were pinned in one loop reads `Built the map, looked up places`, never as if it pinned one, and a step of two add-points is `Looked up places` in Details. The steps are read in the order they last changed (a step that started before another and ended after it is the later one), as the chat's thread holds them and as the controller stores them with the reply, so the line reads the same when the reply lands. Then, after ` · `, what the person answered to the turn's browser prompts. A turn that opened or stopped a preview names the later of the two, and a site stopped and opened again reads `Opened a preview`. The preview card already says a preview opened, so `Opened a preview` shows only when no other step of the turn finished; no card says a site stopped, so a turn that made nothing else leads with it: `Stopped the preview, edited a file`. A step that failed never counts; when nothing else is left to say, the line says what was tried: `Tried searching the web`. A look at the page a browser turn started on, before its first step that took the tab elsewhere, never leads: the tram follow-up reads `Opened metrolisboa.pt`, not `Read a page on visitlisboa.com, opened metrolisboa.pt`; only a turn that did nothing else names it |
| Done, nothing labelled | a neutral count: `Ran 5 commands`, `Ran 3 commands, used 2 tools`, `Edited 4 files`; a look around the workspace (`pwd`, `ls`, `cat`, `rg --files`) is not counted, so a turn that only looked and answered, or only posted a card, has no line. A step that failed is not counted either (a command that exited with an error, as its own exit code says): a turn whose `jq` was missing and whose `python` answered reads `Ran a command`. When every step failed, the line says what was tried, `Tried running a command`, unless the person said no to it (its answer names it) |
| A message sent straight to Instafy's browser | `Thinking…` from the moment the routing step's card lands (Studio opens it once that step's run has ended, and decides it before) until the browser turn shows something, as nothing has opened a page yet and that turn may open none; one that opened no page and handed the message to the building turn reads `Working…` from that hand-over until the building turn's first step (no model is thinking yet: the work passes from one part to the next), unless no hand-back came and nothing of the chat runs any more (the typing row and Stop are gone too): nothing more will come, so the line goes. Then the turn's own line: one turn and one Octo row under the person's message, with no card, no notice and no `Starting workspace…` under that line (`routedBrowserFold.ts`, `typingIndicatorState.ts`, `useChatBrowserRequest.ts`). A card Studio cannot open by itself shows as any card does, with its button, and leaves as any card does once the person presses it; once its browser turn fails or is stopped before it shows anything, the person's message and that turn's own failure or Stopped line remain |
| A browser turn and the hand-back that took what it found back to the building turn | one answer: one Octo row, the browser turn's, with one line, one reply and the card. The line is the browser turn's while it reads, `Working…` from the moment the hand-back goes until its turn's first step (never a long `Thinking…` between the two parts), then the building turn's: the row's run is the newest turn's, so between the building turn's steps it never reads as done, and a Stop there reads `Stopped · opened 4 pages on visitasevilla.es, ran 2 commands`, as does a Stop in the gap before the building turn showed anything (`Stopped · opened 4 pages on visitasevilla.es`). Once done, the line names each turn's part in turn: `Opened 4 pages on visitasevilla.es, built the map`. Details lists both turns' steps; the reply, the card and the files are the building turn's. The hand-back's prompt shows nothing (no line across the chat), no `Starting workspace…` shows under the row, the composer's Stop stops whichever turn runs, and a hand-back that fails shows its failure and Try again in that row (`routedBrowserFold.ts`, `synthesizeAgentJobThreadMessages`) |
| A turn asked for Instafy's browser (`request_browser`) | the card, with its button, the site it is for and the reason, only while it needs the person. While Studio opens it by itself, `Opening Instafy's browser…` in its place, with no box. Once the browser opened for it, by Studio or by the person's press, the card leaves the chat, also after a reload: the continuation's one line ("Octo opened Instafy's browser for …", or "Opened Instafy's browser for …" after a press) and the browser turn's own line are the record. A card a newer card followed leaves too |
| Done, no step but notes, a plan or a thread in Details | a neutral count, so Details opens: `Wrote 2 notes`, `Made a plan, wrote a note`, `Started a thread` (`detailsOnlySummary`; never the notes' own words; reasoning titles alone give no line, and a status the runtime wrote itself, such as a retry, is no note) |
| Done, nothing of its own after a retry | `Took two tries` (`Took three tries`, …), so Details opens on the first try |
| Stopped by the person | `Stopped · looked up 9 places`, or `Stopped`, in one row: who stopped it follows the line only when it was someone else (`Sam stopped this`), and the chat's newest stopped turn offers Retry (Continue for a browser hand-back). [Partial replies](Architecture.md#progressive-conversation-replies) remain readable under the line while cached. The controller's notice of the Stop has no row of its own, unless its turn has none (a turn stopped before it showed anything): then that row reads `Stopped`, or `Stopped @claude` in a chat that names its speakers, since it has no header to say whose turn it was (`synthesizeAgentJobThreadMessages`, `ChatRunStopNotice.tsx`). A turn learns of a Stop within about a second (its next heartbeat), and a step it sent before then has run: an edit it made is kept, and its line names it once, `Stopped · read a page, edited a file`, with the files under it (View changes, Undo; Not saved when the turn never saved them) and a new picture on the card of a site it changed ([A stopped turn's changes](#a-stopped-turns-changes)) |
| No news for 45 seconds while not in flight | `Status unavailable` |

- While the turn runs, the line changes only to a label that has lasted: each one it shows stays at
  least 1.2 seconds, and a label replaced before its turn came is never shown, so a step that ends
  at once never flashes past (`useSteadyActivityLabel.ts`). The last one holds as long before the
  done line takes its place, except a Stop's: `Stopped · …` shows as soon as the turn is stopped.
  For the person who pressed Stop, that is when the controller answers: the answer comes once the
  Stop is committed and names the runs it canceled, which read canceled from it before their own
  records arrive on the stream (`useChatRunStop.ts`); a Stop that failed, or found its turn already
  finished, changes nothing. Stop stays through the gaps between a message's parts: from its routing
  step to its browser turn while Studio opens the browser card, and from the browser turn to its
  building turn while the hand-back goes out (as through Instafy's own retry of a failed turn), and
  for 0.6 seconds after any turn ends by itself, in case its next part follows. A press there says
  `Stopping…` and stops that next part as it starts: only a turn that carries the message on by
  itself (a card's continuation, a hand-back, a retry), never a message someone sends meanwhile, and
  with the same question first as any Stop of someone else's turn. When nothing more comes, it lets go.
  Only the chat's newest row counts, as for the typing row: once a message has its answer, nothing
  it went through keeps Stop (`chatRunStopBetweenParts`).
  `Waiting for you` shows at once, and goes at once when the person
  answered. The typing row before the turn's own line uses the same rule and says `Thinking…`
  (`Starting workspace…` while the space's machine starts) until then (a run held for an approval, and a
  long context rewrite, say so instead), and a
  screen reader hears the label it shows, never one it holds back. Its runtime-busy notice, which
  asks the person to act, shows and goes at once. A failed turn's last running label holds its
  moment too before the failure block takes its place.
- A finished turn's line is worked out from the steps the controller stored with its reply
  (`turnSteps`: each step's type, status, exit code, files and checked `activity`, never its
  command or output; `chat_activity.rs`), so a reload reads the same words even when its page of
  history starts in the middle of a long turn, also when that reply has no words (a browser turn
  whose findings went back to a build). They are read from the step messages the turn's
  runtime wrote (never one a person recorded), and a turn too long to read whole stores none.
  Without them (an older controller), the line is worked out from the steps that loaded.
- Once Details has something to show (a step, a note, a plan, a thread, or an earlier try of the
  turn), the whole line is one button that opens it (`aria-expanded`, `aria-controls`), and it
  adds no words of its own: a small arrow in the line's own muted colour follows its words, ›
  while Details is closed and ⌄ while it is open. Over the line the pointer is a hand, and the
  words darken with the arrow and underline, also while they sweep; a phone has no hover, so
  there the arrow is the sign that the line opens. A screen reader hears the line and what
  pressing it does ("Looked up 14 places, show details", then "…, hide details"), and the
  running line's announcements say only the line. It opens and closes as often as it is
  pressed, and opening Details never moves the line or changes the turn's chrome.
- A line with nothing in Details yet is plain text, with no arrow and no pointer: a new turn's
  `Thinking…` or `Starting workspace…`, a routed card's `Thinking…`, `Opening Instafy's browser…`, the `Trying again…` that stands in for a failed
  turn while Instafy sends it again, and a failed turn's last running label while it holds,
  since the failure block after it has the turn's one Details. The same words can open: a turn
  Instafy sent again has its earlier try in Details from its first moment, and the
  runtime's own `Trying again…` comes only after a step.
- A turn reads its outcome once. A failed turn has no activity line and no "Run failed" beside
  its author: its failure block is its one line, and that block's Details ("Details ›", then
  "Hide details", with `aria-controls`) lists the error text and then the steps. The error text
  is left out when it is the block's own sentence, and with nothing else to show there is no
  Details. Only a failed
  turn with nothing to show below keeps the "Run failed" marker; "Run needs attention" stays in
  the header.
- Once a running thread has completed at least three steps, its activity
  line also counts completed steps. The count does not predict time left
  and stays out of the live announcement.
- A failed turn with a confirmed workspace backup skips automatic retry.
  The sender can review the matching unsaved files and save the entire
  backup as a version without stopping the machine. The review explains
  that it can include earlier work. Cancel writes nothing. Retrying the
  request is a separate action. See [Git Service](Git-Service.md).
- A failed turn shows a short explanation and an action when one is available
  (`RunFailureMessageBody`). The sender can retry a single unambiguous assignment
  with **Retry @name**. For a shared or ambiguous prompt, a skipped step or a Persistent
  request cap, **Start a new message** helps the sender choose what to run. It never
  sends or replaces an existing draft. Teammates see a short explanation without the
  sender's sign-in details, private error text or account controls.
  A turn asked for file changes whose reply listed
  files that never reached the space, or that stopped with no reply, reads "Octo didn't finish the
  changes." (the agent's own name when the failure names one). One that changed nothing and
  replied has not failed: its reply shows with "Nothing was changed." under it. A turn that made
  its changes and whose save of them failed (the runtime's "Workspace sync
  failed: …", as when the controller refused the save) reads "Octo made the changes but couldn't
  save them.", never that the turn stopped, and its files read "Not saved this turn"
  (`origin/apply-error`), with the note "These changes weren't saved to the space. They're kept
  under History, in Unsaved work." (after a turn on a person's own computer, "They're in the
  space's folder on the computer that ran this turn.", and both places once nothing says any more
  whose machine it was): the save never reached the space, and a
  later turn saves only what it changes itself. **Retry save** asks the sender to confirm
  the current files on the original machine, including later edits. The original turn's
  save status is historical. **Retry preview** only reloads the diff. Neither action runs
  the agent again. When the AI refused or dropped the request (the Instafy proxy's `unexpected status …`,
  read by `proxyError.ts`), the sentence never names the plumbing. On Instafy AI
  (`aiAccessMode: managed` on the run's final message) it reads "Instafy AI isn't answering right
  now."; on the person's own AI it says what happened ("Your AI connection needs you to sign in
  again.") and adds "Manage AI" when AI settings can fix it. A sign-in to make again is named for
  the turn's own person once they have more than one sign-in ("Work needs you to sign in again.",
  from the failure's `aiSignIn` stamp, while Your AI still lists that connection), so they renew
  that one and not another. Nobody else reads the name. For a saved ChatGPT connection,
  **Check sign-in** tests the login used for this turn, including a backup. If it already
  works, the sender can retry. If the check confirms the sign-in failed, **Sign in again**
  opens in the chat. Signing in to the same account keeps its agents and settings.
  An inconclusive check offers **Manage AI**. A removed or replaced sign-in no longer asks
  the sender to sign in again. Checking or signing in never resends the message.
  A Persistent turn that reached
  its cap names the 50 model requests and suggests a fresh message. An
  unclassified failure has a short fallback when the raw error is unsuitable for the chat. The
  raw text behind Details keeps them all (`runFailurePresentation.ts`), except the proxy's own
  address that Codex adds to its diagnostic (", url: http://proxy:…"): an AI that didn't answer
  keeps its status and what the service said. A failure on Instafy AI whose message cost nothing
  in the end, as the controller added it up on the failure (`messageCredits`), shows one more
  plain line under its sentence: "This message used no credits." ([Credits](Credits-Billing.md),
  "Failed turns"). A message with any part charged, a turn on the person's own AI and Instafy AI's
  usage-limit row, which already says it is not the person's credits, show none.
- A local-engine turn ([Local-engine turns](Local-Engine-Turns.md)), a turn of an agent whose AI
  its owner set to Claude Code, which their own Claude Code carries out on their own computer,
  follows the same rule. Its words name Claude Code in plain text as the program that ran the
  turn, never as something Instafy offers. Its failure block directs the sender to sign in,
  wait for a reset or retry that agent, as appropriate. Instafy never sends such a turn again by
  itself. Its person's Details keep the raw text. Everyone else's keep the steps but omit the raw
  text, which can name that person's own Claude sign-in or plan. A failure block in these words
  needs the controller's own mark on the message: a message a member records with the same
  `aiAccessMode` reads as an ordinary failure. Notes the turn writes itself are never lines added
  to its reply: once the turn is done they show as plain lines under the reply and its files,
  whether Details is open or not, and they never show in Details or count toward the line.
  - While no computer has taken it, the line, and the typing row before it, read "Waiting for
    your computer…" for the turn's person, "Waiting for {Name}'s computer…" for everyone else,
    and "Waiting for the sender's computer…" when the chat can't tell whose turn it is. While the
    person's Claude plan's limit holds their turns, they read "Waiting for your Claude plan's
    limit to reset at {time}…", in the reader's own clock. The typing row says so for as long as
    the turn waits, hours or days. Under the person's own typing row, what
    makes it run: in Instafy Desktop "Start this space on this computer to run it." with a Start
    button, "Starting this space on this computer…" while it starts, by that button or by itself,
    or "Set up Claude Code on this computer in Your AI to run it here."; anywhere else,
    Instafy Desktop on Windows and Linux included, "It runs when Instafy Desktop on your Mac runs
    this space." With several agents' turns in the chat, the typing row counts them and adds what
    the queued ones wait for, whatever their AI:
    "2 queued · Waiting for your computer… · Waiting for @claudy to finish…".
  - Once a computer took it, until its first step, they read "Starting Claude Code on this
    computer…" for its person, "Starting Claude Code on {Name}'s computer…" for everyone else,
    and "Starting Claude Code…" when the chat can't tell whose turn it is.
  - Under the agent's name on the reply, its person reads "Ran on your own Claude Code, on your
    computer", and everyone else reads "Ran on {Name}'s own Claude Code, on their computer".
    That line shows even when the reply's header is hidden, and never on a failed turn.
  - A send the controller refuses because a turn it would start runs on Claude Code writes no
    message, so only its sender reads why, in place of the error row, and the text goes back in
    the composer:
    - `claude_code_turn_not_allowed`: "Claude Code turns aren't on for your account. Choose
      another AI for this agent in Your AI."
    - `claude_code_turn_unsupported`, by its reason: `browser`, "Claude Code can't use Instafy's
      browser. Ask an agent that uses another AI."; `team_plan`, "Claude Code agents can't take
      part in a team plan yet."; `attachments`, "Claude Code can't take attachments yet. Send
      your message without them."; `command`, "Claude Code reads a message that starts with / as
      its own command, so it wasn't sent. Start your message another way."; `empty`, "There's
      nothing to send."; `too_long`, "Claude Code takes messages of at most 100,000
      characters."; `execution_mode`, "Claude Code can't take a turn that waits for your
      approval."; `write_scope`, "Claude Code can't be held to part of the space's files while
      other agents write, so it can't take this turn. Send it the message on its own."
    - any other reason, or any other `claude_code_*` code: "Claude Code couldn't take this
      message."
  - A Steer into the running turn (`claude_code_turn_takes_no_input`) tells whoever tried it:
    "This Claude Code turn can't take more words while it runs. Queue your message instead."
  - A failed turn reads "Claude Code couldn't finish this turn on {Name}'s computer." for everyone
    but its person, who reads the sentence for its code:
    - `not_signed_in`: "Claude Code isn't signed in on this computer. In a terminal, run claude and
      sign in with /login, then send your message again." Away from the computer that ran the turn,
      it names that computer, or says "the computer running this space". A person with several
      logins reads which one and where to find its folder: "Claude Code isn't signed in to your
      “Work” login on this computer. Open Your AI → Connections → Claude Code on this computer →
      Manage to see this login's folder, sign in to it in a terminal with /login, then send your
      message again." On a Claude Code newer than the versions Instafy has checked, it adds "If
      you're signed in, this newer Claude Code may no longer let other apps use your sign-in."
    - `plan_limit`: "Your Claude plan's usage limit was reached, so this turn stopped. Send your
      message again after it resets.", with the reset time when Claude Code's text gives one; the
      moment the runtime adds in UTC ("The limit resets at 2026-11-14 23:03 UTC.") reads in the
      reader's own clock ("…after it resets at Sun, Nov 15, 12:03 AM.").
    - `binary_missing`: "Instafy Desktop can't find Claude Code on this computer. Set it up again
      in Your AI, then send your message again."
    - `binary_unsafe`: "Instafy Desktop won't start this copy of Claude Code because other
      accounts on this computer can change it, or a setting from your login shell
      (CLAUDE_CONFIG_DIR or NODE_EXTRA_CA_CERTS) points somewhere it can't use. Set it up again in
      Your AI." It names both causes because the computer reports them with one code; Your AI
      names the setting when Instafy Desktop finds one it can't use
      ([Settings UI](Settings-UI.md)).
    - `unsupported_version` and `probe_failed`: "This version of Claude Code can't take turns from
      Instafy. Update Claude Code, then send your message again."
    - `bare_default`: "This version of Claude Code no longer lets other apps use your sign-in for
      a turn, so Instafy can't use it yet."
    - `session_unavailable`: "Claude Code couldn't continue its earlier session on this computer.
      Send your message again to start a new one."
    - `turn_timeout`: "Claude Code worked past its time limit for one turn, so it was stopped. Its
      changes stay on this computer and weren't saved to the space."
    - `stalled`: "Claude Code stopped responding, so this turn was stopped."
    - `crashed`: "Claude Code stopped unexpectedly, so this turn ended."
    - `unexpected_configuration`: "Claude Code started with settings Instafy didn't ask for, so
      Instafy stopped this turn."
    - `unsafe_import`: "A CLAUDE.md, CLAUDE.local.md or AGENTS.md file in this space's folder
      brings in files that aren't part of the space, so Claude Code turns from Instafy can't run
      here."
    - `unsafe_link`: "This space links to a file outside it, so Claude Code turns from Instafy
      can't run here."
    - `preflight_failed`, which a folder with no git repository also gets (Details says so):
      "Instafy couldn't check the space folder. Make sure it opens on your computer and has a Git repository, then retry."
    - `claude_code_machine_stopped`: "Instafy Desktop stopped on your computer while Claude Code
      was working, so the turn ended. Send it again to run it."
    - `run_once_interrupted`: "This Claude Code turn stopped because Instafy on your computer
      stopped, and it won't run again. Send it again to start over."
    - anything else: "Claude Code stopped with an error.", with the failure's own first line after
      it only when that line passes the rule above.

    Copy message and Copy conversation carry the sentence the row shows whoever copies it: a
    teammate's copy says only that it couldn't finish, never its person's own sentence.
  - Its notes, which everyone in the chat reads under the reply once the turn is done:
    - "Claude Code skipped N steps that need your OK, since nobody can give it here. You can allow
      them in your own Claude Code settings." The turn still succeeds.
    - What its save kept on this computer, each file by name
      ([Runtime machines](Runtime-Machines.md#workspace-durability)):
      `Not saved: <paths> (Claude Code's own files stay on this computer)` for `.claude/` paths,
      `CLAUDE.local.md` and the root `.mcp.json`,
      `Not saved: <paths> (it looks like a Claude key is in it, so it stays on this computer)` for
      a file whose name or content holds one (a key in a name is replaced), and
      `Not saved: <paths> (Instafy couldn't check it for a Claude key)` for one it couldn't read.
    - "Claude Code's changes stayed on this computer and weren't saved to the space.", when the
      turn finished but its save failed (Instafy keeps the error with the turn), and the same
      sentence ending ": Instafy couldn't read what changed in this space's folder." when Instafy
      couldn't tell what it changed. The reply still shows, and the files card lists nothing, so
      there is nothing to Undo.
    - "Claude Code left N programs running when it finished; Instafy stopped them.", when a
      turn that went well left programs running.
    - The lines a Codex turn adds to its reply about pages made in another chat and about files
      the save left out, which here are notes of their own.
- While Instafy tries a failed turn again by itself (`useRunFailureAutoRetry`), the turn is one
  quiet line, "Trying again…", with no failure sentence, no red and no actions; a countdown before
  a rate-limited resend reads "Trying again in 20 s" with Cancel. Only a dropped reply and a short
  rate limit are sent again by themselves: a turn that did not make its changes already had the
  runtime's second try inside it, so its "Try again" is the person's to press, since a resend they
  ask for is a turn they pay for. Instafy's own resend costs nothing unless it ends with a reply or
  leaves the person something else
  ([Credits and Billing](Credits-Billing.md#turns-instafy-starts-by-itself)), and a failed turn
  that left the person nothing costs nothing either
  ([Failed turns](Credits-Billing.md#failed-turns)). A hand-back is never
  sent again by itself: its words alone would go out as a turn of their own, without what the
  browser found, and be charged (`isRunFailurePromptAutoResendable`). "Try again" on a hand-back
  sends that hand-back again, its claim on the browser turn and Studio's words, never the words
  its prompt is stored with ("Octo continued in the chat"), which alone would reach Octo as the
  person's request with nothing the browser turn found (`browserHandBackRetry`); it is a
  hand-back, charged as one, and goes to the agent whose card it carries on. When the controller
  refuses it (someone wrote after the browser turn, that turn is over half an hour old, or it was
  someone else's), the chat adds no row for the refusal: one line says "Octo can't try this again
  from here. Ask Octo to continue instead.", and the card's "Try again" goes, with no "Retried".
  An AI that didn't answer
  (`ai_unavailable`) is not sent again by itself either: at once it would most likely fail the
  same way, so the person decides when to press "Try again". Every resend names the failure it
  retries (`retryOfMessageId`); Instafy's own is also marked `retryAutomatic`, which only billing
  reads. The chat leaves the resent prompt out, Instafy's or the person's alike, since it repeats
  the person's own words, and the failed attempt moves into the Details of the turn that replaced
  it, under "First try" (`automaticRetryFold.ts`); a resend the person asked for is still their
  turn, and charged as one. The mark is the sender's
  word, so the chat leaves a prompt out only when the failed turn is in view, the prompt
  repeats, from the same person, the words that turn answered, and no other turn (anyone's
  prompt, or another run's messages) came between the failure and the resend: "Try again" on an
  older failure, or a resend that waited behind a busy turn, stays as sent, with the failed turn
  where it was, so its answer never reads as a reply to a later message. If that retry succeeds,
  the turn reads as a normal success; only if it fails too does the failure block show, and a
  "Try again" there folds the same way: the turn that answers lists every try before it, oldest
  first ("First try", "Second try", …). A resend the controller refused before any job ran it ends
  "Trying again…", and both failures show. Focus on the failed turn (after "Try again", or Cancel
  on a countdown) moves to its "Trying again…" line, and then to the turn that replaced it. A
  resend that writes its reply before it shows anything else grows that reply under the line, in
  the failed turn's row, until the turn that replaced it shows.
- Details (`TurnActivityDetails.tsx`) lists the turn in order: each command with its label, the
  command without its shell wrapper (the full line is its title), its state and its output behind
  a chevron, collapsed until opened; tool calls, web searches and file edits (each file named from
  the space's folder, `sites/page/app.js`, never the machine's `/workspace/<id>/…`); Octo's notes,
  reasoning titles and plan updates. A status the runtime writes itself ("Trying again…", "Saving
  your changes") is not a step and stays out, and so does a note that is only data (a browser
  card's request, the findings a browser turn hands back, which the hand-back keeps). The model's
  answer, which streams as a note while the turn runs, leaves Details once the turn's reply is in,
  also when the reply no longer reads the same: the runtime may change it after the answer (an
  integration card's retry phrase, a line about what wasn't saved), and the reply is what stands.
  An answer the runtime asked the model for again (a retry for a step's evidence, a change it
  did not make, a page it did not open) leaves Details as soon as the retry begins, also in a
  turn stopped before the retry answered.
  A browser
  row shows its site, or "Looked at the tabs" for a look at the tab list, never the tool's name.
  A search the AI ran with its own web search (see [Web searches](#web-searches)) shows the words
  it searched for, and the pages it returned wait behind a chevron, as a command's output does:
  each page's title and site, linked to the page.
  A row's label comes from its first command that is
  not quiet, so `uw geocode Baixa; uw stay …` reads "Found places to stay". Once the step ended,
  only a command its exit status is about names it (its last command, and those joined to it
  with `&&`): `uw cite …; uw cite …; uw add-point …` reads "Looked up a place", never "Read 2
  sources" with a tick over two reads that failed. A finished row reads
  in the past tense ("Opened a preview"), a running one as it runs, and a failed one as what it
  tried ("Tried checking the map"), never as what it would have done. A step still running when
  its turn ended reads as what it did not finish ("Didn't finish finding places to stay"), with no
  spinner and no tick. A row with no label reads
  "Ran a command" ("Running a command" while it runs; "Used a tool" for a tool), never a guess at what it did: the command
  itself is only its second line. A command that ran nothing (a shell given an empty script,
  "/bin/bash -lc") has no row, is not counted, and shows nowhere in the chat. Steps in a row that read the same and hold nothing behind them
  are one row that says how many times ("Browsed httpbin.org ×9"), also across a read of the same
  page between them: a form's fields are one "Filled in a form on httpbin.org ×7" row, and the
  read follows it; a command keeps its own row,
  since its output is behind it. It shows the newest 60 rows, with "Show earlier steps" above
  them; pressing that moves focus to the first row it reveals.
- Replies render Markdown headings, bold text and italics as the words arrive. If a
  closing asterisk never arrives, the saved reply shows the unmatched marker literally.
- Cards (secrets, connections, action and preview cards, team plans) stay in the turn's default
  view, under the reply: what the turn says comes first, then what it made or asks for, also for a
  card the turn posted before it was done with its site. While the reply is written, its draft
  grows in the reply's place, above the cards, in the turn's own row. Batches of text fill in
  at word boundaries. Ordinary batches catch up within 160 ms. Long lists and large
  batches get more time, up to 1.54 seconds. The last few words fade in one after another
  and shimmer through pauses. Returning to a chat shows all text received so far.
  The saved reply is immediately available to copy. If it adds a large block while you
  follow the bottom, the row opens over 320 ms to 2.4 seconds depending on how much
  of the screen it fills. Reading earlier messages skips this motion.
  Reduced motion shows each update in full and keeps the text still. When the runtime asks for
  the answer again (a retry), the answer shown stays until the retry's first words replace it
  there; it is not taken away first. Only an answer the runtime found untrue goes as its retry
  begins: words written for a browser card it refused, or a list of files that were never
  written. And the first answer of a turn that must run a command or a lookup is not drafted
  until the run has done one the runtime accepts, so no retry changes it in front of the person.
  The retry that adds the browser card of a page the turn's reader was refused drafts nothing:
  the turn posts the first answer's words as they were, with only that retry's card under them.
  Any other retry's own words are drafted as they come, also in two rare turns that do not end on
  them. In one, the runtime keeps the first answer (the first run did run a real program, in a
  shape the check does not accept, and the retry ran none), so the saved reply can differ from
  the last words shown. In the other, the retry did no lookup the runtime accepts either, so the
  turn fails and its error takes their place. A turn whose browser step
  ended its run on the approval lane (a step the person said no to or left, or a page waiting for
  their input) shows no draft until its reply lands: the runtime settles that reply, with its
  own sentence for a prompt left to run out ("Your OK didn't come in time, so I didn't do that
  step. Send a message when you're ready and I'll ask again."), or, after a no in a turn with
  no build after it, the turn's own words alone, which say once that nothing was sent and ask
  what to try instead, as the step asked them to. The file
  changes stay under the reply and its cards. Run traces keep their full view.
- Octo is not asked for replies the person could send next, and none is shown or sent for them:
  Enter in an empty composer sends nothing, and the composer's own completion, when the person
  turned it on, is its only ghost text. A thread started before this still holds the instruction
  to end a plain-text reply with them on its own line (2-3 quoted replies joined by ` · `), so that
  line leaves the reply and is kept nowhere (`without_offered_replies_line`, `jobs/mod.rs`). A
  question whose answer Octo needs is not one of those
  ([A question with buttons](#a-question-with-buttons)).
- A turn whose only action is a browser card that Studio opens by itself (every address it opens
  is one the person's messages or Octo's earlier replies show) posts the card and no reply of its
  own (`post_only_the_card`, `jobs/mod.rs`): the card says where the browser goes, and the browser
  turn says what it found. An empty reply shows nothing and notifies nobody. A card that waits for
  the person, such as one for a page Octo found itself, keeps the turn's reply above it: what it
  found, what it didn't, and what the card opens. The runtime reads a card's hosts as Studio does,
  a page's file name (`…/connections.html`) and a query's value included, from one list of cases
  both are tested against (`card_hosts_fixtures.json`). The browser rule tells Octo which, and that a
  reply that does show beside a card never says a page opened before a browser tool saw it, or what
  the browser will submit, send or buy.
- A command on its own in the conversation is one row: its label (or "Ran a command"), its
  state and a chevron that shows the command and its output.
- The typing row that shows before the turn's own line, or under a newer message while a turn
  runs (a person wrote in the meantime), says "Thinking…" ("Starting workspace…" while the space's machine
  starts), never Octo's notes or reasoning
  titles, for the same reason as the line. It goes as soon as a row of that turn says what the
  turn is doing: its own line, a routed card's `Thinking…`, or the card the
  routing step posted while that run's record catches up. It leaves nothing under that row, not
  even its blank space. So a turn shows one Octo row, and that word never comes back under its
  line. A row whose turn is over, stopped too, stands for that turn alone: under it the typing row
  shows for whatever goes on, such as the turn **Retry** started, one that waits for a computer,
  or another agent's, also when that one has its row higher up. A thread's row, always the last,
  still hides it unless the thread has its answer.
- When the runtime supplies a short progress sentence, it replaces the generic
  “Thinking…” in the typing row. If the turn gets its own activity row before
  the answer arrives, the same sentence keeps shimmering there. Specific actions
  and approval requests take precedence. The sentence disappears with the first
  visible answer text or when the turn ends. It never becomes part of the reply
  or saved history.
- The running line is the turn's one polite live region; it announces a new label at most every
  5 seconds. Reduced motion turns the sweep off. On coarse pointers the line and the rows are at
  least 44 px tall.
- A message without a valid `activity` (an older runtime, history, a label that breaks a rule)
  counts as an unlabelled step, so mixed versions read the same.

## A question with buttons

When Octo needs a decision, its reply can end with one question and two to four answers to press, at
most one of them recommended. The reply says "The fastest repeat is every hour.", and the card under
it asks "What would you like?" with **Every hour** (recommended), **Just once, now** and **Don't set
it up**. The question ends the turn, so no machine waits for the answer.

A skill says when to ask this way. The automations skill does, for a repeat faster than every hour.
It says so in its one-line description, which the prompt lists with the other skills': Octo often
answers from that line, without opening the skill. The line says "with buttons if you can", because a
turn without buttons and an older runtime read it too. The prompt also says how (`CONTRACT`,
`jobs/choice_question.rs`): one `request_choice` action, in plain words without Markdown, never to
confirm what the person just asked for, and never for a secret or a sign-in, which have cards of
their own. The reply's words say why Octo asks, and only the question asks, because the card shows it
right under those words. A reply that ended "Choose what you'd like instead." above a card that asked
"What would you prefer?" asked twice.

- The words come first. The reply's text ends with the question and its numbered options (`1. Every
  hour (recommended)`), which is what an older app, the command line, a chat's preview line and
  Octo's own history show, and what a person can answer by typing. A notification never shows a
  reply's words. The runtime sends a structured copy beside the text, the controller keeps that copy
  with the reply (`ui.choice`) where the text ends with exactly the same words, and Studio shows the
  card in place of those words where both still match. So a button never says anything the text
  doesn't, and a message that a client records keeps no copy. `runtime_contracts::choice_question`
  has the rules, and Studio's copy (`choiceQuestion.ts`) is tested against the same list of cases
  (`choice_question_fixtures.json`). A question that breaks them stays text: one with five options,
  say, or with an answer that is longer than 60 characters, runs a command or names somebody.
- A press sends the words on the button as the person's own message, which everyone in the chat
  sees, and does nothing else. It goes to the agent that asked, and leaves the draft in the message
  box as it is. The message also says that it is a press (`choiceAnswer`). With no AI to read it,
  nothing is sent, the question stays open, and the chat says why ("Connect AI to send your answer,
  then pick it again.").
- The person picked those words but did not write them. So a press uses no device grant
  ([Agent Job Trigger](Architecture.md#agent-job-trigger)), and no browser turn reads it as the
  person's own words (`reads_as_persons_own`, `jobs/conversation_context.rs`). That holds while it
  waits in the send queue, also for **Send now** there. Once the person rewrites it, it is their
  own message.
- The next message anyone writes answers the question, pressed or typed, and switches its buttons
  off. A newer question does too. The answer that was picked is the filled one from then on, and the
  others dim. These answer nothing: a prompt the controller writes in a person's name, for a
  scheduled run or a goal's next turn, neither of which waits for an answer; one that Studio sends
  for a browser card or a hand-back; and a message that could not be sent and is left in the queue.
  A press that could not be sent switches the buttons on again. They are off for someone who can
  only read the space.
- Tab reaches the buttons and Enter picks one. "Recommended" is written on its button. In a browser
  and on Desktop the cursor is back in the message box after a press, except under a finger, which
  would get the keyboard over the chat. Where the card is narrow, as on a phone, the buttons are
  stacked and as wide as the card.
- A turn that answers in plain text, because it has to change files or reports on a selection, has no
  action to ask with, so it asks in words. So do a browser turn, a team's helpers and checkpoints,
  and Claude Code. What a scheduled run does is in
  [Automations](Automations.md#schedules-and-threads).
- `CHAT_CHOICE_BUTTONS=off` on the controller keeps no copy, so every app shows the text.

A helper's questions to the person (`request_user_input`) are something else: the helper's part of
the work stays unfinished until the person replies to them
([Worker questions and human replies](Multi-Agent-Evaluation.md#worker-questions-and-human-replies)).

## A stopped turn's changes

A Stop cancels the turn's job on the controller at once. The turn learns of it from its next
heartbeat (every running job sends one each second) or from a report the controller refuses, and
then shuts down. Right before its routing step asks a model, and right before it writes its request
into its thread, a job asks the controller whether it still holds its lease, so a Stop that came as
it was being leased (just after the message was sent, or in the gap between a browser turn and its
build) leaves nothing in the thread and reaches no model. A step the
model sent in between has run: an edit is in the space's folder, and
the job's own save at its end keeps it. The executor that ran the turn then sends the job's one
end report (`POST /agent/stopped`): the paths whose `git status` changed during the turn, as one
`file_change` step and the `apply/files` artifact a finished turn's reply carries
(`jobs/stopped_turn.rs`). A Stop can also reach a job after its model is done, while its changes
are saved: the controller then refuses the job's completion, and the job loop sends the same
report of the files the finished turn's reply lists, with that turn's own save (`origin/apply`).
A Stop that reaches the controller once the model is done but before the save is let in refuses
that save (the controller lets no save in for a job it stopped): the turn waits for its heartbeat
to say so, about a second, and then ends as one that lost its lease, with the same report of the
change it kept and never saved. Any other failed save fails the turn, as before.

The controller takes the report only from the runtime that held the job, with that runtime's
current token, once, and within five minutes of the Stop (long enough for a save whose sync gave
no answer in time to ask its origin for it first); a marker among the job's artifacts says
it was taken, whatever an earlier attempt of the job left there. It records the step in the
turn's thread and nothing else: the job and its run stay cancelled, and the turn's charge stays
what the Stop left (its reserve). The report carries no usage: an artifact other than the files
and the save is refused.

An edit is counted once. The report's step names each file by its place in the turn's folder, as
the turn's own edit steps name it. When the chat already shows a file, because the edit's own step
was recorded before the press, the controller leaves it out of the step; when the chat shows every
file the report names, the report restates the turn's newest edit step (its own item, so Details
keeps one row for it) with the files attached. So the line reads `Stopped · read a page, edited a
file`, Details lists each edit once, and the files show under the line with View changes and
Undo. A turn that lost its lease never saved its changes: its files say Not saved ("Stopped before
these changes were saved"), and a later turn saves only what it changes itself. A turn stopped
while it saved shows what that save left, with its version. Until the report comes, the stopped
row's change line reads `Saving…` (its line already reads `Stopped`, with no Stop button and a
ready composer): its save runs on, and the change takes that line's place once it lands. A row
whose report never comes drops `Saving…` five minutes after its save began, so it never waits for
a report the controller would no longer take.

The step stays in the history later turns read, so a turn that goes on, or undoes it, knows what
the stopped turn left. A turn whose save ran before the Stop reached it reloaded the views open on
the sites it changed right after that save, as every saved change does (below); for one that never
saved, every view open on a site it changed loads it again now, as after an Undo, and the site's
preview is pictured again.

Undo under a stopped turn's unsaved files puts them back as the saved version has them, in the
folder the turn ran in, with no message and no turn, behind Studio's own "Undo this change?"
dialog. The report of a turn that lost its lease says what the turn left in each file (its blob id,
or null for a file it removed) and which of them the folder already held changed when the turn
began (`undo` on its `apply/files` artifact, with the machine that ran it). Studio puts nothing
back and says why, with the agent's Undo offered instead, when a later turn of the chat changed one
of the files, or when the turn found one already changed (the person's own edit, an earlier turn's
unsaved work): putting it back as saved would take that back too. Otherwise it asks that folder's
own origin (`POST /git/revert {paths, keep: true, expected}`, on the machine that ran the turn,
else the space's one ready machine, else the one its turns run on now, or the Desktop folder's),
which checks each file under its locks: one that no longer holds what the turn left (a turn still
running, a turn in another chat, the person's own edit) refuses the whole Undo, and one that reads
as saved is left alone. The origin keeps what it undoes on an `undone` recovery ref, which the next
save, refresh or stop pushes, so History then lists it under Unsaved work, as a saved change's Undo
keeps the version it undid. The machine then reloads and pictures those files' sites (below). A
failed save, and a turn whose Stop came after its model was done, keep the Undo that asks the
agent, as does a file the space's history leaves out (tmp, dependencies), which stays as it is.
"Ask the agent to undo it" sends a message in the person's name that names the change by its time
(and its day, unless that is today), never by an id. It asks one agent: the one whose change it is
when the person can use it, else the one they talk to in the chat, else Octo. The message starts
with that agent's name where it would not reach that agent alone by itself: another one would get
it, or teammates are in the chat, where a message that names nobody is for them
(`agentToAsk.ts`, which the buttons on selected text go by too). An agent finds its own message by
the id in the metadata. One that can't is also told what was asked for ("Please undo the change
from your message at 8:47 AM, for “Write the notes page”"): an agent on Claude Code, which gets a
message's words and nothing else, and one that undoes another agent's change ("from claude’s
message").

The chat's next turn does not save such a change with its own. A save takes whole files, so a turn
that changed a file still holding a stopped turn's unsaved change used to save both, and nothing
said so. Now a turn that may save first puts back each unsaved change of a turn the person stopped
and has not asked for again, before it changes anything and as that change's own Undo would
(`jobs/stopped_change.rs`): through the origin in its own process, under the same locks, only while
each file still holds what the stopped turn left, and never a change whose files that turn found
already changed. What the files held is kept on an `undone` recovery ref, so History lists it under
Unsaved work, and the machine reloads and pictures those files' sites. The turn's runtime then
tells the controller (`POST /agent/stopped/put-back`), which takes it only from the runtime that
holds that turn's job and records the line an Undo leaves, in other words: "The change from “…”
was stopped before it was saved, so it was taken back before the next change". So the stopped row
reads Undone in every Studio, with no Undo left to press, and this turn and later ones read that
the files no longer hold the change. This happens after the turn's routing step, which reads the
message as it was sent. A browser turn, a read-only turn and a turn on the person's own Claude Code
put nothing back.

A change that can't be put back stays in the folder: the person changed one of its files since, the
stopped turn found one already changed, or the person asked to go on with it (Continue under the
Stop). When the turn's save then takes a file that still held it, the turn's reply carries a
`stopped-turn/saved-later` artifact that names the stopped row and those files. Once a save has
taken every file that row still shows, it reads "Saved later" in place of "Not saved" ("Stopped
before these changes were saved. A later change saved what was left of them with its own."), its
View changes stays, and its Undo says a later turn changed the file and offers to ask the agent.
Unless the person asked to go on with the change, the reply also ends with one sentence: "This also
saved what was left of the change that was stopped earlier (“…”)." The quote is the person's own
words, without the lines the controller adds for what they attached. A save takes the file as the
turn left it, and the turn may have changed or removed part of the stopped change, so both promise
only what was left of it.

A turn the person asked to undo that very change (the row's "Ask the agent to undo it", whose
message names the row) says in its own reply what became of it: its save adds no sentence, and its
artifact marks the change `undoAsked`, which the row does not read. Either way the artifact is the
last word about those files: nothing of the stopped change in them is unsaved any more, so later
turns put nothing of it back and say nothing of it, whatever changes those files next.

Undo under a saved change saves a new version that reverses it, on the space's own origin. Once
that version is saved, the card says so and the chat's history gets its line (below); then the
machine's folder, which serves the page the person sees, follows that version (`POST /git/revert
{paths, saved}` on the folder's own origin), as the refresh before a turn would. That folder is on
the machine the change was saved from (the origin its save went through) while that machine is
ready, else on the space's one ready machine, and only then on the one the space's turns run on
now, which a space whose machine nobody chose has none of until a chat opens Instafy's browser. A
machine that stopped answering keeps its folder's origin until it is swept, and any folder that
answers can follow a saved version. The folder moves only when it holds no unpublished work and no
local edit is in the way, keeps every local edit, and pushes nothing. Neither the card nor the
line waits for the folder. A Desktop folder whose own origin saved the version holds it already.
On a computer the controller can't contact, the folder and a page shown from it follow before the
computer's next turn.

Every change to a site's files reloads the views people have open on it, from the machine, never
from a turn: a turn's change once its save is done, either Undo once the folder holds the files as
the Undo left them, and a change a Stop kept that its turn never saved, once the controller has the
stop's report (a turn whose save ran before the Stop reached it sent its own after that save, so
none is sent twice). For each site whose open preview's folder holds one of the changed files
(`jobs/preview_pictures.rs`), the machine sends the site's reload, `instafy bind command <site>
reload '{}'` from the workspace with no credential, so every open view of the page, on every
device, loads it again; then it pictures the site again for its card, so the check's own page never
takes that reload halfway. No skill tells a turn to send a reload of its own: one from the machine
covers every page, whichever skill made it.

The command finds the server of the site's folder by the `.bind/server.json` in that folder or the
nearest one above it. That file names the server's address (`url`) and each site it serves (`sites`:
its `name`, address `prefix` and folder `dir`, a real path). The command takes the site whose `dir`
is the folder; the folder that holds the file also names the server's only site. Any other folder
below that server is a page it does not serve, and its reload reaches nobody. The command posts
`{"name":"reload","args":{}}` to `<url><prefix>/__bind/command` on the loopback address, with the
admin token kept in `.bind/admin-token` beside that file: one line of 16 to 128 letters, digits, `_`
or `-` (with any other, it sends nothing). The server sends each open view of the site a `reload`
command over its events stream, and answers how many views it sent it to (`{"viewers": n}`).
`instafy bind serve` is such a server, and so is any other that answers the same way. A site whose
server takes no reload (a dev server that reloads its own views, a plain file server) keeps its open
views as they are until they load again; the machine logs that and shows it to nobody. The machine
runs nothing that writes into a site's folder for a reload: after an Undo that would be a change no
save takes, which a stop would keep as unsaved work and which the next Undo's folder follow would
refuse to move past.

An Undo that worked leaves one line in the chat's history, in the controller's words: "The person
undid the change from “…”", quoting the person's request that made the change (`POST
/projects/:id/messages/:id/undone {paths}`, `change_undone.rs`). A change a hand-back made (Octo
carrying on a browser turn, in the person's role) quotes the person's message that browser turn
carried on, never the hand-back's own words. Studio names the files the Undo put back or removed,
and the line keeps them (`undonePaths`); when the Undo left some of the change as it was (a file the
turn's save never took, one the space's history leaves out), the line names the files it undid
("… in sites/page/app.js only"). A line that is lost on the way is sent again a moment later. The
line is kept out of the transcript: no bubble, no notification, never unread and never a chat's
preview on Home, and no turn, so no credit and no daily message. Only the controller writes it: a
message a member records never keeps that `kind`, and Studio and the runtime read a line only with
the controller's `source`. Every later turn reads it with the history, and the first turn on a
restored thread of either lane after the Undo, whose thread never saw it, reads it after its restore
note; so "keep going" carries on what is still open, never the change the person took back. When the
line names the run that made the change, the routing step reads neither the line nor that run's
request and turns: it only picks a route, and an undone change is never one to carry on. The files the line names read as undone in their row, which then offers no Undo for them and
no stop's Continue, after a reload or a switch of chats too; a file it does not name keeps its state
(Not saved, say). A row whose files are all undone reads `Undone ›`, its files folded behind it,
whatever the row read before (`Changed the site`, a page's or a file's name); one with some of them undone counts
them (`Edited 3 files · 1 undone`).

A file the turn gave another name reads as that, never as two files: a save lists it twice, as one
file removed and one added, and `Edited 2 files +134 -134` said nothing of a page renamed with three
lines changed. When those two files are all of the change and share at least half of their lines
(`renamedFile.ts`), the row reads `Renamed index.html to home.html ›` with only the lines that changed
on the way, its two files folded behind it. Studio reads that from the two diffs the row already loads,
so the row keeps its place without words until both are in, and a space with no machine running, whose
row has no diffs, counts the two files.

A row's line counts come from its files' diffs, and the space's machine answers one at a time: another
row that asks at the same moment, or during a save, hears that the machine is busy, with no diff. The
row asks again for about ten seconds, and shows no count for a file it got no answer about, rather
than a file with no changed lines.

A Stop reaches the next turn of each thread too. From the controller's notice of a press of Stop
(the one notice that names who pressed it), that turn reads "The person stopped “…”: make nothing
it asked for (no section, heading or wording of it, even to hold something else) unless they ask
again.", naming the request in the person's words: for a browser turn or a hand-back, the message
its card carried on, and for a Continue under an earlier Stop, the request it continued. A thread
that holds a turn of the stopped request is not resumed: Codex can't take a turn back out of a
thread, and on a thread that still showed it the stopped request and its reads, a turn built the
stopped section to hold the next change. So the next turn of each lane that ran the request (its
building turn, the browser turn of its card, a Let Octo continue of that turn, a hand-back of what
they found) starts a new thread, from the chat's replay, which leaves the request, its steps and
its browser turns out and keeps its Stop's line in their place. The provider state saves that
thread with the Stop it was started after, and later turns resume it. Any other thread the state
names is left for a newer Stop of a request that ran in its lane: the state still names the thread
from before the Stop after a turn that failed or a granted turn, which save none, and after a team
plan's turn, which keeps it. A run the Stop ended counts though it left no step, as the history
doesn't say whether it had begun. A thread the request never reached (the building thread after a
Stop of a request only the browser ran) is resumed, and reads the line after its restore note. A
change the turn's save kept stays until the person undoes it: a building turn's line names its
files, from the stopped turn's report, and the next turn reads them as they are. A browser thread reads a Stop's or an Undo's line only for a request one of the chat's browser
turns was asked, in the person's words without the routing step's summary after them. Of the other
messages it reads only the person's own that still stand: one that is new, or lost, replays them
with the chat's browser turns, and a restored one reads those since its last turn after its restore
note. A browser thread that read a message the person then stopped, or whose change they undid,
starts again from the replay, which leaves it out, so the words of a message that stayed with Octo
and that the person took back never reach a turn a page can ask to type them. One that is new, or
lost, reads those lines since the chat's first browser turn after its replay. A Continue under the
Stop asks for the request again: no turn after it reads that line, and its turn resumes the thread
that holds the stopped turn. "Send now" on a queued message, which interrupts the reply it waited
behind, is no Stop.

A turn's save takes the space's lease, and a Stop can end the job while that save holds it. The
stopped job may still release its own lease (releasing grants nothing, and its token does nothing
else), and a save or an Undo that meets a lease whose job has ended ends it instead of waiting for
it to run out, so an Undo right after a Stop is never told the agent is saving. A lease a running
turn holds is that turn's alone: the person's own Studio on the same machine, or another of their
turns, waits for it like anyone else, and never takes it over as a renewal of its own.

A job a stop of its machine put back in the queue is not cancelled: the controller turns its report
down, and the job's next lease takes the work up.

## Where labels come from

Every step a runtime streams (a command, a tool call, a web search, a file edit, a status the
runtime writes itself) may carry an `activity` in its message metadata. The runtime attaches it
from trusted data only, in this order:

1. **A skill pack installed with the runtime.** A pack declares its commands in `bin` and labels
   their subcommands in `activity` ([Skill packs](Skill-Packs.md#activity-labels)). The pack is
   pinned by its release sha256 in `packages/runtime-agent/skill-packs.json`, which is the trust
   root. A pack a space imports itself never supplies labels.
2. **Instafy's own CLI**, from a table in `runtime-agent` (`jobs/activity_labels.rs`):
   `instafy web read <url>…` is "Reading pages" and counts its URL arguments; `instafy web search`
   is "Searching the web" (the step itself keeps only the query and the number of results);
   `instafy preview open` and `instafy preview check` are quiet (the preview card already says it),
   with a past form for Details ("opened a preview", "checked the page"); `instafy preview close`
   is "stopped the preview" once it exits 0 (Studio names the later of the two: a preview opened
   only when no other step of the turn finished, one stopped when the turn made nothing else); `instafy bind init|serve`,
   `instafy tunnel start` and `instafy conversation list|search|grep|show` have their own words;
   `instafy secrets …` and `instafy agents context …` are quiet.
3. **A few common tools**: package installs (`pnpm`/`npm`/`yarn` `install|i|add`), test runners
   (`pnpm test`, `npm run test`, `cargo test`, `pytest`, `vitest`), builds (`pnpm build`,
   `npm run build`, `cargo build`) and `git clone`. Web searches ("searched the web", counted
   per query; see [Web searches](#web-searches)), file edits, browser tool calls
   ("used the browser") and other tool calls ("used a tool") have fixed labels too, as do the
   runtime's own statuses: saving the turn's changes, retrying a request, and asking again for
   evidence an answer lacked ("Working"). A Shared Browser
   step names its site (see [Browser steps](#browser-steps)).
4. **A look around the workspace** is marked as one (`builtin/plumbing`, quiet, in an unlabelled
   command's words): a command made only of `pwd`, `ls`, `cat`, `head`, `tail`, `wc`, `rg`,
   `grep`, `find`, `cd`, `echo`, `printf`, `true`, `test`, `[`, `sleep`, `which`, `stat`,
   `realpath`, `dirname` and `basename`, a command asked for its own help (`uw cite --help`), or
   the runtime's own memory script on its own (`python AGENTS.py`, which only prints the space's
   memory at the start of a turn).
   Anything that writes a file (`echo hi > a.html`, `cat <<'EOF' > a.html`), deletes or runs
   something of its own (`find -delete`, `find -exec`, `rg --pre`, a substitution, a function the
   script defines under one of those names) is not a look. Studio leaves looks off the line.
5. **Anything else gets no label.** Studio counts those steps instead ("Ran 3 commands").

A label is never built from command output, page text, a page title or text the model wrote. The
only values that fill one are a count (`{n}`) and, for a browser step, a host name the runtime
checked (`{host}`). Octo's own status notes and reasoning titles never feed the line: they are
free text written after reading pages, so they stay in Details.

## Matching a command

`runtime-agent` reads only a command's argv (`command_argv`), or its command line when there is no
argv. A `bash -lc '<script>'` script is parsed with tree-sitter-bash, the parser Codex's own command
checks use. A script over 16 KiB, or one that does not parse cleanly, gets no label (and is never
a look).

- The script is split into simple commands. `NAME=value`, `env`, `command`, `exec`, `time`,
  `nohup` and `timeout <duration>` in front of a program are skipped, and redirections are
  ignored.
- The program is resolved in order: a shell function the script defines that only runs a pack
  command with its own arguments (`uw() { node <pack>/scripts/uw.mjs "$@"; }`); a command a pack
  declares in `bin`; `node <path>` where the path ends in `<pack>/<entry>` of an installed pack or
  in the space launcher `.agents/skills/<pack>/<path>`; Instafy's CLI; the common tools. A function
  that runs anything else hides a command of the same name.
- A pack command's subcommand is its first argument that is not an option. Its label is
  `activity[<command>][<subcommand>]`, else `activity[<command>]["*"]`.
- Command and process substitutions, words built from variables, here-document bodies, function
  bodies that are never called and `case` bodies are never looked inside.
- The step's `activity` is its first labelled command. Up to 3 further distinct labels go in
  `also`; Studio names the step by the first of them that is not quiet. `count` is how many simple commands matched; a match inside a loop counts as an unknown
  number (`null`), and the line then says "looked up places".

Exit status reaches Studio through the step's own `status` and `exitCode`; a label with
`when: "success"` counts only for a command that exited 0.

A step's exit status is its script's: that of its last command, and that of the commands joined
to it with `&&` (`b` runs only once `a` exited 0, so `a && b` exiting 0 means both did). A map
turn's `uw set …; uw validate …; uw reload …; instafy preview check …` exited 0 with validate's
error standing, and Details said "Built the map". So only those commands take the step's result,
and every other labelled command's entry carries `result: "unknown"`: one that ran before the last
command (`uw cite a; uw add-point b`), either side of `||` (`a && b || c` runs as
`(a && b) || c`), all but the end of a pipeline, a negation, an `if` and its branches, a statement
sent to the background with `&`, and a loop that may run many times or not at all: one entry
stands for every round, and the loop exits as its last round did, so only a `for` over one word
written out takes the step's result. What follows a here-document's start on its line runs as
anywhere else: `cmd <<'EOF' | tail -3` is a pipeline, and `cmd <<'EOF' && next || other` a list.
Once the script's own `set -e` (or `set -euo pipefail`, `set -o errexit`) turned errexit on, a
command on its own that fails ends the script, so each one after it takes the step's result too,
as with `&&`; a list, a pipeline or a group keeps its rule, since `a && b` that fails at `a` goes
on. A label is two entries when some of its commands take the step's result and others do not
(`uw cite a; uw cite b`), and when a step has more labels than fit, those that take its result
stay.

Which command of a failed `&&` chain failed is not known: the ones before it worked and the ones
after it never ran. The chain reads as what it set out to do, as its line said while it ran: the
first command in it that says what it does ("Tried reading a source" for
`uw cite … && uw add-point …`, "Tried checking the map" for `uw set … && uw validate …`). Nothing
in it counts.

## The `activity` object

```json
{ "v": 1, "key": "pack/interactive-map/uw/add-point", "role": "content",
  "live": "Looking up places",
  "done": { "one": "looked up a place", "other": "looked up {n} places", "some": "looked up places" },
  "count": 1, "also": [] }
```

- `role` is `content` (what the turn did; the two that did most are named), `outcome` (what it made;
  the latest leads the line) or `quiet` (shown only while it runs and in Details; a quiet label's
  `done` is its row's past tense in Details).
- `done` is one form for any count, or `one`, `other` (with `{n}`) and `some` (count unknown).
- `when: "success"` counts the step only when it exits 0. Studio counts any step only once it
  ended, so this is the runtime's word for older Studios.
- `result: "unknown"`: the step's exit status is not this command's (see above). Studio never
  names it as what was tried, and counts it in the line only without a number, in a step that
  worked, when it ran in a loop or beside a run of the same command its result is about. A step
  that ended is named in Details by a command its result is about (the first of them that is not
  quiet), without a number when the same command also ran where its result is not known. A step whose labelled
  commands all ran before an unlabelled last one (`uw validate … | tail -5`) reads as a plain
  command: "Ran a command".
- Browser steps may also carry `host`, `pageKey` (16 hex characters, never the URL), `step` and
  `approval`. Which of the person's own steps the browser refused chooses the label and is not
  carried itself. What the browser did on its own during a step rides along in `also`, which
  Studio lists after the step in Details and never on the line.

## Web searches

A search the AI runs with its own web search (OpenAI's, which Codex calls with its search tool: a
person's own ChatGPT login, or Instafy AI where the proxy searches for it) is one search step,
which shows as the search starts, so the line reads "Searching the web…" while it runs, never
"Thinking…". Once it ends it says "searched the web" on the turn's line, or "searched the web 3
times" for a step that searched three queries at once. It shares its label with `instafy web
search`, so a turn that used both says so once, counted. Codex names a search's words only when it
ends: the step's start names only its call, and its end fills in the words and the pages.
runtime-agent makes the step from Codex's search events (`codex.rs`, `web_search_step`, and
`extract_codex_messages`): at the end, a `web_search` item with the words
searched for (`query`, the queries joined with ` · `, and each of them in `queries`), and `pages`,
the pages the search returned, each an http(s) address of a public site and its title on one line.
An address with a user name, a port of its own, an IP address or a machine on a local network is
left out, and so is everything else of the search: what it wrote, snippets, and the name of the
tool. Details shows the words on the step's row and the pages behind its chevron, linked to each
page.

Only a search is a step. A call's start does not say what it does, so every call of the search
tool reads "Searching the web…" while it runs. Opening a page or finding text in one with the
search tool, and its other commands, end with no words and no pages: the proxy runs only searches
for Instafy AI, so such a call may have run nothing. The runtime ends the step of a call that
searched nothing `declined`, with no words and no label, and Studio shows no step for it: no row in
Details, nothing on the line, never "tried".

A search whose request failed (the provider or the proxy answered with an error, or the request
never reached them) gets no end from Codex: its tool returns the error, which a release build of
Codex only logs, answering the call "aborted" for the model, and the turn goes on (a debug build
stops the turn instead). So the runtime's wrapper of the search tool (`managed_web_search.rs`,
`EndedSearch`, on every run, a person's own login too) ends the step that call's start posted, with
no words, before it returns the error: as a search that was tried ("Tried searching the web") when
the call asked to search, else as a call that searched nothing. A search still open when its turn
ends (an error, an abort, or the turn's end) ends as one that was tried too, so it never reads
"Searching the web…" on through a retry's run, nor "Didn't finish searching the web" after a turn
that ended.

`instafy web search` exits 0 only when it found results. A search that was sent and found nothing,
or that no provider answered, exits 2: that step was tried, so the line never says "searched the
web" for it, and a search after it that found results is the one the line counts.

A call of the command that sent nothing is no step, as a call of the AI's own search that searched
nothing is none. With no search key in the space (`no_provider`), or with the turn's searches used
up, the command exits 3, and a call it refused (bad options, a refused query, a link-only site)
exits 64. The runtime ends such a step `declined` when the one thing it names in the step is one
`instafy web search` and that command is the last thing the step runs, alone, so the step's exit
status is its own (`activity_labels.rs`, `search_command_sent_nothing`: from the step's argv and its
exit code, never its output). A command Codex itself refused arrives `declined` already. Studio
shows no step for a `declined` command whose only label is the web search: the line reads
"Searching the web…" while the call runs, as for any call of the command, and then nothing of it,
never "Tried searching the web" for a search there was nothing to send to. A step that also names
something else (a page read in the same script), or whose exit may be another command's, reads as
before: a command after the search (`instafy web search … > r.json && jq … r.json` exits 3 when jq
can't read its filter), or one beside it in a pipeline.

Whose words the step shows depends on who searched. For Instafy AI the proxy's search bridge says
which queries it searched, as it sent them (`searched_queries` in the answer's `results`, which
Codex never gives the model; see the proxy README), and the step shows those and counts them: it
takes e-mail addresses, account numbers and long numbers out of a query, does not send one that
looks like a key, a repeat or more than 4, and runs no image or other command. A query it did not
search, or whose search failed, is not shown, and a call it searched nothing for is no step.

A person's own ChatGPT login searches the words the AI wrote, as they are, on the person's own
plan, and nothing on the way says which it searched. Those words can carry what the AI took from
the conversation or the workspace, so the step shows them only as the bridge's query rules would
have sent them (runtime-agent `search_query.rs`, held against the same cases as the proxy's): an
e-mail address, an account number or a number of 9 or more digits is taken out, and words that
look like a key or a password, are longer than 200 characters or have nothing left are not shown.
The pages answered the words as they were searched, and a page found by an e-mail address can name
its owner, so when the rules took anything out of a search's words or held any of them back, its
step lists no pages. A search none of whose words pass is no step.

An Instafy AI message runs at most 2 searches in all, or 8 when the person asks for deeper
research, whichever of its jobs runs them: a team plan's lead and workers, and the build after the
browser, share them (`docs/Credits-Billing.md`, "Web search for Instafy AI"). A search past them,
or one made while web search is off, does not run, so it is no step either: the AI reads that the
message has used its searches, or that search is off for now, and answers from what it has found
or read. The chat names no limit and no price; Credits shows what the searches cost.

## Browser steps

A Shared Browser step says what it did and on which site: "Searching visitlisboa.com…" while it
runs, then "Searched visitlisboa.com, read 2 pages" in the turn's line.

- **The browser reports it.** The Shared Browser controller (`assets/shared-browser-cli.js`)
  adds `activity: {step, url, approval}` to each step's result: the step's kind, the masked
  address of the page the step left the tab on (only on a site the run may read) and how it was
  allowed. It comes from the browser's own state, never from page text. `approval` is `once` when
  the step waited on a prompt (its site's or its own) and the person allowed it, `routine` when
  routine browsing took an acting step without one, `free` for a site's own search
  ([Shared Browser](Shared-Browser.md#human-approval-policy)), and absent when the step needed no
  answer. A click that checks or unchecks a box, a radio button or a switch, and leaves the tab
  on its page, chose an option: its `step` is `choose`, so a form's clicks on its size and
  toppings read as filling the form in, with its typing, in one row of Details.
- **runtime-agent keeps four facts** (`shared_browser_activity.rs`), when the tool call ends:
  `step` (one of `navigate`, `open_tab`, `snapshot`, `search`, `submit`, `click`, `type`,
  `choose`, `press`, `scroll`, `tabs`, `status`); `host`, the address's domain in lower case without a
  leading `www.` (an address literal, a name without a dot or one the contract rejects gives
  none); `pageKey`, the first 16 hex characters of the SHA-256 of the address without its
  fragment, never the address; and `approval`, `once`, `routine` or `free` from the controller, or
  `denied` / `expired` / `once` from the step's terminal consent code (`once` for
  `approval_stale`: the person said yes, and the page then left its site or changed the control
  a second time in the run). A step whose time ran out answers with the page as it is, which
  the controller names as a look (`snapshot`, or `status` for a page too busy to read): a step
  that can take the tab to another page (`navigate`, `open_tab`, `click`, `choose`, `press`,
  `search`, `submit`) keeps its own kind as its `step`, and the look chooses its words ("Read a
  page on pcworld.com"), so Studio knows the tab may be on another page now; any other step is
  the look. When the step starts, a `navigate` or `open_tab` in the Shared Browser names no
  host yet ("Using the browser"): the browser may still refuse the address before anything
  loads. Its host, from the address Octo asked for, comes with the browser's own navigation:
  the controller writes a `navigate` action to its action log once every check on the address
  has passed and before the page loads, runtime-agent reads the log while the step runs, and
  the step then sends one update that names the site ("Opening {host}"). A path on the tab's
  own site names the site of the page the tab is on. A refused address
  never reads "Opening {host}" while its step runs; the step's end names the site as before,
  so Details still read "Tried opening {host}". Typing with submit, or Enter, reads as browsing
  when it starts, since only the browser knows whether it sends the site's own search: as the
  step acts (after the person's yes, when it asked) the controller marks its action in the log
  `"step": "search"` when its prompt asked as a search, or when it went without a prompt as the
  site's own search, and the step then sends one update that reads "Searching {host}" on its
  own site. The browser on the person's device says
  nothing before its answer, so there the step takes the host from the address Octo asked for
  when it starts. Any other step, and a step
  whose result names no page, uses the last host the turn's browser steps named. A step the
  person said no to, or left unanswered, never reaches the page, so its kind comes from the tool
  call (typing with submit is `submit`, a form), unless the browser had judged it before it
  asked: a search field's typing with submit, or Enter in it, is `search`. The controller prints
  only that word on a failed command's stdout (`{"ok":false,"activity":{"step":"search"}}`, or
  `submit`), and runtime-agent puts it in its own terminal answer for the call that ended the run
  (`terminalConsent` plus `activity.step`), from which only the kind is read: "you said no to a
  search", not "a form". A failed step the person allowed at its prompt adds `"approval":"once"`
  there; a failure that does not end the run (such as a control the page changed after the yes,
  which the step asks about again, and which also prints `"changedAfterYes":true` beside
  `activity` for runtime-agent to count) keeps both in its own result, so Details list the yes:
  "You allowed a click on visitlisboa.com" beside "Tried browsing visitlisboa.com".
- **A step the browser refused as the person's** (accepting a consent banner, signing in,
  choosing a file, showing a credential, typing a password, code or payment detail) also prints
  `"refused"` with the action policy's word for it (`consent`, `sign_in`, `upload`,
  `reveal_secret`, `sensitive`), and runtime-agent keeps it as a fifth fact, so Details name the
  step for what it was: "Tried accepting cookies on metrodoporto.pt", not "Tried browsing
  metrodoporto.pt". Any other word names nothing.
- **What the browser did on its own.** A step after which the browser declined the page's cookie
  banner itself, before Octo read the page, carries `"declined": "cookies"` in its activity, once
  the banner's refusal is gone after the press (a banner whose button took no press is not said
  to be declined);
  runtime-agent keeps that one word as a sixth fact and adds a quiet `also` entry to the step's
  own label on the step's site, and Studio lists that entry as a row of its own in Details,
  after the step: "Declined cookies on frame.work". The line never names it, and a step that
  failed lists none. Any other value names nothing.
- **The labels** (`jobs/activity_labels.rs`):

  | Step | Running | Done (one / other / some) | Role |
  |---|---|---|---|
  | `navigate`, `open_tab` | Opening {host} | opened {host} / opened {n} pages on {host} / opened pages on {host} | content |
  | `snapshot` | Reading {host} | read a page on {host} / read {n} pages on {host} / read pages on {host} | content |
  | `search` (typing with submit, or Enter, in a search field; while it runs, from the browser's mark in its action log) | Searching {host} | searched {host} / searched {host} {n} times / searched {host} | content |
  | `type` into the site's own search box, not sent yet (the reading it targets lists the field as a `search` field, the `searchbox` role, or a field in the page's search area) | Searching {host} | typed a search on {host} (Details only) | quiet |
  | `type`, `choose` (and a click that checks a box or a radio button) | Filling in a form on {host} | filled in a form on {host} (Details only) | quiet |
  | `submit`, `click`, `press`, `scroll`, `tabs`, `status` | Browsing {host} | browsed {host} (Details only) | quiet |
  | a step refused as the person's: `consent`, `sign_in`, `upload`, `reveal_secret`, `sensitive` | Accepting cookies on {host}, Signing in on {host}, Choosing a file on {host}, Showing a password or key on {host}, Entering private details on {host} | none: it never happens (Details: "Tried accepting cookies on {host}") | quiet |
  | beside a step: the browser declined the page's banner (`declined: "cookies"`), in `also` | Declining cookies on {host} | declined cookies on {host} (Details only, its own row) | quiet |
  | no host known yet | Using the browser | used the browser | content |

  Opening, reading and searching carry `when: "success"`: a step the person said no to, left
  unanswered, or that failed (a link-only site, an error) opened, read and searched nothing, so
  the done line never counts it (Studio counts no failed step at all). "Opened google.com · you said no to opening google.com" cannot
  happen; a turn whose only step was refused reads "You said no to opening google.com".

  A look at the page a failed open left (the site's not-found page, or what a site sent before it
  closed the connection) is part of that failure: Details reads "Tried opening
  alcazarsevilla.org", then "Tried reading alcazarsevilla.org", both with a cross, never "Read a
  page on alcazarsevilla.org" with a tick, and the line never counts it (`turnActivity.ts`).
  Studio reads it from the steps alone. A failed `navigate` or `open_tab` does not say whether it
  left a page or none (the browser refused it before it loaded anything, or its site did not
  answer, and the tab still shows what it showed), so it counts only once the turn knows the
  page the tab showed: a step named it (its `pageKey`), or a `snapshot` named no site (a blank
  page). From there, until a step that worked takes the tab elsewhere (one whose time ran out
  included), the tab shows that page or a page one of those failed opens left: a `snapshot` (or a
  `status`, for a page still busy) at a page the turn had not seen, on a site one of them asked
  for (or a part of it, such as `en.`), is part of that failure, and so is any later look at that
  page, after another failed open or a look at the tabs too. A look at the tabs, or another step
  that may have moved the tab and did not work, leaves the tab's page unknown again, so a failed
  open after it counts for nothing until a step names the page. A turn that knows no page yet
  (an earlier turn left the tab on a page it has not looked at) counts a look after a failed open
  as any look: that page may be the one the earlier turn left.

- **Studio** groups browser steps by key and host. Pages opened and read count by distinct
  `pageKey`, so reading a page twice is "read a page"; searches count each time. After a group on
  the same site, a group's trailing " on {host}" goes: "Searched visitlisboa.com, read 2 pages".
  "Used the browser" (a step taken before any site was known, such as listing the tabs) leaves the
  line once a browser step names its site: "Opened 2 pages on visitlisboa.com, read a page", not
  "Used the browser, opened 2 pages on visitlisboa.com". Its row in Details says what it did: a
  look at the tab list reads "Looked at the tabs".
  A host in punycode shows in Unicode when all its letters are of one script (or one of the CJK
  sets written with Latin, Unicode's "highly restrictive" profile), so "münchen.de" reads as
  itself and a name that mixes scripts stays in punycode (`activityHost.ts`).
- **The Personal Browser** (Desktop) reports the same `activity: {step, url, approval}` on each
  step's result, from its own state: the kind (`search` or `submit` for typing with submit and
  Enter, by its own classifier), the masked address of the page it left the tab on (only on a
  site the agent may use there, never a link-only or private one) and how it was allowed: `once`
  after a dialog the person allowed, `routine` or `free` (a site search) when routine browsing
  took it without one. runtime-agent keeps the same four facts for `instafy_personal_browser` as
  for the Shared Browser, so its steps read "Opened carris.pt, read a page" too. A step it
  refuses ends with an error and names nothing more than its tool.

## Browser prompts

When a Shared Browser step needs the person's answer, the turn shows it as one row under its
activity line, to the person who started the run only, and the line says `Waiting for you`:

```
🔒 Octo wants to send the form “Search” on visitlisboa.com.   [Deny] [Allow]
```

- **The row** (`BrowserApprovalRow.tsx`) names the step in one sentence: `Octo wants to use
  {host}.` (or `to open {page}.` when the site prompt names the page it loads), `to open {page}.`,
  `to click “{label}” on {host}.`, `to type into “{label}” on {host}.`, `to send the form
  “{label}” on {host}.`, `to press Enter on “{label}” on {host}.`, `to press {key} on {host}.`
  and `to search {host}.`,
  plus `It goes to {site}.` when the step sends a form to another site (a form, or a step whose
  sentence lists what it sends), and `It may go to {site}.` for any other step bound to another
  site: a link, or a choice in a form (Space on a toggle, a click on a box), which the runtime binds
  to the form's address though only the page's own script would send it. A step that stays on the
  site says nothing of where it goes. `to search {host}.` is a site's own search: typing with
  submit, or Enter, in a field the browser's policy puts in its search category, whose form makes
  it a search by its structure (a GET of the page's own origin that the browser sends on Enter,
  everything else it sends read in full, none of it key-like, and no export or sign-out address),
  whose label the runtime leads with `Search this site` in place of a category. It names no
  field, and a form that sends anything else of the person's (another field, a ticked box) still
  says what it sends. A box with no form, a form that cannot be read in full, one that sends a
  key-like value or makes an export or sign-out address, and a form that posts or goes to another
  site, whatever its words say ("Find…"), ask as before, by their own names. The runtime leads a
  form step's label of the page's own words that would show as that title, however they are
  spaced, with `Change something`. Only the words change: such a search asks exactly when it
  did. The browser view's sheet asks in this same sentence. `{label}` is the runtime's
  already-masked name of the control, cut at 40 characters: the page's own words appear only
  here, where the person needs them to decide, never in the line. The runtime leads its label
  with the step's category (`Delete, cancel or sign out: Delete account`); the row quotes only
  the name and says what a risky category adds as a sentence of its own (`Octo wants to click
  “Delete account” on example.com. It may delete, cancel or sign out of something.`). An
  ordinary step's category (`Change something`) adds nothing (`browserApprovalLabel.ts`, from the
  runtime's fixed list of titles). `Allow site` answers a site
  prompt and `Allow` one step; neither button takes focus. While the answer is sent, the pressed
  button keeps its word in view with a spinner beside it, in the room the button already had
  (`pendingLabel="beside"`). In the prompt's last minute the row
  says `Expires in under a minute`; an error shows after the buttons. The row is a labelled
  group, says `Octo needs your answer: …` once to screen readers, and its buttons are 44 px tall
  on coarse pointers.
- **Where it shows.** ChatPanel provides the prompt of the viewer's running browser job
  (`turnBrowserApproval.tsx`); the turn whose job that run serves claims it and shows it under
  its line, with no avatar of its own. When no turn on screen claims it within 300 ms (the turn
  is not in this view), the chat shows the same row at the end of the transcript, with Octo's
  avatar only when the message above it is not the same run's (`fallbackRowContinuesTail`):
  one avatar per turn. The browser view's sheet shares the same approval state, so answering one settles both.
  Another chat's prompt never shows in this chat's browser view, and only the asking chat's Browser tab says
  `Approve` ([Shared Browser](Shared-Browser.md)). While the asking chat is not on screen, a toast names it
  (`Octo is waiting for your OK in “…”.`, with `View`; a press anywhere on its message opens the chat too) and its tab says
  `Approve`; the prompt itself shows and is answered only in that chat.
- **Once answered**, or left to expire, the row goes and the turn's done line gains one clause
  after ` · `, and Details an entry with a lock. A step the person said no to, or left, never
  happened: that entry is its one row in Details, never also a step that was tried:

  | Outcome | Clause |
  |---|---|
  | allowed | `you allowed a search on visitlisboa.com` |
  | said no | `you said no to a search on visitlisboa.com` |
  | no answer | `skipped a search on visitlisboa.com: no answer from you` |

  The noun comes from the step's own `activity` (`step` and `approval`), so it reads the same
  after a reload: `a search`, `a form`, `a click`, `typing`, `choosing an option`, `a key press`,
  `opening {host}`, or
  the site itself (`the site` when the line already names it). The host is left out when the line
  already names it first: `Searched visitlisboa.com, read 2 pages · you allowed a search`.
  Several answers read as the latest one counted: `you allowed 2 steps`. Only the step whose
  prompt the person answered carries their answer: a no, or a prompt left to run out, ends the
  browser for the turn, and the calls the turn makes after it are marked as ended at an earlier
  call (`terminalConsent.endedEarlier`), fail, and carry none, so one Deny reads `you said no to
  a search`, never `you said no to 3 steps`. When no step carries an
  answer (an older runtime), the prompts answered in this tab stand in, named by their
  operation.

## The label rules

The runtime, the controller and Studio check every label with the same rules
(`packages/runtime-contracts/src/chat_activity.rs`, pinned by `chat_activity_fixtures.json`, which
Studio's and the pack installer's copies are tested against):

- a `live` label starts with an upper-case letter and is at most 40 characters;
- a `done` form starts with a lower-case letter and is at most 48 characters once `{n}` is 999;
  `{n}` is the only count placeholder and appears exactly once in `other`, never elsewhere;
  `some` is required with `other`;
- plain words only: letters, digits, single spaces and `' , . - – · : ; ( ) & ! ?`; no control or
  bidi characters, no `www`, no dot inside a word, no `@`, `/`, `<`, `>`, `[`, `]`, `{` or `}`
  (apart from the placeholders);
- an `activity` with an unknown field, a bad count or more than 3 further labels is dropped as a
  whole.

## Trust

The line is exactly as trusted as Octo's reply, because the same runtime writes both. What this
design guarantees is that third-party content (command output, web pages, Octo's notes written
after reading them) never becomes label text, and that even a misbehaving runtime can only show a
short plain phrase.

The controller is the only way a label reaches a message. `POST /agent/message` (a runtime agent
token with `agent.message`, for a job its runtime leased) wraps the runtime's metadata under
`details`; the controller checks `details.activity` and lifts a valid one to the message's
top-level `metadata.activity`, removing it from `details` either way. Every other write path (a
recorded message, a dispatch) drops `activity` wherever it appears. Studio reads `activity` only
at the top level of an assistant message whose `source` is `agent` and that belongs to the turn's
job, and checks it again.
