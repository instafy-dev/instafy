// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter, useLocation, useNavigate, type NavigateOptions } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HOME_LIST_STATE, useStudioListNavigation } from "../StudioListNavigation";
import { useStudioNavigation } from "../useStudioNavigation";

const savedUser = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
vi.mock("../../auth/accountSlots", () => ({
  currentAccountSlot: "default",
  storedAccount: () => ({ userId: savedUser }),
  storedAccounts: () => [],
}));
vi.mock("../../services/runtimeController/core", () => ({
  controllerBaseUrl: "https://controller.example.test", isAccountSwitchingAllowed: () => true,
}));

describe("list origins and visit state", () => {
  let root: Root;
  let container: HTMLDivElement;
  let navigate: ReturnType<typeof useNavigate>;
  let location: ReturnType<typeof useLocation>;
  let navigation: ReturnType<typeof useStudioListNavigation>;
  let user = "user-a";
  let open: ReturnType<typeof useStudioNavigation>;
  function Harness() {
    navigate = useNavigate(); location = useLocation();
    navigation = useStudioListNavigation(user);
    open = useStudioNavigation();
    return null;
  }
  const render = async () => { await act(async () => root.render(<BrowserRouter><Harness /></BrowserRouter>)); };
  const push = async (search: string, options?: NavigateOptions) => {
    await act(async () => { await navigate(`/studio?${search}`, options); });
  };
  const move = async (action: () => void) => {
    const key = location.key;
    await act(async () => { action(); await vi.waitFor(() => expect(window.history.state.key).not.toBe(key)); });
  };
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState({ idx: 0, key: "home" }, "", "/studio?panel=home&projectId=old-space");
    user = "user-a";
    container = document.createElement("div"); document.body.appendChild(container);
    root = createRoot(container); await render();
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks();
    vi.unstubAllEnvs(); localStorage.clear();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
  it("returns across spaces to the filtered, expanded Home visit and supports Forward", async () => {
    const state = { ...DEFAULT_HOME_LIST_STATE, teamFilter: "other-team", recentLimit: 72, activityPages: 3, needsExpanded: true };
    await act(async () => navigation.setState("home", state, DEFAULT_HOME_LIST_STATE));
    const homeScroll = navigation.scrollIdentity;
    await push("projectId=other-space&conversationControllerId=chat-b");
    expect(navigation.returnLabel).toBe("Back to Activity");
    const chatKey = location.key;
    await push("projectId=other-space&conversationControllerId=chat-b&conversationId=local-b", { replace: true, state: { instafyVisitKey: chatKey } });
    expect(navigation.returnLabel).toBe("Back to Activity");
    await move(navigation.returnToList);
    expect(location.search).toContain("panel=home");
    expect(navigation.getState("home", DEFAULT_HOME_LIST_STATE)).toEqual(state);
    expect(navigation.scrollIdentity).toBe(homeScroll);
    await move(() => { void navigate(1); });
    expect(navigation.returnLabel).toBe("Back to Activity");
  });
  it("walks back through nested references, including a canonicalized space switch, and supports Forward", async () => {
    await push("projectId=work&conversationControllerId=one");
    const first = navigation.rememberChat(location.key, { title: "Budget", space: "Work" });
    await act(async () => open({ kind: "conversation", projectId: "team", conversationControllerId: "two" }, { fromChatVisit: first }));
    expect(JSON.stringify(window.history.state)).not.toContain("Budget");
    const second = location.key;
    await push("projectId=team&conversationControllerId=two&conversationId=local", {
      replace: true, state: { ...location.state, instafyVisitKey: second },
    });
    expect(navigation.chatReturn).toMatchObject({ title: "Budget", space: "Work" });
    expect(navigation.returnLabel).toBeNull();
    const fromChatVisit = navigation.rememberChat(second, { title: "Invoices", space: null });
    await act(async () => open({ kind: "conversation", projectId: "team", conversationControllerId: "three" }, { fromChatVisit }));
    expect(navigation.chatReturn).toMatchObject({ title: "Invoices", space: null });
    await move(navigation.chatReturn!.onPress);
    expect(location.search).toContain("conversationControllerId=two");
    expect(navigation.chatReturn?.title).toBe("Budget");
    await move(navigation.chatReturn!.onPress);
    expect(location.search).toContain("conversationControllerId=one");
    expect(navigation.chatReturn).toBeNull();
    await move(() => { void navigate(1); });
    expect(navigation.chatReturn?.title).toBe("Budget");
  });

  it("keeps a reference across Files visits without changing browser Back or leaking it to another chat", async () => {
    await push("projectId=work&conversationControllerId=one");
    const fromChatVisit = navigation.rememberChat(location.key, { title: "Budget", space: "Work" });
    await act(async () => open({ kind: "conversation", projectId: "team", conversationControllerId: "two" }, { fromChatVisit }));
    await act(async () => open({ kind: "drawer", workspaceTab: "files" }));
    expect(navigation.chatReturn?.title).toBe("Budget");
    await act(async () => open({ kind: "drawer", workspaceTab: null }));
    expect(navigation.chatReturn?.title).toBe("Budget");
    await move(() => { void navigate(-1); });
    expect(location.search).toContain("workspaceTab=files");
    await move(() => { void navigate(1); });
    await move(navigation.chatReturn!.onPress);
    expect(location.search).toContain("conversationControllerId=one");
    await move(() => { void navigate(1); });
    await push("projectId=team&conversationControllerId=three", { state: { instafyResumeChat: true } });
    expect(navigation.chatReturn).toBeNull();
  });

  it("keeps the return path when an exact message gives way to the latest messages in that chat", async () => {
    await push("projectId=work&conversationControllerId=one");
    const fromChatVisit = navigation.rememberChat(location.key, { title: "Budget", space: null });
    const chat = { kind: "conversation", projectId: "work", conversationControllerId: "two" } as const;
    await act(async () => open({ ...chat, messageId: "older" }, { fromChatVisit, forceNewVisit: true }));
    expect(location.search).toContain("messageId=older");
    await act(async () => open(chat, { replace: true, fromChatVisit: navigation.chatReturn?.fromChatVisit }));
    expect(location.search).not.toContain("messageId");
    expect(navigation.chatReturn?.title).toBe("Budget");
    await move(navigation.chatReturn!.onPress);
    expect(location.search).toContain("conversationControllerId=one");
  });

  it("rejects a late reference when browser history has moved ahead of the Router", async () => {
    await push("projectId=space-a&conversationId=one");
    const source = location.key;
    const destination = { kind: "conversation", projectId: "team", conversationId: "two" } as const;
    window.history.replaceState({ idx: 0, key: "home" }, "", "/studio?panel=home");
    expect(navigation.rememberChat(source, { title: "Budget", space: "Work" })).toBeUndefined();
    await act(async () => open(destination, { fromChatVisit: source }));
    expect(window.location.search).toBe("?panel=home");
  });

  it("requires a reference from the current visit and drops return actions on account change", async () => {
    await push("projectId=space-a&conversationId=one");
    const chat = { title: "Private", space: null };
    const previous = navigation.rememberChat(location.key, chat);
    await push("projectId=space-a&conversationId=two");
    expect(navigation.chatReturn).toBeNull();
    expect(navigation.rememberChat(previous!, chat)).toBeUndefined();
    const fromChatVisit = navigation.rememberChat(location.key, chat);
    await act(async () => open({ kind: "conversation", projectId: "space-a", conversationId: "three" }, { fromChatVisit }));
    const back = navigation.chatReturn!.onPress;
    user = "user-b";
    await render();
    expect(navigation.chatReturn).toBeNull();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    back();
    expect(go).not.toHaveBeenCalled();
  });

  it("keeps Chats query and filter on Back, but starts a fresh visit clean", async () => {
    await push("projectId=space-a&workspaceTab=history&conversationId=chat-a");
    await act(async () => {
      navigation.setState("chat-query", "release", "");
      navigation.setState("chat-filter", "unread", "all");
    });
    await push("projectId=space-a&conversationId=chat-b");
    expect(navigation.returnLabel).toBe("Back to chats");
    await move(navigation.returnToList);
    expect(navigation.getState("chat-query", "")).toBe("release");
    expect(navigation.getState("chat-filter", "all")).toBe("unread");
    await push("projectId=space-a&workspaceTab=history");
    expect(navigation.getState("chat-query", "")).toBe("");
  });
  it("does not treat arbitrary settings or a direct chat as a list origin", async () => {
    await push("panel=settings&projectId=space-a");
    await push("projectId=space-a&conversationId=chat-a");
    expect(navigation.returnLabel).toBeNull();
  });
  it("clears state and rejects stale actions after account changes", async () => {
    await act(async () => navigation.setState("home", { ...DEFAULT_HOME_LIST_STATE, teamFilter: "private" }, DEFAULT_HOME_LIST_STATE));
    await push("projectId=space-b&conversationId=chat-b");
    const oldReturn = navigation.returnToList;
    user = "user-b"; await render();
    expect(navigation.returnLabel).toBeNull();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    oldReturn(); expect(go).not.toHaveBeenCalled();
    await push("panel=home");
    expect(navigation.getState("home", DEFAULT_HOME_LIST_STATE)).toEqual(DEFAULT_HOME_LIST_STATE);
  });

  it("remembers opened chats across teams by ID, rather than Home's retained conversation or activity time", async () => {
    await push("projectId=space-a&conversationControllerId=chat-a");
    await push("panel=home&projectId=space-a&conversationControllerId=retained");
    await push("projectId=space-b&conversationControllerId=chat-b&panel=chat");
    expect(navigation.recentChatKeys).toEqual([JSON.stringify(["space-b", "chat-b"]), JSON.stringify(["space-a", "chat-a"])]);
    await push("projectId=space-a&conversationControllerId=chat-a");
    expect(navigation.recentChatKeys).toEqual([JSON.stringify(["space-a", "chat-a"]), JSON.stringify(["space-b", "chat-b"])]);
    user = "user-b"; await render();
    expect(navigation.recentChatKeys).toEqual([JSON.stringify(["space-a", "chat-a"])]);
    // The new account may visit the current URL, but inherits no other team's history.
  });
  it("restores Home's visit order after reload and follows a different tab without rewriting its visit", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://test.example.test");
    user = savedUser;
    await render();
    const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const conversationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await push(`projectId=${projectId}&conversationControllerId=${conversationId}`);
    await push(`panel=home&projectId=${projectId}&conversationControllerId=${other}`);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(navigation.recentChatKeys).toEqual([JSON.stringify([projectId, conversationId])]);
    const key = Object.keys(localStorage).find(name => name.startsWith("instafy.recentChats."))!;
    const stored = JSON.stringify([{ projectId, conversationId: other, visitedAt: Date.now() }]);
    localStorage.setItem(key, stored);
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(navigation.recentChatKeys).toEqual([JSON.stringify([projectId, other])]);
    expect(localStorage.getItem(key)).toBe(stored);
  });

  it("guards double presses and actions from a stale browser entry", async () => {
    await push("projectId=space-b&conversationId=chat-b");
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    navigation.returnToList(); navigation.returnToList();
    expect(go).toHaveBeenCalledTimes(1);
    window.history.pushState({ idx: 2, key: "ahead" }, "", "/studio?panel=settings");
    navigation.returnToList(); expect(go).toHaveBeenCalledTimes(1);
  });

  it("keeps a visit in memory when the browser refuses writes, including an effect replay", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://test.example.test");
    const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const conversationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    user = savedUser;
    await act(async () => root.unmount());
    window.history.replaceState({ idx: 0, key: "chat" }, "", `/studio?projectId=${projectId}&conversationControllerId=${conversationId}`);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage blocked"); });
    root = createRoot(container);
    await act(async () => root.render(<StrictMode><BrowserRouter><Harness /></BrowserRouter></StrictMode>));
    await push("panel=home");
    expect(navigation.recentChatKeys).toEqual([JSON.stringify([projectId, conversationId])]);
  });
});
