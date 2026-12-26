# Talk about what’s open

Open a map and a document of addresses in the same conversation. Return to the map and ask “Add the addresses from the document here.” Instafy follows the current view when you go back to Chat. You can start typing right away.

The context button beside the message field shows an icon for the current view. Wider composers also show its name. Open the menu to see which view **Automatic** follows and how many others are included. When you select a part, a place, lines of text or a specific version, the selection stays visible above the input.

Hover over a text file link in Chat or press and hold it to preview the file. A click or tap opens the file directly and dismisses any pending preview.

On touch screens, the view arrows move the tabs immediately. Opening a file from a chat message brings its tab and close button into view, even if the file was already open.

## What Instafy can use

| View | Example | Context for the workspace agent |
| --- | --- | --- |
| [Map or site](Previews.md) | “Rename this to Lighthouse.” | The preview ID and, when selected on a supported map, one verified feature in its saved layer. The agent can look up the site, check ownership and refresh its card after an edit. |
| [Browser](Shared-Browser.md) | “Use the colors from the page I shared.” | An open browser contributes a presence hint. Share the page using **Send page to Octo** to work on it alongside files. For direct page interaction use the browser’s composer or choose Browser. Existing page binding and approvals still apply. |
| Text file | “Shorten these paragraphs.” | The relative file path, saved revision when available and selected editor lines. Save local edits first. **Saved version only** means the selection excludes unsaved text. |
| [3D model](AR.md) | “Make this blue.” | The model path and selected GLB part at a saved revision, or the whole model. Camera gestures stay local. **Use saved copy in chat** continues from a copy. |

- **Active view** gives “this” a default meaning. Your words take priority. A map or model refers to the whole artifact until you select a saved feature or part. Dropped pins and physical AR positions aren't captured.
- **Other open views** help resolve references such as “the document” or “the other model.” The agent receives up to ten additional references from the same conversation, prioritizing recently visited views.
- **Unopened items** can be found on demand in this space. The agent can search for files, list previews or inspect saved copies and available project history. If the target is missing, changed or still ambiguous, the agent should ask before editing.

## Follow one artifact in chat

With a file, model or site preview open, choose its name beside **All messages** above the conversation. Switch tabs to follow a different artifact. Choose **All messages** to return to your place in the full chat. On a phone, open the artifact and switch back to Chat first.

The filter changes which messages you see. You keep one conversation, draft and set of permissions. It leaves the agent's context and **Automatic** settings alone. Open questions can still appear so you can answer them. A new visit starts with all messages.

Studio looks for linked requests and replies in the loaded history, including saved file changes, reads and preview cards. Use **Load older messages** to look further back. A filename in prose or an extra open tab alone doesn't count. If a model was in focus when another model was created, the turn can appear under both. A map configuration can include edits to local data layers in its folder. These are clues for finding a conversation. Comparing saved versions still requires verified files. Browser control and direct links to messages keep their usual views.

## When someone else saves a document

If you have unsaved edits in a versioned space, the editor keeps your draft. Choose **Review in chat** to see your options. In split view they already appear in Chat. **Dismiss** keeps your draft. **Reload latest** replaces it with the saved version. **Merge for me** sends the original text and your draft to the assistant, including edits you made after the warning. Opening the review alone sends nothing.

## When an open document or model disappears

If someone moves or removes an open document in a versioned space, Studio keeps the text in the editor. **Local copy** means the saved path is gone. If Studio could not check the file, it says so separately. You can keep editing and use **Download copy** to keep your text before leaving the space. **Retry** checks the original path again. Saving stays off until Studio can verify the file. If different text comes back while you have edits, Chat offers the usual conflict choices.

If a saved GLB moves or disappears, Studio keeps the model, camera view and note in the open viewer. **Save copy** writes a separate file when you have write access. **Download GLB** keeps a local copy. **Retry** checks the original location again. If a different model returns while you have a local note, open **More model options**, save a copy to keep your note and choose **Clear note** to load the new version. After recovery, select the part again before asking for a change.

While the path is unavailable, Studio leaves the live file out of **Automatic**, the picker and other open views sent with a message. An earlier version you deliberately chose in History stays selected. If you had a part selected, Studio holds your draft so the agent cannot mistake “this” for a different part. Retry in the viewer and select the part again, or choose **Remove file reference** to keep the wording without that file. These options also apply to a restored draft that needs the live file.

