# Site previews

Status: off unless configured. The local dev stack (`scripts/run-e2e-dev.mjs`) turns it on for itself. Production and
self-hosted deployments stay off until an operator sets the variables below. Hosted launch is blocked on the items in
[Before a hosted launch](#before-a-hosted-launch).

A site preview shows a site running in a space's machine inside Studio, to the space's members only. Nothing becomes
public, and no consent question is asked. A public link is still `instafy tunnel`, which Octo uses only when asked.
Instafy's browser cannot show a space's own sites: its safety policy blocks the space's own addresses (localhost,
127.0.0.1, private addresses) and non-web ports, so a site running in the space is seen through a preview.

## How it works

1. Octo starts a site in the space's machine and shows it with one command,
   `instafy preview open --title <title> --serve-cmd "<command with {port}>" --start [--path <path>]`: the CLI picks the
   site's port, starts it and posts its card (item 8). The `instafy-frontend-previews` skill tells it
   when. `instafy preview check --port <port>` takes a local headless look first. A turn on a restored provider thread
   and a direct workspace-change turn (such as "make a page and show me a preview") load no workspace memory snapshot,
   so their prompt names the workflow skills that match the request strongly (at most three,
   with the file to read). A direct change emits no browser action, so there the research skill's
   `instafy web read` line takes the browser skill's place, as the way to read a public page. The browser rule on every turn that can ask for Instafy's browser says that it opens public addresses only.
   A turn that makes a page (a new `sites/<name>/index.html`) and leaves it with no card gets it from the runtime,
   once its change is saved and before its reply: `instafy bind card ./sites/<name> --json`, the step a check that
   passes takes, titled from the page and run with the turn's own credential, so the card goes to the turn's chat.
   Not for a page that was there before the turn (the record may not know whose it is), one the space's record of
   its pages holds (another chat's, or one whose card was opened before), one a preview shows, one that loads files
   from outside its folder (a check holds its card back too), a stopped turn, or a site an installed skill's command
   made, which that skill serves its own way (`jobs/page_cards.rs`). A page that loads files from outside its folder
   can't be opened, so the reply gets a line of its own under the turn's words, one for all such pages: "The new page
   isn't ready to open: it uses files from outside its own folder." A page that says "checked <date>" or "seen
   <date>" in typed words has its card held back the same way, by its check, by this step and by `instafy preview
   open` itself for a page `instafy bind serve` serves (only `site.trust` and `site.cite` write those words, from a
   fact that says how its page was read); its reply gets the line "The new page isn't ready to open: a line on it
   says "checked" or "seen" with a date, which has to be fixed first."
   Then each page the turn changed, new or not, is checked, its files only and with no credential
   (`instafy bind check ./sites/<name> --json --files-only`, at most three pages and 20 s in all; not another chat's
   page, nor one where the turn only added a record, nor under a reply that declines or says nothing). Where the page
   doesn't show something, such as an item, a column past the fifth or, on a page made before, a value with no source,
   the check's one plain line goes under the reply ("“Three tablets” doesn't show Warranty: a comparison page shows
   five columns."). Claude Code turns have neither the card step nor this check yet.
2. The CLI checks that something is listening, asks the controller for a preview, starts a rathole client for it and
   tells the controller it is ready. It never prints a URL. Its JSON output has ids, the port, the path, a status and
   `viewerHostSuffix` (for a dev server's allowed-hosts list).
3. The controller records a preview card in the conversation: an `action_request` message whose `details.preview`
   holds the preview's id and port, and no URL. Each run that opens a site posts its own card, so a conversation can
   hold several for one site. Studio draws only the latest one in full; an earlier one shrinks to a line ("Hello ·
   opened again further down"), so a conversation shows one card per site, at its latest place. The card looks like a
   link preview: a picture of the site, its title with a lock (private) and, when a press does something, a chevron,
   and one line of facts (see
   [The card's picture and facts](#the-cards-picture-and-facts)).
4. A member presses the card. Studio asks the controller for a viewer session and shows the site as a tab in the
   conversation's side pane, next to Chat, Browser and files, under the same browser bar (title, Reload, Open in new
   tab). The pane says "Opening <title>…" from the press until the site's page is in: loaded, and drawn for a page
   that says it draws itself after it loads (see `ready` under [Messages](#messages)). The card never opens by
   itself, and cards in history never open anything.
5. The tab's × closes the pane and revokes its session. The card says nothing while the site is live. If the preview
   is closed, the machine stops, or the server stops answering (Octo stopped it, say), the card reads "Stopped", with
   how to get it back (see [Waking a stopped site](#waking-a-stopped-site)), and the pane says "This site is stopped."
   in place of the site, with **Start again** where a press can start it. Neither names a port. When a turn in the
   space ends, the latest card of each preview asks for a new probe at once (the pane does, while it is on screen),
   since a server that stopped sends no event. While the pane is on screen it checks the site every 15 s and the cards
   of that preview read its answers, so they ask nothing themselves. A pane whose site stopped answering drops its frame
   and loads the site again once a check says it answers; a pane whose session the controller refuses because the site
   stopped asks for a new one only once a later check says the site answers again.
6. While the pane shows the site, its heartbeat (about once a minute) counts as activity in the space, so the idle
   sweep does not stop a machine someone is looking at. This counts only for members who may change the space, the
   same rule as Studio's own activity ping and as starting a stopped machine: the space pays for the machine, so a
   view-only member's viewing keeps nothing up. Each person's viewing does this for at most 4 hours a day per space.
7. A site `instafy preview open` knew how to start can be started again from the card or the pane after the machine
   slept (see [Waking a stopped site](#waking-a-stopped-site)).
8. `instafy preview open --serve-cmd "<command>" --start` starts the site: the command as argv (never a shell) from
   its directory in the workspace, in its own session so it outlives the process that started it, without terminal
   input, with its output appended to `.instafy/agent/logs/preview-<port>.log`, and with the environment stripped of
   credentials by the same rule as `instafy bind serve --detach` (no `CONTROLLER_*` value except
   `CONTROLLER_BASE_URL`, no `SUPABASE_*` value, no credential-like name, and none of the turn's `INSTAFY_TURN_*`
   values, since the site outlives the turn). It waits up to 60 s for the port, the same
   as a wake, and exits 2 with the log's path when the command exits first or the port stays silent (then the command
   is stopped). `--json` adds `startedPid` (null when this same site already ran on its port and nothing was started)
   and `logFile`. The log is Instafy's, not the person's work: a turn's file list never counts it, as it counts nothing
   else under `.instafy/`. `instafy preview close` stops the site it started (and one a wake started), but only while
   its recorded pid still runs the command line recorded when the site answered.
9. **One site per port.** Without `--port`, `--start` picks the port and writes it where the command says `{port}`:
   this same site's port when it still has it (the same command from the same folder of the same space; another
   space's site on the same machine never is), else the first free port from one chosen by the command and its folder,
   between 20000 and 29999, that no other site here holds or has an open preview on. With `--port`, a port where another server answers is refused (exit 3) and names the site that holds
   it. The controller refuses an open whose title or folder differs from the open preview on that port with
   `409 port_in_use` ("Port 4173 already shows 'Lisbon in 3 days'."), unless the open says it replaces that site
   (`replace`, `--replace`): a preview is keyed by machine and port, so such an open would take the other site's
   card over. The CLI opens this same site under a new title with its card's title instead (the card the 409 names,
   `details.title`, is the one it opened for the same command, folder and path), and an open whose `ready` answers
   with the card it already had says "Its card is already in the chat." and posts none.

```
runtime   instafy preview open --port N --title T
            → controller POST /projects/:id/previews            (job, machine or writer)
              → broker POST /tunnels {labels: {kind: preview, visibility: private}}
            → rathole client 127.0.0.1:N
            → controller POST …/previews/:pid/ready              → the card
Studio    Open → controller POST …/previews/:pid/view            → viewer URL, kept in memory only
            → <iframe src="https://p-<label>--<tunnel hex>.<PREVIEW_DOMAIN>/">
Traefik   HostRegexp router → forwardAuth → broker GET /preview-auth
            → controller POST /tunnel-broker/hooks/preview-auth  (cached by broker ≤ 5 s)
            → rathole → 127.0.0.1:N in the space's machine
```

A member can **Present** a site whose page says it can share its view, and the others **Follow** it live; see
[Follow-Mode.md](Follow-Mode.md).

## The card's picture and facts

- **Facts line.** `instafy preview open --summary "<text>"` (1 to 80 characters, one line, no control or direction
  characters; the controller checks it like the title) is kept with the preview. Without one, the card shows the
  page's own `<meta name="description">`, read when its picture is taken. Studio shows either as one line of plain
  text, cut at 80 characters, never Markdown or a link.
- **Taking the picture.** Once `/ready` reports the site live, `instafy preview open` loads `http://127.0.0.1:<port><path>`
  in the runtime image's own Playwright and Chromium (the engine `instafy preview check` uses) at 1280×800 in dark mode
  and keeps a 640×400 JPEG (quality 70, or 50 when that is over 256 KiB, else none), within 15 s in all. A preview
  keeps one picture, which Studio shows in its light and dark themes alike: a page that follows the person's light or
  dark mode is pictured dark, since a light picture would be a bright block in a dark Studio, and a page with only a
  light look is pictured light, as it shows. A page that draws itself
  after it loads marks it: `data-instafy-ready="false"` on its `<html>` element, then `"true"` once drawn (the map
  engine sets it once its tiles and description are in). The picture then waits for `"true"` instead of a quiet
  network, up to 30 s in all, and a page still drawing by then gets no picture, never a half-drawn one. The JSON gains `thumbnail`
  (`uploaded`, `skipped` or `failed`) and `thumbnailReason`; the exit code never changes. `--no-thumbnail` takes none,
  and no later check takes one for that preview's card either; `--thumbnail <file>` sends a picture a skill made itself
  (JPEG, PNG or WebP, at most 512 KiB and 2000×2000). `instafy preview check` takes a new one from the desktop page it
  already loaded (in dark mode too), when this machine has a preview open on that port and path, so a check after a
  change also refreshes the card.
- **After a turn.** `open` records, with each preview it opens on the machine, the folder the site's server runs from
  in the workspace (`siteDir`), and `open` and `check` record when they last pictured the site for the card
  (`pictureAt`): `open` also when no picture came of it (a blank page, one that never loaded), since a new open's card
  starts with none; a check that could take none records nothing, so the card's older picture still counts as older
  than the turn's change. While a turn's changes are saved, each preview whose folder holds a file the turn changed
  after that is checked once more, at the size its picture comes from (`instafy preview check --desktop`), from the
  workspace: at most three previews and 30 s in all, a check starting only with 15 s of that left, none once the turn
  is stopped or its changes could not be saved. A file in the folder of another of the space's previews, inside a
  preview's own folder, is that other site's change only: a comparison served from the workspace itself is not
  pictured again for a turn that changed only another open preview's site. Any other file the turn changed still
  counts for it, since its folder is the whole workspace. The reply does not wait for it: the check goes on after the
  reply is posted, and the card's picture changes in place once it is sent (`preview.thumbnail_updated`). The check
  keeps the picture in a file (`--picture-to <file>`, for the runtime only, with the preview's id, the page's
  description and when the page began loading in `<file>.json`), and the runtime sends it with its own credential,
  which still works once the turn has ended. The check itself is given no credential: it goes on while the next turn
  may run, another member's with other granted secrets, and any process in a runtime can read another's environment,
  so it gets only what a helper that outlives a turn may have and the settings it reads (`PREVIEW_CHECK_ENV_KEYS`:
  where Node finds Playwright and Playwright its browsers, the skill packs whose link-only lists the capture enforces,
  and the reserved preview ports), never the turn's granted secrets. A picture older than one taken since (the next
  turn's own check, which records when it took its picture before it sends it) is not sent, nor sent again after the
  runtime's credential is renewed. So a turn that stopped before its own check still leaves the card showing the site
  as it left it, and a turn whose own check took a picture after its last change adds nothing. A check that looked at
  the page and kept no picture (a blank page, one that never said it was ready, a redirect, one that did not load)
  leaves a picture of the site from before the change, so the runtime drops it, with the page description read with
  it, unless a picture was taken since the check began: the card then shows no picture, and under its title only a
  `--summary` the turn gave. That holds when the turn's own check after its change kept none too, since that check
  recorded nothing. The runtime logs why, in the check's own words (its reason and the kind of its first problem,
  never the page's text, title or an address). The check's screenshots, picture and report go to a folder removed
  after it, and a check that fails, runs out of time or is stopped ends with every helper it started and leaves the
  old picture. A preview with no recorded folder or id, or opened with `--no-thumbnail`, is left alone.
- **What the capture may load.** Only the site's own loopback origin directly. Every other request goes through the
  image's `browser-egress-proxy`, an instance of its own on a free loopback port: public addresses on ports 80 and
  443 only, connected to the address it checked. Another loopback port, `localhost` names, private, link-local,
  CGNAT, metadata and reserved addresses are blocked, WebSockets included. Instafy's bundled site policy is
  empty. If the workspace or a skill pack supplies explicit site rules, their translator, cache and archive copies
  are checked too: a `no-agents` site is never fetched, and a `no-reuse` site, which
  `instafy web read` may read, is not loaded into a picture Instafy keeps and shows. Without the proxy binary nothing off the site's
  origin loads. A redirect is checked too: Playwright follows one without asking the request rules, so every
  connection off the site first passes Instafy's own gate in front of the egress proxy (local and link-local
  addresses included, which Chromium would otherwise send around a proxy), which refuses by the whole address of a
  plain-HTTP request and by the host of a TLS one or a WebSocket. A redirect to an https copy that a wrapper writes into
  its path or query, which the gate cannot read, means no picture is kept. The page loads as an anonymous first visit: a fresh context with no person's session, cookies,
  location or browser profile, service workers blocked, downloads refused, new windows closed, no permissions.
  `instafy preview check` follows the same rules and lists blocked requests as `blocked`, not as page errors.
