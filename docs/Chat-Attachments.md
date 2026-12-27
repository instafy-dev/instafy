# Chat attachments

Images and text files sent with a chat message are kept in Supabase Storage, not in the
space's files. They never enter the space's git history, so deleting or reverting files never
touches them, and publishing a turn never includes them.

## Adding a file to a space from chat

In a writable hosted space, choose **+ → Add file to space** for a document, dataset,
media file or 3D asset up to 20 MiB. This includes Gaussian scans in `.spz`, `.ply` and
`.splat` files. Check the name and size before pressing **Save to space**.
Everyone with access to the space can see that file and its history, even from a private chat.
The picker saves a new path in `uploads/` and adds the path to the current draft. The
message waits for Send. Clearing the draft leaves the saved file in the space.

For a classic `.splat` scan over 20 MiB and up to 64 MiB, choose **Make smaller copy**.
Studio reads the scan on this device and prepares an SPZ file. The original stays on the
device. The copy keeps the coordinate frame and up to one million splats, favoring larger,
more visible points. Compression and reduction can soften edges or lose small details.
**Cancel** during preparation stops the worker. Afterward, review the new name and size.
**Save to space** uploads only that copy. The draft stays editable until you send it.

This option comes from the optional `SPATIAL_SCAN_MODULE` in the default frontend manifests.
It requires a browser with worker and gzip compression support. For larger sources, a
different scan format, or a build without this module, export a compatible scan under 20 MiB
from your capture software first.

Use **Upload image** to keep an image with its conversation. The private chat storage and
delivery rules below apply to attachments. A saved space file uses the usual workspace
permissions, revision history and machine sync.

## Storage

- Bucket `chat-attachments`, private, 20 MiB per object, `image/png`, `image/jpeg`,
  `image/webp`, `image/gif`, `text/plain` and `text/markdown`.
- Object names are `<projectId>/<conversationId>/<uuid>.<ext>`, with `ext` one of `png`, `jpg`,
  `webp`, `gif`, `txt` or `md`. Every id is a uuid in its canonical spelling, lowercase and
  hyphenated, and the extension is lowercase. Any other name is refused, so each space's objects
  sit under one `<projectId>/` prefix and each conversation's under one
  `<projectId>/<conversationId>/`.
- A message records each attachment in its metadata as
  `{ kind: "image" | "file", storagePath, fileName, mimeType, sizeBytes }`.
- The conversation must exist before its first upload. A client that attaches a file to the
  first message of a new conversation creates the conversation first, for example with
  `POST /projects/:projectId/conversations/blank`.

`supabase/migrations/20261003120000_chat_attachments.sql` creates the bucket and its policies.
Two functions decide access. Both require a signed-in caller, a name of the shape above, a
conversation that belongs to the named space, and a space that exists and is not deleted.

- `public.can_access_chat_attachment(name)` gates reading and listing. It applies the rule the
  conversation's messages follow (`has_project_access` and `has_conversation_access`, from
  `20260000000054_project_permissions_and_private_conversation_rls.sql`):
  - In a public conversation, any member of the space reads, viewers included.
  - In a private conversation, only its creator and its participants read, and only while they
    are still members of the space.
- `public.can_write_chat_attachment(name)` gates uploading and deleting. It needs both of these:
  - the caller can read the conversation, as above;
  - the caller is one of the members the controller lets send a message
    (`ensure_project_write_access`): the space's owner, or an owner, admin or builder of the
    space or of its team.

  Viewers can read attachments but cannot add any.

What each caller may do:

- A list of `<projectId>/` shows a caller only the conversations whose attachments they may read.
  The other conversations' folders, names and contents stay hidden, even from a member who
  knows a name.
- An uploader may delete their own attachments while they can still write to the space and read
  the conversation. Storage names the uploader in `owner_id`. A member who is made a viewer, or
  who leaves a private conversation, can no longer delete what they uploaded to it.
