import { isChoiceAnswer } from "../../../conversations/choiceAnswer";
import { isAutomaticGoalStep } from "../../../conversations/conversationGoals";
import { promptMetadataRecords } from "../../../conversations/runFailurePresentation";
import { isUUID } from "../../../utils/uuid";
import type { ChatMessage } from "../types";
import { isBrowserNoticePrompt } from "./browserHandBack";

/** The card whose approval started this turn. Never infer a press from the text. */
export function spaceAccessReplyTo(message: ChatMessage): string | null {
  if (message.role !== "user" || !isChoiceAnswer(message.metadata)) return null;
  for (const record of promptMetadataRecords(message.metadata)) {
    const id = record.spaceAccessReply;
    if (typeof id === "string" && isUUID(id)) return id;
  }
  return null;
}

export type PromptNoticeKind = "browser-request" | "goal-step" | "space-access";

/** These prompts run in the person's name but Studio or the controller wrote them. */
export function promptNoticeKind(message: ChatMessage): PromptNoticeKind | null {
  if (message.role !== "user") return null;
  if (isBrowserNoticePrompt(message)) return "browser-request";
  if (isAutomaticGoalStep(message)) return "goal-step";
  return spaceAccessReplyTo(message) ? "space-access" : null;
}
