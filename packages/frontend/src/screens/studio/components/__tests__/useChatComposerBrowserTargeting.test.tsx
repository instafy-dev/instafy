// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatComposerBrowserTargeting } from "../useChatComposerBrowserTargeting";
import type { BrowserTransport } from "../usePersonalBrowserBridge";

const browserPages = [
  {
    id: "shared-page-1",
    url: "https://example.com/",
    host: "example.com",
    label: "Example",
    title: "Example",
    lastReferencedAt: 1,
    isActive: true,
  },
];
const blankBrowserPage = {
  id: "shared-page-blank",
  url: "about:blank",
  host: "",
  label: "New tab",
  title: null,
  lastReferencedAt: 2,
  isActive: false,
};

const { focusPageMock, useBrowserSessionPagesMock } = vi.hoisted(() => ({
  focusPageMock: vi.fn(async () => true),
  useBrowserSessionPagesMock: vi.fn(),
}));

vi.mock("../useBrowserSessionPages", () => ({
  useBrowserSessionPages: useBrowserSessionPagesMock,
}));

type HookResult = ReturnType<typeof useChatComposerBrowserTargeting>;

describe("useChatComposerBrowserTargeting", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latestResult: HookResult | null;
  const focusInput = vi.fn();
  const openBrowserSession = vi.fn();
  const requestBrowserSessionExpand = vi.fn();
  const showStatus = vi.fn();

  function Harness({ browserTransport, pagesActive, pollWhileHidden }: {
    browserTransport: BrowserTransport;
    pagesActive?: boolean;
    pollWhileHidden?: boolean;
  }) {
    latestResult = useChatComposerBrowserTargeting({
      activeConversationId: "conversation-1",
      activeProjectId: "project-1",
      browserSessionOpen: true,
      browserSessionId: "browser-surface-1",
      sharedBrowserActivated: true,
      browserTransport,
      focusInput,
      hasHiddenBrowserSession: false,
      onHiddenBrowserSessionUnavailable: vi.fn(),
      openBrowserSession,
      preferredBrowserRuntimeId: "runtime-1",
      requestBrowserSessionExpand,
      resolvedBrowserRuntimeId: "runtime-1",
      showStatus,
      sharedBrowserPagesActive: pagesActive,
      sharedBrowserPagesPollWhileHidden: pollWhileHidden,
    });
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latestResult = null;
    focusInput.mockClear();
    focusPageMock.mockClear();
    openBrowserSession.mockClear();
    requestBrowserSessionExpand.mockClear();
    showStatus.mockClear();
    useBrowserSessionPagesMock.mockClear();
    useBrowserSessionPagesMock.mockReturnValue({
      pages: [blankBrowserPage, ...browserPages],
      resolved: true,
      focusPage: focusPageMock,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  // Where a message goes is the chat's own tab now (chatBrowserTarget in
  // chatBrowserTab.ts), never the tab in front: this hook only reads the tabs.
  it("exposes live Shared pages and supports Shared page selection", async () => {
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });

    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        browserSessionId: "browser-surface-1",
        includePlaceholder: true,
      }),
    );
    expect(latestResult?.sharedBrowserChromePages).toEqual([
      blankBrowserPage,
      ...browserPages,
    ]);
    expect(latestResult?.sharedBrowserChromeResolved).toBe(true);
    expect(latestResult).not.toHaveProperty("preferredBrowserPage");
    expect(latestResult).not.toHaveProperty("sharedBrowserBindingPage");

    await act(async () => {
      await latestResult?.handleSelectBrowserSessionPage("shared-page-1");
    });
    expect(focusPageMock).toHaveBeenCalledWith("shared-page-1");
  });

  it("reads the pages only while the browser view is opening or live", async () => {
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });
    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, pollPages: true }));
    await act(async () => {
      root.render(<Harness browserTransport="shared" pagesActive={false} />);
    });
    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, pollPages: false }));
  });

  // A card opening the browser by itself with Studio's tab hidden waits on the
  // tabs (ChatPanel's `browserCardOpening`), and its turn takes the chat's tab
  // only from tabs read after it began: when they were read, and a way to read
  // them again.
  it("reads the pages in a hidden tab only while a card opens the browser, and says when they were read", async () => {
    const refresh = vi.fn(async () => true);
    useBrowserSessionPagesMock.mockReturnValue({ pages: browserPages, resolved: true, readAtMs: 1_234, refresh, focusPage: focusPageMock });
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });
    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(expect.objectContaining({ pollWhileHidden: false }));
    await act(async () => {
      root.render(<Harness browserTransport="shared" pollWhileHidden />);
    });
    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(expect.objectContaining({ pollWhileHidden: true }));
    expect(latestResult?.sharedBrowserChromeReadAtMs).toBe(1_234);
    await act(async () => { await latestResult?.refreshSharedBrowserPages(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    // A view that is off reads nothing, also when asked.
    await act(async () => {
      root.render(<Harness browserTransport="shared" pagesActive={false} pollWhileHidden />);
    });
    await act(async () => { await latestResult?.refreshSharedBrowserPages(); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("clears and blocks Shared page targeting after switching to Personal", async () => {
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });
    await act(async () => {
      latestResult?.handlePrepareNewBrowserSession();
    });
    expect(latestResult?.pendingBrowserLaunchMode).toBe("new_page");

    await act(async () => {
      root.render(<Harness browserTransport="personal" />);
    });

    expect(useBrowserSessionPagesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );
    expect(latestResult?.sharedBrowserChromePages).toEqual([
      blankBrowserPage,
      ...browserPages,
    ]);
    expect(latestResult?.pendingBrowserLaunchMode).toBeNull();

    await act(async () => {
      latestResult?.setPendingBrowserLaunchMode("new_page");
      latestResult?.handlePrepareNewBrowserSession();
      await latestResult?.handleSelectBrowserSessionPage("shared-page-1");
    });

    expect(latestResult?.pendingBrowserLaunchMode).toBeNull();
    expect(focusPageMock).not.toHaveBeenCalled();
  });

  // The person's pick of a tab makes it their chat's tab (chatBrowserTab.ts),
  // which takes it from the chat it was. A pick the browser refused (someone
  // else drives it) moved nothing, so it must not count.
  it("says whether the person's pick of a tab reached the browser", async () => {
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });
    let focused: unknown = null;
    await act(async () => { focused = await latestResult?.handleSelectBrowserSessionPage("shared-page-1"); });
    expect(focused).toBe(true);
    focusPageMock.mockResolvedValueOnce(false);
    await act(async () => { focused = await latestResult?.handleSelectBrowserSessionPage("shared-page-1"); });
    expect(focused).toBe(false);
    focusPageMock.mockRejectedValueOnce(new Error("Shared Browser control is held by another participant"));
    await act(async () => { focused = await latestResult?.handleSelectBrowserSessionPage("shared-page-1"); });
    expect(focused).toBe(false);
  });

  // A chat's first browser turn gets a tab of its own where the browser opens
  // one. Until the browser said whether it can, that is not known: never
  // taken for "it cannot", which would bind the turn to the page on screen.
  it("says whether the browser opens a chat's own tab only once the browser said so", async () => {
    const controls = { navigate: true, history: true, reload: true, focusPage: true };
    const canOpen = async (value: Record<string, unknown>) => {
      useBrowserSessionPagesMock.mockReturnValue({ pages: browserPages, resolved: true, focusPage: focusPageMock, ...value });
      await act(async () => {
        root.render(<Harness browserTransport="shared" />);
      });
      return latestResult?.sharedBrowserCanOpenPage;
    };
    expect(await canOpen({ capabilities: null, capabilitiesResolved: false })).toBeNull();
    // A reading that failed and is read again.
    expect(await canOpen({ capabilities: null, capabilitiesResolved: true })).toBeNull();
    expect(await canOpen({ capabilities: { controls: { ...controls, newPage: true } }, capabilitiesResolved: true })).toBe(true);
    // An older browser.
    expect(await canOpen({ capabilities: { controls }, capabilitiesResolved: true })).toBe(false);
    expect(await canOpen({ capabilities: null, capabilitiesResolved: true, capabilitiesUnsupported: true })).toBe(false);
  });

  it("describes a pending request without changing the current page and lets it be canceled", async () => {
    await act(async () => {
      root.render(<Harness browserTransport="shared" />);
    });
    await act(async () => {
      latestResult?.handlePrepareNewBrowserSession();
    });
    expect(latestResult?.pendingBrowserLaunchMode).toBe("new_page");
    expect(focusPageMock).not.toHaveBeenCalled();
    expect(showStatus).toHaveBeenLastCalledWith(
      "Your next AI message will request a new tab while keeping the existing pages available.",
      "info",
      3000,
    );
    expect(focusInput).toHaveBeenLastCalledWith({ force: true });

    await act(async () => {
      latestResult?.handleClearPendingNewBrowserSession();
    });
    expect(latestResult?.pendingBrowserLaunchMode).toBeNull();
    expect(showStatus).toHaveBeenLastCalledWith(
      "New tab request canceled. Existing browser pages are unchanged.",
      "info",
      2500,
    );
  });
});
