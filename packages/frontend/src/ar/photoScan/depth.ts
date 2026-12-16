import { scan } from "../nativeAR";
import { buildModel } from "./build";

export function objectScanError(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "CAMERA_DENIED") return "Allow camera access for Instafy in Settings or choose existing photos.";
  if (code === "MODEL_TOO_LARGE") return "The model exceeds 12 MiB. Try a smaller object or use eight photos.";
  if (code === "INCOMPLETE_OBJECT") return "The scan was incomplete. Keep the object still and capture every side in good light.";
  return "Couldn’t open the scan. Retry with good lighting or use eight photos.";
}

export async function captureObject(signal: AbortSignal) {
  const file = await scan("editableObject");
  if (!file || signal.aborted) return null;
  if (file.format === "usdz") return file;
  // Surface grouping is optional. The native GLB is already editable.
  const bytes = await buildModel({ capture: file.bytes }, signal).catch(() => file.bytes);
  return signal.aborted ? null : { ...file, bytes };
}
