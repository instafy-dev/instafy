// @vitest-environment jsdom

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const controllerMocks = vi.hoisted(() => ({
  fetchStatus: vi.fn(),
  resolveRequestContext: vi.fn(),
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    core: { resolveRequestContext: controllerMocks.resolveRequestContext },
    runtimes: { fetchStatus: controllerMocks.fetchStatus },
  },
}));

vi.mock("../../../../services/runtimeController/core", () => ({
  controllerBaseUrl: "https://controller.example.test",
}));

import {
  personalBrowserKnownHosts,
  resolvePersonalBrowserApprovalMode,
  usePersonalBrowserBridge,
} from "../usePersonalBrowserBridge";

type HookResult = ReturnType<typeof usePersonalBrowserBridge>;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function personalBrowserStatus(
  overrides: Partial<InstafyDesktopPersonalBrowserStatus> = {},
): InstafyDesktopPersonalBrowserStatus {
  return {
    supported: true,
    enabled: true,
    state: "closed",
    visible: false,
    url: "about:blank",
    canGoBack: false,
    canGoForward: false,
    agentControlEnabled: false,
    ...overrides,
  };
}

function controllerRequestContext(
  accessToken: string | null = "controller-token",
  credentialSource: "ambient" | "fixed" | null = accessToken ? "ambient" : null,
) {
  return {
    baseUrl: "https://controller.example.test",
    accessToken,
    credentialSource,
    generation: 1,
  };
}

function Harness({
  active = true,
  profileUserId = "user-1",
  projectId = "project-1",
  conversationBindingKey,
  resultRef,
}: {
  active?: boolean;
  profileUserId?: string | null;
  projectId?: string | null;
  conversationBindingKey?: string | null;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = usePersonalBrowserBridge({ active, profileUserId, projectId, conversationBindingKey });
  return null;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) {
      return;
    }
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
  expect(predicate()).toBe(true);
}

describe("Personal Browser approval policy", () => {
  const legacy = { approvalModes: undefined };
  const older = { approvalModes: ["ask", "routine"] as Array<"ask" | "routine"> };
  const ownerTier = { ...older, approvalPolicyVersion: 2 };

  it.each([
    // Nothing chosen: the default follows the Desktop.
    { status: ownerTier, choice: null, automatic: false, expected: "routine" },
    { status: older, choice: null, automatic: false, expected: "ask" },
    { status: legacy, choice: null, automatic: false, expected: "ask" },
    // A choice is kept for a press, Resume, Retry and Let Octo continue.
    { status: older, choice: "routine", automatic: false, expected: "routine" },
    { status: ownerTier, choice: "ask", automatic: false, expected: "ask" },
    { status: legacy, choice: "routine", automatic: false, expected: "ask" },
    // Studio's own start: routine only from the owner tier, never over Ask.
    { status: ownerTier, choice: null, automatic: true, expected: "routine" },
    { status: ownerTier, choice: "routine", automatic: true, expected: "routine" },
    { status: ownerTier, choice: "ask", automatic: true, expected: "ask" },
    { status: older, choice: "routine", automatic: true, expected: "ask" },
    { status: older, choice: null, automatic: true, expected: "ask" },
    { status: { ...ownerTier, approvalPolicyVersion: 1 }, choice: "routine", automatic: true, expected: "ask" },
    { status: null, choice: "routine", automatic: true, expected: "ask" },
  ] as const)("resolves $expected for %j", ({ status, choice, automatic, expected }) => {
    expect(resolvePersonalBrowserApprovalMode({ status, choice, automatic })).toBe(expected);
  });

  it("gives the card's hosts only to an owner-tier Desktop in routine", () => {
    const hosts = ["App.Example.test.", "docs.example.test", "app.example.test", "bad host", "-x.test", "a.test", "b.test"];
    expect(personalBrowserKnownHosts(ownerTier, "routine", hosts)).toEqual(["app.example.test", "docs.example.test", "a.test"]);
    expect(personalBrowserKnownHosts(ownerTier, "ask", hosts)).toEqual([]);
    expect(personalBrowserKnownHosts(older, "routine", hosts)).toEqual([]);
    expect(personalBrowserKnownHosts(legacy, "routine", hosts)).toEqual([]);
    expect(personalBrowserKnownHosts(ownerTier, "routine", null)).toEqual([]);
    expect(personalBrowserKnownHosts(ownerTier, "routine", ["127.0.0.1"])).toEqual(["127.0.0.1"]);
  });
});