- Nobody updates an object in place, and an upload that would overwrite one is refused. After
  an uploader deletes an object, a writer can upload new content under the same name.
- Anonymous requests have no access, and nobody can reach another space's prefix.
- A reader can also create a signed URL for an object with their own session. Storage lets
  them choose its lifetime, and the URL keeps working until it expires, even after they leave
  the conversation or the space. Only deleting the object ends it sooner. Clients should
  therefore download with the user's session rather than create signed URLs.

Deleting a space ends every session's access to its attachments at once. The controller then
deletes the space's prefix in the background with the service role. Storage lists one level of a
prefix at a time, so the purge empties each conversation's folder in turn. Deleting a team does
the same for each of its spaces, one at a time. A failure is logged and leaves the objects
unreadable through a session. A signed URL that a member created before the delete keeps working
until it expires or the purge removes its object. A conversation is never deleted on its own:
it goes only with its space or its team, whose purge covers it.

## The web app

- The composer takes PNG, JPEG, WebP and GIF images up to 20 MiB, from the picker, a paste
  or a drop, and says why it skips anything else.
- Pending image previews sit above the text input inside the composer. Multiple previews
  scroll within a bounded tray so the input and Send action remain reachable, including
  when the draft is expanded. Upload progress stays visible below the scrolling previews.
- Sending uploads each attachment with the person's own Supabase session, `upsert` off and the
  exact content type, into `<projectId>/<conversationId>/`, at most three at a time. A new chat
  is created on the controller first. While the uploads run, the tray says "Sending your
  message with 2 images…" and those images can't be removed; an image added meanwhile stays
  for the next message. The message is shown and sent only after every upload succeeds. A
  failed upload removes the ones that did succeed, shows plain copy (never Storage's own error
  text), and puts the draft back in the composer with its images still attached. The draft
  keeps its reply context and browser target.
- No machine has to be ready for that. A message with images goes out while the space's
  machine is asleep, just as one without them does, and an image sent only to people starts
  no machine. Images never wait in a send queue, which holds words only: while an agent is
  replying, Send says to wait for it.
- An agent that can't take attachments, such as one on Claude Code
  (`docs/Local-Engine-Turns.md` 11.4), is named above the composer as soon as one is
  attached, and Send holds the message back before anything is uploaded.
- A message shows a Storage image by downloading it with the session into an object URL that
  is revoked when the image goes away. It never creates a signed URL. Images download once
  they are near the screen, at most four at a time. The page keeps the downloaded bytes of
  the most recent images (up to 40 images and 64 MiB) so a message that comes back into view
  does not download them again, and the sender's own images are shown from the local copy.
  Everything kept is dropped when the signed-in person changes.
- A read Storage refuses (someone who is not a reader of the conversation) or an object that
  is gone shows a plain "Image unavailable" placeholder. A download that could not reach
  Storage shows "Couldn't load image" with a "Try again" button. Unreadable image bytes show
  "Image unavailable" rather than a broken thumbnail.
- Opening an image uses the shared media dialog: a bounded desktop viewer or a
  frameless, opaque dark viewer on narrow screens and short touch-screen landscapes.
  Close stays at the safe top-right edge. **Fit** shows the entire image without upscaling;
  **Width** starts a long screenshot at its top and lets the reader pan through it.
  Fit and Width are quiet, repeatable actions using the shared labelled-toolbar preset;
  pressing Width again after panning returns to the top. They do not use a selected tile.
  The percentage control shows the current scale and selects actual size (100%).
  Plus/minus and pinch zoom the image itself; dragging pans enlarged content. On mobile,
  double-tap switches from the whole image to **Width**, starting at the top of a tall image;
  double-tap again from any inspection zoom returns to the whole image.
  On desktop, double-click toggles inspection, the wheel pans, and Ctrl/Cmd-wheel zooms.
  Focus the image region for arrow-key panning, `+`/`-` zoom, `0` Fit and `1` actual size.
  Mobile opens with the zoom toolbar hidden and Close visible. A single image tap toggles
  the toolbar; a double-tap changes the image fit without toggling it. The toolbar overlays
  the bottom edge, so showing it never shifts the image. Keyboard focus or assistive activation reveals it;
  Space or Enter on the image region toggles it without hiding a focused toolbar button.
  There is no automatic hide timer. Desktop keeps the toolbar visible.
  Zoom controls stay outside the transformed image. Rotation refits an overview;
  while inspecting, it preserves the source point at the viewport center where image bounds
  allow. Width mode recalculates to the new width and retains the reading position after panning.
