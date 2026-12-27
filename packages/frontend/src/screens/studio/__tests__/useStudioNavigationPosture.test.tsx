// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isWorkspaceLoadingChats,
  resolveMobileOverviewSection,
  resolveTopbarLocation,
  resolveWorkspaceEmptyState,
  useStudioNavigationPosture,
} from "../useStudioNavigationPosture";
import { createTabForPanel, type WorkspaceTabState } from "../../../workspace/workspaceTabFactories";

function NavigationPosture() {
  const posture = useStudioNavigationPosture();
  return <output>{JSON.stringify(posture)}</output>;
}

describe("useStudioNavigationPosture", () => {
  let container: HTMLDivElement;
  let root: Root;
  let width: number;
  let touch: boolean;
  let mediaListeners: Map<(event: MediaQueryListEvent) => void, string>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    width = 390;
    touch = true;
    mediaListeners = new Map();
    window.localStorage.clear();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        const minWidth = query.match(/min-width:\s*(\d+)px/);
        return minWidth ? width >= Number(minWidth[1]) : touch;
      },
      media: query,
      addEventListener: (_event: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.set(listener, query),
      removeEventListener: (_event: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.delete(listener),
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    { label: "phone", viewportWidth: 390, touchInput: true, composerNavigation: true },
    { label: "narrow mouse browser", viewportWidth: 390, touchInput: false, composerNavigation: true },
    { label: "narrow tablet", viewportWidth: 820, touchInput: true, composerNavigation: true },
    { label: "narrow desktop window", viewportWidth: 899, touchInput: false, composerNavigation: true },
    { label: "desktop breakpoint", viewportWidth: 900, touchInput: false, composerNavigation: false },
    { label: "wide touch screen", viewportWidth: 1280, touchInput: true, composerNavigation: false },
  ])("routes $label navigation to the matching surface", async ({ viewportWidth, touchInput, composerNavigation }) => {
    width = viewportWidth;
    touch = touchInput;
    await act(async () => root.render(<NavigationPosture />));
    const posture = JSON.parse(container.textContent ?? "{}");
    expect(posture.showComposerNavigationButton).toBe(composerNavigation);
    expect(posture.isLargeScreen).toBe(viewportWidth >= 900);
    expect(posture.showTouchBottomDock).toBe(viewportWidth < 900 && touchInput);
    expect(posture.showComposerHomeButton).toBe(false);
    expect(posture.showTopbarHomeButton).toBe(false);
    expect(posture.touchLikeInput).toBe(touchInput);
  });

  it("moves navigation when resizing across the sidebar breakpoint", async () => {
    touch = false;
    await act(async () => root.render(<NavigationPosture />));
    expect(JSON.parse(container.textContent ?? "{}").showComposerNavigationButton).toBe(true);
    width = 1200;
    await act(async () => {
      mediaListeners.forEach((query, listener) => listener({ matches: window.matchMedia(query).matches } as MediaQueryListEvent));
    });
    expect(JSON.parse(container.textContent ?? "{}").showComposerNavigationButton).toBe(false);
  });
});

describe("Studio overview destination policy", () => {
  it("reserves the destination bar for Home, Spaces and the full Chats overview", () => {
    expect(resolveMobileOverviewSection(createTabForPanel("home"), null)).toBe("home");
    expect(resolveMobileOverviewSection(createTabForPanel("projects"), null)).toBe("projects");
    expect(resolveMobileOverviewSection(createTabForPanel("chat"), "history")).toBe("chat");
    expect(resolveMobileOverviewSection(null, "history")).toBe("chat");
  });

  it("never adds a bottom row to an empty chat, conversation, job or editor/detail", () => {
    for (const panel of ["chat", "code", "settings"] as const) {
      expect(resolveMobileOverviewSection(createTabForPanel(panel), null)).toBeNull();
    }
    const shared = { id: "fixture", title: "Fixture", closable: true, dirty: false, badge: null, draggable: true };
    const details: WorkspaceTabState[] = [
      { ...shared, kind: "conversation", conversationId: "chat-a" },
      { ...shared, kind: "jobThread", conversationId: "chat-a", jobId: "job-a" },
      { ...shared, kind: "file", panel: "code", fileId: "file-a", filePath: "a.txt" },
      { ...shared, kind: "explorer", rootPath: "/" },
      { ...shared, kind: "gitDiff", path: "a.txt", commitRange: null },
    ];
    for (const tab of details) expect(resolveMobileOverviewSection(tab, null)).toBeNull();
    expect(resolveMobileOverviewSection(null, null)).toBeNull();
  });

  it("lets the visible drawer override an underlying overview or conversation", () => {
    const home = createTabForPanel("home");
    expect(resolveMobileOverviewSection(home, "history")).toBe("chat");
    expect(resolveMobileOverviewSection(home, "files")).toBeNull();
    expect(resolveMobileOverviewSection(home, "sourceControl")).toBeNull();
    expect(resolveMobileOverviewSection(home, "workspaces")).toBeNull();
  });

});

