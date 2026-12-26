// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createContext, useCallback, useContext, useReducer, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  conversationsReducer, createInitialConversation, createInitialState, type ConversationsAction, type ConversationsState,
} from "../../conversations/conversationState";
import type { ChatMessage, StudioPanel } from "../studio/types";
import type { LeftDrawerPanel } from "../useStudioLayoutChromeState";

const { listMessages, chatList } = vi.hoisted(() => ({ listMessages: vi.fn(), chatList: { isIn: true } }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { core: { enabled: true }, conversations: { listMessages } } }));

const SPACE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GONE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const noop = () => {};

type Page = {
  state: ConversationsState;
  dispatch: (action: ConversationsAction) => void;
  panel: StudioPanel;
  setPanel: (panel: StudioPanel) => void;
};
const PageContext = createContext<Page | null>(null);
const usePage = () => useContext(PageContext)!;
const workspace = { files: [] };
vi.mock("../../conversations/ConversationsProvider", () => ({
  useConversations: () => {
    const { state, dispatch } = usePage();
    return {
      conversations: state.conversations, activeConversationId: state.activeId, projectKey: state.projectKey,
      activeConversation: state.conversations.find((chat) => chat.localId === state.activeId) ?? null,
      remoteConversationHistoryResolved: chatList.isIn,
      selectConversation: (id: string) => dispatch({ type: "SELECT", id }),
      markConversationRead: (id: string) => dispatch({ type: "MARK_READ", id }),
      createConversation: () => { throw new Error("Nothing here makes a chat"); },
    };
  },
}));
vi.mock("../../projects/useProject", () => ({ useProject: () => ({ activeProjectId: SPACE }) }));
vi.mock("../../workspace/useWorkspace", () => ({
  useWorkspaceUi: () => { const { panel, setPanel } = usePage(); return { activePanel: panel, setActivePanel: setPanel }; },
}));
vi.mock("../../code/useCode", () => ({ useCode: () => ({ workspace, setActiveFile: noop }) }));

import { useConversationHistoryState } from "../../conversations/useConversationHistoryState";
import { WorkspaceTabsProvider, useWorkspaceTabs } from "../../workspace/WorkspaceTabsProvider";
import { useRequestedChatLookup } from "../useRequestedChatLookup";
import { useStudioLayoutWorkspaceRouting } from "../useStudioLayoutWorkspaceRouting";

function historyPage(content: string) {
  return {
    messages: [{
      id: "message-1", conversationId: GONE, projectId: SPACE, sessionId: null, promptId: null, runId: null,
      role: "assistant", content, metadata: null, createdAt: "2026-12-25T12:00:00.000Z",
    }],
    nextCursor: null, hasMore: false,
  };
}

