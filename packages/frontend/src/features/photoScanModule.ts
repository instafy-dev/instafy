import { lazy } from "react";
import { defineInstafyFeatureModule, INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import type { FrontendFeatureModule } from "./frontendFeatureModule";

/** Supply a local worker per reconstruction. The camera, retakes and editor stay shared. */
export function createPhotoScanModule(id: string, createWorker: () => Worker): FrontendFeatureModule {
  return defineInstafyFeatureModule({
    id,
    apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION,
    photoScanners: [{
      Workspace: lazy(() => import("../ar/photoScan/ScanWorkspace")),
      createWorker,
    }],
  });
}