## Point to a place

Open a map with **Automatic** on. Tap a saved marker or its row in Places. Check that the place appears next to the map title above the input, then ask “Rename this to Lighthouse.” On a phone you can switch to Chat to type. To return to the whole map, open the context menu and choose the map again. Pausing, changing the active resource or choosing a historical version releases the pick.

A map needs a current engine that supports `map-selection` and a versioned workspace. The map sends its layer ID, stable GeoJSON `properties.id` and the Git blob IDs of the configuration and displayed data. Studio obtains the folder from the authorized preview and checks both files at one saved revision. It resolves the display name locally. Only a deliberate selection in the active private viewer counts. Location, follow mode and programmatic selections cannot supply a new target.

You can switch to Chat and back without tapping the same place again. With `map-selection-confirm`, a live update to a different layer can also keep your place. Studio waits for the map to reopen the same card, compares the four identifiers against the original tap, then checks the saved files again. Changing the selected layer or the map configuration requires a fresh tap. If you choose the whole map during an update, that choice stays in effect.

If a saved configuration or layer disappears, a live hosted map can still show its last view. **Retry map update** checks the latest saved files. A map that supports `map-resume` can also pick up a repair on the next save or reconnect, even if the configuration was missing when you opened it. Save any conflicting local changes before retrying. An explicit version from Map history stays pinned.

When the save notification and workspace listing point to different revisions, Studio checks the selected place against both. A replacement that reuses the same ID with different data requires a new tap.

The map can keep an open card and a highlighted marker while you look around. The line under the map title shows what Chat can use. **In chat · Pier** means the next message will refer to Pier. **Tap again for chat** asks you to tap a current place, even if its card is still open. Choosing the whole map removes the line.

**Checking place…** means Studio is verifying the selection. **Select again** means the place is ambiguous, has local changes, is stale or could not be verified. Select a current feature, or choose the whole map. Sending before verification finishes asks for a fresh selection. An older map kit keeps its whole-site behavior.

A stashed draft remembers the map and drops the selected place. After restoring the draft, tap the place again on that map. The label next to **Restored draft** shows which place will be sent. A pick from another map cannot replace it.

## Bring a scan into chat

