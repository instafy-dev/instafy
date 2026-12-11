import type { ControllerRuntimeStatusEntry } from "../../sdk/instafy";
import { isHostedRuntime, runtimeEntryIsReady, runtimeEntryIsUpOrStarting } from "../utils/runtimeEntry";

/** "auto" with no pick, and while another machine stands in for the picked one. */
export type EffectiveRuntimeSource = "session" | "preference" | "auto";

export function sortRuntimeStatuses(
  entries: ControllerRuntimeStatusEntry[],
  preferCloudFirst: boolean,
): ControllerRuntimeStatusEntry[] {
  const healthOrder: Record<ControllerRuntimeStatusEntry["health"], number> = {
    online: 0,
    idle: 1,
    offline: 2,
  };
  return [...entries].sort((a, b) => {
    const diff = healthOrder[a.health] - healthOrder[b.health];
    if (diff !== 0) {
      return diff;
    }
    if (preferCloudFirst && a.isLocal !== b.isLocal) {
      return a.isLocal ? 1 : -1;
    }
    const labelA = a.displayName ?? a.runtimeId;
    const labelB = b.displayName ?? b.runtimeId;
    // Computers share a display name, and the list's own order changes with
    // every heartbeat.
    return labelA.localeCompare(labelB) || a.runtimeId.localeCompare(b.runtimeId);
  });
}

export function resolvePreferredRuntimeEntry(
  runtimeStatuses: ControllerRuntimeStatusEntry[],
  preferredRuntimeId: string | null,
) {
  if (!preferredRuntimeId) {
    return null;
  }
  return runtimeStatuses.find((entry) => entry.runtimeId === preferredRuntimeId) ?? null;
}

export function resolveSessionRuntimeEntry(
  runtimeStatuses: ControllerRuntimeStatusEntry[],
  sessionRuntimeId: string | null,
) {
  if (!sessionRuntimeId) {
    return null;
  }
  return runtimeStatuses.find((entry) => entry.runtimeId === sessionRuntimeId) ?? null;
}

export function resolveReadyRuntimeEntries(runtimeStatuses: ControllerRuntimeStatusEntry[]) {
  return runtimeStatuses.filter((entry) => runtimeEntryIsReady(entry));
}

export function resolveRecommendedCloudRuntime(
  readyRuntimeEntries: ControllerRuntimeStatusEntry[],
) {
  const readyCloudRuntimes = readyRuntimeEntries.filter((entry) => !entry.isLocal);
  if (readyCloudRuntimes.length === 0) {
    return null;
  }
  return sortRuntimeStatuses(readyCloudRuntimes, true)[0] ?? null;
}

/**
 * The machine the page goes by, the one that does the space's work: the
 * session's (the Shared Browser's) while it is up or starting, else the picked
 * one while that is, else another that is up, a hosted one first, as the
 * controller leaves the space's messages to that one then
 * (runtime/picked_runtime.rs). With none up it is the session's or the picked
 * one again. Both choices stay: each message names its machine.
 *
 * A hosted machine also goes off by itself when it is idle, and the next
 * message starts it. The page would move to the person's computer and back each
 * time, so that one stands in only once a start was refused: this page's own
 * request, or one on the controller's record, which leaves the machine
 * `requested` with no launch. Another hosted one always does: the page asks for
 * none while the space has one.
 */
export function resolveEffectiveRuntimeSelection(args: {
  sessionRuntimeId: string | null;
  sessionRuntimeEntry: ControllerRuntimeStatusEntry | null;
  preferredRuntimeId: string | null;
  preferredRuntimeEntry: ControllerRuntimeStatusEntry | null;
  readyRuntimeEntries: ControllerRuntimeStatusEntry[];
  /** This page's last request for a hosted machine was refused or failed. */
  hostedRuntimeRefused: boolean;
}): {
  effectiveRuntimeId: string | null;
  effectiveRuntimeSource: EffectiveRuntimeSource;
} {
  const {
    hostedRuntimeRefused,
    preferredRuntimeEntry,
    preferredRuntimeId,
    readyRuntimeEntries,
    sessionRuntimeEntry,
    sessionRuntimeId,
  } = args;
  const bySession = { effectiveRuntimeId: sessionRuntimeId, effectiveRuntimeSource: "session" } as const;
  const byPick = { effectiveRuntimeId: preferredRuntimeId, effectiveRuntimeSource: "preference" } as const;
  if (sessionRuntimeId && runtimeEntryIsUpOrStarting(sessionRuntimeEntry)) {
    return bySession;
  }
  if (preferredRuntimeId && runtimeEntryIsUpOrStarting(preferredRuntimeEntry)) {
    return byPick;
  }
  if (!sessionRuntimeId && !preferredRuntimeId) {
    return { effectiveRuntimeId: null, effectiveRuntimeSource: "auto" };
  }
  // A message names the picked one before the session's.
  const off = preferredRuntimeId ? preferredRuntimeEntry : sessionRuntimeEntry;
  const startRefused = hostedRuntimeRefused || (off?.status === "requested" && !off.launchRequestedAt);
  const onlySleeps = off !== null && isHostedRuntime(off) && !startRefused;
  const up = readyRuntimeEntries.filter(
    (entry) => runtimeEntryIsUpOrStarting(entry) && (!onlySleeps || isHostedRuntime(entry)),
  );
  const standIn = resolveRecommendedCloudRuntime(up) ?? sortRuntimeStatuses(up, true)[0];
  if (standIn) {
    return { effectiveRuntimeId: standIn.runtimeId, effectiveRuntimeSource: "auto" };
  }
  return sessionRuntimeId ? bySession : byPick;
}

