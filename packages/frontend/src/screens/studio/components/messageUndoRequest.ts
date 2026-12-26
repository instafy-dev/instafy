import { getBuiltInAssistantDisplayName } from "../../../assistants/localBuiltInAssistantCatalog";
import { isSameLocalDay } from "../../../utils/time";
import type { ChatMessage } from "../types";
import { agentToAsk, type AskableAgents } from "./agentToAsk";
import {
  extractAgentIdentityFromMetadata,
  extractRunIdFromMetadata,
  type AssistantAgentIdentity,
} from "./chatAssistantIdentity";
import { isHiddenByPresentation } from "./chatMessageMetadata";
import { isPersonsMessage } from "./choiceQuestion";

// Conversational undo (#165). Undo on an agent message is an *action* undo, not
// a file revert: the turn may have opened a door, posted a message, or created a
// PR, and reverting the workspace would silently imply those were undone too.
// Clicking Undo therefore sends a normal user message asking the agent to undo
// that specific message's change — the agent decides what undo means (revert
// files, close the door, or explain why it cannot be undone), and the request
// lives in the thread's record. The pure file-revert path stays available from
// the Changes view (Source Control drawer) and the per-file cards, where its
// scope is unambiguous.

/** Window event dispatched by the Undo chip; ChatPanel owns the composer and listens. */
export const REQUEST_MESSAGE_UNDO_EVENT = "instafy:request-message-undo";

export type MessageUndoRequestDetail = {
  /** Id of the agent message whose change should be undone. */
  messageId: string;
  /** The message's timestamp (ms), for a human-readable reference in the text. */
  messageTimestamp?: number | null;
  /**
   * Result callback for the dispatching chip. A refused send (busy gate,
   * missing credentials, no credits) already surfaces its own status message,
   * so the chip only needs to know that nothing was sent — it drops its
   * double-click cooldown instead of sitting disabled after a click that did
   * nothing.
   */
  onSettled?: ((submitted: boolean) => void) | null;
};

export type MessageUndoRequestSubmission = {
  message: string;
  metadata: Record<string, unknown>;
};

export function parseMessageUndoRequestDetail(value: unknown): MessageUndoRequestDetail | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const messageId = typeof record.messageId === "string" ? record.messageId.trim() : "";
  if (!messageId) {
    return null;
  }
  const rawTimestamp = record.messageTimestamp;
  const messageTimestamp =
    typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp) && rawTimestamp > 0
      ? rawTimestamp
      : null;
  const onSettled =
    typeof record.onSettled === "function"
      ? (record.onSettled as (submitted: boolean) => void)
      : null;
  return { messageId, messageTimestamp, onSettled };
}

/** The change an Undo names, as the chat holds it. */
export type UndoTarget = {
  /** The agent whose change it is. */
  author: AssistantAgentIdentity | null;
  /** What the person who asked for the change wrote, ready to quote. */
  request: string | null;
};

/** What the Undo's message goes by, as the chat is at the press. */
export type UndoRequestContext = UndoTarget & AskableAgents & {
  /** The id of this person's own agent of that name. */
  agentId: (handle: string) => string | null | undefined;
  /** Whether that agent reads a message's words and nothing else, as one on Claude Code does. */
  readsOnlyTheWords: (handle: string) => boolean;
};

/** As long as the line that an Undo without an agent leaves (runtime-controller `change_undone.rs`). */
const REQUEST_QUOTE_MAX_CHARS = 140;

/**
 * A request on one line, in its own words: without what it quotes, or the name
 * of the agent it opens with. The names left in it lose their "@", or the
 * message that quotes it would go to them as well.
 */
function quotableRequest(content: string, author: string | null): string | null {
  const line = content.replace(/^\s*>.*$/gmu, " ").replace(/\s+/gu, " ").trim();
  const [first = "", ...rest] = line.split(" ");
  const called = author !== null && first.toLowerCase().replace(/[,:]+$/u, "") === `@${author}`;
  const words = (called ? rest.join(" ") : line).replace(/(?<![\p{L}\p{N}_.-])@(?=[\p{L}\p{N}])/gu, "");
  const characters = Array.from(words);
  return characters.length > REQUEST_QUOTE_MAX_CHARS
    ? `${characters.slice(0, REQUEST_QUOTE_MAX_CHARS - 1).join("").trimEnd()}…`
    : words || null;
}