Use **+ → Scan from photos** in a writable, versioned chat. [Capture eight views and set the scale](AR.md#scan-from-photos), then choose **Save copy → Use saved copy in chat**. The saved GLB becomes the current model. To color just one [scan surface](AR.md#select-a-surface-on-a-scan), tap it in the model tab and verify the highlighted area. This also works before the first message in a new chat. The selection stays local to that chat and needs a fresh tap when the new conversation is attached to its saved record. Ask “How wide is this?” or “Make this blue” with the AR skill installed. The original photos stay on the device. If another editor has unsaved work, save the scan and open it later from Files.

## Point to a model part

Open a saved GLB in a versioned chat. Tap the part in the viewer or choose it from **Whole model** at the top left. On a table, for instance, select the pedestal and ask “Make this blue.” The highlighted mesh and the label beside the filename tell you what is selected. You can switch back to Chat on a phone. **Download GLB** saves a local copy and keeps the selected part in chat. Choose **Whole model** in the viewer or **Use whole model** in the context menu to clear the pick.

The selection refers to a mesh-bearing node in the original file. A model exported as a single mesh has one selectable part. It cannot distinguish features inside that mesh. If you have a local note, save a copy to keep it and clear the note before selecting a part. A changed file, ambiguous hit, unverified revision or restored draft requires a fresh selection. For [models made with Blender](Skill-Packs.md#make-an-editable-3d-model), select a part to resize, reshape or recolor it. Choose **Whole model** to add another part. [Editing a part](AR.md#edit-a-part-in-chat) on other models requires an AR skill with part support.

While Studio checks the saved model, the part picker keeps your keyboard position. Wait for the part name above the input before sending. If **Select again** appears, tap the part again or choose **Whole model** explicitly. A tap on empty space during this check or prompt leaves the target unchanged.

If **Automatic** shows **Select again** for the original, you can still ask about a separate copy the agent just saved. For example, “Make the whole violet copy you just made 120 mm wide.” The agent must verify the exact save first. If that copy changed or the request is unclear, it asks which save you mean. A request like “make this blue” still needs a fresh tap.

A restored draft about a part still needs a part on that model. **Clear selection** returns the draft to **Select again**. It keeps your text and never switches the request to the entire model.

## Override or pause

Open the context menu and choose a view to keep it visible above your draft. Pick **Automatic** to follow the current workspace view again. Opening another file or site also resumes automatic focus.

To leave out all open views, choose **Remove context** in the menu or tap **×** beside a visible selection. The closed eye opens **Choose context** so you can resume without losing your draft.

## Review a saved change

Choose **Compare versions** next to the saved artifact in chat. You can leave
the file list closed. For a new copy the button appears once the plugin verifies
its source. Comparing the saved revisions of one reply does not change
the active artifact, attach a file to a message, run a site or start a model edit.
Choose **Open file** to open the current workspace file. Use **History** to
choose a particular saved version for the next message.

Chat and History use the same built-in comparison views. Drag linked models together, inspect the added, removed and changed features on a map, or switch between highlighted edits and full text in a document. CSV and TSV files show cell changes. History supplies its own verified revisions to these views, so changing a selector never changes the saved pair shown on a chat turn. **Use in chat** and restore apply to the selected version.

Opening a saved change from space **History** also starts with the artifact when
Studio can identify a model, map or document. A first save shows the saved
output. An edit compares it with its parent, including a copy when the plugin
verifies the source. Select the file count to inspect all technical changes,
then **Preview** to return. Unsaved work and ordinary files keep their file view.

Studio accepts `artifactChangeReviews` from trusted, compiled `FrontendFeatureModule`
contributions. Each provider has a unique ID, a synchronous `resolve(files)` and
a React `Comparison`. The first valid match in manifest order wins, followed by
built-in providers. A group names a primary path and a subset of the changed files.
A provider can offer a saved download and use `findBeforePath` to identify a new
copy’s source. Return null if a source is ambiguous. File contents never register
a plugin.

Comparisons read only authorized project history, with the specific origin, base
and head of the change. Verify the returned revision and content identity, and
cancel obsolete reads. Keep viewer code lazy. Studio owns the surrounding dialog,
the full file list and Undo. Ordinary sites keep file review because a live site
or a recent thumbnail cannot establish what an earlier revision looked like.

## Work from a saved version

Ask “What changed since the previous version?” with a document, map or model open. If you have a particular version in mind, open **History** or **Map history**, compare the two sides and choose **Use in chat** on the selected version. The composer shows the short revision and keeps your draft. The open viewer stays on the current file. Choosing a version neither restores it nor sends a message.

When comparing several items, “previous” follows each item's own saves. An itinerary can have changed before a model, even if they are open together. A local map layer can change while the map configuration stays the same. In that case the layer edit counts as a map save.

For example, select the earlier cube and ask “Keep this shape, make it red and save a new copy.” The selection stays in effect for follow-ups. Open the picker and choose **Use current version** for that item, switch views, choose **Automatic** or pause context to leave it. A sent message labels the revision and links to the current resource. Reopening the chat restores the layout without pinning an old revision.

An explicit saved version includes the commit and blob IDs for the document, GLB or map configuration. A historical map preview also carries its relative configuration path. The agent checks the version against this space’s history and reads the map’s local layers at that same commit. Live text selections, model transforms and other open views cannot supply a historical selection. If the agent cannot verify a version, it should stop and ask. [Restoring a version](Git-Service.md) is a separate action that creates a new save.

## Return to a chat

Reopen a saved chat in the same browser and Instafy can restore up to 30 files (including 3D models) and 10 previews, along with the selected view. Each tab keeps its own layout. A new window can recover a recent layout for the same account, space and conversation. If Browser was selected, the new window opens Chat.

**Automatic** follows the restored file or preview. Pausing context stays in effect. Closing the active item leaves the next view without a primary reference, even after reload. The layout never restores a manual override, browser control or visit order. A file or site link on a sent message reopens the current resource.

When a map or site reports a new page title, the picker and the viewer can show it beside the saved preview name. The live title clears on reload. A live map selection stays out of the saved layout and the private camera record.

## How references travel

The UI scopes views to a user, space and conversation. A standard workspace message can carry a primary reference in `metadata.artifactContext`. The `metadata.artifactAwareness` field records automatic or manual focus and up to 4 KiB of other open identities. The references are recorded with the message. They contain paths, preview IDs or the presence of a browser. They exclude viewer addresses, browser titles, page contents, unsaved text, model bytes, camera data and private notes. Sharing a page deliberately is a separate action.

The primary preview can include a nested `mapSelection` with its state, relative configuration path, saved revision, layer and feature IDs and both blob IDs. Other open previews carry only their identity. The runtime checks the current workspace bytes before exposing the pick and asks for reselection on mismatch. The agent must verify the preview owner, commit and current saved files before editing. A stale selection carries only `{ "state": "reselect" }`.

The primary model can include a nested `modelSelection` with its state, verified revision, Git blob ID and zero-based original glTF node index. Display names, transforms and scene data stay out of this selection. The viewer matches its rendered bytes to the working file and saved revision. The runtime verifies the workspace file, scene and node again. The agent must verify the claimed revision and current saved blob before editing. A stale selection carries only the request to reselect.

The router and workspace agent validate the references as untrusted data. A reference grants no access. Browser-only turns, commands, setup flows and site buttons retain their own routing. The optional local Claude Code engine and standalone MCP tasks do not consume workspace references.

Queued requests retain their original references. Saved drafts retain the artifact and historical references and require a new pick for a specific place or model part. A restored draft with a saved version shows its revision above the input. Clearing the draft releases that reference locally. A contextual follow-up uses a separate turn because steering a running job accepts text only. Removing context restores ordinary steering.

## Personal layout API

A signed-in person who can read a chat can save their own views for that chat. Studio clients can use `GET` and `PUT /conversations/{id}/layout`. Both require the query parameters `expectedUserId` and `expectedProjectId` to match the current session and chat. The controller checks access again on every request, including private parent chats. Saving a layout has no effect on other readers, messages or chat activity.

A first read returns `{"revision":null,"layout":null}`. To save, send that revision as `baseRevision` with the new layout. Both fields are required.

```json
{
  "baseRevision": null,
  "layout": {
    "schemaVersion": 1,
    "files": ["walk.md", "marker.glb"],
    "previewIds": [],
    "activeId": "chat",
    "resourceId": "file:marker.glb",
    "context": "paused"
  }
}
```

- Store up to 30 relative file paths and 10 preview UUIDs. The resource is null or an open `file:<path>` or `preview:<uuid>`. The active view is chat or that resource.
- `auto` follows a resource, `paused` keeps context off and `none` leaves no primary target. A paused chat may have no open files.
- Keep drafts, selected revisions, browser state, private URLs, permissions and device-specific pane positions local. A saved reference grants no access. Reopen through the authorized file and preview readers.
- A successful write returns the stored layout and a new revision. Send `"layout": null` to clear. The revision survives a clear so an older device cannot reopen closed views with a late save. On HTTP 409, fetch the new state and resolve the conflict before retrying.
- A 404 with the code `conversation_layout_unavailable` means the chat is unavailable to this person. Discard its saved views and keep drafts local. A controller without this endpoint can return a plain 404. Keep local views in that case.

This endpoint supplies storage for cross-device resume. Existing clients can continue using their local layout cache.

## Verification

Run the following checks after the [developer setup](../DEV_SETUP.md).

```sh
pnpm --filter @instafy/frontend exec vitest run composerArtifact conversationSurfaces ChatMessageContent useChatSubmitFlow useChatInvitePromptHandlers FilesPanel.save
pnpm --filter @instafy/frontend exec playwright test --project=component composer-artifacts.spec.ts conversation-surfaces.spec.ts ar-workspace.spec.ts
(cd packages/runtime-agent && cargo test --locked --lib artifact_context)
python3 scripts/test-durable-notifications.py --controller-test conversation_layout
```

The browser tests mount production components with local fixtures. On a deployed build, open a map and a document and try the example above without touching the picker. Compare two GLBs, close one and ask for it by name. Check that the agent asks before changing an ambiguous target. Switch to a second chat and verify that its views stay separate. Reopen the first chat in a fresh window and check its open tabs, selected view and **Automatic** menu entry.
