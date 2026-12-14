import { controllerClient, type WorkspaceGitHistoryEntry } from "../../../sdk/instafy";
import { decodeBase64, normalizeWorkspaceRelativePath } from "../../../services/runtimeController/workspaceUtils";
import { gitBlobOid } from "../../../utils/gitBlobOid";
import { isMapConfigPath, localLayerPath, referencesLayer } from "./mapVersionPaths";

export interface FileHistoryScope {
  projectId: string;
  originId: string;
  path: string;
  kind?: "map";
}

export type FileVersion = Pick<WorkspaceGitHistoryEntry, "commit" | "shortCommit" | "committedAt" | "subject">;

export interface FileHistoryPage {
  versions: FileVersion[];
  nextSkip: number | null;
}

export interface FileVersionText {
  text: string;
  rev: string;
  blobOid: string;
}

const PAGE_SIZE = 8;
const MAX_TEXT_BYTES = 1024 * 1024;
export const OBJECT_ID = /^[a-f0-9]{40}$/;
const LOAD_ERROR = "Couldn’t load this file’s history. Try again.";
const READ_ERROR = "Couldn’t verify this saved version. Refresh and try again.";

export function pinnedOrigin({ projectId, originId, path }: FileHistoryScope) {
  if (!projectId.trim() || !originId.trim() || !path || path.includes("\0") || path !== normalizeWorkspaceRelativePath(path)) {
    throw new Error(LOAD_ERROR);
  }
  return { projectId, originId, routing: "default" as const };
}

/**
 * History pages cover the whole space. Review only one small page per
 * request, serially since a Desktop origin locks the checkout during review.
 * Even a page with no changes to this file can have an older page.
 */
export async function listFileVersions(
  scope: FileHistoryScope,
  skip = 0,
  signal?: AbortSignal,
): Promise<FileHistoryPage> {
  const origin = pinnedOrigin(scope);
  if (scope.kind === "map" && !isMapConfigPath(scope.path)) throw new Error(LOAD_ERROR);
  const mapRoot = scope.kind === "map" ? scope.path.slice(0, -"map.config.json".length) : null;
  // Let a replaced effect (including Strict Mode's first mount) cancel
  // before its request can take the checkout lock from the active viewer.
  await Promise.resolve();
  signal?.throwIfAborted();
  const history = await controllerClient.workspace.git.fetchHistory({ ...origin, skip, limit: PAGE_SIZE });
  if (!history?.supported || history.busy || history.error) {
    throw new Error(LOAD_ERROR);
  }

  const versions: FileVersion[] = [];
  const page = history.entries.slice(0, PAGE_SIZE);
  for (const { commit, shortCommit, committedAt, subject } of page) {
    signal?.throwIfAborted();
    if (!OBJECT_ID.test(commit)) throw new Error(LOAD_ERROR);
    const review = await controllerClient.workspace.git.fetchHistoryReview({ ...origin, commit });
    if (!review?.supported || review.busy || review.error || review.commit !== commit) {
      throw new Error(LOAD_ERROR);
    }
    const direct = review.entries.find(entry => entry.path === scope.path);
    let include = !!direct && direct.code !== "D";
    if (!direct && mapRoot) {
      // Check the config at this commit only if a potential layer changed.
      // A rename's review path is the destination. Never follow it outside this map.
      const candidates = new Set<string>();
      for (const entry of review.entries) {
        if (entry.code === "D" || !entry.path.startsWith(mapRoot)) continue;
        const relative = entry.path.slice(mapRoot.length);
        if (localLayerPath(relative) === relative) candidates.add(relative);
      }
      if (candidates.size) {
        signal?.throwIfAborted();
        const config = await readVersionIfPresent(scope, commit);
        include = !!config && referencesLayer(config.text, candidates);
      }
    }
    if (include) {
      versions.push({ commit, shortCommit, committedAt, subject });
    }
  }
  signal?.throwIfAborted();
  const hasMore = history.hasMore || history.entries.length > page.length;
  return { versions, nextSkip: hasMore && page.length ? skip + page.length : null };
}

export async function readFileVersion(scope: FileHistoryScope, commit: string): Promise<FileVersionText> {
  const file = await readVersionIfPresent(scope, commit);
  if (!file) throw new Error(READ_ERROR);
  return file;
}

async function readVersionIfPresent(scope: FileHistoryScope, commit: string): Promise<FileVersionText | null> {
  const origin = pinnedOrigin(scope);
  if (!OBJECT_ID.test(commit)) throw new Error(READ_ERROR);
  const read = await controllerClient.workspace.files.readAt({ ...origin, path: scope.path, rev: commit });
  if (read && !read.ok && read.notFound && read.error.code === "not_found") return null;
  if (!read?.ok) throw new Error(READ_ERROR);
  const file = read.file;
  if (file.originId !== scope.originId || file.rev !== commit || file.path !== scope.path ||
      !file.blobOid || !OBJECT_ID.test(file.blobOid) || file.encoding !== "base64") {
    throw new Error(READ_ERROR);
  }
  if (file.size > MAX_TEXT_BYTES || file.contentBase64.length > 4 * Math.ceil(MAX_TEXT_BYTES / 3)) {
    throw new Error("This version is too large to compare. Choose a document up to 1 MB.");
  }

  // The viewer's contentText can drop a byte-order mark or replace invalid
  // UTF-8. A future save must reproduce the selected bytes exactly.
  const bytes = decodeBase64(file.contentBase64);
  if (bytes.length !== file.size || await gitBlobOid(bytes) !== file.blobOid) {
    throw new Error(READ_ERROR);
  }
  const textError = "This version isn’t a UTF-8 text document.";
  if (!file.isText || bytes.includes(0)) throw new Error(textError);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, blobOid: file.blobOid, rev: commit };
  } catch {
    throw new Error(textError);
  }
}
