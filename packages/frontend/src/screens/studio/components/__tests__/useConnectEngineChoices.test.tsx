// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrontendTurnEngineContribution } from "../../../../features/frontendFeatureModule";
import { registeredTurnEngines, registerTurnEngines } from "../../../../features/turnEngineRegistry";
import type { ControllerAgentProfile } from "../../../../services/runtimeController/agents";
import { AI_CONFIG_CHANGED_EVENT } from "../aiConfigEvents";
import type { CredentialsConnectEngineChoices } from "../CredentialsConnectModal";
import { useConnectEngineChoices } from "../useConnectEngineChoices";

const updateMyAgent = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/runtimeController/agents", () => ({ updateMyAgent }));

const isOffered = vi.fn(async () => true);
const ENGINE = {
  id: "own-computer",
  agentAi: {
    label: "Own computer",
    icon: null,
    description: "",
    offeredBy: () => true,
    describeSaveRefusal: ({ code }) => (code === "not_yours" ? "It isn't on for your account." : null),
  },
  connect: { label: "Own computer", isOffered, Choice: () => null },
} satisfies FrontendTurnEngineContribution;
const applicationEngines = registeredTurnEngines();
beforeAll(() => registerTurnEngines([ENGINE]));
afterAll(() => registerTurnEngines(applicationEngines));

const OCTO = { id: "agent-1", handle: "octo", displayName: "Octo", provider: "assistant", credentialId: null } as ControllerAgentProfile;
const fetchRuntimeStatus = async () => null;
const resolveControllerUrl = async () => null;
const showStatus = vi.fn();

describe("useConnectEngineChoices", () => {
  let root: Root;
  let choices: CredentialsConnectEngineChoices | null;
  const onAiChanged = vi.fn();

  function Probe({ agent, asksForAi = true }: { agent: ControllerAgentProfile | null; asksForAi?: boolean }) {
    choices = useConnectEngineChoices({
      asksForAi, agent, projectId: "space", fetchRuntimeStatus, resolveControllerUrl, showStatus,
    });
    return null;
  }
  const render = (props: { agent: ControllerAgentProfile | null; asksForAi?: boolean }) =>
    act(async () => root.render(<Probe {...props} />));

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, onAiChanged);
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    window.removeEventListener(AI_CONFIG_CHANGED_EVENT, onAiChanged);
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("offers the engine for the agent the message goes to, by the name the chat shows", async () => {
    await render({ agent: OCTO });
    expect(choices?.engines.map(({ id }) => id)).toEqual(["own-computer"]);
    expect(choices?.agentName).toBe("Octo");
    await render({ agent: { ...OCTO, handle: "reviewer", displayName: null } });
    expect(choices?.agentName).toBe("@reviewer");
  });

  it("offers nothing while the chat asks for no AI, or when no agent of the person's is without one", async () => {
    await render({ agent: OCTO, asksForAi: false });
    expect(choices).toBeNull();
    await render({ agent: null });
    expect(choices).toBeNull();
    expect(isOffered).not.toHaveBeenCalled();
  });

  it("makes it that agent's AI, with the engine's own fields and none of the agent's", async () => {
    updateMyAgent.mockResolvedValue({ success: true, agent: { ...OCTO, provider: ENGINE.id } });
    await render({ agent: OCTO });
    const fields = { claudeCodeLoginId: "login-1", handle: "someone", credentialId: "credential-1" } as never;
    expect(await choices?.onChoose(ENGINE.id, fields)).toBe(true);
    expect(updateMyAgent).toHaveBeenCalledExactlyOnceWith("agent-1", { provider: ENGINE.id, claudeCodeLoginId: "login-1" });
    // The chat reads its agents again on this; the card then names the engine.
    expect(onAiChanged).toHaveBeenCalledOnce();
    expect(showStatus).not.toHaveBeenCalled();
  });

  it("says why it wasn't saved, in the engine's words where it has some, and changes nothing", async () => {
    await render({ agent: OCTO });
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ error: "403", code: "not_yours" }, "It isn't on for your account."],
      [{ error: "Unable to update agent", code: "other" }, "Unable to update agent"],
      [{}, "Octo still has the AI it had. Try again."],
    ];
    for (const [refusal, words] of refusals) {
      updateMyAgent.mockResolvedValueOnce({ success: false, ...refusal });
      expect(await choices?.onChoose(ENGINE.id, {})).toBe(false);
      expect(showStatus).toHaveBeenLastCalledWith(words, "error", 6000);
    }
    expect(onAiChanged).not.toHaveBeenCalled();
  });
});
