import { Checkbox } from "../../../components/Checkbox";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import type { ControllerAutomation } from "../../../sdk/instafy";
import { useAutomationRuns } from "./AutomationRunStatus";
import { getAutomationUnfinishedJobs } from "./automationRunPresentation";

/**
 * Deleting an automation ends its schedule, while a run it already started goes
 * on. So while one works, this offers to stop it too, by its exact job: what
 * the person asked in the thread themselves goes on either way.
 */
export function DeleteAutomationDialog({
  automation,
  stopRun,
  onStopRunChange,
  onCancel,
  onConfirm,
}: {
  automation: ControllerAutomation | null;
  stopRun: boolean;
  onStopRunChange: (stopRun: boolean) => void;
  onCancel: () => void;
  /** The jobs to stop too: none when nothing runs, or the person lets it finish. */
  onConfirm: (automation: ControllerAutomation, jobIds: string[]) => void;
}) {
  const { runs, reading } = useAutomationRuns();
  const jobIds = automation ? getAutomationUnfinishedJobs(automation, runs) : [];
  const several = jobIds.length > 1;

  return (
    <StudioConfirmDialog
      isOpen={automation !== null}
      title="Delete automation?"
      detail={automation?.name ?? null}
      body="It won't run again. Its thread and results stay."
      cancelLabel="Cancel"
      confirmLabel="Delete"
      destructive
      // Until the runs are read, nobody knows whether there is one to stop.
      confirmDisabled={reading}
      onCancel={onCancel}
      onConfirm={() => { if (automation) onConfirm(automation, stopRun ? jobIds : []); }}
      testId="automation-delete-dialog"
    >
      {jobIds.length > 0 ? (
        <Checkbox
          isSelected={stopRun}
          onChange={onStopRunChange}
          label={several ? "Also stop the runs in progress" : "Also stop the run in progress"}
          description={several
            ? "Otherwise they finish, and their results appear in the thread."
            : "Otherwise it finishes, and its result appears in the thread."}
          data-testid="automation-delete-stop-run"
        />
      ) : null}
    </StudioConfirmDialog>
  );
}
