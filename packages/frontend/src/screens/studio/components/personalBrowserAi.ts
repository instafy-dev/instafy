import { getBuiltInAssistantDisplayName } from "../../../assistants/localBuiltInAssistantCatalog";
import { normalizeAgentHandles } from "../../../conversations/assistantMentions";
import { isSentAgainByHand } from "../../../conversations/groupParticipation";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import type { ControllerAgentProfile } from "../../../sdk/instafy";
import { agentRunsOnInstafyAi, type AgentDefaultAi } from "./agentMachine";
import type { ChatSubmitOverride } from "./chatSubmitPlanning";

type Agent = Pick<ControllerAgentProfile, "id" | "handle" | "displayName" | "credentialId" | "provider" | "routeHint" | "primaryLimit">;

export type PersonalBrowserAiTarget = {
  handle: string;
  agentId?: string;
  name: string;
  kind: "managed" | "missing" | "personal" | "engine" | "unknown";
};

// Browser turns and attachments both refuse turn-engine logins. The controller
// previews that choice in routeHint.attachments (sign_in_room::choose_for_turn).
// A healthy engine still owns its turn even if the agent has a backup.
function browserConnection(agent: Agent): string | null {
  const choice = agent.routeHint?.attachments;
  const reset = Date.parse(agent.primaryLimit?.resetsAt ?? choice?.checkAt ?? "");
  if (choice && (!Number.isFinite(reset) || reset > Date.now())) {
    if (choice.backup && "credentialId" in choice.backup) return choice.backup.credentialId;
    if (agent.routeHint?.reason === "missing") return null;
  }
  return agent.credentialId;
}

/** Only verified connections for every recipient can stand in for an account default. */
export function personalBrowserAiConnected(
  handles: readonly string[],
  agents: ReadonlyMap<string, Agent>,
  credentials: readonly { id: string }[],
): boolean {
  const recipients = normalizeAgentHandles(handles);
  return recipients.length > 0 && recipients.every(handle => {
    const agent = agents.get(handle);
    const id = agent && browserConnection(agent);
    return id && credentials.some(item => item.id === id);
  });
}

export function browserEngineNotice(name: string) {
  return { message: `${name} can’t use this browser. Mention an agent with a personal AI connection.` };
}

// A restored draft keeps its runtime and recipients. An explicit mention in
// the edited text wins, just as it does when useChatSubmitFlow dispatches it.
export function restoredPersonalBrowserHandles(
  draft: Omit<ChatSubmitOverride, "message" | "editorState">,
  runtimeId: string | null | undefined,
  mentions: string[],
): string[] | null {
  if (draft.metadata?.artifactContext || draft.metadata?.artifactAwareness) return null;
  if (draft.runtimeOverride?.runtimeId ? draft.runtimeOverride.runtimeId !== runtimeId
    : !draft.browserPageTarget && !draft.browserLaunchMode) return null;
  return mentions.length && !isSentAgainByHand(draft.metadata) ? mentions : draft.targetAgentHandles ?? null;
}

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
  let needsConnection: PersonalBrowserAiTarget | null = null;
  for (const handle of normalizeAgentHandles(handles)) {
    const agent = agents.get(handle);
    const name = getBuiltInAssistantDisplayName(handle) ?? (agent?.displayName?.trim() || `@${handle}`);
    if (!agent) {
      unknown ??= { handle, name, kind: "unknown" };
      continue;
    }
    const target = { handle, name, agentId: agent.id };
    const credentialId = browserConnection(agent);
    // Dispatch rejects the entire turn if even one agent must use an engine.
    if (!credentialId && turnEngineAgentAiOf(agent.provider)) return { ...target, kind: "engine" };
    if (agentRunsOnInstafyAi({ provider: agent.provider, credentialId }, defaultAi)) {
      needsConnection ??= { ...target, kind: "managed" };
    } else if (credentialId || defaultAi.hasDefaultCredential) {
      personal ??= { ...target, kind: "personal" };
    } else if (requiresUserCredentials) {
      needsConnection ??= { ...target, kind: "missing" };
    } else {
      unknown ??= { ...target, kind: "unknown" };
    }
  }
  return needsConnection ?? unknown ?? personal;
}
