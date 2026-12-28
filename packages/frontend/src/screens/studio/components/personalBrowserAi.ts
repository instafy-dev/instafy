import { getBuiltInAssistantDisplayName } from "../../../assistants/localBuiltInAssistantCatalog";
import { normalizeAgentHandles } from "../../../conversations/assistantMentions";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import type { ControllerAgentProfile } from "../../../sdk/instafy";
import { agentRunsOnInstafyAi, type AgentDefaultAi } from "./agentMachine";

type Agent = Pick<ControllerAgentProfile, "id" | "handle" | "displayName" | "credentialId" | "provider">;

export type PersonalBrowserAiTarget = {
  handle: string;
  agentId?: string;
  name: string;
  kind: "managed" | "missing" | "personal" | "engine" | "unknown";
};

/**
 * One managed recipient keeps the whole turn off this device. A missing
 * profile or an unread account default is insufficient evidence either way.
 * A turn engine uses its own sign-in, separate from a personal AI connection.
 */
export function personalBrowserAiTarget(
  handles: readonly string[],
  agents: ReadonlyMap<string, Agent>,
  defaultAi: AgentDefaultAi,
  requiresUserCredentials?: boolean | null,
): PersonalBrowserAiTarget | null {
  let unknown: PersonalBrowserAiTarget | null = null;
  let personal: PersonalBrowserAiTarget | null = null;
  let engine: PersonalBrowserAiTarget | null = null;
  for (const handle of normalizeAgentHandles(handles)) {
    const agent = agents.get(handle);
    const name = getBuiltInAssistantDisplayName(handle) ?? (agent?.displayName?.trim() || `@${handle}`);
    if (!agent) {
      unknown ??= { handle, name, kind: "unknown" };
      continue;
    }
    const target = { handle, name, agentId: agent.id };
    if (agentRunsOnInstafyAi(agent, defaultAi)) return { ...target, kind: "managed" };
    if (!agent.credentialId && turnEngineAgentAiOf(agent.provider)) {
      engine ??= { ...target, kind: "engine" };
    } else if (agent.credentialId || defaultAi.hasDefaultCredential) {
      personal ??= { ...target, kind: "personal" };
    } else if (requiresUserCredentials) {
      return { ...target, kind: "missing" };
    } else {
      unknown ??= { ...target, kind: "unknown" };
    }
  }
  return unknown ?? personal ?? engine;
}
