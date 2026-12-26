import { readRunInterruption, readRunInterruptionIdentity } from "../conversations/runInterruption";
import { namesTurnEngineAccessMode } from "../features/frontendFeatureModule";
import type { RunRecord } from "../types";

export const UNEXPECTED_HOSTED_RUNTIME_RECOVERY_WINDOW_MS = 20_000;

// Someone stopped the machine on purpose: Stop, Remove, or another space
// taking over its slot.
const USER_RUNTIME_STOP_REASONS = new Set([
  "user_stop",
  "user_remove",
  "runtime_limit_takeover",
  "browser_session_runtime_limit_takeover",
]);

// Deliberate platform stops: auto-restarting would either undo the pause
// (idle), immediately die again (credits_exhausted), or run straight back
// into the same memory wall (oom_killed). The machine wakes via the normal
// ensure path when a message needs the machine or someone presses Start.
const PLATFORM_HOLD_STOP_REASONS = new Set(["idle", "credits_exhausted", "oom_killed"]);

const MANUAL_RUNTIME_STOP_REASONS = new Set([
  ...USER_RUNTIME_STOP_REASONS,
  ...PLATFORM_HOLD_STOP_REASONS,
]);

// The controller stopped this space's idle machine because another space in
// the organization was waiting for the hosted runtime slot. Relaunching it
// straight away would take the slot back from the space it was handed to, so
// the client waits for its user (or its own queued work) instead. The second
// spelling is what controllers before the reason was renamed publish.
const RUNTIME_LIMIT_RECLAIM_STOP_REASONS = new Set([
  "runtime_limit_reclaim",
  "idle_runtime_limit_reclaim",
]);

export type HostedRuntimeLifecycleEventKind = "origin.expired" | "runtime.stopped";

export interface HostedRuntimeLifecycleEventDetail {
  kind: HostedRuntimeLifecycleEventKind;
  projectId: string | null;
  reason?: string | null;
  /**
   * Whether this client has work of its own in the stopped space: a queued
   * message or a turn in flight (including jobs the stop requeued). Only a
   * reclaim stop consults it.
   */
  hasPendingWork?: boolean;
}

export function isRuntimeLimitReclaimStopReason(reason: string | null | undefined): boolean {
  return RUNTIME_LIMIT_RECLAIM_STOP_REASONS.has(reason?.trim().toLowerCase() ?? "");
}

/**
 * A stop someone chose: Stop, Remove, or taking over the machine's slot for
 * another space. Both takeovers are a person's click. The automatic
 * browser-session recycle reuses `runtime_limit_takeover` and stops only a
 * machine without a live lease, but its requeue can still take a queued job
 * aimed at that machine, or a leased job whose lease expired, and when such a
 * turn expires it counts as a person's stop too.
 */
export function isPersonRuntimeStopReason(reason: string | null | undefined): boolean {
  return USER_RUNTIME_STOP_REASONS.has(reason?.trim().toLowerCase() ?? "");
}

/**
 * The hold a stop puts on its space in a tab that did not make it, so that
 * tab does not start the machine again: a person's stop holds like Stop does
 * in the tab that pressed it, a platform stop (idle, credits, memory) like an
 * idle pause, every time it comes. Reclaim stops are held where they are
 * handled, and any other reason leaves recovery to decide. Only platform
 * stops are published to other tabs today; the controller records a person's
 * stop without a runtime.stopped event, so "manual_stop" applies once it
 * sends one.
 */
export function resolveRuntimeStopHold(
  reason: string | null | undefined,
): "manual_stop" | "idle_pause" | null {
  if (isPersonRuntimeStopReason(reason)) {
    return "manual_stop";
  }
  const normalizedReason = reason?.trim().toLowerCase() ?? "";
  if (PLATFORM_HOLD_STOP_REASONS.has(normalizedReason)) {
    return "idle_pause";
  }
  return null;
}

const PENDING_RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "in_progress",
  "awaiting_approval",
]);

/**
 * A queued message or a turn still open in `projectId`, as this client knows
 * it, that a hosted machine could take. A turn a turn engine runs, such as a
 * person's own Claude Code, runs only on that person's own computer, so its
 * run is no hosted machine's work, also while it waits for that computer
 * (docs/Local-Engine-Turns.md 11.7).
 */
export function hasPendingRunInProject(
  runs: Record<string, RunRecord> | null | undefined,
  projectId: string | null | undefined,
): boolean {
  const normalizedProjectId = projectId?.trim() ?? "";
  if (!normalizedProjectId || !runs) {
    return false;
  }
  return Object.values(runs).some(
    (run) =>
      run?.projectId === normalizedProjectId &&
      PENDING_RUN_STATUSES.has(run.status) &&
      !namesTurnEngineAccessMode(run.metadata),
  );
}

