import { controllerClient } from "../../../sdk/instafy";
import type { CodeFile, CodeWorkspace } from "../../../types";
import { OBJECT_ID, pinnedOrigin, type FileHistoryScope } from "./fileVersionHistory";
import { filesOwnRevisions, isFileBufferDirty } from "./filesVersioning";
import type { FileVersionMap } from "./mapVersionHistory";
import { isMapConfigPath, localLayerPath } from "./mapVersionPaths";

const CHANGED = "The map has changed. Reopen history to compare it again.";
const UNCONFIRMED = "Couldn’t confirm the restore. Check Map history before trying again.";

// Keep the site's behavior, layer bindings and presentation settings fixed.
// The reader has already verified the config structure and local references.
// A new layer path could otherwise overwrite a file used by a different map.
function settings(map: FileVersionMap): string {
  const config = JSON.parse(map.files[0].text.replace(/^\uFEFF/, ""));
  delete config.title;
  delete config.notes;
  for (const layer of config.layers) {
    if (typeof layer.data !== "string") delete layer.data;
  }
  return JSON.stringify(config);
}

export function mapRestoreProblem(
  scope: FileHistoryScope, base: FileVersionMap, selected: FileVersionMap, buffers: readonly CodeFile[],
): string | null {
  if (!isMapConfigPath(scope.path) || !OBJECT_ID.test(base.rev) || !OBJECT_ID.test(selected.rev) ||
      base.files[0]?.path !== scope.path || selected.files[0]?.path !== scope.path) return CHANGED;
  const root = scope.path.slice(0, -"map.config.json".length);
  for (const map of [base, selected]) {
    if (map.files.some((file, i) => file.rev !== map.rev || !OBJECT_ID.test(file.blobOid) ||
        (i > 0 && (!file.path.startsWith(root) || !localLayerPath(file.path.slice(root.length)))))) return CHANGED;
  }
  if (base.warnings.length || selected.warnings.length) return "Only fully readable maps can be restored.";
  try {
    if (settings(base) !== settings(selected) || base.files.length !== selected.files.length ||
        selected.files.some((file, i) => file.path !== base.files[i].path)) {
      return "Layer sources or map settings differ. You can compare these versions here.";
    }
  } catch {
    return CHANGED;
  }
  for (const buffer of buffers) {
    const original = base.files.find(file => file.path === buffer.path);
    if (!original) continue;
    if (isFileBufferDirty(buffer)) return "Save your edits to " + buffer.path + " before restoring this map.";
    if (buffer.originId !== scope.originId || buffer.blobOid !== original.blobOid) {
      return "Reopen " + buffer.path + " in Files to load its latest contents before restoring this map.";
    }
  }
  if (selected.files.every((file, i) => file.blobOid === base.files[i].blobOid)) {
    return "This version already matches the saved map.";
  }
  return null;
}

export async function restoreMap(
  scope: FileHistoryScope, base: FileVersionMap, selected: FileVersionMap, buffers: readonly CodeFile[],
  onRestored: (base: FileVersionMap, selected: FileVersionMap, rev: string) => void,
): Promise<string | null> {
  const problem = mapRestoreProblem(scope, base, selected, buffers);
  if (problem) return problem;
  const { projectId, originId } = pinnedOrigin(scope);
  const changed = selected.files.filter((file, i) => file.blobOid !== base.files[i].blobOid);
  // One hosted apply. Guard even the unchanged dependencies against races.
  const result = await controllerClient.workspace.save.changes({
    projectId, originId, baseRev: base.rev,
    expected: Object.fromEntries(base.files.map(file => [file.path, file.blobOid])),
    files: changed.map(({ path, text }) => ({ path, content: text, encoding: "utf8" })),
    commitMessage: "Restore map " + scope.path.split("/")[1] + " from " + selected.rev.slice(0, 8),
  });
  if (!result.ok) return result.error.code === "head_moved" ? CHANGED : UNCONFIRMED;
  if (result.originId !== originId || result.via !== "apply" || result.committed !== true ||
      !result.rev || !OBJECT_ID.test(result.rev) || result.conflicted.length || result.rejected.length ||
      changed.some(file => !result.saved.includes(file.path))) return UNCONFIRMED;
  const modified = new Date().toISOString();
  filesOwnRevisions().recordCommit({
    projectId, originId, parentRev: result.baseRev, rev: result.rev, deletes: [],
    writes: changed.map(({ path, text, blobOid }) => ({
      path, blobOid, modified, size: new TextEncoder().encode(text).length,
    })),
  });
  onRestored(base, selected, result.rev);
  return null;
}

export function applyRestoredMap(originId: string, base: FileVersionMap, selected: FileVersionMap, rev: string) {
  const modifiedAt = new Date().toISOString();
  return (workspace: CodeWorkspace): CodeWorkspace => {
    let matched = false;
    const files = workspace.files.map(file => {
      // A late save, origin switch or keystroke must win over the response.
      if (file.originId !== originId || isFileBufferDirty(file)) return file;
      const i = base.files.findIndex(original => original.path === file.path && original.blobOid === file.blobOid);
      if (i < 0 || selected.files[i].blobOid === file.blobOid) return file;
      matched = true;
      const { text, blobOid } = selected.files[i];
      return {
        ...file, generated: text, modified: text, baseRev: rev, blobOid, modifiedAt,
        size: new TextEncoder().encode(text).length,
      };
    });
    return matched ? { ...workspace, files, lastAppliedAt: modifiedAt } : workspace;
  };
}
