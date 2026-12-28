import { useEffect, useLayoutEffect, type Dispatch, type MutableRefObject } from "react";
import type { HostedRuntimeLimitErrorDetails } from "../hostedRuntimeLimitError";
import { markRestoredAwaitingIntent } from "../idlePauseRegistry";
import type { RuntimeAction, RuntimeStoreState } from "../runtimeStore";
import { isHostedRuntime } from "../utils/runtimeEntry";

interface UseHostedRuntimeProjectEffectsArgs {
  activeProjectId: string | null;
  /** The space's access is known: neither still looked up nor refused. */
  projectAccessResolved: boolean;
  projectReadyForRuntime: boolean;
  runtimeControllerEnabled: boolean;
  state: RuntimeStoreState;
  dispatch: Dispatch<RuntimeAction>;
  runtimeReady: boolean;
  preferredPromptDismissed: boolean;
  setPreferredPromptDismissed: (value: boolean) => void;
  shouldPromptCloudFallback: boolean;
  resolvedPreferredRuntimeId: string | null;
  preferredRuntimeEntry: { health: string } | null;
  refreshRuntimeStatuses: () => Promise<void>;
  setPreferredRuntime: (runtimeId: string | null) => Promise<boolean>;
  showStatus: (
    message: string,
    intent: "info" | "success" | "warning" | "error",
    durationMs?: number,
    options?: {
      actionLabel?: string;
      onAction?: () => void;
    },
  ) => void;
  previousPreferredRuntimeIdRef: MutableRefObject<string | null>;
  runtimeOfflineAlertRef: MutableRefObject<string | null>;
  autoEnsureHostedRef: MutableRefObject<boolean>;
  previousRuntimeProjectIdRef: MutableRefObject<string | null>;
  lastPreferredRuntimeIdRef: MutableRefObject<string | null>;
  preferenceClearRequestedRef: MutableRefObject<boolean>;
  latestReadyHostedRuntimeRef: MutableRefObject<{ projectId: string; runtimeId: string } | null>;
  pendingHostedRuntimeRecoveryRef: MutableRefObject<unknown>;
  setRuntimeEnsureError: (value: string | null) => void;
  setRuntimeEnsureLimit: (value: HostedRuntimeLimitErrorDetails | null) => void;
  setRuntimeStatusesResolved: (value: boolean) => void;
}

