import { parseGlb } from "../../../ar/glb";
import { checkSize, modelFormat, readModel } from "../../../ar/modelFile";
import { controllerClient } from "../../../sdk/instafy";
import { gitBlobOid } from "../../../utils/gitBlobOid";
import { isArtifactPath } from "../../../workspace/artifactPath";
import { OBJECT_ID, pinnedOrigin, type FileHistoryScope } from "./fileVersionHistory";

export interface FileVersionModel {
  rev: string;
  blobOid: string;
  bytes: Uint8Array<ArrayBuffer>;
}

const READ_ERROR = "Couldn’t verify this model version. Refresh and try again.";

async function modelEntry(scope: FileHistoryScope, commit?: string, sync = false) {
  if (modelFormat(scope.path) !== "glb") throw new Error(READ_ERROR);
  const request = { ...pinnedOrigin(scope), path: scope.path, ...(commit ? { rev: commit } : {}) };
  const listing = await controllerClient.workspace.files.listAt(sync ? { ...request, syncMode: "blocking" } : request);
  if (!listing?.ok || listing.originId !== scope.originId || listing.entries.length !== 1) {
    throw new Error(READ_ERROR);
  }
  const { rev, originMode } = listing;
  const workingFile = !commit && (originMode === "desktop" || originMode === "efs");
  if ((commit && rev !== commit) || (rev === null ? !workingFile : !OBJECT_ID.test(rev))) {
    throw new Error(READ_ERROR);
  }
  const { path, kind, size, blobOid } = listing.entries[0];
  if (path !== scope.path || kind !== "file" || size == null || !Number.isSafeInteger(size) || size <= 0 ||
      (blobOid == null ? !workingFile : !OBJECT_ID.test(blobOid))) {
    throw new Error(READ_ERROR);
  }
  checkSize(size);
  return { request, rev, size, blobOid };
}

// Keep the signed URL local to the download. Never forward a fetch error
// that could include it to the viewer, chat or persistent state.
async function downloadModel(
  { request, size }: Awaited<ReturnType<typeof modelEntry>>,
  signal: AbortSignal,
) {
  try {
    signal.throwIfAborted();
    const url = await controllerClient.workspace.files.getRawUrl(request);
    signal.throwIfAborted();
    if (!url) throw new Error();
    const bytes = await readModel(url, signal);
    if (bytes.length !== size) throw new Error();
    const blobOid = await gitBlobOid(bytes);
    signal.throwIfAborted();
    if (!blobOid) throw new Error();
    return { bytes, blobOid };
  } catch {
    signal.throwIfAborted();
    throw new Error(READ_ERROR);
  }
}

export async function readModelVersion(
  scope: FileHistoryScope,
  commit: string,
  signal: AbortSignal,
): Promise<FileVersionModel> {
  signal.throwIfAborted();
  if (!OBJECT_ID.test(commit)) throw new Error(READ_ERROR);
  const entry = await modelEntry(scope, commit);
  return checkedModel(commit, entry, await downloadModel(entry, signal));
}

function checkedModel(
  commit: string,
  entry: Awaited<ReturnType<typeof modelEntry>>,
  { bytes, blobOid }: Awaited<ReturnType<typeof downloadModel>>,
): FileVersionModel {
  if (blobOid !== entry.blobOid || bytes.length !== entry.size) throw new Error(READ_ERROR);
  try {
    parseGlb(bytes);
  } catch {
    throw new Error("Choose a self-contained, static GLB model.");
  }
  return { rev: commit, bytes, blobOid };
}

async function currentModel(scope: FileHistoryScope, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const entry = await modelEntry(scope, undefined, !!signal);
  signal?.throwIfAborted();
  // Desktop omits blob IDs on working files over 2 MiB. Hash a bounded
  // read of the live file and still require the same ID at restore time.
  const identity = entry.blobOid ? { blobOid: entry.blobOid } :
    await downloadModel(entry, signal ?? new AbortController().signal);
  return { identity, rev: entry.rev, size: entry.size };
}

export async function readCurrentModelIdentity(scope: FileHistoryScope, signal?: AbortSignal) {
  const { identity, rev } = await currentModel(scope, signal);
  return { blobOid: identity.blobOid, rev };
}

async function savedModelEntry(scope: FileHistoryScope, signal: AbortSignal, rendered?: string) {
  const { identity, rev, size } = await currentModel(scope, signal);
  signal.throwIfAborted();
  if (rendered !== undefined && identity.blobOid !== rendered) throw new Error(READ_ERROR);
  let revision = rev;
  if (!revision) {
    // Another version read can briefly hold the checkout lock. Retry only
    // a busy history lookup, keeping the originally observed file identity.
    const request = { ...pinnedOrigin(scope), skip: 0, limit: 1 };
    for (const delay of [0, 150, 300]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
      const history = await controllerClient.workspace.git.fetchHistory(request);
      signal.throwIfAborted();
      if (!history?.supported || history.error) throw new Error(READ_ERROR);
      if (history.busy) continue;
      revision = history.entries[0]?.commit;
      break;
    }
  }
  if (!revision || !OBJECT_ID.test(revision)) throw new Error(READ_ERROR);
  const saved = await modelEntry(scope, revision);
  signal.throwIfAborted();
  if (saved.blobOid !== identity.blobOid || saved.size !== size) throw new Error(READ_ERROR);
  return { revision, saved, identity };
}

/** Match both the live file and the saved revision to the bytes the viewer
 * hashed. A Desktop working file can differ from its latest commit. */
export async function verifiedModelRevision(scope: FileHistoryScope, rendered: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!OBJECT_ID.test(rendered)) throw new Error(READ_ERROR);
  return (await savedModelEntry(scope, signal, rendered)).revision;
}

/** Pin a second open model without activating its editor. Reuse a Desktop
 * working download only after matching it to the saved Git blob. */
export async function readSavedModelSnapshot(scope: FileHistoryScope, signal: AbortSignal): Promise<FileVersionModel> {
  signal.throwIfAborted();
  if (!isArtifactPath(scope.path)) throw new Error(READ_ERROR);
  const { revision, saved, identity } = await savedModelEntry(scope, signal);
  signal.throwIfAborted();
  return checkedModel(revision, saved, "bytes" in identity ? identity : await downloadModel(saved, signal));
}
