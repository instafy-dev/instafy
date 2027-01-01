// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatBrowserSessionState } from "../useChatBrowserSessionState";

type BrowserSessionState = ReturnType<typeof useChatBrowserSessionState>;

const setSessionRuntimeOverride = vi.fn();
const refreshRuntimeStatuses = vi.fn();
function TestHarness({ resultRef, userId = "user-1", projectId = "project-1", onHydrated, onBinding }: {
  resultRef: { current: BrowserSessionState | null }; userId?: string | null; projectId?: string;
  onHydrated?: (userId: string | null, runtimeId: string | null) => void;
  onBinding?: (projectId: string, resolved: string | null, exact: string | null) => void;
}) {
  resultRef.current = useChatBrowserSessionState({
    currentUserId: userId,
    activeConversationControllerId: "controller-conversation-1",
    activeConversationId: "conversation-1",
    activeProjectId: projectId,
    effectiveRuntimeId: null,
    preferredRuntimeId: null,
    refreshRuntimeStatuses,
    setSessionRuntimeOverride,
  });
  const { browserSessionStateHydrated, exactBrowserRuntimeId, resolvedBrowserRuntimeId } = resultRef.current;
  useEffect(() => {
    onBinding?.(projectId, resolvedBrowserRuntimeId, exactBrowserRuntimeId);
  }, [projectId, resolvedBrowserRuntimeId, exactBrowserRuntimeId, onBinding]);
  useEffect(() => {
    if (browserSessionStateHydrated) onHydrated?.(userId, exactBrowserRuntimeId);
  }, [browserSessionStateHydrated, exactBrowserRuntimeId, onHydrated, userId]);
  return null;
}

