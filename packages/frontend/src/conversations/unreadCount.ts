import type { ChatMessage } from "../screens/studio/types";
import { isBrowserNoticePrompt } from "../screens/studio/components/browserHandBack";
import { isHiddenByPresentation } from "../screens/studio/components/chatMessageMetadata";
import { isAutomaticGoalStep } from "./conversationGoals";
import { isTimelineMessage } from "./conversationMessageUtils";
import { promptMetadataRecords } from "./runFailurePresentation";
import { isRecord } from "../utils/isRecord";

// A line kept out of the transcript (`presentation.hidden`, such as the one an
// Undo leaves in the chat's history) is no reply anyone can read: never unread.
export function isUnreadEligibleAssistantMessage(message: ChatMessage): boolean {
  return message.role === "assistant" && !isTimelineMessage(message) && !isHiddenByPresentation(message);
}

/**
 * Whether nobody wrote a message that is stored in a person's name: a goal's
 * next step, a scheduled run's prompt, or what Studio sends for Octo's browser.
 * The controller's notifications leave out the same ones (docs/Notifications.md).
 */
function isPromptNobodyWrote(message: ChatMessage): boolean {
  return isAutomaticGoalStep(message) || isBrowserNoticePrompt(message) ||
    promptMetadataRecords(message.metadata).some((record) => isRecord(record.automation));
}

export function isUnreadEligibleConversationMessage(
  message: ChatMessage,
  currentUserId: string | null | undefined,
): boolean {
  if (isUnreadEligibleAssistantMessage(message)) {
    return true;
  }
  if (message.role !== "user" || isHiddenByPresentation(message) || isPromptNobodyWrote(message)) {
    return false;
  }

  const authorId = message.authorId?.trim() ?? "";
  const viewerId = currentUserId?.trim() ?? "";
  return authorId.length > 0 && viewerId.length > 0 && authorId !== viewerId;
}

function getUnreadMessageKey(message: ChatMessage): string {
  const id = typeof message.id === "string" ? message.id.trim() : "";
  if (id.length > 0) {
    return `id:${id}`;
  }
  return `fallback:${message.role}:${Math.floor(message.timestamp)}:${message.content.trim()}`;
}

function countNewUnreadMessages(
  previousMessages: ChatMessage[],
  nextMessages: ChatMessage[],
  isEligible: (message: ChatMessage) => boolean,
): number {
  const seen = new Set<string>();
  previousMessages.forEach((message) => {
    if (!isEligible(message)) {
      return;
    }
    seen.add(getUnreadMessageKey(message));
  });

  let added = 0;
  nextMessages.forEach((message) => {
    if (!isEligible(message)) {
      return;
    }
    const key = getUnreadMessageKey(message);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    added += 1;
  });

  return added;
}

export function countNewUnreadAssistantMessages(
  previousMessages: ChatMessage[],
  nextMessages: ChatMessage[],
): number {
  return countNewUnreadMessages(
    previousMessages,
    nextMessages,
    isUnreadEligibleAssistantMessage,
  );
}

export function countNewUnreadConversationMessages(
  previousMessages: ChatMessage[],
  nextMessages: ChatMessage[],
  currentUserId: string | null | undefined,
): number {
  return countNewUnreadMessages(previousMessages, nextMessages, (message) =>
    isUnreadEligibleConversationMessage(message, currentUserId),
  );
}
