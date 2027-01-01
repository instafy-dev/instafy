import { resolveLocalCapabilityArtifact } from "../../../capabilities/localCapabilityArtifactRegistry";
import { hasFailedRunMetadata } from "../../../conversations/runFailurePresentation";
import type { RunRecord } from "../../../types";
import type { ChatMessage } from "../types";
import { isUUID } from "../../../utils/uuid";
import { isRecoverableRuntimeStartAlert as runtimeStartAlertIsRecoverable, readRunsInstead } from "./runtimeAlertPresentation";
import { normalizeAssistantStatusText } from "./assistantStatusHeuristics";
import { isEmptyCommandExecution } from "./chatContentHelpers";
import {
  extractMessageDetails,
  getMessageType,
  isHiddenByPresentation,
  isNothingToReportLine,
  isTurnReplyNote,
} from "./chatMessageMetadata";
import { continuePromptIds, getControllerConversationNoticeKind, readChatRunStopNotice } from "./controllerConversationNotice";
import { isGenericProgressLabel, THREAD_ACTION_CARD_TYPES } from "./threadPreviewHelpers";
import { readEarlierAttempts, readPendingRetry, resolveAutomaticRetryFold } from "./automaticRetryFold";
import { resolveRoutedBrowserFold } from "./routedBrowserFold";
import { isRecord } from "../../../utils/isRecord";

function isLocalCapabilityStatusMessage(message: ChatMessage): boolean {
  const metadata = message.metadata && isRecord(message.metadata)
    ? (message.metadata as Record<string, unknown>)
    : null;
  if (!metadata) {
    return false;
  }
  if (isRecord(metadata["localCapability"])) {
    return true;
  }
  const kind = typeof metadata["kind"] === "string" ? metadata["kind"].trim().toLowerCase() : "";
  return kind === "local_capability_result";
}

export function extractLocalCapabilityArtifact(message: ChatMessage) {
  return resolveLocalCapabilityArtifact(message);
}

