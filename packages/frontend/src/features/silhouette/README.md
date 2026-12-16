# Local photo reconstruction

The public and hosted manifests include `SILHOUETTE_SCAN_MODULE`. It reconstructs a solid from eight outlines. Opening a saved model works without downloading the photo scanner. **Scan from photos** loads capture and retake controls. **Build 3D model** starts a worker. Camera access still requires a user action.

## Choose a scanner when building Studio

Set `INSTAFY_FRONTEND_FEATURE_MANIFEST` to the absolute path of a trusted manifest before starting Vite or building Studio. Start with the [public manifest](../publicFrontendFeatureManifest.ts). In a custom manifest with an explicit module list, include the scanner alongside the other modules you use. The [workshop manifest](../holoprint/holoprintFrontendFeatureManifest.ts) already inherits it.

- Omit the scanner and its import for a build without photo reconstruction. Studio hides the photo action in chat and the 3D dialog. Import, saved models, history, AR preview and the device's independent native capture and measurement tools remain available where supported.
- To replace the algorithm, substitute one scanner for the default import and list entry. Import only the modules you need. Filtering a manifest after importing it can still emit its worker.
- A build with multiple photo scanners fails during feature composition. Scanner selection is a trusted build decision. No remote code, plugin URL or user token is required.

For example, define a module beside your custom manifest and list `localScanner` once.

```ts
import { createPhotoScanModule } from "@instafy/frontend/feature-api";

export const localScanner = createPhotoScanModule("example.local-scan", () =>
  new Worker(new URL("./local.worker.ts", import.meta.url), { type: "module" }),
);
```

In `local.worker.ts`, pass your local mesh function to the shared worker entry point.

```ts
import { installScanWorker } from "@instafy/frontend/feature-api/scan-worker";
import { reconstruct } from "./reconstruct";

installScanWorker(reconstruct);
```

## Input and output

The synchronous `reconstruct(views, heightMm)` function receives eight binary silhouettes ordered clockwise from the front in 45° steps. Each has integer width and height, at most 384 pixels per side, and a row-major `Uint8Array` mask with a top-left origin. A value of 1 represents the object. Height is measured in millimetres. See [the bundled algorithm](hull.ts) for a working implementation.

Return a `ScanMesh` with XYZ positions in a `Float32Array` and triangle indices in a `Uint32Array`. Reference every vertex from a triangle. Use metres, Y up, Z facing the front camera. Keep the bottom at zero and the horizontal centre at the origin. Reject inconsistent outlines with an actionable error. Error messages are visible to the user.

The shared worker checks the measured height and optional width and depth against the resulting geometry, packs a self-contained GLB and groups selectable surfaces. The editor accepts up to 12 MiB. A native depth GLB skips the silhouette function and uses the same grouping step. The native USDZ fallback stays on its existing preview path.

Only use audited local workers. A Web Worker keeps the UI responsive and can be terminated on cancellation. It does not enforce a network sandbox. Keep reconstruction offline and discard intermediate data. The function needs no source pictures, device permission, account or workspace access. The user chooses when to save a model.
