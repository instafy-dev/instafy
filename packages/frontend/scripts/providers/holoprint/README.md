# Holoprint dry-run provider

This opt-in Linux station checks a saved GLB, creates a temporary slice and asks an operator to review one exact job. It has no printer driver, dispatch tool or G-code download. The standard provider host stays unchanged.

## Try a complete review

Use an unprivileged, isolated Linux account with Node 20+, workspace dependencies installed, PrusaSlicer **2.9.2** at `/usr/bin/prusa-slicer` and `/usr/bin/prlimit`. The native slicer processes local files. Limit CPU, memory and temporary storage outside the process. The test environment used Debian 13 ARM64, 2 CPUs, 1.3 GB of memory and a 256 MiB private temporary filesystem with networking disabled. No device access is needed.

In an interactive terminal, from `packages/frontend`, start a single-project station.

```sh
node scripts/holoprint-station.mjs --project demo --printer bench-01 --port 8797
```

In a second terminal in the same directory, run `node` and enter these lines. This example uses a synthetic tetrahedron and test revision. It exercises the real worker, station, client and slicer.

```js
const { createProviderHostClient } = await import("@instafy/provider-client")
const { request, fixture } = await import("./scripts/providers/holoprint/fixtures.mjs")
const client = createProviderHostClient({ baseUrl: "http://127.0.0.1:8797" })
const call = async (tool, args) => (await client.callProviderTool("holoprint", "instafy.holoprint." + tool, args, { initialization: { projectId: "demo" } })).value
const input = request(fixture())
input.source.path = "demo.glb"
Object.assign(input.settings, { orientation: "on-back", scalePermille: 300 })
const { jobId } = await call("prepare", input)
await call("status", { jobId })
```

Expect a 30 × 24 × 6 mm part. When the station displays the job, check the source, dimensions, settings and estimates. In the first terminal, type `approve` or `reject`, a space, then the full decision SHA-256. Use `review` to redisplay the details, `cancel` to discard the current job or `quit` to stop the host. A piped command cannot approve a job.

Once approved, finish in the second terminal.

```js
const { digest } = await call("status", { jobId })
await call("finish", { jobId, digest, request: input })
```

Expect `completed` and `dryRun: true`. Repeating the last line must fail. To test invalidation, prepare and approve a fresh job, then change the scale before finishing. To cancel from a client, call `await call("cancel", { jobId })`.

## Enable the Studio integration

The default Studio build includes the 3D viewer, photo scanning and AR. It omits Holoprint and never looks for a printer station when a saved model opens. Starting the station alone does not add controls to Studio.

To include **Perspective**, **AR** (Preview at scale) and **Print review**, choose the [Holoprint manifest](../../../src/features/holoprint/holoprintFrontendFeatureManifest.ts). It extends the public feature list. From `packages/frontend` with the local stack running, start Studio in a separate terminal.

```sh
INSTAFY_FRONTEND_FEATURE_MANIFEST="$PWD/src/features/holoprint/holoprintFrontendFeatureManifest.ts" pnpm dev --host 127.0.0.1 --port 5173
```

For a production bundle, replace the `pnpm dev` command and its arguments with `pnpm build`. Use the same manifest for both ends of a preview handoff. To return to standard Studio, restart or rebuild without that variable. If you already maintain a custom manifest, include the [feature module](../../../src/features/holoprint/holoprintFeatureModule.ts) once in your existing module list.

## Review a saved model in Studio

Use a Holoprint-enabled Studio build on the same computer as the station. Pass your space ID as `--project`, a name for the simulated printer as `--printer` and the exact local Studio origin as `--origin`. For example, from `packages/frontend` with the local stack running and `SPACE_ID` set to the space you want to test, run the following in a terminal.

```sh
node scripts/holoprint-station.mjs --project "$SPACE_ID" --printer bench-01 --origin http://127.0.0.1:5173
```

1. Sign in at that origin and open a saved GLB in a writable versioned space. Choose **Print review** beside **History**. For an earlier revision, open **History**, choose the version on the left and select **Print review** there. Save and open a copy first if you want to include viewer adjustments.
2. On first use, **Connect Holoprint** attaches the extension to this space. If it was previously detached, check **Extensions**. Discovery and connection do not send a model.
3. Check the revision and the orientation of the whole model. The bed grid has 10 mm spacing. Drag to orbit and zoom to check placement. **Fit bed** restores the camera. Changing print scale affects only this review.
4. **Prepare dry run** transfers the saved bytes to the local station and supersedes its previous review. Check the dimensions, mass and time. Open **Job details** for the full hashes. Only the operator terminal accepts the approval or rejection described above.
5. After approval, **Finish dry run** rechecks the file and consumes that one decision. Changing settings, closing an active review or losing access requests cancellation. A disconnected browser may be unable to cancel. Check the terminal or wait for expiry before trying again.