describe("useChatBrowserSessionState", () => {
  let container: HTMLDivElement;
  let root: Root;
  let resultRef: { current: BrowserSessionState | null };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.sessionStorage.clear();
    window.localStorage.clear();
    setSessionRuntimeOverride.mockClear();
    refreshRuntimeStatuses.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    resultRef = { current: null };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("tells a restored open from one made in this page", async () => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    window.sessionStorage.setItem(key, JSON.stringify({ open: true, runtimeId: "runtime-1", exactRuntimeId: "runtime-1" }));
    await act(async () => {
      root.render(<TestHarness resultRef={resultRef} />);
    });
    // Restored from storage: open, but never by this page.
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(false);

    await act(async () => {
      resultRef.current?.handleBrowserSessionOpenChange(false);
    });
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(false);
    await act(async () => {
      resultRef.current?.handleToggleBrowserSession();
    });
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(true);

    await act(async () => {
      resultRef.current?.handleBrowserSessionOpenChange(false);
    });
    await act(async () => {
      resultRef.current?.resumeBrowserSession("runtime-1");
    });
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(true);

    // Another scope starts over as restored.
    await act(async () => {
      root.render(<TestHarness resultRef={resultRef} projectId="project-2" />);
    });
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(false);
  });

  it("reopens a hidden browser session with its resolved runtime", async () => {
    await act(async () => {
      root.render(<TestHarness resultRef={resultRef} />);
    });

    await act(async () => {
      resultRef.current?.openBrowserSession("runtime-1");
    });
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("runtime-1");

    await act(async () => {
      resultRef.current?.handleBrowserSessionOpenChange(false);
    });
    expect(resultRef.current?.browserSessionOpen).toBe(false);
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(true);

    const revealToken = resultRef.current?.browserSessionExpandRequestToken ?? 0;
    await act(async () => {
      resultRef.current?.handleToggleBrowserSession();
    });
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("runtime-1");
    expect(resultRef.current?.browserSessionExpandRequestToken).toBeGreaterThan(revealToken);
  });

  // Studio opening the browser by itself for a card leaves the person in Chat.
  it("opens the browser on a machine without asking to show it when told not to", async () => {
    await act(async () => {
      root.render(<TestHarness resultRef={resultRef} />);
    });
    const before = resultRef.current?.browserSessionExpandRequestToken ?? 0;
    await act(async () => {
      resultRef.current?.resumeBrowserSession("runtime-1", { show: false });
    });
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("runtime-1");
    expect(resultRef.current?.browserSessionExpandRequestToken).toBe(before);
    // A press still asks to show it.
    await act(async () => {
      resultRef.current?.resumeBrowserSession("runtime-1");
    });
    expect(resultRef.current?.browserSessionExpandRequestToken).toBeGreaterThan(before);
  });

  it("distinguishes generic workspace preference from an exact tool-originated open", async () => {
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.openBrowserSession("generic-runtime"));
    expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
    await act(async () => window.dispatchEvent(new CustomEvent("instafy:browser-open", {
      detail: { runtimeId: "browser-runtime", conversationLocalId: "conversation-1" },
    })));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("browser-runtime");
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem("instafy:browser-session:user-1:project-1:conversation-1")!)).toMatchObject({
      runtimeId: "browser-runtime", exactRuntimeId: "browser-runtime",
    });
  });

  it.each(["observed", "resumed"])("keeps the %s exact browser after a hidden unavailable response", async (binding) => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => {
      if (binding === "observed") resultRef.current?.handleBrowserRuntimeIdResolved("saved-browser");
      else resultRef.current?.resumeBrowserSession("saved-browser");
    });
    await act(async () => resultRef.current?.handleBrowserSessionOpenChange(false));
    await act(async () => resultRef.current?.handleHiddenBrowserSessionUnavailable());

    expect(resultRef.current?.browserSessionOpen).toBe(false);
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved-browser");
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
    for (const storage of [window.sessionStorage, window.localStorage]) {
      expect(JSON.parse(storage.getItem(key)!)).toMatchObject({
        open: false, runtimeId: "saved-browser", exactRuntimeId: "saved-browser",
      });
    }

    await act(async () => resultRef.current?.handleToggleBrowserSession());
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved-browser");
    await act(async () => root.unmount());
    window.sessionStorage.clear();
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("saved-browser");
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved-browser");
  });

  it("moves a stale exact pin to the space's own browser once the modal re-pins it", async () => {
    // A pin to a browser that is gone: in a covered space the modal opens the
    // space's own live browser instead and reports it, which replaces the pin.
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    window.sessionStorage.setItem(key, JSON.stringify({ open: true, runtimeId: "gone-browser", exactRuntimeId: "gone-browser" }));
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("gone-browser");
    await act(async () => resultRef.current?.handleBrowserRuntimeIdResolved("space-machine"));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("space-machine");
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("space-machine");
    expect(setSessionRuntimeOverride).toHaveBeenLastCalledWith("space-machine");
    expect(JSON.parse(window.sessionStorage.getItem(key)!)).toMatchObject({ runtimeId: "space-machine", exactRuntimeId: "space-machine" });
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("space-machine");
  });

  it("clears an unavailable hidden runtime preference that was never confirmed", async () => {
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.openBrowserSession("preferred-runtime"));
    await act(async () => resultRef.current?.handleBrowserSessionOpenChange(false));
    await act(async () => resultRef.current?.handleHiddenBrowserSessionUnavailable());
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(false);
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBeNull();
    expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
  });

  it("pins an observed runtime and restores only explicitly recorded exact intent", async () => {
    window.sessionStorage.setItem("instafy:browser-session:user-1:project-1:conversation-1", JSON.stringify({ open: true, runtimeId: "old-preference" }));
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
    await act(async () => resultRef.current?.handleBrowserRuntimeIdResolved("observed-browser"));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("observed-browser");
    await act(async () => { resultRef.current?.handleBrowserSessionOpenChange(false); });
    await act(async () => resultRef.current?.handleToggleBrowserSession());
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("observed-browser");
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("observed-browser");
  });

  it("does not inherit legacy unscoped exact intent or hydrate while signed out", async () => {
    window.sessionStorage.setItem("instafy:browser-session:project-1:conversation-1", JSON.stringify({
      open: true, runtimeId: "legacy-browser", exactRuntimeId: "legacy-browser",
    }));
    await act(async () => root.render(<TestHarness resultRef={resultRef} userId={null} />));
    expect(resultRef.current?.browserSessionStateHydrated).toBe(false);
    await act(async () => resultRef.current?.resumeBrowserSession("signed-out-intent"));
    expect(resultRef.current?.browserSessionOpen).toBe(false);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.browserSessionStateHydrated).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBeNull();
    expect(resultRef.current?.browserSessionOpen).toBe(false);
  });

  it.each([{ userId: "user-2", projectId: "project-1" }, { userId: "user-1", projectId: "project-2" }])(
    "isolates saved exact intent and stale callbacks when identity changes: %j", async (next) => {
      await act(async () => root.render(<TestHarness resultRef={resultRef} />));
      await act(async () => resultRef.current?.handleBrowserRuntimeIdResolved("first-browser"));
      await act(async () => resultRef.current?.handleBrowserSessionOpenChange(false));
      const stale = resultRef.current!;
      const onBinding = vi.fn();
      await act(async () => root.render(<TestHarness resultRef={resultRef} {...next} onBinding={onBinding} />));
      expect(onBinding).toHaveBeenNthCalledWith(1, next.projectId, null, null);
      expect(resultRef.current?.browserSessionStateHydrated).toBe(true);
      expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
      expect(resultRef.current?.browserSessionOpen).toBe(false);
      setSessionRuntimeOverride.mockClear();
      await act(async () => {
        stale.handleBrowserRuntimeIdResolved("late-browser");
        stale.openBrowserSession("late-browser");
        stale.resumeBrowserSession("late-browser");
        stale.handleBrowserSessionOpenChange(true);
        stale.handleHiddenBrowserSessionUnavailable();
        stale.closeBrowserView();
      });
      expect(resultRef.current?.exactBrowserRuntimeId).toBeNull();
      expect(resultRef.current?.browserSessionOpen).toBe(false);
      expect(resultRef.current?.browserViewClosed).toBe(false);
      expect(setSessionRuntimeOverride).not.toHaveBeenCalled();
      expect(refreshRuntimeStatuses).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(`instafy:browser-session:${next.userId}:${next.projectId}:conversation-1`)).toBeNull();
      expect(window.localStorage.getItem(`instafy:browser-session:${next.userId}:${next.projectId}:conversation-1`)).toBeNull();
      await act(async () => resultRef.current?.handleBrowserRuntimeIdResolved("second-browser"));
      await act(async () => root.render(<TestHarness resultRef={resultRef} />));
      expect(resultRef.current?.exactBrowserRuntimeId).toBe("first-browser");
      // The stale close reached neither chat.
      expect(resultRef.current?.browserViewClosed).toBe(false);
      expect(resultRef.current?.browserSessionOpen).toBe(true);
      await act(async () => root.render(<TestHarness resultRef={resultRef} {...next} />));
      expect(resultRef.current?.exactBrowserRuntimeId).toBe("second-browser");
    },
  );
  it("restores the exact workspace binding after the browser tab has closed", async () => {
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.resumeBrowserSession("saved-browser"));
    await act(async () => root.unmount());
    window.sessionStorage.clear();
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.browserSessionStateHydrated).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved-browser");
    expect(resultRef.current?.browserSessionOpen).toBe(true);
  });

  it("keeps a live tab's binding ahead of another tab's saved selection", async () => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    window.sessionStorage.setItem(key, JSON.stringify({ runtimeId: "live", exactRuntimeId: "live" }));
    window.localStorage.setItem(key, JSON.stringify({ runtimeId: "other", exactRuntimeId: "other" }));
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("live");
  });

  it("can resume and save with local storage when session storage is blocked", async () => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    window.localStorage.setItem(key, JSON.stringify({ runtimeId: "saved", exactRuntimeId: "saved" }));
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => { throw new Error("Unavailable"); });
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved");
    await act(async () => resultRef.current?.resumeBrowserSession("next"));
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({ exactRuntimeId: "next" });
  });

  // The Browser tab's close: only the view closes. The machine stays bound and
  // nothing asks for runtimes again, so a turn Octo runs in that browser goes
  // on, and the view opens on that same browser when it comes back.
  it("closes the Browser view, keeping its machine, until the browser opens again", async () => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.resumeBrowserSession("octo-browser", { show: false }));
    setSessionRuntimeOverride.mockClear();
    await act(async () => resultRef.current?.closeBrowserView());

    expect(resultRef.current?.browserSessionOpen).toBe(false);
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(false);
    expect(resultRef.current?.browserViewClosed).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("octo-browser");
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("octo-browser");
    expect(refreshRuntimeStatuses).not.toHaveBeenCalled();
    expect(setSessionRuntimeOverride).not.toHaveBeenCalled();
    for (const storage of [window.sessionStorage, window.localStorage]) {
      expect(JSON.parse(storage.getItem(key)!)).toEqual({
        open: false, runtimeId: "octo-browser", exactRuntimeId: "octo-browser", closed: true,
      });
    }

    // A reload keeps it closed, its machine kept.
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.browserSessionStateHydrated).toBe(true);
    expect(resultRef.current?.browserSessionOpen).toBe(false);
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(false);
    expect(resultRef.current?.browserViewClosed).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("octo-browser");

    // Opening it again (the composer's Open browser) comes back on that browser, on screen.
    const before = resultRef.current?.browserSessionExpandRequestToken ?? 0;
    await act(async () => resultRef.current?.handleToggleBrowserSession());
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.browserViewClosed).toBe(false);
    expect(resultRef.current?.browserSessionOpenedInPage).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("octo-browser");
    expect(resultRef.current?.browserSessionExpandRequestToken).toBeGreaterThan(before);
    expect(JSON.parse(window.sessionStorage.getItem(key)!)).toEqual({
      open: true, runtimeId: "octo-browser", exactRuntimeId: "octo-browser",
    });
  });

  it.each([
    ["the composer's Open browser", (state: BrowserSessionState) => state.openBrowserSession(null)],
    ["a turn's Open browser button", () => window.dispatchEvent(new CustomEvent("instafy:browser-open", {
      detail: { runtimeId: "saved-browser", conversationLocalId: "conversation-1" },
    }))],
    ["a browser card's press", (state: BrowserSessionState) => state.resumeBrowserSession("saved-browser")],
    ["the browser view itself", (state: BrowserSessionState) => state.handleBrowserSessionOpenChange(true)],
  ])("opens a closed view again from %s", async (_way, open) => {
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.resumeBrowserSession("saved-browser"));
    await act(async () => resultRef.current?.closeBrowserView());
    expect(resultRef.current?.browserViewClosed).toBe(true);
    await act(async () => { open(resultRef.current!); });
    expect(resultRef.current?.browserSessionOpen).toBe(true);
    expect(resultRef.current?.browserViewClosed).toBe(false);
    expect(resultRef.current?.resolvedBrowserRuntimeId).toBe("saved-browser");
  });

  it("keeps a view closed from the view bar while the chat's panel is off screen, and in a new window", async () => {
    const key = "instafy:browser-session:user-1:project-1:conversation-1";
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    await act(async () => resultRef.current?.resumeBrowserSession("saved-browser"));
    const offScreen = resultRef.current!;
    // One of the chat's own tabs is in front: its panel is gone, its close still holds.
    await act(async () => root.unmount());
    offScreen.closeBrowserView();
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({ open: false, closed: true, exactRuntimeId: "saved-browser" });

    window.sessionStorage.clear();
    root = createRoot(container);
    await act(async () => root.render(<TestHarness resultRef={resultRef} />));
    expect(resultRef.current?.browserSessionOpen).toBe(false);
    expect(resultRef.current?.hasHiddenBrowserSession).toBe(false);
    expect(resultRef.current?.browserViewClosed).toBe(true);
    expect(resultRef.current?.exactBrowserRuntimeId).toBe("saved-browser");
  });

  it("never announces the previous account's runtime as hydrated under a new account", async () => {
    const onHydrated = vi.fn();
    for (const [userId, runtimeId] of [["user-1", "first"], ["user-2", "second"]]) {
      window.localStorage.setItem(`instafy:browser-session:${userId}:project-1:conversation-1`,
        JSON.stringify({ runtimeId, exactRuntimeId: runtimeId }));
    }
    await act(async () => root.render(<TestHarness resultRef={resultRef} onHydrated={onHydrated} />));
    onHydrated.mockClear();
    await act(async () => root.render(<TestHarness resultRef={resultRef} userId="user-2" onHydrated={onHydrated} />));
    expect(onHydrated).toHaveBeenCalledWith("user-2", "second");
    expect(onHydrated).not.toHaveBeenCalledWith("user-2", "first");
  });

});