/** Whose change `messageId` reports, and the message a person asked for it with. */
export function findUndoTarget(messages: readonly ChatMessage[], messageId: string): UndoTarget {
  const reply = messages.find((message) => message.id === messageId);
  if (!reply) return { author: null, request: null };
  const author = extractAgentIdentityFromMetadata(reply.metadata);
  const runId = extractRunIdFromMetadata(reply.metadata);
  const request = messages.find((message) =>
    isPersonsMessage(message) && !isHiddenByPresentation(message) && (reply.promptId
      ? message.promptId === reply.promptId
      : runId !== null && extractRunIdFromMetadata(message.metadata) === runId));
  return { author, request: request ? quotableRequest(request.content, author?.handle ?? null) : null };
}

function changeTime(timestamp: number, now: number): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  const clock = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (isSameLocalDay(date, today)) return ` at ${clock}`;
  const day = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return ` on ${day} at ${clock}`;
}

/**
 * The structured reference is the metadata (the message-create path passes
 * metadata through to the controller verbatim, like replyContext does). The
 * text is the person's own message in the chat, so it names the change in
 * their words, by its time, never by an id. It asks the agent whose change it
 * is, if this person can use it (`agentToAsk`).
 *
 * An agent looks its own message up by the id. One that can't is also told
 * what was asked for: an agent on Claude Code gets a message's words alone
 * and reads no times, and another agent never saw that message.
 */
export function buildUndoRequestSubmission(
  detail: MessageUndoRequestDetail,
  { author, request, agentId, readsOnlyTheWords, ...agents }: UndoRequestContext,
  now: number = Date.now(),
): MessageUndoRequestSubmission {
  const asked = agentToAsk(author?.handle, agents);
  // Another member's @claude is not this person's @claude.
  const askedId = agentId(asked.handle);
  const itsOwn = !author || (author.handle === asked.handle && (!author.id || !askedId || author.id === askedId));
  const looksItUp = itsOwn && !readsOnlyTheWords(asked.handle);
  const whose = itsOwn ? "your" : `${getBuiltInAssistantDisplayName(author.handle) ?? author.handle}’s`;
  const time = detail.messageTimestamp ? changeTime(detail.messageTimestamp, now) : "";
  const about = request && !looksItUp ? `, for “${request}”` : "";
  return {
    message: `${asked.mention}Please undo the change from ${whose} message${time}${about}.`,
    metadata: { undoTargetMessageId: detail.messageId },
  };
}

/**
 * Builds the window-event handler ChatPanel installs. Requests are serialized
 * through a local promise chain: the composer's submitMessage drops concurrent
 * calls while one is in flight, so chaining guarantees a rapid second click is
 * queued behind the first instead of being dropped — and a single click can
 * never double-send. Failures break out of the chain without poisoning it, and
 * are reported back to the dispatcher through the detail's onSettled callback
 * so a refused send does not look like a silent success.
 */
export function createMessageUndoRequestHandler(
  submit: (submission: MessageUndoRequestSubmission) => Promise<boolean>,
  contextOf: (messageId: string) => UndoRequestContext,
): (event: Event) => void {
  let chain: Promise<unknown> = Promise.resolve();
  return (event: Event) => {
    const detail = parseMessageUndoRequestDetail((event as CustomEvent<unknown>).detail);
    if (!detail) {
      return;
    }
    const submission = buildUndoRequestSubmission(detail, contextOf(detail.messageId));
    chain = chain
      .then(() => submit(submission))
      .catch(() => false)
      .then((submitted) => {
        try {
          detail.onSettled?.(submitted === true);
        } catch {
          // A listener fault must not poison the serialization chain.
        }
      });
  };
}
