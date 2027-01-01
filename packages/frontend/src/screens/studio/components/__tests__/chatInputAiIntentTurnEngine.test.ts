import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolvePromptAgentSelection } from "../../../../conversations/assistantMentions";
import type { FrontendTurnEngineContribution } from "../../../../features/frontendFeatureModule";
import { registeredTurnEngines, registerTurnEngines } from "../../../../features/turnEngineRegistry";
import { resolveChatComposerAffordances } from "../chatComposerAffordances";
import {
  firstAgentOffTurnEngines,
  messageRunsOnTurnEngines,
  targetsHaveOwnAi,
  resolveChatInputRequiresAi,
  resolveToolSetupBlocker,
} from "../chatInputAiIntent";
import { resolveAiCredentialGateState } from "../credentialGateState";

// An engine of the test's own: the rule reads the registry, so it holds for
// any turn engine a Studio is built with, and for none it is built without.
const ENGINE = {
  id: "own-computer",
  agentAi: {
    label: "Own computer",
    icon: null,
    description: "",
    offeredBy: () => true,
    describeSaveRefusal: () => null,
  },
} satisfies FrontendTurnEngineContribution;

type Agent = { provider: string; credentialId: string | null };
const onEngine: Agent = { provider: ENGINE.id, credentialId: null };
const onDefaultAi: Agent = { provider: "openai", credentialId: null };
const onOwnConnection: Agent = { provider: "openai", credentialId: "5b0c0e0a-3c5e-4f0b-9a55-0d6f6a1f3c11" };

const applicationEngines = registeredTurnEngines();
beforeAll(() => registerTurnEngines([ENGINE]));
afterAll(() => registerTurnEngines(applicationEngines));

describe("firstAgentOffTurnEngines", () => {
  const agentByHandle = new Map<string, Agent>([["octo", onDefaultAi], ["claude", onEngine], ["reviewer", onOwnConnection]]);
  const first = (...targetAgentHandles: string[]) => firstAgentOffTurnEngines({ targetAgentHandles, agentByHandle });

  it("recognizes pinned personal accounts only when every agent can work without a default", () => {
    const saved = [{ id: onOwnConnection.credentialId! }];
    expect(targetsHaveOwnAi(["reviewer"], agentByHandle, saved)).toBe(true);
    expect(targetsHaveOwnAi(["claude", "reviewer"], agentByHandle, saved)).toBe(true);
    expect(targetsHaveOwnAi(["reviewer"], agentByHandle, [])).toBe(false);
    expect(targetsHaveOwnAi(["reviewer", "octo"], agentByHandle, saved)).toBe(false);
    expect(targetsHaveOwnAi(["other"], agentByHandle, saved)).toBe(false);
    expect(targetsHaveOwnAi([], agentByHandle, saved)).toBe(false);
  });

  it("is the first of a message's agents that an engine chosen here can be the AI of", () => {
    expect(first("octo")).toBe(onDefaultAi);
    expect(first("claude", "reviewer", "octo")).toBe(onOwnConnection);
  });

  it("is nobody when they all run on one, when none is saved, and for a message that reaches no agent", () => {
    expect(first("claude")).toBeNull();
    expect(first("someone-elses")).toBeNull();
    expect(first()).toBeNull();
  });
});

describe("messageRunsOnTurnEngines", () => {
  const agentByHandle = new Map<string, Agent>([
    ["octo", onDefaultAi],
    ["claude", onEngine],
    ["pair", onEngine],
    ["reviewer", onOwnConnection],
  ]);
  const runsOnTurnEngines = (...targetAgentHandles: string[]) =>
    messageRunsOnTurnEngines({ targetAgentHandles, agentByHandle });

  it("holds when every agent the message reaches runs on a turn engine", () => {
    expect(runsOnTurnEngines("claude")).toBe(true);
    expect(runsOnTurnEngines("claude", "pair")).toBe(true);
  });

  it("does not hold once one of its agents falls back to the person's default AI", () => {
    expect(runsOnTurnEngines("octo")).toBe(false);
    expect(runsOnTurnEngines("claude", "octo")).toBe(false);
    // No saved agent of the person's own has this handle: their default AI wears it.
    expect(runsOnTurnEngines("claude", "someone-elses")).toBe(false);
  });

  it("leaves an agent on a connection of its own to the gates, as before", () => {
    expect(runsOnTurnEngines("reviewer")).toBe(false);
    expect(runsOnTurnEngines("claude", "reviewer")).toBe(false);
  });

  it("does not hold for a message that reaches no agent", () => {
    expect(runsOnTurnEngines()).toBe(false);
  });

  it("goes by the engines this Studio was built with, and by the connection when an agent has both", () => {
    const others = new Map<string, Agent>([
      ["unbuilt", { provider: "another-engine", credentialId: null }],
      ["both", { ...onEngine, credentialId: onOwnConnection.credentialId }],
    ]);
    expect(messageRunsOnTurnEngines({ targetAgentHandles: ["unbuilt"], agentByHandle: others })).toBe(false);
    expect(messageRunsOnTurnEngines({ targetAgentHandles: ["both"], agentByHandle: others })).toBe(false);
  });
});

