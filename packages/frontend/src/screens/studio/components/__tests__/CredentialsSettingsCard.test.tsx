// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { StudioDraftsProvider } from "../../../../workspace/StudioDrafts";
import { StudioDraftNavigationGuard } from "../../../../navigation/StudioDraftNavigationGuard";
import { CredentialsSettingsCard } from "../CredentialsSettingsCard";
import { AiPanel } from "../AiPanel";
import { clearPendingAgentProfileTarget, setPendingAgentProfileTarget, setPendingNewAgentProfile } from "../agentProfileDeepLink";
import { preferredReviewers } from "../reviewerPreference";

vi.mock("../useProjectAiPolicy", async importOriginal => ({
  ...await importOriginal<typeof import("../useProjectAiPolicy")>(),
  useProjectAiPolicy: () => ({ managedAiInSpace: true }),
}));

vi.mock("../../../../projects/ProjectStateProvider", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../projects/ProjectStateProvider")>(),
  useOptionalActiveProjectId: () => "space",
}));
import type { AgentProfileModal } from "../AgentProfileModal";

const mocks = vi.hoisted(() => ({
  userId: "user-1",
  users: {
    "user-1": { id: "user-1", email: "playwright@instafy.dev" },
    "user-2": { id: "user-2", email: "second@instafy.test" },
  },
  openConnectModalAtStep: vi.fn(),
  openConnectModalToReplace: vi.fn(),
  uploadPicture: vi.fn(),
  clearDefaultCredential: vi.fn(),
  createCodexCredential: vi.fn(),
  createAgent: vi.fn(),
  agentProfileProps: null as ComponentProps<typeof AgentProfileModal> | null,
  connectFlowOptions: null as { offerFirstChatGptDefault?: boolean; newConnectionDefault?: () => boolean | undefined } | null,
  deleteAgent: vi.fn(),
  getCredentialRequirements: vi.fn(),
  listAgents: vi.fn(),
  listCredentials: vi.fn(),
  renameCredential: vi.fn(),
  revokeCredential: vi.fn(),
  setDefaultCredential: vi.fn(),
  showStatus: vi.fn(),
  testCredential: vi.fn(),
  updateAgent: vi.fn(),
  openConversationTab: vi.fn(),
  openPanelTab: vi.fn(),
  requestUrlPush: vi.fn(),
}));

vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    openConversationTab: mocks.openConversationTab, openPanelTab: mocks.openPanelTab, requestUrlPush: mocks.requestUrlPush,
  }),
}));

vi.mock("../../../../providers/AuthProvider", () => ({
  useAuth: () => ({
    user: mocks.users[mocks.userId as keyof typeof mocks.users],
  }),
}));

vi.mock("../../../../lib/identityImages", () => ({ uploadIdentityImage: mocks.uploadPicture }));
vi.mock("../../useStudioDesktopLayout", () => ({ useStudioDesktopLayout: () => false }));

vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({
    showStatus: mocks.showStatus,
  }),
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerBaseUrl: "http://127.0.0.1:8789",
  runtimeControllerEnabled: true,
  controllerClient: {
    runtimes: { fetchStatus: async () => null },
    agents: {
      create: mocks.createAgent,
      list: mocks.listAgents,
      remove: mocks.deleteAgent,
      update: mocks.updateAgent,
    },
    credentials: {
      clearDefault: mocks.clearDefaultCredential,
      createCodex: mocks.createCodexCredential,
      getRequirements: mocks.getCredentialRequirements,
      list: mocks.listCredentials,
      rename: mocks.renameCredential,
      revoke: mocks.revokeCredential,
      setDefault: mocks.setDefaultCredential,
      test: mocks.testCredential,
    },
  },
}));

vi.mock("../CredentialsConnectModal", () => ({
  CredentialsConnectModal: () => null,
}));

vi.mock("../AgentProfileModal", () => ({
  AgentProfileModal: (props: ComponentProps<typeof AgentProfileModal>) => {
    mocks.agentProfileProps = props;
    return null;
  },
}));

vi.mock("../useCredentialsConnectFlow", () => ({
  useCredentialsConnectFlow: (options: { newConnectionDefault?: () => boolean | undefined }) => {
    mocks.connectFlowOptions = options;
    return {
      canManageAiConnections: true,
      openConnectModal: vi.fn(),
      openConnectModalAtStep: mocks.openConnectModalAtStep,
      openConnectModalToReplace: mocks.openConnectModalToReplace,
      connectModalProps: {},
    };
  },
}));

