import { createContext, useLayoutEffect, useRef } from "react";
import { isReplyDraftMessage, readTurnReplyDraft } from "../../../conversations/replyDrafts";
import type { ChatMessage } from "../types";
import { extractThreadRunStatus } from "./threadPreviewHelpers";

// Only the draft body subscribes. A draft can be its own row or the reply
// inside a turn, including a retry or hand-back placed on an earlier turn.
export const ReplyRowText = createContext<ReadonlyMap<string, string> | null>(null);

function sameRow(before: ChatMessage, after: ChatMessage): boolean {
  if (before === after) return true;
  if (before.id !== after.id) return false;
  if (isReplyDraftMessage(after)) {
    // replyDraftChatMessage derives every field except the text from these
    // values. A change to the status can affect speaker attribution.
    return isReplyDraftMessage(before) && before.timestamp === after.timestamp &&
      before.metadata?.runId === after.metadata?.runId &&
      before.metadata?.jobId === after.metadata?.jobId &&
      extractThreadRunStatus(before) === extractThreadRunStatus(after);
  }
  // With the same underlying transcript, placeReplyDrafts only copies a
  // turn to attach text. Always rebuild on attachment or removal.
  return readTurnReplyDraft(before.metadata) !== null && readTurnReplyDraft(after.metadata) !== null;
}

export function useReplyRowLayout(source: ChatMessage[] | null, visible: ChatMessage[]) {
  const prior = useRef<{ source: ChatMessage[]; rows: ChatMessage[] } | null>(null);
  const last = prior.current;
  const rows = source && last?.source === source && last.rows.length === visible.length &&
    visible.every((message, index) => sameRow(last.rows[index], message)) ? last.rows : visible;
  useLayoutEffect(() => {
    prior.current = source ? { source, rows } : null;
  }, [source, rows]);

  const text = source ? new Map<string, string>() : null;
  if (text) {
    for (const message of visible) {
      const content = isReplyDraftMessage(message) ? message.content : readTurnReplyDraft(message.metadata);
      if (content !== null) text.set(message.id, content);
    }
  }
  return { rows, text };
}
