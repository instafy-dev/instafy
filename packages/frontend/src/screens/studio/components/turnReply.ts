import type { ChatMessage } from "../types";
import { isRecord } from "../../../utils/isRecord";
import { normalizeAssistantStatusText } from "./assistantStatusHeuristics";
import { getMessageType } from "./chatMessageMetadata";
import { isAgentStatusMessage } from "./chatMessagePresentation";
import { THREAD_ACTION_CARD_TYPES } from "./threadPreviewHelpers";

// Cards ask the person for something or show what the turn made: they stay in
// the turn's default view, never behind Details.
export const CARD_MESSAGE_TYPES: ReadonlySet<string> = new Set([...THREAD_ACTION_CARD_TYPES, "multi_agent_plan"]);

const NOT_A_REPLY = new Set([
  "command_execution",
  "mcp_tool_call",
  "todo_list",
  "file_change",
  "web_search",
  "token_usage",
  "runtime_switch",
  "reasoning",
]);

/** What a turn's row shows as its reply, of its newest turn's messages: the last thing said that ends the turn. */
export function findTurnReply(turnMessages: readonly ChatMessage[]): ChatMessage | null {
  for (let index = turnMessages.length - 1; index >= 0; index -= 1) {
    const candidate = turnMessages[index]!;
    if (candidate.role !== "assistant") {
      continue;
    }
    const content = candidate.content.trim();
    if (!content) {
      continue;
    }
    const type = (getMessageType(candidate) ?? "").trim().toLowerCase();
    // A card is not the reply. Taken for one, the newest card of a running
    // turn stayed hidden until the reply arrived and the turn ended on its
    // raw text instead of the card.
    if (type && (NOT_A_REPLY.has(type) || CARD_MESSAGE_TYPES.has(type))) {
      continue;
    }
    if (type === "status") {
      const candidateMetadata = candidate.metadata && isRecord(candidate.metadata) ? candidate.metadata : null;
      const outcome =
        candidateMetadata && typeof candidateMetadata.outcome === "string"
          ? candidateMetadata.outcome.trim().toLowerCase()
          : "";
      if (outcome === "in_progress") {
        continue;
      }
      if (isAgentStatusMessage(candidate)) {
        const normalized = normalizeAssistantStatusText(candidate.content).toLowerCase();
        const looksLikeDrafting = normalized.includes("drafting response");
        const looksLikeSummary = normalized.includes("response summary") && normalized.includes("prepar");
        if (looksLikeDrafting || looksLikeSummary) {
          continue;
        }
      }
    }
    return candidate;
  }
  return null;
}

/** A reply the turn ended with: not a failure, a stop or a status. */
export function isSucceededReply(message: ChatMessage): boolean {
  const outcome = isRecord(message.metadata) ? message.metadata.outcome : null;
  return typeof outcome === "string" && ["succeeded", "success"].includes(outcome.trim().toLowerCase());
}
