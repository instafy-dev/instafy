import { isRecord } from "../utils/isRecord";
import { isUUID } from "../utils/uuid";

// The only cross-turn link. The actual request and any shared reply are
// always visible in the editor. Connection choices stay on the owner's side.
export class ReviewRefused extends Error {}

export type AgentReview = {
  sourceMessageId: string;
  targetAgentId?: string;
  mode: "review" | "feedback";
  requireDifferentAi?: boolean;
};

export function readAgentReview(value: unknown): AgentReview | undefined {
  if (!isRecord(value) || typeof value.sourceMessageId !== "string" || !isUUID(value.sourceMessageId) ||
      (value.mode !== "review" && value.mode !== "feedback")) return;
  return {
    sourceMessageId: value.sourceMessageId,
    mode: value.mode,
    ...(typeof value.targetAgentId === "string" && isUUID(value.targetAgentId) ? { targetAgentId: value.targetAgentId } : {}),
    ...(value.mode === "review" && value.requireDifferentAi === true ? { requireDifferentAi: true } : {}),
  };
}

/** Optimistic sends keep this on the prompt, stored sends nest the same settings. */
export function readPromptAgentReview(metadata: unknown): AgentReview | undefined {
  if (!isRecord(metadata)) return;
  let review: AgentReview | undefined;
  for (const record of [metadata, metadata.prompt_metadata, metadata.promptMetadata]) {
    if (!isRecord(record) || record.agentReview === undefined) continue;
    const raw = record.agentReview;
    const next = readAgentReview(raw);
    if (!next || !isRecord(raw) ||
        (raw.targetAgentId !== undefined && !next.targetAgentId) ||
        (raw.requireDifferentAi !== undefined && typeof raw.requireDifferentAi !== "boolean") ||
        (raw.requireDifferentAi === true && next.mode !== "review")) return;
    if (review && (review.sourceMessageId !== next.sourceMessageId || review.mode !== next.mode ||
        review.targetAgentId !== next.targetAgentId || review.requireDifferentAi !== next.requireDifferentAi)) return;
    review = next;
  }
  return review;
}