describe("a chat that is gone, or not this person's to read", () => {
  let root: Root;
  let container: HTMLDivElement;
  let queryClient: QueryClient;
  let page: Page;
  let openTabs: ReturnType<typeof useWorkspaceTabs>;
  let goTo: ReturnType<typeof useNavigate>;
  let shown: Set<string | undefined>;
  let onUnavailable: ReturnType<typeof vi.fn<() => void>>;
  let findConversation: ReturnType<typeof vi.fn<(controllerId: string) => Promise<boolean>>>;
  let openFileTab: ReturnType<typeof useWorkspaceTabs>["openFileTab"];

  function Workspace() {
    const { state, dispatch, panel } = usePage();
    const tabs = useWorkspaceTabs(), location = useLocation(), navigate = useNavigate();
    openTabs = tabs;
    goTo = navigate;
    openFileTab = tabs.openFileTab;
    const [drawer, setDrawer] = useState<LeftDrawerPanel | null>(null);
    const active = state.conversations.find((chat) => chat.localId === state.activeId) ?? null;
    const setConversationControllerId = useCallback((id: string, controllerId: string | null) =>
      dispatch({ type: "SET_CONTROLLER", id, controllerId }), [dispatch]);
    const replaceMessages = useCallback((id: string, messages: ChatMessage[]) =>
      dispatch({ type: "REPLACE", id, messages }), [dispatch]);
    const selectConversation = useCallback((id: string) => dispatch({ type: "SELECT", id }), [dispatch]);
    const { messages } = useConversationHistoryState({
      activeConversation: active, currentUserId: "me", runs: {}, setConversationControllerId, replaceMessages,
    });
    const tab = tabs.activeTab;
    shown.add(tab?.id);
    useStudioLayoutWorkspaceRouting({
      activeConversationControllerId: active?.controllerId ?? null, activeConversationId: state.activeId,
      activePanel: panel, activeProjectId: SPACE,
      activeWorkspaceGitReviewReturnTabId: tab?.kind === "gitReview" ? tab.returnTabId : null,
      activeWorkspaceReviewTabId: tab?.kind === "gitReview" ? tab.id : null,
      activeWorkspaceTabConversationId: tab?.kind === "jobThread" ? tab.conversationId : null,
      activeWorkspaceTabId: tab?.id ?? null, activeWorkspaceTabJobId: tab?.kind === "jobThread" ? tab.jobId : null,
      activeWorkspaceTabKind: tab?.kind ?? null, activeWorkspaceTabPanel: tab?.kind === "panel" ? tab.panel : null,
      conversationTabsReady: tabs.conversationTabsReady, consumeUrlNavigation: tabs.consumeUrlNavigation,
      conversations: state.conversations, conversationsProjectKey: state.projectKey,
      focusWorkspaceTab: tabs.focusTab, isLargeScreen: false, leftDrawer: drawer,
      locationPathname: location.pathname, locationSearch: location.search, locationKey: location.key,
      locationState: location.state, navigate,
      openConversationTab: tabs.openConversationTab, openJobThreadTab: tabs.openJobThreadTab, openPanelTab: tabs.openPanelTab,
      peekUrlNavigation: tabs.peekUrlNavigation, projectReadyForWorkspace: true, requestUrlNavigation: tabs.requestUrlNavigation,
      restoreGitReviewTab: tabs.restoreGitReviewTab, selectConversation, setConversationControllerId,
      setIsProjectLauncherOpen: noop, setLeftDrawer: setDrawer, setMobileSidebarOpen: noop, workspaceTabs: tabs.tabs,
    });
    // As in StudioLayout: say so, then name the chat on screen again.
    useRequestedChatLookup({
      search: location.search, ready: true, conversations: state.conversations, findConversation,
      onUnavailable: () => {
        onUnavailable();
        navigate(`/studio?projectId=${SPACE}&conversationId=${active?.localId}${
          active?.controllerId ? `&conversationControllerId=${active.controllerId}` : ""}`, { replace: true });
      },
    });
    return <>{messages.map((message) => message.content).join("|")}</>;
  }

  function Fixture({ initial, children }: { initial: ConversationsState; children: ReactNode }) {
    const [state, dispatch] = useReducer(conversationsReducer, initial);
    const [panel, setPanel] = useState<StudioPanel>("chat");
    page = { state, dispatch, panel, setPanel };
    return <PageContext.Provider value={page}>{children}</PageContext.Provider>;
  }

  const wait = (milliseconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
  const open = async (address: string, state: () => ConversationsState = () => createInitialState(SPACE)) => {
    window.history.replaceState(null, "", `/studio?projectId=${SPACE}${address}`);
    const initial = state();
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        <BrowserRouter><Fixture initial={initial}><WorkspaceTabsProvider conversationWorkspaceUserId="me"><Workspace /></WorkspaceTabsProvider></Fixture></BrowserRouter>
      </QueryClientProvider>,
    ));
    await wait(200);
  };
  const address = () => Object.fromEntries(new URLSearchParams(window.location.search));
  const chat = (localId: string) => page.state.conversations.find((entry) => entry.localId === localId);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    localStorage.clear();
    listMessages.mockReset();
    onUnavailable = vi.fn<() => void>();
    shown = new Set();
    findConversation = vi.fn<(controllerId: string) => Promise<boolean>>().mockResolvedValue(false);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    chatList.isIn = true;
    vi.useRealTimers();
    container.remove();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    delete window.__INSTAFY_WORKSPACE_TABS_DEBUG__;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    ["a link to it", `&conversationControllerId=${GONE}`, "access_denied"],
    ["a reload of its page", `&conversationControllerId=${GONE}&conversationId=mine`, "not_found"],
  ])("is asked for once from %s, and leaves a new chat", async (_case, search, answer) => {
    listMessages.mockResolvedValue(answer);
    await open(search);
    await wait(30_000);

    expect(listMessages).toHaveBeenCalledOnce();
    expect(onUnavailable).toHaveBeenCalledOnce();
    const localId = search.includes("mine") ? "mine" : GONE;
    expect(address()).toEqual({ projectId: SPACE, conversationId: localId });
    expect(page.state.activeId).toBe(localId);
    expect(chat(localId)).toMatchObject({ title: "New chat", controllerId: null, unavailableControllerId: GONE });
  });

  it("closes under someone who has it open, and keeps what they were writing", async () => {
    const stored = () => JSON.stringify({ ...localStorage, ...sessionStorage });
    const reviewDraft = { sourceMessageId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", mode: "review" as const };
    listMessages.mockResolvedValueOnce(historyPage("The menu is set."));
    await open(`&conversationControllerId=${GONE}&conversationId=dinner`, () => ({
      projectKey: SPACE, activeId: "dinner", sequence: 3, runMap: { "run-1": "dinner", "run-2": "other" },
      conversations: [
        { ...createInitialConversation({ localId: "other", controllerId: OTHER }), title: "Other" },
        {
          ...createInitialConversation({ localId: "dinner", controllerId: GONE }), title: "Spring dinner",
          visibility: "private", draft: "Soup, I would say", reviewDraft, startedByOther: true, threadKind: "automation",
          pendingRunIds: ["run-1"], hasRemoteMessages: true,
        },
      ],
    }));
    expect(container.textContent).toBe("The menu is set.");
    act(() => openFileTab({ id: "file:guests.md", path: "guests.md", label: "guests.md" }));
    expect(stored()).toContain("guests.md");

    listMessages.mockResolvedValue("access_denied");
    await wait(30_000);
    expect(listMessages).toHaveBeenCalledTimes(2);
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(container.textContent).toBe("");
    expect(address()).toEqual({ projectId: SPACE, conversationId: "dinner" });
    // A new chat, shown to nobody the words were not meant for.
    expect(chat("dinner")).toMatchObject({
      title: "New chat", controllerId: null, visibility: "private", draft: "Soup, I would say", messages: [],
      threadKind: null, pendingRunIds: [], hasRemoteMessages: false,
      // What they chose for that message goes with it: it must not turn into one that may edit files.
      reviewDraft,
    });
    // The names of the files they had open beside it go.
    expect(stored()).not.toContain("guests.md");
    expect(chat("dinner")?.startedByOther).toBeUndefined();
    expect(page.state.runMap).toEqual({ "run-2": "other" });
    expect(chat("other")).toMatchObject({ title: "Other", controllerId: OTHER });
  });

  it("does not take over a chat that has another controller ID by now", async () => {
    // What was sent in the new chat made it one of its own; Back returns to the old address.
    listMessages.mockResolvedValue(historyPage("Here you go."));
    await open(`&conversationControllerId=${GONE}&conversationId=dinner`, () => ({
      projectKey: SPACE, activeId: "dinner", sequence: 2, runMap: {},
      conversations: [{ ...createInitialConversation({ localId: "dinner", controllerId: OTHER }), title: "Starters" }],
    }));
    expect(chat("dinner")).toMatchObject({ title: "Starters", controllerId: OTHER });
    expect(findConversation).toHaveBeenCalledExactlyOnceWith(GONE);
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(address()).toEqual({ projectId: SPACE, conversationId: "dinner", conversationControllerId: OTHER });
  });

  it("does not give a new link the private draft left in place of a lost chat", async () => {
    await open(`&conversationControllerId=${OTHER}&conversationId=dinner`, () => ({
      projectKey: SPACE, activeId: "dinner", sequence: 2, runMap: {},
      conversations: [{ ...createInitialConversation({ localId: "dinner" }),
        unavailableControllerId: GONE, draft: "Between us", visibility: "private" }],
    }));
    expect(chat("dinner")).toMatchObject({
      controllerId: null, unavailableControllerId: GONE, draft: "Between us", visibility: "private",
    });
    expect(listMessages).not.toHaveBeenCalled();
  });

  it("still links a chat known only by its local ID to the one the address names", async () => {
    listMessages.mockResolvedValue(historyPage("Here you go."));
    await open(`&conversationControllerId=${OTHER}&conversationId=dinner`, () => ({
      projectKey: SPACE, activeId: "dinner", sequence: 2, runMap: {},
      conversations: [createInitialConversation({ localId: "dinner" })],
    }));
    expect(chat("dinner")?.controllerId).toBe(OTHER);
    expect(container.textContent).toBe("Here you go.");
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  describe("takes what was open beside it with it", () => {
    const beside = {
      gitDiff: () => openTabs.openGitDiffTab({ path: "guests.md" }),
      gitReview: () => openTabs.openGitReviewTab({
        kind: "workingTree", title: "For Ada", entries: [{ path: "guests.md", code: "M", embeddedRepoRoot: null, diffPreview: "+ Eight" }],
      }),
      jobThread: () => openTabs.openJobThreadTab({ conversationId: "dinner", jobId: "job-1" }),
    };
    const dinner = `&conversationControllerId=${GONE}&conversationId=dinner`;
    const twoChats = (): ConversationsState => ({
      projectKey: SPACE, activeId: "other", sequence: 3, runMap: {},
      conversations: [
        { ...createInitialConversation({ localId: "other", controllerId: OTHER }), title: "Other" },
        { ...createInitialConversation({ localId: "dinner", controllerId: GONE }), title: "Spring dinner" },
      ],
    });
    // The address follows, as it does when they press a button or a tab.
    const press = (open: () => void) => act(async () => {
      openTabs.requestUrlPush();
      open();
      await vi.advanceTimersByTimeAsync(200);
    });
    const views = () => openTabs.tabs.flatMap((tab) => tab.workspaceOwner ? `${tab.kind} of ${tab.workspaceOwner.conversationId}` : []);
    const stored = () => JSON.stringify({ ...localStorage, ...sessionStorage });

    beforeEach(() => {
      listMessages.mockResolvedValue(historyPage("The menu is set."));
      // The old address stays until the server has said that the chat is gone.
      findConversation.mockImplementation(() => new Promise((answer) => setTimeout(() => answer(false), 1_000)));
    });

    it.each([
      ["a file's changes", "gitDiff"], ["a review", "gitReview"], ["the steps of an answer", "jobThread"],
    ] as const)("with %s in front", async (_name, inFront) => {
      await open(`&conversationControllerId=${OTHER}&conversationId=other`, twoChats);
      await press(beside.gitDiff);
      await press(() => openTabs.openConversationTab("dinner"));
      for (const view of Object.values(beside).filter((view) => view !== beside[inFront])) await press(view);
      await press(beside[inFront]);
      expect(openTabs.activeTab).toMatchObject({ kind: inFront, workspaceOwner: { conversationId: "dinner" } });
      expect(address().chatView).toBe(openTabs.activeTab?.id);
      expect(stored()).toContain("For Ada");
      const before = window.location.search;

      listMessages.mockResolvedValue("not_found");
      await wait(30_000);
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(views()).toEqual(["gitDiff of other"]);
      expect(openTabs.activeTab).toMatchObject({ kind: "conversation", conversationId: "dinner" });
      expect(stored()).not.toMatch(/guests\.md|For Ada|Eight/);
      expect(address()).toEqual({ projectId: SPACE, conversationId: "dinner" });

      // Back, or an old link: the address of the view brings it back no more than the chat.
      await act(async () => goTo(`/studio${before}`));
      await wait(2_000);
      expect(onUnavailable).toHaveBeenCalledTimes(2);
      expect(views()).toEqual(["gitDiff of other"]);
      expect(address()).toEqual({ projectId: SPACE, conversationId: "dinner" });

      // What they open beside the new chat is that chat's own.
      await press(beside.gitReview);
      await wait(30_000);
      expect(views()).toEqual(["gitDiff of other", "gitReview of dinner"]);
      expect(openTabs.activeTab?.kind).toBe("gitReview");
    });

    it("leaves someone who looks at something else where they are", async () => {
      await open(dinner, () => ({ ...twoChats(), activeId: "dinner" }));
      await press(beside.gitReview);
      await press(() => openTabs.openPanelTab("settings"));
      shown.clear();
      listMessages.mockResolvedValue("not_found");
      await wait(30_000);
      expect(chat("dinner")?.controllerId).toBeNull();
      expect(views()).toEqual([]);
      // Not even for a moment: a form there would lose what they typed.
      expect([...shown]).toEqual([openTabs.tabs.find((tab) => tab.kind === "panel" && tab.panel === "settings")?.id]);
    });

    it("shows the new chat when only a view of the lost one was open", async () => {
      await open(dinner, () => ({ ...twoChats(), activeId: "dinner" }));
      await press(beside.gitReview);
      act(() => openTabs.tabs.filter((tab) => tab.kind === "conversation").forEach((tab) => openTabs.closeTab(tab.id)));
      expect(openTabs.tabs.map((tab) => tab.kind)).toEqual(["gitReview"]);
      listMessages.mockResolvedValue("not_found");
      await wait(30_000);
      expect(openTabs.activeTab).toMatchObject({ kind: "conversation", conversationId: "dinner" });
    });

    it("also when it is refused before the chat list is in", async () => {
      await open(dinner, () => ({ ...twoChats(), activeId: "dinner" }));
      act(() => openFileTab({ id: "file:guests.md", path: "guests.md", label: "guests.md" }));
      await press(beside.gitReview);
      expect(stored()).toMatch(/guests\.md.*For Ada/);
      await act(async () => root.unmount());
      queryClient.clear();

      chatList.isIn = false;
      listMessages.mockResolvedValue("access_denied");
      root = createRoot(container);
      await open(window.location.search.replace(`?projectId=${SPACE}`, ""), () => ({
        projectKey: SPACE, activeId: "dinner", sequence: 2, runMap: {},
        conversations: [{ ...createInitialConversation({ localId: "dinner", controllerId: GONE }), remoteSummaryPending: true }],
      }));
      expect(chat("dinner")).toMatchObject({ controllerId: null, unavailableControllerId: GONE });
      // They can close the window now, or open another space: nothing of it is left.
      expect(views()).toEqual([]);
      expect(stored()).not.toMatch(/guests\.md|For Ada|Eight/);

      chatList.isIn = true;
      act(() => page.dispatch({ type: "SELECT", id: "dinner" }));
      await wait(200);
      expect(openTabs.activeTab).toMatchObject({ kind: "conversation", conversationId: "dinner" });
      expect(views()).toEqual([]);
    });
  });
});
