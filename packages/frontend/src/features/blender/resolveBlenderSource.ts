import { controllerClient, type ControllerWorkspaceEntry } from "../../sdk/instafy";
import { OBJECT_ID, pinnedOrigin, readFileVersion } from "../../screens/studio/components/fileVersionHistory";
import { isRecord } from "../../utils/isRecord";
import { trio } from "./savedCopy";
import type { ArtifactChangeScope, FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";

const MIB = 1024 * 1024;
type Tree = Map<string, ControllerWorkspaceEntry>;

async function root(scope: ArtifactChangeScope, path: string, rev: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const origin = pinnedOrigin({ ...scope, path });
  const result = await controllerClient.workspace.files.listAt({ ...origin, path: "", rev });
  signal.throwIfAborted();
  if (!result?.ok || result.rev !== rev || result.originId !== scope.originId) return null;
  const tree = new Map(result.entries.map(entry => [entry.path, entry]));
  return tree.size === result.entries.length ? tree : null;
}

function saved(entry: ControllerWorkspaceEntry | undefined, limit: number) {
  return entry?.kind === "file" && entry.size != null && Number.isSafeInteger(entry.size) &&
    entry.size > 0 && entry.size <= limit && entry.blobOid && OBJECT_ID.test(entry.blobOid) ? entry : null;
}

function matches(value: unknown, entry: ControllerWorkspaceEntry) {
  return isRecord(value) && value.path === entry.path && value.blob === entry.blobOid && value.bytes === entry.size;
}

async function manifest(scope: ArtifactChangeScope, path: string, rev: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await readFileVersion({ ...scope, path }, rev);
  signal.throwIfAborted();
  const size = new TextEncoder().encode(file.text).length;
  if (size > 64 * 1024) return null;
  const meta: unknown = JSON.parse(file.text);
  return isRecord(meta) ? { blobOid: file.blobOid, size, meta } : null;
}

function scene(tree: Tree, paths: string[], file: Awaited<ReturnType<typeof manifest>>) {
  const glb = saved(tree.get(paths[0]), 12 * MIB);
  const blend = saved(tree.get(paths[1]), 16 * MIB);
  const record = saved(tree.get(paths[2]), 64 * 1024);
  if (!glb || !blend || !record || !file || file.blobOid !== record.blobOid || file.size !== record.size) return null;
  const { meta } = file;
  if (!matches(meta.glb, glb) || !matches(meta.blend, blend) ||
      !Array.isArray(meta.parts) || !meta.parts.length || meta.parts.length > 96) return null;

  const parts = new Map<string, number>();
  for (const part of meta.parts) {
    if (!isRecord(part) || typeof part.name !== "string" || !part.name || parts.has(part.name) ||
        typeof part.nodeIndex !== "number" || !Number.isSafeInteger(part.nodeIndex) || part.nodeIndex < 0) return null;
    parts.set(part.name, part.nodeIndex);
  }
  if (new Set(parts.values()).size !== parts.size) return null;
  return { parts, glb, selection: meta.selection };
}

// A scene record suggests a comparison, never authorization to open a live
// file or undo another path. Both model previews are read at these same pins.
export const resolveBlenderSource: NonNullable<FrontendArtifactChangeReviewContribution["findBeforePath"]> =
  async ({ projectId, originId, base, head, group, signal }) => {
    const scope = { projectId, originId, base, head };
    const paths = trio(group.primaryPath);
    if (!paths || !paths.every(path => group.paths.includes(path)) ||
        !OBJECT_ID.test(base) || !OBJECT_ID.test(head) || base === head) return null;
    try {
      // Original creations never need a listing of the project root.
      const descriptor = await manifest(scope, paths[2], head, signal);
      // An undo restores an older scene without deleting the intervening
      // versions. Compare against what was undone, not its grandparent.
      const meta = descriptor?.meta;
      const undo = meta?.undoOf !== undefined || meta?.undoOfRecordBlob !== undefined;
      const parentBlob = undo ? meta?.undoOf : meta?.parentBlob;
      const recordBlob = undo ? meta?.undoOfRecordBlob : meta?.parentRecordBlob;
      if (typeof parentBlob !== "string" || !OBJECT_ID.test(parentBlob)) return null;
      if ((undo || recordBlob !== undefined) &&
          (typeof recordBlob !== "string" || !OBJECT_ID.test(recordBlob))) return null;
      const after = await root(scope, group.primaryPath, head, signal);
      if (!after) return null;
      const copy = scene(after, paths, descriptor);
      if (!copy) return null;

      const before = await root(scope, group.primaryPath, base, signal);
      if (!before || paths.some(path => before.has(path))) return null;
      const sources = [...before.values()].filter(entry => {
        if (entry.kind !== "file" || !entry.path.endsWith(".blend") || entry.blobOid !== parentBlob) return false;
        // Identical scene bytes can appear in both an original and its
        // restored copy. Only a pinned sibling record distinguishes them.
        return !recordBlob || before.get(entry.path.slice(0, -6) + ".scene.json")?.blobOid === recordBlob;
      });
      if (sources.length !== 1) return null;
      const original = trio(sources[0].path.slice(0, -6) + ".glb");
      if (!original || original.some(path => before.get(path)?.blobOid !== after.get(path)?.blobOid)) return null;
      const parent = scene(before, original, await manifest(scope, original[2], base, signal));

      // Revisions can move, rotate or recolor parts. They retain each unique
      // name. A selected node additionally pins the source GLB and part index.
      if (!parent || parent.parts.size !== copy.parts.size) return null;
      for (const name of copy.parts.keys()) if (!parent.parts.has(name)) return null;
      const selected = copy.selection;
      if (selected !== undefined && (!isRecord(selected) || selected.blob !== parent.glb.blobOid ||
          typeof selected.name !== "string" || !parent.parts.has(selected.name) ||
          parent.parts.get(selected.name) !== selected.nodeIndex)) return null;
      return parent.glb.path;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  };
