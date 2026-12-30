import { useCallback, useEffect, useMemo, useRef, type Dispatch, type MutableRefObject } from "react";
import { controllerClient } from "../../sdk/instafy";
import type { StatusContextValue } from "../../status/StatusProvider";
import type { RuntimeAction, RuntimeStoreState } from "../runtimeStore";
import {
  hasPendingRunInProject,
  type HostedRuntimeLifecycleEventKind,
} from "../unexpectedHostedRuntimeRecovery";
import type { HostedRuntimeLimitErrorDetails } from "../hostedRuntimeLimitError";
import { useDesktopWorkspaceRestore } from "../desktopSpaceStart";
import { useHostedRuntimeProjectEffects } from "./useHostedRuntimeProjectEffects";
import { useHostedRuntimeRecoveryEffects } from "./useHostedRuntimeRecoveryEffects";
import { useHostedRuntimeSelectionState } from "./useHostedRuntimeSelectionState";
import type { EnsureHostedRuntimeOptions } from "./useHostedRuntimeEnsure";

const runtimeControllerEnabled = controllerClient.core.enabled;

interface UseHostedRuntimePolicyArgs {
  activeProjectId: string | null;
  projectInitialized: boolean;
  projectAccessResolved: boolean;
  projectReadyForRuntime: boolean;
  state: RuntimeStoreState;
  dispatch: Dispatch<RuntimeAction>;
  runtimeStatusesResolved: boolean;
  setRuntimeStatusesResolved: (value: boolean) => void;
  refreshRuntimeStatuses: () => Promise<void>;
  ensureHostedRuntime: (options?: EnsureHostedRuntimeOptions) => Promise<boolean>;
  /** Limit details of the latest ensure failure, readable before React commits. */
  lastHostedEnsureLimitRef: MutableRefObject<HostedRuntimeLimitErrorDetails | null>;
  hasHostedRuntimeInProgress: boolean;
  hostedRuntimeEnsuring: boolean;
  runtimeEnsureError: string | null;
  runtimeEnsureLimit: HostedRuntimeLimitErrorDetails | null;
  showStatus: StatusContextValue["showStatus"];
  hideStatus: StatusContextValue["hideStatus"];
  setPreferredRuntime: (runtimeId: string | null) => Promise<boolean>;
  debugLog: (message: string, data?: unknown) => void;
  lastPreferredRuntimeIdRef: MutableRefObject<string | null>;
  preferenceClearRequestedRef: MutableRefObject<boolean>;
  setRuntimeEnsureError: (value: string | null) => void;
  setRuntimeEnsureLimit: (value: HostedRuntimeLimitErrorDetails | null) => void;
  runtimeMutationEnabled: boolean;
}