- **Without a browser** (self-hosted without Chromium), the CLI reads the page's HTML from 127.0.0.1 (at most 512 KiB)
  and uses its `og:image` only when it is on the same `127.0.0.1:<port>` origin, at most 512 KiB, and a JPEG, PNG or
  WebP by its bytes. An `og:image` on another host is never fetched.
- **Upload.** `PUT /projects/:id/previews/:pid/thumbnail` with `{image: <base64>, contentType, source:
  "capture" | "og_image" | "file", description?}` (at most 768 KiB). Only a job or machine token bound to the
  preview's runtime may upload, as for `/ready`; people cannot. The controller decides the type from the bytes (JPEG,
  PNG or WebP; never SVG or GIF), reads the size from the header (64 to 2000 pixels each way), caps it at 512 KiB, and
  removes metadata (EXIF, XMP, ICC, comments, text chunks, anything after the image) without decoding pixels. At most
  6 uploads per preview a minute and 60 per runtime an hour. The same runtime, and only it, drops the picture with the
  page description read with it (`DELETE /projects/:id/previews/:pid/thumbnail`, counted with the uploads) when a
  check of its changed site kept no new one.
- **Storage.** One picture per preview in `runtime_preview_thumbnails` (RLS on, no client policy). It goes with every
  new open of the preview (a preview is keyed by machine and port, so a site that replaces another on the port has the
  same id; the CLI takes a new picture once that site is live), when the preview is replaced (`supersededBy`) or closed for good,
  and with its space. A preview stopped by a sleeping machine keeps its picture. One closed on purpose whose card can
  start it again keeps its picture and page description, unshown while it is closed, so the card shows both again
  once a press brings the site back; once a newer tunnel takes its port, no press can, and the picture goes then. A
  card whose record now names another site shows neither that site's picture nor its facts.
