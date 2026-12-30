// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyManagedAiDispatch } from "../../../../conversations/managedAiAllowanceRefresh";
import { useChatCredentialGate } from "../useChatCredentialGate";
import type { ManagedAiInSpace } from "../useProjectAiPolicy";

const access = vi.hoisted(() => ({ value: true as ManagedAiInSpace, refetch: vi.fn() }));
vi.mock("../useProjectAiPolicy", async importOriginal => ({
  ...await importOriginal<typeof import("../useProjectAiPolicy")>(),
  useProjectAiPolicy: () => ({ managedAiInSpace: access.value, refetch: access.refetch }),
}));

const controllerMocks = vi.hoisted(() => ({
  getRequirements: vi.fn(),
  list: vi.fn(),
  setDefault: vi.fn(),
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerBaseUrl: "http://controller.test",
  runtimeControllerEnabled: true,
  controllerClient: {
    credentials: controllerMocks,
  },
}));

type HookOptions = Parameters<typeof useChatCredentialGate>[0];
type HookResult = ReturnType<typeof useChatCredentialGate>;

const managedAi = {
  enabled: true,
  available: true,
  label: "Instafy AI",
  creditBurnAmount: 1,
  dailyPromptLimit: 20,
  dailyPromptsUsed: 0,
  remainingPrompts: 20,
};

function baseOptions(overrides: Partial<HookOptions> = {}): HookOptions {
  return {
    activeProjectId: "project-a",
    aiConnectWizardStorageKey: null,
    currentUserId: "user-1",
    hasUser: true,
    inputRequiresAi: false,
    pinAiOnboardingToBottom: () => undefined,
    refreshAvailableAgents: () => undefined,
    runtimeControllerEnabled: true,
    showStatus: () => undefined,
    ...overrides,
  };
}

let captured: HookResult | null = null;

function Harness({ options }: { options: HookOptions }) {
  captured = useChatCredentialGate(options);
  return null;
}

function resolvedRequirements() {
  controllerMocks.getRequirements.mockResolvedValue({
    success: true,
    requiresUserCredentials: true,
    proxyBackend: "openai",
    hasDefaultCredential: false,
    managedAi,
    error: null,
  });
  controllerMocks.list.mockResolvedValue({ success: true, credentials: [] });
}

function pendingRequirements() {
  controllerMocks.getRequirements.mockReturnValue(new Promise(() => undefined));
  controllerMocks.list.mockReturnValue(new Promise(() => undefined));
}

