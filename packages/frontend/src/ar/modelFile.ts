import { isArtifactPath } from "../workspace/artifactPath";

export const MAX_MODEL_BYTES = 12 * 1024 * 1024;
/** Number recorded in the silhouetteViews tag of a saved photo model. */
export const SILHOUETTE_VIEWS = 8;
export type ModelFormat = "glb" | "usdz";
export type ModelFile = { format: ModelFormat; bytes: Uint8Array<ArrayBuffer> };

export function modelFormat(path: string): ModelFormat | null {
  return /\.glb$/i.test(path) ? "glb" : /\.usdz$/i.test(path) ? "usdz" : null;
}

// Name downloads from the workspace path only. The fetch URL can carry credentials.
export function modelDownloadName(format: ModelFormat, path?: string) {
  const fallback = `model.${format}`;
  if (!path || !isArtifactPath(path) || modelFormat(path) !== format) return fallback;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/^[.\s]|[<>*|"]/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name)
    || new TextEncoder().encode(name).length > 255) return fallback;
  return name;
}

export function checkSize(size: number) {
  if (size > MAX_MODEL_BYTES) throw new Error("Choose a model up to 12 MiB.");
}

// A signed workspace URL belongs only to the client. Never hand it to a
// renderer, a native preview activity or a third-party conversion service.
export async function readModel(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok || !response.body) throw new Error("Reopen the file to refresh access.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    checkSize(Number(response.headers.get("content-length")));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      checkSize(length);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
