# 3D models and augmented reality

Open a GLB in **Files** to inspect it. Use **File actions → 3D & AR** (under **More file actions** on desktop) to import a local model, measure a distance or start a scan. The viewer works in any space, including spaces without the agent skill. No printer or external viewing service is involved.

Some builds add tools beside **History**. If **Tool unavailable** appears, you can keep editing and save a copy. Save any local changes before reloading Studio to try the missing tool again. Opening the conversation on a device without those tools still opens your saved files.

## Ask an agent to create a model

Open **Connect a tool**, search for **Instafy AR** and confirm the installation. The [skill](https://github.com/instafy-dev/ar-skill-pack/tree/main/skills/instafy-ar) is installed in this space only. The equivalent chat command is

```text
/skills import https://github.com/instafy-dev/ar-skill-pack/tree/main/skills/instafy-ar --name instafy-ar --start
```

Try asking “Can you show me a 3D cube in front of me?” The skill's default is a blue cube measuring 20 cm per side. The assistant should return a relative path such as `cube.glb` in its reply. Tap the filename to open the 3D viewer without using the camera. The file opens at its current contents in this space, so give each revision a new name to keep the original.

On a supported phone, tap **View in AR** beside the filename. Reading a reply only checks device support. The tap starts the download and local validation. The app passes model bytes to the native viewer and keeps the workspace download URL private.

- **iOS** opens Quick Look. Choose AR if it opens in Object mode. Follow the system prompts and point the camera at a clear surface.
- **Android** displays the ARCore notice. Tap **Continue**, allow camera access if prompted, then tap a detected tabletop or floor.
- If AR is unavailable or access is denied, use the GLB filename for 3D. A browser or older app may require opening the file through **Files**.

The phone handles permission prompts. Chat cannot confirm placement, see the camera feed or position the cube in the room by itself.

On a phone, select a part and type your change in chat. When space is tight,
the viewer folds its controls away while you type. In landscape the model
can sit beside your message. Dismiss the keyboard to use the tools again.
If Safari covers the entire page with the keyboard, turn the phone upright
to keep writing with the same selection and draft.

## Make a model fit a gap

1. In a writable chat, choose **+ → Measure a space**. Type the width in millimetres or, on a supported phone, choose **Measure with camera**. Place the two points directly across the opening at the same height and depth. A diagonal overestimates the available width.
2. The camera reports an estimated **Point-to-point distance**. Choose **Use as width** only if the two points line up. Otherwise choose **Measure again**, enter the width manually or keep the width you already entered.
3. Review or correct the width and set the gap to leave on **each** side. A 1000 mm opening with a 10 mm gap on each side leaves 980 mm. Check the narrowest point with a tape measure before relying on a close fit.
4. Choose **Add to draft**. This inserts just the dimensions into your current message. You can edit or remove them before sending. Camera images stay on the phone.
5. Ask for a model, for example “Design an editable bookshelf 1800 mm high and 300 mm deep for this opening.” Check the width of the returned preview. On a supported phone choose **View in AR** to inspect it in place. After closing AR, try “Add another shelf and keep the outer dimensions.”

## Edit and save a model

When a reply saves a model in a versioned space, tap the filename with the cube to open the current file in the conversation. The model becomes the automatic context for your next message. Opening the file does not start AR.

**Compare versions** opens the two GLBs saved before and after that reply. Drag either side to orbit both, pan or zoom at the same scale, or turn off **Link views** for independent inspection. Reset returns the linked views to their starting position. Each side has its own download button. **Open file** opens the latest workspace file, which may have changed since that reply.

For a new Blender copy, Studio checks the scene records and the saved files for an unambiguous source in the preceding revision. It never picks a source by the name of an open tab. A new model without a verified source has no comparison. Use **More change actions** to download the saved model, reveal the files in the turn or open technical changes. **Undo** still applies to the turn. **History** in the viewer lets you choose earlier versions yourself.

Ask for a table 80 cm wide, 45 cm high and 50 cm deep. The skill creates a metric GLB and can inspect, move, rotate, resize or annotate models. Keep the JSON recipe to revise individual parts. The sample recipe builds a 400-triangle table with those dimensions.

1. Open the GLB. The dimensions at the bottom left show width, height and depth in millimetres. Look for **800 × 450 × 500 mm** on the sample table. Drag to orbit and pinch or scroll to zoom. **Reset view** recenters the camera. These gestures leave the dimensions unchanged.
2. With [Instafy Blender](Skill-Packs.md#make-an-editable-3d-model), open a model created by that plugin and ask for changes in chat. Try “Make the table 20% wider” or “Add a shelf below the top.” Open the new GLB to inspect the result and continue editing it.
3. Choose **More model options** (the three dots at the top right) to see saved notes, add a note to a copy or open **Details** for file size and type when available. Notes are plain text and may describe an earlier size. **Save copy** creates a new file beside the opened file, or in the selected folder for imports and scans. Reopen it to check dimensions and notes. Saving uses the space's usual versioned origin or the active legacy draft. A read-only space cannot save a copy. If Studio confirms a desktop copy but cannot confirm sync, check the displayed path in **Files** and **History** before saving again.
4. On a supported phone, **View in AR** opens placement at the displayed size. Moving the object around the room does not save a world anchor.

## Scan from photos

Open **+ → Scan from photos** in a writable, versioned chat, or **Files → File actions → 3D & AR → Scan from photos**. Studio loads the scanner when you choose it. Opening a saved model, including a previous scan, leaves capture and reconstruction unloaded. The scanner works without the optional Instafy AR agent skill. Use an ordinary camera or existing photos. Supported iPhones and iPads also offer [Scan with depth](#scan-with-depth).

1. Pick a rigid, opaque object. Put it against a plain contrasting background with soft lighting. Mark its centre and eight turn positions. Keep the camera fixed, level with the middle of the object and far enough away to limit perspective distortion. Keep the same zoom and leave a margin around the object.
2. Start at the front. On devices with a live camera, tap **Start camera**, allow camera access and check the highlighted outline. Tap **Capture view 1**. Turn the object 45° clockwise as seen from above. Its front should move left in the picture. Keep the centre fixed and capture each of the remaining seven views. You can also use **Single photo** or **Take photo** for one picture at a time, or **Choose photos** to pick files in turn order.
3. Check all eight outlines. Select a view to move or replace it. Retake clipped, low-contrast or crowded views. The scanner compares opposite outlines and checks the result against the views. Byte-for-byte repeats are rejected. If neighboring outlines look almost identical, check the indicated turns, including the last view back to the front. Retake repeated angles. For a symmetric object, confirm the turns after checking them. Changing the order or replacing a photo clears that confirmation.
4. Enter the measured base-to-top **Height (mm)** between 10 and 2000. For an independent check, optionally enter **Width (mm)** across the front, **Depth (mm)** from front to back, or both. A difference greater than 10% of the measured dimension or 2 mm, whichever is larger, stops the build and keeps all eight views. Check the measurements. If depth is off, retake Right (3) and Left (7) straight on. Neither check stretches the model.
5. Choose **Build 3D model**, inspect the dimensions and orbit the model. **Download GLB** keeps a local copy. **Save copy** writes a new file to the space. In chat, **Use saved copy in chat** opens that file as the current artifact. A draft or open history view can block the handoff. Finish that work and open the saved model from Files. The scan does not send a message.

### Correct the turn direction

Check an asymmetric detail in the 3D preview, such as a feature near the front-right corner. A scan taken counterclockwise can put that feature at the back even when the dimensions look right. If the front moved right on your first turn, tap **Reverse turn order**. Instafy keeps the first view as Front and rebuilds from the other seven outlines in reverse order. **Undo reversal** undoes the change. Neither action takes more photos or uploads anything.

You keep the measurements, camera view and note. An earlier saved file stays unchanged. Use **Save copy** again to take the corrected model into chat. Only the current eight-view preview has the outlines. Closing or discarding it releases them. Reopened files and depth captures have no turn order control. If you changed direction halfway through the scan, correct individual views before building.

### Live camera and retakes

Opening the scanner leaves the camera off. **Start camera** requests video only. On phones and tablets the live preview requires a confirmed rear camera. If it is unavailable or you deny permission, use the system camera or photo picker. A desktop webcam may have no lens label.

The outline updates as you adjust the backdrop and framing. Only a tap on **Capture view** adds an outline. Blank, clipped or repeated frames and changes in apparent height can prevent capture. The scanner cannot tell whether you have turned the object by exactly 45°. Inspect the angles before building.

**Stop camera** returns to the outlines. Select one to retake it. Live capture stops after the eighth view, after a replacement, after 90 seconds without a capture, or when you close the dialog or leave the foreground. Starting again requires a tap. An interruption leaves previously accepted outlines in the open scan.

Use static JPEG, PNG or WebP files up to 16 MiB, 25 megapixels and 8192 pixels per side. Export HEIC to JPEG first. The browser processes frames and files locally. The current scan keeps outlines and fingerprints in memory. Instafy sends only the model on save. The phone's system camera and photo library can keep their own copies. Closing a scan or leaving the chat can lose unsaved work. Scans in progress do not sync across devices.

The GLB contains a uniformly coloured model in metres. The outer shape is an estimate from silhouettes. Thin parts, shadows, hidden recesses, reflective surfaces, camera tilt and off-centre rotation can change the result. Inspect and measure it before relying on its fit. The scanner does not recover textures. It can [group surfaces for editing](#select-a-surface-on-a-scan).

## Scan with depth

On iOS 17 or later, the native app checks for both guided Object Capture and local reconstruction. On [compatible devices](https://developer.apple.com/documentation/realitykit/creating-3d-objects-from-photographs/), open **Scan from photos → Scan with depth**. Checking availability never opens the camera.

1. Allow camera access, centre a stationary object in even light, tap **Detect object**, fit the box and choose **Start scan**. Walk around the object. Apple's [guided capture](https://developer.apple.com/videos/play/wwdc2023/10191/) collects images and depth data. Keep the object still throughout.
2. Follow the dial and feedback for lighting, framing and movement. **Finish scan** requires a completed pass. **Another pass** lets you cover the top or lower sides from a different height. Running out of photos before a full pass requires a retake. A completed pass stays valid if the next one runs out of photos.
3. Keep the app open during reconstruction. Cancelling or backgrounding ends the capture. Incomplete stitching, too few usable images or a missing output are reported as failures. The editable model starts with one uniform colour. Photos and intermediate files stay in the native operation's temporary directory.
4. Open **Check scale** before saving. Measure the actual object's height from base to top, enter millimetres and choose **Apply scale**. This adjusts all axes together. Compare a second measurement with the displayed dimensions. Scale is adjustable from 10% to 300% of the estimate. Use **Reset scale** in the same section to restore the estimate. **Reset view** only recenters the camera. An estimated size can be inaccurate even if the shape looks right.
5. Inspect the result, try **View in AR** and choose **Save copy** when ready. In chat, **Use saved copy in chat** focuses that GLB. The saved model reopens at 100% of its new size.

For the original textured model, use **Files → 3D & AR → Scan as USDZ**. Older shells call this **Scan object**. Room scans also use USDZ. If editable conversion fails, a valid original within the file limit can still be previewed, downloaded or explicitly saved as USDZ. It can contain photographic textures. It cannot be edited in Studio. An imported USDZ is never passed through the capture converter.

The converter accepts only the native session's local model, up to 96 MiB. It flattens transforms into metres, centres the model on the floor, removes textures, and computes normals. If two corners of a triangle coincide exactly after welding, the converter drops that triangle. It still rejects invalid normals or a model with no usable surface. It accepts up to 256 mesh parts, 500,000 input vertices and 500,000 triangles, subject to the 12 MiB output limit. A refreshed native shell is required for this feature.

## Select a surface on a scan

After **Save copy → Use saved copy in chat**, open the model tab and tap the surface to change. Check the stripes and the name beside the chat input. For example, tap the front of an arch and ask “Make this orange.” **Whole model** clears the selection. You can make your first selection before sending the first message in a new chat. Choose again after reopening the chat or replacing the source file.

For both eight photos and editable Object Capture, Studio tries to group connected triangles that face the same direction. There can be up to twelve surfaces. Names such as **Top surface** refer to the original scan axes even after you turn the view. Separate regions facing the same way have numbers. Boundaries are estimates. One physical part can span several surfaces, and two features can share one surface.

Grouping keeps the same triangles and dimensions. A selected color applies only to its surface. If a scan has gaps, too much detail, or too few distinct regions, it can remain a single part. In that case color applies to the whole model. Existing workspace files, imported models and original USDZ captures are left alone.

## Edit a part in chat

Open a saved GLB from chat and tap a part, or choose it with the keyboard
from **Whole model** at the top left. Dragging still orbits the view. Check the highlighted part and
the name above the input, then ask “Make this blue.” The selected part is
a mesh-bearing node. Repeated names are distinguished by node number.
Selecting a part leaves the exported model unchanged. Choose **Whole model**
before asking to change the whole object or add a new part.

When you return to Chat and follow a link to the same open model, Studio
checks the file again. If it is unchanged, the same part stays selected
and the camera stays in place. If the file changed or Studio cannot verify
the selection, choose the part again before sending your edit.

For a model created by [Instafy Blender](Skill-Packs.md#make-an-editable-3d-model),
select an existing part to change its dimensions, shape or color. For example,
select a radio dial and ask “Make this a rounded square.” Open the new GLB to
continue from that revision. One tap selects one part. If you say “Make these bigger”
without identifying a group, the agent should ask which parts and by how much
before editing. You can specify both in a single request.

With the Blender 0.4 editor, tap a tire and ask “Make all four wheels 20% larger
in diameter. Keep them on the ground.” For wheels made of touching cylinders on a
horizontal axle, the plugin can check the matching assemblies before editing.
Ask “Make just the rims gold” and then “Undo the last change” to return to the
enlarged wheels with their previous finish. Model undo creates a new copy of the
verified preceding version. The message menu's Undo still applies to the turn.

The [AR skill](https://github.com/instafy-dev/ar-skill-pack) needs the
`--node-index` and `--expect-blob` flags for a single-part color edit.
It checks the source bytes and writes a new GLB, preserving sibling
instances even if they share a mesh or material. If the file changed or
the installed skill lacks this operation, stop and ask for a fresh
selection or an updated skill. Never substitute whole-model recoloring.

The agent uses `inspect` with the same two flags to check the part’s name
before replying. It uses a neutral filename for the copy. If an older skill
can edit a part but cannot inspect it, the agent says “the selected part”
instead of guessing from a note about another part.
See [Point to a model part](Artifact-Context.md#point-to-a-model-part).

## Compare saved models

Open a saved GLB in chat or Files and choose **History**. In a versioned space
Studio compares the previous and latest saves of that path. Choose any two saves
to see their width, height and depth in millimetres. The two cameras start at
the same scale. As in **Compare versions** in chat, dragging or zooming either
model moves both. Turn off **Link views** to inspect them independently. Turn
it back on to match the last view you moved. **Reset view** returns to the
common frame. These previews leave the live editor alone.

In a conversation, choose **Use in chat** and ask “Keep the earlier shape and
make a red copy.” The composer shows the selected revision. The current model
stays open. The [Instafy AR skill](https://github.com/instafy-dev/ar-skill-pack)
supports whole-model recoloring for opaque, solid GLBs. Models with textures,
vertex colors, transparency or emission need a different editing workflow.
See [Work from a saved version](Artifact-Context.md#work-from-a-saved-version).

### Compare a model with a separate copy

Open both GLBs in the same saved chat. Choose **History** on the model you
want to use. If it has one save and there's just one other eligible model open,
Studio shows both at the same scale. With several models, choose a file under
**Compare with → Open models**. Files with multiple saves still start with
their own two most recent versions.

The second file is a saved snapshot. It stays fixed as you browse the selected
file's revisions. Reopen History to see a newer save. **Use in chat** and the
preview actions apply to the selected file. To work from the other model,
open History on its tab. You can compare separate files without writing to
either one. Restore is available within a file's own history.

### Restore a save

**Restore selected version** saves the selected GLB bytes as a new version after
confirmation. Reopen History to restore the prior version again. If you have a
local note, keep it with **Save copy**, then select **Clear note** under
**More model options** before restoring. A copy has its own file path and history. Studio
checks the open model against the stored file before saving. A newer edit stops
the restore. Read-only members can compare without saving.

## Follow changes to an open GLB

When Studio receives a save for the same file in a versioned space, the viewer
keeps your camera angle and relative zoom as the model changes. Camera movement
stays on this device. While you compare versions, Studio keeps both selections
in place. Close History to see the latest save. If you have a local note,
open **More model options**, use **Save copy** to keep it and choose **Clear note**
to load the latest model. If the update fails, the last good view stays open. Choose
**Try again** to request the file again.

## Availability and data

| Feature | Web and desktop | Native iOS | Native Android |
| --- | --- | --- | --- |
| GLB viewer, edits and export | WebGL 2 | WebGL 2 | WebGL 2 |
| AR placement | Unavailable | Quick Look, with local GLB to USDZ conversion | ARCore and SceneView, GLB |
| Two-point measurement | Unavailable | ARKit | ARCore |
| Scan from photos (GLB) | Local files or live camera, WebGL 2 | Photo picker or supported rear camera, WebGL 2 | Photo picker or supported rear camera, WebGL 2 |
| Guided Object Capture (GLB or USDZ) | Unavailable | iOS 17+ with Object Capture and on-device reconstruction | Unavailable |
| Room scan | Unavailable | iOS 16+ with RoomPlan support | Unavailable |
| USDZ | Save or download | Quick Look and scan output | Save or download |

The installed native shell checks each capability at runtime. Unsupported devices and older shells retain the file workflow. Android may request installation or an update of Google Play Services for AR. Camera operations start from the device UI. Installing the agent skill does not give it a camera feed or control over capture. No scan is saved to a space automatically. **Save measurement** stores an approximate distance in metres in a JSON file. A saved file is available under the space's normal access rules.

Models are limited to 12 MiB. Use a self-contained glTF 2.0 binary with a single scene of static triangle meshes and one embedded buffer. External URIs, animations, skins, morph targets, extensions and sparse accessors are unsupported. Conversion may exceed the size limit even if the original GLB fits. USDZ archives remain opaque to the web viewer and skill. The iOS app checks the archive layout and delegates rendering to Quick Look. It does not inspect every dependency encoded in binary USD.

## Verification

Run the following from the repository root with the usual [frontend setup](../DEV_SETUP.md).

```sh
pnpm --filter @instafy/frontend exec vitest run src/ar ChatMessageContent.test.tsx chatMessageDialect.test.ts arWorkspaceSave.test.ts FilesPanel.save.test.tsx connectors.test.ts ConnectSheet.test.tsx
pnpm --filter @instafy/frontend exec playwright test --project=component ar-workspace.spec.ts
```

The browser test reopens a saved byte stream without a live account. For native builds follow [Capacitor](Capacitor.md). Run AppUITests/InstafyARTests in the iOS simulator and the Android app's ARModelTest and InstafyARTest on the JVM and emulator respectively.

### Physical device checklist

- Install the current skill in a test space. Ask for the cube, check that the reply does not open the camera, and tap the filename to confirm **200 × 200 × 200 mm**. Test **View in AR** on first use and after granting and denying permission. Verify the file remains viewable in 3D after cancelling.
- Check permission denial and cancellation before saving. Neither operation should add files. Check backgrounding during capture and retry.
- Scan a measured object in eight turns. Use only its height for scale, then compare the width, depth and a visible opening with independent measurements. Verify a wrong width or depth triggers a warning and correcting the side views preserves the other six. Repeat with the phone's camera and photo picker, check that only a GLB is saved, and reopen it in chat.
- Place the sample beside a real object of known dimensions. Check scale, moves, rotation and tracking after walking around it. Record device, lighting and observed error.
- Measure a known distance twice and reopen the saved JSON. Use a physical reference for fit decisions.
- On compatible iOS hardware, check the dial, feedback when the object leaves the frame, completing a second pass and cancellation during reconstruction. Measure the GLB with and without a height correction and check Quick Look scale against the object. Reopen the saved mesh in chat. Also try the original object and room USDZ paths. Verify that only the chosen file is saved and there are no separate photos or depth maps in the space.
