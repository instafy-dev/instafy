# Follow up on an open artifact

Open a file, 3D model or map from an Instafy conversation. The message box shows the current selection. Go back to **Chat** on a phone or keep both panes open on desktop. Type or dictate a follow-up such as “Make this twice as tall.” You can switch which item the draft refers to without losing the text.

- Tap the label to choose another open item. Tap **×** to detach the current selection. **Choose context** opens the same menu.
- A file or site reference on a sent message opens the current resource. An earlier message does not keep a copy of the file.
- The selection belongs to this user, space and conversation. Closing the selected resource clears it. Reloading can restore the tabs, but requires you to choose the file or site again.

| Selection | Example follow-up | What the agent gets |
| --- | --- | --- |
| [Map or site](Previews.md) | “Add two cafés near the station.” | The preview ID. The agent should resolve the existing site in the current space, respect ownership and refresh its card after an edit. |
| [Browser](Shared-Browser.md) | “Compare the options on this page.” | The existing browser session and page targeting rules. To target a browser beside Chat, select it in the menu. Browser access and approvals still apply. |
| Text file | “Shorten these paragraphs.” | The relative file path, saved revision when available and selected editor lines. Save local edits first. **Saved version only** means the selection excludes unsaved text. |
| [3D model](AR.md) | “Keep this scale and make it red.” | The model path, available revision and current GLB scale and rotation relative to the file. After saving, choose **Use saved copy in chat** to continue from that copy. |

## How a selection travels

A workspace turn carries one reference in `metadata.artifactContext`. The user’s words stay intact. For a map the reference identifies the site, without a selected pin or camera position. For a model the reference identifies the whole object. Moving it in AR does not save a location. The reference contains no draft text, model bytes, viewer URL, camera data or private note.

The standard workspace agent validates the reference and includes it as data in the current turn. A reference grants no access. The agent should check any supplied file revision and ask before editing if the target has changed, disappeared or cannot be identified. Browser turns keep their existing separate transport. The optional local Claude Code engine and standalone MCP tasks do not consume the workspace reference.

Queued workspace messages retain the selection from when they were written. A contextual follow-up needs a new turn because a running job accepts only text for steering. Commands, setup flows, automatic retries and site buttons keep their own routing.

## Verification

Run the following checks after the [developer setup](../DEV_SETUP.md).

```sh
pnpm --filter @instafy/frontend exec vitest run composerArtifact conversationSurfaces ChatMessageContent useChatSubmitFlowBrowserFollowUp FilesPanel.save
pnpm --filter @instafy/frontend exec playwright test --project=component composer-artifacts.spec.ts conversation-surfaces.spec.ts ar-workspace.spec.ts
(cd packages/runtime-agent && cargo test --locked --lib artifact_context)
```

The browser tests mount production components with local fixtures. To check a deployed build, open a map, a text file and a GLB in one conversation. Switch targets while typing. Send a change to each and verify that the other resources remain unchanged. Repeat from a second conversation and verify that no target crosses over. Use the existing browser approval flow for live pages.
