import { reconstruct } from "./hull";
import { scanGlb } from "./model";
import { groupScanSurfaces } from "./surfaceModel";
import type { ScanRequest, ScanResult } from "./types";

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
