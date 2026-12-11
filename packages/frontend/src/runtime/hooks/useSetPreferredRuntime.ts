import { useCallback, type MutableRefObject } from "react";
import { controllerClient } from "../../sdk/instafy";
import type { ShowStatusFn } from "./types";

interface UseSetPreferredRuntimeOptions {
  enabled: boolean;
  projectId: string | null;
  refreshRuntimeStatuses: () => Promise<void>;
  showStatus: ShowStatusFn;
  /** Set while this page itself asks for the selection to end. */
  preferenceClearRequestedRef: MutableRefObject<boolean>;
}

/**
 * Picks the space's machine, or with null leaves the choice to the controller.
 * A pick that the controller refuses changes nothing: the machine selected
 * before stays, and the list is read again, as it can be out of date.
 */
export function useSetPreferredRuntime({
  enabled,
  projectId,
  refreshRuntimeStatuses,
  showStatus,
  preferenceClearRequestedRef,
}: UseSetPreferredRuntimeOptions): (runtimeId: string | null) => Promise<boolean> {
  return useCallback(
    async (runtimeId: string | null) => {
      if (!enabled || !projectId) {
        return false;
      }
      const clearing = runtimeId === null;
      if (clearing) {
        preferenceClearRequestedRef.current = true;
      }
      const result = await controllerClient.runtimes.setPreference({ projectId, runtimeId }).catch(() => null);
      if (!result) {
        if (clearing) {
          preferenceClearRequestedRef.current = false;
          showStatus("Couldn't change the selected machine.", "error", 4000);
        } else {
          showStatus("Couldn't select that machine. Your selection hasn't changed.", "warning", 4000);
          await refreshRuntimeStatuses();
        }
        return false;
      }
      await refreshRuntimeStatuses();
      return true;
    },
    [enabled, preferenceClearRequestedRef, projectId, refreshRuntimeStatuses, showStatus],
  );
}
