import { startsWithAssistantMention } from "../../../conversations/assistantMentions";
import { goalCommandStartsTurn, parseGoalCommand } from "../../../conversations/conversationGoals";
import { shouldResolveAmbientGroupParticipation } from "../../../conversations/groupParticipation";
import { parseInviteCommandRequest } from "../../../conversations/inviteCommand";
import { turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { extractExplicitGithubRepoReference } from "../../../services/runtimeController/githubImportPath";
import type { ChatMessage } from "../types";
import { shouldAutoTargetBrowserSessionMessage } from "./browserSessionPages";
import { resolveChatLocalCapabilityHandle } from "./chatLocalCapabilityIntent";

type PromptAgentSelectionLike = {
  targetHandles: string[];
  explicitMentionedHandles: string[];
};

type AmbientPromptAgentSelectionLike = PromptAgentSelectionLike & {
  activeHandles: string[];
  usesDefaultAssistantOnly: boolean;
};

export function resolveChatInputRequiresAi({
  activeConversationMessages,
  inputValue,
  hasImageAttachments,
  resolvePromptAgentTargets,
}: {
  activeConversationMessages: ChatMessage[];
  inputValue: string;
  hasImageAttachments: boolean;
  resolvePromptAgentTargets: (
    prompt: string,
    options: { useSticky: boolean },
  ) => PromptAgentSelectionLike;
}): boolean {
  const effectiveText = inputValue.trim();
  if (!effectiveText && !hasImageAttachments) {
    return false;
  }
  // Pausing or clearing a goal only changes what is saved. A goal that starts
  // is an agent's to work on, whatever its words would do on their own.
  const goalCommand = parseGoalCommand(effectiveText);
  if (goalCommand && !goalCommandStartsTurn(goalCommand)) {
    return false;
  }
  // These commands are completed by the local/controller preflight before an
  // agent dispatch. Keep Send available for a brand-new teammate who has not
  // connected AI yet; the preflight can then import/invite or show its own
  // validation error without ever consuming an AI credential.
  if (
    !goalCommand &&
    (parseInviteCommandRequest(effectiveText) || extractExplicitGithubRepoReference(effectiveText))
  ) {
    return false;
  }
  const aiOverride = startsWithAssistantMention(effectiveText);
  const selection = resolvePromptAgentTargets(effectiveText, { useSticky: true });
  const localBuiltInCapabilityHandle = goalCommand ? null : resolveChatLocalCapabilityHandle({
    activeConversationMessages,
    carriesAttachments: hasImageAttachments,
    targetHandles: selection.targetHandles,
    prompt: effectiveText,
  });
  if (localBuiltInCapabilityHandle) {
    return false;
  }
  return (
    selection.targetHandles.length > 0 ||
    aiOverride ||
    selection.explicitMentionedHandles.length > 0
  );
}

/**
 * Whether every agent a message reaches runs its turns on a turn engine such
 * as Claude Code: on the sender's own computer and their own sign-in there,
 * so on no AI connection of theirs and for no Instafy credits
 * (docs/Local-Engine-Turns.md 11.6). The controller takes such a message
 * with neither, so the chat's AI connection and credit gates let it through.
 * An agent counts when it is one of the sender's own saved agents, its AI is
 * the engine and it has no connection. False for a message that reaches no
 * agent, and once any of its agents is another kind: that one runs on a
 * connection, or on the sender's default AI or Instafy AI, and the gates
 * hold the whole message as before.
 */
export function messageRunsOnTurnEngines({
  targetAgentHandles,
  agentByHandle,
}: {
  targetAgentHandles: readonly string[];
  agentByHandle: AgentAiByHandle;
}): boolean {
  return (
    targetAgentHandles.length > 0 &&
    targetAgentHandles.every((handle) => turnEngineAiOf(agentByHandle.get(handle)) !== null)
  );
}

type AgentAi = { provider?: string | null; credentialId?: string | null; displayName?: string | null };
type AgentAiByHandle = ReadonlyMap<string, AgentAi>;

function turnEngineAiOf(agent: AgentAi | undefined) {
  return agent && !agent.credentialId ? turnEngineAgentAiOf(agent.provider) : null;
}

/** When the space disallows a managed default, a pinned personal connection
 * still works without becoming the default for the person's other spaces. */
export function targetsHaveOwnAi(
  handles: readonly string[],
  agents: AgentAiByHandle,
  activeConnections: readonly { id: string }[],
): boolean {
  return handles.length > 0 && handles.every(handle => {
    const agent = agents.get(handle);
    return turnEngineAiOf(agent) !== null || activeConnections.some(connection => connection.id === agent?.credentialId);
  });
}

/** The first of these agents that runs on no turn engine: the one an engine chosen where the chat asks for an AI is for. */
export function firstAgentOffTurnEngines<Agent extends AgentAi>({
  targetAgentHandles,
  agentByHandle,
}: {
  targetAgentHandles: readonly string[];
  agentByHandle: ReadonlyMap<string, Agent>;
}): Agent | null {
  for (const handle of targetAgentHandles) {
    const agent = agentByHandle.get(handle);
    if (agent && !turnEngineAiOf(agent)) {
      return agent;
    }
  }
  return null;
}

/** The agent that keeps a chat from setting up a tool, with its name and its AI in the words a person reads. */
export type ToolSetupBlocker = { handle: string; agentName: string; aiLabel: string };

/**
 * The first of a message's agents whose turns run on a turn engine, or null.
 * A tool's setup is one of Instafy's own commands, which no such engine runs,
 * and the controller refuses the whole message once one of its agents can't
 * take it (docs/Local-Engine-Turns.md 11.6), so one is enough to stop it.
 */
export function resolveToolSetupBlocker({
  targetAgentHandles,
  agentByHandle,
}: {
  targetAgentHandles: readonly string[];
  agentByHandle: AgentAiByHandle;
}): ToolSetupBlocker | null {
  for (const handle of targetAgentHandles) {
    const agent = agentByHandle.get(handle);
    const engine = turnEngineAiOf(agent);
    if (engine) {
      return { handle, agentName: agent?.displayName?.trim() || `@${handle}`, aiLabel: engine.agentAi.label };
    }
  }
  return null;
}

export function resolveChatInputHasBrowserTask({
  inputValue,
  personalBrowserActive,
  sharedBrowserModeActive,
  pendingNewBrowser,
  sharedBrowserPageTargetAvailable,
}: {
  inputValue: string;
  personalBrowserActive: boolean;
  sharedBrowserModeActive: boolean;
  pendingNewBrowser: boolean;
  sharedBrowserPageTargetAvailable: boolean;
}): boolean {
  const effectiveText = inputValue.trim();
  return (
    personalBrowserActive ||
    sharedBrowserModeActive ||
    pendingNewBrowser ||
    (sharedBrowserPageTargetAvailable &&
      shouldAutoTargetBrowserSessionMessage(effectiveText))
  );
}

/**
 * The final participation decision is asynchronous. This identifies only the
 * narrow ambient/default-Octo case that is allowed to reach that decision
 * before applying the sender's AI credential and credit gates.
 */
export function resolveChatInputCanRunAmbientParticipationPreflight({
  inputValue,
  hasImageAttachments,
  activeConversationControllerId,
  conversationHasHumanPeer,
  assistantEnabled,
  threadKind,
  ownerAgentHandle,
  hasBrowserTask,
  replyToOcto,
  defaultAssistantHandle,
  resolvePromptAgentTargets,
}: {
  inputValue: string;
  hasImageAttachments: boolean;
  activeConversationControllerId: string | null;
  conversationHasHumanPeer: boolean;
  assistantEnabled: boolean;
  threadKind: string | null | undefined;
  ownerAgentHandle: string | null | undefined;
  hasBrowserTask: boolean;
  replyToOcto: boolean;
  defaultAssistantHandle: string;
  resolvePromptAgentTargets: (
    prompt: string,
    options: { useSticky: boolean },
  ) => AmbientPromptAgentSelectionLike;
}): boolean {
  if (!activeConversationControllerId || !conversationHasHumanPeer) {
    return false;
  }
  const effectiveText = inputValue.trim();
  if (
    (!effectiveText && !hasImageAttachments) ||
    effectiveText.trimStart().startsWith("/") ||
    parseInviteCommandRequest(effectiveText) ||
    extractExplicitGithubRepoReference(effectiveText)
  ) {
    return false;
  }

  const selection = resolvePromptAgentTargets(effectiveText, { useSticky: true });
  return shouldResolveAmbientGroupParticipation({
    assistantEnabled,
    usesDefaultAssistantOnly: selection.usesDefaultAssistantOnly,
    activeHandles: selection.activeHandles,
    targetHandles: selection.targetHandles,
    explicitMentionedHandles: selection.explicitMentionedHandles,
    defaultAssistantHandle,
    threadKind,
    ownerAgentHandle,
    hasTerminalCommand: false,
    hasBrowserTask,
    hasExplicitAssistantOverride: startsWithAssistantMention(effectiveText),
    replyToOcto,
    isAmbientTurn: true,
  });
}