const oldCredential = {
  id: "cred-old",
  kind: "codex_auth_json",
  label: "Browser upload",
  isDefault: true,
  metadata: { account_id: "acct_1234567890" },
  lastUsedAt: null,
  revokedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const managedRequirements = {
  success: true,
  requiresUserCredentials: false,
  proxyBackend: "codex",
  hasDefaultCredential: false,
  managedAi: {
    enabled: true, available: true, label: "Instafy AI", creditBurnAmount: 0,
    dailyPromptLimit: 20, dailyPromptsUsed: 3, remainingPrompts: 17,
  },
};

const TOKEN_EXPIRED_ERROR = `unexpected status 502 Bad Gateway: upstream request failed (credential_source=claim, endpoint=chatgpt.com/backend-api/codex/responses, requested_model=gpt-5.1-codex-max, resolved_model=gpt-5.1-codex-max): backend responded with 401 Unauthorized: {
  "error": {
    "message": "Provided authentication token is expired. Please try signing in again.",
    "type": null,
    "code": "token_expired",
    "param": null
  },
  "status": 401
}, url: http://proxy:8789/v1/responses`;

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("CredentialsSettingsCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    clearPendingAgentProfileTarget();

    mocks.userId = "user-1";
    mocks.openConnectModalAtStep.mockReset();
    mocks.openConnectModalToReplace.mockReset();
    mocks.uploadPicture.mockReset().mockResolvedValue("https://storage.example/bot.png");
    mocks.clearDefaultCredential.mockReset();
    mocks.createCodexCredential.mockReset();
    mocks.createAgent.mockReset();
    mocks.agentProfileProps = null;
    mocks.deleteAgent.mockReset();
    mocks.getCredentialRequirements.mockReset();
    mocks.listAgents.mockReset();
    mocks.listCredentials.mockReset();
    mocks.renameCredential.mockReset();
    mocks.revokeCredential.mockReset();
    mocks.setDefaultCredential.mockReset();
    mocks.showStatus.mockReset();
    mocks.testCredential.mockReset();
    mocks.updateAgent.mockReset();
    mocks.openConversationTab.mockReset();
    mocks.openPanelTab.mockReset();
    mocks.requestUrlPush.mockReset();

    mocks.listCredentials.mockResolvedValue({
      success: true,
      credentials: [oldCredential],
    });
    mocks.listAgents.mockResolvedValue({
      success: true,
      agents: [],
    });
    mocks.getCredentialRequirements.mockResolvedValue({
      success: true,
      requiresUserCredentials: true,
      proxyBackend: "codex",
      hasDefaultCredential: true,
      managedAi: null,
    });
  });

  afterEach(async () => {
    sessionStorage.clear();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const inheritedAgent = {
    id: "agent-1", handle: "helper", displayName: "Helper", avatarSeed: "helper",
    description: "Keep responses concise.", bio: "An introduction.", provider: "openai",
    model: null as string | null, credentialId: null as string | null, reasoningEffort: null as string | null, runtimeId: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  async function renderAgent(agent = inheritedAgent) {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [agent] });
    mocks.updateAgent.mockResolvedValue({ success: true, agent });
    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
  }
  async function openAgent(handle = "helper") {
    const selector = handle === "octo" ? "bots-octo-edit" : "bots-edit-agent-1";
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${selector}"]`)!.click());
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
  }
  async function saveProfile() {
    await act(async () => { mocks.agentProfileProps!.onSave(); await flush(); });
  }

  it("shows managed AI as the first connection and keeps agents in their own view", async () => {
    mocks.getCredentialRequirements.mockResolvedValue(managedRequirements);
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [{ ...oldCredential, isDefault: false }] });
    mocks.listAgents.mockResolvedValue({ success: true, agents: [inheritedAgent] });
    await act(async () => { root.render(<AiPanel />); await flush(); });

    const row = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
    expect(row?.parentElement?.firstElementChild).toBe(row);
    expect(row?.textContent).toContain("Instafy AI");
    expect(row?.textContent).toContain("Default");
    expect(row?.textContent).toContain("17 of 20 prompts left today");
    expect(row?.querySelector(".octo-mark")).not.toBeNull();
    expect(container.querySelector('[data-testid="credentials-ai-mode-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="bots-list"]')).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="ai-category-agents"]')!.click());
    expect(container.querySelector('[data-testid="bots-edit-agent-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="credentials-list-codex"]')).toBeNull();
    expect(container.querySelector('[data-testid="ai-category-agents"]')?.getAttribute("aria-current")).toBe("page");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="ai-category-connections"]')!.click());
    expect(container.querySelector('[data-testid="credentials-connection-row-managed-ai"]')?.textContent).toContain("Default");
    expect(mocks.listCredentials).toHaveBeenCalledTimes(1);
  });

  it("refreshes the allowance on return and discards an earlier account's late count", async () => {
    const row = () => container.querySelector('[data-testid="credentials-connection-row-managed-ai"]')?.textContent;
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue(managedRequirements);
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(row()).toContain("17 of 20");
    const next = new Date(Date.now() + 10 * 60_000).toISOString();
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements, requiresUserCredentials: true,
      managedAi: { ...managedRequirements.managedAi, available: false, remainingPrompts: 0, nextAvailableAt: next },
    });
    await act(async () => { window.dispatchEvent(new Event("focus")); await flush(); });
    expect(row()).toContain("0 of 20");
    expect(row()).toContain("More are available");
    expect(mocks.listCredentials).toHaveBeenCalledTimes(1);

    let finish!: (result: typeof managedRequirements) => void;
    mocks.getCredentialRequirements.mockReturnValueOnce(new Promise(done => { finish = done; }));
    await act(async () => { window.dispatchEvent(new Event("focus")); await flush(); });
    mocks.userId = "user-2";
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements, managedAi: { ...managedRequirements.managedAi, remainingPrompts: 9 },
    });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => { finish(managedRequirements); await flush(); });
    expect(row()).toContain("9 of 20");
  });

  it("shows each login’s reported windows and retires old figures without polling", async () => {
    vi.useFakeTimers();
    try {
      const now = Math.floor(Date.now() / 1000);
      const short = { kind: "primary", usedPercent: 92, windowMinutes: 300, resetAt: now + 15 };
      const weekly = { kind: "secondary", usedPercent: 30, windowMinutes: 10080, resetAt: 0 };
      const subscriptionUsage = { capturedAt: now - 120, windows: [weekly, short] };
      const another = { ...oldCredential, id: "another", label: "Work", isDefault: false };
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [
        { ...oldCredential, label: "Home", subscriptionUsage },
        { ...another, subscriptionUsage: { capturedAt: now, windows: [{ ...short, usedPercent: 50 }] } },
        { ...another, id: "key", kind: "openai_api_key", subscriptionUsage },
        { ...another, id: "empty" },
      ] });
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const home = container.querySelector('[aria-label="Usage for Home"]');
      const work = container.querySelector('[data-testid="credentials-connection-row-another"]');
      expect(home?.textContent).toContain("5h · resets in <1m");
      expect(home?.textContent).toContain("8% left");
      expect(home?.textContent).toContain("Weekly");
      expect(home?.textContent).toContain("70% left");
      expect(home?.textContent).toContain("Last reported 2m ago");
      expect(work?.textContent).toContain("50% left");
      expect(container.querySelector('[data-testid="credentials-connection-row-key"]')?.textContent).not.toContain("% left");
      expect(container.querySelector('[data-testid="credentials-connection-row-empty"]')?.textContent).toContain("Usage unavailable");

      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(home?.textContent).not.toContain("8% left");
      expect(home?.textContent).toContain("70% left");
      expect(work?.textContent).toContain("Usage unavailable");
      expect(work?.textContent).not.toContain("% left");
      expect(mocks.listCredentials).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes the stated next opportunity while Connections stays open", async () => {
    vi.useFakeTimers();
    try {
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
      mocks.getCredentialRequirements.mockResolvedValueOnce({
        ...managedRequirements, requiresUserCredentials: true,
        managedAi: { ...managedRequirements.managedAi, available: false, remainingPrompts: 0,
          nextAvailableAt: new Date(Date.now() + 10_000).toISOString() },
      }).mockResolvedValue(managedRequirements);
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
      expect(mocks.getCredentialRequirements).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(mocks.getCredentialRequirements).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("17 of 20");
      expect(mocks.listCredentials).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches the default to managed AI without removing saved connections", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
    mocks.clearDefaultCredential.mockResolvedValue({ success: true });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const button = container.querySelector<HTMLButtonElement>('[data-testid="credentials-use-managed-ai"]');
    expect(button?.textContent).toBe("Make default");
    expect(button?.disabled).toBe(false);
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [{ ...oldCredential, isDefault: false }] });
    mocks.getCredentialRequirements.mockResolvedValue(managedRequirements);
    await act(async () => { button!.click(); await flush(); });
    expect(mocks.clearDefaultCredential).toHaveBeenCalledOnce();
    expect(mocks.revokeCredential).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="credentials-connection-row-managed-ai"]')?.textContent).toContain("Default");
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"]')?.textContent).toContain("Make default");
  });

  it("keeps the saved default when switching to managed AI fails", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
    mocks.clearDefaultCredential.mockResolvedValue({ success: false, error: "Try again" });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="credentials-use-managed-ai"]')!.click());
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"]')?.textContent).toContain("Default");
    expect(container.querySelector('[data-testid="credentials-use-managed-ai"]')).not.toBeNull();
    expect(mocks.showStatus).toHaveBeenCalledWith("Try again", "error", 4500);
  });

  it("does not call Instafy AI unavailable because the default is the person's own AI", async () => {
    // Production showed "20 of 20 prompts left today. Currently unavailable":
    // the controller reported available: false for anyone whose default was
    // their own AI, and the panel read that as Instafy AI being down.
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements,
      hasDefaultCredential: true,
      managedAi: { ...managedRequirements.managedAi, available: false, dailyPromptsUsed: 0, remainingPrompts: 20 },
    });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const row = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
    expect(row?.textContent).toContain("20 of 20 prompts left today");
    expect(row?.textContent).not.toMatch(/unavailable/i);
    expect(container.querySelector('[data-testid="credentials-managed-ai-unavailable"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="credentials-use-managed-ai"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"]')?.textContent).toContain("Default");
  });

  it.each([
    ["no_proxy", "This server isn't set up to run it yet.", true],
    ["proxy_needs_credential", "This server isn't set up to run it yet.", true],
    ["proxy_unreachable", "Can't be reached right now. Try again in a minute.", true],
    ["daily_limit_reached", "Today's 20 prompts are used.", false],
  ])("says why Instafy AI can't run turns (%s)", async (reason, message, chooseDisabled) => {
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements,
      hasDefaultCredential: true,
      managedAi: {
        ...managedRequirements.managedAi,
        available: false,
        unavailableReason: reason,
        remainingPrompts: reason === "daily_limit_reached" ? 0 : 20,
      },
    });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(container.querySelector('[data-testid="credentials-managed-ai-unavailable"]')?.textContent).toContain(message);
    expect(container.textContent).not.toContain("use your own connection to continue");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="credentials-use-managed-ai"]')?.disabled).toBe(chooseDisabled);
  });

  it("waits for the initial default policy before opening ChatGPT setup", async () => {
    const fresh = { ...managedRequirements, canDefaultFirstChatGpt: true };
    let resolve!: (value: typeof fresh) => void;
    mocks.getCredentialRequirements.mockReturnValueOnce(new Promise<typeof fresh>(done => { resolve = done; }));
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const choose = () => container.querySelector<HTMLButtonElement>('[data-testid="credentials-provider-choice-codex"]');
    await act(async () => { choose()?.click(); });
    expect(mocks.openConnectModalAtStep).not.toHaveBeenCalled();
    await act(async () => { resolve(fresh); await flush(); });
    expect(mocks.connectFlowOptions?.offerFirstChatGptDefault).toBe(true);
    await act(async () => { choose()?.click(); });
    expect(mocks.openConnectModalAtStep).toHaveBeenCalledOnce();
  });

  it("offers a first ChatGPT default only for a confirmed fresh account in Connections", async () => {
    const fresh = { ...managedRequirements, canDefaultFirstChatGpt: true };
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue(fresh);
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(mocks.connectFlowOptions?.offerFirstChatGptDefault).toBe(true);
    expect(mocks.connectFlowOptions?.newConnectionDefault?.()).toBe(false); // API keys still save only.

    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
    expect(mocks.connectFlowOptions?.offerFirstChatGptDefault).toBe(false);

    for (const [key, requirements] of [
      ["older", managedRequirements], ["previous", { ...fresh, canDefaultFirstChatGpt: false }],
      ["chosen", { ...fresh, hasDefaultCredential: true }], ["failed", { ...fresh, success: false }],
    ] as const) {
      mocks.getCredentialRequirements.mockResolvedValue(requirements);
      await act(async () => { root.render(<CredentialsSettingsCard key={key} />); await flush(); });
      expect(mocks.connectFlowOptions?.offerFirstChatGptDefault).toBe(false);
    }
  });

  it("adds connections without taking the default from an available Instafy AI", async () => {
    // A new space used "Codex on this computer" because connecting it made it
    // the default by itself. From this panel, a connection becomes the
    // default only through its own "Make default" while Instafy AI is it.
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue(managedRequirements);
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(mocks.connectFlowOptions?.newConnectionDefault?.()).toBe(false);

    // Instafy AI can't run turns now: the controller decides, as before.
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements,
      managedAi: { ...managedRequirements.managedAi, available: false, unavailableReason: "daily_limit_reached", remainingPrompts: 0 },
    });
    await act(async () => { root.render(<CredentialsSettingsCard key="used-up" />); await flush(); });
    expect(mocks.connectFlowOptions?.newConnectionDefault?.()).toBeUndefined();

    // A second device sign-in leaves the first in place too.
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential] });
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
    await act(async () => { root.render(<CredentialsSettingsCard key="own-default" />); await flush(); });
    expect(mocks.connectFlowOptions?.newConnectionDefault?.()).toBe(false);
  });

  it("edits a generated handle and adds a second role on the chosen account without moving the default", async () => {
    const second = { ...oldCredential, id: "second", isDefault: false, label: "Work" };
    const generated = { ...inheritedAgent, id: "work", handle: "work", credentialId: second.id };
    const personal = { ...inheritedAgent, handle: "builder", credentialId: oldCredential.id };
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential, second] });
    mocks.listAgents.mockResolvedValue({ success: true, agents: [personal, generated] });
    mocks.updateAgent.mockResolvedValue({ success: true, agent: { ...generated, handle: "review" } });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const row = container.querySelector('[data-testid="credentials-connection-row-second"]')!;
    expect(row.textContent).toContain("@work");
    expect(row.textContent).not.toContain("@builder");
    await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="connection-edit-agent-work"]')!.click());
    expect(mocks.agentProfileProps?.handle).toBe("@work");
    await act(async () => mocks.agentProfileProps!.onHandleChange("@octo"));
    expect(mocks.agentProfileProps?.handleError).toContain("reserved");
    await act(async () => mocks.agentProfileProps!.onHandleChange("@Builder"));
    expect(mocks.agentProfileProps?.handleError).toContain("already use @builder");
    await act(async () => mocks.agentProfileProps!.onSave());
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    await act(async () => mocks.agentProfileProps!.onHandleChange("@review"));
    await act(async () => { mocks.agentProfileProps!.onSave(); await flush(); });
    expect(mocks.updateAgent).toHaveBeenCalledWith("work", expect.objectContaining({ handle: "review" }));
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
    expect(mocks.renameCredential).not.toHaveBeenCalled();

    await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="connection-new-agent"]')!.click());
    expect(mocks.agentProfileProps?.credentialId).toBe("second");
    await act(async () => mocks.agentProfileProps!.onHandleChange("@editor"));
    mocks.createAgent.mockResolvedValue({ success: true, agent: { ...generated, handle: "editor" } });
    await act(async () => { mocks.agentProfileProps!.onSave(); await flush(); });
    expect(mocks.createAgent).toHaveBeenCalledWith(expect.objectContaining({ handle: "editor", credentialId: "second" }));
    expect(mocks.setDefaultCredential).not.toHaveBeenCalled();
  });

  it("keeps personal sign-ins available without offering an unavailable space default", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
    for (const [access, detail] of [
      [false, "off for this space"], ["checking", "Checking this space"], ["unavailable", "Couldn’t check"],
    ] as const) {
      await act(async () => { root.render(<CredentialsSettingsCard managedAiInSpace={access} />); await flush(); });
      const row = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
      expect(row?.textContent).toContain(detail);
      expect(row?.textContent).not.toContain("Default");
      expect(container.querySelector('[data-testid="credentials-use-managed-ai"]')).toBeNull();
      expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"]')).not.toBeNull();
    }
    expect(mocks.clearDefaultCredential).not.toHaveBeenCalled();
  });

  it("explains when managed AI is disabled without offering a default action", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, managedAi: { ...managedRequirements.managedAi, enabled: false, available: false } });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const row = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
    expect(row?.textContent).toContain("Unavailable on this server");
    expect(row?.textContent).not.toContain("Default");
    expect(row?.textContent).not.toContain("prompts left");
    expect(container.querySelector('[data-testid="credentials-use-managed-ai"]')).toBeNull();
  });

  it("shows provider setup directly in the empty state, including when managed AI is absent", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, managedAi: null });
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(container.textContent).toContain("Unavailable on this server");
    expect(container.textContent).not.toContain("No active AI mode");
    expect(container.textContent).not.toContain("No AI connections yet");
    expect(container.querySelector('[data-testid="credentials-ai-mode-summary"]')).toBeNull();
    expect(container.querySelector<HTMLDetailsElement>('[data-testid="credentials-connect-accounts"]')?.open).toBe(true);
    for (const step of ["codex", "openai", "deepseek", "zai", "gemini"]) {
      const choice = container.querySelector<HTMLButtonElement>(`[data-testid="credentials-provider-choice-${step}"]`);
      expect(choice).not.toBeNull();
      await act(async () => choice!.click());
      expect(mocks.openConnectModalAtStep).toHaveBeenLastCalledWith(step, { returnOnBack: true });
    }
    expect(mocks.setDefaultCredential).not.toHaveBeenCalled();
    expect(mocks.createCodexCredential).not.toHaveBeenCalled();
  });

  it("keeps available providers after saved accounts and does not confuse a requirements error with disabled AI", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, success: false, managedAi: null, error: "Server unavailable" });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(container.querySelector('[data-testid="credentials-ai-mode-summary"]')?.textContent).toContain("Could not check");
    expect(container.querySelector('[data-testid="credentials-connection-row-managed-ai"]')).toBeNull();
    expect(container.textContent).not.toContain("Unavailable on this server");
    const saved = container.querySelector('[data-testid="credentials-connection-row-cred-old"]')!;
    const accounts = container.querySelector<HTMLDetailsElement>('[data-testid="credentials-connect-accounts"]')!;
    expect(accounts.open).toBe(false);
    const summary = accounts.querySelector("summary")!;
    expect(summary.textContent).toBe("Connect another account");
    await act(async () => summary.click());
    expect(accounts.open).toBe(true);
    const choice = container.querySelector('[data-testid="credentials-provider-choice-openai"]')!;
    expect(saved.compareDocumentPosition(choice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    ["can't reach it", "proxy request failed: connection refused", "Instafy can't reach its AI service right now."],
    ["gives no reason", " ", "Instafy couldn't check its AI service right now."],
  ])("calls the AI service a service, not a runtime, when the check %s", async (_case, error, detail) => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, success: false, managedAi: null, error });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const summary = container.querySelector('[data-testid="credentials-ai-mode-summary"]');
    expect(summary?.textContent).toContain("Could not check the default connection.");
    expect(summary?.textContent).toContain(detail);
    expect(summary?.textContent).not.toMatch(/runtime/i);
  });

  it("points keys for agents' commands to Secrets, after the providers, and opens Secrets", async () => {
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const pointer = container.querySelector('[data-testid="credentials-secrets-pointer"]')!;
    expect(pointer.textContent).toBe("Keys and tokens your agents' commands need, like GITHUB_TOKEN, go in Secrets.");
    const lastProvider = container.querySelector('[data-testid="credentials-provider-choice-gemini"]')!;
    expect(lastProvider.compareDocumentPosition(pointer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pointer.closest('[aria-label="Available AI connections"]')).toBeNull();
    await act(async () => pointer.querySelector<HTMLButtonElement>('[data-testid="credentials-secrets-pointer-link"]')!.click());
    expect(mocks.requestUrlPush).toHaveBeenCalledOnce();
    expect(mocks.openPanelTab).toHaveBeenCalledExactlyOnceWith("secrets", { activate: true });

    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
    expect(container.querySelector('[data-testid="credentials-secrets-pointer"]')).toBeNull();
  });

  it("does not label managed AI unavailable while requirements are still loading", async () => {
    mocks.getCredentialRequirements.mockReturnValue(new Promise(() => {}));
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(container.textContent).toContain("Loading AI connections");
    expect(container.textContent).not.toContain("Unavailable on this server");
    expect(container.querySelector('[data-testid="credentials-use-managed-ai"]')).toBeNull();
  });

  it("distinguishes a selected default from an exhausted allowance", async () => {
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, managedAi: { ...managedRequirements.managedAi, available: false, remainingPrompts: 0 } });
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const row = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
    expect(row?.textContent).toContain("Default");
    expect(row?.textContent).toContain("0 of 20 prompts left today");
    expect(row?.textContent).toContain("Today's 20 prompts are used.");
    expect(container.textContent).not.toContain("No AI connections yet");
    expect(container.querySelector('[data-testid="credentials-add-connection"]')).not.toBeNull();
  });

  it.each([false, true])("creates an agent without a personal connection (managed AI: %s)", async (managedEnabled) => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, managedAi: {
      ...managedRequirements.managedAi, enabled: managedEnabled, available: managedEnabled,
    } });
    mocks.listAgents.mockResolvedValue({ success: true, agents: [{ ...inheritedAgent, handle: "octo" }] });
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
    const create = container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!;
    expect(create.getAttribute("aria-label")).toBe("New agent");
    expect(create.disabled).toBe(false);
    await act(async () => create.click());
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    expect(mocks.agentProfileProps?.handleRequired).toBe(true);
    expect(mocks.agentProfileProps?.connectionHint).toContain(managedEnabled ? "Instafy AI" : "connect AI before chatting");
    expect(mocks.agentProfileProps?.providerOptions).toEqual([]);
    expect(mocks.agentProfileProps?.modelOptions).toEqual([]);
    await act(async () => {
      mocks.agentProfileProps!.onHandleChange("@reviewer");
      mocks.agentProfileProps!.onDisplayNameChange("Reviewer");
    });
    await saveProfile();
    expect(mocks.createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      credentialId: null, provider: "openai", model: null, handle: "reviewer", displayName: "Reviewer",
    }));
    expect(preferredReviewers("user-1", "space", new Map([[inheritedAgent.id, inheritedAgent]]))).toEqual([]);
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
  });

  it("requires a handle for a connection-free profile and discards a cancelled draft", async () => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    await saveProfile();
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Choose a handle for this agent, such as @nova.", "error", 4500);
    await act(async () => mocks.agentProfileProps!.onDisplayNameChange("Cancelled draft"));
    await act(async () => mocks.agentProfileProps!.onClose());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    expect(mocks.agentProfileProps?.displayName).toBe("");
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.createAgent).not.toHaveBeenCalled();
  });

  it("opens New agent from Add agent once, after loading the existing default, without changing it", async () => {
    const builder = { ...inheritedAgent, handle: "builder", credentialId: oldCredential.id };
    mocks.listAgents.mockResolvedValue({ success: true, agents: [builder] });
    setPendingNewAgentProfile("chat:origin");
    await act(async () => { root.render(<AiPanel />); await flush(); });
    expect(container.querySelector('[data-testid="ai-category-agents"]')?.getAttribute("aria-current")).toBe("page");
    expect(mocks.agentProfileProps).toMatchObject({
      isOpen: true, saveLabel: "Create agent", credentialId: oldCredential.id,
    });
    expect(mocks.createAgent).not.toHaveBeenCalled();
    const focus = vi.fn();
    window.addEventListener("instafy:focus-composer", focus, { once: true });
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(container.querySelector('[data-testid="bots-edit-agent-1"]')).not.toBeNull();
    expect(mocks.requestUrlPush).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith("chat:origin");
    await vi.waitFor(() => expect(focus).toHaveBeenCalledWith(expect.objectContaining({ detail: "chat:origin" })));
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    expect(mocks.setDefaultCredential).not.toHaveBeenCalled();
  });

  it.each(["cancel", "connect"])("guards a draft from Add agent before %s", async (action) => {
    setPendingNewAgentProfile("origin");
    const router = createMemoryRouter([{ path: "*", element: <StudioDraftsProvider><StudioDraftNavigationGuard>
      <AiPanel />
    </StudioDraftNavigationGuard></StudioDraftsProvider> }], { initialEntries: ["/studio?panel=ai"] });
    await act(async () => { root.render(<RouterProvider router={router} />); await flush(); });
    await act(async () => mocks.agentProfileProps!.onDisplayNameChange("Unsaved"));
    const performAction = () => act(async () => action === "cancel"
      ? mocks.agentProfileProps!.onClose() : mocks.agentProfileProps!.onConnectCredential!());
    const click = (label: string) => act(async () =>
      [...document.querySelectorAll("button")].find(item => item.textContent === label)!.click());
    await performAction();
    await click("Keep editing");
    expect(mocks.agentProfileProps?.displayName).toBe("Unsaved");
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.openConnectModalAtStep).not.toHaveBeenCalled();
    await performAction();
    await click("Discard and leave");
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    if (action === "cancel") {
      expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith("origin");
    } else {
      expect(mocks.openConversationTab).not.toHaveBeenCalled();
      expect(mocks.openConnectModalAtStep).toHaveBeenCalledOnce();
    }
    router.dispose();
  });

  it("switches from an already mounted Connections view to the new agent editor", async () => {
    await act(async () => { root.render(<AiPanel />); await flush(); });
    expect(container.querySelector('[data-testid="ai-category-connections"]')?.getAttribute("aria-current")).toBe("page");
    await act(async () => setPendingNewAgentProfile("origin"));
    expect(container.querySelector('[data-testid="ai-category-agents"]')?.getAttribute("aria-current")).toBe("page");
    expect(mocks.agentProfileProps).toMatchObject({ isOpen: true, saveLabel: "Create agent" });
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await act(async () => mocks.agentProfileProps!.onHandleChange("@reviewer"));
    await saveProfile();
    expect(preferredReviewers("user-1", "space", new Map([[inheritedAgent.id, inheritedAgent]]))).toEqual(["helper"]);
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
  });

  it("opens agent deep links on the Agents view and returns to that list after editing", async () => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [inheritedAgent] });
    setPendingAgentProfileTarget("helper");
    await act(async () => { root.render(<AiPanel />); await flush(); });
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    expect(container.querySelector('[data-testid="ai-category-agents"]')?.getAttribute("aria-current")).toBe("page");
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(container.querySelector('[data-testid="bots-edit-agent-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="credentials-list-codex"]')).toBeNull();
  });

  it.each(["agent-1", "replacement"])("binds a failure’s edit link to the original agent when @helper is now %s", async (id) => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [{ ...inheritedAgent, id }] });
    setPendingAgentProfileTarget("helper", "agent-1");
    await act(async () => { root.render(<AiPanel />); await flush(); });
    expect(mocks.agentProfileProps?.isOpen).toBe(id === "agent-1");
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("keeps picture changes local until Save and discards them on Cancel", async () => {
    await renderAgent(); await openAgent();
    expect(mocks.agentProfileProps?.dirty).toBe(false);
    const file = new File(["picture"], "bot.png", { type: "image/png" });
    await act(async () => mocks.agentProfileProps!.onAvatarFileChange!(file));
    expect(mocks.agentProfileProps?.dirty).toBe(true);
    expect(mocks.uploadPicture).not.toHaveBeenCalled();
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    await act(async () => mocks.agentProfileProps!.onClose());
    await openAgent();
    expect(mocks.agentProfileProps?.avatarFile).toBeNull();
    expect(mocks.agentProfileProps?.dirty).toBe(false);
  });

  it("reuses an uploaded picture after a failed profile save without changing runtime defaults", async () => {
    await renderAgent(); await openAgent();
    const file = new File(["picture"], "bot.png", { type: "image/png" });
    await act(async () => mocks.agentProfileProps!.onAvatarFileChange!(file));
    mocks.updateAgent.mockResolvedValueOnce({ success: false, error: "Try again" });
    await saveProfile();
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    await saveProfile();
    expect(mocks.uploadPicture).toHaveBeenCalledExactlyOnceWith("agents", "user-1", file);
    expect(mocks.updateAgent).toHaveBeenCalledTimes(2);
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ avatarSeed: "https://storage.example/bot.png" });
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("model");
  });

  it("does not create a bot when its picture upload fails, and can retry", async () => {
    await renderAgent();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    await act(async () => mocks.agentProfileProps!.onAvatarFileChange!(new File(["picture"], "bot.png", { type: "image/png" })));
    mocks.uploadPicture.mockRejectedValueOnce(new Error("Storage unavailable"));
    await saveProfile();
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await saveProfile();
    expect(mocks.createAgent).toHaveBeenCalledOnce();
    expect(mocks.createAgent.mock.lastCall?.[0]).toMatchObject({ avatarSeed: "https://storage.example/bot.png" });
  });

  it("prevents duplicate uploads and saves while a picture is pending", async () => {
    await renderAgent(); await openAgent();
    await act(async () => mocks.agentProfileProps!.onAvatarFileChange!(new File(["picture"], "bot.png", { type: "image/png" })));
    let resolve!: (url: string) => void;
    mocks.uploadPicture.mockReturnValue(new Promise<string>(done => { resolve = done; }));
    const save = mocks.agentProfileProps!.onSave;
    await act(async () => { save(); save(); });
    expect(mocks.uploadPicture).toHaveBeenCalledOnce();
    expect(mocks.agentProfileProps?.pending).toBe(true);
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    await act(async () => { resolve("https://storage.example/bot.png"); await flush(); });
    expect(mocks.updateAgent).toHaveBeenCalledOnce();
  });

  it("gives a bot whose picture is removed the default face, never its id", async () => {
    await renderAgent({ ...inheritedAgent, avatarSeed: "https://storage.example/old.png" }); await openAgent();
    // Behind the picture waits the face the owner's picture-less bots wear
    // least, counting down from 8: here no other bot wears one.
    expect(mocks.agentProfileProps?.face).toBe(8);
    await act(async () => mocks.agentProfileProps!.onAvatarImageUrlChange(""));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ avatarSeed: "hatchling:8" });
    expect(mocks.uploadPicture).not.toHaveBeenCalled();
    // Or the face picked once the picture is gone.
    await openAgent();
    await act(async () => {
      mocks.agentProfileProps!.onAvatarImageUrlChange("");
      mocks.agentProfileProps!.onFaceChange!(2);
    });
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ avatarSeed: "hatchling:2" });
  });

  it("keeps Octo on its own tile: no faces to pick, and its picture removed resets its seed to its id", async () => {
    await renderAgent({ ...inheritedAgent, handle: "octo", avatarSeed: "https://storage.example/octo.png" });
    await openAgent("octo");
    expect(mocks.agentProfileProps?.face).toBeNull();
    await act(async () => mocks.agentProfileProps!.onAvatarImageUrlChange(""));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ avatarSeed: inheritedAgent.id });
  });

  it("saves the face picked for a bot, and leaves the seed of a bot whose face nobody touched", async () => {
    await renderAgent(); await openAgent();
    // An older bot wears its seed's face (helper is 6) until one is picked.
    expect(mocks.agentProfileProps?.face).toBe(6);
    await act(async () => mocks.agentProfileProps!.onBioChange!("Only the about changes."));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1].avatarSeed).toBeUndefined();
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onFaceChange!(6));
    expect(mocks.agentProfileProps?.dirty).toBe(false);
    await act(async () => mocks.agentProfileProps!.onFaceChange!(3));
    expect(mocks.agentProfileProps?.dirty).toBe(true);
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ avatarSeed: "hatchling:3" });
  });

  it("starts a new bot on the face its owner's bots wear least, counting down from 8, and saves the one picked", async () => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [
      { ...inheritedAgent, id: "octo-id", handle: "octo", avatarSeed: "octo" },
      { ...inheritedAgent, id: "bot-8", handle: "eight", avatarSeed: "hatchling:8" },
      { ...inheritedAgent, id: "bot-7", handle: "seven", avatarSeed: "hatchling:7" },
      { ...inheritedAgent, id: "bot-pic", handle: "pic", avatarSeed: "https://storage.example/pic.png" },
    ] });
    mocks.createAgent.mockImplementation(async (body: { avatarSeed?: string }) => ({
      success: true, agent: { ...inheritedAgent, id: "new-bot", handle: "writer", avatarSeed: body.avatarSeed ?? "new-bot" },
    }));
    await act(async () => { root.render(<CredentialsSettingsCard section="agents" />); await flush(); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    // Octo and a picture wear no hatchling, and 8 and 7 are taken: 6.
    expect(mocks.agentProfileProps?.face).toBe(6);
    await act(async () => {
      mocks.agentProfileProps!.onHandleChange("@writer");
      mocks.agentProfileProps!.onFaceChange!(2);
    });
    expect(mocks.agentProfileProps?.face).toBe(2);
    await saveProfile();
    expect(mocks.createAgent.mock.lastCall?.[0]).toMatchObject({ handle: "writer", avatarSeed: "hatchling:2" });
    // The controller kept the face, so nothing follows the create.
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledWith("Agent created: @writer", "success", 3000);
  });

  it("asks before discarding a new bot whose only change is its face", async () => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [inheritedAgent] });
    const router = createMemoryRouter([{ path: "*", element: <StudioDraftsProvider><StudioDraftNavigationGuard>
      <CredentialsSettingsCard section="agents" />
    </StudioDraftNavigationGuard></StudioDraftsProvider> }], { initialEntries: ["/studio?panel=ai"] });
    await act(async () => { root.render(<RouterProvider router={router} />); await flush(); });
    const create = async () => act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    // The default face alone is no draft.
    await create();
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    await create();
    await act(async () => mocks.agentProfileProps!.onFaceChange!(1));
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    expect(document.querySelector('[role="dialog"][aria-label="Unfinished work"]')).not.toBeNull();
    router.dispose();
  });

  it("does not carry a pending photo save into another account", async () => {
    await renderAgent(); await openAgent();
    await act(async () => mocks.agentProfileProps!.onAvatarFileChange!(new File(["picture"], "bot.png", { type: "image/png" })));
    let resolve!: (url: string) => void;
    mocks.uploadPicture.mockReturnValue(new Promise<string>(done => { resolve = done; }));
    await saveProfile();
    mocks.userId = "user-2";
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    await act(async () => { resolve("https://storage.example/bot.png"); await flush(); });
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    expect(mocks.createAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["helper", null], ["octo", null], ["helper", "custom-unlisted-model"], ["octo", "custom-unlisted-model"],
  ])("preserves inherited credentials and the saved model for a bio-only edit of %s (%s)", async (handle, model) => {
    await renderAgent({ ...inheritedAgent, handle: handle!, model });
    await openAgent(handle!);
    expect(mocks.agentProfileProps?.credentialId).toBe(oldCredential.id);
    expect(mocks.agentProfileProps?.modelId).toBe(model);
    expect(mocks.agentProfileProps?.defaultModel).toBe("gpt-6.1-sol"); // Legacy controller without defaultModel.
    await act(async () => mocks.agentProfileProps!.onBioChange!("A new public introduction."));
    await saveProfile();

    expect(mocks.updateAgent).toHaveBeenCalledOnce();
    const [id, patch] = mocks.updateAgent.mock.calls[0];
    expect(id).toBe(inheritedAgent.id);
    expect(patch.bio).toBe("A new public introduction.");
    expect(patch.description).toBe(inheritedAgent.description);
    expect(patch).not.toHaveProperty("model");
    expect(patch).not.toHaveProperty("credentialId");
  });

  it("persists an explicit model edit without pinning the displayed default credential", async () => {
    await renderAgent(); await openAgent();
    const model = mocks.agentProfileProps!.modelOptions![1].id;
    await act(async () => mocks.agentProfileProps!.onModelChange!(model));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ model });
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
  });

  it("persists an explicit credential edit within one provider without replacing an inherited model", async () => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential, { ...oldCredential, id: "cred-other", isDefault: false }] });
    await renderAgent(); await openAgent();
    await act(async () => mocks.agentProfileProps!.onCredentialChange!("cred-other"));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ credentialId: "cred-other" });
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("model");
  });

  it.each(["gpt-6.1-sol", "gpt-6-luna"])("keeps a deliberate %s choice when switching to a ChatGPT login", async model => {
    const login = { ...oldCredential, defaultModel: "gpt-6.3-astra" };
    const key = { ...oldCredential, id: "key", isDefault: false, kind: "openai_api_key", defaultModel: "gpt-6.1-sol" };
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [login, key] });
    await renderAgent({ ...inheritedAgent, credentialId: key.id });
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onModelChange!(model));
    await act(async () => mocks.agentProfileProps!.onCredentialChange!(login.id));
    expect(mocks.agentProfileProps).toMatchObject({ modelId: model, defaultModel: login.defaultModel });
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ credentialId: login.id, model });
  });

  it.each(["provider", "credential"])("updates both settings when an explicit %s change switches AI provider", async (control) => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential, {
      ...oldCredential, id: "cred-deepseek", isDefault: false, kind: "openai_api_key", metadata: { provider: "deepseek" },
    }] });
    await renderAgent(); await openAgent();
    await act(async () => {
      if (control === "provider") mocks.agentProfileProps!.onProviderChange!("deepseek");
      else mocks.agentProfileProps!.onCredentialChange!("cred-deepseek");
    });
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "deepseek-chat" });
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ credentialId: "cred-deepseek", model: null });
  });

  it.each(["helper", "octo"])("opts @%s into Persistent only after explicitly choosing both connection and model", async handle => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [{ ...oldCredential, defaultModel: "gpt-6.3-astra" }] });
    await renderAgent({ ...inheritedAgent, handle });
    await openAgent(handle);
    const models = () => mocks.agentProfileProps!.modelOptions?.map(option => option.id);
    const reasoning = () => mocks.agentProfileProps!.reasoningOptions?.map(option => option.id);
    expect(mocks.agentProfileProps!.credentialId).toBe(oldCredential.id);
    expect(mocks.agentProfileProps!.credentialHint).toContain("default connection");
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "gpt-6.3-astra" });
    expect(models()).not.toContain("gpt-6.3-astra");
    expect(reasoning()).not.toContain("persistent");
    await act(async () => mocks.agentProfileProps!.onCredentialChange!(oldCredential.id));
    expect(mocks.agentProfileProps!.credentialHint).toBeUndefined();
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "gpt-6.3-astra" });
    expect(models()).toContain("gpt-6.3-astra");
    expect(reasoning()).not.toContain("persistent");
    await act(async () => mocks.agentProfileProps!.onModelChange!("gpt-6.3-astra"));
    expect(reasoning()).toContain("persistent");
    expect(mocks.agentProfileProps!.reasoningEffort).toBeNull();
    await act(async () => mocks.agentProfileProps!.onReasoningChange!("persistent"));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({
      credentialId: oldCredential.id, model: "gpt-6.3-astra", reasoningEffort: "persistent",
    });
  });

  it("creates a bot with a personal OpenAI API key, an explicit model and optional Persistent effort", async () => {
    const key = { ...oldCredential, kind: "openai_api_key", metadata: { provider: "openai" } };
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [key] });
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await renderAgent();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    expect(mocks.agentProfileProps!.reasoningOptions?.map(option => option.id)).not.toContain("persistent");
    await act(async () => mocks.agentProfileProps!.onHandleChange("@creator"));
    await act(async () => mocks.agentProfileProps!.onModelChange!("gpt-6.3-astra"));
    await act(async () => mocks.agentProfileProps!.onReasoningChange!("persistent"));
    await saveProfile();
    expect(mocks.createAgent.mock.lastCall?.[0]).toMatchObject({
      credentialId: key.id, model: "gpt-6.3-astra", reasoningEffort: "persistent",
    });
  });

  it.each(["model", "provider", "credential"])("clears saved Persistent effort when changing the %s", async control => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential,
      { ...oldCredential, id: "another", isDefault: false },
      { ...oldCredential, id: "deepseek", kind: "openai_api_key", metadata: { provider: "deepseek" }, isDefault: false },
    ] });
    await renderAgent({ ...inheritedAgent, credentialId: oldCredential.id, model: "gpt-6.3-astra", reasoningEffort: "persistent" });
    await openAgent();
    expect(mocks.agentProfileProps!.reasoningEffort).toBe("persistent");
    await act(async () => {
      if (control === "provider") mocks.agentProfileProps!.onProviderChange!("deepseek");
      else if (control === "credential") mocks.agentProfileProps!.onCredentialChange!("another");
      else mocks.agentProfileProps!.onModelChange!(null);
    });
    expect(mocks.agentProfileProps!.reasoningEffort).toBeNull();
    if (control !== "credential") {
      expect(mocks.agentProfileProps!.reasoningOptions?.map(option => option.id)).not.toContain("persistent");
    }
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ reasoningEffort: null });
  });

  it("edits only the effort on a pinned agent and preserves it when editing profile text", async () => {
    await renderAgent({ ...inheritedAgent, credentialId: oldCredential.id, model: "gpt-6.3-astra", reasoningEffort: "persistent" });
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onBioChange!("A new bio"));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("reasoningEffort");
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onReasoningChange!(null));
    expect(mocks.agentProfileProps!.dirty).toBe(true);
    await saveProfile();
    const body = mocks.updateAgent.mock.lastCall?.[1];
    expect(body).toMatchObject({ reasoningEffort: null });
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("credentialId");
  });

  it("keeps an inherited connection ineligible even with a custom Astra id", async () => {
    await renderAgent();
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onModelChange!("gpt-6.3-astra"));
    expect(mocks.agentProfileProps!.reasoningOptions?.map(option => option.id)).not.toContain("persistent");
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("reasoningEffort");
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
  });

  it("shows the managed model without overwriting a saved personal choice", async () => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements, managedAi: { ...managedRequirements.managedAi, modelLabel: "GPT-6 Luna" },
    });
    await renderAgent({ ...inheritedAgent, handle: "octo", model: "gpt-6.3-astra" });
    await openAgent("octo");
    expect(mocks.agentProfileProps!.managedModelLabel).toBe("GPT-6 Luna");
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("model");
  });

  // Instafy AI is the default and the person also has a connection that is
  // not, as adding a key or unchecking "Use ChatGPT as my default AI" leaves
  // it. An agent with no AI of its own then runs on Instafy AI, whatever
  // connection its picker shows. The editor read "Following your default
  // connection." and "Powered by Browser upload." beside Instafy AI's model.
  describe("an agent that follows Instafy AI while a connection is saved", () => {
    const login = { ...oldCredential, isDefault: false };
    const props = () => mocks.agentProfileProps!;
    beforeEach(() => {
      mocks.getCredentialRequirements.mockResolvedValue({
        ...managedRequirements, managedAi: { ...managedRequirements.managedAi, modelLabel: "GPT-6 Luna" },
      });
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [login] });
    });

    it.each(["helper", "octo"])("says @%s follows Instafy AI, not the connection its picker shows", async handle => {
      await renderAgent({ ...inheritedAgent, handle });
      await openAgent(handle);
      expect(props().credentialId).toBe(login.id);
      expect(props().credentialHint).toBe(
        "Following Instafy AI, your default. Use this connection to give this agent its own AI, " +
          "add backups or choose gpt-6.3-astra explicitly for Persistent reasoning.",
      );
      expect(props().managedModelLabel).toBe("GPT-6 Luna");
      // Octo's header names its AI. Another agent's editor has no such line.
      expect(props().subtitle).toBe(handle === "octo" ? "Powered by Instafy AI." : undefined);
      // Saved as it is, the agent goes on following Instafy AI.
      await act(async () => props().onBioChange!("A new bio"));
      await saveProfile();
      expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
    });

    it.each(["helper", "octo"])("says @%s uses the connection once its button gives it that one", async handle => {
      await renderAgent({ ...inheritedAgent, handle });
      await openAgent(handle);
      await act(async () => props().onCredentialChange!(login.id));
      expect(props().credentialHint).toBeUndefined();
      expect(props().managedModelLabel).toBeNull();
      expect(props().subtitle).toBe(handle === "octo" ? "Powered by Browser upload." : undefined);
      await saveProfile();
      expect(mocks.updateAgent.mock.lastCall?.[1]).toMatchObject({ credentialId: login.id });
    });

    it("leaves Persistent out of the hint for a connection that cannot use it", async () => {
      const key = { ...login, kind: "openai_api_key", label: "DeepSeek", metadata: { provider: "deepseek" } };
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [key] });
      await renderAgent();
      await openAgent();
      expect(props().credentialHint).toBe(
        "Following Instafy AI, your default. Use this connection to give this agent its own AI and add backups.",
      );
    });

    it("goes by the name the server gives its own AI", async () => {
      mocks.getCredentialRequirements.mockResolvedValue({
        ...managedRequirements, managedAi: { ...managedRequirements.managedAi, label: "Team AI" },
      });
      await renderAgent({ ...inheritedAgent, handle: "octo" });
      await openAgent("octo");
      expect(props().credentialHint).toContain("Following Team AI, your default.");
      expect(props().subtitle).toBe("Powered by Team AI.");
    });

    it("still says an agent follows the default connection once the person has one", async () => {
      mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential] });
      await renderAgent({ ...inheritedAgent, handle: "octo" });
      await openAgent("octo");
      expect(props().credentialHint).toContain("Following your default connection.");
      expect(props().managedModelLabel).toBeNull();
      expect(props().subtitle).toBe("Powered by Browser upload.");
    });
  });

  it("never offers Persistent or Astra for managed AI, even if Astra is the managed model", async () => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
    mocks.getCredentialRequirements.mockResolvedValue({
      ...managedRequirements, managedAi: { ...managedRequirements.managedAi, modelId: "gpt-6.3-astra" },
    });
    await renderAgent({ ...inheritedAgent, handle: "octo" });
    await openAgent("octo");
    expect(mocks.agentProfileProps!.modelOptions?.map(option => option.id)).not.toContain("gpt-6.3-astra");
    expect(mocks.agentProfileProps!.reasoningOptions?.map(option => option.id)).not.toContain("persistent");
  });

  it("protects an agent name draft on dismissal and returns to the same agent list after discard", async () => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [inheritedAgent] });
    const router = createMemoryRouter([{ path: "*", element: <StudioDraftsProvider><StudioDraftNavigationGuard>
      <CredentialsSettingsCard section="agents" />
    </StudioDraftNavigationGuard></StudioDraftsProvider> }], { initialEntries: ["/studio?panel=ai"] });
    await act(async () => { root.render(<RouterProvider router={router} />); await flush(); });
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(document.querySelector('[aria-label="Unfinished work"]')).toBeNull();
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onDisplayNameChange("Unsent name draft"));
    await act(async () => mocks.agentProfileProps!.onClose());
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    const confirm = document.querySelector('[role="dialog"][aria-label="Unfinished work"]');
    expect(confirm).not.toBeNull();
    const click = async (label: string) => {
      const button = [...document.querySelectorAll("button")].find(item => item.textContent === label)!;
      await act(async () => button.click());
    };
    await click("Keep editing");
    expect(mocks.agentProfileProps?.displayName).toBe("Unsent name draft");
    await act(async () => mocks.agentProfileProps!.onClose());
    await click("Discard and leave");
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(router.state.location.search).toBe("?panel=ai");
    await openAgent();
    expect(mocks.agentProfileProps?.displayName).toBe(inheritedAgent.displayName);
    expect(mocks.updateAgent).not.toHaveBeenCalled();
    router.dispose();
  });

  it("waits for a dirty agent to be discarded before opening AI connection setup", async () => {
    mocks.listAgents.mockResolvedValue({ success: true, agents: [inheritedAgent] });
    const router = createMemoryRouter([{ path: "*", element: <StudioDraftsProvider><StudioDraftNavigationGuard>
      <CredentialsSettingsCard section="agents" />
    </StudioDraftNavigationGuard></StudioDraftsProvider> }], { initialEntries: ["/studio?panel=ai"] });
    await act(async () => { root.render(<RouterProvider router={router} />); await flush(); });
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onDisplayNameChange("Keep this profile draft"));
    await act(async () => mocks.agentProfileProps!.onConnectCredential!());
    expect(mocks.openConnectModalAtStep).not.toHaveBeenCalled();
    expect(mocks.agentProfileProps?.isOpen).toBe(true);
    const click = async (label: string) => {
      const button = [...document.querySelectorAll("button")].find(item => item.textContent === label)!;
      await act(async () => button.click());
    };
    await click("Keep editing");
    expect(mocks.agentProfileProps?.displayName).toBe("Keep this profile draft");
    expect(mocks.openConnectModalAtStep).not.toHaveBeenCalled();
    await act(async () => mocks.agentProfileProps!.onConnectCredential!());
    await click("Discard and leave");
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(mocks.openConnectModalAtStep).toHaveBeenCalledExactlyOnceWith("codex", { fromAgent: true });
    expect(router.state.location.search).toBe("?panel=ai");
    mocks.openConnectModalAtStep.mockClear();
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onConnectCredential!());
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
    expect(mocks.openConnectModalAtStep).toHaveBeenCalledExactlyOnceWith("codex", { fromAgent: true });
    expect(document.querySelector('[aria-label="Unfinished work"]')).toBeNull();
    router.dispose();
  });

  it("resets model and credential edits when the modal closes and reopens", async () => {
    await renderAgent(); await openAgent();
    await act(async () => {
      mocks.agentProfileProps!.onModelChange!("gpt-5.5");
      mocks.agentProfileProps!.onCredentialChange!(oldCredential.id);
    });
    await act(async () => mocks.agentProfileProps!.onClose());
    await openAgent();
    await act(async () => mocks.agentProfileProps!.onBioChange!("Only this change should save."));
    await saveProfile();
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("model");
    expect(mocks.updateAgent.mock.lastCall?.[1]).not.toHaveProperty("credentialId");
  });

  it.each(["ChatGPT", "Codex on this computer"])("creates a bot on %s without pinning the login's Astra default", async label => {
    const login = { ...oldCredential, label, defaultModel: "gpt-6.3-astra" };
    const key = { ...oldCredential, id: "key", isDefault: false, kind: "openai_api_key", defaultModel: "gpt-6.1-sol" };
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [login, key] });
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await renderAgent();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    expect(mocks.agentProfileProps!.mode).toBe("create");
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "gpt-6.3-astra" });
    await act(async () => mocks.agentProfileProps!.onCredentialChange!(key.id));
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "gpt-6.1-sol" });
    await act(async () => mocks.agentProfileProps!.onCredentialChange!(login.id));
    expect(mocks.agentProfileProps).toMatchObject({ modelId: null, defaultModel: "gpt-6.3-astra" });
    expect(mocks.agentProfileProps!.reasoningOptions?.map(option => option.id)).not.toContain("persistent");
    await saveProfile();
    expect(mocks.createAgent.mock.lastCall?.[0]).toMatchObject({ credentialId: login.id, model: null, avatarSeed: "hatchling:8" });
    expect(mocks.createAgent.mock.lastCall?.[0]).not.toHaveProperty("reasoningEffort");
    // Without a handle the controller names the bot after its connection and
    // seeds it with its own id, so the face the editor showed follows in a
    // save of its own, which pins no credential or model.
    expect(mocks.updateAgent).toHaveBeenCalledExactlyOnceWith(inheritedAgent.id, { avatarSeed: "hatchling:8" });
  });

  it("says so when a new bot's face does not save after it", async () => {
    mocks.createAgent.mockResolvedValue({ success: true, agent: inheritedAgent });
    await renderAgent();
    mocks.updateAgent.mockResolvedValue({ success: false, error: "Try again" });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="bots-create"]')!.click());
    await saveProfile();
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Agent created: @helper, but its picture or face did not save.", "error", 4500);
    expect(mocks.agentProfileProps?.isOpen).toBe(false);
  });

  it("shows failed auth.json test feedback and an explicit reconnect action", async () => {
    mocks.testCredential.mockResolvedValue({
      success: false,
      error: "401 Unauthorized: session expired",
    });

    await act(async () => {
      root.render(<CredentialsSettingsCard />);
      await flush();
    });

    expect(container.textContent).toContain("Browser upload");
    expect(container.textContent).toContain("Default");
    expect(container.querySelector('[data-testid="credentials-connection-reconnect-cred-old"]')).not.toBeNull();

    const testButton = container.querySelector(
      '[data-testid="credentials-connection-test-cred-old"]',
    ) as HTMLButtonElement | null;
    expect(testButton).not.toBeNull();

    await act(async () => {
      testButton?.click();
      await flush();
    });

    expect(mocks.testCredential).toHaveBeenCalledWith("cred-old");
    expect(container.textContent).toContain("Failed");
    expect(container.textContent).toContain("401 Unauthorized: session expired");
    expect(container.textContent).not.toContain("Needs reconnect");
  });

  it("keeps the Test action focused while a check is pending and blocks duplicate checks", async () => {
    let finishTest!: (result: { success: true; ok: true }) => void;
    mocks.testCredential.mockReturnValue(new Promise((resolve) => { finishTest = resolve; }));
    await act(async () => {
      root.render(<CredentialsSettingsCard />);
      await flush();
    });
    const testButton = container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-test-cred-old"]')!;
    await act(async () => {
      testButton.focus();
      testButton.click();
      await flush();
    });
    expect(document.activeElement).toBe(testButton);
    expect(testButton.disabled).toBe(false);
    expect(testButton.getAttribute("aria-disabled")).toBe("true");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Testing");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-reconnect-cred-old"]')?.disabled).toBe(true);
    await act(async () => testButton.click());
    expect(mocks.testCredential).toHaveBeenCalledOnce();
    await act(async () => { finishTest({ success: true, ok: true }); await flush(); });
    expect(document.activeElement).toBe(testButton);
    expect(testButton.hasAttribute("aria-disabled")).toBe(false);
    expect(container.querySelector('[data-testid="credentials-connection-test-result-cred-old"]')?.textContent).toContain("Verified");
  });

  it.each(["openai", "deepseek", "zai", "gemini"])("opens the existing %s replacement flow from the mobile menu", async (provider) => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [
      { ...oldCredential, kind: "openai_api_key", label: "Review API key", metadata: { provider } },
    ] });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-menu-cred-old"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });
    expect(Array.from(document.querySelectorAll('[role="menuitem"]')).map(item => item.textContent)).toEqual(["Test", "Rename…", "Replace…", "Remove…"]);
    const replace = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === "Replace…")!;
    expect(replace).toBeDefined();
    await act(async () => replace.click());
    expect(mocks.openConnectModalToReplace).toHaveBeenCalledExactlyOnceWith(
      { id: "cred-old", label: "Review API key", savedLabel: "Review API key" },
      provider,
    );
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it.each([
    ["the default", true, "Instafy AI"],
    ["another connection", false, "your default AI"],
  ])("says what the agents on %s use once it is removed, before removing it", async (_case, isDefault, next) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    mocks.revokeCredential.mockResolvedValue({ success: true });
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [
      { ...oldCredential, kind: "openai_api_key", label: "Spare key", isDefault, metadata: { provider: "openai" } },
    ] });
    try {
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const remove = container.querySelector<HTMLButtonElement>('[aria-label="Remove Spare key"]')!;
      await act(async () => { remove.click(); await flush(); });
      expect(confirm).toHaveBeenCalledExactlyOnceWith(
        `Remove Spare key (OpenAI API key)?\n\nAgents that use it switch to ${next} and lose their backups. ` +
          "Work running on it now will fail.",
      );
      expect(mocks.revokeCredential).not.toHaveBeenCalled();

      confirm.mockReturnValue(true);
      await act(async () => { remove.click(); await flush(); });
      expect(mocks.revokeCredential).toHaveBeenCalledExactlyOnceWith("cred-old");
    } finally {
      confirm.mockRestore();
    }
  });

  it("closes the mobile action menu for testing and keeps progress and recovery in the row", async () => {
    let finishTest!: (result: { success: false; error: string }) => void;
    mocks.testCredential.mockReturnValue(new Promise((resolve) => { finishTest = resolve; }));
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [
      { ...oldCredential, kind: "openai_api_key", isDefault: false, metadata: { provider: "openai" } },
    ] });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-menu-cred-old"]')!;
    await act(async () => { trigger.focus(); trigger.click(); });
    const menuItem = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === name)!;
    const actionLabels = () => Array.from(document.querySelectorAll('[role="menuitem"]')).map(item => item.textContent);
    expect(actionLabels()).toEqual(["Make default", "Test", "Rename…", "Replace…", "Remove…"]);
    await act(async () => { menuItem("Test").focus(); menuItem("Test").click(); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"] [role="status"]')?.textContent).toBe("Testing…");
    await act(async () => trigger.click());
    expect(actionLabels()).toEqual(["Make default", "Test", "Rename…", "Replace…", "Remove…"]);
    expect(menuItem("Test").getAttribute("aria-disabled")).toBe("true");
    expect(menuItem("Replace…").getAttribute("aria-disabled")).toBe("true");
    await act(async () => { menuItem("Test").click(); menuItem("Replace…").click(); });
    expect(mocks.testCredential).toHaveBeenCalledOnce();
    expect(mocks.openConnectModalToReplace).not.toHaveBeenCalled();
    const guidance = "This key could not be verified. Check the account and enter a replacement key before retrying.";
    await act(async () => { finishTest({ success: false, error: guidance }); await flush(); });
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"] [role="status"]')?.textContent).toContain(guidance);
    expect(actionLabels()).toEqual(["Make default", "Test", "Rename…", "Replace…", "Remove…"]);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(guidance);
    expect(menuItem("Test").hasAttribute("aria-disabled")).toBe(false);
    expect(menuItem("Replace…").hasAttribute("aria-disabled")).toBe(false);
    await act(async () => menuItem("Replace…").click());
    expect(mocks.openConnectModalToReplace).toHaveBeenCalledOnce();
  });

  it("keeps auth.json reconnect in the mobile menu, after Sign in again, without offering API-key replacement", async () => {
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-menu-cred-old"]')!.click());
    const labels = Array.from(document.querySelectorAll('[role="menuitem"]')).map(item => item.textContent);
    expect(labels).toEqual(["Test", "Rename…", "Sign in again…", "Reconnect auth.json…", "Remove…"]);
  });

  describe("Rename", () => {
    const field = () =>
      container.querySelector<HTMLInputElement>('[data-testid="credentials-connection-name-field-cred-old-input"]');
    const row = () => container.querySelector('[data-testid="credentials-connection-row-cred-old"]');
    const renameButton = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-rename-cred-old"]');

    /** Past the field's focus, which waits a frame, and every answer already given. */
    const settle = () =>
      new Promise<void>((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));

    async function typeName(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), value);
        field()?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    async function press(key: string) {
      await act(async () => {
        field()?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await settle();
      });
    }

    async function clickInField(control: "save" | "cancel") {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(`[data-testid="credentials-connection-name-field-cred-old-${control}"]`)!
          .click();
        await settle();
      });
    }

    async function startRename() {
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      await act(async () => { renameButton()!.click(); await settle(); });
    }

    it("turns the name into a labelled field that saves on Enter and reloads the list", async () => {
      await startRename();
      const input = field()!;
      expect(input.value).toBe("Browser upload");
      expect(input.getAttribute("aria-label")).toBe("New name for Browser upload");
      expect(document.activeElement).toBe(input);
      // The row's other actions wait until the name is saved or the edit is cancelled.
      expect(container.querySelector('[data-testid="credentials-connection-test-cred-old"]')).toBeNull();

      const renamed = { ...oldCredential, label: "Work plan" };
      mocks.renameCredential.mockResolvedValue({ success: true, credential: renamed });
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [renamed] });
      const listsBefore = mocks.listCredentials.mock.calls.length;
      await typeName("  Work plan ");
      await press("Enter");

      expect(mocks.renameCredential).toHaveBeenCalledExactlyOnceWith("cred-old", "Work plan");
      expect(field()).toBeNull();
      expect(row()?.textContent).toContain("Work plan");
      expect(mocks.listCredentials.mock.calls.length).toBe(listsBefore + 1);
      expect(document.activeElement).toBe(renameButton());
    });

    it("shows a refusal under the field in plain words and keeps the draft", async () => {
      await startRename();
      const refusal = "Leave the email address out of the name. Teammates see it on this connection's agent.";
      mocks.renameCredential.mockResolvedValue({
        success: false,
        error: refusal,
        code: "credential_label_has_email",
        status: 400,
      });
      await typeName("ann@example.com");
      await clickInField("save");

      const alert = row()?.querySelector('[role="alert"]');
      expect(alert?.textContent).toBe(refusal);
      expect(field()?.value).toBe("ann@example.com");
      expect(field()?.getAttribute("aria-invalid")).toBe("true");
      expect(field()?.getAttribute("aria-describedby")).toBe(alert?.id);
      // Editing the name clears what was refused.
      await typeName("Work plan");
      expect(row()?.querySelector('[role="alert"]')).toBeNull();

      // A refusal the controller does not word for people reads simply.
      mocks.renameCredential.mockResolvedValue({ success: false, error: "credential not found", status: 404 });
      await press("Enter");
      expect(row()?.querySelector('[role="alert"]')?.textContent).toBe(
        "This connection was removed, so it can't be renamed.",
      );
    });

    it("cancels on Escape, and saves nothing for a name that reads as before", async () => {
      await startRename();
      await typeName("Something else");
      await press("Escape");
      expect(field()).toBeNull();
      expect(row()?.textContent).toContain("Browser upload");
      expect(document.activeElement).toBe(renameButton());

      await act(async () => { renameButton()!.click(); await settle(); });
      await typeName(" Browser upload ");
      await press("Enter");
      expect(field()).toBeNull();
      expect(mocks.renameCredential).not.toHaveBeenCalled();
    });

    it("opens from the narrow-screen menu and gives focus back to it", async () => {
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const trigger = container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-menu-cred-old"]')!;
      await act(async () => { trigger.focus(); trigger.click(); });
      const rename = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (item) => item.textContent === "Rename…",
      )!;
      await act(async () => { rename.click(); await settle(); });
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(field()?.value).toBe("Browser upload");
      expect(document.activeElement).toBe(field());
      await clickInField("cancel");
      expect(field()).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('[data-testid="credentials-connection-menu-cred-old"]'),
      );
    });

    it("is not offered on Instafy AI's row", async () => {
      mocks.getCredentialRequirements.mockResolvedValue({ ...managedRequirements, hasDefaultCredential: true });
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const managed = container.querySelector('[data-testid="credentials-connection-row-managed-ai"]');
      expect(managed).not.toBeNull();
      expect(managed?.querySelector('[aria-label^="Rename"]')).toBeNull();
      expect(renameButton()).not.toBeNull();
    });

    it("does not send a name the controller would refuse", async () => {
      await startRename();
      await typeName("ann@example.com");
      await press("Enter");
      expect(mocks.renameCredential).not.toHaveBeenCalled();
      expect(row()?.querySelector('[role="alert"]')?.textContent).toBe(
        "Leave the email address out of the name. Teammates see it on this connection's agent.",
      );
      await typeName("Chat\u200BGPT");
      await press("Enter");
      expect(mocks.renameCredential).not.toHaveBeenCalled();
      expect(row()?.querySelector('[role="alert"]')?.textContent).toBe(
        "Use a name of 1 to 60 characters on one line.",
      );
    });

    it("keeps the field to 60 characters counted as code points, so 60 emoji fit", async () => {
      await startRename();
      await typeName("😀".repeat(61));
      expect(field()?.value).toBe("😀".repeat(60));
      expect(field()?.hasAttribute("maxlength")).toBe(false);
    });

    it("leaves Enter and Escape to an input method that is composing", async () => {
      await startRename();
      await typeName("Work plan");
      for (const key of ["Enter", "Escape"]) {
        await act(async () => {
          const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
          Object.defineProperty(event, "isComposing", { value: true });
          field()?.dispatchEvent(event);
          await settle();
        });
        expect(field()?.value).toBe("Work plan");
      }
      expect(mocks.renameCredential).not.toHaveBeenCalled();
    });

    it("a save that ends late leaves another row's field open", async () => {
      const second = { ...oldCredential, id: "cred-second", label: "Second", isDefault: false };
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [oldCredential, second] });
      let finishSave!: (result: unknown) => void;
      mocks.renameCredential.mockReturnValue(new Promise((resolve) => { finishSave = resolve; }));
      await startRename();
      await typeName("Work plan");
      await press("Enter");
      expect(mocks.renameCredential).toHaveBeenCalledOnce();

      // The first save is still on its way when the person renames the second row.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-rename-cred-second"]')!.click();
        await settle();
      });
      const secondField = () =>
        container.querySelector<HTMLInputElement>('[data-testid="credentials-connection-name-field-cred-second-input"]');
      expect(secondField()?.value).toBe("Second");

      const renamed = { ...oldCredential, label: "Work plan" };
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [renamed, second] });
      await act(async () => {
        finishSave({ success: true, credential: renamed });
        await settle();
      });
      expect(row()?.textContent).toContain("Work plan");
      expect(secondField()?.value).toBe("Second");
    });
  });

  describe("Sign in again", () => {
    const deviceSignIn = {
      ...oldCredential,
      id: "cred-chatgpt",
      label: "ChatGPT",
      metadata: { source: "device_code", account_id: "acct_9876543210" },
    };

    it("replaces a ChatGPT device sign-in from the ChatGPT step, keeping it as the target", async () => {
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [deviceSignIn] });
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="credentials-connection-sign-in-again-cred-chatgpt"]',
      )!;
      expect(button.textContent).toBe("Sign in again");
      // The auth.json reconnect stays beside it.
      expect(container.querySelector('[data-testid="credentials-connection-reconnect-cred-chatgpt"]')).not.toBeNull();
      await act(async () => button.click());
      expect(mocks.openConnectModalToReplace).toHaveBeenCalledExactlyOnceWith(
        { id: "cred-chatgpt", label: "ChatGPT", savedLabel: "ChatGPT" },
        "codex",
      );

      const trigger = container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-menu-cred-chatgpt"]')!;
      await act(async () => { trigger.focus(); trigger.click(); });
      const labels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent);
      expect(labels).toEqual(["Test", "Rename…", "Sign in again…", "Reconnect auth.json…", "Remove…"]);
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (entry) => entry.textContent === "Sign in again…",
      )!;
      await act(async () => item.click());
      expect(mocks.openConnectModalToReplace).toHaveBeenCalledTimes(2);
      expect(mocks.openConnectModalToReplace).toHaveBeenLastCalledWith(
        { id: "cred-chatgpt", label: "ChatGPT", savedLabel: "ChatGPT" },
        "codex",
      );
    });

    // An uploaded or imported auth.json shares its login with Codex on the
    // computer it came from, and Reconnect only uploads that login again. The
    // device sign-in is the repair that lasts, so its row offers it too.
    const importedLogin = { ...oldCredential, label: "Codex on this computer" };
    it.each([
      ["an uploaded auth.json", oldCredential],
      ["a Codex login imported from this computer",
        { ...importedLogin, metadata: { source: "codex_cli", account_id: "acct_1234567890" } }],
      ["an imported login whose row names no ChatGPT account", { ...importedLogin, metadata: { source: "codex_cli" } }],
    ])("replaces %s the same way, and keeps Reconnect beside it", async (_name, credential) => {
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [credential] });
      await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="credentials-connection-sign-in-again-cred-old"]',
      )!;
      expect(button.textContent).toBe("Sign in again");
      expect(container.querySelector('[data-testid="credentials-connection-reconnect-cred-old"]')).not.toBeNull();
      await act(async () => button.click());
      expect(mocks.openConnectModalToReplace).toHaveBeenCalledExactlyOnceWith(
        { id: "cred-old", label: credential.label, savedLabel: credential.label },
        "codex",
      );
    });
  });

  it("shows needs-reconnect feedback for structured expired ChatGPT credentials", async () => {
    mocks.testCredential.mockResolvedValue({
      success: false,
      error: TOKEN_EXPIRED_ERROR,
    });

    await act(async () => {
      root.render(<CredentialsSettingsCard />);
      await flush();
    });

    const testButton = container.querySelector(
      '[data-testid="credentials-connection-test-cred-old"]',
    ) as HTMLButtonElement | null;
    expect(testButton).not.toBeNull();

    await act(async () => {
      testButton?.click();
      await flush();
    });

    expect(mocks.testCredential).toHaveBeenCalledWith("cred-old");
    expect(container.textContent).toContain("Needs reconnect");
    expect(container.textContent).toContain("This sign-in no longer works. Sign in again, then test it.");
    expect(container.querySelector('[data-testid="credentials-connection-sign-in-again-cred-old"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="credentials-connection-reconnect-cred-old"]')).not.toBeNull();
  });

  // A Test brings the proxy's message without a status in front. With an
  // expired Codex sign-in the row showed the first text as it is (live, Dec 11).
  const refusedSignIn =
    'controller credential lease failed: controller credentials returned 500 Internal Server Error: {"message":"Codex OAuth refresh failed: Could not validate your refresh token. Please try signing in again."}';
  it.each([
    ["an uploaded auth.json", { ...oldCredential }, refusedSignIn,
      "This sign-in no longer works. Sign in again, then test it.", "sign-in-again"],
    ["a Codex login imported from this computer",
      { ...oldCredential, label: "Codex on this computer", metadata: { source: "codex_cli" } }, refusedSignIn,
      "This sign-in no longer works. Sign in again, then test it.", "sign-in-again"],
    ["a ChatGPT sign-in", { ...oldCredential, label: "ChatGPT", metadata: { source: "device_code" } }, refusedSignIn,
      "This sign-in no longer works. Sign in again, then test it.", "sign-in-again"],
    ["an API key", { ...oldCredential, kind: "openai_api_key", label: "OpenAI", metadata: { provider: "openai" } },
      "The upstream provider rejected authentication.",
      "This key no longer works. Replace it with a new one.", "replace"],
  ] as const)("says what to do about %s that no longer works, not what the server said", async (_name, credential, output, advice, button) => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [credential] });
    mocks.testCredential.mockResolvedValue({ success: true, ok: false, output });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-test-cred-old"]')!.click();
      await flush();
    });
    const result = container.querySelector('[data-testid="credentials-connection-test-result-cred-old"]')!;
    expect(result.textContent).toBe(`Needs reconnect${advice}`);
    expect(container.textContent?.split("Needs reconnect")).toHaveLength(2);
    expect(container.textContent).not.toContain(output);
    expect(container.querySelector(`[data-testid="credentials-connection-${button}-cred-old"]`)).not.toBeNull();
  });

  it("says why any other Test failed in a chat's words", async () => {
    mocks.testCredential.mockResolvedValue({ success: true, ok: false, output: "The upstream plan usage limit was reached." });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-test-cred-old"]')!.click();
      await flush();
    });
    const result = container.querySelector('[data-testid="credentials-connection-test-result-cred-old"]')!;
    expect(result.textContent).toBe("FailedYour AI account has reached its limit.");
  });

  it("reconnects an uploaded auth.json in the old sign-in's place and retires nothing itself", async () => {
    // The controller put the upload in the old sign-in's place, with its
    // agents and their backups, and retired the old one as it saved it.
    mocks.createCodexCredential.mockResolvedValue({
      success: true,
      credentialId: "cred-new",
      kind: "codex_auth_json",
      isDefault: true,
      replaced: true,
    });
    mocks.revokeCredential.mockResolvedValue({ success: true });

    await act(async () => {
      root.render(<CredentialsSettingsCard />);
      await flush();
    });

    const reconnectButton = container.querySelector(
      '[data-testid="credentials-connection-reconnect-cred-old"]',
    ) as HTMLButtonElement | null;
    expect(reconnectButton).not.toBeNull();

    await act(async () => {
      reconnectButton?.click();
      await flush();
    });

    const input = container.querySelector(
      '[data-testid="credentials-reconnect-auth-json-input"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    const replacement = {
      text: vi.fn().mockResolvedValue(JSON.stringify({ tokens: { access_token: "new-token" } })),
    } as unknown as File;
    Object.defineProperty(input, "files", {
      value: [replacement],
      configurable: true,
    });

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });

    expect(mocks.createCodexCredential).toHaveBeenCalledWith({
      authJson: { tokens: { access_token: "new-token" } },
      label: "Browser upload",
      makeDefault: true,
      replacesCredentialId: "cred-old",
    });
    // A revoke here would move the agents it kept to the default and clear their backups.
    expect(mocks.revokeCredential).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith("Credential reconnected.", "success", 3000);
  });

  /** Presses Reconnect on the saved sign-in and picks an auth.json for it. */
  async function reconnectWithAuthJson() {
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-reconnect-cred-old"]')!.click();
      await flush();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="credentials-reconnect-auth-json-input"]')!;
    const file = { text: vi.fn().mockResolvedValue(JSON.stringify({ tokens: { access_token: "new-token" } })) };
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
  }

  it.each([
    ["of another ChatGPT account", { replaced: false, notReplacedReason: "different_account" },
      "Credential reconnected with a different ChatGPT account. Agents pinned to the old one now use the default. Their backups were cleared."],
    ["of an account that could not be read", { replaced: false, notReplacedReason: "account_unknown" },
      "Credential reconnected. Agents pinned to the old one now use the default. Their backups were cleared."],
    // A controller from before uploads replaced sign-ins says nothing about it.
    ["saved by an older controller", {},
      "Credential reconnected. Agents pinned to the old one now use the default. Their backups were cleared."],
  ])("retires the old sign-in after an upload %s and says its agents now use the default", async (_name, outcome, toast) => {
    mocks.createCodexCredential.mockResolvedValue({ success: true, credentialId: "cred-new", ...outcome });
    mocks.revokeCredential.mockResolvedValue({ success: true });
    await reconnectWithAuthJson();
    expect(mocks.createCodexCredential.mock.lastCall?.[0]).toMatchObject({ replacesCredentialId: "cred-old" });
    // The old one goes only once the new one is saved.
    expect(mocks.revokeCredential).toHaveBeenCalledExactlyOnceWith("cred-old");
    expect(mocks.revokeCredential.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.createCodexCredential.mock.invocationCallOrder[0],
    );
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(toast, "warning", 6500);
  });

  it("says when the old sign-in could not be removed after an upload that did not replace it", async () => {
    mocks.createCodexCredential.mockResolvedValue({
      success: true, credentialId: "cred-new", replaced: false, notReplacedReason: "account_unknown",
    });
    mocks.revokeCredential.mockResolvedValue({ success: false, error: "Try again" });
    await reconnectWithAuthJson();
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
      "Credential reconnected, but the old one could not be removed: Try again", "error", 6500,
    );
  });

  it("retires nothing when the controller refuses the reconnect", async () => {
    // The sign-in was removed in another tab, so it is no longer one to replace.
    const refusal = "The connection this sign-in would replace isn't one of your ChatGPT sign-ins.";
    mocks.createCodexCredential.mockImplementation(async () => {
      mocks.listCredentials.mockResolvedValue({ success: true, credentials: [] });
      return { success: false, error: refusal };
    });
    await reconnectWithAuthJson();
    expect(mocks.revokeCredential).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(refusal, "error", 5000);
    // The list shows what is left.
    expect(container.querySelector('[data-testid="credentials-connection-row-cred-old"]')).toBeNull();
  });

  it.each([
    ["Work plan", "Work plan"],
    // Saved before the rules: reconnecting must not be refused for its name.
    ["ann@example.com", "Browser upload"],
    [null, "Browser upload"],
  ])("reconnects auth.json named %j as %j", async (saved, sent) => {
    mocks.listCredentials.mockResolvedValue({ success: true, credentials: [{ ...oldCredential, label: saved }] });
    mocks.createCodexCredential.mockResolvedValue({ success: true, credentialId: "cred-new" });
    mocks.revokeCredential.mockResolvedValue({ success: true });
    await act(async () => { root.render(<CredentialsSettingsCard />); await flush(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="credentials-connection-reconnect-cred-old"]')!.click();
      await flush();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="credentials-reconnect-auth-json-input"]')!;
    const file = { text: vi.fn().mockResolvedValue(JSON.stringify({ tokens: { access_token: "new-token" } })) };
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(mocks.createCodexCredential.mock.lastCall?.[0]).toMatchObject({ label: sent });
  });
});
