import { getDefaultAssistantHandle } from "../../../assistants/localBuiltInAssistantCatalog";
import type { ChatMessage } from "../types";
import { agentToAsk, type AskableAgents } from "./agentToAsk";
import { extractAgentIdentityFromMetadata } from "./chatAssistantIdentity";
import { agentJobThreadReplies } from "./chatMessagePresentation";

export type MessageSelectionReplyAction = "reply" | "summarize" | "explain_more";

export type MessageSelectionReplyContext = {
  kind: "message_selection";
  conversationId: string | null;
  messageId: string;
  action: MessageSelectionReplyAction;
  selectedText: string;
  textStart: number | null;
  textEnd: number | null;
  selectionHash: string;
  sourceContentHash: string;
};

export type CurrentMessageSelection = {
  messageId: string;
  selectedText: string;
};

const MAX_QUOTED_SELECTION_LENGTH = 1200;

function stableTextHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function normalizeSelectedMessageText(value: string): string {
  const normalized = value
    .replace(/\u00a0/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (!normalized.includes("\n")) {
    return normalized;
  }

  const lines = normalized.split("\n");
  const output: string[] = [];
  let current = "";

  const flushCurrent = () => {
    if (current) {
      output.push(current);
      current = "";
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushCurrent();
      if (output[output.length - 1] !== "") {
        output.push("");
      }
      continue;
    }

    const startsStructuredLine = /^([-*]|\d+[.)]|#{1,6}|>)\s+/.test(line);
    const previousLooksComplete = /[.!?:]$/.test(current);
    const nextStartsSentence = /^[A-Z0-9]/.test(line);
    if (!current || startsStructuredLine || (previousLooksComplete && nextStartsSentence)) {
      flushCurrent();
      current = line;
      continue;
    }

    current += /^[,.;:!?)]/.test(line) ? line : ` ${line}`;
  }

  flushCurrent();
  return output.join("\n").trim();
}

function getElementForSelectionNode(node: Node | null): Element | null {
  if (!node) {
    return null;
  }
  return node instanceof Element ? node : node.parentElement;
}

export function getCurrentMessageSelection(): CurrentMessageSelection | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed) {
    return null;
  }
  const selectedText = selection.toString().trim();
  if (!selectedText) {
    return null;
  }
  const messageElement =
    Array.from(document.querySelectorAll<HTMLElement>("[data-chat-message-id]")).find((element) => {
      const anchorElement = getElementForSelectionNode(selection.anchorNode);
      const focusElement = getElementForSelectionNode(selection.focusNode);
      return Boolean(
        element.dataset.chatMessageId &&
          anchorElement &&
          focusElement &&
          element.contains(anchorElement) &&
          element.contains(focusElement),
      );
    }) ?? null;
  const messageId = messageElement?.dataset.chatMessageId ?? "";
  if (!messageId) {
    return null;
  }
  return { messageId, selectedText };
}

export function getCurrentSelectedTextForMessage(messageId: string): string | null {
  const selection = getCurrentMessageSelection();
  if (!selection || selection.messageId !== messageId) {
    return null;
  }
  return selection.selectedText;
}

export function shouldAttachPendingReplyContext(
  context: MessageSelectionReplyContext | null,
  message: string,
): context is MessageSelectionReplyContext {
  if (!context) {
    return false;
  }
  const trimmed = message.trimStart();
  const quote = formatSelectionReplyComposerText({ context }).trimEnd();
  return trimmed === quote || trimmed.startsWith(quote + "\n");
}

export function shouldStageSelectionReplyDraft(action: MessageSelectionReplyAction): boolean {
  return action === "reply";
}

const lettersAndDigits = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The saved message the selected words are in. An agent's turn with steps is
 * one row in the chat, with an ID made up for it (`agent-job-thread:…`), so a
 * quote that named the row led nowhere: "Open quoted source" could not load
 * it, and nobody could tell that a reply to Octo was one.
 */
