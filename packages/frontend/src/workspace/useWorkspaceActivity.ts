import { useCallback, useEffect, useMemo, useRef } from "react";
import { controllerClient } from "../sdk/instafy";
import { useProject } from "../projects/useProject";
import { useConversations } from "../conversations/ConversationsProvider";
import { isRunActivelyProgressing } from "../conversations/runLiveness";
import { useRuntime } from "../runtime/useRuntime";
import type { RunRecord } from "../types";

const IDLE_THRESHOLD_MS = 90_000;
const CHECK_INTERVAL_MS = 15_000;
const ACTIVE_HEARTBEAT_MIN_INTERVAL_MS = 30_000;
// The controller can reclaim another space's slot after 120 seconds without
// activity. An editor may have no job to protect it. A run already has one.
const EDITING_RESEND_INTERVAL_MS = 60_000;
const RUN_RESEND_INTERVAL_MS = 5 * 60_000;
const runtimeControllerEnabled = controllerClient.core.enabled;
function now() {
  return Date.now();
}

export function hasActiveRunsForProject(
  projectId: string | null | undefined,
  runs: Record<string, RunRecord> | null | undefined,
  leasedRunIds: Record<string, true> | null | undefined
): boolean {
  if (!projectId) {
    return false;
  }

  const leaseCount = Object.keys(leasedRunIds ?? {}).length;
  if (leaseCount > 0) {
    return true;
  }

  if (!runs) {
    return false;
  }

  const nowMs = Date.now();
  return Object.values(runs).some((run) => {
    if (!run) {
      return false;
    }
    if (run.projectId !== projectId) {
      return false;
    }
    return isRunActivelyProgressing(run, nowMs, runs);
  });
}

