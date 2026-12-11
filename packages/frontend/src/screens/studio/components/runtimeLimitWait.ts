import { latestHostedLaunchRequestedAtMs } from "../../../runtime/utils/runtimeEntry";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import type { RunRecord } from "../../../types";
import { isRecord } from "../../../utils/isRecord";
import type { ChatMessage } from "../types";
import { extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { getControllerConversationNoticeKind } from "./controllerConversationNotice";
import { isRuntimeLimitWaitAlert, type AgentWaitingRuntimeLimit } from "./runtimeAlertPresentation";

/**
 * Whether a refusal by the team's runtime limit still holds: no hosted machine
 * was launched after it. A launch requested later means the space got past the
 * limit. A refusal without a time still counts.
 */
function isLiveRuntimeLimitWait(alert: unknown, launchRequestedAtMs: number | null): boolean {
  if (!isRecord(alert) || !isRuntimeLimitWaitAlert(alert)) {
    return false;
  }
  const alertAtMs = typeof alert.updatedAt === "string" ? Date.parse(alert.updatedAt) : Number.NaN;
  return launchRequestedAtMs === null || !Number.isFinite(alertAtMs) || alertAtMs >= launchRequestedAtMs;
}

/**
 * Whether the team's runtime limit holds this run back. The controller tells
 * the chat in a card and keeps the same refusal on the run (dispatch.rs), also
 * when it asked for the machine itself and this page did not. An open page gets
 * the card at once, and the run's copy when it next reads its runs.
 */
export function runWaitsOnRuntimeLimit(
  run: Pick<RunRecord, "id" | "metadata">,
  messages: readonly ChatMessage[],
  launchRequestedAtMs: number | null,
): boolean {
  return (
    isLiveRuntimeLimitWait(run.metadata?.runtimeAlert, launchRequestedAtMs) ||
    messages.some(
      (message) =>
        getControllerConversationNoticeKind(message) === "runtime_alert" &&
        extractRunIdFromMetadata(message.metadata) === run.id &&
        isLiveRuntimeLimitWait(message.metadata?.details, launchRequestedAtMs),
    )
  );
}

/**
 * The conversation's queued runs that the team's runtime limit holds back. No
 * liveness filter: the controller keeps such a message for 30 minutes
 * (runtime/limit_waits.rs), and a queued run reads as stale after five.
 */
export function runIdsWaitingOnRuntimeLimit(input: {
  runs: Record<string, RunRecord> | null | undefined;
  /** The conversation's controller id. */
  conversationId: string | null;
  messages: readonly ChatMessage[];
  runtimeStatuses: readonly ControllerRuntimeStatusEntry[];
}): string[] {
  const { conversationId, messages, runs, runtimeStatuses } = input;
  if (!conversationId) {
    return [];
  }
  const launchRequestedAtMs = latestHostedLaunchRequestedAtMs(runtimeStatuses);
  return Object.values(runs ?? {})
    .filter(
      (run) =>
        run.conversationId === conversationId &&
        run.status === "queued" &&
        runWaitsOnRuntimeLimit(run, messages, launchRequestedAtMs),
    )
    .map((run) => run.id)
    .sort();
}

/**
 * The limit the typing row names for the chat's live turns, or null. This
 * page's own refused request for a machine says which space holds the slot. A
 * message's refusal does not: everyone in the chat reads it, as they do the
 * card.
 */
export function resolveTurnRuntimeLimit(input: {
  /** The turn's machine is up (resolveTurnRuntimeReady). */
  turnRuntimeReady: boolean;
  /** This page's last request for a machine, when the limit refused it. */
  ensureLimit: AgentWaitingRuntimeLimit | null;
  activeRuns: readonly Pick<RunRecord, "id">[];
  /** runIdsWaitingOnRuntimeLimit */
  waitingRunIds: ReadonlySet<string>;
}): AgentWaitingRuntimeLimit | null {
  if (input.turnRuntimeReady) {
    return null;
  }
  if (input.ensureLimit?.limitReached) {
    return input.ensureLimit;
  }
  return input.activeRuns.some((run) => input.waitingRunIds.has(run.id))
    ? { limitReached: true, blockerProjectLabel: null, blockerRuntimeLabel: null }
    : null;
}