/**
 * When the latest person's stop this client knows of in `projectId` was made,
 * by the controller's clock, or null. Such a stop records itself on the turn
 * it put back in the queue (readRunInterruption), and the record counts while
 * the controller still keeps that turn for a machine (`resumeBy` is ahead).
 * The controller publishes no `runtime.stopped` for a person's stop, so in a
 * tab that did not make it this record is what tells the stop from a machine
 * that was lost.
 *
 * The record stays queued until a machine takes the turn again, so it also
 * outlives a person's request for a machine. `overriddenBy` leaves out the
 * stops such a request has overridden: one dated at or before
 * `supersededAtMs` (personStopsSupersededAtMs), or before
 * `launchRequestedAtMs`, a hosted launch requested since. Both are on the
 * controller's clock, as `interruptedAt` is.
 */
export function latestPersonInterruptionAtMs(
  runs: Record<string, RunRecord> | readonly RunRecord[] | null | undefined,
  projectId: string | null | undefined,
  nowMs: number,
  overriddenBy?: { supersededAtMs?: number | null; launchRequestedAtMs?: number | null },
): number | null {
  const normalizedProjectId = projectId?.trim() ?? "";
  if (!normalizedProjectId || !runs) {
    return null;
  }
  const records: readonly RunRecord[] = Array.isArray(runs) ? runs : Object.values(runs);
  let latestMs: number | null = null;
  for (const run of records) {
    if (run?.projectId !== normalizedProjectId) {
      continue;
    }
    const interruption = readRunInterruption(run);
    if (
      !interruption ||
      !isPersonRuntimeStopReason(interruption.reason) ||
      interruption.resumeByMs === null ||
      interruption.resumeByMs <= nowMs
    ) {
      continue;
    }
    const interruptedAtMs = Date.parse(readRunInterruptionIdentity(run)?.interruptedAt ?? "");
    if (
      !Number.isFinite(interruptedAtMs) ||
      interruptedAtMs <= (overriddenBy?.supersededAtMs ?? Number.NEGATIVE_INFINITY) ||
      interruptedAtMs < (overriddenBy?.launchRequestedAtMs ?? Number.NEGATIVE_INFINITY)
    ) {
      continue;
    }
    latestMs = latestMs === null ? interruptedAtMs : Math.max(latestMs, interruptedAtMs);
  }
  return latestMs;
}

export interface ResolveHostedRuntimeRecoveryInput {
  activeProjectId: string | null;
  runtimeControllerEnabled: boolean;
  projectReadyForRuntime: boolean;
  runtimeReady: boolean;
  hostedRuntimeEnsuring: boolean;
  hasHostedRuntimeInProgress: boolean;
  hasLocalRuntime: boolean;
  /**
   * A stop someone chose holds the space in this tab: its own Stop or Remove
   * (the manual hold), or an idle pause. The loss that follows is that stop.
   */
  stopHeld?: boolean;
  eventProjectId: string | null;
  eventAgeMs: number | null;
  maxEventAgeMs?: number;
}

export function shouldTrackHostedRuntimeLifecycleEvent(
  detail: HostedRuntimeLifecycleEventDetail,
): boolean {
  const projectId = detail.projectId?.trim() ?? "";
  if (!projectId) {
    return false;
  }
  if (detail.kind === "origin.expired") {
    return true;
  }
  const normalizedReason = detail.reason?.trim().toLowerCase() ?? "";
  if (isRuntimeLimitReclaimStopReason(normalizedReason)) {
    return detail.hasPendingWork === true;
  }
  return !MANUAL_RUNTIME_STOP_REASONS.has(normalizedReason);
}

export function shouldAttemptUnexpectedHostedRuntimeRecovery(
  input: ResolveHostedRuntimeRecoveryInput,
): boolean {
  const activeProjectId = input.activeProjectId?.trim() ?? "";
  const eventProjectId = input.eventProjectId?.trim() ?? "";
  if (!activeProjectId || !eventProjectId || activeProjectId !== eventProjectId) {
    return false;
  }
  if (!input.runtimeControllerEnabled || !input.projectReadyForRuntime || input.stopHeld === true) {
    return false;
  }
  if (
    input.runtimeReady ||
    input.hostedRuntimeEnsuring ||
    input.hasHostedRuntimeInProgress ||
    input.hasLocalRuntime
  ) {
    return false;
  }
  if (typeof input.eventAgeMs !== "number" || !Number.isFinite(input.eventAgeMs) || input.eventAgeMs < 0) {
    return false;
  }
  const maxAgeMs = input.maxEventAgeMs ?? UNEXPECTED_HOSTED_RUNTIME_RECOVERY_WINDOW_MS;
  return input.eventAgeMs <= maxAgeMs;
}
