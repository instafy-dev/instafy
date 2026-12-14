import { Capacitor, registerPlugin } from "@capacitor/core";
import { checkSize, MAX_MODEL_BYTES, type ModelFile } from "./modelFile";

export interface ARCapabilities {
  preview: boolean;
  measure: boolean;
  scanObject: boolean;
  /** Older iOS shells return USDZ only. */
  editableObject?: boolean;
  scanRoom: boolean;
}

type Cancelled = { cancelled: true };
type ScanResult = Cancelled | { format: "usdz" | "glb"; dataBase64: string };
interface NativeAR {
  getStatus(): Promise<ARCapabilities>;
  preview(model: { format: ModelFile["format"]; dataBase64: string }): Promise<{ cancelled?: boolean }>;
  measure(): Promise<Cancelled | { metres: number }>;
  scanObject(options?: { format: "glb" }): Promise<ScanResult>;
  scanRoom(): Promise<ScanResult>;
}

const native = registerPlugin<NativeAR>("InstafyAR");
export const NO_AR: ARCapabilities = { preview: false, measure: false, scanObject: false, scanRoom: false };

export async function capabilities(): Promise<ARCapabilities> {
  if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable("InstafyAR")) return NO_AR;
  return native.getStatus().catch(() => NO_AR);
}

export function previewFormat() {
  return Capacitor.getPlatform() === "ios" ? "usdz" : "glb";
}

export async function previewModel(file: ModelFile) {
  checkSize(file.bytes.length);
  if (file.format !== previewFormat()) throw new Error("Unsupported device format.");
  const parts: string[] = [];
  for (let i = 0; i < file.bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...file.bytes.subarray(i, i + 0x8000)));
  }
  await native.preview({ format: file.format, dataBase64: btoa(parts.join("")) });
}

export async function scan(method: "scanObject" | "scanRoom" | "editableObject"): Promise<ModelFile | null> {
  const result = method === "editableObject" ? await native.scanObject({ format: "glb" }) : await native[method]();
  if ("cancelled" in result && result.cancelled) return null;
  if (!("dataBase64" in result) || typeof result.dataBase64 !== "string" ||
      !(result.format === "usdz" || (method === "editableObject" && result.format === "glb")) ||
      !result.dataBase64.length || result.dataBase64.length > MAX_MODEL_BYTES * 4 / 3) {
    throw new Error("Invalid or oversized scan.");
  }
  return { format: result.format, bytes: Uint8Array.from(atob(result.dataBase64), c => c.charCodeAt(0)) };
}

export function objectScanError(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "CAMERA_DENIED") return "Allow camera access for Instafy in Settings or choose existing photos.";
  if (code === "MODEL_TOO_LARGE") return "The model exceeds 12 MiB. Try a smaller object or use eight photos.";
  if (code === "INCOMPLETE_OBJECT") return "The scan was incomplete. Keep the object still and capture every side in good light.";
  return "Couldn’t open the scan. Retry with good lighting or use eight photos.";
}

export async function measure() {
  const result = await native.measure();
  if ("cancelled" in result) return null;
  if (!Number.isFinite(result.metres) || result.metres <= 0) throw new Error("Invalid distance.");
  return result.metres;
}