describe("usePersonalBrowserBridge lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;
  let mounted: boolean;
  let statusListener: ((status: InstafyDesktopPersonalBrowserStatus) => void) | null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mounted = true;
    statusListener = null;
    controllerMocks.fetchStatus.mockReset();
    controllerMocks.resolveRequestContext.mockReset();
    controllerMocks.resolveRequestContext.mockResolvedValue(controllerRequestContext());
  });

  afterEach(async () => {
    if (mounted) {
      await act(async () => root.unmount());
    }
    container.remove();
    delete window.instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.restoreAllMocks();
  });

  it("releases a ready owner on unmount and reclaims the same browser state on remount", async () => {
    let current = personalBrowserStatus();
    const owners: string[] = [];
    const close = vi.fn(async () => personalBrowserStatus());
    const release = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      if (current.ownerId === ownerId) {
        current = personalBrowserStatus({
          state: "ready",
          projectId: "project-1",
          url: "https://example.test/kept",
        });
      }
      return current;
    });
    const open = vi.fn(async (options: { ownerId: string }) => {
      owners.push(options.ownerId);
      current = personalBrowserStatus({
        state: "ready",
        ownerId: options.ownerId,
        projectId: "project-1",
        url: "https://example.test/kept",
      });
      return current;
    });
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: close,
      personalBrowserOpen: open,
      personalBrowserRelease: release,
      personalBrowserSetBounds: vi.fn(async () => current),
      personalBrowserStatus: vi.fn(async () => current),
    };
    const firstResultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={firstResultRef} />);
    });
    await waitUntil(() => firstResultRef.current?.status?.state === "ready");
    const firstOwnerId = owners[0];
    current = { ...current, humanInputRequest: { version: 1, handoffId: "old-owner-handoff", origin: "https://example.test", createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, fields: [{ label: "Highlighted field 1" }] } };
    await act(async () => statusListener?.(current));
    expect(firstResultRef.current?.status?.humanInputRequest?.handoffId).toBe("old-owner-handoff");
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        controllerUrl: "https://controller.example.test",
        controllerAccessToken: "controller-token",
        profileUserId: "user-1",
      }),
    );

    await act(async () => root.unmount());
    mounted = false;
    await waitUntil(() => release.mock.calls.length === 1);
    expect(release).toHaveBeenCalledWith({ ownerId: firstOwnerId });
    expect(close).not.toHaveBeenCalled();

    root = createRoot(container);
    mounted = true;
    const replacementResultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness resultRef={replacementResultRef} />);
    });
    await waitUntil(() => open.mock.calls.length === 2);
    expect(owners[1]).not.toBe(firstOwnerId);
    expect(replacementResultRef.current?.status?.url).toBe("https://example.test/kept");
    expect(replacementResultRef.current?.status?.humanInputRequest).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
  });

  it("rotates only the control lease on an in-place conversation switch and rejects old async completion", async () => {
    let current = personalBrowserStatus();
    const delayedResume = deferred<InstafyDesktopPersonalBrowserStatus>();
    const open = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      current = personalBrowserStatus({ state: "ready", ownerId, projectId: "project-1", url: "https://example.test/kept", humanControlReady: true });
      return current;
    });
    const release = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      if (current.ownerId === ownerId) current = { ...current, ownerId: undefined, agentControlEnabled: false, humanControlReady: true, humanInputRequest: undefined };
      return current;
    });
    const close = vi.fn(async () => personalBrowserStatus());
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => { statusListener = listener; return () => { statusListener = null; }; }),
      personalBrowserOpen: open, personalBrowserRelease: release, personalBrowserClose: close,
      personalBrowserSetAgentControlEnabled: vi.fn(() => delayedResume.promise),
      personalBrowserSetBounds: vi.fn(async () => current), personalBrowserStatus: vi.fn(async () => current),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness conversationBindingKey="conversation-a" resultRef={resultRef} />));
    await waitUntil(() => Boolean(resultRef.current?.ownerId));
    const oldOwner = resultRef.current!.ownerId!;
    current = { ...current, humanInputRequest: { version: 1, handoffId: "conversation-a-handoff", origin: "https://example.test", createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, fields: [{ label: "Highlighted field 1" }] } };
    await act(async () => statusListener?.(current));
    const staleResult = { ...current, agentControlEnabled: true, humanControlReady: false };
    let resume!: Promise<InstafyDesktopPersonalBrowserStatus | null>;
    await act(async () => { resume = resultRef.current!.setAgentControlEnabled(true); });
    await act(async () => root.render(<Harness conversationBindingKey="conversation-b" resultRef={resultRef} />));
    await waitUntil(() => Boolean(resultRef.current?.ownerId) && resultRef.current?.ownerId !== oldOwner);
    expect(release).toHaveBeenCalledExactlyOnceWith({ ownerId: oldOwner });
    expect(close).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(2);
    expect(resultRef.current?.status?.url).toBe("https://example.test/kept");
    expect(resultRef.current?.status?.humanInputRequest).toBeUndefined();
    const newOwner = resultRef.current!.ownerId;
    await act(async () => delayedResume.resolve(staleResult));
    expect(await resume).toBeNull();
    expect(resultRef.current?.ownerId).toBe(newOwner);
    expect(resultRef.current?.status?.agentControlEnabled).toBe(false);
    expect(resultRef.current?.status?.humanInputRequest).toBeUndefined();
  });

  it("releases rather than destroys the profile when an explicit conversation binding becomes null", async () => {
    let current = personalBrowserStatus();
    const open = vi.fn(async ({ ownerId }: { ownerId: string }) => (current = personalBrowserStatus({ state: "ready", ownerId, projectId: "project-1", url: "https://example.test/kept" })));
    const release = vi.fn(async () => (current = { ...current, ownerId: undefined, agentControlEnabled: false, humanInputRequest: undefined }));
    const close = vi.fn(async () => personalBrowserStatus());
    window.instafyDesktop = { notify: vi.fn(async () => undefined), personalBrowserOpen: open, personalBrowserRelease: release, personalBrowserClose: close,
      personalBrowserSetBounds: vi.fn(async () => current), personalBrowserStatus: vi.fn(async () => current) };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness conversationBindingKey="conversation-a" resultRef={resultRef} />));
    await waitUntil(() => Boolean(resultRef.current?.ownerId));
    await act(async () => root.render(<Harness conversationBindingKey={null} resultRef={resultRef} />));
    expect(release).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    expect(resultRef.current?.ownerId).toBeNull();
    expect(resultRef.current?.available).toBe(false);
  });

  it("does not open Personal Browser for a fixed controller binding", async () => {
    const closed = personalBrowserStatus();
    const open = vi.fn(async () => closed);
    controllerMocks.resolveRequestContext.mockResolvedValue(
      controllerRequestContext("fixed-override-token", "fixed"),
    );
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      personalBrowserOpen: open,
      personalBrowserSetBounds: vi.fn(async () => closed),
      personalBrowserStatus: vi.fn(async () => closed),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "error");

    expect(open).not.toHaveBeenCalled();
    expect(resultRef.current?.status?.error).toContain("overridden controller session");
  });

  it("keeps the same owner and page while the Browser subtab is temporarily inactive", async () => {
    let current = personalBrowserStatus();
    const open = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      current = personalBrowserStatus({
        state: "ready",
        ownerId,
        projectId: "project-1",
        url: "https://example.test/preserved",
        agentControlEnabled: false,
      });
      return current;
    });
    const release = vi.fn(async () => current);
    const close = vi.fn(async () => personalBrowserStatus());
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: close,
      personalBrowserOpen: open,
      personalBrowserRelease: release,
      personalBrowserSetBounds: vi.fn(async () => current),
      personalBrowserStatus: vi.fn(async () => current),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => root.render(<Harness active resultRef={resultRef} />));
    await waitUntil(() => resultRef.current?.status?.state === "ready");
    const ownerId = resultRef.current?.ownerId;

    await act(async () => root.render(<Harness active={false} resultRef={resultRef} />));
    await act(async () => root.render(<Harness active resultRef={resultRef} />));

    expect(open).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(resultRef.current?.ownerId).toBe(ownerId);
    expect(resultRef.current?.status?.url).toBe("https://example.test/preserved");
  });

  it("cannot close a newer owner when an unmounted open resolves late", async () => {
    const opening = deferred<InstafyDesktopPersonalBrowserStatus>();
    const closed = personalBrowserStatus();
    let currentOwnerId: string | null = null;
    let firstOwnerId: string | null = null;
    const close = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      if (currentOwnerId === ownerId) {
        currentOwnerId = null;
        return closed;
      }
      return personalBrowserStatus({
        state: "ready",
        ownerId: currentOwnerId ?? undefined,
        projectId: "project-1",
      });
    });
    const release = vi.fn(async ({ ownerId }: { ownerId: string }) => {
      if (currentOwnerId === ownerId) {
        currentOwnerId = null;
        return closed;
      }
      return personalBrowserStatus({
        state: "ready",
        ownerId: currentOwnerId ?? undefined,
        projectId: "project-1",
      });
    });
    const open = vi.fn(
      async ({ ownerId }: { ownerId: string }) => {
        currentOwnerId = ownerId;
        if (!firstOwnerId) {
          firstOwnerId = ownerId;
          return opening.promise;
        }
        return personalBrowserStatus({
          state: "ready",
          ownerId,
          projectId: "project-1",
        });
      },
    );
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: close,
      personalBrowserOpen: open,
      personalBrowserRelease: release,
      personalBrowserSetBounds: vi.fn(async () => closed),
      personalBrowserStatus: vi.fn(async () => closed),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => open.mock.calls.length === 1);

    await act(async () => root.unmount());
    mounted = false;
    expect(release).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    root = createRoot(container);
    mounted = true;
    const replacementResultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness resultRef={replacementResultRef} />);
    });
    await waitUntil(() => open.mock.calls.length === 2);
    const replacementOwnerId = open.mock.calls[1]?.[0].ownerId;
    expect(replacementOwnerId).toBeTruthy();
    expect(replacementOwnerId).not.toBe(firstOwnerId);
    expect(currentOwnerId).toBe(replacementOwnerId);

    opening.resolve(
      personalBrowserStatus({
        state: "ready",
        ownerId: firstOwnerId ?? undefined,
        projectId: "project-1",
      }),
    );
    await act(async () => {
      await opening.promise;
      await Promise.resolve();
    });
    expect(release.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(release.mock.calls.at(-1)?.[0]).toEqual({ ownerId: firstOwnerId });
    expect(close).not.toHaveBeenCalled();
    expect(currentOwnerId).toBe(replacementOwnerId);
    expect(replacementResultRef.current?.status?.ownerId).toBe(replacementOwnerId);
  });

  it("waits for explicit recovery after an open error and reports rejected addresses", async () => {
    const closed = personalBrowserStatus();
    let ownerId = "";
    const ready = () =>
      personalBrowserStatus({
        state: "ready",
        ownerId,
        projectId: "project-1",
      });
    const open = vi
      .fn()
      .mockRejectedValueOnce(new Error("browser process exited"))
      .mockImplementation(async (options: { ownerId: string }) => {
        ownerId = options.ownerId;
        return ready();
      });
    const navigate = vi.fn(async () => ready());
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: vi.fn(async () => closed),
      personalBrowserNavigate: navigate,
      personalBrowserOpen: open,
      personalBrowserSetBounds: vi.fn(async () => ready()),
      personalBrowserStatus: vi.fn(async () => closed),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "error");
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(resultRef.current?.recovering).toBe(false);

    await act(async () => resultRef.current?.retryOpen());
    await waitUntil(() => open.mock.calls.length === 2);
    await waitUntil(() => resultRef.current?.status?.state === "ready");
    expect(resultRef.current?.status?.ownerId).toBe(ownerId);

    await act(async () => {
      await resultRef.current?.navigate("javascript:alert(1)");
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(resultRef.current?.navigationError).toContain("blocks privileged address types");
    await act(async () => resultRef.current?.clearNavigationError());
    expect(resultRef.current?.navigationError).toBeNull();
  });

  it("tracks clear-data progress and preserves a usable browser on failure", async () => {
    const clearing = deferred<InstafyDesktopPersonalBrowserStatus>();
    const closed = personalBrowserStatus();
    let ownerId = "";
    const ready = () =>
      personalBrowserStatus({
        state: "ready",
        ownerId,
        projectId: "project-1",
      });
    const clearData = vi.fn(() => clearing.promise);
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClearData: clearData,
      personalBrowserClose: vi.fn(async () => closed),
      personalBrowserOpen: vi.fn(async (options) => {
        ownerId = options.ownerId;
        return ready();
      }),
      personalBrowserSetBounds: vi.fn(async () => ready()),
      personalBrowserStatus: vi.fn(async () => closed),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "ready");

    let clearPromise: ReturnType<HookResult["clearData"]> | undefined;
    await act(async () => {
      clearPromise = resultRef.current?.clearData();
      await Promise.resolve();
    });
    expect(resultRef.current?.clearDataState).toBe("clearing");
    expect(clearData).toHaveBeenCalledWith({ ownerId });

    clearing.resolve(ready());
    await act(async () => {
      await clearPromise;
    });
    expect(resultRef.current?.clearDataState).toBe("succeeded");
    expect(resultRef.current?.clearDataError).toBeNull();
    expect(resultRef.current?.status?.state).toBe("ready");

    clearData.mockRejectedValueOnce(new Error("storage service unavailable"));
    await act(async () => {
      await resultRef.current?.clearData();
    });
    expect(resultRef.current?.clearDataState).toBe("failed");
    expect(resultRef.current?.clearDataError).toBe("storage service unavailable");
    expect(resultRef.current?.status?.state).toBe("ready");
  });

  describe("desktop agent readiness", () => {
    const ready = { runtimeId: "personal", status: "ready", health: "online" };
    const starting = {
      runtimes: [{ ...ready, runtimeId: "other" }, { ...ready, status: "starting" }],
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      let current = personalBrowserStatus();
      window.instafyDesktop = {
        notify: async () => undefined,
        personalBrowserStatus: async () => current,
        personalBrowserSetBounds: async () => current,
        personalBrowserOpen: async ({ ownerId, projectId }) => {
          current = personalBrowserStatus({ ownerId, projectId, state: "ready", agentControlEnabled: true });
          return current;
        },
        startDesktopRuntime: async () => ({ pid: 42, runtimeId: ready.runtimeId }),
      };
      controllerMocks.fetchStatus.mockResolvedValue(starting);
    });

    afterEach(() => { vi.useRealTimers(); });

    async function start() {
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => root.render(<Harness resultRef={resultRef} />));
      expect(controllerMocks.fetchStatus).toHaveBeenCalledOnce();
      expect(resultRef.current?.agentPhase).toBe("starting");
      expect(resultRef.current?.runtimeOverride).toBeNull();
      return resultRef;
    }

    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it("detects the matching worker early and stops checking once it is ready", async () => {
      const result = await start();
      await advance(200);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(2);
      expect(result.current?.runtimeOverride).toBeNull();
      controllerMocks.fetchStatus.mockResolvedValue({ runtimes: [ready] });
      await advance(500);
      expect(result.current?.runtimeOverride?.runtimeId).toBe(ready.runtimeId);
      await advance(45_000);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(3);
    });

    it("skips a check missed during a slow response and cancels pending work on unmount", async () => {
      await start();
      const slow = deferred<typeof starting>();
      controllerMocks.fetchStatus.mockReturnValueOnce(slow.promise);
      await advance(900);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(2);
      await act(async () => slow.resolve(starting));
      await advance(599);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(3);
      await act(async () => root.unmount());
      mounted = false;
      await advance(45_000);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(3);
    });

    it.each([
      { outcome: "still starting", calls: 33 },
      { outcome: "unreachable", calls: 31 },
    ])("keeps the 45 second deadline and bounded retries when $outcome", async ({ outcome, calls }) => {
      if (outcome === "unreachable") controllerMocks.fetchStatus.mockRejectedValue(new Error("offline"));
      const result = await start();
      await advance(44_999);
      expect(result.current?.agentPhase).toBe("starting");
      await advance(1);
      expect(result.current?.agentPhase).toBe("unavailable");
      expect(result.current?.runtimeOverride).toBeNull();
      await advance(45_000);
      expect(controllerMocks.fetchStatus).toHaveBeenCalledTimes(calls);
    });
  });

  it("invalidates a runtime start when agent control is paused and retries after resume", async () => {
    const firstContext = deferred<ReturnType<typeof controllerRequestContext>>();
    const closed = personalBrowserStatus();
    let ownerId = "";
    const ready = () =>
      personalBrowserStatus({
        state: "ready",
        agentControlEnabled: true,
        ownerId,
        projectId: "project-1",
      });
    const readyWithRuntime = () =>
      personalBrowserStatus({
        ...ready(),
        runtimeId: "runtime-2",
      });
    const startRuntime = vi.fn(async () => ({ pid: 42, runtimeId: "runtime-2" }));
    const status = vi
      .fn<() => Promise<InstafyDesktopPersonalBrowserStatus>>()
      .mockResolvedValueOnce(closed)
      .mockImplementation(async () => readyWithRuntime());
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: vi.fn(async () => closed),
      personalBrowserOpen: vi.fn(async (options) => {
        ownerId = options.ownerId;
        return ready();
      }),
      personalBrowserSetBounds: vi.fn(async () => ready()),
      personalBrowserStatus: status,
      startDesktopRuntime: startRuntime,
      stopDesktopRuntime: vi.fn(async () => undefined),
    };
    controllerMocks.resolveRequestContext
      .mockResolvedValueOnce(controllerRequestContext())
      .mockReturnValueOnce(firstContext.promise)
      .mockResolvedValue(controllerRequestContext());
    controllerMocks.fetchStatus.mockResolvedValue({
      preferredRuntimeId: null,
      runtimes: [
        {
          runtimeId: "runtime-2",
          status: "ready",
          provider: "desktop",
          idleTtlSeconds: 600,
          isLocal: true,
          isPreferred: false,
          health: "online",
        },
      ],
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => controllerMocks.resolveRequestContext.mock.calls.length === 2);

    await act(async () => {
      statusListener?.(
        personalBrowserStatus({
          state: "ready",
          agentControlEnabled: false,
          ownerId,
          projectId: "project-1",
        }),
      );
    });
    firstContext.resolve(controllerRequestContext("stale-token"));
    await act(async () => {
      await firstContext.promise;
      await Promise.resolve();
    });
    expect(startRuntime).not.toHaveBeenCalled();
    expect(resultRef.current?.agentPhase).toBe("idle");

    await act(async () => {
      statusListener?.(ready());
    });
    await waitUntil(() => startRuntime.mock.calls.length === 1);
    await waitUntil(() => resultRef.current?.agentPhase === "ready");
    expect(resultRef.current?.runtimeOverride?.runtimeId).toBe("runtime-2");
    expect(startRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        personalBrowserOwnerId: ownerId,
        controllerCredentialMode: "ambient",
      }),
    );
  });

  it("closes the retired owner when identity changes while the browser is inactive", async () => {
    const closed = personalBrowserStatus();
    let ownerId = "";
    const close = vi.fn(async ({ ownerId: closingOwnerId }: { ownerId: string }) => {
      expect(closingOwnerId).toBe(ownerId);
      return closed;
    });
    const open = vi.fn(async (options) => {
      ownerId = options.ownerId;
      return personalBrowserStatus({
        state: "ready",
        ownerId,
        projectId: "project-1",
      });
    });
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: close,
      personalBrowserOpen: open,
      personalBrowserSetBounds: vi.fn(async () => closed),
      personalBrowserStatus: vi.fn(async () => closed),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "ready");
    expect(ownerId).toBeTruthy();

    await act(async () => {
      root.render(
        <Harness
          active={false}
          profileUserId="user-2"
          projectId="project-2"
          resultRef={resultRef}
        />,
      );
    });

    await waitUntil(() => close.mock.calls.length === 1);
    expect(close).toHaveBeenCalledWith({ ownerId });
    expect(open).toHaveBeenCalledTimes(1);
    expect(resultRef.current?.runtimeOverride).toBeNull();
  });

  it("keeps the ready browser and Resume state when agent-control enablement fails", async () => {
    const closed = personalBrowserStatus();
    let ownerId = "";
    const paused = () =>
      personalBrowserStatus({
        state: "ready",
        agentControlEnabled: false,
        ownerId,
        projectId: "project-1",
      });
    const setAgentControl = vi.fn(async () => {
      throw new Error("runtime restart failed");
    });
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClose: vi.fn(async () => closed),
      personalBrowserOpen: vi.fn(async (options) => {
        ownerId = options.ownerId;
        return paused();
      }),
      personalBrowserSetAgentControlEnabled: setAgentControl,
      personalBrowserSetBounds: vi.fn(async () => paused()),
      personalBrowserStatus: vi
        .fn<() => Promise<InstafyDesktopPersonalBrowserStatus>>()
        .mockResolvedValueOnce(closed)
        .mockImplementation(async () => paused()),
      stopDesktopRuntime: vi.fn(async () => undefined),
    };
    const resultRef: MutableRefObject<HookResult | null> = { current: null };

    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "ready");

    await act(async () => {
      await resultRef.current?.setAgentControlEnabled(true);
    });

    expect(setAgentControl).toHaveBeenCalledWith({ enabled: true, ownerId });
    expect(resultRef.current?.status?.state).toBe("ready");
    expect(resultRef.current?.status?.agentControlEnabled).toBe(false);
    expect(resultRef.current?.agentError).toBe("runtime restart failed");
    expect(resultRef.current?.agentPhase).toBe("unavailable");
    expect(resultRef.current?.runtimeOverride).toBeNull();
  });
});