While **Finish dry run** verifies the saved model, you can still cancel the review, change settings or close the dialog. The original expiry still applies. Once the final request starts, wait for the station. If the reply is lost, Studio checks the status of that job once. It shows a completed, expired, invalidated or cancelled result only when the receipt matches the approved digest. It never automatically repeats the finish request. If the outcome is unclear, check the operator terminal.

Before sending the model for either step, Studio checks the revision, station and space connection again after reading and encoding the file. Disconnecting and reconnecting Holoprint invalidates an open review, even on the same station. Reopen **Print review** to start a new one. Removing access cannot recall data already sent.

The action depends on discovery of the matching local station, Web Crypto and WebGL 2. A remote phone cannot reach a desktop station via loopback. The hosted app uses a separate build manifest.

## Preview from one viewpoint

In a Holoprint-enabled build, open **Perspective** on a saved GLB or on the selected version in **History**. This works without a station. Inside **Print review**, the same action previews the reviewed bytes, scale and orientation. It never prepares or approves a job. Close it to return to the ordinary rotating view.

1. Drag or use arrow keys to move the viewpoint. **Center** or Home resets it. **Fit to view** uses a virtual screen. The dimensions below the model describe the part, independent of how large it appears.
2. For a scale estimate, measure the full line on your display, enter its length in millimeters and choose **Apply**. The calibrated scale holds at the plane of the display. Perspective changes the apparent size of features in front of or behind it. Recheck after moving the window, changing zoom or switching screens.
3. Optional tracking requires a fixed, level camera facing one viewer. Choose **Download marker**, print the SVG at actual size, check that the black square measures 60 mm across and retain the white border. Wear it flat above the eyes. Keep the screen and marker parallel. Use steady lighting.
4. Choose **Start camera**, allow video and face the center of the preview. Set your measured eye-to-screen distance (300–1400 mm), then choose **Set center** once the marker is detected. Move sideways slowly, keeping the marker facing the display. Return to the neutral pose before recentering.
5. If the marker disappears or two are visible, manual control takes over. Tracking resumes when a single valid marker returns. **Stop camera**, closing the preview or hiding the page stops capture. Frames and tracking coordinates stay in memory on this device.

### Align an angled projector

Use **Align projector** in Perspective to correct a trapezoidal image on a flat surface. This only changes the local preview. The chosen revision, print size, orientation and job settings stay fixed.

1. Position the projector and window first. Mark a rectangle on the projection surface with its top edge facing up. A flat landscape A4 sheet works. Measure the actual width and height in millimeters, each between 50 and 3,000.
2. Enter both measurements. Drag each crosshair to the corresponding physical corner. Use arrows to move one pixel at a time or Shift and arrows for ten. If the corners cross or the angle is too steep, move the projector and start again.
3. Check that the white cross hits the intersection of the physical diagonals. Compare the projected grid spacing with the listed cell size in both directions. Choose **Use alignment** only if these agree. A curved surface or lens distortion can leave interior errors even when the corners line up.
4. For tracking, keep the camera level and facing straight out from the surface. Center the viewer on the measured rectangle and measure the perpendicular distance. Only the projector can be off axis. Starting alignment stops camera capture. Start it again explicitly after alignment.

Closing Perspective discards the alignment. Hiding the tab or a detected shift of the viewport, window or zoom clears it and stops tracking. Recheck the grid with **Adjust corners** after moving equipment. Studio cannot detect physical movement of the projector. Use **Reset alignment** to return to a fitted preview.

While camera access is pending or active, Studio also checks the live source on opening and six seconds after each successful check. If the file changes or verification fails or takes over 12 seconds, the preview closes its camera and asks you to reopen. The check uses workspace metadata when possible. A desktop working file without a blob ID can require a local reread and hash.

The pose assumes a centered camera lens and estimates head translation from the marker relative to its starting position. A tilted head, a distant or obscured marker, lens distortion and digital zoom can introduce drift or drop tracking. This is a single-view display experiment. Use actual measurements to judge fit. Physical display, camera and projection alignment still need a bench check.

## Preview at scale on a phone

Open **AR** on a saved GLB in Studio or select an earlier revision in **History** first. Both use the model's original size. To include a different scale or orientation, choose **AR** inside **Print review**. Previewing a saved file works without a station and never prepares or approves a job.

1. On a supported phone, sign in to the same workspace in the Instafy app. If you started on desktop, scan the QR code in the preview to return to the same chat. Keep the model tab open in that chat. It can be in the background. Instafy checks the matching file and revision without switching tabs or changing chat context. Older links need the model to be active.
2. If the link doesn't open the preview, choose **Copy preview code** on desktop. On the phone, open **AR** on the current file, expand **Use a preview code**, paste and choose **Check code**. The code selects the saved revision, even if it is older.
3. Check the revision, width × depth × height in millimeters, scale and orientation. Tap **View at scale in AR** to hand the model to the phone. The phone may ask for camera access. The ordinary screen preview fits the available space.

