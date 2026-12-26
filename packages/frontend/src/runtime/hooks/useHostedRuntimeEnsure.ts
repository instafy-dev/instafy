import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  controllerClient,
  type ControllerRuntimeStatusEntry,
} from "../../sdk/instafy";
import { isBrowserRuntimeClaimActive } from "../browserRuntimeClaimRegistry";
import {
  clearIdlePaused,
  clearManualStop,
  clearRestoredAwaitingIntent,
  supersedePersonStops,
} from "../idlePauseRegistry";
import {
  hostedRuntimeLimitDetailsFromError,
  type HostedRuntimeLimitErrorDetails,
} from "../hostedRuntimeLimitError";
import { getRuntimeSizePreference } from "../runtimeSizePreference";
import { latestPersonInterruptionAtMs } from "../unexpectedHostedRuntimeRecovery";
import {
  isHostedRuntime,
  runtimeEntryIsBooting,
  runtimeEntryIsReady,
  runtimeEntryIsStopping,
  runtimeEntryIsUpOrStarting,
} from "../utils/runtimeEntry";
import { getDefaultRuntimeMetadata } from "../utils/webdevRuntime";
import type { RunRecord } from "../../types";
import { resolveHostedMachineToStart } from "./startRuntimeDecisions";
import type { ShowStatusFn } from "./types";

export interface EnsureHostedRuntimeOptions {
  /** Reports the named start after its last attempt, before the status refresh. Does not imply success. */
  onStartSettled?: (runtimeId: string) => void;
  /** Request a machine even when a hosted runtime row already looks like it is starting. */
  force?: boolean;
  /**
   * Let the controller replace a launch that has not come up after five
   * minutes instead of handing it back. Sent only on the user's own retry.
   */
  replaceStalledLaunch?: boolean;
  /**
   * A machine the request does not name: its start just failed, or it can't do
   * what one is needed for. The request then names the picked machine, or goes
   * by the name of the space's own, which can be the one that just failed.
   */
  insteadOf?: string;
}

/**
 * Shown when a retry of a stalled launch fails for a reason the ensure has
 * no message of its own for.
 */
export const STALLED_LAUNCH_RETRY_FAILED_MESSAGE =
  "Couldn't restart the workspace yet. Try again in a minute.";

/**
 * A refusal on platform capacity that came without its message says what the
 * controller's own does (PLATFORM_AT_CAPACITY_MESSAGE in runtime-controller's
 * runtime/ensure.rs), so the toast reads the same either way.
 */
const PLATFORM_AT_CAPACITY_MESSAGE =
  "Instafy is at capacity right now because too many hosted machines are running. Try again in a few minutes.";

interface UseHostedRuntimeEnsureOptions {
  enabled: boolean;
  projectId: string | null;
  runtimeStatuses: ControllerRuntimeStatusEntry[];
  runtimeStatusesResolved: boolean;
  /**
   * Reads the space's machines, and resolves with the list it read when it
   * read one: `runtimeStatuses` has that list only once React has rendered it.
   */
  refreshRuntimeStatuses: () => Promise<ControllerRuntimeStatusEntry[] | null | void>;
  showStatus: ShowStatusFn;
  setRuntimeEnsureError: (message: string | null) => void;
  setRuntimeEnsureLimit: (details: HostedRuntimeLimitErrorDetails | null) => void;
  showDesktopRuntimeHelp: () => void;
  /** The latest person's stop known in the space (useHostedRuntimeStopAtMs). */
  hostedRuntimeStopAtMs?: number | null;
  /** The runs this client knows, for the person's stops a request overrides. */
  runs?: Record<string, RunRecord> | null;
}

