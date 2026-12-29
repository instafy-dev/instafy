import { resolveClientMessageIdFromMetadata } from "../../../conversations/conversationMessageUtils";
import type { ChatMessage } from "../types";
import { queuedItemSentAs, type QueuedChatSendItem } from "./chatSendQueueStorage";

/** Display only until the ordinary user row or queue takes over. Identical
 * text can be sent twice, so only this send's id can replace its preview. */
export function pendingUserMessageForTranscript(
  pending: ChatMessage | null,
  messages: readonly ChatMessage[],
  queue: readonly QueuedChatSendItem[],
): ChatMessage | null {
  if (!pending) return null;
  const id = resolveClientMessageIdFromMetadata(pending.metadata ?? null);
  if (!id || queue.some(item => queuedItemSentAs(item) === id)) return null;
  return messages.some(message => message.role === "user" &&
    resolveClientMessageIdFromMetadata(message.metadata ?? null) === id) ? null : pending;
}