export function useHostedRuntimePolicy({
  activeProjectId,
  projectInitialized,
  projectAccessResolved,
  projectReadyForRuntime,
  state,
  dispatch,
  runtimeStatusesResolved,
  setRuntimeStatusesResolved,
  refreshRuntimeStatuses,
  ensureHostedRuntime,
  lastHostedEnsureLimitRef,
  hasHostedRuntimeInProgress,
  hostedRuntimeEnsuring,
  runtimeEnsureError,
  runtimeEnsureLimit,
  showStatus,
  hideStatus,
  setPreferredRuntime,
  debugLog,
  lastPreferredRuntimeIdRef,
  preferenceClearRequestedRef,
  setRuntimeEnsureError,
  setRuntimeEnsureLimit,
  runtimeMutationEnabled,
}: UseHostedRuntimePolicyArgs) {
  const previousPreferredRuntimeIdRef = useRef<string | null>(state.preferredRuntimeId);
  const autoEnsureHostedRef = useRef(false);
  const previousRuntimeProjectIdRef = useRef<string | null>(null);
  const pendingHostedPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReadyHostedRuntimeRef = useRef<{
    projectId: string;
    runtimeId: string;
  } | null>(null);
  const pendingHostedRuntimeRecoveryRef = useRef<{
    projectId: string;
    runtimeId: string | null;
    kind: HostedRuntimeLifecycleEventKind;
    at: number;
  } | null>(null);

  const selection = useHostedRuntimeSelectionState({
    activeProjectId,
    state,
    dispatch,
    runtimeEnsureError,
    runtimeEnsureLimit,
    refreshRuntimeStatuses,
    ensureHostedRuntime,
    lastHostedEnsureLimitRef,
  });

  useEffect(() => {
    lastReadyHostedRuntimeRef.current = selection.latestReadyHostedRuntime;
  }, [selection.latestReadyHostedRuntime]);

  const hasPendingProjectWork = useMemo(
    () => hasPendingRunInProject(state.runs, activeProjectId),
    [activeProjectId, state.runs],
  );
  const fetchProjectRuns = useCallback(
    async (projectId: string) => (await controllerClient.runs.fetch({ projectId })).runs,
    [],
  );

  useHostedRuntimeRecoveryEffects({
    activeProjectId,
    projectInitialized,
    projectAccessResolved,
    projectReadyForRuntime,
    runtimeControllerEnabled: runtimeControllerEnabled && runtimeMutationEnabled,
    runtimeStatuses: state.runtimeStatuses,
    runtimeReady: selection.runtimeReady,
    readyRuntimeCount: selection.readyRuntimeCount,
    runtimeStatusesResolved,
    waitingForPreferredRuntime: selection.waitingForPreferredRuntime,
    preferredRuntimeEntry: selection.preferredRuntimeEntry,
    hostedRuntimeEnsuring,
    hasHostedRuntimeInProgress,
    hasLocalRuntime: selection.hasLocalRuntime,
    hasPendingProjectWork,
    runs: state.runs,
    fetchProjectRuns,
    disableAutoRuntimeEnsure: selection.disableAutoRuntimeEnsure,
    resolvedPreferredRuntimeId: selection.resolvedPreferredRuntimeId,
    ensureHostedRuntime,
    refreshRuntimeStatuses,
    debugLog,
    autoEnsureHostedRef,
    pendingHostedPollTimerRef,
    pendingHostedRuntimeRecoveryRef,
    latestReadyHostedRuntimeRef: lastReadyHostedRuntimeRef,
  });

  // Only identify the exact worker restored by this Desktop. This is display
  // state: a session, a manual pick and the controller's placement are intact.
  const restore = useDesktopWorkspaceRestore(activeProjectId, state.runtimeStatuses, refreshRuntimeStatuses);
  const privatePickOffline =
    !state.sessionRuntimeId && selection.preferredRuntimeEntry?.isPrivateSelfHosted &&
    selection.preferredRuntimeEntry.health === "offline";
  const restoredStandInId =
    restore.runtimeId && privatePickOffline &&
    selection.effectiveRuntimeSource === "auto" && selection.effectiveRuntimeId === restore.runtimeId &&
    selection.readyRuntimeEntries.some((entry) => entry.runtimeId === restore.runtimeId && entry.isPrivateSelfHosted)
    ? restore.runtimeId
    : null;
  useHostedRuntimeProjectEffects({
    activeProjectId,
    projectAccessResolved,
    projectReadyForRuntime,
    runtimeControllerEnabled: runtimeControllerEnabled && runtimeMutationEnabled,
    state,
    dispatch,
    runtimeReady: selection.runtimeReady,
    preferredPromptDismissed: selection.preferredPromptDismissed,
    setPreferredPromptDismissed: selection.setPreferredPromptDismissed,
    shouldPromptCloudFallback: selection.shouldPromptCloudFallback,
    suppressOfflinePrompt: Boolean(
      restoredStandInId || (restore.pending && privatePickOffline && selection.waitingForPreferredRuntime),
    ),
    preferredRuntimeEntry: selection.preferredRuntimeEntry,
    refreshRuntimeStatuses,
    setPreferredRuntime,
    showStatus,
    hideStatus,
    previousPreferredRuntimeIdRef,
    autoEnsureHostedRef,
    previousRuntimeProjectIdRef,
    lastPreferredRuntimeIdRef,
    preferenceClearRequestedRef,
    latestReadyHostedRuntimeRef: lastReadyHostedRuntimeRef,
    pendingHostedRuntimeRecoveryRef,
    setRuntimeEnsureError,
    setRuntimeEnsureLimit,
    setRuntimeStatusesResolved,
  });

  return {
    preferredPromptDismissed: selection.preferredPromptDismissed,
    hostedRuntimeTakeoverInProgress: selection.hostedRuntimeTakeoverInProgress,
    setSessionRuntimeOverride: selection.setSessionRuntimeOverride,
    clearSessionRuntimeOverride: selection.clearSessionRuntimeOverride,
    dismissPreferredRuntimePrompt: selection.dismissPreferredRuntimePrompt,
    takeOverHostedRuntimeLimit: selection.takeOverHostedRuntimeLimit,
    restoredStandInId,
    effectiveRuntimeId: selection.effectiveRuntimeId,
    effectiveRuntimeSource: selection.effectiveRuntimeSource,
    runtimeReady: selection.runtimeReady,
    waitingForPreferredRuntime: selection.waitingForPreferredRuntime,
    recommendedCloudRuntimeId: selection.recommendedCloudRuntimeId,
    shouldPromptCloudFallback: selection.shouldPromptCloudFallback,
    selectedLocalRuntimeId: selection.selectedLocalRuntimeId,
    resolvedPreferredRuntimeId: selection.resolvedPreferredRuntimeId,
  };
}