export function useHostedRuntimeEnsure({
  enabled,
  projectId,
  runtimeStatuses,
  runtimeStatusesResolved,
  refreshRuntimeStatuses,
  showStatus,
  setRuntimeEnsureError,
  setRuntimeEnsureLimit,
  showDesktopRuntimeHelp,
  hostedRuntimeStopAtMs = null,
  runs = null,
}: UseHostedRuntimeEnsureOptions) {
  const [hostedRuntimeEnsuring, setHostedRuntimeEnsuring] = useState(false);
  // Limit details of the most recent ensure failure, or null when the last
  // attempt succeeded or failed for another reason. Written synchronously so
  // a caller awaiting `ensureHostedRuntime` can read it before React commits
  // the matching `setRuntimeEnsureLimit` update.
  const lastHostedEnsureLimitRef = useRef<HostedRuntimeLimitErrorDetails | null>(null);
  // The request already on its way for a space. An explicit request lifts the
  // holds, which wakes the auto-start effects; they call back in before
  // `hostedRuntimeEnsuring` is set and wait on this one instead of asking the
  // controller for a second machine.
  const inFlightEnsureRef = useRef<{ projectId: string; request: Promise<boolean> } | null>(null);
  const runsRef = useRef(runs);
  useEffect(() => {
    runsRef.current = runs;
  }, [runs]);

  // A person asked for the space's machine (Start, a send, Reconnect, Try
  // again): lift every hold on it, and override the person's stops its runs
  // record. The turn such a stop put back in the queue stays queued until a
  // machine takes it, and an automatic start would otherwise read it as a
  // stop still in effect and hold the space again.
  const liftHoldsForRequest = useCallback((requestProjectId: string) => {
    supersedePersonStops(
      requestProjectId,
      latestPersonInterruptionAtMs(runsRef.current, requestProjectId, Date.now()),
    );
    clearManualStop(requestProjectId);
    clearRestoredAwaitingIntent(requestProjectId);
    clearIdlePaused(requestProjectId);
  }, []);
  const debugLog = useCallback((message: string, data?: unknown) => {
    if (typeof window === "undefined") {
      return;
    }
    const bucket =
      window.__INSTAFY_RUNTIME_DEBUG__ ??
      (window.__INSTAFY_RUNTIME_DEBUG__ = []);
    bucket.push({
      time: Date.now(),
      message,
      data,
    });
    if (bucket.length > 200) {
      bucket.shift();
    }
  }, []);

  const getLatestRuntimeStatuses = useCallback(() => {
    if (typeof window === "undefined") {
      return runtimeStatuses;
    }
    const runtimeWindow = window as typeof window & {
      __INSTAFY_RUNTIME__?: { getSnapshot?: () => { runtimeStatuses?: unknown } };
    };
    const snapshot = runtimeWindow.__INSTAFY_RUNTIME__?.getSnapshot?.();
    const statuses = Array.isArray(snapshot?.runtimeStatuses)
      ? (snapshot?.runtimeStatuses as ControllerRuntimeStatusEntry[]).filter(Boolean)
      : null;
    return statuses ?? runtimeStatuses;
  }, [runtimeStatuses]);

  const resolveEffectiveProjectId = useCallback(() => {
    if (projectId && projectId.trim().length > 0) {
      return projectId;
    }
    if (typeof window !== "undefined") {
      const runtimeWindow = window as typeof window & {
        __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
        __INSTAFY_STORE__?: {
          getState?: () => { activeProjectId?: string | null } & Record<string, unknown>;
        };
      };
      const windowProjectId = runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__;
      if (windowProjectId && windowProjectId.trim().length > 0) {
        return windowProjectId.trim();
      }
      const storeProjectId =
        runtimeWindow.__INSTAFY_STORE__?.getState?.()?.activeProjectId ?? null;
      if (typeof storeProjectId === "string" && storeProjectId.trim().length > 0) {
        return storeProjectId.trim();
      }
    }
    return null;
  }, [projectId]);
  // The space that is open when an answer arrives, not when it was asked for.
  const resolveOpenProjectIdRef = useRef(resolveEffectiveProjectId);
  useLayoutEffect(() => {
    resolveOpenProjectIdRef.current = resolveEffectiveProjectId;
  }, [resolveEffectiveProjectId]);

  const performHostedRuntimeEnsure = useCallback(async (
    options?: Pick<EnsureHostedRuntimeOptions, "replaceStalledLaunch" | "insteadOf" | "onStartSettled">,
    /** The list the request just read, when it read one. */
    statuses?: readonly ControllerRuntimeStatusEntry[],
  ) => {
    const replaceStalledLaunch = options?.replaceStalledLaunch === true;
    const effectiveProjectId = resolveEffectiveProjectId();
    if (!enabled || !effectiveProjectId) {
      showStatus("Hosted machines are unavailable right now.", "warning", 4000);
      return false;
    }
    if (isBrowserRuntimeClaimActive(effectiveProjectId)) {
      debugLog("hosted-runtime:perform-skip-browser-claim", {
        projectId: effectiveProjectId,
      });
      return true;
    }
    if (hostedRuntimeEnsuring) {
      return true;
    }
    const desiredIdleTtlSeconds =
      controllerClient.core.runtimeIdleTtlSecondsDefault;
    debugLog("hosted-runtime:perform-start", {
      projectId: effectiveProjectId,
      runtimeStatuses: runtimeStatuses.length,
    });
    setRuntimeEnsureError(null);
    setRuntimeEnsureLimit(null);
    lastHostedEnsureLimitRef.current = null;
    setHostedRuntimeEnsuring(true);
    try {
      const latestStatuses = statuses ?? getLatestRuntimeStatuses();
      const existingReadyHosted = latestStatuses.find(
        (entry) =>
          Boolean(entry) &&
          isHostedRuntime(entry) &&
          runtimeEntryIsReady(entry),
      );

      if (existingReadyHosted?.runtimeId) {
        debugLog("hosted-runtime:perform-skip-ready", {
          projectId: effectiveProjectId,
          runtimeId: existingReadyHosted.runtimeId,
          status: existingReadyHosted.status,
          health: existingReadyHosted.health,
        });
        return true;
      }

      const machine = resolveHostedMachineToStart(
        latestStatuses,
        { replaceStalledLaunch, insteadOf: options?.insteadOf ?? null },
        Date.now(),
      );
      const ensureWithTimeout = async () => {
        const controller = new AbortController();
        const timeoutId =
          typeof window !== "undefined"
            ? window.setTimeout(() => controller.abort(), 45_000)
            : null;
        try {
          return await controllerClient.runtimes.ensure({
            projectId: effectiveProjectId,
            runtimeId: machine?.runtimeId,
            provider: machine?.provider ?? "instafy-cloud",
            displayName: machine ? machine.displayName : "Hosted Runtime",
            idleTtlSeconds: desiredIdleTtlSeconds,
            metadata: {
              ...getDefaultRuntimeMetadata("studio"),
              sizeId: getRuntimeSizePreference(effectiveProjectId),
            },
            originMode: "hosted",
            originProtocols: ["http"],
            signal: controller.signal,
            ...(replaceStalledLaunch ? { replaceStalledLaunch: true } : {}),
          });
        } finally {
          if (timeoutId !== null) {
            window.clearTimeout(timeoutId);
          }
        }
      };

      let result: Awaited<ReturnType<typeof ensureWithTimeout>> = null;
      try {
        result = await ensureWithTimeout();
      } catch (error) {
        // One press sends one replacement request; the user can press again.
        if (replaceStalledLaunch) {
          throw error;
        }
        debugLog("hosted-runtime:perform-retry", {
          projectId: effectiveProjectId,
          error: error instanceof Error ? error.message : String(error),
        });
        result = await ensureWithTimeout();
      } finally {
        // Dispatch can reconnect a stopped machine at the default size. Let
        // the start with the chosen size settle before handing off the prompt.
        if (machine?.runtimeId) options?.onStartSettled?.(machine.runtimeId);
      }
      if (!result) {
        showStatus("Couldn't start a hosted machine.", "error", 4000);
        debugLog("hosted-runtime:perform-result-null", { projectId: effectiveProjectId });
        return false;
      }
      setRuntimeEnsureError(null);
      await refreshRuntimeStatuses();
      debugLog("hosted-runtime:perform-success", {
        projectId: effectiveProjectId,
        runtimeId: result.runtimeId,
      });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const limitDetails = hostedRuntimeLimitDetailsFromError(error);
      console.warn("[runtime] Hosted runtime ensure failed:", message);
      debugLog("hosted-runtime:perform-error", {
        projectId: effectiveProjectId,
        error: message,
        limitDetails,
      });
      // A refusal for a space the person has left says nothing about this one,
      // and one that arrives once a hosted machine is up is out of date.
      const hostedRuntimeUp = getLatestRuntimeStatuses().some(
        (entry) => isHostedRuntime(entry) && runtimeEntryIsReady(entry),
      );
      if (!hostedRuntimeUp && resolveOpenProjectIdRef.current() === effectiveProjectId) {
        setRuntimeEnsureError(message);
        setRuntimeEnsureLimit(limitDetails);
        lastHostedEnsureLimitRef.current = limitDetails;
      }
      // Capacity and credit refusals carry their own plain-language message —
      // surface it directly instead of leaving it behind "View details".
      const errorCode =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
      // Both refusals leave the same way out, a machine of one's own, so each
      // toast carries the control that connects one.
      if (errorCode === "insufficient_credits") {
        showStatus(
          message ||
            "This team is out of credits for today, so a hosted machine can't start. Credits refill daily at 00:00 UTC — or connect your own machine.",
          "error",
          10000,
          {
            id: "runtime-insufficient-credits",
            actionLabel: "How to connect one",
            onAction: showDesktopRuntimeHelp,
          },
        );
      } else if (errorCode === "platform_at_capacity") {
        showStatus(
          message || PLATFORM_AT_CAPACITY_MESSAGE,
          "warning",
          8000,
          {
            id: "runtime-at-capacity",
            actionLabel: "How to connect one",
            onAction: showDesktopRuntimeHelp,
          },
        );
      } else if (replaceStalledLaunch && !limitDetails && !hostedRuntimeUp) {
        // A retry the user pressed must answer. A runtime limit already
        // explains itself where the message waits.
        showStatus(STALLED_LAUNCH_RETRY_FAILED_MESSAGE, "warning", 5000);
      }
      return false;
    } finally {
      setHostedRuntimeEnsuring(false);
    }
  }, [
    debugLog,
    enabled,
    getLatestRuntimeStatuses,
    hostedRuntimeEnsuring,
    refreshRuntimeStatuses,
    runtimeStatuses.length,
    showStatus,
    resolveEffectiveProjectId,
    setRuntimeEnsureError,
    setRuntimeEnsureLimit,
    showDesktopRuntimeHelp,
  ]);

  const requestHostedRuntime = useCallback(async (options?: EnsureHostedRuntimeOptions) => {
    const force = options?.force === true;
    const launchOptions = {
      replaceStalledLaunch: options?.replaceStalledLaunch === true,
      insteadOf: options?.insteadOf,
      onStartSettled: options?.onStartSettled,
    };
    const effectiveProjectId = resolveEffectiveProjectId();
    // A new request starts with no recorded limit; only a launch that fails
    // with the limit below writes one.
    lastHostedEnsureLimitRef.current = null;
    if (!enabled || !effectiveProjectId) {
      showStatus("Hosted machines are unavailable right now.", "warning", 4000);
      debugLog("hosted-runtime:ensure-skip", {
        reason: "unavailable",
        projectId: effectiveProjectId ?? "",
      });
      return false;
    }
    // Every explicit request for a machine (Reconnect, Start, sending a
    // prompt) funnels through here; the auto-ensure effects are gated before
    // they call it. So reaching this point lifts a deliberate Stop, the wait
    // for intent and an idle pause.
    liftHoldsForRequest(effectiveProjectId);
    if (isBrowserRuntimeClaimActive(effectiveProjectId)) {
      debugLog("hosted-runtime:ensure-skip-browser-claim", {
        projectId: effectiveProjectId,
      });
      return true;
    }
    if (hostedRuntimeEnsuring) {
      debugLog("hosted-runtime:ensure-busy", { projectId: effectiveProjectId });
      return true;
    }
    debugLog("hosted-runtime:ensure-request", {
      projectId: effectiveProjectId,
      runtimeStatuses: runtimeStatuses.length,
      runtimeStatusesResolved,
    });
    // Always refresh once when the user (or an explicit action like sending a queued prompt)
    // requests a hosted runtime ensure. Runtimes can stop quickly (ex: low idle TTL) and the
    // in-memory status list can be briefly stale; relying on it can incorrectly report "already
    // running" and leave the UI stuck waiting for a runtime that is actually stopped/offline.
    let readStatuses: ControllerRuntimeStatusEntry[] | null = null;
    try {
      readStatuses = (await refreshRuntimeStatuses()) ?? null;
    } catch {
      // Ignore refresh failures and fall back to the latest in-memory snapshot.
    }
    debugLog("hosted-runtime:ensure-refreshed", {
      projectId: effectiveProjectId,
      runtimeStatuses: runtimeStatuses.length,
      runtimeStatusesResolved,
    });

    // The list this read returned. The page's own list shows it only once
    // React has rendered it, after this request has decided: Reconnect on a
    // machine that had just stopped said it was already running.
    const statusesAfterRefresh = readStatuses ?? getLatestRuntimeStatuses();

    // A forced request skips the "already starting / already running" reuse
    // below. It exists for two callers. One: the user just stopped the
    // machine that held the org's slot ("Stop blocker and retry"), and that
    // retry must reach the controller whatever this project's rows still say.
    // Two: the chat's Try again on a launch that has not come up in five
    // minutes, which still reads as booting and must reach the controller to
    // be replaced. The launch below still reuses a runtime that is actually
    // ready.
    if (force) {
      debugLog("hosted-runtime:ensure-forced", {
        projectId: effectiveProjectId,
        runtimeStatuses: statusesAfterRefresh.length,
      });
      return performHostedRuntimeEnsure(launchOptions, statusesAfterRefresh);
    }

    // A start that the controller refused, such as one a message asked for,
    // leaves the row `requested` with no launch on record. Nothing is starting
    // then, and only a request tells this page why.
    const pendingHosted = statusesAfterRefresh.find((entry) => {
      if (!entry) return false;
      if (!isHostedRuntime(entry)) return false;
      return Boolean(entry.launchRequestedAt) && runtimeEntryIsBooting(entry);
    });
    if (pendingHosted?.runtimeId) {
      debugLog("hosted-runtime:ensure-pending", {
        projectId: effectiveProjectId,
        runtimeId: pendingHosted.runtimeId,
        status: pendingHosted.status,
        health: pendingHosted.health,
      });
      showStatus("A hosted machine is already starting.", "info", 3000);
      return true;
    }

    const existingHosted = statusesAfterRefresh.filter((entry) => {
      if (!entry) return false;
      if (!isHostedRuntime(entry)) return false;
      const status = (entry.status ?? "").toLowerCase();
      const health = (entry.health ?? "").toLowerCase();
      const statusReady = !["stopped", "offline", "failed", "error"].includes(status);
      const healthReady = health === "" || health === "online" || health === "idle";
      return statusReady && healthReady;
    });
    if (existingHosted.length > 0) {
      debugLog("hosted-runtime:ensure-existing", {
        projectId: effectiveProjectId,
        entries: existingHosted.map((entry) => ({
          runtimeId: entry.runtimeId,
          status: entry.status,
          health: entry.health,
        })),
      });
      // Keep `ensureHostedRuntime` non-interrupting: reuse the existing runtime.
      showStatus("A hosted machine is already running.", "info", 2500);
      return true;
    }
    debugLog("hosted-runtime:ensure-launch", {
      projectId: effectiveProjectId,
    });
    return performHostedRuntimeEnsure(launchOptions, statusesAfterRefresh);
  }, [
    debugLog,
    enabled,
    getLatestRuntimeStatuses,
    hostedRuntimeEnsuring,
    liftHoldsForRequest,
    runtimeStatusesResolved,
    runtimeStatuses,
    refreshRuntimeStatuses,
    showStatus,
    performHostedRuntimeEnsure,
    resolveEffectiveProjectId,
  ]);

  const ensureHostedRuntime = useCallback(
    (options?: EnsureHostedRuntimeOptions): Promise<boolean> => {
      const projectId = resolveEffectiveProjectId();
      const inFlight = inFlightEnsureRef.current;
      // A forced request never waits on a plain one, which may settle for the
      // very row the force exists to skip.
      if (options?.force !== true && projectId && inFlight?.projectId === projectId) {
        debugLog("hosted-runtime:ensure-joined", { projectId });
        return inFlight.request;
      }
      const request: Promise<boolean> = requestHostedRuntime(options).finally(() => {
        if (inFlightEnsureRef.current?.request === request) {
          inFlightEnsureRef.current = null;
        }
      });
      if (projectId) {
        inFlightEnsureRef.current = { projectId, request };
      }
      return request;
    },
    [debugLog, requestHostedRuntime, resolveEffectiveProjectId],
  );

  // A hosted machine that starts, and one that comes up, settles what the last
  // request came to: its refusal must not answer for the next start, which
  // nobody asked for yet. Each of the two steps counts, as a request can fail
  // here while its machine is starting: it took too long, or the connection
  // dropped.
  const hostedUpOrStarting = runtimeStatuses.filter(
    (entry) => Boolean(entry) && isHostedRuntime(entry) && runtimeEntryIsUpOrStarting(entry),
  );
  const hostedRuntimeStep = hostedUpOrStarting.some(runtimeEntryIsReady)
    ? "up"
    : hostedUpOrStarting.length > 0
      ? "starting"
      : null;
  useEffect(() => {
    if (hostedRuntimeStep) {
      setRuntimeEnsureError(null);
      setRuntimeEnsureLimit(null);
    }
  }, [hostedRuntimeStep, setRuntimeEnsureError, setRuntimeEnsureLimit]);

  // A machine on its way down counts as well as one on its way up: a stop's
  // release reads `requested` on the old launch, and the automatic starts
  // must not take it for no machine at all (runtimeEntryIsStopping).
  const hasHostedRuntimeInProgress = useMemo(() => {
    return runtimeStatuses.some((entry) => {
      if (!entry) {
        return false;
      }
      if (!isHostedRuntime(entry)) return false;
      if (runtimeEntryIsReady(entry)) {
        return true;
      }
      return runtimeEntryIsBooting(entry) || runtimeEntryIsStopping(entry, hostedRuntimeStopAtMs);
    });
  }, [hostedRuntimeStopAtMs, runtimeStatuses]);

  return {
    hostedRuntimeEnsuring,
    ensureHostedRuntime,
    hasHostedRuntimeInProgress,
    lastHostedEnsureLimitRef,
    liftHoldsForRequest,
  } as const;
}