export function useWorkspaceActivity(options?: { idleThresholdMs?: number }) {
  const { activeProjectId, projectCapabilitiesResolved, canWriteProject } = useProject();
  const canReportActivity =
    projectCapabilitiesResolved === false ? false : canWriteProject !== false;
  const { conversations } = useConversations();
  const runtimeContext = useRuntime();
  const { runs, leasedRunIds } = runtimeContext;
  const controllerProjectMissing = runtimeContext.runtime.controllerProjectMissing;
  const hasControllerConversation = useMemo(
    () => conversations.some((conversation) => typeof conversation.controllerId === "string" && conversation.controllerId.length > 0),
    [conversations]
  );
  const idleThresholdMs = options?.idleThresholdMs ?? IDLE_THRESHOLD_MS;
  const lastInteractionRef = useRef<number>(now());
  const currentStatusRef = useRef<"active" | "idle" | null>(null);
  const pendingRef = useRef<{ status: "active" | "idle" } | null>(null);
  const hasActiveRunRef = useRef(false);
  const previousActiveRunRef = useRef(false);
  const lastSentAtRef = useRef(0);

  const hasActiveControllerRun = useMemo(() => {
    return hasActiveRunsForProject(activeProjectId, runs, leasedRunIds);
  }, [activeProjectId, leasedRunIds, runs]);

  useEffect(() => {
    hasActiveRunRef.current = hasActiveControllerRun;
  }, [hasActiveControllerRun]);

  const sendStatus = useCallback(
    (status: "active" | "idle", timestamp: number) => {
      if (
        !runtimeControllerEnabled ||
        !canReportActivity ||
        !activeProjectId ||
        controllerProjectMissing ||
        !hasControllerConversation
      ) {
        return;
      }

      if (status === "idle" && hasActiveRunRef.current) {
        return;
      }

      // Input after idle can arrive many times before the first active report
      // returns. Join it, but let a stuck request be retried on a later check.
      const pending = pendingRef.current;
      if (pending?.status === status && now() - lastSentAtRef.current < CHECK_INTERVAL_MS) return;
      if (
        !pending &&
        currentStatusRef.current === status &&
        status === "active" &&
        now() - lastSentAtRef.current < (hasActiveRunRef.current ? RUN_RESEND_INTERVAL_MS : EDITING_RESEND_INTERVAL_MS)
      ) {
        return;
      }
      lastSentAtRef.current = now();

      const idleTtlSeconds = Math.max(30, Math.ceil(idleThresholdMs / 1000));
      const lastInteractionAt = new Date(timestamp).toISOString();
      const report = { status };
      pendingRef.current = report;
      void controllerClient.runtimes.updateActivity({
        projectId: activeProjectId,
        status,
        idleTtlSeconds,
        lastInteractionAt
      })
        .catch((error) => {
          console.warn("[workspace-activity] failed to update activity:", error);
          return false;
        })
        .then((ok) => {
          if (pendingRef.current !== report) return;
          pendingRef.current = null;
          currentStatusRef.current = ok ? status : null;
        });
    },
    [activeProjectId, canReportActivity, controllerProjectMissing, hasControllerConversation, idleThresholdMs]
  );

  useEffect(() => {
    if (!runtimeControllerEnabled || !canReportActivity || controllerProjectMissing || !hasControllerConversation) {
      return;
    }

    if (!activeProjectId) {
      previousActiveRunRef.current = hasActiveControllerRun;
      return;
    }

    if (hasActiveControllerRun && !previousActiveRunRef.current) {
      const activeTimestamp = now();
      lastInteractionRef.current = activeTimestamp;
      sendStatus("active", activeTimestamp);
    }

    previousActiveRunRef.current = hasActiveControllerRun;
  }, [activeProjectId, canReportActivity, controllerProjectMissing, hasActiveControllerRun, hasControllerConversation, sendStatus]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !canReportActivity || controllerProjectMissing || !hasControllerConversation) {
      return;
    }

    currentStatusRef.current = null;

    if (!activeProjectId) {
      return;
    }

    const initialTimestamp = now();
    lastInteractionRef.current = initialTimestamp;
    sendStatus("active", initialTimestamp);
    return () => { pendingRef.current = null; };
  }, [activeProjectId, canReportActivity, controllerProjectMissing, hasControllerConversation, sendStatus]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !canReportActivity || controllerProjectMissing || !hasControllerConversation) {
      return;
    }

    if (typeof window === "undefined") {
      return;
    }

    const handleActive = () => {
      lastInteractionRef.current = now();
      if (currentStatusRef.current === "idle" || pendingRef.current?.status === "idle") {
        sendStatus("active", lastInteractionRef.current);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        handleActive();
        return;
      }
      // Avoid sending an immediate idle signal when the tab is backgrounded.
      // We rely on the normal idle threshold instead so short tab switches
      // don't release runtime leases mid-run (especially if SSE state is stale).
    };

    const wheelOptions: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener("pointerdown", handleActive, true);
    window.addEventListener("keydown", handleActive, true);
    window.addEventListener("focus", handleActive, true);
    window.addEventListener("wheel", handleActive, wheelOptions);
    document.addEventListener("visibilitychange", handleVisibility, true);

    return () => {
      window.removeEventListener("pointerdown", handleActive, true);
      window.removeEventListener("keydown", handleActive, true);
      window.removeEventListener("focus", handleActive, true);
      window.removeEventListener("wheel", handleActive, wheelOptions);
      document.removeEventListener("visibilitychange", handleVisibility, true);
    };
  }, [canReportActivity, controllerProjectMissing, hasControllerConversation, sendStatus]);

  useEffect(() => {
    if (!runtimeControllerEnabled || !canReportActivity || controllerProjectMissing || !hasControllerConversation) {
      return;
    }

    if (typeof window === "undefined") {
      return;
    }

    const intervalId = window.setInterval(() => {
      if (!activeProjectId) {
        return;
      }
      const elapsed = now() - lastInteractionRef.current;
      if (hasActiveControllerRun) {
        const heartbeatThreshold = Math.max(
          ACTIVE_HEARTBEAT_MIN_INTERVAL_MS,
          Math.floor(idleThresholdMs / 2)
        );
        if (elapsed >= heartbeatThreshold) {
          const timestamp = now();
          lastInteractionRef.current = timestamp;
          sendStatus("active", timestamp);
        }
        return;
      }
      if (elapsed >= idleThresholdMs && currentStatusRef.current !== "idle") {
        sendStatus("idle", lastInteractionRef.current);
        return;
      }
      // Only report new input. The first minute elapses before the idle
      // threshold, even if nobody touched the space after opening it.
      if (
        currentStatusRef.current !== "idle" &&
        elapsed < idleThresholdMs &&
        lastInteractionRef.current > lastSentAtRef.current
      ) {
        sendStatus("active", lastInteractionRef.current);
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    activeProjectId,
    canReportActivity,
    controllerProjectMissing,
    hasActiveControllerRun,
    hasControllerConversation,
    idleThresholdMs,
    sendStatus,
  ]);
}