// Pressing Connect sends one of Instafy's own commands, which the controller
// refuses for the whole message once one of its agents runs on a turn engine.
describe("resolveToolSetupBlocker", () => {
  const agentByHandle = new Map<string, Agent & { displayName?: string | null }>([
    ["octo", { ...onDefaultAi, displayName: "Octo" }],
    ["claude", { ...onEngine, displayName: " Claude " }],
    ["unnamed", { ...onEngine, displayName: null }],
    ["reviewer", { ...onOwnConnection, displayName: "Reviewer" }],
  ]);
  const blocker = (...targetAgentHandles: string[]) => resolveToolSetupBlocker({ targetAgentHandles, agentByHandle });

  it("names the agent and its AI", () => {
    expect(blocker("claude")).toEqual({ handle: "claude", agentName: "Claude", aiLabel: "Own computer" });
    expect(blocker("unnamed")).toEqual({ handle: "unnamed", agentName: "@unnamed", aiLabel: "Own computer" });
  });

  it("finds it among agents that could set the tool up", () => {
    expect(blocker("octo", "reviewer", "claude")?.handle).toBe("claude");
  });

  it("leaves every other chat to connect tools", () => {
    expect(blocker("octo")).toBeNull();
    expect(blocker("octo", "reviewer", "someone-elses")).toBeNull();
    expect(blocker()).toBeNull();
  });
});

/**
 * What the composer shows for a draft, as ChatPanel wires it
 * (chatPanelTurnEngineWiring.test.ts): the state of the "Connect AI" bubble,
 * and whether Send is off. By default the person has no AI connection, on a
 * server where Instafy AI is not available to them.
 */
function composerGates(
  draft: string,
  agents: Record<string, Agent>,
  account: { credentialsReady?: boolean; outOfCredits?: boolean } = {},
) {
  const { credentialsReady = false, outOfCredits = false } = account;
  const agentByHandle = new Map(Object.entries(agents));
  const resolvePromptAgentTargets = (prompt: string) =>
    resolvePromptAgentSelection({
      prompt,
      assistantEnabled: true,
      extraAgentHandles: [],
      configuredAgentHandles: agentByHandle.keys(),
    });
  const inputRequiresAi = resolveChatInputRequiresAi({
    activeConversationMessages: [],
    inputValue: draft,
    hasImageAttachments: false,
    resolvePromptAgentTargets,
  });
  const inputNeedsAiAccess =
    inputRequiresAi &&
    !messageRunsOnTurnEngines({
      targetAgentHandles: resolvePromptAgentTargets(draft).targetHandles,
      agentByHandle,
    });
  return {
    inputRequiresAi,
    gate: resolveAiCredentialGateState({
      runtimeControllerEnabled: true,
      inputRequiresAi: inputNeedsAiAccess,
      credentialsReady,
      currentUserId: "user-1",
      credentialRequirements: { requiresUserCredentials: !credentialsReady, error: null },
      credentialGateStatus: { status: credentialsReady ? "ready" : "missing", error: null },
    }).state,
    sendDisabled: resolveChatComposerAffordances({
      composerGhostSuggestionRemainder: null,
      credentialsReady,
      activeConversationControllerId: "controller-1",
      imageAttachmentCount: 0,
      deferAiGatesForAmbientParticipation: false,
      inputRequiresAi: inputNeedsAiAccess,
      inputValue: draft,
      onboardingInputLocked: false,
      outOfCredits,
      runtimeControllerEnabled: true,
      queueStatusLabel: null,
      sendingAttachment: false,
      sharedBrowserSendBlocked: false,
      submissionPending: false,
      totalQueuedCount: 0,
      voiceHoldActive: false,
      voiceInputListening: false,
      voiceInputStarting: false,
      voiceInputTranscribing: false,
    }).sendButtonDisabled,
  };
}

describe("the composer's AI gates and a message to agents on a turn engine", () => {
  const agents = { octo: onDefaultAi, claude: onEngine };

  it("shows no Connect AI bubble and keeps Send on with no AI connection", () => {
    expect(composerGates("@claude Hi! What is in this space?", agents)).toEqual({
      inputRequiresAi: true,
      gate: null,
      sendDisabled: false,
    });
  });

  it("does the same without a mention when the default assistant itself runs on a turn engine", () => {
    expect(composerGates("Hi! What is in this space?", { octo: onEngine })).toEqual({
      inputRequiresAi: true,
      gate: null,
      sendDisabled: false,
    });
  });

  it("gates a message that also reaches an agent on the person's default AI, as before", () => {
    expect(composerGates("@claude and @octo, compare your notes", agents)).toEqual({
      inputRequiresAi: true,
      gate: "missing",
      sendDisabled: true,
    });
    // No mention: the default assistant answers, on the person's default AI.
    expect(composerGates("Hi! What is in this space?", agents)).toEqual({
      inputRequiresAi: true,
      gate: "missing",
      sendDisabled: true,
    });
  });

  it("keeps Send on while the team is out of credits, which a turn on a turn engine does not use", () => {
    const outOfCredits = { credentialsReady: true, outOfCredits: true };
    expect(composerGates("@claude Hi!", agents, outOfCredits).sendDisabled).toBe(false);
    expect(composerGates("@claude Hi!", agents, { outOfCredits: true }).sendDisabled).toBe(false);
    expect(composerGates("@octo Hi!", agents, outOfCredits).sendDisabled).toBe(true);
    expect(composerGates("@claude and @octo, compare your notes", agents, outOfCredits).sendDisabled).toBe(true);
  });
});