describe("useChatCredentialGate cache seeding across spaces", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    window.localStorage.clear();
    captured = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    access.value = true;
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function remount(options: HookOptions) {
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness options={options} />));
  }

  it("keeps the first-login capability from the current controller for chat setup", async () => {
    resolvedRequirements();
    controllerMocks.getRequirements.mockResolvedValue({
      success: true, requiresUserCredentials: false, proxyBackend: "openai",
      hasDefaultCredential: false, canDefaultFirstChatGpt: true, managedAi, error: null,
    });
    await act(async () => root.render(<Harness options={baseOptions()} />));
    expect(captured?.credentialRequirements.canDefaultFirstChatGpt).toBe(true);
    access.value = false;
    await act(async () => root.render(<Harness options={baseOptions()} />));
    expect(captured?.credentialRequirements.managedAi).toBeNull();
    expect(captured?.offerFirstChatGptDefault).toBe(true);
  });

  it("applies space policy after reading the shared account cache", async () => {
    const options = baseOptions({ currentUserId: "member", inputRequiresAi: true });
    resolvedRequirements();
    controllerMocks.getRequirements.mockResolvedValue({
      success: true, requiresUserCredentials: false, hasDefaultCredential: false, managedAi,
    });
    await act(async () => root.render(<Harness options={options} />));
    expect(captured?.credentialsReady).toBe(true);
    for (const state of ["checking", "unavailable", false] as const) {
      access.value = state;
      await act(async () => root.render(<Harness options={{ ...options, activeProjectId: "private" }} />));
      expect(captured?.credentialsReady).toBe(false);
      expect(captured?.credentialRequirements.managedAi).toBeNull();
    }
    expect(captured?.credentialGateState).toBe("missing");
    expect(captured?.credentialGateDetail).toContain("off for this space");
    expect(captured?.heldMessageRetry.waitReason).toContain("personal AI");
    pendingRequirements();
    access.value = true;
    await remount({ ...options, activeProjectId: "another" });
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.credentialRequirements.managedAi?.available).toBe(true);
  });

  it("only offers personal retries after confirming the inventory and the current account", async () => {
    access.value = false;
    const options = baseOptions({ currentUserId: "personal-retry" });
    resolvedRequirements();
    controllerMocks.list.mockResolvedValue({ success: true, credentials: [{ id: "mine", kind: "codex_auth_json" }] });
    await act(async () => root.render(<Harness options={options} />));
    expect(captured?.heldMessageRetry.waitReason).toContain("personal AI");
    expect(captured?.heldMessageRetry.canUseAgentConnection).toBe(true);
    pendingRequirements();
    await remount(options);
    expect(captured?.heldMessageRetry.canUseAgentConnection).toBeFalsy();
  });

  it.each([false, "checking", "unavailable"] as const)("keeps personal access with space policy %s", async state => {
    access.value = state;
    resolvedRequirements();
    controllerMocks.getRequirements.mockResolvedValue({
      success: true, requiresUserCredentials: false, hasDefaultCredential: true, managedAi,
    });
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "owner", inputRequiresAi: true })} />));
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.heldMessageRetry.waitReason).toBeNull();
    expect(captured?.credentialRequirements.managedAi).toBeNull();
  });

  it("opens a new space on the same user's resolved answer instead of a cold check", async () => {
    resolvedRequirements();
    await act(async () => root.render(<Harness options={baseOptions()} />));
    expect(captured?.credentialRequirements.requiresUserCredentials).toBe(true);
    expect(captured?.credentialRequirements.managedAi?.label).toBe("Instafy AI");
    expect(captured?.credentialInventoryStatus).toBe("missing");

    pendingRequirements();
    await remount(baseOptions({ activeProjectId: "project-b" }));

    // Nothing has resolved for project-b; the seed carries the user's answer
    // so the getting-started card goes straight to its choice, and the
    // confirming list fetch runs silently instead of flipping to "loading".
    expect(controllerMocks.list).toHaveBeenCalled();
    expect(captured?.credentialRequirements.requiresUserCredentials).toBe(true);
    expect(captured?.credentialRequirements.managedAi?.label).toBe("Instafy AI");
    expect(captured?.credentialInventoryStatus).toBe("missing");
  });

  it("does not seed another user from that cache", async () => {
    pendingRequirements();
    await act(async () => {
      root.render(<Harness options={baseOptions({ currentUserId: "user-2", activeProjectId: "project-b" })} />);
    });
    expect(captured?.credentialRequirements.requiresUserCredentials).toBeNull();
    expect(captured?.credentialInventoryStatus).toBe("loading");
  });

  const TTL_MS = 5 * 60_000;

  it("keeps a seed on its source clock so it cannot outlive the TTL through later spaces", async () => {
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      resolvedRequirements();
      await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "user-3" })} />));
      expect(captured?.credentialInventoryStatus).toBe("missing");

      // Just inside the TTL the answer still seeds a new space, but it must
      // not be re-recorded under that space with a fresh clock.
      now.mockReturnValue(start + TTL_MS - 1_000);
      pendingRequirements();
      await remount(baseOptions({ currentUserId: "user-3", activeProjectId: "project-b" }));
      expect(captured?.credentialRequirements.requiresUserCredentials).toBe(true);
      expect(captured?.credentialInventoryStatus).toBe("missing");

      // Two seconds later the only live answer is older than the TTL.
      now.mockReturnValue(start + TTL_MS + 1_000);
      await remount(baseOptions({ currentUserId: "user-3", activeProjectId: "project-c" }));
      expect(captured?.credentialRequirements.requiresUserCredentials).toBeNull();
      expect(captured?.credentialInventoryStatus).toBe("loading");
    } finally {
      now.mockRestore();
    }
  });

  it("never records the previous space's answer under the next space's key", async () => {
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      resolvedRequirements();
      await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "user-4" })} />));
      expect(captured?.credentialInventoryStatus).toBe("missing");

      // A space switch reaches the mounted hook one commit before the tab
      // strip tears the chat down, so the key changes in place while the
      // state still belongs to project-a.
      now.mockReturnValue(start + TTL_MS - 1_000);
      pendingRequirements();
      await act(async () => {
        root.render(
          <Harness options={baseOptions({ currentUserId: "user-4", activeProjectId: "project-b" })} />,
        );
      });
      expect(captured?.credentialRequirements.requiresUserCredentials).toBe(true);

      now.mockReturnValue(start + TTL_MS + 1_000);
      await remount(baseOptions({ currentUserId: "user-4", activeProjectId: "project-c" }));
      expect(captured?.credentialRequirements.requiresUserCredentials).toBeNull();
      expect(captured?.credentialInventoryStatus).toBe("loading");
    } finally {
      now.mockRestore();
    }
  });

  it("still refreshes the clock when this space resolves the answer live", async () => {
    const start = 1_700_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      resolvedRequirements();
      await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "user-5" })} />));
      expect(captured?.credentialInventoryStatus).toBe("missing");

      // project-b resolves live just inside the TTL, which is a real answer.
      now.mockReturnValue(start + TTL_MS - 1_000);
      await remount(baseOptions({ currentUserId: "user-5", activeProjectId: "project-b" }));
      expect(captured?.credentialInventoryStatus).toBe("missing");

      now.mockReturnValue(start + TTL_MS + 1_000);
      pendingRequirements();
      await remount(baseOptions({ currentUserId: "user-5", activeProjectId: "project-c" }));
      expect(captured?.credentialRequirements.requiresUserCredentials).toBe(true);
      expect(captured?.credentialInventoryStatus).toBe("missing");
    } finally {
      now.mockRestore();
    }
  });
});

