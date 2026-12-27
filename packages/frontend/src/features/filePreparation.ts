import type { FilePreparationResult, FrontendFilePreparation } from "./frontendFeatureModule";

// Standalone components have no virtual application manifest.
let preparations: readonly FrontendFilePreparation[] = [];

export function registerFilePreparations(features: readonly FrontendFilePreparation[]) {
  preparations = Object.freeze([...features]);
}

export function getFilePreparation(extension: string) {
  return preparations.find(item => item.extension === extension);
}

export async function prepareFile(
  source: File, feature: FrontendFilePreparation, signal: AbortSignal, progress: (percent: number) => void,
) {
  signal.throwIfAborted();
  const worker = feature.createWorker();
  const failure = { error: "Couldn’t make a smaller copy. Try again or choose another file." };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => {};
  try {
    return await new Promise<{ file: File } | { error: string }>((resolve, reject) => {
      timer = setTimeout(() => resolve(failure), 90_000);
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<FilePreparationResult>) => {
        if (signal.aborted) return;
        if (data && typeof data === "object") {
          if ("progress" in data && Number.isFinite(data.progress) && data.progress >= 0 && data.progress < 100) {
            progress(data.progress);
            return;
          }
          if ("file" in data && data.file instanceof File) return resolve({ file: data.file });
          if ("error" in data && typeof data.error === "string" && data.error) return resolve({ error: data.error });
        }
        resolve(failure);
      };
      worker.onerror = worker.onmessageerror = () => resolve(failure);
      worker.postMessage(source);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    worker.terminate();
  }
}
