import { useEffect, useMemo } from "react";
import { useViewerSignIns, type ViewerSignIns } from "../../../conversations/aiSignIns";
import { readControllerStampedTurnEngine, turnEngineTurnOwner } from "../../../conversations/runFailurePresentation";
import { registeredTurnEngines } from "../../../features/turnEngineRegistry";
import type { RunRecord } from "../../../types";

/** How old the viewer's sign-ins may be when they come back to the window before they are listed again. */
const MAX_AGE_ON_FOCUS_MS = 30_000;

/** A turn of the viewer's own that a turn engine runs, by the controller's stamps on its run. */
function isOwnTurnEngineRun(run: RunRecord, currentUserId: string | null): boolean {
  return (
    readControllerStampedTurnEngine(run.metadata) !== null &&
    turnEngineTurnOwner({ runMetadata: run.metadata }, { currentUserId })?.isViewer === true
  );
}

/**
 * The viewer's own sign-ins while a turn of theirs that a turn engine runs
 * waits in the chat, null otherwise. Its engine words the wait by them too
 * (docs/Local-Engine-Turns.md 5.3): only the controller knows on every
 * computer that one is at its plan's limit.
 *
 * They are listed when a turn starts to wait, again when another turn of
 * theirs ends, in any chat, since that is what reaches a limit, and again when
 * they come back to the window, as after using another computer. Nothing is
 * listed for anyone without such a turn.
 */
export function useWaitingTurnSignIns({ activeRuns, runs, currentUserId }: {
  /** The turns the chat's typing row speaks for. */
  activeRuns: readonly RunRecord[];
  /** Every run the page has. */
  runs: Readonly<Record<string, RunRecord>> | null | undefined;
  currentUserId: string | null;
}): ViewerSignIns | null {
  const waiting = useMemo(
    () =>
      activeRuns
        .filter((run) => run.status === "queued" && isOwnTurnEngineRun(run, currentUserId))
        .map((run) => run.id)
        .sort()
        .join(" "),
    [activeRuns, currentUserId],
  );
  const ended = useMemo(
    () =>
      waiting
        ? Object.values(runs ?? {})
            .filter((run) => (run.status === "failed" || run.status === "success") && isOwnTurnEngineRun(run, currentUserId))
            .map((run) => `${run.updatedAt ?? ""} ${run.id}`)
            .sort()
            .at(-1) ?? ""
        : "",
    [currentUserId, runs, waiting],
  );
  useEffect(() => {
    if (!waiting) {
      return undefined;
    }
    const list = (maxAgeMs: number) => {
      for (const engine of registeredTurnEngines()) {
        engine.signIns?.load(maxAgeMs);
      }
    };
    list(0);
    const onFocus = () => list(MAX_AGE_ON_FOCUS_MS);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ended, waiting]);
  return useViewerSignIns(waiting ? "all" : "off");
}
