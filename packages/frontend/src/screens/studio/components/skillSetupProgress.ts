import { promptMetadataRecords, readRunFailureRunIds } from "../../../conversations/runFailurePresentation";
import {
  buildSkillStartMessage,
  humanizeSkillName,
  isSkillSetupOpener,
  normalizeSkillName,
  parseSkillImportMessage,
} from "../../../conversations/skillCommands";
import { isRecord } from "../../../utils/isRecord";
import type { ChatMessage } from "../types";
import { extractMessageDetails } from "./chatMessageMetadata";
import { getControllerConversationNoticeKind } from "./controllerConversationNotice";
import { isFinalAgentOutcomeMessage } from "./threadPreviewHelpers";

const IMPORT_COMMAND = /^\s*\/skills?\s+import\b/i;

function importReceipt(message: ChatMessage) {
  if (message.role !== "assistant" || message.authorId ||
      message.metadata?.source !== "agent" || message.metadata.kind !== "update") return null;
  const details = extractMessageDetails(message.metadata);
  return details?.kind === "skills/import" ? details : null;
}

function failedRunImport(messages: readonly ChatMessage[], failure: ChatMessage) {
  const ids = readRunFailureRunIds(failure);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const receipt = importReceipt(message);
    if (receipt && readRunFailureRunIds(message).some(id => ids.includes(id))) return receipt;
  }
  // If progress was missed, the worker can still report each installed
  // skill on the failure itself. Its source may be a resolved path.
  const artifacts = failure.metadata?.artifacts;
  if (failure.authorId || failure.metadata?.source !== "agent" || !Array.isArray(artifacts)) return null;
  const skills = artifacts.filter(item => item?.kind === "skills/import");
  return skills.length ? { skills } : null;
}

/**
 * Import and setup share a turn. Only a receipt from the failed run proves
 * the copy finished. A folder already in the space could predate the attempt.
 */
export function installedSkillRetry(
  messages: readonly ChatMessage[],
  failure: ChatMessage,
  text: string,
): { command: string } | { guidance: string } | null {
  if (!IMPORT_COMMAND.test(text) || !isSkillSetupOpener(text)) return null;
  const receipt = failedRunImport(messages, failure);
  if (!receipt) return null;
  // /skills start takes one installed name. Never select one member of a
  // pack, turn an unrecognized command into setup, or replay --overwrite.
  const parsed = parseSkillImportMessage(text);
  const { skills } = receipt;
  const skill = Array.isArray(skills) && skills.length === 1 && isRecord(skills[0]) ? skills[0] : null;
  const name = skill?.name;
  if (!parsed || ("source" in receipt && receipt.source !== parsed.source) ||
      ("setupRequested" in receipt && receipt.setupRequested !== true) ||
      typeof name !== "string" || !name || normalizeSkillName(name) !== name ||
      (parsed.skillName && parsed.skillName !== name) || skill.path !== `.agents/skills/${name}/SKILL.md`) {
    return { guidance: "Check the installed tools in Skills. Run /skills start <name> for each one you want to set up." };
  }
  return { command: buildSkillStartMessage(name) };
}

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
      return imported ?? (IMPORT_COMMAND.test(command) ? "Adding skills…" : "Setting up skill…");
    }
    if (isFinalAgentOutcomeMessage(message) || getControllerConversationNoticeKind(message) === "run_cancellation") {
      return null;
    }
    const details = importReceipt(message);
    if (!details) continue;
    imported = setupLabel(details.skills);
    if (details.setupRequested === true) return imported;
  }
  return null;
}
