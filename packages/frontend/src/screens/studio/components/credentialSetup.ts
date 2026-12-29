import { createContext } from "react";
import {
  messageAgentHandle,
  promptTargetAgentHandles,
} from "../../../conversations/runFailurePresentation";
import { buildSkillStartMessage } from "../../../conversations/skillCommands";
import type { ChatMessage } from "../types";
import { buildConnectorImportMessage, pinnedConnectorSources, type SkillConnector } from "./connectors";
import { queuedConnectorRequest } from "./connectorOffer";
import { readSkillSetupOpener } from "./skillSetupConversation";
import type { useInstalledSkillNames } from "./useInstalledSkillNames";

export const CredentialSetupContext = createContext<{
  projectId: string | null;
  userId: string | null;
  check: ReturnType<typeof useInstalledSkillNames>["check"];
} | null>(null);

// A card's name and skill fields are untrusted. Only resume the most recent
// setup this person actually started here. A browser walkthrough may have
// added its own user turns since then. Never replay any of them or an import.
export function credentialSetup(
  messages: readonly ChatMessage[], request: ChatMessage, connector: SkillConnector, userId: string,
) {
  const index = messages.findIndex(message => message.id === request.id);
  for (let i = index - 1; i >= 0; i--) {
    const opener = messages[i];
    const setup = readSkillSetupOpener(opener);
    if (!setup) continue;
    const { command, metadata } = setup;
    if (opener.authorId !== userId) return null;
    const start = buildSkillStartMessage(connector.skillName);
    const imported = pinnedConnectorSources(connector.plugin).some(source =>
      command === buildConnectorImportMessage({ ...connector, source }));
    if (command !== start && !imported && !queuedConnectorRequest(command, metadata, [connector])) return null;
    const agents = promptTargetAgentHandles(opener);
    const agent = messageAgentHandle(request) || (agents.size === 1 ? [...agents][0] : null);
    return { start, agent, agents };
  }
  return null;
}