describe("usePersonalBrowserBridge sign-in handoff", () => {
  let container: HTMLDivElement;
  let root: Root;
  let statusListener: ((status: InstafyDesktopPersonalBrowserStatus) => void) | null;
  let current: InstafyDesktopPersonalBrowserStatus;
  let ownerId: string;
  let setAgentControl: ReturnType<
    typeof vi.fn<NonNullable<NonNullable<Window["instafyDesktop"]>["personalBrowserSetAgentControlEnabled"]>>
  >;
  let resultRef: MutableRefObject<HookResult | null>;

  function request(handoffId: string, expiresAtMs = Date.now() + 600_000) {
    return {
      version: 1 as const,
      handoffId,
      origin: "https://accounts.example.test",
      createdAtMs: Date.now(),
      expiresAtMs,
      fields: [{ label: "Highlighted field 1" }],
    };
  }

  async function push(overrides: Partial<InstafyDesktopPersonalBrowserStatus>) {
    current = { ...current, ...overrides };
    await act(async () => statusListener?.(current));
  }

  /** Desktop pauses control and keeps the handoff when it asks for a sign-in. */
  async function handoff(handoffId: string, expiresAtMs?: number) {
    await push({ agentControlEnabled: false, humanInputRequest: request(handoffId, expiresAtMs) });
  }

  /** Desktop clears humanInputRequest on every navigation but keeps the handoff. */
  async function navigate(url: string) {
    await push({ url, humanInputRequest: undefined });
  }

  async function enable(...args: Parameters<HookResult["setAgentControlEnabled"]>) {
    await act(async () => {
      await resultRef.current?.setAgentControlEnabled(...args);
    });
    return setAgentControl.mock.calls.at(-1)?.[0];
  }

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    statusListener = null;
    ownerId = "";
    controllerMocks.fetchStatus.mockReset();
    controllerMocks.resolveRequestContext.mockReset();
    controllerMocks.resolveRequestContext.mockResolvedValue(controllerRequestContext());
    current = personalBrowserStatus();
    setAgentControl = vi.fn(async ({ enabled }) => {
      current = { ...current, agentControlEnabled: enabled, humanInputRequest: enabled ? undefined : current.humanInputRequest };
      return current;
    });
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => {
        statusListener = listener;
        return () => {
          statusListener = null;
        };
      }),
      personalBrowserClearData: vi.fn(async () => (current = { ...current, humanInputRequest: undefined })),
      personalBrowserClose: vi.fn(async () => (current = personalBrowserStatus())),
      personalBrowserOpen: vi.fn(async (options) => {
        ownerId = options.ownerId;
        current = personalBrowserStatus({ state: "ready", ownerId, projectId: "project-1", url: "https://app.example.test/" });
        return current;
      }),
      personalBrowserSetAgentControlEnabled: setAgentControl,
      personalBrowserSetBounds: vi.fn(async () => current),
      personalBrowserStatus: vi.fn(async () => current),
    };
    resultRef = { current: null };
    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "ready");
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete window.instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the owner's native Ask me each step choice through sign-in", async () => {
    await push({ approvalModes: ["ask", "routine"], approvalPolicyVersion: 2, approvalMode: "ask" });
    expect(resultRef.current?.preferredApprovalMode).toBe("routine");
    await enable(true, "routine");
    await handoff("login");
    await navigate("https://app.example.test/dashboard");
    expect(resultRef.current?.preferredApprovalMode).toBe("ask");
    expect(await enable(true, resultRef.current?.preferredApprovalMode)).toMatchObject({
      handoffId: "login", approvalMode: "ask",
    });
  });

  it("names the handoff on a plain Resume after the sign-in redirect cleared the request", async () => {
    await handoff("handoff-1");
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    await navigate("https://accounts.example.test/callback");
    await navigate("https://app.example.test/dashboard");
    expect(resultRef.current?.status?.humanInputRequest).toBeUndefined();
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    // The toast and pill call setAgentControlEnabled(true) with no handoff of their own.
    expect(await enable(true)).toEqual({ enabled: true, ownerId, handoffId: "handoff-1" });
    expect(resultRef.current?.pendingHandoff).toBeNull();

    expect(await enable(false)).toEqual({ enabled: false, ownerId });
    // Still bound and unexpired: Desktop's slot is empty, so the id is harmless.
    expect(await enable(true, "routine", ["app.example.test"])).toEqual({
      enabled: true,
      ownerId,
      approvalMode: "routine",
      knownHosts: ["app.example.test"],
      handoffId: "handoff-1",
    });
    expect(resultRef.current?.pendingHandoff).toBeNull();
  });

  it("ends the guard after an enable that throws and never re-arms it for that id", async () => {
    await handoff("handoff-1");
    setAgentControl.mockRejectedValueOnce(new Error("Routine browsing was not approved or the browser session changed."));
    expect(await enable(true, "routine")).toEqual({ enabled: true, ownerId, approvalMode: "routine", handoffId: "handoff-1" });
    expect(resultRef.current?.agentError).toContain("not approved");
    expect(resultRef.current?.pendingHandoff).toBeNull();

    // A late status that still carries the sent id.
    await handoff("handoff-1");
    expect(resultRef.current?.pendingHandoff).toBeNull();

    // A newer handoff replaces the bound id and arms the guard again.
    await handoff("handoff-2");
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-2" });
    expect(await enable(true)).toMatchObject({ handoffId: "handoff-2" });
  });

  it("keeps the guard when Desktop refused the enable before taking the handoff", async () => {
    await handoff("handoff-1");
    await navigate("https://accounts.example.test/callback");
    // The redirect failed to load, so Desktop refuses before it reads its slot.
    current = { ...current, state: "error", humanControlReady: false };
    setAgentControl.mockRejectedValueOnce(new Error("Personal Browser must be ready before agent control is enabled."));
    expect(await enable(true)).toEqual({ enabled: true, ownerId, handoffId: "handoff-1" });
    expect(resultRef.current?.agentError).toContain("must be ready");
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    // Tab control is another refusal that leaves Desktop's slot full.
    current = { ...current, state: "ready", humanControlReady: false, tabControlActive: true };
    setAgentControl.mockRejectedValueOnce(new Error("Take back tab control before enabling the agent."));
    await enable(true);
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    current = { ...current, humanControlReady: true, tabControlActive: false };
    expect(await enable(true)).toEqual({ enabled: true, ownerId, handoffId: "handoff-1" });
    expect(resultRef.current?.pendingHandoff).toBeNull();
  });

  it("binds a handoff whose status was batched with the navigation after it", async () => {
    const withRequest = { ...current, agentControlEnabled: false, humanInputRequest: request("handoff-1") };
    const afterRedirect = { ...withRequest, url: "https://app.example.test/dashboard", humanInputRequest: undefined };
    current = afterRedirect;
    await act(async () => {
      statusListener?.(withRequest);
      statusListener?.(afterRedirect);
    });
    expect(resultRef.current?.status?.humanInputRequest).toBeUndefined();
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });
    expect(await enable(true)).toEqual({ enabled: true, ownerId, handoffId: "handoff-1" });
  });

  it("ends the guard when control is back on, and on a pause from Studio", async () => {
    await handoff("handoff-1");
    await push({ agentControlEnabled: true, humanInputRequest: undefined });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    await handoff("handoff-1");
    expect(resultRef.current?.pendingHandoff).toBeNull();

    await handoff("handoff-2");
    expect(await enable(false)).toEqual({ enabled: false, ownerId });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    // Desktop's pause keeps the request in its status; that never re-arms the guard.
    await push({ url: "https://app.example.test/again" });
    expect(resultRef.current?.status?.humanInputRequest?.handoffId).toBe("handoff-2");
    expect(resultRef.current?.pendingHandoff).toBeNull();
  });

  it("ignores another owner's handoff and an expired one", async () => {
    await push({ ownerId: "someone-else", humanInputRequest: request("other-owner") });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    await push({ ownerId, humanInputRequest: request("expired", Date.now() - 1) });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    expect(await enable(true)).toEqual({ enabled: true, ownerId });
  });

  it("drops the handoff at its expiry through a timer", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout", "Date"] });
    await handoff("handoff-1", Date.now() + 5_000);
    await navigate("https://app.example.test/after-sign-in");
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_999);
    });
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    expect(await enable(true)).toEqual({ enabled: true, ownerId });
  });

  it("drops the handoff on Clear data and close", async () => {
    await handoff("handoff-1");
    await act(async () => {
      await resultRef.current?.clearData();
    });
    expect(resultRef.current?.pendingHandoff).toBeNull();
    expect(await enable(true)).toEqual({ enabled: true, ownerId });

    await handoff("handoff-2");
    expect(resultRef.current?.pendingHandoff).toMatchObject({ handoffId: "handoff-2" });
    await act(async () => {
      await resultRef.current?.close();
    });
    expect(resultRef.current?.pendingHandoff).toBeNull();
  });
});

