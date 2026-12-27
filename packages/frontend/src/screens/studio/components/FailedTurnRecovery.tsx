import { useRef, useState } from "react";
import { Button } from "../../../components/Button";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import { useProject } from "../../../projects/useProject";
import { controllerClient } from "../../../sdk/instafy";
import { WRITE_UNCONFIRMED_MESSAGE } from "../../../services/runtimeController/originErrors";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import type { FailedTurnBackup } from "../../../workspace/unsavedWorkSignals";
import { useUnsavedWork } from "../../../workspace/unsavedWorkStore";
import { formatFileCount, restoreSuccessCopy } from "./versioningCopy";

/**
 * A failed hosted turn can leave a confirmed workspace snapshot. History
 * hides rolling saves on live machines. Offer only the exact copy the
 * runtime confirmed, never the moving slot or a sync of the current folder.
 */
export function FailedTurnRecovery({ backup }: { backup: FailedTurnBackup }) {
  const { activeProjectId, projectCapabilitiesResolved, canWriteProject } = useProject();
  const { projectId, originId, mode, historyReady } = useActiveWorkspaceVersioning();
  const { issue } = useWorkspaceAvailability();
  const enabled = projectCapabilitiesResolved && canWriteProject && !issue && historyReady &&
    mode === "stateless" && projectId === backup.projectId && activeProjectId === projectId;
  const { entries, status, loading, refresh } = useUnsavedWork({ projectId, originId, enabled });
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const saving = useRef(false);
  if (!enabled || !projectId || !originId) return null;
  // A prior successful save or a later job can remove or replace the
  // snapshot. Stale list answers can never authorize a different revision.
  const entry = entries.find((item) => item.rollingSave && item.kind === "unsaved" &&
    item.origin === backup.originId && item.rev === backup.rev && !item.restoredRev && item.paths.length > 0);

  // The origin lists at most 200 names. Saving applies the full snapshot.
  const capped = entry && entry.paths.length >= 200;
  const save = async () => {
    if (!entry || !review || saving.current || loading || status !== "ok") return;
    saving.current = true;
    setBusy(true);
    setReview(false);
    try {
      const result = await controllerClient.workspace.git.restoreRecovery({
        projectId, originId, ref: entry.ref, rev: entry.rev,
      });
      if (result?.ok && result.committed !== null && result.originId === originId) {
        setNotice(restoreSuccessCopy({
          committed: result.committed,
          notRestored: result.notRestored,
          reasons: result.notRestoredReasons,
          entryPaths: capped ? null : entry.paths,
        }));
        if (result.committed) {
          window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
            detail: { projectId, kind: "workspace.commit", data: { rev: result.rev } },
          }));
        }
      } else if (result && !result.ok && result.error.code === "recovery_ref_moved") {
        setNotice("This copy changed. Nothing was restored.");
      } else if (result && !result.ok && ["head_moved", "restore_conflict"].includes(result.error.code ?? "")) {
        setNotice("The saved version changed. Nothing was restored.");
      } else {
        setNotice(WRITE_UNCONFIRMED_MESSAGE);
      }
    } catch {
      setNotice(WRITE_UNCONFIRMED_MESSAGE);
    } finally {
      await refresh({ force: true });
      saving.current = false;
      setBusy(false);
    }
  };

  if (!entry && !notice && status !== "error" && !review) return null;
  return (
    <div className="text-sm" data-testid="failed-turn-recovery">
      <span role="status">{notice ?? (review && !entry ? "This copy is no longer available." : "")}</span>
      {status === "error" ? (
        <Button size="sm" variant="text" isPending={loading} onPress={() => void refresh({ force: true })}>
          Check for unsaved work
        </Button>
      ) : entry && status === "ok" ? (
        <>
          <Button size="sm" variant="secondary" radius="xl" isPending={busy} onPress={() => setReview(true)}
            data-testid="failed-turn-review">
            Review {capped ? "200+" : entry.paths.length} unsaved {entry.paths.length === 1 ? "file" : "files"}
          </Button>
          <StudioConfirmDialog
            isOpen={review}
            title="Save this work as a version?"
            body={capped
              ? "Only the first 200 files are listed. Saving includes the entire workspace backup, including any earlier edits."
              : "This workspace backup may include earlier edits. Saving it won’t run the request again."}
            cancelLabel="Cancel"
            confirmLabel={capped ? "Save all files" : `Save ${formatFileCount(entry.paths.length)}`}
            confirmDisabled={loading || busy}
            onCancel={() => setReview(false)}
            onConfirm={() => void save()}
            testId="failed-turn-save"
          >
            <ul className="max-h-[36dvh] space-y-1 overflow-y-auto text-sm [overflow-wrap:anywhere]">
              {entry.paths.map((path) => <li key={path} dir="auto">{path}</li>)}
            </ul>
          </StudioConfirmDialog>
        </>
      ) : null}
    </div>
  );
}