/** The page goes by the picked machine, which is not up. */
export function resolveWaitingForPreferredRuntime(args: {
  effectiveRuntimeSource: EffectiveRuntimeSource;
  preferredRuntimeEntry: ControllerRuntimeStatusEntry | null;
}) {
  return args.effectiveRuntimeSource === "preference" && !runtimeEntryIsReady(args.preferredRuntimeEntry);
}

export function resolveRuntimeReady(args: {
  waitingForPreferredRuntime: boolean;
  effectiveRuntimeSource: EffectiveRuntimeSource;
  sessionRuntimeEntry: ControllerRuntimeStatusEntry | null;
  preferredRuntimeEntry: ControllerRuntimeStatusEntry | null;
  readyRuntimeEntries: ControllerRuntimeStatusEntry[];
}) {
  const {
    waitingForPreferredRuntime,
    effectiveRuntimeSource,
    sessionRuntimeEntry,
    preferredRuntimeEntry,
    readyRuntimeEntries,
  } = args;
  if (waitingForPreferredRuntime) {
    return false;
  }
  if (effectiveRuntimeSource === "session") {
    return runtimeEntryIsReady(sessionRuntimeEntry);
  }
  if (effectiveRuntimeSource === "preference") {
    return runtimeEntryIsReady(preferredRuntimeEntry);
  }
  return readyRuntimeEntries.length > 0;
}

export function resolveHasLocalRuntime(runtimeStatuses: ControllerRuntimeStatusEntry[]) {
  return runtimeStatuses.some((entry) => entry.isLocal);
}

export function resolveSelectedLocalRuntimeId(args: {
  sessionRuntimeEntry: ControllerRuntimeStatusEntry | null;
  preferredRuntimeEntry: ControllerRuntimeStatusEntry | null;
}) {
  const selectedRuntime = args.sessionRuntimeEntry ?? args.preferredRuntimeEntry;
  if (!selectedRuntime || !selectedRuntime.isLocal) {
    return null;
  }
  return selectedRuntime.runtimeId;
}

export function resolveShouldPromptCloudFallback(args: {
  preferredPromptDismissed: boolean;
  sessionRuntimeId: string | null;
  waitingForPreferredRuntime: boolean;
  runtimeReady: boolean;
  readyRuntimeCount: number;
  preferredRuntimeId: string | null;
  hasLocalRuntime: boolean;
}) {
  const {
    preferredPromptDismissed,
    sessionRuntimeId,
    waitingForPreferredRuntime,
    runtimeReady,
    readyRuntimeCount,
    preferredRuntimeId,
    hasLocalRuntime,
  } = args;
  if (preferredPromptDismissed) {
    return false;
  }
  if (sessionRuntimeId) {
    return false;
  }
  if (waitingForPreferredRuntime) {
    return true;
  }
  if (!runtimeReady && readyRuntimeCount === 0) {
    if (preferredRuntimeId) {
      return true;
    }
    if (hasLocalRuntime) {
      return true;
    }
    return false;
  }
  return false;
}

export function resolveLastReadyHostedRuntime(args: {
  activeProjectId: string | null;
  sessionRuntimeEntry: ControllerRuntimeStatusEntry | null;
  preferredRuntimeEntry: ControllerRuntimeStatusEntry | null;
  readyRuntimeEntries: ControllerRuntimeStatusEntry[];
}) {
  const {
    activeProjectId,
    sessionRuntimeEntry,
    preferredRuntimeEntry,
    readyRuntimeEntries,
  } = args;
  if (!activeProjectId) {
    return null;
  }
  const selectedReadyRuntime =
    [sessionRuntimeEntry, preferredRuntimeEntry].find(
      (entry) =>
        Boolean(entry) &&
        isHostedRuntime(entry as ControllerRuntimeStatusEntry) &&
        runtimeEntryIsReady(entry as ControllerRuntimeStatusEntry),
    ) ?? null;
  const readyHostedRuntime =
    selectedReadyRuntime ??
    readyRuntimeEntries.find((entry) => isHostedRuntime(entry)) ??
    null;
  if (!readyHostedRuntime?.runtimeId) {
    return null;
  }
  return {
    projectId: activeProjectId,
    runtimeId: readyHostedRuntime.runtimeId,
  };
}
