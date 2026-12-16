export { SILHOUETTE_VIEWS as VIEW_COUNT } from "../modelFile";
export const MIN_HEIGHT_MM = 10;
export const MAX_HEIGHT_MM = 2000;
export const MAX_EDGE = 384;

/** Full camera frame, top-left origin. One byte per pixel, 1 for the object. */
export type Silhouette = { width: number; height: number; mask: Uint8Array };
export type ScanPhoto = Silhouette & { fingerprint: string };
/** Metres, Y up. */
export type ScanMesh = { positions: Float32Array; indices: Uint32Array };
export type PhotoScanRequest = { views: Silhouette[]; heightMm: number; widthMm?: number; depthMm?: number };
export type ScanRequest = PhotoScanRequest | { capture: Uint8Array<ArrayBuffer> };
export type ScanResult = { bytes: Uint8Array<ArrayBuffer> } | { error: string };

/** Allow the same variation in apparent object height for capture and reconstruction. */
export function consistentScale(scales: number[]) {
  return Math.max(...scales) <= 1.15 * Math.min(...scales);
}
