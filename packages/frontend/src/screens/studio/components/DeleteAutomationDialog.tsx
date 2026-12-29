import { useEffect, useState } from "react";
import { Checkbox } from "../../../components/Checkbox";
import { Text } from "../../../components/Text";
import { StudioConfirmDialog } from "../../../components/aria/StudioConfirmDialog";
import type { ControllerAutomation } from "../../../sdk/instafy";
import { useAutomationRuns } from "./AutomationRunStatus";
import { getAutomationUnfinishedJobs } from "./automationRunPresentation";

/** How long Delete waits to learn whether a run is at work, and after how long it says why. */
const RUN_CHECK_LIMIT_MS = 5_000;
const RUN_CHECK_NOTICE_MS = 1_000;

/**
 * Deleting an automation ends its schedule, while a run it already started goes
 * on. So while one works, this offers to stop it too, by its exact job: what
 * the person asked in the thread themselves goes on either way. When it can't
 * learn whether one works, it says so and deletes all the same.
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
  const { runs, reading, upToDate } = useAutomationRuns();
  const jobIds = automation ? getAutomationUnfinishedJobs(automation, runs) : [];
  const several = jobIds.length > 1;
  const automationId = automation?.id ?? null;
  const [waitedMs, setWaitedMs] = useState(0);
  useEffect(() => {
    setWaitedMs(0);
    if (!automationId || !reading) return undefined;
    const timers = [RUN_CHECK_NOTICE_MS, RUN_CHECK_LIMIT_MS].map((ms) => setTimeout(() => setWaitedMs(ms), ms));
    return () => timers.forEach(clearTimeout);
  }, [automationId, reading]);
  const draft = automation?.scheduleKind === "event";
  const waiting = !draft && reading && waitedMs < RUN_CHECK_LIMIT_MS;
  const note = waiting
    ? waitedMs > 0 ? "Checking for a run in progress…" : null
    : automation?.lastRunAt && !upToDate
      ? "Couldn't check whether a run is in progress. One that works now finishes in its thread."
      : null;

  return (
    <StudioConfirmDialog
      isOpen={automation !== null}
      title={draft ? "Delete draft?" : "Delete automation?"}
      detail={automation?.name ?? null}
      body={draft ? "This removes the saved instructions." : "It won't run again. Its thread and results stay."}
      cancelLabel="Cancel"
      confirmLabel="Delete"
      destructive
      confirmDisabled={waiting}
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
      ) : note ? <Text tone="muted" data-testid="automation-delete-run-check">{note}</Text> : null}
    </StudioConfirmDialog>
  );
}
