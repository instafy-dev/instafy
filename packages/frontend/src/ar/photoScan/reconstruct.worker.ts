import { reconstruct } from "./hull";
import { scanGlb } from "./model";
import type { ScanRequest, ScanResult } from "./types";

self.onmessage = ({ data }: MessageEvent<ScanRequest>) => {
  try {
    const { views, heightMm, widthMm } = data;
    const bytes = scanGlb(reconstruct(views, heightMm), heightMm, widthMm);
    self.postMessage({ bytes } satisfies ScanResult, { transfer: [bytes.buffer] });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : "Couldn’t reconstruct this object." } satisfies ScanResult);
  }
};
