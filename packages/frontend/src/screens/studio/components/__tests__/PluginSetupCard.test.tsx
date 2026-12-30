// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../types";
import { buildConnectorImportMessage, SKILL_CONNECTORS } from "../connectors";
import { CredentialSetupContext } from "../credentialSetup";
import { PluginSetupCard } from "../PluginSetupCard";
import type { ConnectorSkillState } from "../useInstalledSkillNames";

const submit = vi.fn(), check = vi.fn();
const messages: ChatMessage[] = [];
let hasMoreHistory = false;
vi.mock("../../../../conversations/useConversation", () => ({
  useConversation: () => ({ activeConversationId: "chat", messages, hasMoreHistory, onSubmit: submit }),
}));

const prompt: ChatMessage = {
  id: "prompt", role: "user", authorId: "me", content: "Koppla in mitt konto", timestamp: 1, promptId: "p",
  metadata: { prompt_metadata: { pluginSetupCatalog: ["freefinance"], agentSelection: { active: ["octo"] } } },
};
const card: ChatMessage = {
  id: "card", role: "assistant", content: "ignored", timestamp: 2, promptId: "p", metadata: { agentHandle: "octo" },
};
let root: Root, container: HTMLElement;
const button = () => container.querySelector<HTMLButtonElement>('[data-testid="plugin-setup-confirm"]');
const press = () => act(async () => { button()!.click(); });
async function render(state?: ConnectorSkillState, {
  message = card, agent = "octo", userId = "me", details = { pluginSetup: "freefinance" } as Record<string, unknown>,
} = {}) {
  const states = new Map(state ? [["freefinance", state]] : []);
  const offer = { agent, states, loading: false, refresh: vi.fn(), included: [] };
  await act(async () => root.render(
    <CredentialSetupContext.Provider value={{ projectId: "space", userId, check, offer }}>
      <PluginSetupCard message={message} projectId="space" details={details} />
    </CredentialSetupContext.Provider>,
  ));
}
beforeEach(() => {
  vi.resetAllMocks();
  hasMoreHistory = false;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  messages.splice(0, messages.length, prompt, card);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

it("only dispatches the catalog pin once, after a click, without replaying the prompt", async () => {
  await render();
  expect(submit).not.toHaveBeenCalled();
  expect(container.textContent).toContain("FreeFinance");
  await act(async () => { button()!.click(); button()?.click(); });
  const plugin = SKILL_CONNECTORS.find(c => c.id === "freefinance")!;
  expect(submit).toHaveBeenCalledExactlyOnceWith("chat", buildConnectorImportMessage(plugin),
    expect.objectContaining({ agentHandles: ["octo"], targetAgentHandles: ["octo"], requireDispatch: true, expectedLaneIdle: true }));
  expect(button()).toBeNull();
});

it("rechecks the copy and retries a refused start without an import", async () => {
  check.mockResolvedValueOnce("changed").mockResolvedValue("installed");
  submit.mockRejectedValueOnce(new Error("Busy"));
  await render("installed");
  await press();
  expect(submit).not.toHaveBeenCalled();
  await press();
  expect(container.textContent).toContain("Busy");
  await press();
  expect(check).toHaveBeenCalledTimes(3);
  expect(submit).toHaveBeenLastCalledWith("chat", "/skills start freefinance", expect.anything());
});

it.each(["account", "turn"])("invalidates a pending file check on a different %s", async change => {
  let finish!: (value: string) => void;
  check.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render("installed");
  await press();
  if (change === "turn") messages.push({ ...prompt, id: "new", promptId: "next" });
  else await render("installed", { userId: "other" });
  await render("installed");
  await act(async () => finish("installed"));
  expect(submit).not.toHaveBeenCalled();
});

it("keeps a setup label inert when the original prompt falls on the previous page", async () => {
  hasMoreHistory = true;
  messages.shift();
  await render();
  expect(container.textContent).toContain("Load older messages");
  expect(button()).toBeNull();
  messages.push({ ...prompt, id: "new", promptId: "next" });
  await render();
  expect(container.textContent).toBe("FreeFinance setup");
  expect(button()).toBeNull();
  hasMoreHistory = false;
  await render();
  expect(container.textContent).toContain("unavailable");
  expect(submit).not.toHaveBeenCalled();
});

it("rejects client-authored, unrelated, altered and superseded cards", async () => {
  for (const props of [
    { message: { ...card, authorId: "me" } }, { message: { ...card, promptId: "other" } },
    { details: { pluginSetup: "notion" } }, { details: { pluginSetup: "freefinance", actions: [] } },
    { userId: "other" }, { agent: "other" },
  ]) {
    await render(undefined, props);
    expect(button()).toBeNull();
  }
  await render("unavailable");
  expect(button()).toBeNull();
  messages.push({ ...prompt, id: "new", promptId: "next" });
  await render();
  expect(button()).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});