export function useHostedRuntimeProjectEffects({
  activeProjectId,
  projectAccessResolved,
  projectReadyForRuntime,
  runtimeControllerEnabled,
  state,
  dispatch,
  runtimeReady,
  preferredPromptDismissed,
  setPreferredPromptDismissed,
  shouldPromptCloudFallback,
  resolvedPreferredRuntimeId,
  preferredRuntimeEntry,
  refreshRuntimeStatuses,
  setPreferredRuntime,
  showStatus,
  previousPreferredRuntimeIdRef,
  runtimeOfflineAlertRef,
  autoEnsureHostedRef,
  previousRuntimeProjectIdRef,
  lastPreferredRuntimeIdRef,
  preferenceClearRequestedRef,
  latestReadyHostedRuntimeRef,
  pendingHostedRuntimeRecoveryRef,
  setRuntimeEnsureError,
  setRuntimeEnsureLimit,
  setRuntimeStatusesResolved,
}: UseHostedRuntimeProjectEffectsArgs) {
  useLayoutEffect(() => {
    const normalizedProjectId = activeProjectId ?? null;
    if (previousRuntimeProjectIdRef.current === normalizedProjectId) {
      return;
    }
    previousRuntimeProjectIdRef.current = normalizedProjectId;
    // Opening a space is not a request for its machine, however it was
    // opened: at startup, from the switcher, a link or a Machines deep link.
    // Wait for a send that needs the machine or an explicit Start.
    // This has to be the layout effect: a switch can commit the new space
    // while access still reads ready from the old one, and the auto-start
    // effects run in that same commit.
    markRestoredAwaitingIntent(normalizedProjectId);
    lastPreferredRuntimeIdRef.current = null;
    preferenceClearRequestedRef.current = false;
    dispatch({
      type: "setRuntimeStatuses",
      statuses: [],
      preferredRuntimeId: null,
    });
    dispatch({ type: "setSessionRuntime", runtimeId: null });
    setRuntimeStatusesResolved(false);
    autoEnsureHostedRef.current = false;
    latestReadyHostedRuntimeRef.current = null;
    pendingHostedRuntimeRecoveryRef.current = null;
    setRuntimeEnsureError(null);
    setRuntimeEnsureLimit(null);
  }, [
    activeProjectId,
    autoEnsureHostedRef,
    dispatch,
    lastPreferredRuntimeIdRef,
    latestReadyHostedRuntimeRef,
    pendingHostedRuntimeRecoveryRef,
    preferenceClearRequestedRef,
    previousRuntimeProjectIdRef,
    setRuntimeEnsureError,
    setRuntimeEnsureLimit,
    setRuntimeStatusesResolved,
  ]);

  useEffect(() => {
    const previous = previousPreferredRuntimeIdRef.current;
    if (state.preferredRuntimeId === previous) {
      return;
    }
    previousPreferredRuntimeIdRef.current = state.preferredRuntimeId;
    setPreferredPromptDismissed(false);
    dispatch({ type: "setSessionRuntime", runtimeId: null });
    if (state.preferredRuntimeId) {
      // Nobody asked for this machine yet: what the last request came to was
      // about the space's machine before it.
      setRuntimeEnsureError(null);
      setRuntimeEnsureLimit(null);
    }
  }, [
    dispatch,
    previousPreferredRuntimeIdRef,
    setPreferredPromptDismissed,
    setRuntimeEnsureError,
    setRuntimeEnsureLimit,
    state.preferredRuntimeId,
  ]);

  useEffect(() => {
    if (!state.sessionRuntimeId) {
      return;
    }
    const exists = state.runtimeStatuses.some(
      (entry) => entry.runtimeId === state.sessionRuntimeId,
    );
    if (!exists) {
      dispatch({ type: "setSessionRuntime", runtimeId: null });
    }
  }, [dispatch, state.runtimeStatuses, state.sessionRuntimeId]);

  useEffect(() => {
    if (!shouldPromptCloudFallback) {
      return;
    }
    if (!state.sessionRuntimeId) {
      return;
    }
    dispatch({ type: "setSessionRuntime", runtimeId: null });
  }, [dispatch, shouldPromptCloudFallback, state.sessionRuntimeId]);

  useEffect(() => {
    if (!preferredRuntimeEntry) {
      return;
    }
    if (preferredPromptDismissed && preferredRuntimeEntry.health !== "offline") {
      setPreferredPromptDismissed(false);
    }
  }, [preferredPromptDismissed, preferredRuntimeEntry, setPreferredPromptDismissed]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !projectReadyForRuntime || !activeProjectId) {
      dispatch({
        type: "setRuntimeStatuses",
        statuses: [],
        preferredRuntimeId: null,
      });
      // While the space's access is looked up, and with it whether this
      // person may start its machines (`runtimeControllerEnabled`), the list
      // is still to be read. Treating it as empty could start the space's
      // own machine as soon as access is known, even with another picked.
      setRuntimeStatusesResolved(runtimeControllerEnabled && projectAccessResolved);
      return;
    }
    setRuntimeStatusesResolved(false);
    void refreshRuntimeStatuses();
  }, [
    activeProjectId,
    dispatch,
    projectAccessResolved,
    projectReadyForRuntime,
    refreshRuntimeStatuses,
    runtimeControllerEnabled,
    setRuntimeStatusesResolved,
  ]);

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      runtimeOfflineAlertRef.current = null;
      return;
    }
    const preferredRuntimeId = resolvedPreferredRuntimeId;
    if (!preferredRuntimeId) {
      runtimeOfflineAlertRef.current = null;
      return;
    }
    const entry = state.runtimeStatuses.find(
      (runtime) => runtime.runtimeId === preferredRuntimeId,
    );
    if (!entry) {
      return;
    }
    // A hosted one that is off needs no answer: the next message starts it.
    // Nor does a computer nobody picked, which had only connected: it has a
    // new machine id with each start of the Desktop app, so the one it had is
    // off every time the app was closed.
    if (entry.health === "offline" && !isHostedRuntime(entry) && entry.isPickedByPerson !== false) {
      if (runtimeOfflineAlertRef.current !== preferredRuntimeId) {
        runtimeOfflineAlertRef.current = preferredRuntimeId;
        // Only someone who can change the space gets here (the policy passes
        // runtimeControllerEnabled with write access), so the offer is theirs.
        // It may also be offline when the space opens, so "is", not "went".
        showStatus(
          "The selected machine is offline. Use the best available one instead?",
          "warning",
          8000,
          {
            actionLabel: "Use best available",
            onAction: () => {
              void setPreferredRuntime(null);
            },
          },
        );
      }
    } else if (runtimeOfflineAlertRef.current === preferredRuntimeId) {
      runtimeOfflineAlertRef.current = null;
    }
  }, [
    resolvedPreferredRuntimeId,
    runtimeControllerEnabled,
    runtimeOfflineAlertRef,
    setPreferredRuntime,
    showStatus,
    state.runtimeStatuses,
  ]);

  useEffect(() => {
    if (!runtimeReady) {
      return;
    }
    const pendingRecovery = pendingHostedRuntimeRecoveryRef.current as
      | { projectId: string }
      | null;
    if (pendingRecovery?.projectId === activeProjectId) {
      pendingHostedRuntimeRecoveryRef.current = null;
    }
  }, [activeProjectId, pendingHostedRuntimeRecoveryRef, runtimeReady]);
}
