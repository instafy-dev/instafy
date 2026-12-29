import { readRunLastMessage } from "../../../conversations/groupParticipation";
import type { ControllerAutomation } from "../../../sdk/instafy";
import type { RunRecord, RunStatus } from "../../../types";
import { isRecord } from "../../../utils/isRecord";
import { resolveExpectedSteerJobId } from "./composerSendMode";

const RUN_LABELS: Record<RunStatus, string> = {
  queued: "Turn queued",
  in_progress: "Turn running",
  awaiting_approval: "Awaiting approval",
  success: "Turn completed",
  failed: "Turn failed",
  canceled: "Turn canceled",
  merged: "Turn merged",
};

export function getAutomationScheduleLabel(automation: ControllerAutomation): string {
  if (automation.scheduleKind === "event") return "Paused draft";
  if (automation.supportIntake) {
    return automation.status === "paused" ? "Automation paused" : "Automation active";
  }
  if (automation.scheduleKind === "once" && automation.status === "paused" && !automation.nextRunAt && automation.lastRunAt) {
    // The scheduler records an attempt, not the outcome of the dispatched turn.
    return "One-time schedule finished";
  }
  return automation.status === "paused" ? "Schedule paused" : "Schedule active";
}

/** Whether the automation started this run, not merely its thread: a person can ask in the thread too. */
function isRunOfAutomation(automation: ControllerAutomation, run: RunRecord): boolean {
  if (run.projectId !== automation.projectId || run.runType !== "prompt") return false;
  if (!automation.conversationId || run.conversationId !== automation.conversationId) return false;
  const attribution = run.metadata?.automation;
  return Boolean(attribution) && typeof attribution === "object" && !Array.isArray(attribution) &&
    (attribution as Record<string, unknown>).id === automation.id;
}

export function getAutomationLatestRun(automation: ControllerAutomation, runs: Iterable<RunRecord>): RunRecord | null {
  const attemptedAt = automation.lastRunAt ? Date.parse(automation.lastRunAt) : null;
  let latest: RunRecord | null = null;
  let latestCreatedAt = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (!isRunOfAutomation(automation, run)) continue;
    const createdAt = run.createdAt ? Date.parse(run.createdAt) : Number.NaN;
    if (!Number.isFinite(createdAt) || (attemptedAt !== null && (!Number.isFinite(attemptedAt) || createdAt < attemptedAt))) continue;
    // Completion time cannot make an older attempt become the newest turn.
    if (createdAt > latestCreatedAt) {
      latest = run;
      latestCreatedAt = createdAt;
    }
  }
  return latest;
}

/** The job whose turn started this one for its team. */
function parentJobId(run: RunRecord): string {
  const plan = run.metadata?.multiAgentPlan;
  return isRecord(plan) && typeof plan.parentJobId === "string" ? plan.parentJobId : "";
}

/**
 * The automation's jobs that still work or wait. An earlier run can outlast a newer one, and a run
 * that started a team has ended while its agents work on in the thread.
 */
export function getAutomationUnfinishedJobs(automation: ControllerAutomation, runs: Iterable<RunRecord>): string[] {
  const jobs = new Map<string, RunRecord>();
  for (const run of runs) {
    const jobId = resolveExpectedSteerJobId(run);
    if (jobId && automation.conversationId && run.conversationId === automation.conversationId) jobs.set(jobId, run);
  }
  const startedByAutomation = (run: RunRecord): boolean => {
    const seen = new Set<RunRecord>();
    for (let next: RunRecord | undefined = run; next && !seen.has(next); next = jobs.get(parentJobId(next))) {
      if (isRunOfAutomation(automation, next)) return true;
      seen.add(next);
    }
    return false;
  };
  return [...jobs].flatMap(([jobId, run]) =>
    (run.status === "queued" || run.status === "in_progress" || run.status === "awaiting_approval") && startedByAutomation(run)
      ? [jobId] : []);
}

/**
 * Whether the time of a one-time schedule is over. Resuming it then starts it at once, which is
 * what Run now is for; the editor asks for a new time.
 */
export function isOneTimeScheduleOver(automation: ControllerAutomation, now = Date.now()): boolean {
  return automation.scheduleKind === "once" && Boolean(automation.runAt) && Date.parse(automation.runAt!) <= now;
}

/**
 * Whether the run of a one-time schedule is still to come. The schedule ends with its first run, so
 * Run now takes the place of the planned one.
 */
export function isOneTimeRunAhead(automation: ControllerAutomation, now = Date.now()): boolean {
  return automation.scheduleKind === "once" && automation.status === "active" &&
    automation.nextRunAt !== null && Date.parse(automation.nextRunAt) > now;
}

/**
 * Whether a run is being started. The controller locks the automation for it and unlocks it once
 * the run has started or could not, which takes a minute when a machine has to start first.
 */
export function isAutomationLaunching(automation: ControllerAutomation, now = Date.now()): boolean {
  return automation.lockedUntil !== null && Date.parse(automation.lockedUntil) > now;
}

/** How often the list is read again while a run is being started or should be any moment. */
export const AUTOMATIONS_QUICK_REFRESH_MS = 4_000;
/** The controller looks for due runs every 30 seconds, unless it still starts machines for the ones before. */
const DUE_RUN_GRACE_MS = 2 * 60_000;
const OVERDUE_REFRESH_MS = 60_000;
const LONGEST_REFRESH_MS = 60 * 60_000;

/** When to read the list again by itself: while a run is being started, and once the next is due. */
export function getAutomationsRefreshDelay(automations: readonly ControllerAutomation[], now = Date.now()): number | false {
  const delays = automations.flatMap((automation) => {
    if (isAutomationLaunching(automation, now)) return [AUTOMATIONS_QUICK_REFRESH_MS];
    if (automation.status !== "active" || !automation.nextRunAt) return [];
    const wait = Date.parse(automation.nextRunAt) - now;
    return [wait < -DUE_RUN_GRACE_MS ? OVERDUE_REFRESH_MS : Math.max(wait, AUTOMATIONS_QUICK_REFRESH_MS)];
  });
  return delays.length > 0 && Math.min(...delays, LONGEST_REFRESH_MS);
}

export function getAutomationRunPresentation(run: RunRecord) {
  const message = readRunLastMessage(run);
  const characters = Array.from(message);
  return {
    label: RUN_LABELS[run.status],
    tone: run.status === "failed" ? "danger" as const : "muted" as const,
    // A run can complete without a summary and retain its previous progress
    // message. This field does not prove a final answer or a task outcome.
    summaryLabel: "Latest update",
    summary: characters.length > 400 ? `${characters.slice(0, 400).join("")}…` : message,
  };
}