describe("resolveWorkspaceEmptyState", () => {
  const base = { hasActiveTab: false, conversationTabsReady: false, restoringChat: false, historyError: false, projectAccessBlocked: false };

  it("paints a quiet frame while a space's conversation tabs are still hydrating", () => {
    expect(resolveWorkspaceEmptyState(base)).toBe("hydrating");
  });

  it("keeps the composer while the selected chat is still being restored after history arrives", () => {
    const restoring = { ...base, conversationTabsReady: true, restoringChat: true };
    expect(resolveWorkspaceEmptyState(restoring)).toBe("hydrating");
    expect(resolveWorkspaceEmptyState({ ...restoring, hasActiveTab: true })).toBeNull();
    expect(resolveWorkspaceEmptyState({ ...restoring, historyError: true })).toBe("empty");
  });

  it("keeps the real empty state once tabs are ready and none is open", () => {
    expect(resolveWorkspaceEmptyState({ ...base, conversationTabsReady: true })).toBe("empty");
  });

  it("drops the quiet frame when the history fetch failed, since nothing will resolve it", () => {
    expect(resolveWorkspaceEmptyState({ ...base, historyError: true })).toBe("empty");
    expect(resolveWorkspaceEmptyState({ ...base, conversationTabsReady: true, historyError: true })).toBe("empty");
  });

  it("never applies while a tab is active or access is blocked", () => {
    expect(resolveWorkspaceEmptyState({ ...base, hasActiveTab: true })).toBeNull();
    expect(resolveWorkspaceEmptyState({ ...base, hasActiveTab: true, conversationTabsReady: true })).toBeNull();
    expect(resolveWorkspaceEmptyState({ ...base, hasActiveTab: true, historyError: true })).toBeNull();
    expect(resolveWorkspaceEmptyState({ ...base, projectAccessBlocked: true })).toBeNull();
    expect(resolveWorkspaceEmptyState({ ...base, historyError: true, projectAccessBlocked: true })).toBeNull();
  });
});

describe("isWorkspaceLoadingChats", () => {
  it("names a chat route still hydrating as loading the space's chats", () => {
    expect(isWorkspaceLoadingChats("hydrating", "chat")).toBe(true);
  });

  it("stays neutral for other routes and once the space has settled", () => {
    expect(isWorkspaceLoadingChats("hydrating", "secrets")).toBe(false);
    expect(isWorkspaceLoadingChats("hydrating", "settings")).toBe(false);
    expect(isWorkspaceLoadingChats("empty", "chat")).toBe(false);
    expect(isWorkspaceLoadingChats(null, "chat")).toBe(false);
  });
});

describe("resolveTopbarLocation", () => {
  it("names a chat while a chat route is still loading the space's chats", () => {
    expect(resolveTopbarLocation({ drawerOverlay: null, loadingChats: true })).toBe("chat");
    expect(resolveTopbarLocation({ drawerOverlay: "workspaces", loadingChats: true })).toBe("chat");
  });

  it("lets an open drawer name itself over a loading chat", () => {
    expect(resolveTopbarLocation({ drawerOverlay: "files", loadingChats: true })).toBe("files");
    expect(resolveTopbarLocation({ drawerOverlay: "history", loadingChats: true })).toBe("history");
    expect(resolveTopbarLocation({ drawerOverlay: "sourceControl", loadingChats: false })).toBe("sourceControl");
  });

  it("leaves the header to the active tab or the space otherwise", () => {
    expect(resolveTopbarLocation({ drawerOverlay: null, loadingChats: false })).toBeNull();
    expect(resolveTopbarLocation({ drawerOverlay: "workspaces", loadingChats: false })).toBeNull();
  });
});
