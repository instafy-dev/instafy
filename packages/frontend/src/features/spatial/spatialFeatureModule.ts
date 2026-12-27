import { defineInstafyFeatureModule, INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import type { FrontendFeatureModule } from "../frontendFeatureModule";

export const SPATIAL_SCAN_MODULE: FrontendFeatureModule = defineInstafyFeatureModule({
  id: "instafy.spatial-scan",
  apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION,
  filePreparations: [{
    extension: "splat",
    maxBytes: 64 * 1024 * 1024,
    description: "Make an SPZ copy on this device to fit the 20 MB limit. Some detail may be lost. The original stays on your device.",
    createWorker: () => new Worker(new URL("./prepare.worker.ts", import.meta.url), { type: "module" }),
  }],
});
