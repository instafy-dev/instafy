import { scanGlb } from "../ar/photoScan/model";
import { groupScanSurfaces } from "../ar/photoScan/surfaceModel";
import type { ScanMesh, ScanRequest, ScanResult, Silhouette } from "../ar/photoScan/types";

export type { ScanMesh, Silhouette } from "../ar/photoScan/types";

/** Worker entry point. The reconstruction function receives only outlines and measured height. */
export function installScanWorker(reconstruct: (views: readonly Silhouette[], heightMm: number) => ScanMesh) {
  self.onmessage = ({ data }: MessageEvent<ScanRequest>) => {
    try {
      const scan = "capture" in data ? data.capture :
        scanGlb(reconstruct(data.views, data.heightMm), data.heightMm, data.widthMm, data.depthMm);
      // A large scan can fit in the viewer even if grouping exhausts a
      // worker's available memory. Preserve that original on allocation errors.
      let bytes = scan;
      try {
        bytes = groupScanSurfaces(scan);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
      self.postMessage({ bytes } satisfies ScanResult, { transfer: [bytes.buffer] });
    } catch (e) {
      self.postMessage({ error: e instanceof Error ? e.message : "Couldn’t reconstruct this object." } satisfies ScanResult);
    }
  };
}
