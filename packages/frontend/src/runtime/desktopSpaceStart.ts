import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { controllerClient, type ControllerRuntimeStatusEntry } from "../sdk/instafy";
import { useStatus } from "../status/useStatus";
import { runtimeEntryIsReady } from "./utils/runtimeEntry";

/**
 * Starting a space on this computer: Instafy Desktop runs one runtime, for
 * one space, at a time, and starts it for the space and the session Studio
 * names. The connect dialog's Start, a waiting turn's Start, the Start on
 * Your AI's Claude Code row and Studio's own start for a turn that waits for
 * this computer (docs/Local-Engine-Turns.md 11.14) all go through here, so
 * they start it the same way.
 */
export type DesktopSpaceStartOutcome =
  | { kind: "started"; status: InstafyDesktopRuntimeStatus | null }
  /** Studio is not in an Instafy Desktop that can start a space. */
  | { kind: "unavailable" }
  /** No session to start it with. */
  | { kind: "signed_out" }
  | { kind: "failed"; message: string };

/** Whether this page runs in an Instafy Desktop that can start a space on this computer. */
export function canStartSpaceOnThisComputer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.instafyDesktop?.startDesktopRuntime === "function" &&
    typeof window.instafyDesktop?.desktopRuntimeStatus === "function"
  );
}

// Keep only the id returned by the host for an ordinary workspace restore,
// scoped to the open space. A Personal Browser start cannot supply it.
let workspaceRestore: { projectId: string; pending: boolean; runtimeId: string | null } | null = null;

function publishRestore(value: typeof workspaceRestore) {
  workspaceRestore = value;
  for (const listener of startListeners) listener();
}

export function useDesktopWorkspaceRestore(
  projectId: string | null,
  statuses: ControllerRuntimeStatusEntry[],
  refresh: () => Promise<void>,
) {
  const restore = useSyncExternalStore(
    subscribeToStarts,
    () => workspaceRestore?.projectId === projectId ? workspaceRestore : null,
    () => null,
  );
  // Desktop returns an id before the worker registers. A single status read
  // can still show only the old machine. Stop checking once the new one has
  // answered, even if it later goes offline.
  const [checkedId, setCheckedId] = useState<string | null>(null);
  const runtimeId = restore?.runtimeId;
  const waitingId = runtimeId && runtimeId !== checkedId ? runtimeId : null;
  const entry = waitingId ? statuses.find((item) => item.runtimeId === waitingId) : null;
  const settled = runtimeEntryIsReady(entry) || Boolean(entry?.stopRequestedAt) ||
    ["stopping", "stopped", "failed", "error", "offline", "removed"].includes(entry?.status ?? "");
  useEffect(() => {
    if (!waitingId) return;
    if (settled) {
      setCheckedId(waitingId);
      return;
    }
    let reading = false;
    const check = () => {
      if (reading) return;
      reading = true;
      void refresh().finally(() => { reading = false; });
    };
    check();
    // A cold launch can take twelve seconds. Let the final refresh supersede
    // a slow read of the old list and give its response time to arrive.
    const retries = [500, 2_500, 6_500].map((delay) => setTimeout(check, delay));
    retries.push(setTimeout(() => void refresh(), 12_500));
    const deadline = setTimeout(() => setCheckedId(waitingId), 16_000);
    return () => {
      retries.forEach((timer) => clearTimeout(timer));
      clearTimeout(deadline);
    };
  }, [waitingId, settled, refresh]);
  return { runtimeId, pending: restore?.pending || Boolean(waitingId && !settled) };
}

/**
 * Only Desktop knows whether a normal worker was running here. Ask it once
 * when this space opens and when control returns to the person. The host checks the
 * visible session and consumes its own hint under the same lock as Stop.
 */
export function useRestoreDesktopWorkspace(projectId: string | null) {
  const { showStatus } = useStatus();
  const report = useRef(showStatus);
  useLayoutEffect(() => { report.current = showStatus; }, [showStatus]);
  useEffect(() => {
    const desktop = window.instafyDesktop;
    const restore = desktop?.restoreDesktopWorkspace;
    if (!projectId || !restore) return;
    let active = true;
    let lastHandoff: string | undefined;
    let hadBrowserWorker = false;
    let pending = 0;
    let runtimeId: string | null = null;
    const resume = async (handoffId?: string) => {
      pending++;
      publishRestore({ projectId, pending: true, runtimeId });
      try {
        const started = await restore(projectId, controllerClient.core.baseUrl, handoffId);
        if (active && started) runtimeId = started;
      } catch {
        if (active) report.current("Couldn’t restart this space on your computer. Start it again in Machines.", "warning", 6000);
      } finally {
        pending--;
        if (active) publishRestore({ projectId, pending: pending > 0, runtimeId });
      }
    };
    // A discarded Strict Mode mount must not consume the one-shot host hint.
    queueMicrotask(() => { if (active) void resume(); });
    const observe = (status: InstafyDesktopPersonalBrowserStatus) => {
      if (!active || status.projectId !== projectId) return;
      if (status.agentControlEnabled) {
        hadBrowserWorker = Boolean(status.runtimeId);
        return;
      }
      const id = status.humanInputRequest?.handoffId;
      if (id && id !== lastHandoff) {
        hadBrowserWorker = false;
        lastHandoff = id;
        void resume(id);
      } else if (hadBrowserWorker && !status.runtimeId && !id) {
        // A manual takeover has no sign-in card. Wait for the host to
        // unbind the browser worker before asking for the workspace back.
        hadBrowserWorker = false;
        void resume();
      }
    };
    const unsubscribe = desktop.onPersonalBrowserStatus?.(observe);
    void desktop.personalBrowserStatus?.().then(observe).catch(() => undefined);
    return () => { active = false; unsubscribe?.(); publishRestore(null); };
  }, [projectId]);
}

