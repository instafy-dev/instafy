import { isRecord } from "../utils/isRecord";
import { isUUID } from "../utils/uuid";

export class ReviewRefused extends Error {}

export type AgentReview = {
  sourceMessageId: string;
  targetAgentId?: string;
  // "review" is the original read-only contract, including saved drafts
  // and retries. New editable review drafts start as "request".
  mode: "request" | "review" | "feedback";
  requireDifferentAi?: boolean;
};

export function readAgentReview(value: unknown): AgentReview | undefined {
  if (!isRecord(value) || typeof value.sourceMessageId !== "string" || !isUUID(value.sourceMessageId) ||
      (value.mode !== "request" && value.mode !== "review" && value.mode !== "feedback")) return;
  return {
    sourceMessageId: value.sourceMessageId,
    mode: value.mode,
    ...(typeof value.targetAgentId === "string" && isUUID(value.targetAgentId) ? { targetAgentId: value.targetAgentId } : {}),
    ...(value.mode !== "feedback" && value.requireDifferentAi === true ? { requireDifferentAi: true } : {}),
  };
}

/** Only explicit restrictions and targeted feedback use the guarded send path. */
export function guardedReview(draft?: AgentReview): AgentReview | undefined {
  return draft?.mode === "request" && !draft.requireDifferentAi ? undefined : draft;
}

/** An ordinary draft links the source for quotes and feedback only. It
 * carries no routing, permission, or account settings. */
export function readReviewSourceId(metadata: unknown): string | undefined {
  if (!isRecord(metadata)) return;
  let source: string | undefined;
  for (const record of [metadata, metadata.prompt_metadata, metadata.promptMetadata]) {
    if (!isRecord(record)) continue;
    if (record.agentReview !== undefined) return;
    const id = record.reviewOfMessageId;
    if (id === undefined) continue;
    if (typeof id !== "string" || !isUUID(id) || (source && source !== id)) return;
    source = id;
  }
  return source;
}

/** Optimistic sends keep this on the prompt, stored sends nest the same settings. */
export function readPromptAgentReview(metadata: unknown): AgentReview | undefined {
  if (!isRecord(metadata)) return;
  let review: AgentReview | undefined;
  for (const record of [metadata, metadata.prompt_metadata, metadata.promptMetadata]) {
    if (!isRecord(record) || record.agentReview === undefined) continue;
    const raw = record.agentReview;
    const next = guardedReview(readAgentReview(raw));
    if (!next || !isRecord(raw) ||
        (raw.targetAgentId !== undefined && !next.targetAgentId) ||
        (raw.requireDifferentAi !== undefined && typeof raw.requireDifferentAi !== "boolean") ||
        (raw.requireDifferentAi === true && next.mode === "feedback")) return;
    if (review && (review.sourceMessageId !== next.sourceMessageId || review.mode !== next.mode ||
        review.targetAgentId !== next.targetAgentId || review.requireDifferentAi !== next.requireDifferentAi)) return;
    review = next;
  }
  return review;
}
