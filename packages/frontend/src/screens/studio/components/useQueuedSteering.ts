import { useLayoutEffect, useRef, useState } from "react";
import { createConversationClientSendId, steerQueuedMessage } from "../../../services/runtimeController/sendIntents";
import type { QueuedChatPrompt } from "./ChatSendQueue";
import type { ServerQueuedChatSendItem } from "./useChatServerSendQueue";

type Target = {
  handle: string;
  runId: string | null;
  jobId: string | null;
  disabledReason?: string | null;
  queued?: boolean;
};

type Options = {
  userId: string | null;
  conversationId: string | null;
  items: ServerQueuedChatSendItem[];
  targets: Target[];
  disabled: boolean;
  canWrite: () => boolean;
  refresh: () => void;
  onApplied: (item: ServerQueuedChatSendItem, handle: string, runId: string) => void;
  warn: (message: string) => void;
};

// A pending receipt already owns its queue entry. Reconcile only the very
// same command, never replay the text as a separate steer or a regular send.
async function applySteer(input: Parameters<typeof steerQueuedMessage>[0], runId: string) {
  let commandId: string | undefined;
  for (let attempt = 0; attempt < 9; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 600));
    if (input.signal?.aborted) break;
    const result = await steerQueuedMessage(input);
    if (!result?.commandId || result.runId !== runId || (commandId && result.commandId !== commandId)) break;
    if (result.state === "applied" && result.messageId) return "applied";
    if (result.state === "rejected") return "rejected";
    if (result.state !== "pending" && result.state !== "delivering") break;
    commandId = result.commandId;
  }
  return "unknown";
}

export function useQueuedSteering(options: Options) {
  const { conversationId, userId, items, targets, disabled } = options;
  const [pendingId, setPendingId] = useState<string | null>(null);
  const sending = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    setPendingId(null);
    return () => {
      sending.current?.abort();
      sending.current = null;
    };
  }, [conversationId, userId]);

  function withSteering(display: QueuedChatPrompt): QueuedChatPrompt {
    if (!conversationId || !userId || disabled || display.editable === false || display.manualSend) return display;
    const item = items.find(row => row.id === display.id);
    if (!item?.canSteer || !item.updatedAt || item.status !== "queued" || item.targetAgentHandles.length !== 1) return display;
    const [handle] = item.targetAgentHandles;
    const target = targets.find(t => t.handle === handle);
    if (!target?.jobId || !target.runId || target.disabledReason || target.queued) return display;
    const { runId, jobId } = target;
    const { updatedAt } = item;

    const onPress = async () => {
      if (sending.current || !options.canWrite()) return;
      const clientSendId = createConversationClientSendId();
      if (!clientSendId) {
        options.warn("This browser couldn’t create a secure message ID. The message is still queued.");
        return;
      }
      const abort = new AbortController();
      sending.current = abort;
      setPendingId(display.id);
      const status = await applySteer({
        conversationId, expectedUserId: userId, entryId: display.id,
        clientSendId, expectedUpdatedAt: updatedAt,
        expectedActiveJobId: jobId, targetAgentHandle: handle, signal: abort.signal,
      }, runId).catch(() => "unknown");
      if (abort.signal.aborted) return;
      sending.current = null;
      setPendingId(null);
      if (status === "applied") options.onApplied(item, handle, runId);
      else options.warn(status === "rejected"
        ? "The agent didn’t accept this message. Review it in the queue."
        : "Couldn’t confirm the steer. Check the chat and queue before retrying.");
      options.refresh();
    };
    return { ...display, steer: { onPress, pending: pendingId === display.id, disabled: !!pendingId } };
  }
  return { withSteering, steering: !!pendingId };
}
