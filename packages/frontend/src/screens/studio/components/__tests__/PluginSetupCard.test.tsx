// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../types";
import { buildConnectorImportMessage, SKILL_CONNECTORS } from "../connectors";
import { CredentialSetupContext } from "../credentialSetup";
import { PluginSetupCard } from "../PluginSetupCard";
import type { ConnectorSkillState } from "../useInstalledSkillNames";

// Exercise a trusted opt-in without granting a live pack OAuth in the catalog.
vi.mock("@instafy/sdk/plugin-auth", async importOriginal => {
  const sdk = await importOriginal<typeof import("@instafy/sdk/plugin-auth")>();
  return { ...sdk, pluginAuth: { ...sdk.pluginAuth, freefinance: sdk.pluginAuth.github } };
});
const credentials = vi.hoisted(() => ({
  startDeviceAuth: vi.fn(), getDeviceAuthStatus: vi.fn(), cancelDeviceAuth: vi.fn(),
}));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { credentials } }));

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
  expect(container.textContent).toContain("Add FreeFinance to this space?");
  expect(container.textContent).toContain("including all its saved keys");
  expect(button()?.textContent).toBe("Connect FreeFinance");
  await act(async () => { button()!.click(); button()?.click(); });
  const plugin = SKILL_CONNECTORS.find(c => c.id === "freefinance")!;
  expect(submit).toHaveBeenCalledExactlyOnceWith("chat", buildConnectorImportMessage(plugin),
    expect.objectContaining({ agentHandles: ["octo"], targetAgentHandles: ["octo"], requireDispatch: true, expectedLaneIdle: true }));
  expect(button()).toBeNull();
});

it("explains the private browser requirement once before connecting from chat", async () => {
  messages[0] = { ...prompt, metadata: { prompt_metadata: { pluginSetupCatalog: ["gmail"], agentSelection: { active: ["octo"] } } } };
  await render(undefined, { details: { pluginSetup: "gmail" } });
  expect(container.textContent).toContain("private chat in Instafy Desktop");
  expect(container.textContent?.match(/This device/gi)).toHaveLength(1);
  expect(button()?.textContent).toBe("Connect Gmail");
  expect(submit).not.toHaveBeenCalled();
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

it("keeps controller login separate from installing, and trusts only a verified device session", async () => {
  const login = { success: true, sessionId: "session", userCode: "TEST-CODE", verificationUrl: "https://github.com/login/device" };
  credentials.startDeviceAuth.mockResolvedValue(login);
  credentials.getDeviceAuthStatus.mockResolvedValueOnce({ success: true, status: "pending" })
    .mockResolvedValueOnce({ success: true, status: "completed" });
  credentials.cancelDeviceAuth.mockResolvedValue({ success: true });
  const click = (text: string) => act(async () => {
    Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === text)!.click();
  });
  await render();
  expect(credentials.startDeviceAuth).not.toHaveBeenCalled();
  await click("Connect GitHub");
  expect(credentials.startDeviceAuth).toHaveBeenCalledExactlyOnceWith("github");
  expect(container.textContent).toContain(login.userCode);
  expect(container.textContent).not.toContain("sign-in complete");
  await click("Cancel login");
  expect(credentials.cancelDeviceAuth).toHaveBeenCalledWith(login.sessionId);
  await click("Connect GitHub");
  expect(container.textContent).toContain("GitHub sign-in complete");
  expect(container.textContent).not.toContain(login.userCode);
  expect(submit).not.toHaveBeenCalled();
  expect(button()).not.toBeNull();
  await render(undefined, { userId: "other" });
  expect(container.textContent).not.toContain("sign-in complete");
});

it("never opens an unrecognized device login destination", async () => {
  credentials.startDeviceAuth.mockResolvedValue({
    success: true, sessionId: "id", userCode: "TEST-CODE", verificationUrl: "https://github.com/login/device?next=elsewhere",
  });
  credentials.getDeviceAuthStatus.mockResolvedValue({ success: true, status: "pending" });
  await render();
  await act(async () => {
    Array.from(container.querySelectorAll("button")).find(b => b.textContent?.trim() === "Connect GitHub")!.click();
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("login address");
  expect(container.textContent).not.toMatch(/Open login|TEST-CODE/);
});
