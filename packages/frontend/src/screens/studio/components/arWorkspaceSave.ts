import { checkSize, type ModelFormat } from "../../../ar/modelFile";
import { controllerClient } from "../../../sdk/instafy";
import { isVersionedFilesMode, type FilesVersioning } from "./filesVersioning";

interface SaveTarget {
  projectId: string;
  runtimeId: string | null;
  versioning: FilesVersioning;
  directory: string;
  photoScan?: boolean;
}

export async function saveARCopy(
  { projectId, runtimeId, versioning, directory, photoScan }: SaveTarget,
  format: ModelFormat | "json",
  bytes: Uint8Array,
) {
  checkSize(bytes.length);
  if (directory && directory.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\"))) {
    throw new Error("Invalid destination.");
  }
  const name = photoScan && format === "glb" ? `scan-${crypto.randomUUID().slice(0, 8)}.glb` : `ar-${crypto.randomUUID()}.${format}`;
  const path = directory ? `${directory}/${name}` : name;
  const change = {
    projectId,
    files: [{ path, bytes, encoding: "binary" as const }],
    expected: { [path]: null },
  };
  if (isVersionedFilesMode(versioning)) {
    const result = await controllerClient.workspace.save.changes({ ...change, originId: versioning.originId });
    if (!result.ok && result.applied && versioning.mode === "desktop") return { localPath: path };
    if (!result.ok || !result.saved.includes(path)) throw new Error("Could not save version.");
  } else {
    // Stay in the active runtime's draft. Do not publish unrelated edits.
    const result = await controllerClient.workspace.origin.applyChanges({ ...change, runtimeId, preferRuntime: runtimeId });
    if (!result.ok) throw new Error("Could not save draft.");
  }
  return path;
}
