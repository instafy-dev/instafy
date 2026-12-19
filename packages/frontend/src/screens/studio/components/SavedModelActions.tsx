import { useCallback, useMemo } from "react";
import { LazyBoundary } from "../../../components/LazyBoundary";
import { getModelActions } from "../../../features/modelActionRegistry";
import type { SavedModelActionProps } from "../../../features/frontendFeatureModule";
import type { ModelEditorState } from "../../../ar/ARWorkspace";
import { modelFormat } from "../../../ar/modelFile";
import { isArtifactPath } from "../../../workspace/artifactPath";
import { readCurrentModelIdentity, readModelVersion, verifiedModelRevision, type FileVersionModel } from "./modelVersionHistory";
import { OBJECT_ID, type FileHistoryScope } from "./fileVersionHistory";

interface Props {
  projectId: string;
  originId: string;
  path: string;
  editor: ModelEditorState;
  unavailable: boolean;
  changed: boolean;
  selected?: Pick<FileVersionModel, "rev" | "blobOid">;
}

/** Give tools a fresh, verified file, never the temporary viewer URL or editor notes.
 * History pins the left comparison while still watching the live file for changes. */
export function SavedModelActions({ projectId, originId, path, editor, unavailable, changed, selected }: Props) {
  const revision = selected?.rev;
  const live = editor.blobOid;
  const blobOid = selected?.blobOid ?? live;
  const blockedReason = unavailable ? "This space is unavailable or read-only." :
    changed ? "The model changed. Reopen the saved version." :
    editor.dirty ? "Save and open a copy, or clear your note in More model options to use the saved model." :
    editor.busy ? "Wait for the current model operation to finish." : null;
  const input = useMemo(() =>
    savedModel({ projectId, originId, path }, live, blockedReason, revision, blobOid),
    [projectId, originId, path, live, revision, blobOid, blockedReason]);
  // One missing bundle can affect several actions. Show a single status and
  // keep every working action mounted alongside the editor.
  const unavailableTool = <span role="status" data-model-tool-error
    className="text-xs text-slate-500 dark:text-slate-400 [&~[data-model-tool-error]]:hidden">Tool unavailable</span>;
  return <>{getModelActions().map(({ id, Action }) => (
    <LazyBoundary key={JSON.stringify([id, projectId, originId, path, revision])} error={unavailableTool}>
      <Action {...input} />
    </LazyBoundary>
  ))}</>;
}

function savedModel(
  scope: FileHistoryScope, live: string, blockedReason: string | null, revision?: string, blobOid = live,
): SavedModelActionProps {
  async function verifySaved(signal: AbortSignal) {
    if (blockedReason) throw new Error(blockedReason);
    const current = await verifiedModelRevision(scope, live, signal);
    signal.throwIfAborted();
    return revision ?? current;
  }
  async function readSaved(signal: AbortSignal) {
    const expected = await verifySaved(signal);
    const file = await readModelVersion(scope, expected, signal);
    signal.throwIfAborted();
    if (file.rev !== expected || file.blobOid !== blobOid) throw new Error("The selected model changed.");
    return { bytes: file.bytes, revision: expected };
  }
  async function readVersion(commit: string, signal: AbortSignal) {
    if (!OBJECT_ID.test(commit) || (revision && commit !== revision)) throw new Error("Choose this version in History.");
    await verifySaved(signal);
    const file = await readModelVersion(scope, commit, signal);
    signal.throwIfAborted();
    if (file.rev !== commit || (revision && file.blobOid !== blobOid)) throw new Error("The selected model changed.");
    return { bytes: file.bytes, revision: commit };
  }
  return {
    ...scope, blobOid, blockedReason, verifySaved, readSaved,
    history: { liveBlobOid: live, selectedRevision: revision, read: readVersion },
  };
}

export interface ModelTabs {
  conversationId: string;
  files: readonly { path: string }[];
  dirtyFiles: ReadonlySet<string>;
}

export function savedModelPaths(files: ModelTabs["files"], dirtyFiles: ModelTabs["dirtyFiles"]) {
  return files.map(file => file.path).filter(path =>
    isArtifactPath(path) && modelFormat(path) === "glb" && !dirtyFiles.has(path));
}

/** Resolve one open file with the same scope as the live viewer. Reading a
 * different tab must never switch tabs, remount its editor or retarget chat. */
export function ModelLinkReceivers({ tabs, projectId, originId, activePath, activeBlob }: {
  tabs: ModelTabs;
  projectId: string;
  originId: string;
  activePath: string | null;
  activeBlob: string | null;
}) {
  const { conversationId, files, dirtyFiles } = tabs;
  const paths = useMemo(() => savedModelPaths(files, dirtyFiles).filter(path =>
    path !== activePath || !!activeBlob), [files, dirtyFiles, activePath, activeBlob]);
  const resolve = useCallback(async (path: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!paths.includes(path)) throw new Error("Open this saved model first.");
    const scope = { projectId, originId, path };
    // Never use the inactive lookup to skip a pending or dirty live editor.
    const live = path === activePath ? activeBlob : (await readCurrentModelIdentity(scope, signal)).blobOid;
    signal.throwIfAborted();
    if (!live) throw new Error("Wait for the selected model.");
    return savedModel(scope, live, null);
  }, [projectId, originId, paths, activePath, activeBlob]);

  if (!paths.length) return null;
  return <>{getModelActions().map(({ id, Receiver }) => Receiver && (
    <LazyBoundary key={id} error={null}>
      <Receiver {...{ projectId, originId, conversationId, paths, activePath, resolve }} />
    </LazyBoundary>
  ))}</>;
}