// One start at a time: a second press, or Studio's own start, while one is
// under way for the same space waits for that one instead of starting again.
let startInFlight: { projectId: string; promise: Promise<DesktopSpaceStartOutcome> } | null = null;
const startListeners = new Set<() => void>();

function setStartInFlight(next: typeof startInFlight): void {
  startInFlight = next;
  for (const listener of startListeners) {
    listener();
  }
}

function subscribeToStarts(listener: () => void): () => void {
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
}

async function runStart(projectId: string): Promise<DesktopSpaceStartOutcome> {
  const desktop = typeof window === "undefined" ? undefined : window.instafyDesktop;
  if (!canStartSpaceOnThisComputer() || !desktop?.startDesktopRuntime) {
    return { kind: "unavailable" };
  }
  try {
    const requestContext = await controllerClient.core.resolveRequestContext(null);
    if (!requestContext.accessToken) {
      return { kind: "signed_out" };
    }
    await desktop.startDesktopRuntime({
      projectId,
      controllerUrl: requestContext.baseUrl,
      controllerAccessToken: requestContext.accessToken,
      controllerCredentialMode: requestContext.credentialSource ?? "fixed",
      displayName: "Instafy Desktop",
    });
    const status = (await desktop.desktopRuntimeStatus?.().catch(() => null)) ?? null;
    return { kind: "started", status };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Starts `projectId` on this computer, as Instafy Desktop's Start does. When
 * Desktop runs another space, it replaces that runtime, and asks first while
 * work is running there (docs/Local-Engine-Turns.md 4.4).
 */
export function startSpaceOnThisComputer(projectId: string): Promise<DesktopSpaceStartOutcome> {
  if (startInFlight && startInFlight.projectId === projectId) {
    return startInFlight.promise;
  }
  const promise = runStart(projectId).finally(() => {
    if (startInFlight?.promise === promise) {
      setStartInFlight(null);
    }
  });
  setStartInFlight({ projectId, promise });
  return promise;
}

/** The status a start's outcome shows, as the Start action words it. */
export function describeDesktopSpaceStartOutcome(outcome: DesktopSpaceStartOutcome): {
  message: string;
  intent: "success" | "warning" | "error";
  durationMs: number;
} {
  switch (outcome.kind) {
    case "started":
      return { message: "Started this space on this computer.", intent: "success", durationMs: 3200 };
    case "unavailable":
      return { message: "Use Instafy Desktop to start this space on your computer.", intent: "warning", durationMs: 4500 };
    case "signed_out":
      return { message: "Sign in again to start this space on this computer.", intent: "error", durationMs: 4500 };
    case "failed":
      return { message: `Couldn't start this space on this computer: ${outcome.message}`, intent: "error", durationMs: 5000 };
  }
}

/**
 * Starting the open space on this computer from a control, with the outcome
 * as a status. `available` is false outside Desktop, where `start` is null.
 * `starting` is true while any start of the space is under way: this
 * control's, another's, or Studio's own for a turn that waits.
 */
export function useStartSpaceOnThisComputer(projectId: string | null): {
  available: boolean;
  starting: boolean;
  start: (() => void) | null;
} {
  const { showStatus } = useStatus();
  const starting = useSyncExternalStore(
    subscribeToStarts,
    () => projectId !== null && startInFlight?.projectId === projectId,
    () => false,
  );
  const start = useCallback(() => {
    if (projectId) {
      void startSpaceOnThisComputer(projectId).then((outcome) => {
        const status = describeDesktopSpaceStartOutcome(outcome);
        showStatus(status.message, status.intent, status.durationMs);
      });
    }
  }, [projectId, showStatus]);
  const available = canStartSpaceOnThisComputer();
  return { available, starting, start: available && projectId ? start : null };
}
