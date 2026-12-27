import type { ChatMessage } from "../types";
import { getMessageType } from "./chatMessageMetadata";
import { newestTurnMessages, readPendingHandBack, readTurnJobIds } from "./chatMessagePresentation";
import { coerceThreadMessages } from "./threadPreviewHelpers";
import { findTurnReply, isSucceededReply } from "./turnReply";

/**
 * The answer an agent's turn shows in its row. Its steps, notes and earlier
 * answers are in Details, and its failure or Stop is worded by the row. While a
 * browser turn's hand-back starts, the row shows no answer.
 */
function shownAnswerId(row: ChatMessage): string | null {
  if (getMessageType(row) !== "agent_job_thread" || readPendingHandBack(row)) return null;
  const messages = coerceThreadMessages(row.metadata?.threadMessages);
  const reply = findTurnReply(newestTurnMessages(messages, readTurnJobIds(row)));
  return reply && isSucceededReply(reply) ? reply.id : null;
}

/** The row that shows the message a chat is opened at: its own, or its turn's when that shows it as its answer. */
export function openedMessageRowId(rows: ChatMessage[], targetId: string | null): string | null {
  if (!targetId) return null;
  const row = rows.find((message) => message.id === targetId) ?? rows.find((message) => shownAnswerId(message) === targetId);
  return row?.id ?? null;
}

/** Keep the stored match visible even when the ordinary transcript groups or hides its event. */
export function revealCanonicalMessageTarget(displayed: ChatMessage[], messages: ChatMessage[], targetId: string | null): ChatMessage[] {
  if (!targetId) return displayed;
  const target = messages.find((message) => message.id === targetId);
  if (!target) return displayed;
  const rowId = openedMessageRowId(displayed, targetId);
  if (rowId === targetId) return displayed.map((message) => message.id === targetId ? target : message);
  if (rowId) return displayed;
  const next = [...displayed];
  const insertAt = next.findIndex((message) => message.timestamp > target.timestamp);
  next.splice(insertAt < 0 ? next.length : insertAt, 0, target);
  return next;
}
