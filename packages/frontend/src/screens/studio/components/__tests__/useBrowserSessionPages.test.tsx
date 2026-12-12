// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  commandPageMock,
  fetchCapabilitiesMock,
  fetchPagesMock,
  focusPageMock,
  openPageMock,
} = vi.hoisted(() => ({
  commandPageMock: vi.fn(),
  fetchCapabilitiesMock: vi.fn(),
  fetchPagesMock: vi.fn(),
  focusPageMock: vi.fn(),
  openPageMock: vi.fn(),
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    browserSessions: {
      commandPage: commandPageMock,
      fetchCapabilities: fetchCapabilitiesMock,
      fetchPages: fetchPagesMock,
      focusPage: focusPageMock,
      openPage: openPageMock,
      isCapabilitiesIncompatibleError: () => false,
      isUnavailableError: (error: unknown) =>
        Boolean(error && typeof error === "object" && "status" in error),
    },
  },
}));

import { useBrowserSessionPages } from "../useBrowserSessionPages";
import { sharedBrowserPagesFast } from "../useChatComposerBrowserTargeting";
import { BrowserTabRefusedError } from "../../../../services/runtimeController/browserSession";

type HookResult = ReturnType<typeof useBrowserSessionPages>;

describe("useBrowserSessionPages", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latestResult: HookResult | null;
  let hookProjectId: string;
  let hookRuntimeId: string;
  let hookSuspendOnUnavailable: boolean;
  let hookPollPages: boolean;
  let hookPollFast: boolean | undefined;
  let hookSurfaceVisible: boolean | undefined;
  let hookPollWhileHidden: boolean | undefined;
  const onUnavailable = vi.fn();

  function Harness() {
    latestResult = useBrowserSessionPages({
      enabled: true,
      browserSessionId: "browser-surface-1",
      projectId: hookProjectId,
      preferRuntimeId: hookRuntimeId,
      includePlaceholder: true,
      suspendOnUnavailable: hookSuspendOnUnavailable,
      onUnavailable,
      pollPages: hookPollPages,
      pollFast: hookPollFast,
      surfaceVisible: hookSurfaceVisible,
      pollWhileHidden: hookPollWhileHidden,
    });
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latestResult = null;
    hookProjectId = "project-1";
    hookRuntimeId = "runtime-1";
    hookSuspendOnUnavailable = false;
    hookPollPages = true;
    hookPollFast = undefined;
    hookSurfaceVisible = undefined;
    hookPollWhileHidden = undefined;
    onUnavailable.mockReset();
    commandPageMock.mockReset().mockResolvedValue(true);
    focusPageMock.mockReset().mockResolvedValue(true);
    fetchPagesMock.mockReset().mockResolvedValue([
      {
        id: "page-1",
        url: "https://example.com/",
        host: "example.com",
        label: "Example",
        title: "Example",
        isActive: true,
        canGoBack: true,
        canGoForward: false,
      },
    ]);
    fetchCapabilitiesMock.mockReset().mockResolvedValue({
      version: 2,
      viewerKinds: ["rfb"],
      preferredViewer: "rfb",
      viewportOnly: true,
      controls: { navigate: true, history: true, reload: true, focusPage: true },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderHook() {
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("resolves capabilities and placeholder-aware navigation state", async () => {
    await renderHook();

    expect(fetchPagesMock).toHaveBeenCalledWith({
      projectId: "project-1",
      browserSessionId: "browser-surface-1",
      preferRuntimeId: "runtime-1",
      includePlaceholder: true,
      signal: expect.any(AbortSignal),
    });
    expect(latestResult?.pages).toEqual([
      expect.objectContaining({ id: "page-1", canGoBack: true, canGoForward: false }),
    ]);
    expect(latestResult?.capabilitiesResolved).toBe(true);
    expect(latestResult?.capabilities).toMatchObject({
      preferredViewer: "rfb",
      viewportOnly: true,
    });
  });

  // A chat's own tab. A refusal the person can act on (the browser is full,
  // or busy with another task) keeps its plain reason; any other failure is
  // "could not open one".
  it("opens a chat's tab and passes on a refusal's plain reason", async () => {
    await renderHook();
    openPageMock.mockReset().mockResolvedValueOnce("NEW-TAB-1");
    let opened: string | null = null;
    await act(async () => { opened = await latestResult!.openPage(); });
    expect(opened).toBe("NEW-TAB-1");
    const busy = new BrowserTabRefusedError("Instafy's browser is busy with another task. Try again once it is done.");
    openPageMock.mockRejectedValueOnce(busy);
    let failure: unknown = null;
    await act(async () => { await latestResult!.openPage().catch((error: unknown) => { failure = error; }); });
    expect(failure).toBe(busy);
    openPageMock.mockRejectedValueOnce(new Error("Opening a browser tab failed (500): oops"));
    await act(async () => { opened = await latestResult!.openPage(); });
    expect(opened).toBeNull();
  });

  it("keeps a delayed command error with its originating tab", async () => {
    let activeId = "page-1";
    fetchPagesMock.mockImplementation(async () => ["page-1", "page-2"].map((id) => ({
      id, url: `https://${id}.example/`, host: `${id}.example`, label: id, title: id, isActive: id === activeId,
    })));
    await renderHook();
    let rejectCommand!: (reason: Error) => void;
    commandPageMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectCommand = reject; }));
    let commandPromise!: Promise<boolean>;
    await act(async () => { commandPromise = latestResult!.navigatePage("page-1", "https://next.example/"); });
    // Another viewer can change the browser's tab while this request is pending.
    activeId = "page-2";
    await act(async () => { await latestResult!.refresh(); });
    await act(async () => { rejectCommand(new Error("Navigation failed in the first tab")); await commandPromise; });
    expect(latestResult?.commandPending).toBeNull();
    expect(latestResult?.commandError).toBeNull();
    activeId = "page-1";
    await act(async () => { await latestResult!.refresh(); });
    expect(latestResult?.commandError).toBe("Navigation failed in the first tab");
  });

  it("tracks a command, reports errors, and refreshes pages immediately", async () => {
    await renderHook();
    fetchPagesMock.mockClear();

    let rejectCommand: ((reason: Error) => void) | null = null;
    commandPageMock.mockReturnValueOnce(
      new Promise<boolean>((_resolve, reject) => {
        rejectCommand = reject;
      }),
    );

    let commandPromise: Promise<boolean> | undefined;
    await act(async () => {
      commandPromise = latestResult?.navigatePage("page-1", "https://instafy.dev/");
      await Promise.resolve();
    });
    expect(latestResult?.commandPending).toBe("navigate");

    await act(async () => {
      rejectCommand?.(new Error("navigation was rejected"));
      await commandPromise;
    });

    expect(commandPageMock).toHaveBeenCalledWith({
      projectId: "project-1",
      browserSessionId: "browser-surface-1",
      pageId: "page-1",
      action: "navigate",
      url: "https://instafy.dev/",
      preferRuntimeId: "runtime-1",
    });
    expect(latestResult?.commandPending).toBeNull();
    expect(latestResult?.commandError).toBe("navigation was rejected");
    expect(fetchPagesMock).toHaveBeenCalledTimes(1);

    act(() => latestResult?.clearCommandError());
    expect(latestResult?.commandError).toBeNull();
  });

  it("coalesces slow page polls instead of starving their results", async () => {
    vi.useFakeTimers();
    try {
      let resolvePages: ((pages: unknown[]) => void) | null = null;
      fetchPagesMock.mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePages = resolve;
        }),
      );
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvePages?.([
          {
            id: "slow-page",
            url: "https://slow.example/",
            host: "slow.example",
            label: "Slow",
            title: "Slow",
            isActive: true,
            canGoBack: false,
            canGoForward: false,
          },
        ]);
        await Promise.resolve();
      });
      expect(latestResult?.pages[0]?.id).toBe("slow-page");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries transient capability failures", async () => {
    vi.useFakeTimers();
    try {
      fetchCapabilitiesMock
        .mockRejectedValueOnce(Object.assign(new Error("origin starting"), { status: 503 }))
        .mockResolvedValue({
          version: 2,
          viewerKinds: ["rfb"],
          preferredViewer: "rfb",
          viewportOnly: true,
          controls: { navigate: true, history: true, reload: true, focusPage: true },
        });
      await renderHook();
      expect(latestResult?.capabilitiesResolved).toBe(true);
      expect(latestResult?.capabilities).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.capabilities?.viewportOnly).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up a capability read that never answers after ten seconds and asks again", async () => {
    vi.useFakeTimers();
    try {
      fetchCapabilitiesMock.mockReset()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValue({
          version: 2,
          viewerKinds: ["cdp-screencast", "rfb"],
          preferredViewer: "cdp-screencast",
          viewportOnly: true,
          controls: { navigate: true, history: true, reload: true, focusPage: true },
        });
      await renderHook();
      expect(latestResult?.capabilitiesResolved).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      // The browser view stops waiting on it and says it cannot connect yet.
      expect((fetchCapabilitiesMock.mock.calls[0]![0] as { signal: AbortSignal }).signal.aborted).toBe(true);
      expect(latestResult?.capabilitiesResolved).toBe(true);
      expect(latestResult?.capabilities).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.capabilities?.preferredViewer).toBe("cdp-screencast");
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the active page immediately when focusing another tab fails", async () => {
    fetchPagesMock.mockResolvedValue([
      {
        id: "page-1",
        url: "https://example.com/",
        host: "example.com",
        label: "Example",
        title: "Example",
        isActive: true,
        canGoBack: true,
        canGoForward: false,
      },
      {
        id: "page-2",
        url: "https://instafy.dev/",
        host: "instafy.dev",
        label: "Instafy",
        title: "Instafy",
        isActive: false,
        canGoBack: false,
        canGoForward: false,
      },
    ]);
    let rejectFocus: ((reason: Error) => void) | null = null;
    focusPageMock.mockReturnValueOnce(
      new Promise<boolean>((_resolve, reject) => {
        rejectFocus = reject;
      }),
    );
    await renderHook();
    fetchPagesMock.mockClear();

    let focusPromise: Promise<boolean> | undefined;
    await act(async () => {
      focusPromise = latestResult?.focusPage("page-2");
      void focusPromise?.catch(() => undefined);
      await Promise.resolve();
    });
    expect(latestResult?.pages.find((page) => page.isActive)?.id).toBe("page-2");

    await act(async () => {
      rejectFocus?.(new Error("focus was rejected"));
      await expect(focusPromise).rejects.toThrow("focus was rejected");
    });

    expect(fetchPagesMock).toHaveBeenCalledTimes(1);
    expect(latestResult?.pages.find((page) => page.isActive)?.id).toBe("page-1");
  });

  // Seen Oct 30: a chat's Browser view, opened while another chat's
  // page was in front, showed the chat's address over a black stage for 15 s
  // and more. Studio brought the chat's tab forward, a page read from before
  // that answered with the other tab, the next read brought the chat's tab
  // back: three picture streams in a fifth of a second, and the browser
  // refused the one for the chat's page ("pixel stream capacity is full").
  it.each([
    ["before the focus was asked for", "before"],
    ["while the focus is on its way", "during"],
  ] as const)("keeps the tab a focus brought forward when a read from %s still names the other tab", async (_name, when) => {
    const page = (id: string, isActive: boolean) => ({
      id, url: `https://${id}.example/`, host: `${id}.example`, label: id, title: id, isActive, canGoBack: false, canGoForward: false,
    });
    fetchPagesMock.mockResolvedValue([page("other-chat", true), page("this-chat", false)]);
    await renderHook();
    const fronts: string[] = [];
    const front = () => latestResult?.pages.find((entry) => entry.isActive)?.id ?? "none";
    fronts.push(front());

    let answerRead: ((pages: unknown[]) => void) | null = null;
    let answerFocus: ((focused: boolean) => void) | null = null;
    fetchPagesMock.mockReturnValueOnce(new Promise((resolve) => { answerRead = resolve; }));
    focusPageMock.mockReturnValueOnce(new Promise<boolean>((resolve) => { answerFocus = resolve; }));
    let focusing: Promise<boolean> | undefined;
    await act(async () => {
      if (when === "before") void latestResult!.refresh();
      focusing = latestResult!.focusPage("this-chat");
      if (when === "during") void latestResult!.refresh();
      await Promise.resolve();
    });
    fronts.push(front());
    // The read answers with the tab that was in front before the focus.
    await act(async () => {
      answerRead?.([page("other-chat", true), page("this-chat", false)]);
      await Promise.resolve(); await Promise.resolve();
    });
    fronts.push(front());
    // The browser took the focus: the read after it names the chat's tab.
    fetchPagesMock.mockResolvedValue([page("other-chat", false), page("this-chat", true)]);
    await act(async () => {
      answerFocus?.(true);
      await expect(focusing).resolves.toBe(true);
    });
    fronts.push(front());
    expect(fronts).toEqual(["other-chat", "this-chat", "this-chat", "this-chat"]);
  });

  it("lets the browser say which tab is in front again once a focus has not answered for five seconds", async () => {
    vi.useFakeTimers();
    try {
      const page = (id: string, isActive: boolean) => ({
        id, url: `https://${id}.example/`, host: `${id}.example`, label: id, title: id, isActive, canGoBack: false, canGoForward: false,
      });
      fetchPagesMock.mockResolvedValue([page("other-chat", true), page("this-chat", false)]);
      await renderHook();
      focusPageMock.mockReturnValueOnce(new Promise<boolean>(() => {}));
      await act(async () => { void latestResult!.focusPage("this-chat"); await Promise.resolve(); });
      await act(async () => { await latestResult!.refresh(); });
      expect(latestResult?.pages.find((entry) => entry.isActive)?.id).toBe("this-chat");
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await act(async () => { await latestResult!.refresh(); });
      expect(latestResult?.pages.find((entry) => entry.isActive)?.id).toBe("other-chat");
    } finally {
      vi.useRealTimers();
    }
  });

  // Seen Oct 30: with the person in Chat, a card that opened Instafy's
  // browser by itself waited on the tabs of a view off screen, read every
  // 15 s. While a card opens the browser, its tabs are read at the fast pace,
  // so the card's turn goes out within seconds of the browser listing a tab.
  it.each([
    ["while a card opens the browser", true],
    ["while nothing else asks for them", false],
  ] as const)("reads the tabs of a browser whose view is off screen every 2.5 s only %s", async (_name, cardOpening) => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      hookSurfaceVisible = false;
      hookPollFast = sharedBrowserPagesFast({ runActive: false, cardOpening, presence: null });
      await renderHook();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      // Fast: at 0, 2.5 and 7.5 s (an unchanged list doubles the wait, up to 5 s). Otherwise at 0, then at 15 s.
      expect(fetchPagesMock).toHaveBeenCalledTimes(cardOpening ? 3 : 1);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("ignores a capability response from the previous project scope", async () => {
    let resolveOldCapabilities: ((value: unknown) => void) | null = null;
    fetchCapabilitiesMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOldCapabilities = resolve;
        }),
      )
      .mockResolvedValueOnce({
        version: 2,
        viewerKinds: ["rfb"],
        preferredViewer: "rfb",
        viewportOnly: true,
        controls: { navigate: true, history: true, reload: true, focusPage: true },
      });
    await renderHook();

    hookProjectId = "project-2";
    hookRuntimeId = "runtime-2";
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestResult?.capabilities?.viewportOnly).toBe(true);

    await act(async () => {
      resolveOldCapabilities?.({
        version: 2,
        viewerKinds: ["rfb"],
        preferredViewer: "rfb",
        viewportOnly: false,
        controls: { navigate: false, history: false, reload: false, focusPage: false },
      });
      await Promise.resolve();
    });
    expect(latestResult?.capabilities?.viewportOnly).toBe(true);
  });

  it("keeps polling an open session while Instafy's browser on the space's machine starts", async () => {
    vi.useFakeTimers();
    try {
      const notReady = () => Object.assign(new Error("browser pages unavailable (503)"), {
        status: 503,
        code: "browser_host_not_ready",
      });
      fetchPagesMock.mockRejectedValueOnce(notReady()).mockRejectedValueOnce(notReady());
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      expect(latestResult?.pages).toEqual([]);
      expect(latestResult?.resolved).toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.resolved).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(3);
      expect(latestResult?.pages[0]?.id).toBe("page-1");
      expect(onUnavailable).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says Instafy's browser did not start after two minutes of not-ready answers, and clears once a read succeeds", async () => {
    vi.useFakeTimers();
    try {
      const notReady = () => Object.assign(new Error("browser pages unavailable (503)"), {
        status: 503,
        code: "browser_host_not_ready",
      });
      fetchPagesMock.mockReset().mockImplementation(async () => { throw notReady(); });
      const startedAt = Date.now();
      await renderHook();
      expect(latestResult?.hostNotReadySinceMs).toBe(startedAt);
      expect(latestResult?.hostNotReady).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(119_000);
      });
      // Still the same unbroken run of answers.
      expect(latestResult?.hostNotReadySinceMs).toBe(startedAt);
      expect(latestResult?.hostNotReady).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latestResult?.hostNotReady).toBe(true);
      fetchPagesMock.mockResolvedValue([
        { id: "page-1", url: "https://example.com/", host: "example.com", label: "Example", title: "Example",
          isActive: true, canGoBack: false, canGoForward: false },
      ]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(latestResult?.resolved).toBe(true);
      expect(latestResult?.hostNotReady).toBe(false);
      expect(latestResult?.hostNotReadySinceMs).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a new run of not-ready answers when the browser is closed and opened again", async () => {
    vi.useFakeTimers();
    try {
      const notReady = () => Object.assign(new Error("browser pages unavailable (503)"), {
        status: 503,
        code: "browser_host_not_ready",
      });
      fetchPagesMock.mockReset().mockImplementation(async () => { throw notReady(); });
      await renderHook();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(121_000);
      });
      expect(latestResult?.hostNotReady).toBe(true);
      // Closed: a hidden session, as ChatPanel passes it.
      hookSuspendOnUnavailable = true;
      await renderHook();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      // Opened again; its first page read has not answered yet.
      fetchPagesMock.mockReset().mockImplementation(() => new Promise(() => {}));
      hookSuspendOnUnavailable = false;
      await renderHook();
      expect(latestResult?.resolved).toBe(false);
      expect(latestResult?.hostNotReady).toBe(false);
      expect(latestResult?.hostNotReadySinceMs).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up a page read that never answers after ten seconds and asks again", async () => {
    vi.useFakeTimers();
    try {
      fetchPagesMock.mockReset()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValue([
          { id: "page-2", url: "https://example.com/", host: "example.com", label: "Example", title: "Example",
            isActive: true, canGoBack: false, canGoForward: false },
        ]);
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_500);
      });
      // Polls before the bound share the read in flight.
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect((fetchPagesMock.mock.calls[0]![0] as { signal: AbortSignal }).signal.aborted).toBe(true);
      expect(fetchPagesMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(latestResult?.pages[0]?.id).toBe("page-2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("suspends a hidden session that answers not ready, so an idle browser is never polled", async () => {
    vi.useFakeTimers();
    try {
      hookSuspendOnUnavailable = true;
      fetchPagesMock.mockRejectedValue(Object.assign(new Error("browser pages unavailable (503)"), {
        status: 503,
        code: "browser_host_not_ready",
      }));
      await renderHook();
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads no pages while the browser view is off, keeps its capabilities, and reads again once it opens", async () => {
    // Dogfood, Oct 24: an open browser whose machine had restarted read its
    // pages every 2.5 s for hours (1441 reads an hour) while it showed an error.
    vi.useFakeTimers();
    try {
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      expect(latestResult?.resolved).toBe(true);
      const capabilityReads = fetchCapabilitiesMock.mock.calls.length;
      hookPollPages = false;
      await renderHook();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      expect(latestResult?.pages).toEqual([]);
      expect(latestResult?.resolved).toBe(false);
      // The attach waits on these once the view opens again.
      expect(latestResult?.capabilitiesResolved).toBe(true);
      expect(latestResult?.capabilities?.viewportOnly).toBe(true);
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(capabilityReads);
      hookPollPages = true;
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.pages[0]?.id).toBe("page-1");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks a failed capability read again only while the browser view is opening or live", async () => {
    // A restored open on a stopped machine: every grant fails, so the read
    // stays retryable. While the view is off it asked every 2.5 s, 1440 times
    // an hour.
    vi.useFakeTimers();
    try {
      fetchCapabilitiesMock.mockReset().mockResolvedValue(null);
      await renderHook();
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
      hookPollPages = false;
      await renderHook();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.capabilitiesResolved).toBe(true);
      // The view opens again: it asks at once, then every 2.5 s.
      hookPollPages = true;
      await renderHook();
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not ask a failed capability read again while the tab is hidden", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    try {
      fetchCapabilitiesMock.mockReset().mockResolvedValue(null);
      await renderHook();
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(1);
      visibility = "hidden";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(1);
      visibility = "visible";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });

  // A card opening the browser by itself (the person's own message sent
  // straight to the browser) waits for its tabs while Studio's tab is hidden:
  // they are read on until the browser lists them, and nothing is read in a
  // hidden tab otherwise.
  it("reads the tabs and asks a failed capability read again in a hidden tab only while a card opens the browser", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const hide = async () => {
      visibility = "hidden";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    };
    try {
      const notReady = () => Object.assign(new Error("browser pages unavailable (503)"), {
        status: 503,
        code: "browser_host_not_ready",
      });
      fetchPagesMock.mockRejectedValueOnce(notReady()).mockRejectedValueOnce(notReady());
      fetchCapabilitiesMock.mockResolvedValueOnce(null);
      await renderHook();
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(1);
      await hide();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(1);
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(1);

      hookPollWhileHidden = true;
      await renderHook();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(2);
      expect(fetchCapabilitiesMock).toHaveBeenCalledTimes(2);
      expect(latestResult?.resolved).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(3);
      expect(latestResult?.resolved).toBe(true);
      expect(latestResult?.pages[0]?.id).toBe("page-1");
      expect(latestResult?.capabilitiesResolved).toBe(true);

      // The card has gone out: a hidden tab reads nothing again.
      hookPollWhileHidden = false;
      await renderHook();
      const pagesRead = fetchPagesMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchPagesMock).toHaveBeenCalledTimes(pagesRead);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      vi.useRealTimers();
    }
  });

  it("resumes polling when a hidden unavailable session is reopened", async () => {
    hookSuspendOnUnavailable = true;
    fetchPagesMock.mockRejectedValueOnce(
      Object.assign(new Error("runtime unavailable"), { status: 503 }),
    );
    await renderHook();
    expect(latestResult?.pages).toEqual([]);
    expect(fetchPagesMock).toHaveBeenCalledTimes(1);

    hookSuspendOnUnavailable = false;
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchPagesMock).toHaveBeenCalledTimes(2);
    expect(latestResult?.pages[0]?.id).toBe("page-1");
  });
});
