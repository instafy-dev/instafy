import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { checkPhotoSize, photoHeader } from "./photoHeaders";
import { extractSilhouette } from "./photoMask";
import { MAX_EDGE, type ScanPhoto } from "./types";

const decodeError = "Could not read the photo. Retake it or export a still JPEG and try again.";

async function sample(bytes: ArrayBuffer): Promise<ImageData> {
  const header = photoHeader(bytes);
  let bitmap: ImageBitmap | undefined;
  const canvas = document.createElement("canvas");
  try {
    // Decode the exact checked bytes with a known raster MIME type. Apply
    // phone orientation before calculating the full-frame sample size.
    bitmap = await createImageBitmap(new Blob([bytes], { type: header.type }), { imageOrientation: "from-image" });
    const { width, height } = bitmap;
    if (!(width === header.width && height === header.height) &&
        !(width === header.height && height === header.width)) throw new Error(decodeError);
    const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error(decodeError);
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    throw new Error(decodeError);
  } finally {
    bitmap?.close();
    canvas.width = canvas.height = 0;
  }
}

export async function readPhoto(file: File): Promise<ScanPhoto> {
  checkPhotoSize(file.size);
  const bytes = await file.arrayBuffer().catch(() => { throw new Error(decodeError); });
  const frame = await sample(bytes);
  const silhouette = extractSilhouette(frame);
  // Canvas readback can vary slightly even for the same photo on WebKit.
  // Check exact input bytes, independent of file name and decoder behavior.
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    : sha256(new Uint8Array(bytes));
  return { ...silhouette, fingerprint: bytesToHex(digest) };
}
