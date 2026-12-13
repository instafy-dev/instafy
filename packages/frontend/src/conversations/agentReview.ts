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
