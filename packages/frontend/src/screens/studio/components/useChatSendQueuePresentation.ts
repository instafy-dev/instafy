import { useCallback, useMemo } from "react";
import { resolveClientMessageIdFromMetadata } from "../../../conversations/conversationMessageUtils";
import { readChoiceAnswerAgentHandle } from "../../../conversations/choiceAnswer";
import type { ChatMessage } from "../types";
import { goalTurnCommandText } from "../../../conversations/conversationGoals";
import { queuedConnectorRequest } from "./connectorOffer";
import type { QueuedChatPrompt } from "./ChatSendQueue";
import { buildCollapsedQueuedMessageSummary } from "./chatSendQueueSummary";
import type { QueuedChatSendItem } from "./chatSendQueueStorage";
import { isServerQueuedChatSendItem } from "./useChatServerSendQueue";

type QueueStatusAction = {
  label: string;
  disabled: boolean;
  pending: boolean;
};

type QueueSummaryItem = {
  handle: string;
  count: number;
};

export type HeldMessageRetry = (handles: readonly string[]) => NonNullable<QueuedChatPrompt["manualSend"]>;

export function useChatSendQueuePresentation({
  activeConversationControllerId,
  activeConversationRun,
  aiMissing,
  chatSendQueue,
  recentMessages,
  currentRuntime,
  hostedRuntimeEnsuring,
  isAssistantTyping,
  heldMessageRetry,
  outOfCredits,
  resolvePromptAgentTargets,
  runtimeControllerEnabled,
  runtimeEnsureError,
  runtimeReady,
  sendingAttachment,
  waitingForPreferredRuntime,
}: {
  activeConversationControllerId: string | null;
  activeConversationRun: unknown;
  /** No AI is connected, or none is the default. False while that is looked up, or could not be. */
  aiMissing: boolean;
  chatSendQueue: QueuedChatSendItem[];
  recentMessages?: readonly Pick<ChatMessage, "role" | "metadata">[];
  currentRuntime: { isLikelyLocal?: boolean | null } | null;
  hostedRuntimeEnsuring: boolean;
  isAssistantTyping: boolean;
  heldMessageRetry: HeldMessageRetry;
  outOfCredits: boolean;
  resolvePromptAgentTargets: (
    input: string,
    options: { useSticky: boolean; updateSticky?: boolean; answersAgentHandle?: string | null },
  ) => { targetHandles: string[] };
  runtimeControllerEnabled: boolean;
  runtimeEnsureError: string | null;
  runtimeReady: boolean;
  sendingAttachment: boolean;
  waitingForPreferredRuntime: boolean;
}) {
  const resolveQueuedItemTargets = useCallback(
    (item: QueuedChatSendItem): string[] => {
      if (item.targetAgentHandles.length > 0) {
        return item.targetAgentHandles;
      }
      // Retry the same recipients submit will use, without changing the sticky
      // recipient just because a held message is visible.
      if (item.needsManualSend) {
        return resolvePromptAgentTargets(item.message.trim(), {
          useSticky: true, updateSticky: false, answersAgentHandle: readChoiceAnswerAgentHandle(item.metadata),
        }).targetHandles;
      }
      return resolvePromptAgentTargets(item.message, { useSticky: false }).targetHandles;
    },
    [resolvePromptAgentTargets],
  );

  const queuedTargetHandlesByItemId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const item of chatSendQueue) {
      map.set(item.id, resolveQueuedItemTargets(item));
    }
    return map;
  }, [chatSendQueue, resolveQueuedItemTargets]);

  const queuedByAgentHandle = useMemo(() => {
    const map = new Map<string, number>();
    for (const handles of queuedTargetHandlesByItemId.values()) {
      for (const handle of handles) {
        map.set(handle, (map.get(handle) ?? 0) + 1);
      }
    }
    return map;
  }, [queuedTargetHandlesByItemId]);

  const chatSendQueueDisplay = useMemo<QueuedChatPrompt[]>(() => {
    const lacks = ({ retry }: QueuedChatSendItem) =>
      retry?.lacks === "ai" && aiMissing ? "No AI is set up to send this."
        : retry?.lacks === "credits" && outOfCredits ? "No credits left to send this." : null;
    return chatSendQueue.map((item) => ({
      id: item.id,
      message: queuedConnectorRequest(item.message, item.metadata) ?? item.message,
      targetHandles: queuedTargetHandlesByItemId.get(item.id) ?? [],
      browserTargetLabel:
        item.browserPageTarget?.label ?? (item.browserLaunchMode === "new_page" ? "Another site" : null),
      errorMessage:
        isServerQueuedChatSendItem(item) && item.status === "failed"
          ? item.errorMessage ?? "Send failed. Use send now to retry, or remove it."
          : item.reason ?? lacks(item),
      ...(item.retry?.at && !lacks(item) ? { note: "Couldn’t send this yet. Trying again soon." } : {}),
      manualSend: item.needsManualSend ? heldMessageRetry(queuedTargetHandlesByItemId.get(item.id) ?? []) : undefined,
      // An edit cannot change a saved goal or retain a setup approval for new words.
      ...(goalTurnCommandText(item.metadata) || queuedConnectorRequest(item.message, item.metadata)
        ? { editable: false } : {}),
    }));
  }, [aiMissing, chatSendQueue, heldMessageRetry, outOfCredits, queuedTargetHandlesByItemId]);

  // Delivery can reach the conversation before the refreshed queue, and a
  // lost receipt can leave a local copy. Only collapse the same send, never
  // two requests with identical words. Leave queue actions and storage alone.
  const queuePreviewItems = useMemo(() => {
    if (!chatSendQueueDisplay.length) return [];
    const seen = new Set<string>();
    for (const message of recentMessages ?? []) {
      if (message.role !== "user") continue;
      const id = resolveClientMessageIdFromMetadata(message.metadata ?? null);
      if (id) seen.add(id);
    }
    return chatSendQueueDisplay.filter((_, index) => {
      const item = chatSendQueue[index];
      // The controller assigns this fallback ID on dispatch.
      const id = item.clientMessageId ?? (isServerQueuedChatSendItem(item) ? `send-queue:${item.id}` : item.id);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }, [chatSendQueue, chatSendQueueDisplay, recentMessages]);

  const queuedSummaryItems = useMemo<QueueSummaryItem[]>(() => {
    return Array.from(queuedByAgentHandle.entries())
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([handle, count]) => ({ handle, count }));
  }, [queuedByAgentHandle]);

  const totalQueuedCount = chatSendQueue.length;
  const queueQuickSendItem = chatSendQueueDisplay[0] ?? null;

  const queueStatusLabel = useMemo(() => {
    if (totalQueuedCount === 0) {
      return null;
    }
    // resolveChatComposerAffordances compares these three: change them together.
    if (waitingForPreferredRuntime || hostedRuntimeEnsuring) {
      return "Waiting for a machine";
    }
    if (runtimeEnsureError && !runtimeReady) {
      return "Machine didn't start";
    }
    if (!runtimeReady) {
      return "Machine not ready";
    }
    if (activeConversationRun || isAssistantTyping || sendingAttachment) {
      return "Reply in progress";
    }
    if (!activeConversationControllerId) {
      return "Syncing chat";
    }
    return "Ready to send";
  }, [
    activeConversationControllerId,
    activeConversationRun,
    hostedRuntimeEnsuring,
    isAssistantTyping,
    runtimeEnsureError,
    runtimeReady,
    sendingAttachment,
    totalQueuedCount,
    waitingForPreferredRuntime,
  ]);

  const queueStatusAction = useMemo<QueueStatusAction | null>(() => {
    if (totalQueuedCount === 0 || !runtimeControllerEnabled) {
      return null;
    }
    if (waitingForPreferredRuntime || hostedRuntimeEnsuring) {
      return {
        label: "Starting…",
        disabled: true,
        pending: true,
      };
    }
    if (runtimeEnsureError && !runtimeReady) {
      return {
        label: "Retry",
        disabled: false,
        pending: false,
      };
    }
    if (!runtimeReady) {
      return {
        label: currentRuntime?.isLikelyLocal ? "Reconnect" : "Start",
        disabled: false,
        pending: false,
      };
    }
    return null;
  }, [
    currentRuntime?.isLikelyLocal,
    hostedRuntimeEnsuring,
    runtimeControllerEnabled,
    runtimeEnsureError,
    runtimeReady,
    totalQueuedCount,
    waitingForPreferredRuntime,
  ]);

  const collapsedQueuedMessageSummary = useMemo(
    () => buildCollapsedQueuedMessageSummary(queueQuickSendItem, totalQueuedCount),
    [queueQuickSendItem, totalQueuedCount],
  );

  return {
    chatSendQueueDisplay,
    queuePreviewItems,
    collapsedQueuedMessageSummary,
    queueQuickSendItem,
    queuedByAgentHandle,
    queuedSummaryItems,
    queuedTargetHandlesByItemId,
    queueStatusAction,
    queueStatusLabel,
    resolveQueuedItemTargets,
    totalQueuedCount,
  };
}
