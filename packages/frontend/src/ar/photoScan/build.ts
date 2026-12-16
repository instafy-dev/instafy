import { getPhotoScanner } from "../../features/modelActionRegistry";
import { MAX_MODEL_BYTES } from "../modelFile";
import type { ScanRequest, ScanResult } from "./types";

export function buildModel(request: ScanRequest, signal: AbortSignal) {
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    signal.throwIfAborted();
    const scanner = getPhotoScanner();
    if (!scanner) throw new Error("Photo scanning is unavailable in this build.");
    const worker = scanner.createWorker();
    const finish = () => {
      worker.terminate();
      signal.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      finish();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = ({ data }: MessageEvent<ScanResult>) => {
      finish();
      if (data && typeof data === "object") {
        if ("bytes" in data && data.bytes instanceof Uint8Array &&
            data.bytes.byteLength > 0 && data.bytes.byteLength <= MAX_MODEL_BYTES) {
          // The renderer reads the backing buffer. Exclude any unrelated bytes.
          const { bytes } = data;
          return resolve(bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
            ? bytes : Uint8Array.from(bytes));
        }
        if ("error" in data && typeof data.error === "string") return reject(new Error(data.error));
      }
      reject(new Error("The scan returned an invalid model. Try again."));
    };
    worker.onerror = worker.onmessageerror = () => {
      finish();
      reject(new Error("Couldn’t start the 3D scan on this device. Try another browser."));
    };
    // Keep masks available locally for retakes if reconstruction fails.
    try { worker.postMessage(request); } catch (error) {
      finish();
      reject(error);
    }
  });
}
