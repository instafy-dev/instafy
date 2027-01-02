// @vitest-environment jsdom

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const controller = vi.hoisted(() => ({ fetchStatus: vi.fn(), resolveRequestContext: vi.fn() }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { core: { resolveRequestContext: controller.resolveRequestContext }, runtimes: { fetchStatus: controller.fetchStatus } },
}));
vi.mock("../../../../services/runtimeController/jobs", () => ({ cancelAgentJob: vi.fn() }));

import { useChatBrowserHandoff } from "../useChatBrowserHandoff";
import { usePersonalBrowserBridge } from "../usePersonalBrowserBridge";

type Personal = ReturnType<typeof usePersonalBrowserBridge>;
type Handoff = ReturnType<typeof useChatBrowserHandoff>;
type Options = Omit<Parameters<typeof useChatBrowserHandoff>[0], "personal">;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolveValue, rejectValue) => { resolve = resolveValue; reject = rejectValue; });
  return { promise, resolve, reject };
}

function Harness({ value, resultRef }: { value: Options; resultRef: MutableRefObject<{ personal: Personal; handoff: Handoff } | null> }) {
  const personal = usePersonalBrowserBridge({
    active: value.open, profileUserId: value.userId, projectId: value.projectId,
    conversationBindingKey: value.conversationId,
  });
  resultRef.current = { personal, handoff: useChatBrowserHandoff({ ...value, personal }) };
  return null;
}

