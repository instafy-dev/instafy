import { Suspense, useMemo } from "react";
import { getModelActions } from "../../../features/modelActionRegistry";
import type { SavedModelActionProps } from "../../../features/frontendFeatureModule";
import type { ModelEditorState } from "../../../ar/ARWorkspace";
import { readModelVersion, verifiedModelRevision, type FileVersionModel } from "./modelVersionHistory";
import { OBJECT_ID } from "./fileVersionHistory";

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
    editor.dirty ? "Save and open a copy, or reset the view and clear the note to use the saved model." :
    editor.busy ? "Wait for the current model operation to finish." : null;
  const input = useMemo<SavedModelActionProps>(() => {
    const scope = { projectId, originId, path };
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
  }, [projectId, originId, path, live, revision, blobOid, blockedReason]);
  return <>{getModelActions().map(({ id, Action }) => (
    <Suspense key={JSON.stringify([id, projectId, originId, path, revision])} fallback={null}>
      <Action {...input} />
    </Suspense>
  ))}</>;
}
