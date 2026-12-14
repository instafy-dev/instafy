import { parseGlb } from "../../../ar/glb";
import { checkSize, modelFormat, readModel } from "../../../ar/modelFile";
import { controllerClient } from "../../../sdk/instafy";
import { gitBlobOid } from "../../../utils/gitBlobOid";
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
  const { bytes, blobOid } = await downloadModel(entry, signal);
  if (blobOid !== entry.blobOid) throw new Error(READ_ERROR);
  try {
    parseGlb(bytes);
  } catch {
    throw new Error("Choose a self-contained, static GLB model.");
  }
  return { rev: commit, bytes, blobOid };
}

export async function readCurrentModelIdentity(scope: FileHistoryScope, signal?: AbortSignal) {
  const entry = await modelEntry(scope, undefined, !!signal);
  // Desktop omits blob IDs on working files over 2 MiB. Hash a bounded
  // read of the live file and still require the same ID at restore time.
  const blobOid = entry.blobOid ?? (await downloadModel(entry, signal ?? new AbortController().signal)).blobOid;
  return { blobOid, rev: entry.rev };
}

/** Match both the live file and the saved revision to the bytes the viewer
 * hashed. A Desktop working file can differ from its latest commit. */
export async function verifiedModelRevision(scope: FileHistoryScope, rendered: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!OBJECT_ID.test(rendered)) throw new Error(READ_ERROR);
  const current = await readCurrentModelIdentity(scope, signal);
  signal.throwIfAborted();
  if (current.blobOid !== rendered) throw new Error(READ_ERROR);
  let revision = current.rev;
  if (!revision) {
    const history = await controllerClient.workspace.git.fetchHistory({ ...pinnedOrigin(scope), skip: 0, limit: 1 });
    signal.throwIfAborted();
    if (!history?.supported || history.busy || history.error) throw new Error(READ_ERROR);
    revision = history.entries[0]?.commit;
  }
  if (!revision || !OBJECT_ID.test(revision)) throw new Error(READ_ERROR);
  const saved = await modelEntry(scope, revision);
  signal.throwIfAborted();
  if (saved.blobOid !== rendered) throw new Error(READ_ERROR);
  return revision;
}
