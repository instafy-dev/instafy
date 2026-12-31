// @vitest-environment jsdom

import { act, lazy, Suspense, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequireAuth } from "../RequireAuth";
import { StudioEntryBoundary, StudioEntryFrame } from "../StudioEntryFrame";

const auth = vi.hoisted(() => ({ loading: true, user: null as { id: string } | null }));
const loadProtectedPage = vi.fn(async () => ({ default: () => <p>Private workspace</p> }));

vi.mock("../../providers/AuthProvider", () => ({ useAuth: () => auth }));

function LoginDestination() {
  const location = useLocation();
  return <div data-testid="login-destination">{location.pathname}{location.search}</div>;
}

describe("RequireAuth entry handoff", () => {
  let container: HTMLDivElement;
  let root: Root;
  let ProtectedPage: ComponentType;

  const render = async (initialUrl = "/studio?projectId=project-1&from=landing", studio = false) => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[initialUrl]}>
          <Routes>
            <Route path="/studio" element={
              <RequireAuth pending={studio ? <StudioEntryFrame /> : undefined}>
                <Suspense fallback={<p>Loading protected bundle</p>}><ProtectedPage /></Suspense>
              </RequireAuth>
            } />
            <Route path="/login" element={<LoginDestination />} />
          </Routes>
        </MemoryRouter>,
      );
    });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    auth.loading = true;
    auth.user = null;
    loadProtectedPage.mockClear();
    ProtectedPage = lazy(loadProtectedPage);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    window.history.replaceState(null, "", "/");
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("shows one polite handoff with a swimming Octo while withholding private content and premature redirects", async () => {
    vi.useFakeTimers();
    await render();
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.getAttribute("aria-live")).toBe("polite");
    expect(container.textContent).toContain("Getting things ready…");
    expect(container.textContent).not.toContain("Instafy");
    expect(container.textContent).not.toContain("Private workspace");
    expect(container.querySelector('[data-testid="login-destination"]')).toBeNull();
    expect(loadProtectedPage).not.toHaveBeenCalled();
    expect(container.querySelector('[data-octo-motion="thinking"]')?.getAttribute("data-octo-animated"))
      .toBe("true");
    expect(container.querySelector('animate[data-octo-animation="tentacle"]')).not.toBeNull();
  });

  it("respects reduced-motion changes during loading and releases its listener when the session is ready", async () => {
    vi.useFakeTimers();
    let reducedMotion = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }));
    await render();

    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector('[data-octo-motion="thinking"]')?.getAttribute("data-octo-animated"))
      .toBe("false");
    expect(container.querySelector("animate, animateTransform")).toBeNull();
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(loadProtectedPage).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);

    await act(async () => {
      reducedMotion = false;
      listeners.forEach((listener) => listener());
    });
    expect(container.querySelector('[data-octo-animated="true"]')).not.toBeNull();
    expect(container.querySelector("animate, animateTransform")).not.toBeNull();

    await act(async () => {
      reducedMotion = true;
      listeners.forEach((listener) => listener());
    });
    expect(container.querySelector('[data-octo-animated="true"]')).toBeNull();
    expect(container.querySelector("animate, animateTransform")).toBeNull();
    expect(loadProtectedPage).not.toHaveBeenCalled();

    auth.loading = false;
    auth.user = { id: "user-1" };
    await render();
    expect(container.textContent).toBe("Private workspace");
    expect(container.querySelector('[data-testid="entry-loading-screen"]')).toBeNull();
    expect(listeners.size).toBe(0);
  });

  it.each([
    ["?conversationId=private-title", "Chat"],
    ["?panel=home&teamId=private-title", "Home"],
    ["?panel=settings&settingsTab=profile&name=private-title", "Your settings"],
    ["?panel=private-title", "Studio"],
  ])("reserves only an anonymous destination for %s until signed in", async (search, title) => {
    vi.useFakeTimers();
    await render("/studio" + search, true);
    const frame = container.querySelector('[data-testid="studio-entry-frame"]');
    expect(frame?.querySelector(".studio-entry-title")?.textContent).toBe(title);
    // The destination is the only text until the delayed status appears.
    expect(frame?.textContent).toBe(title);
    expect(Boolean(frame?.querySelector(".studio-chat-placeholder"))).toBe(title === "Chat");
    expect(frame?.querySelector("input,textarea,button,[contenteditable]")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(frame?.querySelector('[role="status"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(frame?.querySelector('[role="status"]')?.textContent).toBe("Opening Studio…");
    expect(loadProtectedPage).not.toHaveBeenCalled();
    auth.loading = false;
    auth.user = { id: "current" };
    await render("/studio" + search, true);
    expect(container.textContent).toBe("Private workspace");
    expect(loadProtectedPage).toHaveBeenCalledOnce();
  });

  it("opens a restored chat immediately without announcing a brief Studio wait", async () => {
    vi.useFakeTimers();
    const url = "/studio?conversationControllerId=restored";
    await render(url, true);
    await act(async () => vi.advanceTimersByTimeAsync(450));
    expect(container.querySelector('[role="status"]')).toBeNull();

    auth.loading = false;
    auth.user = { id: "current" };
    await render(url, true);
    expect(container.textContent).toBe("Private workspace");
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps one 500 ms timer and live region across startup stages", async () => {
    vi.useFakeTimers();
    const renderStage = (stage: string) => act(async () => root.render(
      <MemoryRouter initialEntries={["/studio"]}>
        <StudioEntryBoundary>
          {stage === "ready" ? <p>Workspace</p> : <StudioEntryFrame key={stage} />}
        </StudioEntryBoundary>
      </MemoryRouter>,
    ));
    await renderStage("auth");
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await renderStage("code");
    await act(async () => vi.advanceTimersByTimeAsync(299));
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Opening Studio…");
    await renderStage("space");
    expect(container.querySelector('[role="status"]')).toBe(status);
    await renderStage("ready");
    expect(container.textContent).toBe("Workspace");
  });

  it("opens protected content when the restored session is ready", async () => {
    await render();
    auth.loading = false;
    auth.user = { id: "user-1" };
    await render();

    expect(container.textContent).toBe("Private workspace");
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[data-testid="login-destination"]')).toBeNull();
    expect(loadProtectedPage).toHaveBeenCalledTimes(1);
  });

  it("retains the complete requested destination when a signed-out session resolves", async () => {
    await render();
    auth.loading = false;
    await render();

    const destination = container.querySelector('[data-testid="login-destination"]')?.textContent ?? "";
    expect(destination.startsWith("/login?")).toBe(true);
    expect(new URLSearchParams(destination.split("?")[1]).get("redirect"))
      .toBe("/studio?projectId=project-1&from=landing");
    expect(container.textContent).not.toContain("Private workspace");
    expect(container.querySelector('[data-testid="entry-loading-screen"]')).toBeNull();
    expect(loadProtectedPage).not.toHaveBeenCalled();
  });
  it("preserves notification event and account IDs through cold-start login", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const destination = `/studio?supportReportId=${id}&notificationEventId=${id}&notificationAccountId=${id}`;
    auth.loading = false;
    await render(destination);
    const login = container.querySelector('[data-testid="login-destination"]')?.textContent ?? "";
    expect(new URLSearchParams(login.split("?")[1]).get("redirect")).toBe(destination);
    expect(loadProtectedPage).not.toHaveBeenCalled();
  });

  it("keeps a direct Studio link for its owner but drops it before another login mounts the space", async () => {
    const url = "/studio?projectId=first-space&conversationControllerId=first-chat";
    const entry = { idx: 2, key: "visit", usr: { instafyFromChat: "source" } };
    window.history.replaceState(entry, "", url);
    const opened: string[] = [];
    function Destination() {
      const location = useLocation();
      opened.push(location.pathname + location.search);
      return null;
    }
    const open = async (id: string) => {
      auth.loading = false;
      auth.user = { id };
      await act(async () => root.render(
        <BrowserRouter key={id}><RequireAuth><Destination /></RequireAuth></BrowserRouter>,
      ));
    };
    await open("first");
    expect(opened).toEqual([url]);
    expect(window.history.state).toMatchObject(entry);
    opened.length = 0;
    await open("second");
    expect(opened).toEqual(["/studio"]);
    expect(window.history.state.idx).toBe(2);
  });

  it("does not pass a previous login's Studio destination to sign-in", async () => {
    window.history.replaceState({ idx: 0, instafyStudioOwner: "previous" }, "", "/studio?projectId=old");
    auth.loading = false;
    await render("/studio?projectId=old");
    const destination = container.querySelector('[data-testid="login-destination"]')?.textContent ?? "";
    expect(new URLSearchParams(destination.split("?")[1]).get("redirect")).toBe("/studio");
    expect(loadProtectedPage).not.toHaveBeenCalled();
  });

  it("strips a different account's notification before any protected resource renders", async () => {
    const account = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";
    const opened: string[] = [];
    loadProtectedPage.mockResolvedValueOnce({ default: function ProtectedDestination() {
      const location = useLocation();
      opened.push(`${location.pathname}${location.search}`);
      return <p>Private workspace</p>;
    } });
    auth.loading = false;
    auth.user = { id: other };
    await render(`/studio?projectId=${account}&conversationControllerId=${account}&notificationEventId=${account}&notificationAccountId=${account}`);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every((location) => location === "/studio")).toBe(true);
  });

});
