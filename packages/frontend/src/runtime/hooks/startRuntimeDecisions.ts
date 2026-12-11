import type { ControllerRuntimeStatusEntry, StartRuntimeParams } from "../../sdk/instafy";
import { getRuntimeSizePreference } from "../runtimeSizePreference";
import { isHostedRuntime, resolveStalledHostedLaunch } from "../utils/runtimeEntry";

/**
 * The request behind Machines' Start for a listed hosted runtime.
 *
 * A launch that never came up is handed back by a plain start, so Start on
 * it would do nothing. For one past the stalled bound the request asks the
 * controller to replace it; every other start is unchanged.
 */
export function resolveStartRuntimeParams(
  projectId: string,
  entry: ControllerRuntimeStatusEntry,
  nowMs: number,
): StartRuntimeParams {
  return {
    projectId,
    runtimeId: entry.runtimeId,
    displayName: entry.displayName ?? undefined,
    originMode: entry.origin?.mode ?? undefined,
    originProtocols: entry.origin?.protocols ?? undefined,
    originMetadata: entry.origin?.metadata ?? undefined,
    // The size chosen for the space. A machine that is up keeps its own.
    metadata: { sizeId: getRuntimeSizePreference(projectId) },
    ...(resolveStalledHostedLaunch(entry, nowMs) ? { replaceStalledLaunch: true } : {}),
  };
}

/**
 * The machine that a request for a hosted one names: the one picked for the
 * space, or on a person's retry the one whose start hangs. Null when there is
 * none to name: the request then goes by the name of the space's own machine.
 */
export function resolveHostedMachineToStart(
  entries: readonly ControllerRuntimeStatusEntry[],
  options: {
    replaceStalledLaunch: boolean;
    /** A machine not to name (EnsureHostedRuntimeOptions.insteadOf). */
    insteadOf: string | null;
  },
  nowMs: number,
): ControllerRuntimeStatusEntry | null {
  const hosted = entries.filter(
    (entry) => Boolean(entry) && isHostedRuntime(entry) && entry.runtimeId !== options.insteadOf,
  );
  const picked = hosted.find((entry) => entry.isPreferred) ?? null;
  if (!options.replaceStalledLaunch || resolveStalledHostedLaunch(picked, nowMs)) {
    return picked;
  }
  return hosted.find((entry) => resolveStalledHostedLaunch(entry, nowMs)) ?? picked;
}