- **Reading it.** `GET /projects/:id/previews/:pid/thumbnail?v=<version>` applies the rule `GET` of the preview uses:
  members who may open the preview (a private runtime's preview is a 404 to others). The answer is
  `cache-control: private, no-store`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none';
  sandbox`. `GET` of a preview gains `summary`, `pageDescription` and `thumbnail: {version, width, height, capturedAt}`
  or null. Studio fetches the picture with the person's own session into an object URL once the card is near the
  screen, within the chat's in-memory image budget (40 images, 64 MiB). Never a Storage object, a signed URL, an
  iframe, a notification or part of the card message, which stays ids-only.
- **Refresh.** Each upload publishes `preview.thumbnail_updated {previewId, version, runtimeId}` with the preview's
  conversation, built as `preview.wake` is, so the same `/events` filters apply, and a drop publishes it with
  `version: null`. It carries no picture and no description; the latest card for the preview asks `GET` again and
  every card reads the answer.

## Map history

When a signed-in person reads a single preview, the controller can return
`pageFolder` for a recorded working directory of the form `sites/<slug>`.
Lists, jobs, machines and service roles omit it. Studio checks the current
project, the pinned workspace origin and the exact `map.config.json` entry
before showing [Map history](Git-Service.md#history-in-studio). A frame title,
URL or message cannot nominate a folder. The workspace path stays out of
the frame and the chat's preview reference.

In a hosted workspace, Studio can also keep an open map current for an
editor. It checks the saved configuration and the blobs of the local JSON
layers it names at the same revision. A push can cover several commits.
When those inputs change, Studio asks the machine serving this preview
to follow the saved workspace under its checkout lock. This uses the
saved form of `/git/revert` with an empty path list. It creates no commit.
The map renderer handles the site reload and restores its own camera and
layer preferences. An open history comparison keeps its two selections.

Chat Undo and an open map can both observe the same new version. In one
Studio tab they share an in-flight checkout request and reuse a confirmed
result for five seconds. The project, serving machine, folder origin and
revision must all match. A failed or blocked request can retry immediately.

If a local edit blocks the update, save it and use **Retry map update**.
Studio also offers retry when it cannot verify a saved layer. A successful
checkout update confirms the revision on the machine. The renderer can
still report a separate loading error.

### Returning to a map

After a Studio reload the map gets a fresh viewer address. In a versioned
workspace, Studio can restore the camera and explicit layer switches in
the same browser tab. It waits for the signed-in chat, live preview and
exact map file checks above. Each saved view belongs to one chat, preview
and folder. It stays in tab session storage, outside the synced layout
and the agent's context. Losing chat access or a missing or denied preview
clears the corresponding view.

The map kit opts in with `map-resume` in its `layout-ack`. After the first
draw, Studio sends one `map-resume` with a fresh document ID and either
the saved view or null. A `map-view` reply must come from that document,
frame and origin. Only the five camera numbers and up to 24 numeric layer
keys are saved. Links, pins, selections and device permissions stay out.
Using location or follow mode disables this exchange for the viewer.
Receiving a group snapshot also ends it, even when viewing privately with GPS off.
Studio clears any pending place selection and stops accepting new selections,
site questions and presentation updates from that frame. Pausing, leaving or
navigating inside the frame cannot turn the group camera into a saved view.
Reopening a fresh viewer can restore the last personal view.
An explicit link or an interaction during opening takes priority.

Older sites still open. To check which kit files an upgrade would replace,
run `uw upgrade sites/<name> --dry-run` with a kit supporting this exchange.

## Which chat made a page

A page made for a person (a comparison, a map, a page to share) belongs to the chat that made it: another chat's turn
reads it and never changes it, and the runtime holds it to that. The controller keeps which chat that is, in
`space_pages` (RLS on, no client policy): one row per space and page folder, the folder the site is served from
(`serve.cwd`; the workspace itself is the person's own site and has no row).

- **Written when a card is posted.** `POST …/previews/:pid/ready` writes the row with the chat the card went to and
  answers with it (`page: {folder, conversationId}`, `conversationId` null for a page nobody's). A later card for the
  same folder keeps the row's chat, whichever chat it goes to.
- **Only a folder the opening turn made is given to its chat.** `POST …/previews` takes `pageFolder`: `new` when the
  turn that opens the card made the folder, `existing` when the folder was there before that turn began (the runtime
  writes down the folders a turn begins with, and `instafy preview open` reads them). A folder with no row that is
  `existing`, or of which the opener says neither (an older CLI), gets a row with no chat: nothing says who made it,
  and giving it to the chat that opens it first is how a page changed hands when a hosted space lost its own file. A
  `new` folder is its chat's whatever an old row says: the folder that row named was taken away, and this is another
  page of the same name. A card posted in a thread nobody asks in (an automation's, a bound site's) gives its page to
  no chat.
- **Given to each leased turn.** A leased job's payload carries the space's rows (`space_pages.pages`: folder, title,
  how it is served, when it was last opened, and `conversationId`), at most 200, the most recently opened first. A
  row's chat is left out when it is gone for the person the job runs for: the conversation no longer exists, they moved
  it to Trash, or nobody asks in it. So a page whose chat is gone is not read-only in every chat. The row keeps the
  chat: taken out of Trash, it has its page again.
- **The runtime's file is a copy.** The runtime takes those rows over `.instafy/pages/pages.json` in the space's folder
  before a turn reads it: a row's chat replaces the file's, a page the file lacks is written down from its row, and a
  page with no row reads with no chat. That file is outside every save, so a machine that starts without it (after a
  release, or a checkout cloned again) has each page as its maker's from the first turn. A controller from before the
  rows sends none, and the file stands as it is.
- **The switch.** A runtime started with `INSTAFY_HOLD_PAGES=0` holds no page: nothing is refused, put back or left
  unwritten there. See [`instafy preview open`](CLI.md) for what a turn is told and what goes back. A runtime keeps the value it
  started with, so the switch reaches the runtimes started after it is set, and one already running holds pages until
  it stops. Where to set it depends on what starts the runtime:
  - **Desktop:** the environment the Desktop app starts with, which its runtime inherits.
  - **Self-hosted with `docker/docker-compose.runtime.yml`:** `$INSTAFY_ENV_DIR/docker/.env.local`, which that file
    passes to the runtime whole.
  - **Hosted, with `docker/docker-compose.runtime.provider.yml`:** the environment the runtime provider service runs
    with. The provider runs Compose with that environment, and the file forwards `INSTAFY_HOLD_PAGES` to every runtime
    it starts, as `1` (holding on) when it is unset or empty.

## Waking a stopped site

`instafy preview open` records how the site was started: the argv and working directory of the process listening on
the port (read from `/proc` on a Linux space), or `--serve-cmd "<command>"`. A command line that looks like it carries a
secret is never recorded: the CLI leaves it out (from `/proc`) or refuses it (`--serve-cmd`), and the controller refuses
it too (`400`), whichever client sends it. The controller keeps it in the preview's
controller-owned metadata, where no tunnel route can change it and no listing shows it. The preview record says
`restartable: true` when such a command is recorded and no newer tunnel replaced the preview's (below). Closing a
preview on purpose (`instafy preview close`, the close route) keeps the command: the card reads "Stopped · opening
restarts it", and pressing it starts the site again for someone who may change the space.

When a member presses the card of a stopped, restartable site, including one that stopped answering (or **Start
again** in its pane), Studio calls `POST /projects/:id/previews/:pid/wake`, then opens the site once it answers.
The card and pane share one pending start per project and preview in the same Studio window. Both show progress
and respect a refusal. Closing the pane or switching away while it starts leaves the newer selection in place.
The 150-second limit includes time waiting for the start response and each health check. On timeout Studio stops
waiting and offers a manual retry. It does not repeat the start request on its own.

- If the machine is up and the site answers, the answer is `200 {state: "live"}` and nothing else happens.
- Otherwise the controller records one wake (one open wake per preview; asking again joins it) and answers
  `202 {state: "waking"}`. If the machine is stopped, it starts it the way a chat message would. Only members who may
  change the space may start a stopped machine (`403 start_needs_builder`); anyone who may view the preview may restart
  its site while the machine is up, or join a wake under way. Starting a preview someone closed on purpose also takes
  someone who may change the space, machine up or not. A person's `GET` of the preview says `canStart: false` when
  their wake could not go ahead (they may not change the space, and the machine is not up or the preview was closed),
  so the card reads "Stopped · only people who can edit this space can start it" and cannot be pressed. A stopped
  preview that cannot be woken (no recorded command, or replaced by a newer one) reads "Stopped · ask Octo to start it
  again" and cannot be pressed either, since Octo can start it again in a turn. Until the controller has answered
  whether a press can start it, a stopped card reads just "Stopped". A card that cannot be pressed draws no chevron. A self-hosted machine that is offline fails with `409 runtime_offline`
  ("The computer this space runs on is offline.").
- The runtime agent polls `POST /agent/preview-restarts/claim` with its agent token. A claim reconnects the same
  preview tunnel on the machine's current lease and hands the agent the recorded command, tunnel credentials,
  viewer domain and Studio origins. The agent validates the domain and origins and records them for this preview
  and port just as the CLI does on open. That lets a private site recognize its viewers even when a new worker
  has no previous CLI state. The agent starts the command as argv in its directory under the workspace (symlinks resolved, never
  outside), with the same stripped environment as other helper processes, waits up to 60 s for the port, starts the
  tunnel client and records it in the CLI's state file under the CLI's lock, then reports
  `POST /agent/preview-restarts/:wake_id/result`. The controller probes the site through the tunnel before it calls the
  wake done; when the broker cannot be asked, the wake ends on the agent's word but the `preview.wake` event says
  `unverified`, not `live`, and Studio's own `GET` decides what it shows.
- `GET` on the preview shows the wake as `wake: {state: "idle" | "waking" | "failed", startedAt?, error?}`. Studio
  follows it until the site answers, then opens it. If a network or gateway error hides the start response, Studio
  checks the record once and follows a wake already in progress or opens a live site. It never repeats the start
  automatically. After an accepted wake, Studio checks a failed result again on the next poll two seconds later
  because the tunnel can start answering just after the controller's last probe. If the site comes back later,
  the pane's ordinary health check clears the start warning when it reopens the site.
  A failed wake records a fixed line ("the start command exited
  (exit status: 1) before the site answered on port 4173", "the space could not start; try again in a few minutes"),
  never a local path, user name or command line. Studio does not show that line, since it names ports and exit
  statuses: the card reads "Couldn't start · Ask Octo to start it again" (a press tries again) and the pane says
  "Couldn't start it. Ask Octo to start it again." The details stay in the agent's and the controller's logs.

No agent job, run, chat message or model call is involved. Limits: 6 new wakes per preview per 10 minutes and 30 per
person per space per hour (`429`); a wake not claimed within 10 minutes fails, and a claim without a result is retried
after 180 s (well past the agent's longest restart: 60 s for the port, 90 s for the CLI's lock, which `--start` holds
while its own site starts), at most 3 times. An agent that sees a re-claim of a preview it is still restarting reports
that restart's outcome for it. Each runtime
agent asks for claims every 3 s: one indexed update of `runtime_preview_wakes` plus the agent token's runtime check
(`ensure_runtime_can_heartbeat`), whether or not it has previews. A preview whose tunnel a newer one replaced never
wakes (`409 not_restartable`), even one someone had closed before the newer one opened on its port: its wake would get
the newer preview's tunnel and write over that preview's record. Without
previews configured, the wake route answers 503 like the others and the claim route 404, which the agent reads as "not
offered here" and then asks only every 5 minutes. `runtime_preview_wakes` keeps who asked and how each wake ended.

### When the broker replaces a preview's tunnel

A preview's tunnel is keyed by its machine and port, and the broker normally hands that key the same tunnel id (the
preview id) every time. After a `TUNNEL_DOMAIN` change it instead retires a tunnel minted under the old domain and
mints a new one, so the next `instafy preview open` (or wake) of that port gets a new preview id. The controller then
closes every earlier preview of the same key as the close route does: it stops, gets `closedAt` and `supersededBy`
(the new id), its viewer sessions and any presentation end, and `tunnel.grant_revoked` tells Studio, so its card
shows it stopped rather than probing a tunnel that is gone. Only previews recorded before the new one close, so an
open or wake that got an older tunnel of the key but finishes late never closes the newer preview. Cards name a
preview by id, so they stay with the old preview; the new one posts its own card when it is ready, even when a wake
copied an old preview's card ids onto it after another open had already closed that preview. The broker's own `tunnel.revoked` event for a tunnel the
controller did not revoke stops that grant too (not closed: it may be opened again). The event names the tunnel's
expiry, and an event whose expiry is earlier than the grant's (a late one about an issue of the tunnel the broker has
since refreshed), a duplicate, or one for an unknown tunnel changes nothing.

## Configuration

Every part fails closed. A missing setting turns previews off; it never makes them public.

| Where | Setting | Unset means |
|---|---|---|
| Broker | `PREVIEW_DOMAIN` (viewer hosts are `p-<label>--<tunnel>.<PREVIEW_DOMAIN>`) | no private routers; private tunnels refused with 400 |
| Broker | `PREVIEW_AUTH_ADDRESS` (where Traefik's forwardAuth reaches the broker) | the same |
| Broker | `PREVIEW_AUTH_HOOK_URL` (the controller's `/tunnel-broker/hooks/preview-auth`) | the same |
| Broker | `ACL_HOOK_TOKEN` = controller `TUNNEL_BROKER_HOOK_SECRET` (the bearer for every controller hook) | private previews off (the broker logs "PREVIEW_AUTH_HOOK_URL is set without ACL_HOOK_TOKEN") |
| Broker | `PREVIEW_MAX_TTL_SECONDS` (default 43200) | 12 h |
| Ingress sidecar | `PREVIEW_DOMAIN`, `PREVIEW_AUTH_ADDRESS` (same values as the broker) | no private routers |
| Controller | `PREVIEW_DOMAIN`, or `PREVIEW_BASE_URL` such as `http://preview.localhost:8083` | every preview route answers 503 `previews_unavailable`; no tunnel, grant or card is made |
| Controller | the broker's `GET /capabilities` must report private previews for the same domain | the same |
| Controller | `PREVIEW_DENY_PORTS` (comma-separated) | only the built-in denylist |
| Controller | `PUBLIC_APP_URL`, where Studio is opened, and `PUBLIC_APP_URL_ALIASES` (comma-separated), every other origin the same Studio is opened at, such as the desktop app's start page | Studio is at `https://instafy.dev`, and nowhere else. A [bound site](Bound-Sites.md) stays an empty frame in a Studio at any other origin, unless its own `bound.json` names that origin. A running one keeps its old list until it is stopped and opened again |
| CLI (in the space's machine) | `INSTAFY_PREVIEW_DENY_PORTS` (comma-separated), checked before the controller is asked | only the CLI's built-in list of the machine's own service ports |

The broker reports what it serves at `GET /capabilities` (`{privatePreviews, previewDomain}`), and the controller
checks it before it creates anything. The controller refuses to start when `PREVIEW_DOMAIN` shares a cookie scope with
a Studio host or the API host: equal to it, under or above it, or under the same registrable domain. `PREVIEW_DOMAIN` may be
`TUNNEL_DOMAIN` itself (see [One user-content domain](#one-user-content-domain)); under, above or next to it is refused.

Where a part is older or unconfigured:

- CLI: a 404 or 503 from the controller exits 5 with "Previews are not available on this server". Exit 2 means nothing
  is listening on the port, or the site's page answers 404 there (no card is posted, and a site `--start` started for
  it is stopped); exit 3 means the port is not allowed.
- Skill: on exit 5, or with no `preview` command, Octo keeps the old flow: it gives the local URL, and makes a public
  tunnel only when asked.
- Studio: no card means no tab. A pane whose preview the controller no longer serves says "Previews are not available
  here".

### One user-content domain

Public tunnels and private previews can share one domain: set `PREVIEW_DOMAIN` (broker, ingress sidecar and controller)
to the same value as `TUNNEL_DOMAIN`. Both kinds of host are then a single label under it, and neither reaches the
other's router:

| Host | Routed to |
|---|---|
| `<tunnel id, 32 hex>.<domain>` | a public tunnel's `Host` router. A private tunnel has no router on this host. |
| `p-<26 base32>--<tunnel hex>.<domain>` | that private tunnel's anchored `HostRegexp` router, behind forwardAuth. A public tunnel has none, and a public binding whose stored hostname starts with `p-` under the domain gets no router. |

The broker's tests compile the rendered Traefik rules and check that no host of one shape matches a router of the other.

- **TLS.** Every router asks for the same certificate, `<domain>` plus `*.<domain>`: one wildcard.
- **DNS.** The broker writes `A/AAAA` records for each `<tunnel id>.<domain>`. Capability hosts are minted by the
  controller and have no records of their own, so add one wildcard `*.<domain>` record that reaches the ingress serving
  private tunnels. Names with their own records keep them; the wildcard only answers the rest.
- **Cookies.** Use one registrable domain dedicated to user content, never a name under Studio's or the API's domain
  (the controller refuses that), and list it on the [Public Suffix List](https://publicsuffix.org/). Until it is listed,
  all users' sites on it, previews and public tunnels alike, share one cookie scope: any of them can set
  `Domain=<domain>` cookies the others receive, and they count as same-site to each other. The controller logs a
  warning at startup while the domain is not a public suffix.

### Local stack

`scripts/run-e2e-dev.mjs` (`pnpm stack:up`) configures the tunnel broker it starts itself, and the controller beside
it. The rules are in `scripts/lib/localTunnelBroker.mjs`. There are two parts.

**Controller hooks**, as in `packages/tunnel-broker/docs/integration.md`. The broker asks the controller before it
creates any tunnel, public or private, and reports tunnel events to it:

| Setting | Value |
|---|---|
| `ACL_HOOK_URL` | `http://host.docker.internal:<CONTROLLER_PORT>/tunnel-broker/hooks/acl` |
| `EVENT_HOOK_URL` | `http://host.docker.internal:<CONTROLLER_PORT>/tunnel-broker/hooks/events` |
| `ACL_HOOK_TOKEN`, `EVENT_HOOK_TOKEN`, controller `TUNNEL_BROKER_HOOK_SECRET` | one random secret per checkout, kept owner-only in `tmp/tunnel-broker-hook-secret` |

**Private previews**, which need the hooks:

| Setting | Value |
|---|---|
| `PREVIEW_DOMAIN` | `preview.localhost` (browsers resolve `*.localhost` to loopback) |
| `PREVIEW_BASE_URL` (controller) | `http://preview.localhost:8083` (where `docker-compose.yml` publishes the local Traefik's plain-HTTP entrypoint). Derived only for a loopback domain (`localhost`, `*.localhost`, a loopback IP) |
| `PREVIEW_AUTH_ADDRESS` | `http://broker:8080` (the broker on its compose network) |
| `PREVIEW_AUTH_HOOK_URL` | `http://host.docker.internal:<CONTROLLER_PORT>/tunnel-broker/hooks/preview-auth` |

- Values already in the environment win. With a `PREVIEW_DOMAIN` that is not loopback, `PREVIEW_BASE_URL` is left
  unset, so the controller uses `https://<PREVIEW_DOMAIN>` and you provide that HTTPS ingress. The controller refuses
  plain `http` on any other host, so the script refuses a `PREVIEW_BASE_URL` like that before it starts anything.
- The hook secret must agree: if
  `TUNNEL_BROKER_HOOK_SECRET`, `ACL_HOOK_TOKEN` and `EVENT_HOOK_TOKEN` are set to different values, the script refuses
  to start. Set only `TUNNEL_BROKER_HOOK_SECRET`.
- `PREVIEW_DOMAIN=` (empty) turns previews off. The hooks stay on.
- With `TUNNEL_BROKER_BASE_URL` set, or `RUNTIME_SKIP_TUNNEL_BROKER=1`, the script starts no broker and sets nothing.
- With `RUNTIME_SKIP_CONTROLLER=1` the script cannot configure the controller. Unless `TUNNEL_BROKER_HOOK_SECRET` is
  set, the broker gets no hooks and no previews, and the script says so. A controller you run yourself needs the same
  `TUNNEL_BROKER_HOOK_SECRET`, plus `PREVIEW_DOMAIN=preview.localhost` and
  `PREVIEW_BASE_URL=http://preview.localhost:8083` for previews; without the base URL its viewer URLs are `https` on
  port 443 and do not load.
- A controller that is already running is reused only if it accepts the secret (an ACL hook call with an empty
  project answers 400 and writes nothing; the controller checks the bearer first). If it does not, and this checkout
  started it (its recorded pid is on the port), it is restarted with the secret. A controller this checkout did not
  start, such as another worktree's, is never stopped: the script exits and says how to proceed.
- The settings go only to the broker's compose and the controller. Other services the script starts never see the
  secret.
- The hook secret is random because the dev controller listens on every interface; a value written in the source
  would open its hooks to the local network.
- The broker reaches the controller on `host.docker.internal`, which `docker-compose.yml` maps to the host for Linux
  Docker.

### Check a local preview

Both `pnpm stack:up` and `pnpm live:up` use the launcher's broker configuration. The latter builds the broker image
first. The launcher waits for the broker to answer its health check before continuing.
The broker advertises `127.0.0.1` by default so the CLI on the host can reach it. In a Docker worker the CLI
uses `host.docker.internal` for that address. An explicit `INGRESS_HOST` takes precedence.

If opening a site returns `previews_unavailable`, run `pnpm stack:check` in the checkout running the controller.
For a broker started by that checkout, it checks Postgres, the broker, rathole, the routing sidecar and Traefik.
When private previews are enabled it also checks the broker's authenticated capabilities and domain.
An external or explicitly skipped broker is outside that check.

Run `node scripts/run-e2e-dev.mjs broker:start` in the same checkout to recover a missing service with the existing
hook secret. Allow a few seconds for the controller to refresh its cached result, then retry opening the private
preview. The local stack's ingress services restart with Docker unless explicitly stopped.

The browser test `packages/frontend/tests/playwright/projects/project-preview-ready.spec.ts` runs on this stack. It
skips itself when the broker does not report private previews, so it skips in CI. Set
`INSTAFY_E2E_REQUIRE_PREVIEWS=1` to make it fail there instead, so a local run cannot pass by skipping.

## Security model

- **Create.** The live job of the space's machine, a machine token, or a writer. The job token is bound on the server to
  its job, run, machine and lease; copies of those fields from the client are ignored. Ports used by the machine's own
  services are denied, plus `PREVIEW_DENY_PORTS`. At most 16 open previews and 30 creates a minute per machine; a wake
  that would reconnect a stopped or closed preview past the 16 fails with the same "Close one first".
- **View.** The controller checks membership and private-runtime access when it mints a session, on every broker
  hook and on each pane heartbeat (about once a minute). Only the broker caches an allow, per capability, for up
  to 5 s from the start of the hook request. Concurrent requests for the same capability share one lookup.
  The broker checks only on incoming requests.
- **Capability.** Each Open mints a 130-bit label, bound to one person and one preview and stored only as a hash. At
  most 5 live sessions per person and preview, and 20 mints a minute. A session lasts 30 min idle and 12 h at most. A
  pane's session is kept alive only by its heartbeat, never by traffic through the site; the broker hook never extends
  one. Closing the pane, closing the preview, stopping the machine or removing the member blocks new requests
  within 5 s. Forward auth cannot cut off existing WebSockets or event streams. [Bound sites](Bound-Sites.md)
  reconnect their streams every minute.
- **Upgrades.** The hook format is unchanged. Upgrade all controllers and brokers before relying on the 5 s bound.
  Older controllers may reuse a membership check for 30 s. Older brokers honor the shorter TTL from an updated
  controller, but measure it from the reply and may still hold earlier allows until they expire.
- **Paths.** A private tunnel has no router on its bare `<uuid>.<TUNNEL_DOMAIN>` host (404). An unknown, expired or
  revoked label gets 401. Every private router has the auth middleware, and a render test fails if one does not.
  Service-worker scripts get 403.
- **Frame.** The iframe is sandboxed, sends no referrer and is allowed only fullscreen and clipboard-write, so it can
  never use the browser's geolocation itself. Studio reads messages from it only from that frame's own window and
  origin: `{type: "instafy-preview", status}`, and the site envelope described in [Location](#location). They are
  data, never commands. Studio adds `?instafy_host=studio` to the frame's address so a site knows where it runs.
  The viewer URL lives in memory only; tabs store the preview id, never a URL.
- **Reach.** The rathole client dials only `127.0.0.1:<port>` in the space's own machine. Viewer URLs come only from
  that space's grant rows, never from client input.
- **Billing.** Tunnel credits for broker tunnels are charged by the controller's ACL hook, `TUNNEL_CREDIT_BURN_AMOUNT`
  once per create and idempotency key (0 by default, so the local stack charges nothing). A private preview is
  charged nothing: the hook sees its private label and burns 0.
- **Retention.** Session rows are pruned a little after they expire, and revoked ones an hour after revocation.
  Viewing windows (`runtime_preview_viewing_windows`) are pruned after 48 hours.
- **Keep-awake.** Only members who may change the space keep it awake by viewing, for at most 4 hours per person, space
  and day, counted from that person's first viewing there, whatever the number of sessions. A view-only member's
  viewing, and a removed member's heartbeat (`410`), keep nothing up.
- **Wake.** The recorded start command runs as argv, never through a shell, only in its directory under the space's
  workspace, with a stripped environment. A command line that looks like it carries a secret is not recorded (the CLI
  and the controller both check), and the generic tunnel routes never return the command. A stopped machine is started
  only for members who may change the space, so a read-only member cannot spend its credits by opening a card.
- **Who may record a start command.** The runtime agent later runs the command with its own authority, outside any
  sandbox, so only callers that already have that authority may record one: the runtime itself (its machine token),
  Octo's turns on it (their job token; they run with full access on the runtime), and members who may change the
  space (who can ask Octo to run any command anyway). Sandboxed code never holds a controller token: the runtime
  refuses to hand one to an isolated tool worker, so a command that could not run inside the sandbox cannot be
  recorded to run outside it later.

### Known limits

- The site's own cookies are third-party in the iframe, so Safari and WKWebView block them. Such sites work through
  "Open in new tab".
- A [bound site](Bound-Sites.md#5-what-is-not-here-yet) does not show in the phone apps. "Open in new tab" shows it in
  the phone's browser.
- A dev server that checks the Host header (for example Vite's `server.allowedHosts`) refuses the viewer host until
  `viewerHostSuffix` is added to its allowed hosts. The skill tells Octo to do that on a "Blocked request" error.
- While a session is live, its label works for whoever holds it. It is a bearer. Browsers also send it in the `Origin`
  header of the site's own cross-origin requests.

## Location

A site in a preview can ask Studio for the person's location. Only Studio calls the browser's geolocation API.
Every site that received a position shows a 📍.

### What the person sees

- **Permission.** Studio calls `navigator.geolocation`. On the web, the browser asks for permission for Instafy
  if needed. Sites in previews share this permission without a separate prompt for each site.
- **iOS app.** First use can show two requests, one for the Instafy app and then one for “localhost”.
  “localhost” is the Studio view inside the app. Both need permission to share a position with a preview.
  If a preview still reports a denial after you grant location in Settings, close and reopen Instafy and retry.
- **Screen during navigation on iOS.** A visible site can ask to keep the display on while it follows your
  position. The hold starts after the site receives a position. Stop following, stop sharing location, switch
  tabs or leave Instafy to let the display sleep normally. You can still lock the phone yourself.
- **Navigation on phones.** Start following a route in a supported site and the map can fill the screen
  after the first position arrives. A compact Studio bar always identifies the site receiving your location.
  **Studio** restores the conversation controls while the site keeps following. **Expand navigation** returns
  to the larger view. Ending the route restores the usual preview. **Stop sharing** also blocks future
  requests from this site until you allow location again in Studio.
- **📍 in the bar.** A site that received the location this session shows 📍 in the preview's bar and on its tab
  in both tab strips. It pulses while the site follows the person (a watch). Pressing it offers **Stop sharing
  location** (or **Share location again**) and **Sites with your location…**.
- **A one-time note.** The first time a site gets the location on this device, a short note says "📍 <title> can see
  your location · Stop". It goes away by itself.
- **The list.** Settings → Profile → Location lists every site that received it on this device, with its space and
  when it last got a position, and Stop or Share again. The list belongs to the signed-in account. Another account on
  the same device never sees it, and it is not sent anywhere.
- **Blocked.** If location is blocked for Instafy, the pane explains how to allow it. On iOS the notice covers
  both requests because Studio cannot tell which was denied. The site receives `denied` in either case.

### The rules

- **Only the site on screen.** Studio checks the mounted frame's window and viewer origin and posts answers
  only to that origin. Both the preview pane and the Studio document must be visible. `useSiteHost.ts` tracks
  tab selection and uses the same foreground check as shared browsing. It covers
  `visibilitychange`, `pagehide`, `pageshow` and native app activity because locking a phone can
  leave a WebView visible. Native activity must be confirmed before a watch starts.
- **Leaving the foreground.** When the pane or document becomes hidden, `locationBroker.ts` clears the browser GPS
  watch and releases the pane's screen hold. Pending site lookups and one-time requests end with `hidden`.
  The broker ignores late callbacks even if the site reuses a request ID. A personal watch can resume when
  the same frame and document are visible again. Group sharing requires a new **Share location** action.
  Reloading the frame, navigating to another page in it, closing the tab or leaving the conversation ends
  the watches. A back-forward cache restore replaces the revoked viewer and discards its old watches.
- **Stop sticks.** After Stop, that site's requests get `stopped` until the person allows location again in
  Studio. Nothing a site sends can undo a stop. A stop is kept per space, preview title, port and path on this
  device, so a reopened or renamed preview stays stopped.
- **Limits per frame.** At most 5 requests in 10 seconds and 3 watches at once. More get `unavailable`.
- **Fresh positions.** Studio requests a fresh position (`maximumAge: 0`) for both one-off requests and watches.
  This keeps a quick retry from reusing a position cached before the person revoked permission.
- **What Studio keeps.** Studio records which sites received location and when on this device. It keeps
  coordinates out of persistent storage. The broker retains up to 50 recent readings in memory to guard
  against including them in a presentation. Once Studio sends a group snapshot to a frame, it disables
  presentation for that frame, including across internal page changes, until Studio replaces it.
- **Open in new tab** is the site's own page. There the browser asks for the site's own origin, as on any website,
  and Studio is not involved.

### Starting a group from the conversation

On a compatible preview card, **Start with …** starts a group with the named participants of
a small private conversation. Use **Change** to choose fewer people. In a space-wide conversation
or a larger group, **Start group** opens the audience picker first. Choose up to eight guests who
already have access to the conversation and the preview. You can select everyone if they fit.
This never adds people to the space or grants access to the preview.
The guest list controls live group access. A space member outside a private chat can
still view the underlying site, including a planned route, if they already have
access to its runtime. They do not receive group alerts or see live positions.

Guests can tap **Join** on that same card. The card shows who has joined. Opening the preview
itself only opens the site. Neither starting nor joining turns on location sharing.

Eligible guests can receive an invitation through their conversation notification settings.
The organizer can receive a grouped alert when someone joins. Tap the alert to open the
conversation. **Join** is available only while the invitation is current. The controller
owns the notification audience. A preview has no push API. See [Live preview groups](Notifications.md#live-preview-groups).

If the card is out of view, a notice above the composer opens the preview. **Later** quiets
the notice. You can also use **Group** inside the preview. **Decline** and **Leave group**
require a new invitation to join again. The organizer can end the session for everyone.

You can host up to four active sessions on one controller. **Pause sharing** keeps the
session open for the group. To free a slot, open **Group** in a session you host and
choose **End session**. A rejected invitation requires another tap to send.

You can view the group without turning on GPS. **Share location** lets the site and joined members
see your position while the preview is visible. If you start sharing from another device, only
that device can send new positions to the group.

When you open **Group** after joining, Studio can show the profile photos of other joined
participants. Studio checks that both people can still access the space. If the controller
rejects a location update because the group or sharing device may have changed, Studio
checks the participant list again before requesting photos. Unavailable photos show
initials or a placeholder. Photos stay inside Studio.
The site receives no profile data from this lookup. A live position includes only a
local alias, a short display label and movement details. Joining never turns on GPS.

While navigating on a compatible site with someone you can invite, tap **Site GPS · Start group**
above the map. Opening the panel keeps guidance running and sends no invitations. After starting
a session, tap the group status to manage it even after pausing.
**Stop GPS** stops the site's remaining location access. To allow new requests, open **Group** and
choose **Allow GPS for this site**. Personal guidance and group sharing stay off. Start guidance
on the site or choose **Share location** in Group when you're ready.

During a network outage, **Reconnecting…** means Studio is trying to reach the group. Personal
guidance can continue offline. If you were sharing and the same preview stays in the foreground,
Studio keeps this device's sharing grant in memory. It verifies the group again, waits for a
position sampled after that check and submits it with the original grant. Sharing resumes
automatically if the controller still accepts it. Studio never issues another Share command
on reconnect or uploads readings collected during the outage. If only GPS drops out, you can
still see other members.

**Pause sharing** takes effect immediately on this device, even offline. It cancels automatic
recovery without stopping personal guidance. Your last position can remain visible to the group
for up to eight seconds if the controller cannot receive the pause. The same open view can
retry an unconfirmed pause once after verifying the group, even if you locked the phone
while offline or during the request. The retry identifies the original grant and sends no position.
It cannot stop a later share from another device. Leaving the preview, backgrounding the app,
choosing **Stop GPS** or losing location permission also stops sharing. If you stop GPS or
lose permission while offline, the open group view reconnects privately. To resume sharing,
choose **Share location** again.

The controller checks the signed-in user and the current conversation and preview permissions on
every request. Send shared-session actions as `application/json` with a body of at most 4 KiB.
The invitation card and event stream contain no positions. The controller keeps only
the latest position for each sharing member in memory. It expires after eight seconds and is cleared on pause,
leave or end. Losing the other joined members stops the last person's sharing too. Sessions last up
to four hours, bounded by the preview grant. They live on one controller process, so a restart ends
them. For multiple instances, route the conversation's `shared-sessions` list and
the preview's `shared-session` reads and writes for every participant to the same
controller. Pinning each user independently can split a group. A project routing
key can cover both paths. Keep the owner stable during scaling and draining.
The [presentation relay](Follow-Mode.md) can use Redis, but it does not carry
these positions or grants. [Local tab sharing](Local-Browser-Sharing.md#implementation-and-limits)
also requires a single owner and has its own registry and input permissions.

`previewGroup.ts` schedules updates for each visible group-capable preview. Membership
events request a fresh read without carrying any coordinates.

After a temporary signal loss while sharing, Studio retries the membership read after
one second, then about every two seconds for the first 15 seconds of the outage. Longer
outages back off to five seconds. If the controller reports that previews are unavailable
(HTTP 503) during an existing session, Studio waits five seconds before the next read.
Returning to the foreground, coming online and receiving membership events all respect
that deadline. **Pause sharing** still takes effect immediately.
The controller reuses one database connection within an update, and checks the live
grant, runtime lease and member permissions again on every request.

| State | Normal update behavior |
| --- | --- |
| No active group view | Check for changes every 15 seconds. |
| Viewing privately | Start reads about a second apart, counting request time. Wait at least 100 ms after a slow read. Private viewing requires no GPS watch. |
| Sharing | Send the newest eligible reading about once a second. Each upload returns the group snapshot. Give the first fix after Share or reconnect an extra 100 ms before polling. |
| Browser reports offline | An open group view periodically checks the browser's connectivity flag in case it misses the `online` event. A private viewer stays private and a pause stays in force. |

Studio drops duplicate or older GPS timestamps. After authentication it rechecks the grant,
visibility and connectivity, then selects the newest eligible reading again. Readings aged
2.8 seconds or more at dispatch are discarded. An immediate first reading can arrive between
regular GPS callbacks. Studio uses the next upload to align with the watch so the same delay
doesn't recur every second. During alignment or after a slow response, uploads can recover
up to 100 ms per interval without sending a backlog. If a request is already in progress,
`pageshow`, a return to the foreground and `online` do not queue another read.

On the Studio–controller connection, `snapshotElapsedMs` measures time from request handling
through the instant the controller sampled the group. When the Share response includes it,
Studio also sends `sampleAgeMs` on each fix to account for the time since GPS capture before
upload. The controller counts that age and its own processing toward the eight-second limit.
Studio adds the remaining request time conservatively when forwarding peers to the frame.
Older controllers receive the original fix format and Studio counts the full round trip.
Neither timing field goes to the site. The site continues to receive `ageMs` per position.

When opening a site with the CLI, pass `--shared-location` to advertise group support on its
conversation card. This is a hint, never a permission. The visible site must also list
`shared-location` in the `layout-ack` payload's `supports`. Studio rechecks the preview generation,
group and audience before acting. Sites that only opt in at runtime can still use **Group** in
the preview. Optional
`activities` are display choices such as `[{"id":"walk","label":"Walking"}]`. Studio owns the
invitation, join, share and stop controls. A site's ordinary `location-request` never shares with
the group. Studio sends a full replacement snapshot to the visible frame:

```json
{"source":"instafy-host","v":1,"type":"shared-location","payload":{"selfId":"person-1","lastSeenIds":[],"positions":[{"id":"person-2","name":"Sam","latitude":47.26,"longitude":11.39,"accuracy":8,"activity":"walk","ageMs":350}]}}
```

Studio includes `lastSeenIds` when peers are visible. An empty array indicates support.
When a peer's position expires, this array can contain their previously displayed alias
even if `positions` is empty. Keep only a roster entry for that person. Remove the pin
and discard coordinates, course and route progress. An expired position can also mean
poor GPS reception. Avoid guessing whether a peer is offline. When an alias is absent
from both arrays, drop the entry immediately, including on pause or departure.

After a transient upload failure while the browser is still online, Studio can leave the
map in place for up to 3.5 seconds to avoid interrupting the follow camera. Keep aging the
positions locally during this interval. If a recovery read confirms a pause or departure,
Studio removes that peer immediately. A later expiry hint alone cannot restore their alias.

During recovery, a snapshot can include `reconnecting: true`, even with an empty list.
Studio clears this flag on a successful read for a private viewer or on an accepted
position update for a viewer who is sharing. A site may keep the viewer and selected person's aliases in
memory to resume following the same person in the same session. Wait for an unmarked
snapshot with a fresh position for that person. Discard the choice when both lists are
empty without a reconnect hint, the viewer or session changes, the frame is hidden
or the viewer moves the camera. When others return first, a previously displayed alias
in `lastSeenIds` can confirm that the selected rider’s fix expired. Keep waiting for
a fresh position without recreating a marker or label from that alias.

IDs are local aliases. The sender's own position appears only while sharing. Accuracy is in metres,
optional `heading` is in degrees clockwise from north, and `ageMs` is elapsed milliseconds.
Clear missing positions immediately, including on an empty snapshot, and expire each position
locally at eight seconds even if updates stop. Keep positions and derived camera views out of URLs,
storage, analytics, conversation drafts and presentations. Treat a preview as a recipient of the
data you share. Only use this feature with sites and people you trust.

### Desktop app

The Studio window's Electron session has a permission handler (`packages/desktop-app/src/studioPermissions.ts`).
Without one Electron grants every request, so a preview frame used to get location with no prompt at all.

- Geolocation is allowed only for Studio's own top frame on the Studio origin. A preview frame, any other subframe
  and any other origin are always denied.
- One question. On macOS, Location Services asks the person once, with Instafy's usage string, and keeps the answer;
  the app asks nothing of its own. On Windows and Linux the app asks once ("Allow Instafy to use your location?")
  and remembers the answer, either way, in `desktop-config.json` for that origin.
- Frames inside a Studio window get only fullscreen, clipboard writes and pointer lock. Everything else
  (notifications that would look like Instafy's, storage access, camera, sensors) is denied to them.
- **Location Permission…** in the app menu and Settings → Profile → Location show the answer and can reset the app's
  own one. Nothing can grant it except the native question. On macOS they point to System Settings → Privacy &
  Security → Location Services. When a site asks and the app itself allows location but the operating system
  refuses, the pane's note points to the operating system's settings, not the app's.
- The mac build carries the location usage strings and the location entitlement that the hardened runtime needs.

### Messages

All messages use one envelope, version 1. A site names itself in `source` with a short lowercase name of its own
choosing (`[a-z][a-z0-9-]{0,39}`). The name is not trusted for anything. `instafy-host` is Studio's own.

Studio → site, on every frame load and when Studio's theme changes:

```
{ "source": "instafy-host", "v": 1, "type": "layout", "caps": { "location": "host" }, "theme": "light" }
```

`caps.location: "host"` means the person's location is available through Studio: ask Studio, not
`navigator.geolocation`, which the frame may not use. `theme` is Studio's, so a site can match it: the bind client
puts it on `<html data-theme>`, which the starters' `theme.css` reads. A framed page's `prefers-color-scheme` can
follow the device instead of Studio's theme (it does in Chromium and WebKit), so a page that reads only it can differ
from Studio. A site that speaks before it got the layout is sent it again. In a conversation's preview pane the layout
also carries `caps.ask`: `true` when this person may send messages there, so a site's Ask Octo click (`ask`) is sent
as their own message, or the plain reason they may not (Bound-Sites.md §2a).

Site → Studio:

```
{ "source": "my-site", "v": 1, "type": "location-request", "payload": { "id": "r1", "watch": false, "highAccuracy": false } }
{ "source": "my-site", "v": 1, "type": "location-stop", "payload": { "id": "r1" } }
```

A foreground navigation feature may add `"keepScreenAwake": true` to a `"watch": true` request.
After a position reaches the watch, a visible Studio pane requests a screen hold through the iOS app
or the browser's Screen Wake Lock API. Browser support and power settings can limit the hold.
A single fix or high accuracy alone never requests a hold. Eligible watches share the hold
until the last one stops or the document becomes hidden. A returning personal watch must receive a new
position before it can request the hold again. Group sharing has its own watch in Studio, so
pausing the group can leave a personal navigation hold active.
The usual location permissions and stop controls apply. Older hosts ignore the extra field.
See [iOS display behavior](Capacitor.md#foreground-navigation-on-ios).

The broker uses one browser watch per visible pane. When sharing joins a high-accuracy watch
that has already received a position, the broker requests a fresh fix even if the person is
stationary. The same applies when guidance joins an active sharing watch. After three seconds
of silence following a group reading, Studio requests another fresh fix. It can also update
high-accuracy guidance already running in that frame. Stopping or replacing the watch discards
its pending update.

For route guidance, add `"navigation": true` to a watch request. This is separate from keeping the screen
awake. Studio only expands automatically on compact screens when it detects a user gesture in this frame
at request time and delivers a position. Studio remembers that gesture for the pending navigation request
while you answer location prompts. Denying permission or canceling before the first position leaves the
preview inline. Without a gesture the person can still expand the view manually.
Single fixes and ordinary watches keep the standard layout. Presentations keep their own controls.
The same frame stays mounted when the layout changes. Handle resizes without restarting the watch.
The expanded view can extend to the left, right and bottom edges of the screen. Use CSS safe-area
insets to keep controls clear of the camera cutout and home indicator.

`id` is the site's own short id (`[A-Za-z0-9:._-]{1,64}`). It only comes back to that site.

A page that draws itself after it loads can list `ready` in its `layout-ack` and say when its first useful
view is drawn. If the controls work while background layers are loading, the page can announce `ready`
then and wait until the image is complete to set `data-instafy-ready="true"` for
[the card's picture](#the-cards-picture-and-facts).

```
{ "source": "my-site", "v": 1, "type": "layout-ack", "payload": { "supports": ["ready"] } }
{ "source": "my-site", "v": 1, "type": "ready" }
```

The first `ready` with a short, plain `title` on the envelope can name the current page. Studio shows that name
beside the preview name in the viewer, its tab and the composer when the names differ. For example, an edited map
can say `"title": "Lisbon at dusk"`. The title is a local display hint for that document only. Studio discards it
when the frame closes or reloads. The card, location permissions and Ask Octo attribution keep using the preview
name. The agent gets the preview id. Addresses and long token-like strings are ignored.

A bound site says it through the bind client: `instafyBind.drawsLater()` as the page starts, `instafyBind.drawn()` once
its first view is drawn. The starters' `site.start()` calls both, the second once its data is drawn (or the notice that
it did not load), so a comparison's pane says it is opening the site while the page fetches its data. It says so on the
next frame, or on a 100 ms timer when no frame comes first: a page out of sight gets no frames, and its view is there
all the same (the browser may hold such a page's timers for up to about a second).

Until then the pane goes on saying it is opening the site ("Loading…" after Reload), for at most 15 s, and a page that
listed `ready` stays out of sight under that line: what it shows meanwhile, such as a starter's placeholder rows and
its own "Loading…", would be a second loading signal. It waits once
each time it loads the frame fresh: a `ready` said before the frame's load event counts, and a page
that moves on inside the frame after that shows as it loads. Its line stays through the frame's load until the page
answers the layout sent then, so it does not go off for that moment: a page that does not list `ready` is shown at that
answer, or 250 ms after its load when it does not answer.

When a visible page lists `reload` in its `layout-ack`, Studio's Reload sends
`{ "source": "instafy-host", "v": 1, "type": "command", "command": { "name": "reload", "args": {} } }`
to the viewer's origin. The page can reload itself at its current URL and preserve its own view.
If it has not loaded again within five seconds or the user presses Reload again, Studio loads a fresh
frame. Pages that do not opt in get a fresh frame immediately.

Studio → site:

```
{ "source": "instafy-host", "v": 1, "type": "location", "payload": { "id": "r1",
  "coords": { "latitude": 59.33, "longitude": 18.06, "accuracy": 20 }, "timestamp": 1700000000000 } }
{ "source": "instafy-host", "v": 1, "type": "location-error", "payload": { "id": "r1", "code": "denied" } }
{ "source": "instafy-host", "v": 1, "type": "location-stop", "payload": { "id": "r1" } }
```

`coords` may also carry `altitude`, `heading` and `speed`. A watch gets repeated `location` messages with the same
id. `code` is `denied`, `unavailable`, `timeout`, `stopped` or `hidden`, and ends that request. A watch that already
got a position outlives a passing `unavailable` or `timeout` from the browser.

A site that wants to work both inside Studio and on its own checks for `?instafy_host=studio` or the layout
message and uses this path there, and `navigator.geolocation` elsewhere. Studio adds the query only to the frame's
first address, so after the site moves to another page only the layout message (sent on every load) says it; a site
can keep the flag in `sessionStorage`. The `instafy-frontend-previews` skill (its
`references/studio-host-messages.md`) tells Octo this.

### Limits of this version

- A site is keyed by its space, preview title, port and path. Two different sites with the same title in the same
  space share a stop.
- The list and stops are per device. Stopping a site on a laptop does not stop it on a phone.
- The desktop app's handling was tested in a real Electron window (`smoke:studio:permissions`), not in a signed,
  notarized mac build.

## A page's own file

A web page in the space also shows without a preview, wherever its file can be read: in Studio on any device, on every
deployment, and for a page no turn opened a card for, such as one Claude Code made. The file's view has **Preview** and
**Edit**, as a Markdown file's has. From a chat a page opens as the page (`fileViewFromChat`), unless the link names
lines of its code, and a turn's changed files offer **View page** beside **View changes** (`pageToView`). Opened from
Files it shows its code first. Code: `pagePreview.ts` and `WorkspacePagePreview.tsx` in
`packages/frontend/src/screens/studio/components/`.

- **One document.** Nothing is served. Studio reads the files the page names from the space, at most 60 files and 12 MB,
  and puts them in the page as `data:` addresses. A line above the page names what it couldn't show. The page follows the
  text in the editor, saved or not, and the space's saves, so a turn that changes only the style sheet changes the page
  too; when nothing in it changed, the frame stays as it is.
- **Web files only.** What goes in is what a page is made of (`PAGE_FILE_TYPES`: style sheets, scripts, pictures, sound,
  video, fonts), and nothing from a hidden file or folder. The page's scripts can read whatever is in it and send it
  anywhere, so a page from outside that names `.env` as a picture must not get it. Keep it so when a type is added.
- **An origin of its own.** An agent, a teammate or an imported project wrote the page. Its frame is a sandbox without
  `allow-same-origin` and without top navigation, so it can't read Studio's session, storage or window. It can run
  scripts, show dialogs and reach the internet, as the same file opened in a browser could. In the phone apps it runs
  no scripts, which keeps it away from the app's own functions, and a line above it says so.
- **What Studio adds.** The page's relative addresses start at a host that can't exist (`space-page.invalid`), so none
  of them reaches Studio's own site. A small script gives the page a `localStorage` that lasts as long as the view, lets
  links within the page scroll, asks Studio to open a link to another file of the space (only after a press, and a link
  to a file that isn't there stays on the page and says so), and opens other links outside.
- **Not every page.** One that needs its app running first (a script a browser can't run as it is, such as
  `/src/main.tsx`, or a template's placeholders) shows its code alone (`pageNeedsItsApp`), and a change with an app's
  files offers no View page. A page misses the files it reads while it runs (`fetch`, modules that import modules), and
  one that moves to another page by script (`location.href = …`) shows nothing there. A site with a server still needs a
  preview.

## Before a hosted launch

None of these block a local or self-hosted merge, because everything is off by default.

- **User-content domain.** Hosted previews need a registrable domain dedicated to user content (it may be the tunnel
  domain, see [One user-content domain](#one-user-content-domain)), listed on the Public Suffix List, plus wildcard
  DNS and TLS. Until it is listed, all users' sites on that domain can set cookies for each other. The controller's
  startup check keeps the domain off the Studio and API hosts and off anything above, below or next to the tunnel
  domain.
- **Label binding.** Bind each label to the first browser that opens it with a partitioned `__Host-` cookie, so a
  leaked label stops working elsewhere. That needs Traefik 3.1 or later (`addAuthCookiesToResponse`); the stack runs
  3.0. Keep the short idle window as the fallback where partitioned cookies are not supported.
- **Long-lived connections.** A site's own WebSockets and SSE streams opened before a revocation stay open until they
  end. Put preview routers on their own Traefik entrypoint with bounded idle and write timeouts, or give the broker a
  way to cut upgraded connections.
- **Defaults to confirm.** Whether every space member who can read the space, read-only viewers included, can open a
  preview.