describe("useChatCredentialGate once today's hosted AI messages are used up", () => {
  let container: HTMLDivElement;
  let root: Root;
  const start = Date.parse("2026-10-26T09:00:00Z");

  function usedUpRequirements(nextAvailableAt: string) {
    return {
      success: true,
      requiresUserCredentials: true,
      proxyBackend: "openai",
      hasDefaultCredential: false,
      managedAi: {
        ...managedAi,
        available: false,
        dailyPromptsUsed: 20,
        remainingPrompts: 0,
        nextAvailableAt,
      },
      error: null,
    };
  }

  const availableAgain = {
    success: true,
    requiresUserCredentials: false,
    proxyBackend: "openai",
    hasDefaultCredential: false,
    managedAi: { ...managedAi, dailyPromptsUsed: 19, remainingPrompts: 1 },
    error: null,
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    window.localStorage.clear();
    captured = null;
    controllerMocks.list.mockResolvedValue({ success: true, credentials: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("ignores an earlier account's slow answer and checks again on return", async () => {
    let finish!: (value: typeof availableAgain) => void;
    const initial = new Promise<typeof availableAgain>(done => { finish = done; });
    const first = baseOptions({ currentUserId: "user-previous", inputRequiresAi: true });
    const second = { ...first, currentUserId: "user-current" };
    controllerMocks.getRequirements.mockReturnValueOnce(initial)
      .mockResolvedValueOnce(usedUpRequirements(new Date(start + 60_000).toISOString()))
      .mockResolvedValue(availableAgain);
    await act(async () => root.render(<Harness options={first} />));
    await act(async () => root.render(<Harness options={second} />));
    await act(async () => finish(availableAgain));
    expect(captured?.credentialGateState).toBe("missing");
    expect(captured?.credentialRequirements.managedAi?.remainingPrompts).toBe(0);
    expect(captured?.managedAiAllowanceUsedUp).toBe(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.credentialRequirements.managedAi?.remainingPrompts).toBe(1);
    expect(captured?.managedAiAllowanceUsedUp).toBe(false);
  });

  it("waits for the live allowance before offering to send a held message", async () => {
    const options = baseOptions({ currentUserId: "user-queued" });
    controllerMocks.getRequirements.mockResolvedValue(availableAgain);
    await act(async () => root.render(<Harness options={options} />));
    expect(captured?.heldMessageRetry.waitReason).toBeNull();

    // A cached positive count can paint the new chat, but cannot unlock a retry.
    let finish!: (value: ReturnType<typeof usedUpRequirements>) => void;
    controllerMocks.getRequirements.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<Harness options={{ ...options, activeProjectId: "next" }} />));
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.heldMessageRetry.waitReason).toContain("Checking");
    const next = new Date(start + 60_000);
    await act(async () => finish(usedUpRequirements(next.toISOString())));
    expect(captured?.heldMessageRetry.waitReason).toContain(next.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
    expect(captured?.heldMessageRetry.waitReason).not.toContain("Send now");
    await advance(63_000);
    expect(captured?.heldMessageRetry.waitReason).toBeNull();
  });

  it.each([null, 0])("does not promise a retry on an inconsistent available count of %s", async remainingPrompts => {
    controllerMocks.getRequirements.mockResolvedValue({
      ...availableAgain, managedAi: { ...availableAgain.managedAi, remainingPrompts },
    });
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "user-unknown" })} />));
    expect(captured?.heldMessageRetry.checkAgain).toBeTypeOf("function");
  });

  it("does not hold a personal connection's queue for an exhausted managed allowance", async () => {
    controllerMocks.getRequirements.mockResolvedValue({
      ...usedUpRequirements(new Date(start + 60_000).toISOString()), hasDefaultCredential: true, requiresUserCredentials: false,
    });
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "personal" })} />));
    expect(captured?.credentialRequirements.managedAi?.remainingPrompts).toBe(0);
    expect(captured?.managedAiAllowanceUsedUp).toBe(false);
    expect(captured?.heldMessageRetry.waitReason).toBeNull();
  });

  it("recovers from a failed refresh when the tab becomes visible again", async () => {
    controllerMocks.getRequirements.mockResolvedValueOnce(availableAgain)
      .mockRejectedValueOnce(new Error("Service unavailable"))
      .mockResolvedValue(usedUpRequirements(new Date(start + 60_000).toISOString()));
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: "user-returning" })} />));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(captured?.credentialRequirements.error).toBe("Service unavailable");
    expect(captured?.heldMessageRetry.checkAgain).toBeTypeOf("function");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(captured?.credentialRequirements.managedAi?.remainingPrompts).toBe(0);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(3);
  });

  it("keeps the send refusal visible if the next-available lookup fails", async () => {
    const user = "user-refused";
    controllerMocks.getRequirements.mockResolvedValueOnce(availableAgain)
      .mockRejectedValueOnce(new Error("Service unavailable"))
      .mockResolvedValue(availableAgain);
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: user, inputRequiresAi: true })} />));
    await act(async () => notifyManagedAiDispatch(user, "refused"));
    expect(captured?.credentialGateStateForBubble).toBe("missing");
    expect(captured?.credentialRequirements.managedAi).toMatchObject({ remainingPrompts: 0, available: false });
    expect(captured?.credentialRequirements.managedAi?.nextAvailableAt).toBeFalsy();
    expect(captured?.heldMessageRetry.waitReason).toContain("No Instafy AI prompts left");
    await act(async () => captured?.heldMessageRetry.checkAgain?.());
    expect(captured?.heldMessageRetry.waitReason).toBeNull();
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.credentialGateStateForBubble).toBeNull();
  });

  it("rechecks the sender's allowance after a run and prioritizes a refusal over a slow earlier count", async () => {
    const user = "user-sending";
    const next = new Date(start + 60_000).toISOString();
    let finish!: (value: typeof availableAgain) => void;
    const pending = new Promise<typeof availableAgain>(done => { finish = done; });
    controllerMocks.getRequirements.mockResolvedValueOnce(availableAgain)
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(usedUpRequirements(next))
      .mockResolvedValue(availableAgain);
    await act(async () => root.render(<Harness options={baseOptions({ currentUserId: user, inputRequiresAi: true })} />));
    await act(async () => notifyManagedAiDispatch("someone-else", "refused"));
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);
    await act(async () => notifyManagedAiDispatch(user, "started"));
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(2);
    await act(async () => notifyManagedAiDispatch(user, "refused"));
    await act(async () => finish(availableAgain));
    expect(captured?.credentialGateState).toBe("missing");
    expect(captured?.credentialRequirements.managedAi).toMatchObject({ remainingPrompts: 0, nextAvailableAt: next });
    await advance(63_000);
    expect(captured?.credentialsReady).toBe(true);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(4);
  });

  it("asks again when the stated time arrives and lifts the gate", async () => {
    controllerMocks.getRequirements
      .mockResolvedValueOnce(usedUpRequirements(new Date(start + 10 * 60_000).toISOString()))
      .mockResolvedValue(availableAgain);
    await act(async () => {
      root.render(
        <Harness options={baseOptions({ currentUserId: "user-allowance-1", inputRequiresAi: true })} />,
      );
    });
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);
    expect(captured?.credentialGateState).toBe("missing");

    // Nothing re-asks before the time the gate names.
    await advance(10 * 60_000 - 1_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);
    expect(captured?.credentialGateState).toBe("missing");

    await advance(4_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(2);
    expect(captured?.credentialsReady).toBe(true);
    expect(captured?.credentialGateState).toBeNull();
  });

  it("keeps asking while the controller still reports a time that has passed", async () => {
    // A browser clock ahead of the controller's: the stated time looks past.
    const stale = usedUpRequirements(new Date(start - 30_000).toISOString());
    controllerMocks.getRequirements
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(stale)
      .mockResolvedValue(availableAgain);
    await act(async () => {
      root.render(
        <Harness options={baseOptions({ currentUserId: "user-allowance-2", inputRequiresAi: true })} />,
      );
    });
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);

    await advance(59_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);
    await advance(2_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(2);
    expect(captured?.credentialGateState).toBe("missing");

    await advance(60_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(3);
    expect(captured?.credentialGateState).toBeNull();

    // Once hosted AI answers again nothing more is scheduled.
    await advance(10 * 60_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(3);
  });

  it("schedules nothing when the person already has their own AI", async () => {
    controllerMocks.getRequirements.mockResolvedValue(
      usedUpRequirements(new Date(start + 10 * 60_000).toISOString()),
    );
    controllerMocks.list.mockResolvedValue({
      success: true,
      credentials: [
        {
          id: "cred-own",
          kind: "codex_auth_json",
          label: "Codex",
          isDefault: true,
          revokedAt: null,
        },
      ],
    });
    await act(async () => {
      root.render(
        <Harness options={baseOptions({ currentUserId: "user-allowance-3", inputRequiresAi: true })} />,
      );
    });
    expect(captured?.credentialsReady).toBe(true);

    await advance(20 * 60_000);
    expect(controllerMocks.getRequirements).toHaveBeenCalledTimes(1);
  });
});
