import { ChatRowGroups } from "./ChatRowGroups";
import { ReplyRowText, useReplyRowLayout } from "./useReplyRowLayout";
import { isAutomaticGoalStep } from "../../../conversations/conversationGoals";
import { usePromptSendFailureVersion } from "../../../conversations/sentPromptRegistry";
import { isReplyDraftMessage } from "../../../conversations/replyDrafts";
import { showsTurnEngineSpeakerLine } from "../../../conversations/runFailurePresentation";
import { useChatTextSize } from "../../../theme/ThemeProvider";
import { memo, useEffect, useMemo, type ComponentProps, type JSX, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { ChatMessage } from "../types";
import { isCurrentUserChatMessage } from "./chatMessageDetailHelpers";
import { repeatedHandoffQuote } from "./agentHandoffDraft";
import { getMessageType } from "./chatMessageMetadata";
import {
  type AssistantAgentIdentity,
  type AssistantAvatarMotion,
  type AssistantAvatarRenderOptions,
  areDistinctAgents,
  extractAgentIdentityFromMetadata,
  extractRunIdFromMetadata,
  resolveAssistantHandleForMessage,
  shouldShowAssistantAvatarForMessage,
  shouldShowAssistantIdentityForMessage,
} from "./chatAssistantIdentity";
import { shouldAssistantMessagesShareVisualGroup } from "./assistantMessageGrouping";
import { ChatBubbleRow } from "./ChatBubbleRow";
import { ChatSiteContext, ChatSiteSettledProvider, ChatSiteSoFarContext, conversationSite, useKnownChatSite } from "./chatSiteContext";
import { ChatLaterChangesContext, conversationLaterChanges } from "./chatLaterChanges";
import type { ChatSpeakerMarker } from "./chatSpeakerMarker";
import {
  AssistantMessageEntry,
  NotchedMessageShell,
  BrowserRequestNoticeRow,
  GoalStepNoticeRow,
  extractChatAttachments,
  UserMessageBubble,
} from "./ChatMessageEntries";
import { isBrowserNoticePrompt, isUnsentBrowserNoticePrompt } from "./browserHandBack";
import {
  AssistantSpeakerIdentityLabel,
  TurnEngineSpeakerLine,
  type SpeakerStatusMarker,
} from "./AssistantSpeakerIdentityPill";
import { useReplySignInLineGate, useTurnEngineOwnerOf } from "./RunFailureNotice";
import { normalizeAssistantHandleLabel } from "./assistantSpeakerIdentity";
import { ChatMessageAvatar } from "./ChatMessageAvatar";
import { HumanProfilePopover } from "../../../profile/HumanProfilePopover";
import { extractAgentJobId } from "./chatMessagePresentation";
import { extractThreadRunStatus, resolveThreadRunStatusFromMessages } from "./threadPreviewHelpers";
import { resolveSpineToneFromStatus } from "./ThreadSpine";
import {
  HumanSpeakerIdentityLabel,
  resolveHumanChatIdentity,
} from "./chatHumanIdentity";
import { shouldSuppressOuterAvatarForConversationThread } from "./conversationThreadPreviewLayout";
import { sanitizeChatMessageCopyEvent } from "./chatSelectionCopy";
import { DeferredChatMessageRow, DeferredChatRows } from "./DeferredChatMessageRow";
import { getConversationScrollAnchorMessageId } from "./useChatScrollOrchestration";
import { MessageContent } from "./ChatMessageContent";
import { getBuiltInAssistantDisplayName, getDefaultAssistantHandle } from "../../../assistants/localBuiltInAssistantCatalog";
import { ChatTimeDivider } from "./ChatTimeDivider";
import { buildChatTimeDividers } from "./chatTimeDividers";
import { useChatTimelineClock } from "./useChatTimelineClock";
import { isRecord } from "../../../utils/isRecord";

/**
 * The message beside one, for grouping a speaker's messages; null where a line
 * across the chat stands between the two (a goal's next step, Instafy's browser
 * opened). That line is nobody's bubble, though its prompt names a person.
 */
function neighborInGroup(neighbor: ChatMessage | undefined): ChatMessage | null {
  if (!neighbor || isAutomaticGoalStep(neighbor)) return null;
  return isBrowserNoticePrompt(neighbor) && !isUnsentBrowserNoticePrompt(neighbor) ? null : neighbor;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractMultiAgentPlanMetadata(message: ChatMessage): Record<string, unknown> | null {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  if (!metadata) {
    return null;
  }
  const direct = metadata.multiAgentPlan;
  if (isRecord(direct)) {
    return direct;
  }
  const snake = metadata.multi_agent_plan;
  return isRecord(snake) ? snake : null;
}

function extractThreadMessages(message: ChatMessage): ChatMessage[] {
  const metadata = message.metadata && isRecord(message.metadata) ? message.metadata : null;
  const threadMessages = metadata?.threadMessages;
  return Array.isArray(threadMessages) ? (threadMessages as ChatMessage[]) : [];
}

// A turn that needs attention says so in the entry header, beside author and
// timestamp, not in a content-level chip (#145). Derived from the same thread
// messages the preview layout reads, so header and body agree. A failed turn
// reads its outcome once, in its failure block (the preview's own caption when
// it has none), so its header carries no second status.
function resolveThreadTerminalStatusMarker(message: ChatMessage): SpeakerStatusMarker | null {
  if ((getMessageType(message) ?? "").trim().toLowerCase() !== "agent_job_thread") {
    return null;
  }
  const runStatus = resolveThreadRunStatusFromMessages(extractThreadMessages(message));
  if (runStatus.phase !== "completed") {
    return null;
  }
  return resolveSpineToneFromStatus(runStatus.status) === "warning"
    ? { label: "Run needs attention", tone: "warning" }
    : null;
}

function shouldShowSpeakerIdentityForMessage(message: ChatMessage): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  const normalizedMessageType = (getMessageType(message) ?? "").trim().toLowerCase();
  return normalizedMessageType !== "runtime_alert" && normalizedMessageType !== "run_cancellation";
}

function resolveAssistantDisplayHandleForMessage(
  message: ChatMessage,
  runAgentHandleByRunId: Map<string, string>,
): string | null {
  const metadata =
    message.metadata && isRecord(message.metadata)
      ? (message.metadata as Record<string, unknown>)
      : null;
  const agentIdentity = extractAgentIdentityFromMetadata(metadata);
  const handle =
    resolveAssistantHandleForMessage(message, runAgentHandleByRunId) ?? agentIdentity?.handle;
  return handle ? normalizeAssistantHandleLabel(handle) : null;
}

function resolvePreviousVisibleAssistantMessage(messages: ChatMessage[], index: number): ChatMessage | null {
  const previous = messages[index - 1];
  return previous && shouldShowSpeakerIdentityForMessage(previous) ? previous : null;
}

/** The agent a row was written as: the one stamped on it, else on its run. */
function resolveRowAgentIdentity(
  message: ChatMessage,
  runAgentIdentityByRunId: Map<string, AssistantAgentIdentity>,
): AssistantAgentIdentity | null {
  const metadata =
    message.metadata && isRecord(message.metadata)
      ? (message.metadata as Record<string, unknown>)
      : null;
  const runId = extractRunIdFromMetadata(metadata);
  return extractAgentIdentityFromMetadata(metadata) ?? (runId ? runAgentIdentityByRunId.get(runId) ?? null : null);
}

function buildMultiAgentGroupByParentJob(messages: ChatMessage[]): Map<string, string> {
  const groupByParentJob = new Map<string, string>();
  for (const message of messages) {
    const plan = extractMultiAgentPlanMetadata(message);
    if (!plan) {
      continue;
    }
    const role = stringField(plan.role).toLowerCase();
    const parentJobId = stringField(plan.parentJobId);
    const groupId = stringField(plan.groupId);
    if (role === "worker" && parentJobId && groupId && !groupByParentJob.has(parentJobId)) {
      groupByParentJob.set(parentJobId, groupId);
    }
  }
  return groupByParentJob;
}

function resolveMessageWorkflowSpineKey(
  message: ChatMessage,
  groupByParentJob: ReadonlyMap<string, string>,
): string | null {
  const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
  const directPlan = extractMultiAgentPlanMetadata(message);
  const directGroupId = stringField(directPlan?.groupId);
  if (directGroupId) {
    return `multi-agent:${directGroupId}`;
  }

  if (messageType === "multi_agent_plan") {
    const jobId = extractAgentJobId(message);
    const groupId = jobId ? groupByParentJob.get(jobId) ?? "" : "";
    return groupId ? `multi-agent:${groupId}` : null;
  }

  if (messageType === "agent_job_thread") {
    for (const threadMessage of extractThreadMessages(message)) {
      const plan = extractMultiAgentPlanMetadata(threadMessage);
      const groupId = stringField(plan?.groupId);
      if (groupId) {
        return `multi-agent:${groupId}`;
      }
    }
  }

  return null;
}

export const ConversationMessageRows = memo(function ConversationMessageRows({
  draftSource = null,
  ...props
}: ComponentProps<typeof TranscriptRows> & {
  /** The immutable rows before draft placement. Absent outside live streaming. */
  draftSource?: ChatMessage[] | null;
}) {
  const layout = useReplyRowLayout(draftSource, props.messages);
  return (
    <ReplyRowText.Provider value={layout.text}>
      <TranscriptRows {...props} messages={layout.rows} />
    </ReplyRowText.Provider>
  );
});

const TranscriptRows = memo(function TranscriptRows({
  messages,
  allConversationMessages,
  historyReady = true,
  timedSyntheticRows,
  currentUserId,
  chatClientSessionId,
  projectId,
  runtimeId,
  conversationLocalId,
  identityLayout = "participants",
  scrollSnapshotKey = null,
  targetedMessageId = null,
  highlightedMessageId = null,
  conversationControllerId,
  firstPlanMessageId,
  mentionableAgentHandles,
  humanLabelByUserId,
  runAgentIdentityByRunId,
  runAgentHandleByRunId,
  activeAssistantAvatarMotion = null,
  renderAssistantAvatar,
  assistantAvatarPlaceholder,
  onOpenImage,
  onRequestActions,
  onRequestActionsAtPoint,
  onCancelTerminalCommand,
  onMessageContextMenu,
}: {
  messages: ChatMessage[];
  allConversationMessages?: ChatMessage[] | null;
  /**
   * The chat's history has come in (chatHistoryIn). Until then a card may yet
   * arrive, so a turn's files row, which names its page or site by the chat's
   * cards, waits (useKnownChatSite) rather than read one way, then another.
   */
  historyReady?: boolean;
  timedSyntheticRows?: Array<{ key: string; timestamp: number; element: JSX.Element }>;
  currentUserId: string | null;
  chatClientSessionId: string;
  projectId: string | null;
  runtimeId: string | null;
  conversationLocalId: string | null;
  identityLayout?: "solo" | "participants";
  scrollSnapshotKey?: string | null;
  targetedMessageId?: string | null;
  highlightedMessageId?: string | null;
  conversationControllerId: string | null;
  firstPlanMessageId: string | null;
  mentionableAgentHandles?: string[] | null;
  humanLabelByUserId: Map<string, string>;
  runAgentIdentityByRunId: Map<string, AssistantAgentIdentity>;
  runAgentHandleByRunId: Map<string, string>;
  activeAssistantAvatarMotion?: {
    messageId: string;
    motion: AssistantAvatarMotion;
  } | null;
  renderAssistantAvatar: (
    metadata?: Record<string, unknown> | null,
    messageAgentIdentity?: AssistantAgentIdentity | null,
    options?: AssistantAvatarRenderOptions,
  ) => JSX.Element;
  assistantAvatarPlaceholder: JSX.Element;
  onOpenImage?: (src: string, alt: string) => void;
  onRequestActions: (messageId: string, anchorRect: DOMRect | null) => void;
  onRequestActionsAtPoint: (messageId: string, clientX: number, clientY: number) => void;
  onCancelTerminalCommand?: (() => void | Promise<void>) | null;
  onMessageContextMenu: (event: ReactMouseEvent<HTMLDivElement>, messageId: string) => void;
}) {
  const timelineNow = useChatTimelineClock();
  const chatTextSize = useChatTextSize();
  // Visibility of failed browser continuations can change independently of
  // the message array. Stay subscribed even when the parent props are stable.
  usePromptSendFailureVersion();
  const timeDividers = buildChatTimeDividers(messages);
  useEffect(() => {
    document.addEventListener("copy", sanitizeChatMessageCopyEvent);
    return () => {
      document.removeEventListener("copy", sanitizeChatMessageCopyEvent);
    };
  }, []);
  // A site's card anywhere in the chat makes the changes under its replies the site's.
  const site = useMemo(
    () => conversationSite(allConversationMessages ?? messages),
    [allConversationMessages, messages],
  );
  const knownSite = useKnownChatSite(site, historyReady, conversationLocalId);
  // What later turns changed, for an Undo that puts a turn's files back.
  const ownerOf = useTurnEngineOwnerOf();
  const laterChanges = useMemo(
    () => conversationLaterChanges(allConversationMessages ?? messages, ownerOf),
    [allConversationMessages, messages, ownerOf],
  );
  // Which replies name, for the viewer alone, the sign-in they ran on
  // (docs/Local-Engine-Turns.md 11.20).
  const showsSignInLine = useReplySignInLineGate(messages);

  const rows: JSX.Element[] = [];
  const jobKeys = new Set<string>();
  const anchorMessageId = targetedMessageId ?? getConversationScrollAnchorMessageId(scrollSnapshotKey);
  const anchorIndex = anchorMessageId ? messages.findIndex((message) => message.id === anchorMessageId) : -1;
  const assistantContextMessages = allConversationMessages ?? messages;
  const multiAgentGroupByParentJob = buildMultiAgentGroupByParentJob(assistantContextMessages);
  const workflowSpineKeys = messages.map((message) =>
    resolveMessageWorkflowSpineKey(message, multiAgentGroupByParentJob),
  );
  const orderedTimedSyntheticRows = [...(timedSyntheticRows ?? [])].sort(
    (a, b) => a.timestamp - b.timestamp || a.key.localeCompare(b.key),
  );
  let timedSyntheticRowIndex = 0;
  const flushTimedRowsBefore = (timestamp: number) => {
    while (
      timedSyntheticRowIndex < orderedTimedSyntheticRows.length &&
      orderedTimedSyntheticRows[timedSyntheticRowIndex].timestamp <= timestamp
    ) {
      rows.push(orderedTimedSyntheticRows[timedSyntheticRowIndex].element);
      timedSyntheticRowIndex += 1;
    }
  };

  let lastAssistantHandle: string | null = null;
  for (const [messageIndex, message] of messages.entries()) {
        flushTimedRowsBefore(message.timestamp);
        const dividerTimestamp = timeDividers.get(message.id);
        const startsTimePeriod = dividerTimestamp !== undefined;
        if (startsTimePeriod) {
          lastAssistantHandle = null;
          rows.push(<ChatTimeDivider key={`time-divider:${message.id}`} timestamp={dividerTimestamp} now={timelineNow} messageId={message.id} />);
        }
        // A one-line notice has a row of its own too, so that a chat can be
        // opened at it and keep its place by it.
        const pushNotice = (notice: ReactNode) => rows.push(
          <DeferredChatMessageRow key={message.id} message={message} layoutKey="notice" eager eligible={false}
            targeted={message.id === targetedMessageId} highlighted={message.id === highlightedMessageId}>
            {notice}
          </DeferredChatMessageRow>,
        );
        // A continuation sent to Instafy's browser for a card reads as a
        // one-line notice, not as a message the person wrote. One whose
        // dispatch failed shows nothing; a card keeps its button with the
        // error. A chat opened at one shows it all the same: it was stored. A
        // hand-back of what the browser found never comes here: its turn is
        // part of the browser turn's row (routedBrowserFold.ts).
        if (message.role === "user" && isBrowserNoticePrompt(message)) {
          if (!isUnsentBrowserNoticePrompt(message) || message.id === targetedMessageId) {
            pushNotice(<BrowserRequestNoticeRow message={message} />);
          }
          continue;
        }
        if (isAutomaticGoalStep(message)) {
          pushNotice(<GoalStepNoticeRow message={message} />);
          continue;
        }
        const normalizedCurrentUserId = typeof currentUserId === "string" ? currentUserId.trim() : "";
        const humanIdentity =
          message.role === "user" ? resolveHumanChatIdentity(message, humanLabelByUserId) : null;
        const messageMetadata =
          message.metadata && isRecord(message.metadata)
            ? (message.metadata as Record<string, unknown>)
            : null;
        const messageAgentIdentity = resolveRowAgentIdentity(message, runAgentIdentityByRunId);
        // Keep the last attributable assistant across human/controller rows
        // without rescanning the full preceding transcript for each message.
        const previousAssistantHandle = lastAssistantHandle;
        const currentAssistantHandle = resolveAssistantHandleForMessage(message, runAgentHandleByRunId);
        if (currentAssistantHandle) lastAssistantHandle = currentAssistantHandle;
        const previousVisibleAssistantMessage = startsTimePeriod ? null : resolvePreviousVisibleAssistantMessage(messages, messageIndex);
        const previousVisibleAssistantHandle = previousVisibleAssistantMessage
          ? resolveAssistantDisplayHandleForMessage(previousVisibleAssistantMessage, runAgentHandleByRunId)
          : null;
        const isOwnUserMessage = isCurrentUserChatMessage(
          message,
          normalizedCurrentUserId,
          chatClientSessionId,
        );
        const isLeftAligned =
          message.role === "assistant" || (message.role === "user" && !isOwnUserMessage);
        const showAssistantAvatar =
          message.role === "assistant" &&
          shouldShowAssistantAvatarForMessage(message, runAgentHandleByRunId);
        const showAssistantIdentityAvatar =
          message.role === "assistant" &&
          shouldShowAssistantIdentityForMessage(message, previousAssistantHandle, runAgentHandleByRunId);
        const trimmedContent = message.content.trim();
        const hasImageAttachments = extractChatAttachments(message).length > 0;
        const hasFileChanges = Array.isArray(message.files) && message.files.length > 0;
        const groupIdentity =
          message.role === "assistant"
            ? `assistant:${(messageAgentIdentity?.handle ?? "").trim() || "assistant"}`
            : isOwnUserMessage
              ? "user:self"
              : humanIdentity?.groupIdentity ?? "user:teammate";
        const groupKey = `${isLeftAligned ? "left" : "right"}:${groupIdentity}`;
        const previousMessage = startsTimePeriod ? null : neighborInGroup(messages[messageIndex - 1]);
        const previousIsOwnUserMessage = previousMessage
          ? isCurrentUserChatMessage(previousMessage, normalizedCurrentUserId, chatClientSessionId)
          : false;
        const previousHumanIdentity =
          previousMessage?.role === "user" ? resolveHumanChatIdentity(previousMessage, humanLabelByUserId) : null;
        const previousIsSameOwnUserGroup =
          message.role === "user" &&
          isOwnUserMessage &&
          previousMessage !== null &&
          previousMessage.role === "user" &&
          previousIsOwnUserMessage &&
          shouldAssistantMessagesShareVisualGroup(
            getMessageType(previousMessage),
            getMessageType(message),
          );
        const previousIsSameLeftHumanGroup =
          message.role === "user" &&
          !isOwnUserMessage &&
          previousMessage !== null &&
          previousMessage.role === "user" &&
          !previousIsOwnUserMessage &&
          previousHumanIdentity?.groupIdentity === humanIdentity?.groupIdentity &&
          shouldAssistantMessagesShareVisualGroup(
            getMessageType(previousMessage),
            getMessageType(message),
          );
        const isGroupHead = !(previousIsSameOwnUserGroup || previousIsSameLeftHumanGroup);
        let isGroupTail = true;
        const nextMessage = neighborInGroup(messages[messageIndex + 1]);
        if (nextMessage && !timeDividers.has(nextMessage.id)) {
          const nextIsOwnUserMessage = isCurrentUserChatMessage(
            nextMessage,
            normalizedCurrentUserId,
            chatClientSessionId,
          );
          const nextHumanIdentity =
            nextMessage.role === "user" ? resolveHumanChatIdentity(nextMessage, humanLabelByUserId) : null;
          const nextIsLeftAligned =
            nextMessage.role === "assistant" || (nextMessage.role === "user" && !nextIsOwnUserMessage);
          const nextAgentIdentity = resolveRowAgentIdentity(nextMessage, runAgentIdentityByRunId);
          const nextGroupIdentity =
            nextMessage.role === "assistant"
              ? `assistant:${(nextAgentIdentity?.handle ?? "").trim() || "assistant"}`
              : nextIsOwnUserMessage
                ? "user:self"
                : nextHumanIdentity?.groupIdentity ?? "user:teammate";
          const nextGroupKey = `${nextIsLeftAligned ? "left" : "right"}:${nextGroupIdentity}`;
          if (
            nextGroupKey === groupKey &&
            !(message.role === "assistant" && areDistinctAgents(messageAgentIdentity, nextAgentIdentity)) &&
            shouldAssistantMessagesShareVisualGroup(
              getMessageType(message),
              getMessageType(nextMessage),
            )
          ) {
            isGroupTail = false;
          }
        }

        const normalizedMessageType = (getMessageType(message) ?? "").trim().toLowerCase();
        const isReplyDraft = isReplyDraftMessage(message);
        const messageAssistantAvatarMotion: AssistantAvatarMotion = isReplyDraft ? "thinking" :
          activeAssistantAvatarMotion?.messageId === message.id
            ? activeAssistantAvatarMotion.motion
            : "idle";
        const isAgentJobThreadMessage = normalizedMessageType === "agent_job_thread";
        if (isAgentJobThreadMessage) jobKeys.add(message.id);
        // A chat opened at a turn's answer shows it in the turn's own row, as ever.
        // Any other message it is opened at says who wrote it, and all its words.
        const isOpenedMessage = message.id === targetedMessageId && !isAgentJobThreadMessage;
        const workflowSpineKey = workflowSpineKeys[messageIndex] ?? null;
        const previousWorkflowSpineKey = messageIndex > 0 ? workflowSpineKeys[messageIndex - 1] ?? null : null;
        const nextWorkflowSpineKey = workflowSpineKeys[messageIndex + 1] ?? null;
        const spineBridgeBefore = !startsTimePeriod && Boolean(workflowSpineKey && workflowSpineKey === previousWorkflowSpineKey);
        const spineBridgeAfter = !timeDividers.has(nextMessage?.id ?? "") && Boolean(workflowSpineKey && workflowSpineKey === nextWorkflowSpineKey);
        const isWorkflowSpineContinuation = message.role === "assistant" && spineBridgeBefore;
        const suppressOuterAssistantAvatar =
          message.role === "assistant" &&
          (isAgentJobThreadMessage ||
            isWorkflowSpineContinuation ||
            shouldSuppressOuterAvatarForConversationThread(message));
        const assistantHandleForMessage =
          message.role === "assistant"
            ? resolveAssistantDisplayHandleForMessage(message, runAgentHandleByRunId) ?? ""
            : "";
        const normalizedPreviousAssistantHandle = previousVisibleAssistantHandle
          ? normalizeAssistantHandleLabel(previousVisibleAssistantHandle)
          : null;
        // Two AIs that share a handle (two members' @pia) are two speakers,
        // each with its own face.
        const isSameSpeakerAsPrevious =
          assistantHandleForMessage === normalizedPreviousAssistantHandle &&
          !areDistinctAgents(
            messageAgentIdentity,
            previousVisibleAssistantMessage
              ? resolveRowAgentIdentity(previousVisibleAssistantMessage, runAgentIdentityByRunId)
              : null,
          );
        const isRepeatedAssistantSpeaker =
          message.role === "assistant" &&
          assistantHandleForMessage.length > 0 &&
          isSameSpeakerAsPrevious;
        const suppressDesktopAssistantAvatar = suppressOuterAssistantAvatar || isRepeatedAssistantSpeaker;
        const usesAssistantAvatarRail = message.role === "assistant" && Boolean(workflowSpineKey) && !isOpenedMessage;
        const showSpeakerIdentity = isOpenedMessage || shouldShowSpeakerIdentityForMessage(message);
        const showRuntimeNoticeIdentity =
          message.role === "assistant" &&
          normalizedMessageType === "runtime_alert" &&
          assistantHandleForMessage.length > 0;
        // The participant rail establishes the sole speaker. Ordinary replies
        // need no repeated heading; activity, failures and search destinations
        // still keep their own attribution/status context.
        const messageRunStatus = extractThreadRunStatus(message);
        const quietSoloReply = identityLayout === "solo" && message.role === "assistant" &&
          ["", "message", "text", "assistant_message"].includes(normalizedMessageType) &&
          (messageRunStatus === null || ["completed", "success", "succeeded"].includes(messageRunStatus)) &&
          !isOpenedMessage && activeAssistantAvatarMotion?.messageId !== message.id;
        const showInlineNarrowSpeakerIdentity =
          (message.role === "assistant" && isOpenedMessage) ||
          showRuntimeNoticeIdentity ||
          (showSpeakerIdentity && !isSameSpeakerAsPrevious);
        const threadTerminalStatusMarker = showInlineNarrowSpeakerIdentity
          ? resolveThreadTerminalStatusMarker(message)
          : null;
        const showNotch = isGroupTail && (trimmedContent.length > 0 || hasFileChanges || hasImageAttachments);
        const hasOwnUserStartBoundaryRisk =
          trimmedContent.length >= 96 ||
          trimmedContent.includes("\n") ||
          hasFileChanges ||
          hasImageAttachments;
        const showStartNotch =
          message.role === "user" &&
          isOwnUserMessage &&
          !isLeftAligned &&
          isGroupHead &&
          hasOwnUserStartBoundaryRisk;
        const bubble =
          message.role === "user" ? (
            <UserMessageBubble
              message={message}
              repeatedQuote={isOwnUserMessage && !isOpenedMessage
                ? repeatedHandoffQuote(message, previousMessage) : undefined}
              projectId={projectId}
              runtimeId={runtimeId}
              align={isLeftAligned ? "left" : "right"}
              showNotch={showNotch}
              showStartNotch={showStartNotch}
              onOpenImage={onOpenImage}
              mentionableAgentHandles={mentionableAgentHandles}
            />
          ) : isReplyDraft ? (
            <NotchedMessageShell align="left" messageId={message.id} testId="chat-reply-draft" showNotch={showNotch} className="chat-reply-draft pr-2">
              <div className="min-w-0" aria-busy="true">
                <ReplyRowText.Consumer>
                  {(text) => <MessageContent isReplyDraft content={text?.get(message.id) ?? message.content}
                    metadata={null} projectId={projectId} mentionableAgentHandles={mentionableAgentHandles} />}
                </ReplyRowText.Consumer>
              </div>
            </NotchedMessageShell>
          ) : isOpenedMessage ? (
            <div className="min-w-0 py-2" data-chat-message-id={message.id} data-testid="chat-matched-message-content">
              <MessageContent content={message.content} metadata={message.metadata} projectId={projectId} mentionableAgentHandles={mentionableAgentHandles} />
            </div>
          ) : (
            <AssistantMessageEntry
              message={message}
              conversationMessages={assistantContextMessages}
              projectId={projectId}
              showNotch={showNotch}
              showAgentIdentityAvatar={showAssistantIdentityAvatar}
              showAgentThreadHeaderIdentity={false}
              runStatusShownInEntryHeader={threadTerminalStatusMarker !== null}
              defaultPlanExpanded={firstPlanMessageId !== null && message.id === firstPlanMessageId}
              onRequestActions={onRequestActions}
              onRequestActionsAtPoint={onRequestActionsAtPoint}
              onCancelTerminalCommand={onCancelTerminalCommand}
              conversationLocalId={conversationLocalId}
              conversationControllerId={conversationControllerId}
              mentionableAgentHandles={mentionableAgentHandles}
              onMessageContextMenu={onMessageContextMenu}
              useOuterWorkflowSpine={Boolean(workflowSpineKey)}
            />
          );

        // Every left-aligned row keeps the avatar gutter (face at group heads,
        // spacer otherwise) so header, body, and chip rows all start on one
        // shared alignment line — Slack-style (#177). Narrow layouts collapse
        // the gutter and the identity label shows its own avatar instead.
        const avatar =
          message.role === "assistant"
            ? usesAssistantAvatarRail
              ? suppressDesktopAssistantAvatar
                ? assistantAvatarPlaceholder
                : showAssistantAvatar
                  ? renderAssistantAvatar(messageMetadata, messageAgentIdentity, {
                      motion: messageAssistantAvatarMotion,
                      scrollReactive: messageAssistantAvatarMotion === "thinking",
                    })
                  : assistantAvatarPlaceholder
              : showInlineNarrowSpeakerIdentity
                ? renderAssistantAvatar(messageMetadata, messageAgentIdentity, {
                    motion: messageAssistantAvatarMotion,
                    scrollReactive: messageAssistantAvatarMotion === "thinking",
                  })
                : assistantAvatarPlaceholder
            : isLeftAligned
              ? isGroupHead && humanIdentity
                ? (
                    <HumanProfilePopover projectId={projectId} userId={humanIdentity.avatarSeed} displayName={humanIdentity.label}>
                      <ChatMessageAvatar
                        kind="human"
                        seed={humanIdentity.avatarSeed}
                        label={humanIdentity.label}
                      />
                    </HumanProfilePopover>
                  )
                : assistantAvatarPlaceholder
              : null;
        const humanSpeakerIdentity =
          message.role === "user" && !isOwnUserMessage && isGroupHead && humanIdentity ? (
            <HumanSpeakerIdentityLabel
              projectId={projectId}
              avatarSeed={humanIdentity.avatarSeed}
              label={humanIdentity.label}
              timestamp={message.timestamp}
              avatarVisibility="narrow"
            />
          ) : null;
        const inlineSpeakerIdentity = showInlineNarrowSpeakerIdentity && !quietSoloReply ? (
          <AssistantSpeakerIdentityLabel
            handle={assistantHandleForMessage}
            timestamp={message.timestamp}
            metadata={messageMetadata}
            agentIdentity={messageAgentIdentity}
            motion={messageAssistantAvatarMotion}
            avatarVisibility={usesAssistantAvatarRail ? "always" : "narrow"}
            statusMarker={threadTerminalStatusMarker}
          />
        ) : null;
        // A reply a turn engine ran says so in one line under its header
        // (docs/Local-Engine-Turns.md 5.7), and so does the one the viewer's
        // own sign-in ran, once they have more than one (11.20). Where the
        // header is not shown (a quiet reply in a chat of one, the same
        // speaker again) the line still is, on its own. A turn's row shows
        // its own.
        const turnEngineSpeakerLine =
          message.role === "assistant" &&
          inlineSpeakerIdentity === null &&
          !isAgentJobThreadMessage &&
          !isReplyDraft &&
          (showsTurnEngineSpeakerLine(messageMetadata) || showsSignInLine(messageMetadata)) ? (
            <TurnEngineSpeakerLine message={message} />
          ) : null;
        const speakerIdentity =
          message.role === "user"
            ? humanSpeakerIdentity
            : usesAssistantAvatarRail
              ? turnEngineSpeakerLine
              : inlineSpeakerIdentity ?? turnEngineSpeakerLine;
        const narrowSpeakerIdentity = usesAssistantAvatarRail ? inlineSpeakerIdentity : null;
        const speakerMarker: ChatSpeakerMarker =
          showSpeakerIdentity
            ? {
                kind: "assistant",
                handle: assistantHandleForMessage,
                avatarSeed: messageAgentIdentity?.avatarSeed ?? assistantHandleForMessage,
                ...(messageAgentIdentity?.id ? { agentId: messageAgentIdentity.id } : {}),
              }
            : message.role === "user" && humanIdentity && !isOwnUserMessage
              ? {
                  kind: "human",
                  label: humanIdentity.label,
                  avatarSeed: humanIdentity.avatarSeed,
                }
              : // One's own messages sit on the right, which already says who
                // wrote them: they name no one.
                { kind: "boundary" };

        rows.push(
          <DeferredChatMessageRow
            key={message.id}
            message={message}
            targeted={message.id === targetedMessageId}
            highlighted={message.id === highlightedMessageId}
            layoutKey={`${chatTextSize}:${identityLayout}:${isLeftAligned}:${Boolean(speakerIdentity)}:${Boolean(narrowSpeakerIdentity)}`}
            eager={anchorIndex >= 0 ? Math.abs(messageIndex - anchorIndex) <= 10 : messageIndex >= messages.length - 20}
            eligible={
              ["", "message", "text", "assistant_message", "user_message"].includes(normalizedMessageType) &&
              !isReplyDraft && !hasImageAttachments && !hasFileChanges && !workflowSpineKey
            }
          >
          <ChatBubbleRow
            accessibleSpeakerLabel={quietSoloReply ? getBuiltInAssistantDisplayName(assistantHandleForMessage || getDefaultAssistantHandle()) ?? assistantHandleForMessage : undefined}
            align={isLeftAligned ? "left" : "right"}
            avatar={avatar}
            collapseAvatarOnNarrow={avatar !== null}
            speakerIdentity={speakerIdentity}
            narrowSpeakerIdentity={narrowSpeakerIdentity}
            speakerMarker={speakerMarker}
            onContextMenu={
              message.role === "assistant" && !isReplyDraft ? (event) => onMessageContextMenu(event, message.id) : undefined
            }
            workflowSpineActive={Boolean(workflowSpineKey)}
            workflowSpineContinuesBefore={spineBridgeBefore}
            workflowSpineContinuesAfter={spineBridgeAfter}
          >
            {bubble}
          </ChatBubbleRow>
          </DeferredChatMessageRow>,
        );
      }

  while (timedSyntheticRowIndex < orderedTimedSyntheticRows.length) {
    rows.push(orderedTimedSyntheticRows[timedSyntheticRowIndex].element);
    timedSyntheticRowIndex += 1;
  }

  return (
    <ChatSiteContext.Provider value={knownSite}>
      <ChatSiteSoFarContext.Provider value={site}>
        <ChatSiteSettledProvider historyReady={historyReady} chatKey={conversationLocalId}>
          <ChatLaterChangesContext.Provider value={laterChanges}>
            <DeferredChatRows key={conversationLocalId} messageCount={messages.length}>
              <ChatRowGroups rows={rows} jobKeys={jobKeys} />
            </DeferredChatRows>
          </ChatLaterChangesContext.Provider>
        </ChatSiteSettledProvider>
      </ChatSiteSoFarContext.Provider>
    </ChatSiteContext.Provider>
  );
});
