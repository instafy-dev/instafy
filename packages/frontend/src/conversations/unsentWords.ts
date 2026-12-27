import { queuedItemSentAs } from "../screens/studio/components/chatSendQueueStorage";
import { takeChatSendQueue } from "../screens/studio/components/useChatLocalSendQueue";
import type { ChatMessage } from "../screens/studio/types";
import { isRecord } from "../utils/isRecord";
import { isChoiceAnswer } from "./choiceAnswer";
import { isUuid, resolveClientMessageIdFromMetadata } from "./conversationMessageUtils";
import type { RecoveredDraft } from "./conversationState";

/**
 * Whether the person typed these words, which their message says of itself
 * (useChatSubmitFlow.ts withPersonInput). One that waited and then went out by
 * itself says `input: null`. A button's words are nobody's to get back.
 */
function areTheirWords(metadata: Record<string, unknown> | null | undefined): boolean {
  const input = metadata?.input;
  return !isChoiceAnswer(metadata) && (input === null || (isRecord(input) && input.kind === "person"));
}

/**
 * Whether only this page has a message of the person's: it is on its way, or it
 * never got to the server, which keeps each one under an id of its own, a UUID.
 */
export function isUnsentMessage({ id, role, metadata }: ChatMessage): boolean {
  return role === "user" && !isUuid(id) && areTheirWords(metadata);
}

/**
 * The words the person wrote for a chat they just lost, and that it never got:
 * its unsent messages, then what waits on this device to go out there. That
 * queue (chatSendQueueKeys) is empty after this, so nothing written for the
 * people of the lost chat goes out by itself from the new one in its place.
 */
export function takeUnsentWords(messages: readonly ChatMessage[], queueKeys: readonly string[] | null): RecoveredDraft[] {
  const waiting = queueKeys ? takeChatSendQueue(queueKeys) : [];
  // One that is just going out is in both.
  const isWaiting = ({ metadata }: ChatMessage) => waiting.some((item) =>
    queuedItemSentAs(item) === resolveClientMessageIdFromMetadata(metadata ?? null));
  return [
    ...messages.filter((message) => isUnsentMessage(message) && !isWaiting(message))
      .map(({ content }) => ({ draft: content, draftEditorState: null })),
    ...waiting.filter(({ metadata }) => areTheirWords(metadata))
      .map(({ message, editorState }) => ({ draft: message, draftEditorState: editorState })),
  ];
}
