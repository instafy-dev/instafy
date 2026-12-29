import type { ChatMessage } from "../screens/studio/types";
import { isPersonsMessage } from "../screens/studio/components/choiceQuestion";
import { readContinuedStop } from "../screens/studio/components/controllerConversationNotice";
import { getDefaultAssistantHandle } from "../assistants/localBuiltInAssistantCatalog";
import type { RunRecord } from "../types";
import { isRecord } from "../utils/isRecord";
import { normalizeAgentHandles } from "./assistantMentions";
import { isChoiceAnswer } from "./choiceAnswer";
import type { ConversationState } from "./conversationState";
import { promptMetadataRecords, readRunFailureRetryOf } from "./runFailurePresentation";

/** The agents a prompt was sent with; none for one that asked no agent, such as a terminal command. */
const selectionOf = (prompt: Pick<ChatMessage, "metadata"> | null | undefined) =>
  promptMetadataRecords(prompt?.metadata).map((record) => record.agentSelection).find(isRecord);

/**
 * Whether a prompt of the person's says whom they are talking to. One that
 * goes to a certain agent whoever that is does not: a press on a question's
 * button, a turn sent again, or a goal resumed.
 */
function saysWhomTheyTalkTo(prompt: ChatMessage): boolean {
  return selectionOf(prompt) !== undefined && isPersonsMessage(prompt) && !isChoiceAnswer(prompt.metadata) &&
    readRunFailureRetryOf(prompt) === null && readContinuedStop(prompt) === null;
}

function latestPromptOf(
  userId: string,
  chat: Pick<ConversationState, "controllerId" | "messages">,
  runs: Record<string, RunRecord> | null | undefined,
): ChatMessage | null {
  const message = chat.messages.findLast((each) => each.authorId === userId && saysWhomTheyTalkTo(each));
  if (message || !chat.controllerId) {
    return message ?? null;
  }
  // After a reload a turn with many steps leaves its message out of the newest
  // ones the page has. A run keeps what its prompt was sent with.
  return Object.values(runs ?? {})
    .filter((run) => run.conversationId === chat.controllerId && run.metadata?.userId === userId)
    .map((run): ChatMessage => ({
      id: run.id, role: "user", content: "", timestamp: Date.parse(run.createdAt ?? "") || 0, metadata: run.metadata,
    }))
    .filter(saysWhomTheyTalkTo)
    .sort((a, b) => a.timestamp - b.timestamp)
    .at(-1) ?? null;
}

const handlesIn = (value: unknown) =>
  normalizeAgentHandles(Array.isArray(value) ? value.filter((handle) => typeof handle === "string") : []);

const sameAgents = (some: string[], others: string[]) =>
  some.length === others.length && some.every((handle) => others.includes(handle));

/** A local default for general messages when there is no fixed recipient.
 * Count direct interactions in the loaded chat, never assistant output or
 * other people's messages. The latest interaction wins an equal count. */
export function usualChatAgent(
  messages: readonly ChatMessage[], userId: string | null, enabled: readonly string[],
): string | null {
  if (!userId) return null;
  let preferred: string | null = null;
  let highestCount = 0;
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (message.authorId !== userId || !saysWhomTheyTalkTo(message)) continue;
    const selection = selectionOf(message);
    const named = handlesIn(selection?.mentions);
    const recipients = named.length ? named : handlesIn(selection?.active);
    if (recipients.length !== 1 || !enabled.includes(recipients[0])) continue;
    const handle = recipients[0];
    const count = (counts.get(handle) ?? 0) + 1;
    counts.set(handle, count);
    if (count >= highestCount) {
      highestCount = count;
      preferred = handle;
    }
  }
  return preferred;
}

/**
 * The agent a person is talking to in a chat of their own, as the chat itself
 * tells it: the one their latest message there named, or went on with. The page
 * they do it on remembers that by itself. After a reload or on another device a
 * message that names nobody went to the chat's own agent instead, and nothing
 * said so.
 *
 * Null when they talk to the chat's own agents. Also when those are others now
 * than that message was sent with: then who is in the chat is the last thing
 * they said about it.
 */
export function agentTalkedTo(
  chat: Pick<ConversationState, "controllerId" | "messages" | "assistantEnabled" | "extraAgentHandles">,
  runs: Record<string, RunRecord> | null | undefined,
  currentUserId: string | null,
): string | null {
  const own = normalizeAgentHandles([
    ...(chat.assistantEnabled ? [getDefaultAssistantHandle()] : []),
    ...chat.extraAgentHandles,
  ]);
  if (!currentUserId || own.length === 0) {
    return null;
  }
  const selection = selectionOf(latestPromptOf(currentUserId, chat, runs));
  const named = handlesIn(selection?.mentions);
  const active = handlesIn(selection?.active);
  // A message that waited in a queue gives whom it goes to as both.
  if (!sameAgents(active, own) && !sameAgents(active, named)) {
    return null;
  }
  return named.filter((handle) => handle !== getDefaultAssistantHandle()).at(-1) ?? null;
}
