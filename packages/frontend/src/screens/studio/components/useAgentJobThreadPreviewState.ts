import { type CSSProperties, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { useRuntime } from "../../../runtime/useRuntime";
import type { RunRecord } from "../../../types";
import type { ChatMessage } from "../types";
import type { AgentJobThreadPreviewLayoutProps } from "./AgentJobThreadPreviewLayout";
import { readTurnSave } from "./agentHandoffDraft";
import {
  extractAgentJobId,
  isAgentStatusMessage,
  newestTurnMessages,
  readHandBackRunId,
  readPendingHandBack,
  readRowStopNotice,
  readTurnJobIds,
  runMatchesThreadJobId,
  shouldDisplayChatMessage,
} from "./chatMessagePresentation";
import { extractMessageDetails, getMessageType, isTurnReplyNote } from "./chatMessageMetadata";
import { getControllerConversationNoticeKind, readChatRunStopNotice } from "./controllerConversationNotice";
import { normalizeAssistantStatusText } from "./assistantStatusHeuristics";
import { isThreadPreviewUnresolved } from "./threadPreviewState";
import {
  isThreadPreviewRunInFlight,
  resolveThreadPreviewMessages,
} from "./threadPreviewRunData";
import { resolveTerminalProxyErrorMessage } from "./threadPreviewProxyError";
import {
  coerceThreadMessages,
  isGenericProgressLabel,
  looksLikeTerminalProgressLabel,
  resolveThreadRunStatusFromMessages,
  THREAD_ACTION_CARD_TYPES,
  THREAD_RECENT_ACTIVITY_WINDOW_MS,
} from "./threadPreviewHelpers";
import { resolveThreadPreviewSafeInsetPx } from "./threadPreviewGeometry";
import { resolveSpineToneFromStatus } from "./ThreadSpine";
import { readTurnStepsRecord, summarizeTurnActivity, THINKING_LINE, type TurnActivityPhase } from "./turnActivity";
import { skillSetupProgress } from "./skillSetupProgress";
import { ChatRuntimeActivityContext } from "./chatRuntimeActivityContext";
import { useTurnBrowserApproval } from "./turnBrowserApproval";
import { isAutomaticRetryPending, readEarlierAttempts, readPendingRetry } from "./automaticRetryFold";
import type { EarlierAttemptDetails } from "./AgentJobThreadPreviewLayout";
import {
  hasFailedRunMetadata,
  resolveRunFailurePresentation,
  resolveRunFailureRetrySource,
  turnEngineStartingLine,
} from "../../../conversations/runFailurePresentation";
import { isInProgressRunStale, isQueuedRunStale } from "../../../conversations/runLiveness";
import { earlierTurnWaitingLine } from "../../../conversations/messageTurns";
import { readTurnReplyDraft } from "../../../conversations/replyDrafts";
import { useRunFailureRetry } from "./RunFailureNotice";
import { isRecord } from "../../../utils/isRecord";
import { WAITING_FOR_ANOTHER_CHAT_LINE } from "./runtimeAlertPresentation";
import { useWaitingForAnotherChat } from "./useWaitingForAnotherChat";

const CHAT_SPINE_GUTTER_PX = 26;
// Steps are the activity line's and Details'; they are never update rows.
const STEP_MESSAGE_TYPES = new Set(["command_execution", "mcp_tool_call", "web_search", "file_change"]);
// Cards ask the person for something or show what the turn made: they stay in
// the turn's default view, never behind Details.
const CARD_MESSAGE_TYPES = new Set([...THREAD_ACTION_CARD_TYPES, "multi_agent_plan"]);
const CANCELLED_STATUSES = new Set(["canceled", "cancelled"]);

type ConversationMessagesLike = { messages?: readonly ChatMessage[] } | null | undefined;

/**
 * Where a row reads its Stops from: the open chat, the thread's own when it is
 * another, and the notice folded into the row itself. The first two keep only
 * the chat's newest messages, so an older turn has just the last.
 */
function conversationsToRead(
  active: ConversationMessagesLike, thread: ConversationMessagesLike, row: ChatMessage,
): ConversationMessagesLike[] {
  const held = readRowStopNotice(row);
  return [active, ...(thread && thread !== active ? [thread] : []), ...(held ? [{ messages: [held] }] : [])];
}

/**
 * Whether someone stopped a run (Take over, Stop): its record says canceled,
 * or a stop notice of the chat names it, by its run or by its job.
 */
function stoppedByAnyone(
  target: { runId: string | null; jobId: string | null },
  runs: Readonly<Record<string, RunRecord>> | null | undefined,
  conversations: readonly ConversationMessagesLike[],
): boolean {
  const { runId, jobId } = target;
  if (!runId && !jobId) {
    return false;
  }
  if (Object.values(runs ?? {}).some((run) => run.status === "canceled" &&
    ((runId !== null && run.id === runId) || (jobId !== null && runMatchesThreadJobId(run, jobId))))) {
    return true;
  }
  return conversations.some((conversation) => (conversation?.messages ?? []).some((candidate) => {
    if (getControllerConversationNoticeKind(candidate) !== "run_cancellation") {
      return false;
    }
    const notice = readChatRunStopNotice(candidate);
    return (runId !== null && notice.runIds.includes(runId)) || (jobId !== null && notice.jobIds.includes(jobId));
  }));
}

function messageType(message: ChatMessage): string {
  return (getMessageType(message) ?? "").trim().toLowerCase();
}

/**
 * Everything between the person's message and the reply that is not a step:
 * cards (shown in the turn) and Octo's notes, reasoning titles, statuses and
 * plan updates (listed in Details).
 */
function listIntermediateUpdates(threadMessages: readonly ChatMessage[], excludedIds: ReadonlySet<string>): ChatMessage[] {
  return threadMessages.filter((candidate) => {
    if (!candidate.content?.trim()) {
      return false;
    }
    if (excludedIds.has(candidate.id)) {
      return false;
    }
    const type = messageType(candidate);
    // Octo's reasoning titles and notes are listed in Details (never on the
    // line), as long as they say something.
    if (type === "status" || type === "reasoning") {
      const normalized = normalizeAssistantStatusText(candidate.content);
      if (!normalized) {
        return false;
      }
      if (normalized.toLowerCase() === "completed") {
        return false;
      }
      if (isGenericProgressLabel(normalized) || looksLikeTerminalProgressLabel(normalized)) {
        return false;
      }
    }
    return !["token_usage", "runtime_switch", ...STEP_MESSAGE_TYPES].includes(type);
  });
}

/**
 * The model's answer as it streamed during the turn: a status note of kind
 * `agent_message` whose item is the final answer, not a progress note.
 */
function isAnswerDraft(message: ChatMessage): boolean {
  if (messageType(message) !== "status") {
    return false;
  }
  const details = isRecord(message.metadata) && isRecord(message.metadata.details) ? message.metadata.details : null;
  const event = details && isRecord(details.event) ? details.event : null;
  const item = event && isRecord(event.item) ? event.item : null;
  return details?.kind === "agent_message" && item?.phase === "final_answer";
}

/**
 * The status the runtime writes when it sends the turn's request to the model
 * again (`codex_retry`, kept under `details` by the controller): the answer
 * before it is replaced. A stream picked up again (`codex_stream_retry`)
 * replaces nothing.
 */
function isRequestRetry(message: ChatMessage): boolean {
  if (messageType(message) !== "status" || !isRecord(message.metadata)) {
    return false;
  }
  const details = isRecord(message.metadata.details) ? message.metadata.details : null;
  return details?.kind === "codex_retry" || message.metadata.kind === "codex_retry";
}

/** The answer drafts a retry of the turn's request replaced: each one before its last retry. */
function answersReplacedByRetry(threadMessages: readonly ChatMessage[]): ChatMessage[] {
  const lastRetry = threadMessages.findLastIndex(isRequestRetry);
  return threadMessages.slice(0, Math.max(lastRetry, 0)).filter(isAnswerDraft);
}

/** A reply the turn ended with: not a failure, a stop or a status. */
function isSucceededReply(message: ChatMessage): boolean {
  const outcome = isRecord(message.metadata) ? message.metadata.outcome : null;
  return typeof outcome === "string" && ["succeeded", "success"].includes(outcome.trim().toLowerCase());
}

function jobIdOf(message: ChatMessage): string | null {
  const jobId = isRecord(message.metadata) ? message.metadata.jobId : null;
  return typeof jobId === "string" && jobId.trim() ? jobId.trim() : null;
}

/**
 * A browser step whose result ended its run on the approval lane
 * (`terminalConsent` blocked: a step the person said no to or left, or a
 * page that waits for their input). The runtime then settles the turn's
 * reply, with its own sentence or the turn's words that say it.
 */
function endsTheRunOnItsApprovalLane(message: ChatMessage): boolean {
  if (message.role !== "assistant" || messageType(message) !== "mcp_tool_call") {
    return false;
  }
  const consent = extractMessageDetails(isRecord(message.metadata) ? message.metadata : null)?.terminalConsent;
  return isRecord(consent) && consent.state === "blocked";
}

/** A failed attempt this turn replaced, as its Details list it: its steps and notes, then why it failed. */
function earlierAttemptDetails(attemptMessages: readonly ChatMessage[], index: number): EarlierAttemptDetails {
  const attemptJobId = attemptMessages.map(jobIdOf).find((id): id is string => id !== null) ?? null;
  const failure =
    [...attemptMessages]
      .reverse()
      .find(
        (candidate) =>
          candidate.role === "assistant" &&
          (messageType(candidate) === "error" || hasFailedRunMetadata(candidate.metadata)),
      ) ?? null;
  const updates = listIntermediateUpdates(attemptMessages, new Set(failure ? [failure.id] : [])).filter(
    (update) => !CARD_MESSAGE_TYPES.has(messageType(update)),
  );
  const { details } = summarizeTurnActivity(attemptMessages, { jobId: attemptJobId, phase: "failed", updates });
  const failureText = failure
    ? (resolveRunFailurePresentation({ metadata: failure.metadata, content: failure.content, assumeFailed: true })
        ?.rawText ?? failure.content.trim())
    : "";
  return {
    id: `attempt:${attemptJobId ?? failure?.id ?? index}`,
    failureId: failure?.id ?? null,
    details,
    failureText: failureText || null,
  };
}

export type AgentJobThreadPreviewState = Omit<
  AgentJobThreadPreviewLayoutProps,
  "MessageContent" | "ChatFileChangeList" | "branchThreads" | "onOpenBranchThread"
>;

export function useAgentJobThreadPreviewState({
  message,
  projectId,
  onCancelTerminalCommand,
  showHeaderAvatar = true,
  hideThreadSpine = false,
}: {
  message: ChatMessage;
  projectId?: string | null;
  onCancelTerminalCommand?: (() => void | Promise<void>) | null;
  showHeaderAvatar?: boolean;
  hideThreadSpine?: boolean;
}): AgentJobThreadPreviewState | null {
  const { activeConversation, conversations } = useConversations();
  const { runs, runtimeStatuses } = useRuntime();
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const jobId = typeof metadata?.jobId === "string" ? metadata.jobId.trim() : "";
  // A browser turn and the hand-back that went on from it are one row: its
  // line names each one's part, and its Details lists both turns' steps.
  const turnJobIdsKey = readTurnJobIds(message).join(",");
  const turnJobIds = useMemo(() => (turnJobIdsKey ? turnJobIdsKey.split(",") : []), [turnJobIdsKey]);
  // That hand-back was sent and its turn has shown nothing yet: the row is
  // that turn's, starting.
  const pendingHandBack = readPendingHandBack(message);
  const handBackPending = pendingHandBack !== null;
  const pendingHandBackRunId = pendingHandBack?.runId ?? "";
  // Or that hand-back's run ended before its job showed anything (a Stop in the gap after the
  // browser turn): the row stands for that run, whose end is the row's.
  const endedHandBackRunId = handBackPending ? null : readHandBackRunId(message);
  const threadLocalId = typeof metadata?.threadLocalId === "string" ? metadata.threadLocalId.trim() : "";
  const rawThreadMessages = metadata?.threadMessages;
  const fallbackThreadMessages = useMemo(() => coerceThreadMessages(rawThreadMessages), [rawThreadMessages]);
  const threadConversation = useMemo(
    () => (threadLocalId ? conversations.find((entry) => entry.localId === threadLocalId) ?? null : null),
    [conversations, threadLocalId],
  );
  const threadConversationControllerId = threadConversation?.controllerId ?? null;
  const threadMessages = useMemo(
    () =>
      resolveThreadPreviewMessages({
        threadMessages: fallbackThreadMessages,
        conversationControllerId: threadConversationControllerId,
        runs,
        jobId,
      }),
    [fallbackThreadMessages, jobId, runs, threadConversationControllerId],
  );
  const owningConversation = threadConversation ?? activeConversation;
  // A browser prompt of this turn's run shows inside the turn, under its line.
  const browserApproval = useTurnBrowserApproval({ jobId, runs: runs ?? {} });
  const threadPreviewRootRef = useRef<HTMLDivElement | null>(null);
  const threadPreviewRef = useRef<HTMLDivElement | null>(null);
  const [threadPreviewRootLeftPx, setThreadPreviewRootLeftPx] = useState(Number.POSITIVE_INFINITY);
  const [threadPreviewContainerLeftPx, setThreadPreviewContainerLeftPx] = useState(0);

  // A failed turn whose resend has shown nothing yet reads "Trying again…"
  // for that resend (automaticRetryFold.ts). Once someone stopped it, the row
  // is the resend's, which did nothing: it reads "Stopped", with the Stop's
  // Continue. Read as the failed turn's, it went on saying "Trying again…",
  // and the Stop showed in a row of its own.
  const pendingRetry = readPendingRetry(message);
  const pendingRetryRunId = pendingRetry?.runId ?? null;
  const pendingRetryJobId = pendingRetry?.jobId ?? null;
  const retryStopped = useMemo(
    () => stoppedByAnyone({ runId: pendingRetryRunId, jobId: pendingRetryJobId }, runs,
      conversationsToRead(activeConversation, threadConversation, message)),
    [activeConversation, message, pendingRetryJobId, pendingRetryRunId, runs, threadConversation],
  );
  // The row's run is its newest turn's: the reply a browser turn ended on
  // never ends the building turn that went on from it, nor stands for its
  // reply. Read as the row's, it showed in place of a reply that had not come
  // in yet (a local test, Nov 6).
  const runMessages = useMemo(
    () => (retryStopped ? [] : newestTurnMessages(threadMessages, turnJobIds)),
    [retryStopped, threadMessages, turnJobIds],
  );
  const preview = useMemo(() => {
    if (runMessages.length === 0) {
      return "";
    }
    const isPreviewCandidate = (candidate: ChatMessage) => {
      const content = candidate.content.trim();
      if (!content) {
        return false;
      }
      const type = messageType(candidate);
      if (!type) {
        const normalized = content.toLowerCase();
        if (normalized.startsWith("plan update:")) {
          return false;
        }
        if (isGenericProgressLabel(normalized)) {
          return false;
        }
        if (
          /^(bash\s+-lc|pnpm|npm|yarn|cargo|git|python3?|node|deno|instafy|cat|ls|sed|curl|wget|chmod|mkdir|rm|cp|mv|touch)\b/i.test(
            normalized,
          )
        ) {
          return false;
        }
        return true;
      }
      if (THREAD_ACTION_CARD_TYPES.has(type)) {
        return false;
      }
      // A step is plumbing (a file change reads "Applied file changes:
      // <paths>"): it is the activity line's and Details', never the body of a
      // turn that has no reply, such as one someone stopped.
      if (STEP_MESSAGE_TYPES.has(type)) {
        return false;
      }
      return !["todo_list", "token_usage", "runtime_switch", "reasoning", "status"].includes(type);
    };

    for (let index = runMessages.length - 1; index >= 0; index -= 1) {
      const candidate = runMessages[index];
      if (candidate.role === "assistant" && isPreviewCandidate(candidate)) {
        return candidate.content.trim();
      }
    }
    for (let index = runMessages.length - 1; index >= 0; index -= 1) {
      const candidate = runMessages[index];
      if (isPreviewCandidate(candidate)) {
        return candidate.content.trim();
      }
    }
    return "";
  }, [runMessages]);

  const latestFileMessage = useMemo(() => {
    for (let index = threadMessages.length - 1; index >= 0; index -= 1) {
      const candidate = threadMessages[index];
      if (Array.isArray(candidate.files) && candidate.files.length > 0) {
        return candidate;
      }
    }
    return null;
  }, [threadMessages]);
  const latestFiles = latestFileMessage?.files ?? null;
  const latestCommitRange = latestFileMessage?.commitRange ?? null;
  const latestUnsavedReason = latestFileMessage?.unsavedReason ?? null;

  const hasSupersedingConversationMessage = useMemo(() => {
    const activeMessages = activeConversation?.messages ?? [];
    if (activeMessages.length === 0) {
      return false;
    }

    const isSupersedingMessage = (candidate: ChatMessage) => {
      if (candidate.id === message.id) {
        return false;
      }
      return shouldDisplayChatMessage(candidate);
    };

    const messageIndex = activeMessages.findIndex((candidate) => candidate.id === message.id);
    if (messageIndex >= 0) {
      return activeMessages.slice(messageIndex + 1).some(isSupersedingMessage);
    }

    const messageTimestamp =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
        ? message.timestamp
        : Number.NEGATIVE_INFINITY;
    if (!Number.isFinite(messageTimestamp)) {
      return false;
    }

    return activeMessages.some((candidate) => {
      if (!isSupersedingMessage(candidate)) {
        return false;
      }
      const candidateTimestamp =
        typeof candidate.timestamp === "number" && Number.isFinite(candidate.timestamp)
          ? candidate.timestamp
          : Number.NEGATIVE_INFINITY;
      return candidateTimestamp > messageTimestamp;
    });
  }, [activeConversation?.messages, message.id, message.timestamp]);

  const runStatus = useMemo(
    () =>
      handBackPending
        ? { phase: "running" as const, status: "in_progress" }
        : resolveThreadRunStatusFromMessages(runMessages),
    [handBackPending, runMessages],
  );
  const isThreadRunInFlight = useMemo(() => {
    const pendingRunIds = owningConversation?.pendingRunIds ?? [];
    const pendingRunSubmittedAt = owningConversation?.pendingRunSubmittedAt ?? {};
    // A hand-back on its way is the row's turn at work until it shows
    // something or ends (its run's failure or Stop ends it), also before this
    // page knows its run: read by that run alone, it read "Status unavailable"
    // for a build Continue sent again. It goes quiet only as its run does.
    if (handBackPending) {
      const run = pendingHandBackRunId ? runs?.[pendingHandBackRunId] : undefined;
      return !run || !(isQueuedRunStale(run, Date.now(), runs) || isInProgressRunStale(run));
    }
    if (!jobId) {
      return false;
    }
    return isThreadPreviewRunInFlight({
      jobId,
      pendingRunIds,
      awaitingLeaseRunIds: owningConversation?.awaitingLeaseRunIds ?? [],
      pendingRunSubmittedAt,
      runs,
      conversationControllerId: owningConversation?.controllerId ?? null,
      matchesRunToJobId: runMatchesThreadJobId,
    });
  }, [
    handBackPending,
    jobId,
    owningConversation?.awaitingLeaseRunIds,
    owningConversation?.controllerId,
    owningConversation?.pendingRunIds,
    owningConversation?.pendingRunSubmittedAt,
    pendingHandBackRunId,
    runs,
  ]);

  const hasRecentThreadActivity = useMemo(() => {
    let latestTimestamp = 0;
    for (const threadMessage of threadMessages) {
      const timestamp = typeof threadMessage.timestamp === "number" ? threadMessage.timestamp : 0;
      if (Number.isFinite(timestamp) && timestamp > latestTimestamp) {
        latestTimestamp = timestamp;
      }
    }
    if (latestTimestamp <= 0) {
      return false;
    }
    return Date.now() - latestTimestamp <= THREAD_RECENT_ACTIVITY_WINDOW_MS;
  }, [threadMessages]);

  const isPlanOnlyThread = useMemo(() => {
    let hasPlanUpdate = false;
    let hasNonPlanTimelineUpdate = false;
    for (const threadMessage of threadMessages) {
      const type = messageType(threadMessage);
      if (!type) {
        continue;
      }
      if (type === "todo_list") {
        hasPlanUpdate = true;
        continue;
      }
      hasNonPlanTimelineUpdate = true;
      break;
    }
    return hasPlanUpdate && !hasNonPlanTimelineUpdate;
  }, [threadMessages]);

  const hasThreadCommandActivity = useMemo(
    () => threadMessages.some((threadMessage) => messageType(threadMessage) === "command_execution"),
    [threadMessages],
  );
  // The model has started on the turn: a step, a reasoning title or a plan.
  // Until then the line says "Thinking…", or "Starting…" while the space's
  // machine starts, and from then on "Thinking…" between steps, also before
  // the first one.
  const hasModelWork = useMemo(
    () =>
      threadMessages.some((threadMessage) => {
        const type = messageType(threadMessage);
        return STEP_MESSAGE_TYPES.has(type) || type === "reasoning" || type === "todo_list";
      }),
    [threadMessages],
  );

  // Only a proxy error the run ended on fails the run. A retry notice that
  // quotes one ("Retrying: unexpected status 502 …") is progress, and a later
  // success supersedes any earlier error.
  const terminalProxyErrorMessage = useMemo(
    // A stopped resend ended the row: the failed turn's error is no longer its end.
    () => (retryStopped ? null : resolveTerminalProxyErrorMessage(threadMessages, runStatus)),
    [retryStopped, runStatus, threadMessages],
  );
  // Someone stopped this run (Take over, Stop): its record says canceled, or
  // the conversation's stop notice names its job. Its updates just end, so
  // without this it read "Status unavailable" once they went quiet. A
  // hand-back stopped before its job showed anything stopped the row, though
  // the browser turn before it finished: its run's record or the notice says
  // so. Read as the browser turn's, the row said only what that turn did (a
  // local test, Nov 5). So did a failed turn's resend stopped before it
  // showed anything. A hand-back on its way stands for its own run: a Stop of
  // a turn before it is one Continue carried on, by sending that hand-back.
  const isStoppedRun = useMemo(() => {
    if (retryStopped) {
      return true;
    }
    const conversations = conversationsToRead(activeConversation, threadConversation, message);
    if (endedHandBackRunId && stoppedByAnyone({ runId: endedHandBackRunId, jobId: null }, runs, conversations)) {
      return true;
    }
    if (handBackPending) {
      return Boolean(pendingHandBackRunId) &&
        stoppedByAnyone({ runId: pendingHandBackRunId, jobId: null }, runs, conversations);
    }
    if (!jobId || runStatus.phase === "completed") {
      return false;
    }
    return stoppedByAnyone({ runId: null, jobId }, runs, conversations);
  }, [
    activeConversation,
    endedHandBackRunId,
    handBackPending,
    jobId,
    message,
    pendingHandBackRunId,
    retryStopped,
    runStatus.phase,
    runs,
    threadConversation,
  ]);
  const isStaleRunningStatus = runStatus.phase === "running" && !isThreadRunInFlight && !hasRecentThreadActivity;
  const isCompleted =
    runStatus.phase === "completed" || isPlanOnlyThread || terminalProxyErrorMessage !== null || isStoppedRun;
  const isRunning =
    !isCompleted && runStatus.phase === "running" && (isThreadRunInFlight || hasRecentThreadActivity);
  const isStaleCommandOnlyStatus =
    !isCompleted && !isRunning && !isThreadRunInFlight && !hasRecentThreadActivity && hasThreadCommandActivity;
  const shouldShowStaleThreadStatus = !isCompleted && (isStaleRunningStatus || isStaleCommandOnlyStatus);
  const isActiveForPreview =
    !isCompleted &&
    !shouldShowStaleThreadStatus &&
    (isRunning || isThreadRunInFlight || hasRecentThreadActivity || runStatus.phase === "running");
  // `isRunning` flips back and forth inside one turn: it follows the newest
  // update's own status, so it drops each time a command finishes and returns
  // when the next one starts. Layout that must hold still for the whole turn
  // (the live line, where the spine ends) follows this instead: true from the
  // first sign of the turn until it completes or goes stale.
  const isThreadUnresolved = isThreadPreviewUnresolved({
    isCompleted,
    isRunning,
    isThreadRunInFlight,
    hasRecentThreadActivity,
    runPhase: runStatus.phase,
  });
  const finalSpineTone = terminalProxyErrorMessage
    ? "danger"
    : isActiveForPreview || isCompleted
    ? (resolveSpineToneFromStatus(runStatus.status) ?? "primary")
    : "neutral";

  const finalSummaryMessage = useMemo(() => {
    if (terminalProxyErrorMessage) {
      return terminalProxyErrorMessage;
    }
    if (runMessages.length === 0) {
      return null;
    }
    const excluded = new Set([
      "command_execution",
      "mcp_tool_call",
      "todo_list",
      "file_change",
      "web_search",
      "token_usage",
      "runtime_switch",
      "reasoning",
    ]);
    for (let index = runMessages.length - 1; index >= 0; index -= 1) {
      const candidate = runMessages[index];
      if (candidate.role !== "assistant") {
        continue;
      }
      const content = candidate.content.trim();
      if (!content) {
        continue;
      }
      const type = messageType(candidate);
      // A card is not the reply. Taken for one, the newest card of a running
      // turn stayed hidden until the reply arrived and the turn ended on its
      // raw text instead of the card.
      if (type && (excluded.has(type) || CARD_MESSAGE_TYPES.has(type))) {
        continue;
      }
      if (type === "status") {
        const candidateMetadata = candidate.metadata && isRecord(candidate.metadata) ? candidate.metadata : null;
        const outcome =
          candidateMetadata && typeof candidateMetadata.outcome === "string"
            ? candidateMetadata.outcome.trim().toLowerCase()
            : "";
        if (outcome === "in_progress") {
          continue;
        }
        if (isAgentStatusMessage(candidate)) {
          const normalized = normalizeAssistantStatusText(candidate.content).toLowerCase();
          const looksLikeDrafting = normalized.includes("drafting response");
          const looksLikeSummary = normalized.includes("response summary") && normalized.includes("prepar");
          if (looksLikeDrafting || looksLikeSummary) {
            continue;
          }
        }
      }
      return candidate;
    }
    return null;
  }, [runMessages, terminalProxyErrorMessage]);

  const [expandedUpdateIds, setExpandedUpdateIds] = useState<Record<string, boolean>>({});
  const [detailsOpen, setDetailsOpen] = useState(false);

  const toggleUpdateExpanded = useCallback((messageId: string) => {
    setExpandedUpdateIds((current) => ({
      ...current,
      [messageId]: !current[messageId],
    }));
  }, []);

  // Another row in this place closes Details; the hand-back joining the
  // browser turn's row keeps it as it is.
  useEffect(() => {
    setDetailsOpen(false);
  }, [message.id]);

  const intermediateUpdates = useMemo(() => {
    const excludedIds = new Set<string>();
    if (finalSummaryMessage?.id) {
      excludedIds.add(finalSummaryMessage.id);
    }
    if (latestFileMessage?.id) {
      excludedIds.add(latestFileMessage.id);
    }
    // The reply stands for the model's answer: the draft of it that streamed
    // while the turn ran is no note of its own, also when the runtime changed
    // the reply after it (a retry phrase, what wasn't saved).
    if (finalSummaryMessage && finalSummaryMessage !== terminalProxyErrorMessage && isSucceededReply(finalSummaryMessage)) {
      for (const candidate of threadMessages) {
        if (isAnswerDraft(candidate)) {
          excludedIds.add(candidate.id);
        }
      }
    }
    // An answer the runtime asked the model for again is replaced by the
    // retry's, where it is, or taken away as the retry begins when the runtime
    // found it untrue. So it is no note either, also in a turn stopped before
    // the retry answered.
    for (const replaced of answersReplacedByRetry(threadMessages)) {
      excludedIds.add(replaced.id);
    }
    return listIntermediateUpdates(threadMessages, excludedIds);
  }, [finalSummaryMessage, latestFileMessage?.id, terminalProxyErrorMessage, threadMessages]);
  // The failed attempt Instafy tried again by itself, listed in this turn's Details.
  const earlierAttempts = useMemo(
    () => readEarlierAttempts(message).map((attempt, index) => earlierAttemptDetails(attempt, index)),
    [message],
  );
  const cards = useMemo(
    () => intermediateUpdates.filter((update) => CARD_MESSAGE_TYPES.has(messageType(update))),
    [intermediateUpdates],
  );
  // The turn's notes its runtime placed under the reply, in the order they came.
  const replyNotes = useMemo(() => threadMessages.filter(isTurnReplyNote).map((note) => {
    // Permission to run a test and the result of saving files are independent.
    // Only pair them when this very attempt published the files shown above.
    if (extractMessageDetails(note.metadata)?.testsBlocked !== true || !latestFileMessage) return note;
    const job = extractAgentJobId(note);
    if (!job || job !== extractAgentJobId(latestFileMessage)) return note;
    const save = readTurnSave(threadMessages.filter((row) => extractAgentJobId(row) === job));
    if (!save.baseRevision || save.savedLater || save.revision !== latestFileMessage.commitRange?.head) return note;
    return { ...note, content: `Changes saved. ${note.content.trim()}` };
  }), [threadMessages, latestFileMessage]);
  const detailUpdates = useMemo(
    () =>
      intermediateUpdates.filter(
        (update) => !CARD_MESSAGE_TYPES.has(messageType(update)) && !isTurnReplyNote(update),
      ),
    [intermediateUpdates],
  );

  // The row holds a Stop and its hand-back is on its way: Continue sent the
  // stopped build again. Until that build shows something, the row is its
  // turn starting, as a message just sent is, whatever the turns before it did.
  const startsAgain = handBackPending && readRowStopNotice(message) !== null;
  const activityPhase: TurnActivityPhase = shouldShowStaleThreadStatus
    ? "stale"
    : isThreadUnresolved
      ? hasModelWork && !startsAgain
        ? "running"
        : "starting"
      : isCompleted &&
          terminalProxyErrorMessage === null &&
          (isStoppedRun || CANCELLED_STATUSES.has(runStatus.status ?? ""))
        ? "cancelled"
        : isCompleted && finalSpineTone === "danger"
          ? "failed"
          : "completed";
  // The steps the controller stored with the turn's reply: all of them, also
  // when this page of history starts in the middle of the turn, and also when
  // that reply has no words (a browser turn whose findings went back to a
  // build), which the summary above passes over. A row of two turns needs
  // both turns' stored steps, else it reads the loaded ones.
  const recordedSteps = useMemo(() => {
    const recorded: ChatMessage[] = [];
    for (const turnJobId of turnJobIds.length > 0 ? turnJobIds : [jobId]) {
      let steps: ChatMessage[] | null = null;
      for (let index = threadMessages.length - 1; index >= 0 && steps === null; index -= 1) {
        steps = readTurnStepsRecord(threadMessages[index]!, turnJobId || null);
      }
      if (!steps) return null;
      recorded.push(...steps);
    }
    return recorded.length > 0 ? recorded : null;
  }, [jobId, threadMessages, turnJobIds]);
  // A turn a turn engine runs words its own wait for a computer and its start
  // until its first step (docs/Local-Engine-Turns.md 5.7, 11.14): its run says
  // so, or, on a page that has no metadata for that run, its prompt does. It
  // is worded for whoever views it, by whose turn it is, as its reply's line
  // is: it waits for, and starts on, its person's computer, not a teammate's.
  const turnStarting = activityPhase === "starting" || activityPhase === "running";
  // Whether the space's machine is still starting, and the viewer's sign-ins
  // while a turn of theirs waits, as the typing row reads them (ChatPanel), so
  // the turn's line and that row say the same word.
  const { workspaceStarting, waitingTurnSignIns } = useContext(ChatRuntimeActivityContext);
  const owningConversationMessages = owningConversation?.messages;
  const turnEngineOwnerOf = useRunFailureRetry()?.turnEngineOwnerOf;
  const turnRun = useMemo(
    () =>
      turnStarting && jobId
        ? Object.values(runs ?? {}).find((candidate) => runMatchesThreadJobId(candidate, jobId)) ?? null
        : null,
    [jobId, runs, turnStarting],
  );
  // A turn queued for a few seconds while another chat's turn is at work, on
  // a machine that needs no start, says that it waits for it.
  const waitingForAnotherChat = useWaitingForAnotherChat(turnRun, runs) && !workspaceStarting;
  const startingLine = useMemo(() => {
    if (!turnStarting) {
      return null;
    }
    const run = turnRun;
    // A turn that waits for an earlier one, of an agent its message names
    // before it or of its own agent, says so, whatever AI it uses
    // (docs/Local-Engine-Turns.md 11.22).
    const waitsForEarlierTurn = earlierTurnWaitingLine(run, runs);
    if (waitsForEarlierTurn) {
      return waitsForEarlierTurn;
    }
    const firstMessage = runMessages[0] ?? threadMessages[0] ?? null;
    const prompt = firstMessage
      ? resolveRunFailureRetrySource({
          conversationMessages: owningConversationMessages ?? [],
          failureMessage: firstMessage,
        })
      : null;
    return (
      turnEngineStartingLine({
        runMetadata: run?.metadata ?? null,
        runStatus: run?.status ?? null,
        promptMetadata: prompt?.metadata ?? null,
        owner: firstMessage ? turnEngineOwnerOf?.(firstMessage) ?? null : null,
        runtimes: runtimeStatuses,
        signIns: waitingTurnSignIns,
      }) ?? (waitingForAnotherChat ? WAITING_FOR_ANOTHER_CHAT_LINE : null)
    );
  }, [
    owningConversationMessages,
    runMessages,
    runs,
    runtimeStatuses,
    threadMessages,
    turnEngineOwnerOf,
    turnRun,
    turnStarting,
    waitingForAnotherChat,
    waitingTurnSignIns,
  ]);
  const activity = useMemo(() => {
    const options = {
      jobId: jobId || null,
      ...(turnJobIds.length > 1 ? { turnJobIds } : {}),
      phase: activityPhase,
      updates: detailUpdates,
      viewerCanAnswer: browserApproval.viewerCanAnswer,
      approvals: browserApproval.settled,
      startingLine,
      machineStarting: workspaceStarting,
      // The browser turn's part is over and the building turn's is on its
      // way: the hand-over reads as work going on, never as a long "Thinking…".
      handingOver: handBackPending && !startsAgain,
    };
    const loaded = summarizeTurnActivity(threadMessages, options);
    // Keep the setup visible between steps once the turn takes over from the typing row.
    if (loaded.live === THINKING_LINE) {
      const setupLabel = skillSetupProgress(runMessages);
      if (setupLabel) return { ...loaded, live: setupLabel };
    }
    if (!recordedSteps || (activityPhase !== "completed" && activityPhase !== "cancelled")) {
      return loaded;
    }
    // A finished turn's line is worked out from its stored steps, so a reload
    // reads the same words as the moment it ended. Details lists what loaded.
    const recorded = summarizeTurnActivity(recordedSteps, { ...options, updates: [] });
    return { ...loaded, summary: recorded.summary ?? loaded.summary };
  }, [
    activityPhase,
    browserApproval.settled,
    browserApproval.viewerCanAnswer,
    detailUpdates,
    handBackPending,
    jobId,
    recordedSteps,
    runMessages,
    startingLine,
    startsAgain,
    threadMessages,
    turnJobIds,
    workspaceStarting,
  ]);
  // A browser step that ended the run on its approval lane (the person said
  // no, or left it, or the page asked for their input): the runtime settles
  // the reply, with its own sentence ("Your OK didn't come in time…") or the
  // turn's own words where they say it (after a no), so what the model drafts
  // until then is never shown.
  const replyIsTheRuntimes = useMemo(() => threadMessages.some(endsTheRunOnItsApprovalLane), [threadMessages]);

  useEffect(() => {
    const allowed = new Set(detailUpdates.map((entry) => entry.id));
    setExpandedUpdateIds((current) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const [id, expanded] of Object.entries(current)) {
        if (allowed.has(id)) {
          next[id] = expanded;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [detailUpdates]);

  useEffect(() => {
    const element = threadPreviewRef.current;
    const rootElement = threadPreviewRootRef.current;
    if (!element || !rootElement) {
      return;
    }
    const scrollContainer = rootElement.closest('[data-testid="chat-message-scroll"]');

    const syncLayout = () => {
      const nextLeft = rootElement.getBoundingClientRect().left;
      setThreadPreviewRootLeftPx((current) => (current === nextLeft ? current : nextLeft));
      const nextContainerLeft =
        scrollContainer instanceof HTMLElement ? scrollContainer.getBoundingClientRect().left : 0;
      setThreadPreviewContainerLeftPx((current) => (current === nextContainerLeft ? current : nextContainerLeft));
    };

    syncLayout();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => syncLayout());
    observer.observe(element);
    observer.observe(rootElement);
    if (scrollContainer instanceof HTMLElement) {
      observer.observe(scrollContainer);
    }
    return () => observer.disconnect();
  }, []);

  const shouldAnimateThreadLiveState =
    isThreadUnresolved && !shouldShowStaleThreadStatus && !hasSupersedingConversationMessage;

  const assistantAvatarMotion = useMemo<"idle" | "thinking">(() => {
    if (!shouldAnimateThreadLiveState || !isRunning) {
      return "idle";
    }

    const normalizedConversationId = owningConversation?.controllerId?.trim() ?? "";
    if (!normalizedConversationId && (!jobId || jobId.startsWith("thread:"))) {
      return "idle";
    }
    let matchingRun: RunRecord | null = null;
    let matchingRunTimestamp = Number.NEGATIVE_INFINITY;
    for (const run of Object.values(runs ?? {})) {
      if (normalizedConversationId && run.conversationId !== normalizedConversationId) {
        continue;
      }
      if (jobId && !jobId.startsWith("thread:") && !runMatchesThreadJobId(run, jobId)) {
        continue;
      }
      const updatedAt = Date.parse(run.updatedAt ?? "");
      const createdAt = Date.parse(run.createdAt ?? "");
      const timestamp = Math.max(
        Number.isFinite(updatedAt) ? updatedAt : 0,
        Number.isFinite(createdAt) ? createdAt : 0,
      );
      if (!matchingRun || timestamp >= matchingRunTimestamp) {
        matchingRun = run;
        matchingRunTimestamp = timestamp;
      }
    }
    if (!matchingRun || matchingRun.status !== "in_progress") {
      return "idle";
    }
    // Octo holds still while it waits for the person or saves the turn.
    const live = activity.live ?? "";
    return live === "Waiting for you" || live === "Saving your changes…" ? "idle" : "thinking";
  }, [activity.live, isRunning, jobId, owningConversation?.controllerId, runs, shouldAnimateThreadLiveState]);

  const threadPreviewSafeInsetPx = useMemo(
    () =>
      resolveThreadPreviewSafeInsetPx({
        rootLeftPx: threadPreviewRootLeftPx,
        containerLeftPx: threadPreviewContainerLeftPx,
      }),
    [threadPreviewContainerLeftPx, threadPreviewRootLeftPx],
  );

  const [cancelPending, setCancelPending] = useState(false);
  const canCancelTerminalRun = Boolean(onCancelTerminalCommand) && isRunning && hasThreadCommandActivity;

  const handleCancelRun = useCallback(async () => {
    if (!onCancelTerminalCommand || cancelPending) {
      return;
    }
    setCancelPending(true);
    try {
      await onCancelTerminalCommand();
    } finally {
      setCancelPending(false);
    }
  }, [cancelPending, onCancelTerminalCommand]);

  if ((!jobId && !threadLocalId) || threadMessages.length === 0) {
    return null;
  }

  const isLiveTurn = isRunning || isThreadUnresolved;
  const threadPreviewBodyInsetPx = Math.max(4, threadPreviewSafeInsetPx - 24);
  const threadPreviewHeaderInsetPx = CHAT_SPINE_GUTTER_PX + threadPreviewBodyInsetPx + 16;
  const threadSpineJunctionOffsetClass = "left-[var(--thread-spine-left)]";
  const threadSpineHeaderOffsetClass = "left-[var(--thread-header-left)]";
  const threadPreviewRootStyle = {
    paddingLeft: `${threadPreviewBodyInsetPx}px`,
    // Standalone attachments line up with preview cards outside this thread.
    ["--thread-artifact-offset" as const]: `${-threadPreviewBodyInsetPx}px`,
    ["--thread-spine-left" as const]: `${-CHAT_SPINE_GUTTER_PX - threadPreviewBodyInsetPx}px`,
    ["--thread-header-left" as const]: `${-threadPreviewHeaderInsetPx}px`,
  } as CSSProperties;
  // The spine runs open to the bottom for the whole turn and gains its end
  // cap once, when the turn settles (see isThreadUnresolved).
  const threadPreviewRailStyle = { top: "32px", bottom: isLiveTurn ? "0px" : "16px" } as CSSProperties;

  return {
    message,
    projectId,
    hideThreadSpine,
    showHeaderAvatar,
    assistantAvatarMotion,
    activity,
    earlierAttempts,
    autoRetryPending: isAutomaticRetryPending(message) && !retryStopped,
    browserApproval: browserApproval.row,
    detailsOpen,
    cards,
    replyNotes,
    isThreadUnresolved,
    canCancelTerminalRun,
    cancelPending,
    expandedUpdateIds,
    finalSummaryMessage,
    // The reply the model is writing, shown where the reply lands until it does.
    replyDraft: replyIsTheRuntimes ? null : readTurnReplyDraft(metadata),
    // The Stop of this turn, for who made it and Continue beside the line.
    stopNotice: readRowStopNotice(message),
    hasPreview: Boolean(preview),
    previewText: preview || (isCompleted ? (isStoppedRun && terminalProxyErrorMessage === null ? "Stopped." : "Completed.") : ""),
    isCompleted,
    shouldAnimateThreadLiveState,
    latestFiles,
    latestCommitRange,
    latestUnsavedReason,
    latestFilesMessageId: latestFileMessage?.id ?? null,
    latestFilesMessageTimestamp: latestFileMessage?.timestamp ?? null,
    isRunning,
    finalSpineTone,
    threadPreviewRootRef,
    threadPreviewRef,
    threadPreviewRootStyle,
    threadPreviewRailStyle,
    threadSpineJunctionOffsetClass,
    threadSpineHeaderOffsetClass,
    onToggleDetails: () => setDetailsOpen((current) => !current),
    onToggleUpdateExpanded: toggleUpdateExpanded,
    onCancelRun: () => {
      void handleCancelRun();
    },
    onCancelTerminalCommand: onCancelTerminalCommand ?? null,
  };
}