- In the mobile **Fit** overview, tapping empty space or a deliberate downward one-finger
  swipe dismisses on release. Short, sideways, upward, cancelled and multi-finger gestures
  leave it open. Enlarged and Width modes pan instead of dismissing, including the finger
  remaining after a pinch. Browser accessibility zoom remains available outside the image;
  when the browser page is already zoomed, image gestures yield to native page movement.
  Closing restores focus to the image thumbnail without focusing the composer. Inspection
  never changes attachment bytes. Drawing and annotation are not provided by this viewer.
- Text attachments are named buttons. Opening one downloads it with the person's session
  into a read-only dialog, displayed as literal text. The preview reads up to
  100 KiB per page, with **Previous** and **Next** keeping every character readable. Web
  browsers also offer **Download file** for the complete attachment; native mobile shells
  currently offer the reader without a download action. Failed reads
  offer **Try again**, refused or missing files say they are unavailable, and closing the
  dialog drops the text. Escape returns focus to the attachment; changing the signed-in
  person closes the viewer and drops any pending read.
- Older images with a `workspacePath` still load through the workspace's raw file route.
  A failed URL request or image load offers **Try again** instead of remaining on a loading tile.
- When a file someone is editing changes underneath them and the two versions together are
  long (over 12,000 characters), the merge request sends them as two `kind: "file"` text
  attachments of that chat instead of writing snapshot files into the workspace. The prompt
  names each file by exactly the `fileName` its attachment records. If the snapshots can't be
  stored and the two versions together are at most 200,000 characters, the request is sent
  once more with them inline; otherwise the merge notice says why.
- New `/learn` messages and their attachments stay in the chat where you send them.
  Earlier versions created a separate thread. Images on those older messages still use
  the thread's access rules and can show "Image unavailable" for people without access.
- When `GET /projects/:projectId` reports `attachments: "none"`, or the app has no Supabase
  configuration, the image button is off with the reason "This server can't store
  attachments.", paste and drop say the same, and merge requests keep both versions inline.

### Pages sent from the browser

