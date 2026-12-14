import type { ScanRequest, ScanResult } from "./types";

export function buildModel(request: ScanRequest, signal: AbortSignal) {
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./reconstruct.worker.ts", import.meta.url), { type: "module" });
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
      if ("bytes" in data) resolve(data.bytes);
      else reject(new Error(data.error));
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
