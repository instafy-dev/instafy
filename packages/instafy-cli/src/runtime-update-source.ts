import { execFile } from "node:child_process";
import { access, constants, lstat } from "node:fs/promises";

export type RuntimeUpdateSource =
  | { runner: "docker"; image: string }
  | { runner: "process"; bin: string };

// Only an explicit registry and tag authorize a pull. A local build such as
// runtime-agent:dev must never be replaced by a Docker Hub image of that name.
function imageSource(image: string): "local" | "registry" | null {
  const colon = image.lastIndexOf(":");
  if (colon < 1 || image.includes("@") || image.startsWith("sha256:")) return null;
  if (!/^\w[\w.-]{0,127}$/.test(image.slice(colon + 1))) return null;
  const parts = image.slice(0, colon).split("/");
  const host = parts[0];
  const registry = parts.length > 1 && (host === "localhost" || /[.:]/.test(host));
  if (registry && !/^[a-z0-9][a-z0-9.-]*(?::\d+)?$/i.test(host)) return null;
  const path = registry ? parts.slice(1) : parts;
  if (!path.every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))) return null;
  return registry ? "registry" : "local";
}

export function canUpdateRuntimeImage(image: string): boolean {
  return imageSource(image) !== null;
}

function docker(args: string[], timeout = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout, killSignal: "SIGKILL", windowsHide: true }, (error, stdout) => {
      // Registry errors can contain private URLs or credential-helper diagnostics.
      if (error) reject(new Error("Docker could not check the runtime image for updates."));
      else resolve(stdout.trim());
    });
  });
}

export async function currentRuntimeRevision(source: RuntimeUpdateSource, containerId?: string): Promise<string> {
  if (source.runner === "process") {
    // Rust debug builds can be several GB. Watch the executable at the original
    // path without reading it all on every poll or following replacement links.
    const file = await lstat(source.bin, { bigint: true });
    if (!file.isFile() || !file.size) throw new Error("Runtime executable is unavailable.");
    await access(source.bin, constants.X_OK);
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
  }
  // The tag may have moved since launch. Get the baseline from the running
  // container itself, then compare it to immutable IDs resolved from the tag.
  const id = containerId !== undefined
    ? await docker(["container", "inspect", "--format", "{{.Image}}", "--", containerId])
    : await docker(["image", "inspect", "--format", "{{.Id}}", "--", source.image]);
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Docker did not return a runtime image ID.");
  return id;
}

export async function checkRuntimeUpdate(source: RuntimeUpdateSource, currentRevision: string): Promise<string | null> {
  if (source.runner === "docker") {
    const kind = imageSource(source.image);
    if (!kind) return null;
    if (kind === "registry") await docker(["pull", "--quiet", "--", source.image], 10 * 60_000);
  }
  const next = await currentRuntimeRevision(source);
  return next === currentRevision ? null : next;
}
