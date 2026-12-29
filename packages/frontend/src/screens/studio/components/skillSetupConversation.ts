import { getSkillImportConversationTitle } from "../../../conversations/conversationAutoTitle";
import { promptMetadataRecords } from "../../../conversations/runFailurePresentation";
import { isSkillSetupOpener } from "../../../conversations/skillCommands";
import type { ChatMessage } from "../types";
import { SKILL_CONNECTORS, buildConnectorImportMessage } from "./connectors";

/** The titles Studio gives a chat that a connector's Connect chip opened. */
const CONNECTOR_SETUP_TITLES: ReadonlySet<string> = new Set(
  SKILL_CONNECTORS.flatMap((connector) => {
    const title = getSkillImportConversationTitle(buildConnectorImportMessage(connector));
    return title ? [title] : [];
  }),
);

type SetupMessage = Pick<ChatMessage, "role" | "content" | "metadata">;

// A confirmed setup can display the person's original words. Read the
// dispatched command, including after the controller restores the chat.
export function readSkillSetupOpener(message: SetupMessage) {
  if (message.role !== "user") return null;
  const metadata = promptMetadataRecords(message.metadata).find(record => record.dispatchContent != null);
  const command = metadata?.dispatchContent ?? message.content;
  return typeof command === "string" && isSkillSetupOpener(command) ? { command, metadata } : null;
}

/**
 * Whether a chat is a skill setup: a person opened it with
 * `/skills import <source> --start` or `/skills start <name>`. Once it is, it
 * stays one for the rest of that chat, as the runtime keeps a setup going until
 * the skill's "## Getting started" is done and Studio cannot tell when that is.
 *
 * In a skill setup the composer answers the setup. A reply goes out as a chat
 * turn even while the browser is shown, so it runs with the workspace's values
 * and without a page snapshot; a walk in the browser goes on only through the
 * browser's own controls (the card's button, Let Octo continue, a new browser
 * page). Any other chat keeps the browser composer as it is.
 *
 * The opener is looked for in the loaded messages. While older messages of a
 * long chat are not loaded, a chat titled the way Studio titles a connector's
 * setup ("Connect FreeFinance") counts too; with no opener and no such title it
 * is an ordinary chat.
 */
export function isSkillSetupConversation(input: {
  messages: readonly SetupMessage[];
  olderMessagesUnloaded: boolean;
  title: string | null | undefined;
}): boolean {
  if (input.messages.some(readSkillSetupOpener)) return true;
  const title = input.title?.trim() ?? "";
  return input.olderMessagesUnloaded && CONNECTOR_SETUP_TITLES.has(title);
}
