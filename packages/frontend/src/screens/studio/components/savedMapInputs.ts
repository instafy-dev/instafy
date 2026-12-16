import { controllerClient } from "../../../sdk/instafy";
import { isRecord } from "../../../utils/isRecord";
import { OBJECT_ID, pinnedOrigin, readFileVersion, type FileHistoryScope } from "./fileVersionHistory";
import { isMapConfigPath, localLayerPath } from "./mapVersionPaths";

export async function latestMapRevision(scope: FileHistoryScope, syncMode?: "blocking") {
  const listing = await controllerClient.workspace.files.listAt({
    ...pinnedOrigin(scope), path: scope.path, ...(syncMode && { syncMode }),
  });
  if (!listing?.ok || listing.originId !== scope.originId || !listing.rev || !OBJECT_ID.test(listing.rev) ||
      listing.entries.length !== 1) return null;
  const entry = listing.entries[0];
  return entry.kind === "file" && entry.path === scope.path ? { rev: listing.rev, blobOid: entry.blobOid } : null;
}

/** Compare two saved snapshots, even when one event covers several commits.
 * A listing per data directory avoids downloading GeoJSON on unrelated saves. */
export async function savedMapInputs(scope: FileHistoryScope, rev: string, signal: AbortSignal) {
  const invalid = "Couldn’t verify this map’s saved files.";
  if (!isMapConfigPath(scope.path) || !OBJECT_ID.test(rev)) throw new Error(invalid);
  signal.throwIfAborted();
  const file = await readFileVersion(scope, rev);
  signal.throwIfAborted();
  const config: unknown = JSON.parse(file.text.replace(/^\uFEFF/, ""));
  if (!isRecord(config) || (config.version !== 1 && config.version !== 2) || !Array.isArray(config.layers) ||
      config.layers.length > 24) throw new Error(invalid);
  const root = scope.path.slice(0, -"map.config.json".length);
  const folders = new Map<string, Set<string>>();
  for (const layer of config.layers) {
    if (!isRecord(layer) || typeof layer.data !== "string") continue;
    const relative = localLayerPath(layer.data);
    if (!relative) continue;
    const path = root + relative;
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (!folders.has(folder)) folders.set(folder, new Set());
    folders.get(folder)!.add(path);
  }

  const blobs = [file.blobOid];
  for (const [path, paths] of folders) {
    const listing = await controllerClient.workspace.files.listAt({ ...pinnedOrigin(scope), rev, path });
    signal.throwIfAborted();
    if (!listing?.ok || listing.rev !== rev || listing.originId !== scope.originId) throw new Error(invalid);
    for (const expected of paths) {
      const entry = listing.entries.find(item => item.path === expected);
      if (entry?.kind !== "file" || !entry.blobOid || !OBJECT_ID.test(entry.blobOid)) throw new Error(invalid);
      blobs.push(entry.blobOid);
    }
  }
  return blobs.join(":");
}