export function extractAgentJobId(message: Pick<ChatMessage, "metadata">): string | null {
  if (!message.metadata || !isRecord(message.metadata)) {
    return null;
  }
  const candidates = [message.metadata["jobId"], message.metadata["job_id"], message.metadata["jobID"]];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function extractMultiAgentPlanMetadata(message: ChatMessage): Record<string, unknown> | null {
  if (!message.metadata || !isRecord(message.metadata)) {
    return null;
  }
  const candidates = [message.metadata["multiAgentPlan"], message.metadata["multi_agent_plan"]];
  for (const candidate of candidates) {
    if (isRecord(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function extractMultiAgentPlanRole(message: ChatMessage): string | null {
  const plan = extractMultiAgentPlanMetadata(message);
  const role = typeof plan?.role === "string" ? plan.role.trim().toLowerCase() : "";
  return role || null;
}

function shouldHideMultiAgentWorkerMessage(message: ChatMessage): boolean {
  if (message.role !== "assistant" || extractMultiAgentPlanRole(message) !== "worker") {
    return false;
  }
  return true;
}

export function isWorkerInputQuestion(message: ChatMessage): boolean {
  const requestId = extractMessageDetails(message.metadata)?.userInputRequestId;
  return message.role === "assistant" && getMessageType(message) === "action_request"
    && typeof requestId === "string" && isUUID(requestId);
}

function isMultiAgentPlanMessage(message: ChatMessage): boolean {
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  if (messageType === "multi_agent_plan") {
    return true;
  }
  const plan = extractMultiAgentPlanMetadata(message);
  const planMessageType = typeof plan?.messageType === "string" ? plan.messageType.trim().toLowerCase() : "";
  return planMessageType === "multi_agent_plan";
}

function shouldHideByPresentationMetadata(message: ChatMessage): boolean {
  return isHiddenByPresentation(message);
}

function shouldHideRedundantMultiAgentSetupSummary(
  message: ChatMessage,
  planJobIds: Set<string>,
): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  if (messageType && messageType !== "status") {
    return false;
  }
  const jobId = extractAgentJobId(message);
  if (!jobId || !planJobIds.has(jobId)) {
    return false;
  }
  const metadata = message.metadata && isRecord(message.metadata)
    ? (message.metadata as Record<string, unknown>)
    : null;
  const outcome = typeof metadata?.outcome === "string" ? metadata.outcome.trim().toLowerCase() : "";
  if (outcome === "failed" || outcome === "failure" || outcome === "error") {
    return false;
  }
  return true;
}

function shouldHideMultiAgentPlanJobLifecycleMessage(
  message: ChatMessage,
  planJobIds: Set<string>,
): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const jobId = extractAgentJobId(message);
  if (!jobId || !planJobIds.has(jobId) || isMultiAgentPlanMessage(message)) {
    return false;
  }
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  if (["command_execution", "mcp_tool_call", "reasoning", "status", "token_usage"].includes(messageType)) {
    return true;
  }
  const metadata = message.metadata && isRecord(message.metadata)
    ? (message.metadata as Record<string, unknown>)
    : null;
  const kind = typeof metadata?.kind === "string" ? metadata.kind.trim().toLowerCase() : "";
  const outcome = typeof metadata?.outcome === "string" ? metadata.outcome.trim().toLowerCase() : "";
  return kind === "update" && (!outcome || outcome === "in_progress" || outcome === "running");
}

export function runMatchesThreadJobId(run: RunRecord, threadJobId: string): boolean {
  const normalizedThreadJobId = threadJobId.trim();
  if (!normalizedThreadJobId) {
    return false;
  }
  const metadata = run.metadata && isRecord(run.metadata) ? run.metadata : null;
  const candidates: unknown[] = [run.id];
  if (metadata) {
    candidates.push(metadata["jobId"], metadata["job_id"], metadata["jobID"], metadata["runId"], metadata["run_id"]);
    const details = metadata["details"];
    if (isRecord(details)) {
      candidates.push(details["jobId"], details["job_id"], details["jobID"], details["runId"], details["run_id"]);
    }
  }
  return candidates.some(
    (candidate) => typeof candidate === "string" && candidate.trim() === normalizedThreadJobId,
  );
}

function extractRunId(message: ChatMessage): string | null {
  const metadata = message.metadata && isRecord(message.metadata)
    ? (message.metadata as Record<string, unknown>)
    : null;
  if (!metadata) {
    return null;
  }
  const candidates: unknown[] = [metadata["runId"], metadata["run_id"]];
  const details = metadata["details"];
  if (isRecord(details)) {
    candidates.push(details["runId"], details["run_id"]);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

function isRecoverableRuntimeStartAlert(message: ChatMessage): boolean {
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  if (messageType !== "runtime_alert") {
    return false;
  }
  const details = extractMessageDetails(message.metadata);
  const reason = typeof details?.reason === "string" ? details.reason.trim().toLowerCase() : "";
  if (reason !== "runtime_not_ready") {
    return false;
  }
  return runtimeStartAlertIsRecoverable(details, message.content);
}

export function isAgentStatusMessage(message: ChatMessage): boolean {
  if (!message.metadata || !isRecord(message.metadata)) {
    return false;
  }
  const sourceValue = message.metadata["source"];
  if (typeof sourceValue !== "string") {
    return false;
  }
  return sourceValue.trim().toLowerCase() === "agent";
}

export function shouldRenderLocalCapabilityStatusAsTimeline(message: ChatMessage): boolean {
  return isLocalCapabilityStatusMessage(message) && !extractLocalCapabilityArtifact(message);
}

// Separate passive handoffs before grouping. They must not displace a turn’s
// last visible row or move it again when the first reply arrives.
export function selectChatMessageRows(messages: readonly ChatMessage[], viewerUserId: string | null) {
  const computerLabels = new Map<string, string>();
  const visible = messages.filter((message) => {
    if (!shouldDisplayChatMessage(message)) return false;
    if (getControllerConversationNoticeKind(message) !== "runtime_alert") return true;
    const details = extractMessageDetails(message.metadata);
    const fallback = readRunsInstead(details);
    if (details?.reason !== "runtime_not_ready" || fallback?.kind !== "computer") return true;
    const runId = extractRunId(message);
    if (!runId) return true;
    computerLabels.set(runId, viewerUserId && viewerUserId.toLowerCase() === fallback.ownerUserId
      ? "Keep your computer on" : "Running on the sender’s computer…");
    return false;
  });
  return { visible, computerLabels };
}

export function shouldDisplayChatMessage(message: ChatMessage): boolean {
  const rawMessageType = getMessageType(message);
  const messageType = rawMessageType?.trim().toLowerCase() ?? null;
  if (isNothingToReportLine(message)) {
    return true;
  }
  if (shouldHideByPresentationMetadata(message)) {
    return false;
  }
  if (shouldHideMultiAgentWorkerMessage(message) && !isWorkerInputQuestion(message)) {
    return false;
  }
  if (message.role === "assistant" && isGenericProgressLabel(message.content)) {
    return false;
  }
  // A reply with nothing in it shows nothing: a turn whose only output is a
  // browser card posts the card and an empty reply (runtime-agent
  // `post_only_the_card`), which the controller counts as no reply too.
  if (
    message.role === "assistant" &&
    !messageType &&
    !message.content.trim() &&
    !(Array.isArray(message.files) && message.files.length > 0)
  ) {
    return false;
  }
  if (
    !messageType &&
    message.role === "assistant" &&
    message.metadata &&
    isRecord(message.metadata)
  ) {
    const source = typeof message.metadata.source === "string" ? message.metadata.source.trim().toLowerCase() : "";
    const kind = typeof message.metadata.kind === "string" ? message.metadata.kind.trim().toLowerCase() : "";
    const outcome =
      typeof message.metadata.outcome === "string" ? message.metadata.outcome.trim().toLowerCase() : "";
    if (source === "agent" && kind === "update" && outcome === "in_progress") {
      return false;
    }
    if (kind === "workspace_commit") {
      return false;
    }
    const details =
      isRecord(message.metadata.details) ? (message.metadata.details as Record<string, unknown>) : null;
    const detailsKind =
      details && typeof details.kind === "string" ? details.kind.trim().toLowerCase() : "";
    if (detailsKind === "workspace_commit") {
      return false;
    }
  }
  if (messageType === "reasoning") {
    return false;
  }
  // A command that ran nothing ("/bin/bash -lc") has no row.
  if (messageType === "command_execution" && isEmptyCommandExecution(message)) {
    return false;
  }
  if (
    messageType === "status" &&
    message.role === "assistant" &&
    !isLocalCapabilityStatusMessage(message)
  ) {
    return false;
  }
  if (messageType === "token_usage") {
    return false;
  }
  if (messageType === "file_change") {
    const hasAttachedFiles = Array.isArray(message.files) && message.files.length > 0;
    if (!hasAttachedFiles) {
      return false;
    }
  }
  if (messageType === "status" && isAgentStatusMessage(message)) {
    const normalized = normalizeAssistantStatusText(message.content).toLowerCase();
    const looksLikeDrafting = normalized.includes("drafting response");
    const looksLikeSummary = normalized.includes("response summary") && normalized.includes("prepar");
    if (looksLikeDrafting || looksLikeSummary) {
      return false;
    }
  }
  return true;
}

export function shouldDisplayJobThreadMessage(message: ChatMessage): boolean {
  if (shouldDisplayChatMessage(message)) {
    return true;
  }
  const role = extractMultiAgentPlanRole(message);
  if (message.role !== "assistant" || role !== "worker" || !message.content.trim()) {
    return false;
  }
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  return messageType !== "reasoning" && messageType !== "status" && messageType !== "token_usage";
}

export function collapseLifecycleMessages(messages: ChatMessage[]): ChatMessage[] {
  if (messages.length === 0) {
    return messages;
  }

  const multiAgentPlanJobIds = new Set<string>();
  messages.forEach((message) => {
    if (!isMultiAgentPlanMessage(message)) {
      return;
    }
    const jobId = extractAgentJobId(message);
    if (jobId) {
      multiAgentPlanJobIds.add(jobId);
    }
  });

  const seen = new Set<string>();
  const runIdsWithLaterAgentOutput = new Set<string>();
  const next: ChatMessage[] = [];

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const messageType = getMessageType(message);
    const normalizedMessageType = messageType?.trim().toLowerCase() ?? "";
    const runId = extractRunId(message);
    if (shouldHideMultiAgentPlanJobLifecycleMessage(message, multiAgentPlanJobIds)) {
      continue;
    }
    if (shouldHideRedundantMultiAgentSetupSummary(message, multiAgentPlanJobIds)) {
      continue;
    }
    // Older controllers persisted expected cold-start notices as standalone
    // assistant messages. The active run already owns this state through the
    // Octo typing/activity row, so keep these legacy notices out of the
    // transcript too. A reconnect failure remains visible and actionable.
    if (isRecoverableRuntimeStartAlert(message)) {
      continue;
    }
    if (normalizedMessageType === "runtime_alert" && runId && runIdsWithLaterAgentOutput.has(runId)) {
      continue;
    }
    if (messageType === "command_execution" || messageType === "mcp_tool_call") {
      const details = extractMessageDetails(message.metadata);
      const itemId = details && typeof details.itemId === "string" ? details.itemId.trim() : "";
      if (itemId) {
        // The ID is the model's own, and another turn may use it again.
        const key = `${extractAgentJobId(message) ?? ""}:${messageType}:${itemId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
      }
    }
    if (
      message.role === "assistant" &&
      runId &&
      normalizedMessageType !== "runtime_alert" &&
      normalizedMessageType !== "run_cancellation"
    ) {
      const metadata = message.metadata && isRecord(message.metadata)
        ? (message.metadata as Record<string, unknown>)
        : null;
      const source = typeof metadata?.source === "string" ? metadata.source.trim().toLowerCase() : "";
      if (source !== "controller") {
        runIdsWithLaterAgentOutput.add(runId);
      }
    }
    next.push(message);
  }

  next.reverse();
  return next;
}

/**
 * The chat's rows from its collapsed messages. `turnOnItsWay` is whether a
 * turn of the chat is on its way, as the typing row and Stop read it: a
 * routed card whose browser turn handed the message over stands in for the
 * building turn before its hand-back came only while one is
 * (routedBrowserFold.ts).
 */
export function synthesizeAgentJobThreadMessages(
  collapsedAll: ChatMessage[],
  collapsedVisible: ChatMessage[],
  turnOnItsWay = false,
): ChatMessage[] {
  const threadTriggerTypes = new Set([
    "command_execution",
    "mcp_tool_call",
    "todo_list",
    "file_change",
    "web_search",
    "error",
  ]);

  const multiAgentWorkerJobIds = new Set<string>();
  // Turns with a note their runtime placed under the reply (isTurnReplyNote).
  // Only a turn row shows such a note, and the flat list shows no status, so
  // each of these turns is a row, also one that took no step: its first
  // message of Octo's the chat shows (its reply, as a rule) starts it.
  const replyNoteJobIds = new Set<string>();
  collapsedAll.forEach((message) => {
    const jobId = extractAgentJobId(message);
    if (jobId && isTurnReplyNote(message)) {
      replyNoteJobIds.add(jobId);
    }
    if (extractMultiAgentPlanRole(message) !== "worker") {
      return;
    }
    if (jobId) {
      multiAgentWorkerJobIds.add(jobId);
    }
  });

  // A turn sent again folds into the turn that replaced it.
  const retryFold = resolveAutomaticRetryFold(collapsedAll);
  // A message sent straight to the browser folds into its browser turn, and
  // a browser card leaves the chat once the browser opened for it.
  const routedFold = resolveRoutedBrowserFold(collapsedAll, turnOnItsWay);
  // A press of Continue is no message of the person's: its turn's row follows the stopped one.
  const hiddenIds = new Set([
    ...retryFold.hiddenPromptIds,
    ...routedFold.hiddenPromptIds,
    ...routedFold.settledCardIds,
    ...continuePromptIds(collapsedAll),
  ]);
  for (const [browserJobId, cardId] of routedFold.cardIdByBrowserJobId) {
    // The card says Octo is thinking until a turn that carries the message
    // on shows something: its browser turn, or the building turn that turn
    // handed the message to.
    const buildingJobIds = routedFold.buildingJobIdsByBrowserJobId.get(browserJobId);
    if (collapsedVisible.some((message) => {
      const jobId = extractAgentJobId(message);
      return message.id !== cardId && jobId !== null && (jobId === browserJobId || buildingJobIds?.has(jobId) === true);
    })) {
      hiddenIds.add(cardId);
    }
  }
  // Once the building turn has the message, nothing of the browser turn that
  // handed it over shows: the person reads their message, then that turn.
  if (routedFold.handedBackBuildRequestJobIds.size > 0) {
    for (const message of collapsedVisible) {
      const jobId = extractAgentJobId(message);
      if (jobId && routedFold.handedBackBuildRequestJobIds.has(jobId)) hiddenIds.add(message.id);
    }
  }
  const visible =
    hiddenIds.size > 0
      ? collapsedVisible.filter((message) => !hiddenIds.has(message.id))
      : collapsedVisible;

  const threadStartMessageIdByJobId = new Map<string, string>();
  const firstVisibleMessageIdByJobId = new Map<string, string>();
  // A card a run posts before its first step: the preview card of the
  // `instafy preview open` that is still running, say.
  const firstCardIdByJobId = new Map<string, string>();
  visible.forEach((message) => {
    if (isWorkerInputQuestion(message)) return;
    const jobId = extractAgentJobId(message);
    if (!jobId) {
      return;
    }
    if (multiAgentWorkerJobIds.has(jobId)) {
      return;
    }
    if (!firstVisibleMessageIdByJobId.has(jobId)) {
      firstVisibleMessageIdByJobId.set(jobId, message.id);
    }
    if (threadStartMessageIdByJobId.has(jobId)) {
      return;
    }
    const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
    if (THREAD_ACTION_CARD_TYPES.has(messageType) && !firstCardIdByJobId.has(jobId)) {
      firstCardIdByJobId.set(jobId, message.id);
    }
    const hasFileChanges = Array.isArray(message.files) && message.files.length > 0;
    const showsReplyNotes = message.role === "assistant" && replyNoteJobIds.has(jobId);
    // An automation's run with nothing to report is a row also when it took no
    // step: its line is a status, which only a row shows.
    // A space picker and its history fallback are one turn, even when the
    // runtime requested access directly without first running a tool.
    const spaceRequest = messageType === "action_request" && extractMessageDetails(message.metadata)?.spaceAccess === true;
    if (hasFileChanges || threadTriggerTypes.has(messageType) || spaceRequest || showsReplyNotes || isNothingToReportLine(message)) {
      threadStartMessageIdByJobId.set(jobId, message.id);
    }
  });
  // A run's card sits inside its turn, never as a message of its own above
  // it: a run that has a thread starts it where its first card is, when that
  // card came before its first step.
  for (const [jobId, cardId] of firstCardIdByJobId) {
    if (threadStartMessageIdByJobId.has(jobId)) {
      threadStartMessageIdByJobId.set(jobId, cardId);
    }
  }
  // The retry is a turn of its own, whatever it did, so its Details can hold
  // the attempt it replaced.
  const foldedJobIds = new Set<string>();
  const foldedFailureIds = new Set<string>();
  const pendingJobIds = new Set(retryFold.pendingJobIds);
  // The resend each of those failed turns stands for: its reply's draft grows
  // in that turn's row (placeReplyDrafts) until the resend shows a row.
  const pendingRetryByJobId = new Map<string, { autoRetryRunId?: string; autoRetryJobId?: string }>(
    Array.from(retryFold.pendingRetryRunIdByJobId, ([jobId, runId]) => [jobId, { autoRetryRunId: runId }]),
  );
  for (const [retryJobId, earlier] of retryFold.earlierAttemptByJobId) {
    const firstMessageId = firstVisibleMessageIdByJobId.get(retryJobId);
    if (!firstMessageId) {
      // The retry has written only what the chat does not show (its usage):
      // the failed turn keeps saying it is trying again.
      if (earlier.jobId) {
        pendingJobIds.add(earlier.jobId);
        pendingRetryByJobId.set(earlier.jobId, { ...pendingRetryByJobId.get(earlier.jobId), autoRetryJobId: retryJobId });
      }
      continue;
    }
    if (!threadStartMessageIdByJobId.has(retryJobId)) {
      threadStartMessageIdByJobId.set(retryJobId, firstMessageId);
    }
    if (earlier.jobId) {
      foldedJobIds.add(earlier.jobId);
    } else {
      foldedFailureIds.add(earlier.failureId);
    }
  }

  // A browser turn and each hand-back that took what it found back to the
  // building turn are one answer: the browser turn's row holds the
  // hand-back's messages too, so the person reads one line, one reply and
  // the card (routedBrowserFold.ts). A hand-back tried again lives in its
  // retry's Details, as any turn does, so only the try that replaced it
  // joins; a failure posted for a hand-back's run alone joins too, with its
  // Try again. A browser turn with no row (no step of it is loaded) leaves
  // its hand-back a row of its own.
  const rowJobIdByJoinedJobId = new Map<string, string>();
  const turnJobIdsByRowJobId = new Map<string, string[]>();
  const rowJobIdByJoinedFailureId = new Map<string, string>();
  const pendingHandBackByRowJobId = new Map<string, { runId: string | null }>();
  // A hand-back's run that ended before its job showed anything (a Stop in the gap after the
  // browser turn, say): the row is that run's, so a Stop of it reads "Stopped".
  const endedHandBackRunByRowJobId = new Map<string, string>();
  // Every job and run of a row's turns, by the row: a Stop of any of them is
  // that row's (foldStopNotices).
  const turnIdsByRowId = new Map<string, Set<string>>();
  for (const [browserJobId, handBacks] of routedFold.handBacksByBrowserJobId) {
    if (!threadStartMessageIdByJobId.has(browserJobId) || rowJobIdByJoinedJobId.has(browserJobId)) continue;
    const turnJobIds = [browserJobId];
    const handBackRunIds = new Set<string>();
    for (const handBack of handBacks) {
      if (handBack.runId) handBackRunIds.add(handBack.runId);
      if (!handBack.jobId || foldedJobIds.has(handBack.jobId) || turnJobIds.includes(handBack.jobId)) continue;
      turnJobIds.push(handBack.jobId);
      rowJobIdByJoinedJobId.set(handBack.jobId, browserJobId);
      threadStartMessageIdByJobId.delete(handBack.jobId);
    }
    turnJobIdsByRowJobId.set(browserJobId, turnJobIds);
    turnIdsByRowId.set(`agent-job-thread:${browserJobId}`, new Set([...turnJobIds, ...handBackRunIds]));
    for (const message of collapsedAll) {
      const runId = extractRunId(message);
      if (runId && handBackRunIds.has(runId) && isFailureWithoutJob(message) && !foldedFailureIds.has(message.id)) {
        rowJobIdByJoinedFailureId.set(message.id, browserJobId);
      }
    }
    // Sent, and its turn has shown nothing yet: the row stands for it. A
    // resend of a failed one is the retry's to show ("Trying again…").
    const newest = handBacks.at(-1);
    if (newest && !newest.jobId && !retryFold.hiddenPromptIds.has(newest.promptId)) {
      if (newest.runId && routedFold.handBackRunsEndedWithoutAJob.has(newest.runId)) {
        endedHandBackRunByRowJobId.set(browserJobId, newest.runId);
      } else {
        pendingHandBackByRowJobId.set(browserJobId, { runId: newest.runId });
      }
    }
  }

  if (threadStartMessageIdByJobId.size === 0 && multiAgentWorkerJobIds.size === 0) {
    return visible;
  }

  const threadMessagesByJobId = new Map<string, ChatMessage[]>();

  collapsedAll.forEach((message) => {
    // The owning chat carries this question directly, even before any worker
    // role metadata arrives. Do not duplicate it inside a synthesized trace.
    if (isWorkerInputQuestion(message)) return;
    // A browser card that left the chat leaves its turn too.
    if (routedFold.settledCardIds.has(message.id)) return;
    const ownJobId = extractAgentJobId(message);
    const jobId = ownJobId
      ? (rowJobIdByJoinedJobId.get(ownJobId) ?? ownJobId)
      : rowJobIdByJoinedFailureId.get(message.id);
    if (!jobId) {
      return;
    }
    if (!threadStartMessageIdByJobId.has(jobId)) {
      return;
    }
    const existing = threadMessagesByJobId.get(jobId);
    if (existing) {
      existing.push(message);
      return;
    }
    threadMessagesByJobId.set(jobId, [message]);
  });

  const output: ChatMessage[] = [];
  const insertedThreads = new Set<string>();

  visible.forEach((message) => {
    if (isWorkerInputQuestion(message)) {
      output.push(message);
      return;
    }
    if (foldedFailureIds.has(message.id) || rowJobIdByJoinedFailureId.has(message.id)) {
      return;
    }
    const jobId = extractAgentJobId(message);
    if (!jobId) {
      output.push(message);
      return;
    }
    // A hand-back's messages are in the row of the browser turn it continues.
    if (rowJobIdByJoinedJobId.has(jobId)) {
      return;
    }
    if (foldedJobIds.has(jobId)) {
      // The failed attempt lives in its retry's Details. A card it left asks
      // the person for something, so it stays where it was.
      if (THREAD_ACTION_CARD_TYPES.has((getMessageType(message) ?? "").trim().toLowerCase())) {
        output.push(message);
      }
      return;
    }
    if (multiAgentWorkerJobIds.has(jobId)) {
      // A lane's work stays behind the Team plan card, but a card that asks
      // the person for something (an input, a secret, an integration, a look
      // at a site) is theirs to answer: it stays in the main transcript.
      if (THREAD_ACTION_CARD_TYPES.has((getMessageType(message) ?? "").trim().toLowerCase())) {
        output.push(message);
      }
      return;
    }
    const startMessageId = threadStartMessageIdByJobId.get(jobId);
    if (!startMessageId) {
      output.push(message);
      return;
    }
    if (message.id !== startMessageId && !insertedThreads.has(jobId)) {
      output.push(message);
      return;
    }
    if (insertedThreads.has(jobId)) {
      return;
    }

    insertedThreads.add(jobId);
    const jobMessages = threadMessagesByJobId.get(jobId) ?? [message];
    const threadMessages = jobMessages;
    const startedAt = jobMessages.reduce((minTimestamp, candidate) => {
      if (typeof candidate.timestamp !== "number") {
        return minTimestamp;
      }
      return Math.min(minTimestamp, candidate.timestamp);
    }, message.timestamp);
    // The turns this row shows, oldest first: a browser turn and the
    // hand-back that went on from it, or the one turn.
    const turnJobIds = turnJobIdsByRowJobId.get(jobId) ?? [jobId];

    // Every try this turn replaced, oldest first: a retry that failed and was
    // tried again carries the tries before it too.
    const earlierAttempts: ChatMessage[][] = [];
    for (const turnJobId of turnJobIds) {
      const tries: ChatMessage[][] = [];
      const walked = new Set<string>([turnJobId]);
      for (let earlier = retryFold.earlierAttemptByJobId.get(turnJobId); earlier; ) {
        const failureId = earlier.failureId;
        const attempt = earlier.jobId
          ? (threadMessagesByJobId.get(earlier.jobId) ?? [])
          : collapsedAll.filter((candidate) => candidate.id === failureId);
        if (attempt.length > 0) {
          tries.unshift(attempt);
        }
        if (!earlier.jobId || walked.has(earlier.jobId)) {
          break;
        }
        walked.add(earlier.jobId);
        earlier = retryFold.earlierAttemptByJobId.get(earlier.jobId);
      }
      earlierAttempts.push(...tries);
    }
    // The row follows the newest of its turns: its live words, its run and
    // its Stop are that turn's.
    const newestJobId = turnJobIds.at(-1) ?? jobId;
    // It speaks as the agent that took that turn, as each of its messages
    // does: the chat names and draws the row by it, so a turn of any agent
    // reads as that agent's, not Octo's (turnRowAgent).
    const rowAgent = turnRowAgent(threadMessages, turnJobIds);
    const retryPendingJobId = turnJobIds.find((turnJobId) => pendingJobIds.has(turnJobId));
    const pendingHandBack = pendingHandBackByRowJobId.get(jobId);
    const endedHandBackRunId = endedHandBackRunByRowJobId.get(jobId);
    output.push({
      id: `agent-job-thread:${jobId}`,
      role: "assistant",
      content: "",
      timestamp: startedAt,
      messageType: "agent_job_thread",
      metadata: {
        messageType: "agent_job_thread",
        jobId: newestJobId,
        ...(rowAgent ? { agent: rowAgent } : {}),
        threadMessages,
        ...(turnJobIds.length > 1 ? { [TURN_JOB_IDS_METADATA_KEY]: turnJobIds } : {}),
        ...(earlierAttempts.length > 0 ? { earlierAttempts } : {}),
        ...(retryPendingJobId
          ? { autoRetryPending: true, ...pendingRetryByJobId.get(retryPendingJobId) }
          : {}),
        ...(pendingHandBack
          ? {
              [HAND_BACK_PENDING_METADATA_KEY]: true,
              ...(pendingHandBack.runId ? { [HAND_BACK_RUN_ID_METADATA_KEY]: pendingHandBack.runId } : {}),
            }
          : {}),
        ...(endedHandBackRunId ? { [HAND_BACK_RUN_ID_METADATA_KEY]: endedHandBackRunId } : {}),
      },
    });
  });

  return foldStopNotices(output, turnIdsByRowId);
}

/**
 * A Stop's notice joins the row of the turn it stopped, so a stopped turn is
 * one row: "Stopped · opened 5 pages on frame.work ›  Continue". It goes to the
 * newest row whose turn it names: the row's newest job, the hand-back that
 * ended before its job showed anything, the resend of a failed turn that
 * has shown nothing yet (the row's "Trying again…"), or any other turn of
 * the row (`turnIdsByRowId`). That last is a build Continue sent again,
 * which joined the row after the stopped one: the row goes on, and its Stop
 * says nothing more unless the row's newest turn was stopped too. As a row
 * of its own, it stood as "Stopped" under the reply that came. A notice no
 * row stands for (a turn stopped before it showed anything) keeps a row of
 * its own.
 */
function foldStopNotices(rows: ChatMessage[], turnIdsByRowId: ReadonlyMap<string, ReadonlySet<string>>): ChatMessage[] {
  const folded = new Set<string>();
  const next = [...rows];
  for (const notice of rows) {
    if (getControllerConversationNoticeKind(notice) !== "run_cancellation") continue;
    const stopped = readChatRunStopNotice(notice);
    for (let index = next.length - 1; index >= 0; index -= 1) {
      const row = next[index]!;
      if ((getMessageType(row) ?? "").trim().toLowerCase() !== "agent_job_thread") continue;
      const jobId = extractAgentJobId(row);
      const handBackRunId = readHandBackRunId(row);
      const retry = readPendingRetry(row);
      const turnIds = turnIdsByRowId.get(row.id);
      const named = Boolean(jobId && stopped.jobIds.includes(jobId)) ||
        Boolean(handBackRunId && stopped.runIds.includes(handBackRunId)) ||
        Boolean(retry?.jobId && stopped.jobIds.includes(retry.jobId)) ||
        Boolean(retry?.runId && stopped.runIds.includes(retry.runId)) ||
        [...stopped.jobIds, ...stopped.runIds].some((id) => turnIds?.has(id) === true);
      if (!named) continue;
      next[index] = { ...row, metadata: { ...(row.metadata ?? {}), [STOP_NOTICE_METADATA_KEY]: notice } };
      folded.add(notice.id);
      break;
    }
  }
  return folded.size > 0 ? next.filter((message) => !folded.has(message.id)) : rows;
}

/**
 * Metadata on a turn's row (`agent_job_thread`): the notice of the Stop of the
 * turn it shows (foldStopNotices). The row says who stopped it, when it was
 * someone else, and offers Continue.
 */
export const STOP_NOTICE_METADATA_KEY = "stopNotice";

/** The notice of the Stop of the turn a row shows, or null. */
export function readRowStopNotice(message: Pick<ChatMessage, "metadata">): ChatMessage | null {
  const notice = message.metadata && isRecord(message.metadata) ? message.metadata[STOP_NOTICE_METADATA_KEY] : null;
  return notice && isRecord(notice) && typeof notice.id === "string" ? (notice as unknown as ChatMessage) : null;
}

/**
 * Whether a row went on from the Stop it holds: Continue sent the stopped
 * build again, and that build (on its way, or at work) is the row's turn now,
 * which the Stop doesn't name. The row reads that build, not "Stopped".
 */
export function rowWentOnFromStop(message: ChatMessage): boolean {
  const notice = readRowStopNotice(message);
  if (!notice) return false;
  const stopped = readChatRunStopNotice(notice);
  const pending = readPendingHandBack(message);
  const retry = readPendingRetry(message);
  const runIds = pending ? [pending.runId] : [readHandBackRunId(message), retry?.runId];
  const jobIds = pending ? [] : [extractAgentJobId(message), retry?.jobId];
  return !runIds.some((runId) => runId && stopped.runIds.includes(runId)) &&
    !jobIds.some((jobId) => jobId && stopped.jobIds.includes(jobId));
}

/**
 * The turns a row says were stopped, or null: a turn's row that reads
 * "Stopped", or the notice's own, for turns that had shown nothing.
 */
export function readRowStop(row: ChatMessage): ReturnType<typeof readChatRunStopNotice> | null {
  const notice = getControllerConversationNoticeKind(row) === "run_cancellation" ? row
    : rowWentOnFromStop(row) ? null : readRowStopNotice(row);
  return notice && readChatRunStopNotice(notice);
}

/**
 * Metadata on a turn's row (`agent_job_thread`) that shows more than one turn:
 * a browser turn and the hand-back that went on from it, oldest first. The
 * row's `jobId` is the newest of them.
 */
export const TURN_JOB_IDS_METADATA_KEY = "turnJobIds";
/** Metadata on a browser turn's row whose hand-back was sent and has shown nothing yet. */
export const HAND_BACK_PENDING_METADATA_KEY = "handBackPending";
/**
 * The run of that hand-back, once the chat has its stored prompt, or of one that ended before
 * its job showed anything.
 */
export const HAND_BACK_RUN_ID_METADATA_KEY = "handBackRunId";

/** The turns a row shows, oldest first: its `turnJobIds`, else its one job. */
export function readTurnJobIds(message: Pick<ChatMessage, "metadata">): string[] {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const listed = metadata?.[TURN_JOB_IDS_METADATA_KEY];
  if (Array.isArray(listed)) {
    const ids = listed.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (ids.length > 0) return ids;
  }
  const jobId = extractAgentJobId(message as ChatMessage);
  return jobId ? [jobId] : [];
}

/**
 * What a row's run is read from: in a row of more than one turn, its newest
 * turn's messages alone, with any failure posted for that turn's run alone.
 * The turns before it are over, and the reply one of them ended on says
 * nothing of the newest: read as the row's, the row said it was done between
 * the building turn's steps, and a Stop then never read "Stopped".
 */
export function newestTurnMessages<T extends ChatMessage>(threadMessages: T[], turnJobIds: readonly string[]): T[] {
  if (turnJobIds.length < 2) return threadMessages;
  const newestJobId = turnJobIds[turnJobIds.length - 1];
  const newestRunIds = new Set(
    threadMessages
      .filter((candidate) => extractAgentJobId(candidate) === newestJobId)
      .map(extractRunId)
      .filter((runId): runId is string => runId !== null),
  );
  return threadMessages.filter((candidate) => {
    const jobId = extractAgentJobId(candidate);
    if (jobId) return jobId === newestJobId;
    const runId = extractRunId(candidate);
    return runId !== null && newestRunIds.has(runId);
  });
}

/**
 * The agent a turn's row speaks as (`metadata.agent` of the row): the one
 * stamped on its newest turn's messages, else on any of its messages, or null
 * when none names one. The controller stamps every message of a turn with the
 * agent its job was dispatched to, whichever agent it is and whatever AI it
 * runs on (docs/Local-Engine-Turns.md 5.7, 11.5), and the chat names and draws
 * a row by the agent on it (ConversationMessageRows): without one, a row read
 * as Octo's, whosever turn it was.
 */
function turnRowAgent(threadMessages: ChatMessage[], turnJobIds: readonly string[]): Record<string, unknown> | null {
  for (const messages of [newestTurnMessages(threadMessages, turnJobIds), threadMessages]) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const agent = stampedAgent(messages[index]!);
      if (agent) return agent;
    }
  }
  return null;
}

/** The agent an AI's message is stamped with, when it names one by its handle. */
function stampedAgent(message: ChatMessage): Record<string, unknown> | null {
  const metadata = message.role === "assistant" && isRecord(message.metadata) ? message.metadata : null;
  const agent = metadata && isRecord(metadata.agent) ? metadata.agent : null;
  const handle = typeof agent?.handle === "string" ? agent.handle.trim().replace(/^@/, "").trim() : "";
  return agent && handle ? agent : null;
}

/**
 * A browser turn's row whose hand-back was sent and has shown nothing yet:
 * the row stands for that hand-back's turn (its run, once known).
 */
export function readPendingHandBack(message: Pick<ChatMessage, "metadata">): { runId: string | null } | null {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  if (metadata?.[HAND_BACK_PENDING_METADATA_KEY] !== true) return null;
  return { runId: readHandBackRunId(message) };
}

/**
 * The run of a browser turn's row's hand-back that has shown nothing: one on its way
 * ({@link readPendingHandBack}), or one that ended before its job ran it.
 */
export function readHandBackRunId(message: Pick<ChatMessage, "metadata">): string | null {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const runId = metadata?.[HAND_BACK_RUN_ID_METADATA_KEY];
  return typeof runId === "string" && runId.trim() ? runId.trim() : null;
}

/** A failure posted for a run whose job never ran it. */
function isFailureWithoutJob(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    !extractAgentJobId(message) &&
    ((getMessageType(message) ?? "").trim().toLowerCase() === "error" || hasFailedRunMetadata(message.metadata))
  );
}

// Timeline rows never carry a conversation.reply notification (see the
// notification_conversation_reply trigger), so they need no acknowledgement.
const AGENT_JOB_THREAD_TIMELINE_TYPES = new Set([
  "command_execution",
  "mcp_tool_call",
  "todo_list",
  "web_search",
  "file_change",
  "token_usage",
  "reasoning",
  "runtime_alert",
  "run_cancellation",
  "runtime_switch",
  "agent_job_thread",
]);

/**
 * What was said in the turn a synthesized `agent-job-thread:<jobId>` row
 * presents, newest first. Empty for a message with a row of its own.
 */
export function agentJobThreadReplies(message: ChatMessage): ChatMessage[] {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  return [
    ...readEarlierAttempts(message).flat(),
    ...(Array.isArray(metadata?.threadMessages) ? (metadata.threadMessages as ChatMessage[]) : []),
  ].reverse().filter((candidate) => {
    if (!candidate || typeof candidate.id !== "string") return false;
    if (candidate.role !== "assistant" && candidate.role !== "user") return false;
    if (typeof candidate.content !== "string" || !candidate.content.trim()) return false;
    const type = (getMessageType(candidate) ?? "").trim().toLowerCase();
    return !type || !AGENT_JOB_THREAD_TIMELINE_TYPES.has(type);
  });
}

/**
 * Source message ids a synthesized `agent-job-thread:<jobId>` row presents,
 * newest first. The row's own id is synthetic, so without these the replies
 * shown inside it were never acknowledged and their notification banner
 * appeared later for a reply that was already on screen.
 */
export function agentJobThreadAcknowledgementIds(message: ChatMessage): string[] {
  const ids = agentJobThreadReplies(message).map((reply) => reply.id);
  // The notice of the Stop the row shows (foldStopNotices) is the chat's
  // newest message once the turn stopped: until it is read, Home lists the
  // chat as one with news, though its own row is gone.
  const stopNotice = readRowStopNotice(message);
  return [...new Set(stopNotice ? [stopNotice.id, ...ids] : ids)];
}