Codes expire after 15 minutes. They grant no workspace access. Studio checks the current file and the selected saved bytes again before launch. Reopen the preview after a file change. If you change review settings, generate a fresh code. The old code still describes the earlier placement until it expires. Neither a code nor a preview carries print approval.

The mobile export limit is 12 MiB. Check the model's source units and use physical measurements to assess fit. Device tracking and surface detection can affect apparent scale.

## Connecting an authorized client

The host binds to IPv4 loopback. Browser requests need one exact opt-in origin, for example `--origin http://127.0.0.1:5173`. Use a separate port if another provider host is running. Local Studio can target that port with `VITE_LOCAL_PROVIDER_HOST_URL`. Originless local clients can call the API. Project IDs guard against accidental routing mistakes. They do not authenticate users. Keep this on a trusted single-user machine.

Read the simulated profile from `instafy://holoprint/profile`. Send the following data with `prepare` and re-read it for `finish` after the operator decides.

| Field | Accepted value |
| --- | --- |
| `source` | `originId`, relative GLB `path`, full Git `revision` and `blobOid` for the selected file |
| `printerId` | The station's configured simulation target |
| `settings` | Integer `scalePermille` from 100 to 3000 (1000 means 100%), `orientation` of `upright` or `on-back`, `layerMicrons` of 150 or 200, `infillPercent` of 15 or 25, Boolean `supports` and `quantity` of 1 |
| `glbBase64` | Canonical Base64 of the saved binary GLB, up to 12 MiB before encoding |

The client must verify workspace access, the live model against the displayed revision, the saved bytes and current settings. Cancel on access loss, unsaved edits or selection changes. Send no signed URLs, login data, local paths or printer instructions. The station checks the Git blob hash and matches every supplied field. It cannot independently observe remote edits or prove a caller sent the latest revision.

Each new accepted preparation invalidates the previous active review. A decision binds the job ID, ten-minute deadline, project and source, model and STL hashes, simulated printer profile, settings, estimates and exact slice hash. The station retains that slice in memory until a terminal state. It never re-slices an approved job. Only the local terminal can decide. Closing the station discards all records. The last 32 receipts can be queried by job ID while it runs.

## What the checks cover

- Static, embedded, opaque, single-scene triangle geometry with float32 positions, optional normals and optional unsigned indices. Up to 400,000 expanded triangles. Textured, animated, compressed and multi-shell jobs are unsupported.
- The worker converts metres to millimetres, applies the scene transforms, checks topology, winding, nonzero volume and STL precision, centers XY and grounds Z. Upright maps model Y up to bed Z up. On-back keeps the model's XYZ axes.
- Before slicing, the worker checks the transformed GLB and the rounded STL for intersections. It allows triangles to meet along their shared edge or vertex. A crossing, other contact or a coplanar overlap fails the job without a review. Repair the model and save a new revision before trying again.
- The worker compares at most eight million triangle pairs with overlapping bounds. If the check reaches its limit, simplify the mesh and prepare a fresh review. Valid models with many faces meeting at a single point can also reach this limit.
- The synthetic PLA profile has a 250 × 210 × 220 mm bed, 5 mm XY margin, 0.4 mm nozzle and 1.75 mm filament. Reported mass and time are estimates. Warnings, missing or incomplete output and settings mismatches prevent review. Geometry has a 30 s limit and slicing a 120 s limit with 64 MiB maximum output.
- These checks do not certify wall thickness, support adequacy, real material behavior, machine compatibility or physical safety.

## Add a local inspection

A trusted Linux launcher can import `createStation` and `prepareDryRun` from `jobs.mjs` to check the exact slice before review. Wrap the default preparation in the existing `prepareJob` option. Forward the cancellation signal and return the original result unchanged.

```js
async function prepareJob(bytes, plan, signal) {
  const result = await prepareDryRun(bytes, plan, signal)
  // Your local check throws a short, operator-safe error to stop review.
  await inspectLocally(result.bytes, result.mesh, result.report, plan, signal)
  return result
}
```

This keeps the worker checks, bed limits and slicer in one place. Keep the inspection local and bounded. Do not save or expose machine commands. The station still owns the receipt and operator decision. No inspection is loaded by the default launcher.

## Regression tests

Run from `packages/frontend`. The first command works without a slicer. The second explicitly requires all native tests to run.

```sh
node --test scripts/local-provider-*.test.mjs scripts/providers/holoprint/*.test.mjs
INSTAFY_TEST_PRUSA=1 node --test scripts/providers/holoprint/*.test.mjs
```
