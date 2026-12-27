import { promptMetadataRecords } from "../../../conversations/runFailurePresentation";
import { humanizeSkillName, isSkillSetupOpener } from "../../../conversations/skillCommands";
import { isRecord } from "../../../utils/isRecord";
import type { ChatMessage } from "../types";
import { extractMessageDetails } from "./chatMessageMetadata";
import { getControllerConversationNoticeKind } from "./controllerConversationNotice";
import { isFinalAgentOutcomeMessage } from "./threadPreviewHelpers";

function setupLabel(skills: unknown): string {
  if (Array.isArray(skills)) {
    if (skills.length > 1) return `Setting up ${skills.length} tools…`;
    const name = isRecord(skills[0]) ? skills[0].name : null;
    if (typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(name)) {
      return `Setting up ${humanizeSkillName(name)}…`;
    }
  }
  return "Setting up skill…";
}

/**
 * Only read this while a turn is live. A setup chat can last many turns,
 * but the import receipt belongs to just one. A job thread has the receipt
 * without the user's command. Older runtimes need the command as well.
 */
export function skillSetupProgress(messages: readonly ChatMessage[]): string | null {
  let imported: string | null = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") {
      const command = promptMetadataRecords(message.metadata)
        .find(record => record.dispatchContent != null)?.dispatchContent ?? message.content;
      if (typeof command !== "string" || !isSkillSetupOpener(command)) return null;
      return imported ?? (/^\s*\/skills?\s+import\b/i.test(command) ? "Adding skills…" : "Setting up skill…");
    }
    if (isFinalAgentOutcomeMessage(message) || getControllerConversationNoticeKind(message) === "run_cancellation") {
      return null;
    }
    if (message.metadata?.source !== "agent" || message.metadata.kind !== "update") continue;
    const details = extractMessageDetails(message.metadata);
    if (details?.kind !== "skills/import") continue;
    imported = setupLabel(details.skills);
    if (details.setupRequested === true) return imported;
  }
  return null;
}