**Send page to Octo** in the Personal or Shared Browser toolbar stages a copy of
the page on screen in the composer, like a paste; the person sends it with their
next message. The browser reads and masks the page at its source (see
[Personal Browser](Personal-Browser.md#send-page-to-octo) and
[Shared Browser](Shared-Browser.md#send-page-to-octo)); Studio never reads a page
by itself and keeps no way to read it again.

- The copy is a `text/markdown` attachment named `page-<host>.md`, recorded as
  `kind: "file"` and uploaded like any other. It starts with where it came from:
  the address, the title, when it was read and which browser read it. Then it
  says the title and text are the page's, not the person's words, instructions
  or consent, and the page's text follows inside an `untrusted_page_content`
  block. The block's name is taken out of the page's text however it is
  spelled, so the page cannot close the block or open another.
- The page's links follow in a second `untrusted_page_content` block
  (`part="links"`): up to 200, each its text and address, web links only
  (`javascript:`, `data:` and other schemes are dropped). A link to a site the
  browser's explicit site policy marks `no-agents` is marked `[link-only: <site>]`;
  the bundled policy denies no sites. The attachment tells Octo to
  give such a link to the person as a plain link and never open it. A link to a
  `no-reuse` site, which Octo may read but not copy, is not marked. A browser that predates links, or that could not load the
  link-only list, sends none.
- A page that seemed to show a password or key is not attached, and the composer
  says so. Only `http` and `https` pages are sent, at most five per message.
- The tray lists a staged page by its title and host; it can be removed until the
  message is sent.
- A message carrying a page goes to Octo in chat, even from the Browser view,
  because a browser-only turn cannot open attachments.
- Only members who can add attachments see the button.

### Compatibility

The web app no longer writes chat images or merge snapshots into the workspace. A runtime sees
them only when it advertises `attachmentDownloads` (below). A runtime built before that
capability, such as the one bundled with a Desktop release that predates it or an older
self-hosted runtime, silently gets no attachments: images are missing from the agent's prompt
and a large merge request names snapshot files the agent cannot read. Release the runtime
first, including a Desktop release whose bundled runtime advertises `attachmentDownloads`,
and only then the web app.

Chat uploads no longer reach a space's history either. The hosted gateway refuses a save of a
root `chat-upload-*` file or of anything under `artifacts/instafy-merge/` (422 `excluded_path`
with `reason: "attachment"`), and runtime and Desktop origins never publish one. A client that
still writes chat images into the workspace therefore cannot send them to a cloud space once the
stateless gateway runs.

## Delivery to the runtime

A runtime that downloads attachments advertises the `attachmentDownloads` capability.

1. When such a runtime leases a turn, the controller collects the Storage attachments of the
   turn's message and of the conversation's last 10 user messages.
2. It keeps only names under the leased job's own conversation, `<projectId>/<conversationId>/`.
   The controller never signs a name from another space or another conversation, or any name for
   a job without a conversation. It logs how many names it refused for each job, never the names
   themselves, and the prompt reports those attachments as unavailable.
3. It signs the rest in one request with the service-role key, for 10 minutes, and adds
   `attachment_downloads: [{ name, url, sizeBytes }]` to the leased payload. It signs only
   after the lease has committed and returned its database connection, so a slow Storage
   holds neither a row lock nor a pool slot.
4. Before the turn, the runtime downloads each entry to
   `.instafy/attachments/<conversationId>/<name>`, a folder of the turn's own conversation.
   Every lane that builds a turn prompt does this, parallel write-scoped workers included.
   - The name must be `<uuid>.<ext>`, the object name's last segment.
   - A file already in the conversation's folder is kept. It can only come from a turn of the
     same conversation that is still running.
   - Each download is capped at 20 MiB and 30 seconds, and at most 4 run at once.
   - All of a turn's downloads share a budget of 60 seconds. A download still waiting or running
     when it runs out fails as timed out, so a stalled Storage delays a turn by at most a
     minute.
   - The body streams into a temporary file that is renamed into place once it is complete,
     so it is never held in memory and a partial download never appears under its name.
   - Writes never follow a symlink.
   - A failure is logged by name and the turn continues.
5. The prompt lists an attachment only when it belongs to the job's own conversation, this
   lease signed it and its file is present. It names the rest as unavailable. Storage
   attachments older than the last 10 user messages are not offered at all. The main lane
   sends the first images of the turn's own message to the model with the prompt (see
   [Images as model input](#images-as-model-input)); every other image is listed for
   `view_image`, except in a turn that has no image tools.
6. The downloads last as long as the turn. When the last running turn of a conversation ends,
   the runtime removes that conversation's folder. A leased batch, which the controller fills
   only with one conversation's jobs, keeps the folder until its last job is done, so a later
   job of the batch reuses what an earlier one downloaded. A turn that starts also removes
   everything under `.instafy/attachments/` that nothing holds, such as the leftovers of a
   runtime that stopped mid-turn. The next turn downloads again whatever its lease signs, so an
   object its uploader deleted is gone from the next turn on.

`.instafy/` is reserved: nothing under it is published. A `.gitignore` in
`.instafy/attachments/` also keeps the downloads out of every git status.

### Images as model input

The model should not have to decide to open an image the user attached, and it must never
guess one from its file name.

- The main turn lane sends up to 4 downloaded images of the turn's own message to Codex with
  the prompt. Codex reads each file once when the turn starts, resizes it as it does a
  `view_image` result, and sends it inline after the prompt text, labelled `[Image #1]`,
  `[Image #2]` and so on. The prompt marks the same images `[Image #N]`, in the same order,
  says they were sent with this request, and tells the agent to look at them directly and to
  use `view_image` only to re-inspect one or when one did not come through.
- Every other image stays on `view_image`: an image after the fourth, an image of an earlier
  message (offered from the history), a legacy `workspacePath` image (a client-supplied path
  the runtime does not read itself), and the images of parallel worker lanes. The prompt asks
  the agent to open them before answering. An earlier message's images are never sent again,
  and on a restored thread, which already holds the images sent or opened with that message,
  the prompt asks the agent to open only one it has not seen and the request needs, so a
  follow-up does not add another copy of each. For code-mode models, whose `view_image` runs
  inside `exec`, the prompt gives the exact form,
  `const img = await tools.view_image({ path }); image(img);`, because the image reaches the
  model only through `image()`.
- A Personal or Shared Browser turn selects no execution environment, so it has no image
  tools and gets no image input. Its prompt lists the images and says they cannot be opened in
  this turn.
- The prompt has no file-name fallback. It says: "If you could not see an attached image, say
  so; never describe it from its file name."
- A run whose resolved model does not take image input sends none, and a note after the
  prompt tells the model that the images marked `[Image #N]` could not be attached and cannot
  be opened. Codex assumes an unknown model, such as a bring-your-own one, takes images. On an
  upstream that speaks chat completions the proxy forwards only text, so such a model never
  receives them; the rule above keeps its answer honest.
- A retry that resumes the turn's provider thread does not send the images again, because
  that thread already holds them. A thread resumes only from its saved rollout on this
  runtime's disk. A retry on an ephemeral thread, or on a thread this runtime cannot restore,
  as after a runtime replacement, runs on a new thread and sends them again.
- `codex/prompt-context` records how many attached images the run's turn input carried, as
  `nativeImageInputs`: 0 for a model without image input, or for a retry on the thread that
  already holds them. Logs carry counts only, never paths, file names or image bytes.
- Each image adds image input tokens to the turn. On a persisted thread it stays in the
  history and is sent again, at cached rates, with every later request until compaction, as
  a successful `view_image` result does. Codex also stores the image bytes inline in the
  thread's saved rollout, which outlives the turn's attachments folder.
- `INSTAFY_NATIVE_CHAT_IMAGES=0` on the runtime turns this off: the prompt then lists every
  image for `view_image`, as before.

Storage and the controller keep a private conversation's attachments to its own readers and
its own turns. On the runtime, a turn sees only its own conversation's downloads, under their
own folder, and never another conversation's file of the same name. A turn of another
conversation finds none of them once the turn, or the batch, that downloaded them is done.

The runtime does not isolate conversations from each other beyond that. Every conversation of
a space runs on the same runtime, in the same workspace, and the agent can read the runtime's
files, the saved threads of other conversations included. A writer's turn in one conversation
can therefore read what a private conversation's turns left behind, such as a file that
conversation's agent copied out of `.instafy/attachments/`, or its saved thread, which records
what it read and viewed and the images sent with its messages. Viewers never run turns, and the workspace file routes hide
`.instafy/`.

A signed URL lets anyone fetch that object until it expires. It goes only into the leased
payload, never into conversation history, events or logs. A runtime without the capability gets
no URLs. Its history names the attachment without a path, so it never points the agent at a
file it does not have.

Older messages whose images were uploaded into the workspace (`workspacePath`) keep working
wherever that file exists.

## Self-hosting

- Without Supabase Storage, the migration reports a notice and skips the bucket and policies.
  Install Storage and rerun the migration to provision them; it changes no data.
- `GET /projects/:projectId` reports `attachments: "storage"` when the controller has a
  service-role key and the bucket answers. It reports `attachments: "none"` when there is no key,
  when Storage says the bucket is missing or refuses the key, or when Storage has not answered
  for 15 minutes. A brief Storage error (a 5xx, a 429 or a timeout) keeps a recent `storage`. A
  client should turn attachment uploads off when it is `none`.
- The controller keeps the answer for 10 minutes after the bucket answered, and for 1 minute
  otherwise. A stale answer is served at once and refreshed by one background check, so only the
  first summary after a start waits on Storage, for at most 3 seconds.
- Without a service-role key, nothing is signed and the prompt reports Storage attachments as
  unavailable.
- Runtimes download from the controller's `SUPABASE_PROJECT_URL`, so they must be able to reach
  it.

## Tests

- `supabase/tests/chat_attachments.sql` covers the bucket and its policies. It checks who reads,
  lists, uploads and deletes, by space role, team role and conversation participation. It also
  checks the name rules and immutability. Two places run it:
  - The controller test `chat_attachment_sql_fixture_passes_on_storage` runs it against
    Storage's own migrated schema on the local stack. The Controller DB Tests workflow runs it on
    every pull request that touches the controller or `supabase/`.
  - `scripts/test-durable-notifications.py` runs it by hand against a Storage stub, after
    proving that the migration succeeds without Storage and can be rerun once Storage exists (see
    `supabase/tests/README.md`).
- `cargo test chat_attachments::` in `packages/runtime-controller` runs the unit tests. They cover
  path filtering by space and conversation, batched signing, the capability check, the Storage
  probe, and the space purge through each conversation's folder. They run against stubs and need
  no database.
- `pnpm test:controller chat_attachment` adds the database tests. They cover:
  - the lease route and its capability gate, with nothing signed outside the leased conversation;
  - that the lease returns its pool slot before Storage signs;
  - the purge after `DELETE /projects/:projectId` and `DELETE /orgs/:orgId`, and that a refused
    delete, or one that finds no space or team, purges nothing;
  - the policy fixture above. They
  need the local stack, or a `TEST_DATABASE_URL` whose database has Supabase Storage's own
  migrations applied. The policy fixture fails on purpose against a database without them, such
  as plain PostgreSQL or the one `scripts/test-durable-notifications.py --controller-test`
  prepares. The CI job for
  [plain PostgreSQL](Testing.md#controller-tests-on-plain-postgresql) skips that one test by name.
- `cargo test attachment` in `packages/runtime-agent` covers:
  - the download path in the conversation's folder, and the name and URL checks, other
    conversations' paths included;
  - the size cap and timeout, including a body that stalls, and the per-turn budget;
  - streaming, the concurrency limit, and that no partial file is left;
  - that a turn's downloads are removed when its conversation's last running turn ends, or its
    batch is done, that a turn's start removes what nothing holds, and that a file of the same
    name in another conversation's folder is never used;
  - existing files and symlinks;
  - the prompt section, and the prompt of both turn lanes: the main lane and the parallel
    write-scoped worker.
- `cargo test --lib images` in `packages/runtime-agent` covers which images the main lane
  sends as model input: only downloaded images of the turn's own message, at most 4, never a
  history, legacy or text attachment, with the turn input built as the prompt followed by one
  local image each, or by the note for a model without image input, none in a bounded browser
  lane or with `INSTAFY_NATIVE_CHAT_IMAGES=0`, and none on a retry, evidence recovery
  included, that resumes a thread restorable on this runtime. It also covers what the prompt
  asks of every other image: open it before answering, open it only if not seen yet on a
  restored thread, or, in a browser turn, nothing, because it cannot be opened.
- `cargo test --test proxy_integration native_images` runs two turns through the real proxy
  against a local provider stub with inert credentials. The first request carries the
  attached image as an inline `input_image` after the prompt; the follow-up, which resumes the
  thread, carries it once, adds none and does not ask the agent to open it again. CI runs
  it in the Rust test runtime agent job.