describe("Personal handoff with the real React browser bridge", () => {
  let container: HTMLDivElement;
  let root: Root;
  let resultRef: MutableRefObject<{ personal: Personal; handoff: Handoff } | null>;
  let nativeStatus: InstafyDesktopPersonalBrowserStatus;
  let startup: ReturnType<typeof deferred<{ pid: number; runtimeId: string }>>;
  let value: Options;
  let setEnabled: ReturnType<typeof vi.fn<NonNullable<NonNullable<Window["instafyDesktop"]>["personalBrowserSetAgentControlEnabled"]>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    resultRef = { current: null };
    startup = deferred();
    nativeStatus = { supported: true, enabled: true, state: "closed", visible: false, url: "https://example.test/form",
      canGoBack: false, canGoForward: false, agentControlEnabled: false, humanControlReady: true, approvalModes: ["ask", "routine"] };
    controller.resolveRequestContext.mockResolvedValue({
      baseUrl: "https://controller.example.test", accessToken: "inert-test-token", credentialSource: "ambient", generation: 1,
    });
    controller.fetchStatus.mockResolvedValue({ runtimes: [{ runtimeId: "personal-fresh", status: "ready", health: "online" }] });
    setEnabled = vi.fn(async ({ enabled, ownerId }) => {
      expect(ownerId).toBe(nativeStatus.ownerId);
      nativeStatus = { ...nativeStatus, agentControlEnabled: enabled, humanControlReady: !enabled, runtimeId: undefined };
      return nativeStatus;
    });
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      personalBrowserStatus: vi.fn(async () => nativeStatus),
      personalBrowserSetBounds: vi.fn(async () => nativeStatus),
      personalBrowserOpen: vi.fn(async ({ ownerId, projectId }) => (nativeStatus = { ...nativeStatus, ownerId, projectId, state: "ready" })),
      personalBrowserRelease: vi.fn(async ({ ownerId }) => {
        if (nativeStatus.ownerId === ownerId) nativeStatus = { ...nativeStatus, ownerId: undefined, runtimeId: undefined, agentControlEnabled: false, humanControlReady: true };
        return nativeStatus;
      }),
      personalBrowserSetAgentControlEnabled: setEnabled,
      startDesktopRuntime: vi.fn(async () => {
        const result = await startup.promise;
        nativeStatus = { ...nativeStatus, runtimeId: result.runtimeId };
        return result;
      }),
    };
    value = {
      userId: "user-1", projectId: "project-1", conversationId: "conversation-1", transport: "personal",
      open: true, canWrite: true, runtimeId: null, page: null, runs: [], agentHandle: "octo",
      onSubmit: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete window.instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.useRealTimers();
  });

  async function render(next = value) {
    await act(async () => root.render(<Harness value={next} resultRef={resultRef} />));
  }

  async function failFirstResume() {
    await render();
    expect(resultRef.current!.personal.ownerId).toBeTruthy();
    setEnabled.mockRejectedValueOnce(new Error("Native confirmation unavailable"));
    await act(async () => {
      expect(await resultRef.current!.handoff.continuePersonal("Continue", "ask")).toBe(false);
    });
    expect(resultRef.current!.personal.agentPhase).toBe("unavailable");
    expect(resultRef.current!.personal.status?.agentControlEnabled).toBe(false);
    expect(value.onSubmit).not.toHaveBeenCalled();
  }

  async function retry() {
    let pending!: Promise<boolean | Error>;
    let settled = false;
    await act(async () => {
      pending = resultRef.current!.handoff.continuePersonal("Continue", "ask")
        .catch((error: Error) => error).finally(() => { settled = true; });
    });
    return { pending, settled: () => settled };
  }

  it.each([
    // An owner-tier Desktop defaults to routine; an older one to ask.
    { policy: 2, preferred: null, legacy: false, expected: "routine" },
    { policy: undefined, preferred: null, legacy: false, expected: "ask" },
    // An explicit choice is kept on either host.
    { policy: 2, preferred: "ask", legacy: false, expected: "ask" },
    { policy: undefined, preferred: "routine", legacy: false, expected: "routine" },
    // A host without routine always uses ask.
    { policy: undefined, preferred: "routine", legacy: true, expected: "ask" },
  ] as const)("uses $expected approval for preference $preferred (policy $policy, legacy: $legacy) and waits for the exact runtime", async ({ policy, preferred, legacy, expected }) => {
    if (legacy) nativeStatus = { ...nativeStatus, approvalModes: undefined };
    if (policy) nativeStatus = { ...nativeStatus, approvalPolicyVersion: policy };
    await render();
    expect(resultRef.current!.personal.preferredApprovalMode).toBe(policy === 2 ? "routine" : "ask");
    expect(resultRef.current!.personal.approvalModeChoice).toBeNull();
    if (preferred) await act(async () => resultRef.current!.personal.setPreferredApprovalMode(preferred));
    expect(resultRef.current!.personal.approvalModeChoice).toBe(preferred);
    let pending!: Promise<boolean>;
    await act(async () => { pending = resultRef.current!.handoff.startPersonal("Continue comparing the saved items"); });
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: true, approvalMode: expected }));
    expect(setEnabled.mock.calls[0]![0]).not.toHaveProperty("knownHosts");
    expect(value.onSubmit).not.toHaveBeenCalled();
    await act(async () => startup.resolve({ pid: 42, runtimeId: "personal-fresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await pending).toBe(true);
    expect(value.onSubmit).toHaveBeenCalledWith("conversation-1", "Continue comparing the saved items", expect.objectContaining({
      runtimeOverride: expect.objectContaining({ runtimeId: "personal-fresh" }),
      metadata: expect.objectContaining({ browserTransport: "desktop-personal" }),
    }));
    await act(async () => { expect(await resultRef.current!.handoff.startPersonal("Inspect the cart")).toBe(true); });
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(value.onSubmit).toHaveBeenCalledTimes(2);
    await act(async () => { await resultRef.current!.personal.retryAgentControl(); });
    expect(setEnabled).toHaveBeenLastCalledWith({
      enabled: true, ownerId: nativeStatus.ownerId,
      ...(legacy ? {} : { approvalMode: expected }),
    });
  });

  it.each([
    // Only an owner-tier Desktop gets routine, and the card's hosts, by itself.
    { policy: 2, preferred: null, expected: "routine", hosts: ["app.example.test", "docs.example.test"] },
    { policy: 2, preferred: "ask", expected: "ask", hosts: null },
    // An older Desktop's routine submits forms: an automatic start never asks for it.
    { policy: undefined, preferred: "routine", expected: "ask", hosts: null },
    { policy: undefined, preferred: null, expected: "ask", hosts: null },
  ] as const)("an automatic start asks for $expected (policy $policy, preference $preferred)", async ({ policy, preferred, expected, hosts }) => {
    if (policy) nativeStatus = { ...nativeStatus, approvalPolicyVersion: policy };
    await render();
    if (preferred) await act(async () => resultRef.current!.personal.setPreferredApprovalMode(preferred));
    await act(async () => {
      void resultRef.current!.handoff.startPersonal("Continue this browser task.\n\nOpen https://app.example.test and https://docs.example.test", {
        display: "Octo opened Instafy's browser for app.example.test",
        metadata: { browserRequestOf: "job:job-1", browserAutoStarted: true },
        knownHosts: ["app.example.test", "docs.example.test"],
      }).catch(() => null);
    });
    expect(setEnabled).toHaveBeenCalledTimes(1);
    const call = setEnabled.mock.calls[0]![0];
    expect(call).toMatchObject({ enabled: true, approvalMode: expected });
    if (hosts) expect(call.knownHosts).toEqual(hosts);
    else expect(call).not.toHaveProperty("knownHosts");
  });

  async function redirectAfterSignIn() {
    let listener: ((status: InstafyDesktopPersonalBrowserStatus) => void) | null = null;
    window.instafyDesktop = { ...window.instafyDesktop!, onPersonalBrowserStatus: (next) => {
      listener = next;
      return () => { listener = null; };
    } };
    const emit = async (overrides: Partial<InstafyDesktopPersonalBrowserStatus>) => {
      nativeStatus = { ...nativeStatus, ...overrides };
      await act(async () => listener?.(nativeStatus));
    };
    await render();
    expect(resultRef.current!.personal.ownerId).toBeTruthy();
    await emit({ humanInputRequest: {
      version: 1, handoffId: "handoff-1", origin: "https://example.test",
      createdAtMs: 1000, expiresAtMs: 601_000, fields: [{ label: "Highlighted field 1" }],
    } });
    // The sign-in redirect: Desktop clears the request but keeps the handoff.
    await emit({ url: "https://example.test/form", humanInputRequest: undefined });
    expect(resultRef.current!.personal.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });
    await expect(resultRef.current!.handoff.startPersonal("Start another task")).rejects.toThrow("Finish the current manual step");
    expect(setEnabled).not.toHaveBeenCalled();
  }

  it.each([false, true])("checks the sign-in on the live worker before dispatch (still clear: %s)", async clear => {
    const confirm = vi.fn().mockResolvedValue(clear);
    window.instafyDesktop!.personalBrowserConfirmSignIn = confirm;
    await redirectAfterSignIn();
    let pending!: Promise<boolean | Error>;
    await act(async () => {
      pending = resultRef.current!.handoff.continuePersonal("Continue", "ask", {
        guide: { afterSignIn: "handoff-1" }, assertGuideCurrent: vi.fn(),
      }).catch((e: Error) => e);
    });
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => startup.resolve({ pid: 42, runtimeId: "personal-fresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      ownerId: nativeStatus.ownerId, runtimeId: "personal-fresh", handoffId: "handoff-1",
    });
    if (clear) {
      expect(await pending).toBe(true);
      expect(value.onSubmit).toHaveBeenCalledOnce();
    } else {
      expect(await pending).toBeInstanceOf(Error);
      expect(value.onSubmit).not.toHaveBeenCalled();
      expect(setEnabled).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
    }
  });

  it("keeps the original private task restricted through the sign-in redirect and dispatch", async () => {
    value.browserPrivacy = "private";
    value.recentMessages = [{ id: "p", timestamp: 1, role: "user", content: "Opened the browser", metadata: {
      prompt_metadata: { browserTransport: "desktop-personal", browserPersonalOnly: true },
    } }];
    await redirectAfterSignIn();
    let pending!: Promise<boolean>;
    await act(async () => { pending = resultRef.current!.handoff.continuePersonalRun("Continue", "ask"); });
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith({
      enabled: true, ownerId: nativeStatus.ownerId, approvalMode: "ask", handoffId: "handoff-1",
    });
    expect(resultRef.current!.personal.pendingHandoff).toBeNull();
    await act(async () => startup.resolve({ pid: 42, runtimeId: "personal-fresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await pending).toBe(true);
    // The chat shows the button's own words; the turn gets the whole prompt.
    expect(value.onSubmit).toHaveBeenCalledExactlyOnceWith("conversation-1", "Let Octo continue", expect.objectContaining({
      dispatchInput: "Continue",
      metadata: expect.objectContaining({ browserPersonalOnly: true }),
    }));
    const dispatch = vi.mocked(value.onSubmit).mock.calls[0]![2]!;
    expect(dispatch.assertDispatchCurrent!).not.toThrow();
    await render({ ...value, browserPrivacy: "sharing" });
    expect(dispatch.assertDispatchCurrent!).toThrow("Stop sharing");
  });

  it("keeps refusing a card press after Let Octo continue failed before Desktop took the handoff", async () => {
    let listener: ((status: InstafyDesktopPersonalBrowserStatus) => void) | null = null;
    window.instafyDesktop = { ...window.instafyDesktop!, onPersonalBrowserStatus: (next) => {
      listener = next;
      return () => { listener = null; };
    } };
    const emit = async (overrides: Partial<InstafyDesktopPersonalBrowserStatus>) => {
      nativeStatus = { ...nativeStatus, ...overrides };
      await act(async () => listener?.(nativeStatus));
    };
    await render();
    await emit({ humanInputRequest: {
      version: 1, handoffId: "handoff-1", origin: "https://example.test",
      createdAtMs: 1000, expiresAtMs: 601_000, fields: [{ label: "Highlighted field 1" }],
    } });
    // The sign-in redirect failed to load: the request is gone and Desktop is not ready.
    await emit({ url: "https://example.test/callback", humanInputRequest: undefined, state: "error", humanControlReady: false });
    setEnabled.mockRejectedValueOnce(new Error("Personal Browser must be ready before agent control is enabled."));
    await act(async () => {
      expect(await resultRef.current!.handoff.continuePersonal("Continue", "ask")).toBe(false);
    });
    expect(setEnabled).toHaveBeenLastCalledWith(expect.objectContaining({ handoffId: "handoff-1" }));
    expect(resultRef.current!.personal.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    // The page is ready again after a reload; a new card is still refused.
    await emit({ state: "ready", humanControlReady: true });
    await expect(resultRef.current!.handoff.startPersonal("Start another task")).rejects.toThrow("Finish the current manual step");
    expect(setEnabled).toHaveBeenCalledTimes(1);
  });

  it("retries Done after a native failure without reading the pre-Resume unavailable phase as a new failure", async () => {
    await failFirstResume();
    const attempt = await retry();
    // Both production hooks are mounted: native Resume queues the bridge's
    // React state reset, but its promise resolves before that render commits.
    expect(attempt.settled()).toBe(false);
    expect(resultRef.current!.personal.agentPhase).toBe("starting");
    expect(value.onSubmit).not.toHaveBeenCalled();
    await act(async () => startup.resolve({ pid: 42, runtimeId: "personal-fresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await attempt.pending).toBe(true);
    expect(value.onSubmit).toHaveBeenCalledExactlyOnceWith("conversation-1", "Continue", expect.objectContaining({
      requireDispatch: true, runtimeOverride: expect.objectContaining({ runtimeId: "personal-fresh", preferRuntime: false }),
      metadata: expect.objectContaining({ browserTransport: "desktop-personal" }),
    }));
    expect(setEnabled.mock.calls.map(([call]) => call.enabled)).toEqual([true, true]);
  });

  it("still rejects a new startup failure after the prior error has cleared", async () => {
    await failFirstResume();
    const attempt = await retry();
    expect(attempt.settled()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await act(async () => startup.reject(new Error("Fresh runtime failed")));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await attempt.pending).toMatchObject({ message: expect.stringContaining("not ready") });
    expect(value.onSubmit).not.toHaveBeenCalled();
  });

  it("bounds a retry that never becomes ready without dispatch or fallback", async () => {
    await failFirstResume();
    const attempt = await retry();
    expect(attempt.settled()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_900); });
    expect(attempt.settled()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await attempt.pending).toMatchObject({ message: expect.stringContaining("not ready") });
    expect(value.onSubmit).not.toHaveBeenCalled();
  });

  it.each(["conversation", "permission", "page"])("rejects a %s change while the retry's runtime is starting", async (change) => {
    await failFirstResume();
    const attempt = await retry();
    expect(attempt.settled()).toBe(false);
    if (change === "conversation") await render({ ...value, conversationId: "conversation-2" });
    if (change === "permission") await render({ ...value, canWrite: false });
    if (change === "page") {
      nativeStatus = { ...nativeStatus, url: "https://example.test/other-form" };
      await act(async () => startup.resolve({ pid: 42, runtimeId: "personal-fresh" }));
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(await attempt.pending).toMatchObject({ message: expect.stringContaining("browser or conversation changed") });
    expect(value.onSubmit).not.toHaveBeenCalled();
    expect(setEnabled.mock.calls.map(([call]) => call.enabled)).toEqual([true, true]);
  });
});
