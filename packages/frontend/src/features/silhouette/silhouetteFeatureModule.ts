import { createPhotoScanModule } from "../photoScanModule";

export const SILHOUETTE_SCAN_MODULE = createPhotoScanModule("instafy.silhouette-scan", () =>
  new Worker(new URL("./reconstruct.worker.ts", import.meta.url), { type: "module" }),
);