describe("usePersonalBrowserBridge address-bar search", () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: InstafyDesktopPersonalBrowserStatus;
  let resultRef: MutableRefObject<HookResult | null>;
  let statusListener: (status: InstafyDesktopPersonalBrowserStatus) => void;
  type DesktopBridge = NonNullable<Window["instafyDesktop"]>;
  let navigateTo: ReturnType<typeof vi.fn<NonNullable<DesktopBridge["personalBrowserNavigate"]>>>;
  let search: ReturnType<typeof vi.fn<NonNullable<DesktopBridge["personalBrowserSearch"]>>>;

  async function mount(withSearch: boolean) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    controllerMocks.fetchStatus.mockReset();
    controllerMocks.resolveRequestContext.mockReset();
    controllerMocks.resolveRequestContext.mockResolvedValue(controllerRequestContext());
    current = personalBrowserStatus();
    navigateTo = vi.fn<NonNullable<DesktopBridge["personalBrowserNavigate"]>>(async ({ url }) => (current = { ...current, url }));
    search = vi.fn<NonNullable<DesktopBridge["personalBrowserSearch"]>>(
      async ({ query }) => (current = { ...current, url: `https://search.example/?q=${encodeURIComponent(query)}` }),
    );
    let choice = { engines: [{ id: "duckduckgo", name: "DuckDuckGo" }, { id: "brave", name: "Brave Search" }], selected: "duckduckgo" };
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      onPersonalBrowserStatus: vi.fn((listener) => { statusListener = listener; return () => undefined; }),
      personalBrowserClose: vi.fn(async () => (current = personalBrowserStatus())),
      personalBrowserOpen: vi.fn(async (options) => {
        current = personalBrowserStatus({ state: "ready", ownerId: options.ownerId, projectId: "project-1", activeTabId: "tab-1", url: "https://app.example.test/" });
        return current;
      }),
      personalBrowserNavigate: navigateTo,
      personalBrowserSetBounds: vi.fn(async () => current),
      personalBrowserStatus: vi.fn(async () => current),
      ...(withSearch
        ? {
            personalBrowserSearch: search,
            personalBrowserSearchEngines: vi.fn(async () => choice),
            personalBrowserSetSearchEngine: vi.fn(async ({ engineId }: { engineId: string }) => (choice = { ...choice, selected: engineId })),
          }
        : {}),
    };
    resultRef = { current: null };
    await act(async () => {
      root.render(<Harness resultRef={resultRef} />);
    });
    await waitUntil(() => resultRef.current?.status?.state === "ready");
  }

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete window.instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.restoreAllMocks();
  });

  it("clears invalid-address feedback when the native browser changes tabs", async () => {
    await mount(false);
    await act(async () => { await resultRef.current!.navigate("javascript:alert(1)"); });
    expect(resultRef.current?.navigationError).not.toBeNull();
    await act(async () => { statusListener({ ...current, activeTabId: "tab-2", url: "https://second.example/" }); });
    expect(resultRef.current?.navigationError).toBeNull();
  });

  it.each(["success", "failure"])("ignores a delayed navigation %s after changing tabs", async (outcome) => {
    await mount(false);
    const firstTab = current;
    const response = deferred<InstafyDesktopPersonalBrowserStatus>();
    navigateTo.mockImplementationOnce(() => response.promise.then((value) => {
      if (outcome === "failure") throw new Error("Old tab failed");
      return value;
    }));
    let navigation!: Promise<InstafyDesktopPersonalBrowserStatus | null>;
    await act(async () => { navigation = resultRef.current!.navigate("https://next.example/"); });
    await act(async () => { statusListener({ ...current, activeTabId: "tab-2", url: "https://second.example/" }); });
    await act(async () => {
      response.resolve({ ...firstTab, url: "https://next.example/" });
      await navigation;
    });
    expect(resultRef.current?.status).toMatchObject({ state: "ready", activeTabId: "tab-2", url: "https://second.example/" });
    expect(resultRef.current?.navigationError).toBeNull();
  });

  it.each([
    ["goBack", "personalBrowserGoBack"],
    ["goForward", "personalBrowserGoForward"],
    ["reload", "personalBrowserReload"],
  ] as const)("ignores a delayed %s reply or failure after leaving its native tab", async (action, bridgeAction) => {
    await mount(false);
    for (const fail of [false, true]) {
      const firstTab = { ...current, activeTabId: "tab-1", url: "https://first.example/" };
      await act(async () => statusListener(firstTab));
      const response = deferred<InstafyDesktopPersonalBrowserStatus>();
      window.instafyDesktop![bridgeAction] = vi.fn(() => response.promise.then((value) => {
        if (fail) throw new Error("Old tab failed");
        return value;
      }));
      let command!: Promise<InstafyDesktopPersonalBrowserStatus | null>;
      await act(async () => { command = resultRef.current![action](); });
      await act(async () => statusListener({ ...current, activeTabId: "tab-2", url: "https://second.example/" }));
      await act(async () => { response.resolve(firstTab); await command; });
      expect(resultRef.current?.status).toMatchObject({ state: "ready", activeTabId: "tab-2", url: "https://second.example/" });
      expect(resultRef.current?.navigationError).toBeNull();
    }
  });

  it("searches words that are not an address and opens addresses as addresses", async () => {
    await mount(true);
    await waitUntil(() => resultRef.current?.searchChoice?.selected === "duckduckgo");
    for (const typed of ["best ramen tokyo", "ramen"]) {
      await act(async () => {
        await resultRef.current?.navigate(typed);
      });
    }
    const ownerId = resultRef.current?.ownerId;
    expect(search.mock.calls.map(([options]) => options)).toEqual([
      { query: "best ramen tokyo", ownerId },
      { query: "ramen", ownerId },
    ]);
    for (const typed of ["example.com", "localhost:3000", "192.168.1.1"]) {
      await act(async () => {
        await resultRef.current?.navigate(typed);
      });
    }
    expect(navigateTo.mock.calls.map(([options]) => options.url)).toEqual([
      "https://example.com/",
      "https://localhost:3000/",
      "https://192.168.1.1/",
    ]);
    expect(search).toHaveBeenCalledTimes(2);
    expect(resultRef.current?.navigationError).toBeNull();

    await act(async () => {
      await resultRef.current?.setSearchEngine("brave");
    });
    expect(resultRef.current?.searchChoice?.selected).toBe("brave");
  });

  it("keeps the old address bar on a Desktop that cannot search", async () => {
    await mount(false);
    expect(resultRef.current?.searchChoice).toBeNull();
    await act(async () => {
      await resultRef.current?.navigate("ramen");
    });
    expect(navigateTo.mock.calls.map(([options]) => options.url)).toEqual(["https://ramen/"]);
    expect(search).not.toHaveBeenCalled();
  });
});