export function quotedMessage(row: ChatMessage, selectedText: string): ChatMessage {
  const replies = agentJobThreadReplies(row);
  // The page shows the words without their Markdown.
  const words = lettersAndDigits(selectedText);
  return replies.find((reply) => lettersAndDigits(reply.content).includes(words))
    ?? replies.find((reply) => reply.role === "assistant")
    ?? row;
}

/**
 * What "Summarize" and "Explain more" send under the quote. An agent's words
 * always have an agent to ask (`agentToAsk`). A person's go to whoever a
 * message goes to now, who can be the teammates alone.
 */
export function askAboutSelection({
  action,
  quoted,
  ...agents
}: {
  action: Exclude<MessageSelectionReplyAction, "reply">;
  /** The message the words are in (`quotedMessage`). */
  quoted: ChatMessage;
} & AskableAgents): string {
  const request = action === "summarize" ? "Summarize" : "Explain more";
  const personsWords = quoted.role !== "assistant";
  if (personsWords && agents.currentAgents.length !== 1) return request;
  const author = personsWords ? null : extractAgentIdentityFromMetadata(quoted.metadata)?.handle;
  return `${agentToAsk(author, agents).mention}${request}`;
}

/**
 * The name a typed reply to an agent's words starts with, after the quote, so
 * that it goes to that agent. The person sees in the message box who is asked,
 * and can take the name out. Empty where the reply gets there by itself, and
 * where it isn't clear that it should: a person's words, an agent this person
 * can't use, or a draft that already says whom it is for.
 */
export function replyAddress({
  quoted,
  draftNamesAgent,
  ...agents
}: {
  /** The message the words are in (`quotedMessage`). */
  quoted: ChatMessage;
  draftNamesAgent: boolean;
} & AskableAgents): string {
  const author = quoted.role === "assistant" ? extractAgentIdentityFromMetadata(quoted.metadata)?.handle : null;
  if (!author || draftNamesAgent || !agents.nameableAgents.includes(author)) return "";
  // Beside teammates, a reply to Octo's words is Octo's by the quote alone
  // (resolveGroupParticipationReplyTargets). Any other agent has to be named.
  const hasTeammates = agents.hasTeammates && author !== getDefaultAssistantHandle();
  return agentToAsk(author, { ...agents, hasTeammates }).mention;
}

export function buildMessageSelectionReplyContext({
  action,
  conversationId,
  message,
  selectedText,
}: {
  action: MessageSelectionReplyAction;
  conversationId: string | null;
  message: ChatMessage;
  selectedText: string;
}): MessageSelectionReplyContext | null {
  const normalizedSelection = normalizeSelectedMessageText(selectedText);
  if (!normalizedSelection) {
    return null;
  }

  const source = quotedMessage(message, selectedText);
  const sourceContent = source.content ?? "";
  const exactStart = sourceContent.indexOf(normalizedSelection);
  const textStart = exactStart >= 0 ? exactStart : null;
  const textEnd = textStart !== null ? textStart + normalizedSelection.length : null;

  return {
    kind: "message_selection",
    conversationId,
    messageId: source.id,
    action,
    selectedText: normalizedSelection,
    textStart,
    textEnd,
    selectionHash: stableTextHash(normalizedSelection),
    sourceContentHash: stableTextHash(sourceContent),
  };
}

export function formatSelectionReplyComposerText({
  context,
  instruction,
}: {
  context: Pick<MessageSelectionReplyContext, "selectedText">;
  instruction?: string | null;
}): string {
  const trimmed = context.selectedText.trim();
  const clipped =
    trimmed.length > MAX_QUOTED_SELECTION_LENGTH
      ? `${trimmed.slice(0, MAX_QUOTED_SELECTION_LENGTH).trimEnd()}...`
      : trimmed;
  const quote = clipped
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  const normalizedInstruction = instruction?.trim() ?? "";
  return normalizedInstruction ? `${quote}\n\n${normalizedInstruction}` : `${quote}\n\n`;
}
