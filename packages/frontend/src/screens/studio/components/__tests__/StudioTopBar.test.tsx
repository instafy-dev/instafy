// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceControlsContextValue } from "../../workspaceControls";
import type { WorkspaceTabsProps } from "../../../../workspace/WorkspaceTabs";
import { StudioTopBar } from "../StudioTopBar";
import { EMPTY_CHAT_PARTICIPANTS_SNAPSHOT, publishChatParticipants, setParticipantsDrawerOpen } from "../chatParticipantsStore";

const mocks = vi.hoisted(() => ({
  toggleSidebar: vi.fn(),
  browseChats: vi.fn(),
  organizationChatTabs: undefined as WorkspaceControlsContextValue["organizationChatTabs"],
  extraTabs: [] as Record<string, string | boolean | undefined>[],
  keepTabOpen: vi.fn(),
  startNewConversation: vi.fn(),
  openHome: vi.fn(),
  openTeamSwitcher: vi.fn(),
  navigateBack: vi.fn(),
  openProfileSettings: vi.fn(),
  openConversationTab: vi.fn(),
  requestUrlPush: vi.fn(),
  focusTab: vi.fn(),
  closeTab: vi.fn(),
  navigationPage: "workspace" as "home" | "team" | "account" | "workspace",
  activeProjectId: "project-1",
  projectList: [] as { id: string }[],
  conversationsProjectKey: "default",
  remoteConversationHistoryResolved: true,
  remoteConversationHistoryError: null as string | null,
  activeProjectName: "My space" as string | null,
  activeTeamName: "My team",
  activeTeamAvatarUrl: null as string | null,
  sidebarCollapsed: false,
  titleBarFree: false,
  profile: { fullName: "Alex Morgan", avatarUrl: null as string | null },
  conversations: [{ localId: "conversation-1", title: "Draft chat" }] as { localId: string; title: string; draft?: string; controllerId?: string; remoteSummaryPending?: boolean; parentConversationId?: string }[],
  isLargeScreen: false,
  showChatActions: false,
  hasTabs: true,
  conversationTabsRestored: true,
  conversationWorkspace: false,
  controllerProjectMissing: false,
  projectAccessBlocked: false,
  tab: { id: "conversation-1", kind: "conversation", conversationId: "conversation-1", title: "Draft chat" } as Record<string, string | boolean | undefined>,
}));
vi.mock("../../workspaceControls", () => ({
  useWorkspaceControls: () => ({
    activeProjectName: mocks.activeProjectName,
    onToggleSidebar: mocks.toggleSidebar,
    onBrowseChats: mocks.browseChats,
    organizationChatTabs: mocks.organizationChatTabs,
    topbarLocationOverride: !mocks.hasTabs && !mocks.conversationTabsRestored ? { title: "Chat" } : null,
    sidebarOpen: false,
    sidebarCollapsed: mocks.sidebarCollapsed,
    onStartNewConversation: mocks.startNewConversation,
    showChatActions: mocks.showChatActions,
    navigationPage: mocks.navigationPage,
    activeTeamName: mocks.activeTeamName,
    activeTeamAvatarUrl: mocks.activeTeamAvatarUrl,
    onOpenHome: mocks.openHome,
    onOpenTeamSwitcher: mocks.openTeamSwitcher,
    onNavigateBack: mocks.navigateBack,
    onOpenProfileSettings: mocks.openProfileSettings,
    userEmail: "alex@example.test",
  }),
}));
vi.mock("../../../../profile/ProfileProvider", () => ({ useProfile: () => ({ profile: mocks.profile }) }));
vi.mock("../../../../lib/desktopShell", () => ({ desktopTitleBarFree: () => mocks.titleBarFree, isDesktopShell: () => false }));
vi.mock("../../useStudioNavigationPosture", () => ({
  useStudioNavigationPosture: () => ({ isLargeScreen: mocks.isLargeScreen, showComposerNavigationButton: !mocks.isLargeScreen }),
}));
vi.mock("../../../../projects/useProjects", () => ({ useProjects: () => ({ activeProjectId: mocks.activeProjectId, projectList: mocks.projectList }) }));
vi.mock("../../../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: "test-user" } }) }));
vi.mock("../../../../projects/useProject", () => ({ useProject: () => ({ projectAccessBlocked: mocks.projectAccessBlocked }) }));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => ({ runtime: { controllerProjectMissing: mocks.controllerProjectMissing } }) }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    conversationWorkspace: mocks.conversationWorkspace,
    conversationTabsRestored: mocks.conversationTabsRestored,
    tabs: mocks.hasTabs ? [mocks.tab, ...mocks.extraTabs] : [],
    activeTabId: mocks.hasTabs ? mocks.tab.id : null,
    focusTab: mocks.focusTab,
    closeTab: mocks.closeTab,
    keepTabOpen: mocks.keepTabOpen,
    requestUrlPush: mocks.requestUrlPush,
    openConversationTab: mocks.openConversationTab,
  }),
}));
vi.mock("../../../../conversations/ConversationsProvider", () => ({
  useConversations: () => ({ conversations: mocks.conversations, activeConversationId: "conversation-1", projectKey: mocks.conversationsProjectKey,
    remoteConversationHistoryResolved: mocks.remoteConversationHistoryResolved, remoteConversationHistoryError: mocks.remoteConversationHistoryError }),
}));
vi.mock("../StudioNewChatButton", () => ({
  StudioNewChatButton: ({ testId }: { testId?: string }) => <button data-testid={testId} aria-label="New chat" />,
}));
vi.mock("../../../../workspace/WorkspaceTabs", () => ({
  WorkspaceTabs: ({ leading, emptyStateContent, tabStripActions, actions, titleBarInset, flushStart }: WorkspaceTabsProps) => (
    <div data-testid="workspace-tabs" data-titlebar-inset={titleBarInset} data-flush-start={flushStart}>{leading}{emptyStateContent}{tabStripActions}{actions}</div>
  ),
}));
// A ready release must not add an acquisition action back into navigation.
vi.mock("../../../../updates/useDesktopReleaseLookup", () => ({
  useDesktopReleaseLookup: () => ({ lookup: { status: "available", manifest: { version: "0.2.0" } } }),
}));

describe("StudioTopBar navigation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    publishChatParticipants(EMPTY_CHAT_PARTICIPANTS_SNAPSHOT);
    setParticipantsDrawerOpen(false);
    mocks.organizationChatTabs = undefined;
    mocks.extraTabs = [];
    mocks.isLargeScreen = false;
    mocks.showChatActions = false;
    mocks.hasTabs = true;
    mocks.conversationTabsRestored = true;
    mocks.conversationWorkspace = false;
    mocks.controllerProjectMissing = false;
    mocks.projectAccessBlocked = false;
    mocks.navigationPage = "workspace";
    mocks.activeProjectId = "project-1";
    mocks.projectList = [];
    mocks.conversationsProjectKey = "default";
    mocks.remoteConversationHistoryResolved = true;
    mocks.remoteConversationHistoryError = null;
    mocks.activeProjectName = "My space";
    mocks.sidebarCollapsed = false;
    mocks.titleBarFree = false;
    mocks.activeTeamName = "My team";
    mocks.activeProjectName = "My space";
    mocks.activeTeamAvatarUrl = null;
    mocks.profile = { fullName: "Alex Morgan", avatarUrl: null };
    mocks.tab = { id: "conversation-1", kind: "conversation", conversationId: "conversation-1", title: "Draft chat" };
    mocks.conversations = [{ localId: "conversation-1", title: "Draft chat" }];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    publishChatParticipants(EMPTY_CHAT_PARTICIPANTS_SNAPSHOT);
    setParticipantsDrawerOpen(false);
    vi.clearAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps an inert tab outline until both the selected draft and saved tabs are ready", async () => {
    Object.assign(mocks, { isLargeScreen: true, conversationWorkspace: true, showChatActions: true,
      conversationTabsRestored: false, hasTabs: false });
    mocks.organizationChatTabs = { tabs: [], activeId: null, onSelect: vi.fn(), onClose: vi.fn(), onKeep: vi.fn() };
    const render = () => act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    for (const hasTabs of [false, true]) {
      mocks.hasTabs = hasTabs;
      await render();
      expect(container.querySelector('[data-testid="chat-tabs-placeholder"]')?.textContent).toBe("Chat");
      expect(container.querySelector("button")).toBeNull();
      expect(container.textContent).not.toContain("Draft chat");
    }
    mocks.conversationTabsRestored = true;
    mocks.organizationChatTabs = undefined;
    await render();
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Draft chat");
    expect(container.querySelector('[data-testid="conversation-quick-tabs-new-chat"]')).not.toBeNull();
  });

  it("keeps a linked chat inert until its title arrives, even with no saved tabs to restore", async () => {
    Object.assign(mocks, { isLargeScreen: true, conversationWorkspace: true, remoteConversationHistoryResolved: false });
    mocks.tab.title = "New chat";
    const chat = { localId: "conversation-1", title: "New chat", controllerId: "remote", remoteSummaryPending: true };
    const render = async (title: string) => {
      mocks.conversations = [{ ...chat, title }];
      mocks.organizationChatTabs = {
        tabs: [{ id: "a", conversationId: chat.localId, projectId: "project-1", orgKey: "org", title, spaceName: "My space", preview: true }],
        activeId: "a", onSelect: vi.fn(), onClose: vi.fn(), onKeep: vi.fn(),
      };
      await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    };
    await render("New chat");
    expect(container.querySelector('[data-testid="chat-tabs-placeholder"]')?.textContent).toBe("Chat");
    expect(container.querySelector("button")).toBeNull();
    mocks.remoteConversationHistoryError = "Offline";
    await render("New chat");
    expect(container.querySelector('[aria-label="Keep Chat open"]')).not.toBeNull();
    expect(container.textContent).not.toContain("New chat");
    mocks.remoteConversationHistoryError = null;
    await render("Trail guide");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Trail guide");
    expect(container.querySelector('[aria-label="Keep Trail guide open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="conversation-workspace-title"]')?.textContent).toBe("Trail guide");
  });

  it.each([false, true])("keeps untitled chat controls available (resolved %s)", async resolved => {
    Object.assign(mocks, { isLargeScreen: true, conversationWorkspace: true, remoteConversationHistoryResolved: resolved });
    Object.assign(mocks.tab, { title: "New chat", preview: true });
    mocks.conversations = [{ localId: "conversation-1", title: "New chat", remoteSummaryPending: resolved }];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[aria-label="Keep New chat open"]')).not.toBeNull();
  });

  it("shows open-chat shortcuts on desktop without mixing artifact tabs into them", async () => {
    mocks.isLargeScreen = true;
    mocks.conversationWorkspace = true;
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[data-testid="conversation-workspace-title"]')?.textContent).toBe("Draft chat");
    expect(container.querySelector('[data-testid="workspace-tabs"]')).toBeNull();
    expect(container.querySelector('[data-testid="conversation-quick-tabs"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="conversation-roster"]')).toBeNull();
    expect(container.querySelector('[data-testid="topbar-tab-overflow"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="conversation-quick-tabs"] [aria-current="page"]')!.click());
    expect(mocks.requestUrlPush).not.toHaveBeenCalled();
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
  });

  it.each([true, false])("starts a chat from the tab strip in the current space (sidebar action=%s)", async newChatInSidebar => {
    mocks.isLargeScreen = true;
    mocks.conversationWorkspace = true;
    mocks.showChatActions = true;
    const render = () => root.render(<StudioTopBar inlineDesktop newChatInSidebar={newChatInSidebar} />);
    await act(async () => render());
    const create = container.querySelector<HTMLButtonElement>('[data-testid="conversation-quick-tabs-new-chat"]')!;
    expect(create.closest('[data-testid="conversation-quick-tabs"]')).not.toBeNull();
    expect(create.getAttribute("aria-label")).toBe("New chat in My space");
    expect(create.getAttribute("title")).toBe("New chat in My space");
    expect(container.querySelectorAll('[aria-label^="New chat"]')).toHaveLength(1);
    await act(async () => create.click());
    expect(mocks.startNewConversation).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).not.toHaveBeenCalled();

    mocks.activeProjectName = "Another space";
    await act(async () => render());
    expect(create.getAttribute("title")).toBe("New chat in Another space");
    expect(create.getAttribute("aria-label")).toBe("New chat in Another space");
  });

  it.each([
    { isLargeScreen: false },
    { showChatActions: false },
    { projectAccessBlocked: true },
    { controllerProjectMissing: true },
    { navigationPage: "home" as const },
  ])("omits the desktop new-chat shortcut when unavailable: %j", async state => {
    Object.assign(mocks, { isLargeScreen: true, conversationWorkspace: true, showChatActions: true }, state);
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[data-testid="conversation-quick-tabs-new-chat"]')).toBeNull();
  });

  it("keeps mobile participants in the conversation header and never carries members into another chat or tool", async () => {
    mocks.isLargeScreen = false;
    mocks.conversationWorkspace = true;
    mocks.conversations = [{ localId: "conversation-1", controllerId: "controller-1", title: "Draft chat" }];
    publishChatParticipants({ ...EMPTY_CHAT_PARTICIPANTS_SNAPSHOT, conversationId: "controller-1",
      humans: [{ userId: "user-1", label: "Alex", isSelf: true }] });
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="conversation-roster"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Conversation members (1)");
    expect(trigger.closest("header")).not.toBeNull();
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    mocks.conversations = [{ localId: "conversation-1", controllerId: "controller-2", title: "Other chat" }];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[data-testid="conversation-roster"]')?.getAttribute("aria-label")).toBe("Open participants");
    expect(container.querySelector('[data-testid="chat-avatar-human"]')).toBeNull();

    mocks.tab = { id: "settings", kind: "panel", panel: "settings", title: "Settings" };
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[data-testid="conversation-roster"]')).toBeNull();
  });

  it("uses the same organization chat selection for the mobile title and the desktop tabs", async () => {
    mocks.conversationWorkspace = true;
    mocks.organizationChatTabs = {
      tabs: [
        { id: "a", conversationId: "conversation-1", projectId: "project-1", orgKey: "org", title: "Draft chat", spaceName: "My space", preview: false },
        { id: "b", conversationId: "conversation-2", projectId: "project-2", orgKey: "org", title: "Design chat", spaceName: "Design", preview: false },
      ], activeId: "a", onSelect: vi.fn(), onClose: vi.fn(), onKeep: vi.fn(),
    };
    const mobileNavigation = { history: { canGoBack: false, canGoForward: false, goBack: vi.fn(), goForward: vi.fn() }, visitKey: "a", onOpenPicker: mocks.toggleSidebar };
    await act(async () => root.render(<StudioTopBar mobileNavigation={mobileNavigation} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-trigger"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-tab-b"]')!.click());
    expect(mocks.organizationChatTabs.onSelect).toHaveBeenCalledExactlyOnceWith("b");
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.focusTab).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-trigger"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-browse"]')!.click());
    expect(mocks.browseChats).toHaveBeenCalledOnce();
    expect(mocks.toggleSidebar).not.toHaveBeenCalled();

    await act(async () => root.render(<StudioTopBar mobileNavigation={mobileNavigation} mobilePageHeader={{ title: "Chats", actions: null }} />));
    expect(container.querySelector('[data-testid="mobile-chat-switcher-trigger"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-header-title"]')?.textContent).toBe("Chats");
  });

  it("restores the remembered workspace for a local open chat, without reopening the current one", async () => {
    mocks.conversationWorkspace = true;
    mocks.extraTabs = [{ id: "second", kind: "conversation", conversationId: "conversation-2", title: "Second chat" }];
    const mobileNavigation = { history: { canGoBack: false, canGoForward: false, goBack: vi.fn(), goForward: vi.fn() }, visitKey: "a", onOpenPicker: mocks.toggleSidebar };
    await act(async () => root.render(<StudioTopBar mobileNavigation={mobileNavigation} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-trigger"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-tab-conversation-1"]')!.click());
    expect(mocks.requestUrlPush).not.toHaveBeenCalled();
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-trigger"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-chat-switcher-tab-second"]')!.click());
    expect(mocks.requestUrlPush).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith("conversation-2", { restoreWorkspace: true, preview: true });
  });

  it("keeps team/space context and Search/Home reachable in the single mobile workspace header", async () => {
    mocks.conversationWorkspace = true;
    const search = vi.fn();
    const searchTriggerRef = createRef<HTMLButtonElement>();
    const history = { canGoBack: true, canGoForward: false, goBack: vi.fn(), goForward: vi.fn() };
    const render = () => root.render(<StudioTopBar
      compactMobileContext={{ onSearch: search, searchTriggerRef }}
      mobileNavigation={{ history, visitKey: "chat-1", onOpenPicker: mocks.toggleSidebar }}
    />);
    await act(async () => render());
    expect(container.querySelector("header")?.classList.contains("pt-[var(--instafy-safe-area-inset-top)]")).toBe(true);
    expect(container.querySelector('[data-testid="mobile-header-title"]')?.textContent).toBe("Draft chat");
    expect(container.querySelector('[data-testid="mobile-header-team"]')?.textContent).toBe("My team");
    expect(container.querySelector('[data-testid="mobile-header-space"]')?.textContent).toBe("My space");
    expect(container.querySelector('[data-testid="mobile-history-controls"]')).toBeNull();
    expect(searchTriggerRef.current).toBe(container.querySelector('[data-testid="mobile-header-more"]'));
    await act(async () => searchTriggerRef.current!.click());
    expect(document.querySelector('[data-testid="mobile-header-actions"] [data-testid="mobile-history-controls"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-header-search"]')!.click());
    expect(search).toHaveBeenCalledOnce();
    expect(searchTriggerRef.current?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => searchTriggerRef.current!.click());
    const home = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Open Home chat");
    expect(home).toBeDefined();
    await act(async () => home!.click());
    expect(mocks.openHome).toHaveBeenCalledOnce();

    mocks.activeTeamName = "Another team";
    mocks.activeProjectName = "Another space";
    await act(async () => render());
    expect(container.querySelector('[data-testid="mobile-header-team"]')?.textContent).toBe("Another team");
    expect(container.querySelector('[data-testid="mobile-header-space"]')?.textContent).toBe("Another space");
  });

  it.each(["ai", "machines"])("returns from %s to a mobile draft without opening a new chat", async panel => {
    mocks.conversationWorkspace = true;
    mocks.tab = { id: panel, kind: "panel", panel, title: panel };
    const history = { canGoBack: true, canGoForward: false, goBack: vi.fn(), goForward: vi.fn() };
    const render = () => root.render(<StudioTopBar
      mobileNavigation={{ history, visitKey: panel, onOpenPicker: mocks.toggleSidebar }} />);
    const back = () => container.querySelector<HTMLButtonElement>('[aria-label="Back to draft"]');
    await act(async () => render());
    expect(back()).toBeNull();
    mocks.conversations = [{ ...mocks.conversations[0], draft: "@alpha Plan the route" }];
    await act(async () => render());
    expect(container.textContent).not.toContain("Plan the route");
    await act(async () => back()!.click());
    expect(mocks.requestUrlPush).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).toHaveBeenCalledWith("conversation-1", { restoreWorkspace: true });
    mocks.projectAccessBlocked = true;
    await act(async () => render());
    expect(back()).toBeNull();
  });

  it("returns from a shared tool to the selected task", async () => {
    mocks.isLargeScreen = true;
    mocks.conversationWorkspace = true;
    mocks.tab = { id: "settings", kind: "panel", panel: "settings", title: "Settings" };
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    const back = container.querySelector<HTMLButtonElement>('[aria-label="Back to Draft chat"]');
    expect(back).not.toBeNull();
    expect(back!.textContent).toBe("Draft chat");
    expect(back!.getAttribute("title")).toBe("Back to Draft chat");
    await act(async () => back!.click());
    expect(mocks.openConversationTab).toHaveBeenCalledWith("conversation-1", { restoreWorkspace: true });
    expect(mocks.requestUrlPush).toHaveBeenCalled();
  });

  it.each(["New chat", "Conversation 3", " "])("never names the way back to an untitled chat (%j) like the New chat command", async title => {
    mocks.isLargeScreen = true;
    mocks.conversationWorkspace = true;
    mocks.tab = { id: "settings", kind: "panel", panel: "settings", title: "Settings" };
    mocks.conversations = [{ localId: "conversation-1", title }];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    const back = container.querySelector<HTMLButtonElement>('[aria-label="Back to chat"]');
    expect(back).not.toBeNull();
    expect(back!.textContent).toBe("Back to chat");
    expect(back!.getAttribute("title")).toBe("Back to chat");
    expect(container.textContent).not.toContain("New chat");
    await act(async () => back!.click());
    expect(mocks.openConversationTab).toHaveBeenCalledWith("conversation-1", { restoreWorkspace: true });
  });

  it("offers no way back to a chat of a space that was removed", async () => {
    const deletedSpace = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const otherSpace = "11111111-2222-4333-8444-555555555555";
    mocks.isLargeScreen = true;
    mocks.conversationWorkspace = true;
    mocks.tab = { id: "projects", kind: "panel", panel: "projects", title: "Spaces" };
    mocks.conversations = [{ localId: "conversation-1", title: "Connect FreeFinance" }];
    mocks.conversationsProjectKey = deletedSpace;
    mocks.activeProjectId = "";
    mocks.projectList = [];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[aria-label="Back to Connect FreeFinance"]')).toBeNull();

    mocks.projectList = [{ id: otherSpace }];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[aria-label="Back to Connect FreeFinance"]')).toBeNull();

    // The same chat in a space the store still holds keeps its way back.
    mocks.projectList = [{ id: otherSpace }, { id: deletedSpace }];
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    expect(container.querySelector('[aria-label="Back to Connect FreeFinance"]')).not.toBeNull();
  });

  it("embeds desktop tabs without nesting headers or repeating the native inset", async () => {
    mocks.isLargeScreen = true;
    mocks.titleBarFree = true;
    await act(async () => root.render(<StudioTopBar inlineDesktop newChatInSidebar />));
    const tabs = container.querySelector('[data-testid="workspace-tabs"]')!;
    expect(tabs.getAttribute("data-titlebar-inset")).toBe("false");
    expect(tabs.getAttribute("data-flush-start")).toBe("false");
    expect(tabs.closest('[role="navigation"]')).not.toBeNull();
    expect(container.querySelector("header")).toBeNull();
    expect(container.querySelector('[data-testid="chat-new-conversation"]')).toBeNull();
  });

  it.each([
    { kind: "conversation", id: "conversation-1", conversationId: "conversation-1", title: "Draft chat" },
    { kind: "panel", id: "home", panel: "home", title: "Home" },
    { kind: "panel", id: "code", panel: "code", title: "Files" },
  ])("keeps sidebar access in $title even when the composer is absent or hidden", async (tab) => {
    mocks.tab = tab as Record<string, string | undefined>;
    await act(async () => root.render(<StudioTopBar />));
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="topbar-sidebar-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.textContent).toBe(`My space${tab.title}`);
    expect(toggle?.getAttribute("aria-label")).toBe("Open space navigation: My space");
    await act(async () => toggle?.click());
    expect(mocks.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="topbar-home-button"]')).toBeNull();
  });

  it("offers Keep open in the narrow tab switcher without changing the main chat title", async () => {
    mocks.tab = { id: "conversation-1", kind: "conversation", conversationId: "conversation-1", title: "Preview chat", preview: true };
    await act(async () => root.render(<StudioTopBar />));
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="topbar-tab-selector"]');
    const navigation = container.querySelector('[data-testid="topbar-sidebar-toggle"]');
    expect(trigger?.getAttribute("aria-label")).toBe("Browse tabs");
    expect(navigation?.textContent).toBe("My spacePreview chat");
    expect(navigation?.querySelector(".italic")).toBeNull();
    await act(async () => trigger?.click());
    const keepOpen = document.querySelector<HTMLButtonElement>('[data-testid="topbar-tab-keep-open-conversation-1"]');
    expect(keepOpen?.getAttribute("aria-label")).toBe("Keep Preview chat open");
    expect(keepOpen?.title).toBe("Keep open");
    // Local drive, Oct 28: a long title squeezed the pin. The title truncates;
    // the pin keeps its own space.
    expect(keepOpen?.className).toContain("shrink-0");
    expect(document.querySelector('[data-testid="topbar-tab-item-conversation-1"] .truncate')?.textContent).toBe("Preview chat");
    await act(async () => keepOpen?.click());
    expect(mocks.keepTabOpen).toHaveBeenCalledWith("conversation-1");

    mocks.tab = { ...mocks.tab, preview: false };
    await act(async () => root.render(<StudioTopBar />));
    expect(document.querySelector('[data-testid="topbar-tab-keep-open-conversation-1"]')).toBeNull();
  });

  it.each(["home", "team", "account"] as const)("uses Home, the regular navigation drawer and profile for narrow %s navigation", async (navigationPage) => {
    mocks.navigationPage = navigationPage;
    // Global navigation must not derive the team selector from the current tab.
    mocks.tab = { id: "home", kind: "panel", panel: "home", title: "Home" };
    mocks.showChatActions = true;
    await act(async () => root.render(<StudioTopBar />));
    const row = container.querySelector('[data-testid="topbar-global-navigation"]');
    const home = row?.querySelector<HTMLButtonElement>('[data-testid="topbar-home-button"]');
    const team = row?.querySelector<HTMLButtonElement>('[data-testid="topbar-team-selector"]');
    const profile = row?.querySelector<HTMLButtonElement>('[data-testid="topbar-profile-button"]');
    expect(home?.nextElementSibling).toBe(team);
    expect(home?.getAttribute("aria-label")).toBe("Open Home chat");
    expect(home?.title).toBe("Open Home chat");
    expect(home?.getAttribute("aria-current")).toBe(navigationPage === "home" ? "page" : null);
    expect(team?.querySelector('[data-testid="topbar-team-name"]')?.textContent).toBe("My team");
    expect(team?.querySelector('[data-testid="topbar-team-avatar"]')?.textContent).toBe("MT");
    expect(team?.getAttribute("aria-label")).toBe("Open navigation: My team");
    expect(team?.getAttribute("aria-expanded")).toBe("false");
    expect(profile?.getAttribute("aria-current")).toBe(navigationPage === "account" ? "page" : null);
    expect(profile?.textContent).toBe("AM");
    expect(container.querySelector('[data-testid="topbar-workspace-navigation"]')).toBeNull();
    expect(container.querySelector('[aria-label="New chat"]')).toBeNull();
    await act(async () => { home?.click(); team?.click(); profile?.click(); });
    expect(mocks.openHome).toHaveBeenCalledOnce();
    expect(mocks.openTeamSwitcher).not.toHaveBeenCalled();
    expect(mocks.openProfileSettings).toHaveBeenCalledOnce();
    expect(mocks.toggleSidebar).toHaveBeenCalledOnce();
  });

  it.each(["account", "team"] as const)("uses the compact page header for %s settings without losing history or search", async (navigationPage) => {
    mocks.navigationPage = navigationPage;
    mocks.conversationWorkspace = true;
    const search = vi.fn();
    const history = { canGoBack: true, canGoForward: true, goBack: vi.fn(), goForward: vi.fn() };
    await act(async () => root.render(<StudioTopBar
      compactMobileContext={{ onSearch: search, searchTriggerRef: createRef<HTMLButtonElement>() }}
      mobileNavigation={{ history, visitKey: "settings-profile", onOpenPicker: mocks.toggleSidebar }}
      mobilePageHeader={{ title: navigationPage === "account" ? "Your settings" : "Team settings", actions: null }}
    />));
    expect(container.querySelector('[data-testid="topbar-global-navigation"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="mobile-studio-navigation-header"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="mobile-header-title"]')?.textContent).toBe(navigationPage === "account" ? "Your settings" : "Team settings");
    expect(container.querySelector('[data-testid="mobile-header-space"]')?.textContent).toBe("My space");
    expect(container.querySelector('[data-testid="mobile-header-team"]')?.textContent).toBe("My team");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mobile-header-picker"]')!.click());
    expect(mocks.toggleSidebar).toHaveBeenCalledOnce();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mobile-header-more"]')!.click());
    const actions = document.querySelector('[data-testid="mobile-header-actions"]')!;
    expect(actions.querySelector('[data-testid="mobile-history-controls"]')).not.toBeNull();
    await act(async () => actions.querySelector<HTMLButtonElement>('[aria-label="Go back"]')!.click());
    expect(history.goBack).toHaveBeenCalledOnce();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mobile-header-more"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-header-actions"] [aria-label="Go forward"]')!.click());
    expect(history.goForward).toHaveBeenCalledOnce();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mobile-header-more"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-header-search"]')!.click());
    expect(search).toHaveBeenCalledOnce();
  });

  it("shows the profile avatar in global navigation with a labeled button", async () => {
    mocks.navigationPage = "account";
    mocks.profile.avatarUrl = "https://example.test/avatar.png";
    await act(async () => root.render(<StudioTopBar />));
    const button = container.querySelector('[data-testid="topbar-profile-button"]');
    expect(button?.getAttribute("aria-label")).toBe("Open profile settings");
    expect(button?.querySelector("img")?.getAttribute("src")).toBe(mocks.profile.avatarUrl);
    expect(button?.querySelector("img")?.alt).toBe("");
  });

  it("uses the selected team's picture independently of the account picture and clears it when switching teams", async () => {
    mocks.navigationPage = "home";
    mocks.activeTeamAvatarUrl = "https://example.test/team.png";
    mocks.profile.avatarUrl = "https://example.test/account.png";
    await act(async () => root.render(<StudioTopBar />));
    const team = container.querySelector('[data-testid="topbar-team-selector"]');
    const avatar = team?.querySelector("img");
    expect(avatar?.getAttribute("src")).toBe(mocks.activeTeamAvatarUrl);
    expect(avatar?.alt).toBe("");
    expect(team?.getAttribute("aria-label")).toBe("Open navigation: My team");
    expect(container.querySelector('[data-testid="topbar-profile-button"] img')?.getAttribute("src")).toBe(mocks.profile.avatarUrl);

    mocks.activeTeamName = "Research team";
    mocks.activeTeamAvatarUrl = null;
    await act(async () => root.render(<StudioTopBar />));
    expect(team?.querySelector("img")).toBeNull();
    expect(team?.querySelector('[data-testid="topbar-team-avatar"]')?.textContent).toBe("RT");
    expect(team?.getAttribute("aria-label")).toBe("Open navigation: Research team");
  });

  it.each(["Personal", "Personal team"])("shows the personal team chip as P when the team name is %s", async (name) => {
    mocks.navigationPage = "home";
    mocks.activeTeamName = name;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-team-avatar"]')?.textContent).toBe("P");
  });

  it("goes back through the supplied navigation callback in a workspace", async () => {
    await act(async () => root.render(<StudioTopBar />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="topbar-back-button"]')?.click());
    expect(mocks.navigateBack).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
  });

  it("keeps parent navigation separate from the workspace back callback", async () => {
    mocks.conversations = [
      { localId: "conversation-1", title: "Child chat", parentConversationId: "parent-controller" },
      { localId: "parent-local", controllerId: "parent-controller", title: "Parent chat" },
    ];
    await act(async () => root.render(<StudioTopBar />));
    const back = container.querySelector<HTMLButtonElement>('[data-testid="topbar-parent-conversation-button"]');
    expect(back?.getAttribute("aria-label")).toBe("Open parent conversation: Parent chat");
    expect(container.querySelector('[data-testid="topbar-back-button"]')).not.toBeNull();
    await act(async () => back?.click());
    expect(mocks.requestUrlPush).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).toHaveBeenCalledWith("parent-local");
    expect(mocks.navigateBack).not.toHaveBeenCalled();
  });

  it.each(["", "  ", "Untitled Space"])("names an unnamed space %j the same way everywhere", async (name) => {
    mocks.activeProjectName = name;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-project-name"]')?.textContent).toBe("Untitled space");
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')?.getAttribute("aria-label"))
      .toBe("Open space navigation: Untitled space");
  });

  // A space deleted in another tab leaves no space open behind its notice.
  // The header named a phantom "Untitled space" there.
  it("names no space while none is open", async () => {
    mocks.activeProjectId = "";
    mocks.activeProjectName = null;
    mocks.projectAccessBlocked = true;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-project-name"]')?.textContent).toBe("Choose a Space");
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')?.getAttribute("aria-label"))
      .toBe("Open space navigation: Choose a Space");
    expect(container.textContent).not.toContain("Untitled space");
  });

  it("keeps space navigation and Back reachable when project access is blocked", async () => {
    mocks.projectAccessBlocked = true;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="topbar-back-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="topbar-tab-selector"]')).toBeNull();
  });

  it.each([
    { posture: "with tabs", hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "workspace" as const },
    { posture: "without tabs", hasTabs: false, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "workspace" as const },
    { posture: "with a missing project", hasTabs: true, controllerProjectMissing: true, projectAccessBlocked: false, navigationPage: "workspace" as const },
    { posture: "with blocked project access", hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: true, navigationPage: "workspace" as const },
    { posture: "on the team page", hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "team" as const },
  ])("leaves the desktop toggle in the inner rail $posture", async ({ hasTabs, controllerProjectMissing, projectAccessBlocked, navigationPage }) => {
    Object.assign(mocks, { hasTabs, controllerProjectMissing, projectAccessBlocked, navigationPage });
    mocks.isLargeScreen = true;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')).toBeNull();

    mocks.sidebarCollapsed = true;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')).toBeNull();
  });

  it.each(["home", "account"] as const)("omits the inactive desktop context toggle on %s", async (navigationPage) => {
    mocks.isLargeScreen = true;
    mocks.navigationPage = navigationPage;
    mocks.sidebarCollapsed = true;
    await act(async () => root.render(<StudioTopBar />));
    expect(container.querySelector('[data-testid="topbar-sidebar-toggle"]')).toBeNull();
  });

  it.each([true, false])("preserves safe area and macOS title-bar ownership (integrated=%s)", async (integrated) => {
    mocks.isLargeScreen = true;
    mocks.titleBarFree = integrated;
    await act(async () => root.render(<StudioTopBar />));
    const header = container.querySelector("header")!;
    expect(header.classList.contains("instafy-titlebar-drag")).toBe(integrated);
    expect(header.classList.contains("pt-[var(--instafy-safe-area-inset-top)]")).toBe(!integrated);
  });

  it("keeps wide tab actions focused on New chat and Browse tabs without an install link", async () => {
    mocks.isLargeScreen = true;
    mocks.showChatActions = true;
    mocks.tab = { id: "conversation-1", kind: "conversation", conversationId: "conversation-1", title: "Draft chat" };
    await act(async () => root.render(<StudioTopBar />));
    const tabStrip = container.querySelector('[data-testid="workspace-tabs"]');
    const newChat = tabStrip?.querySelector('[data-testid="chat-new-conversation"]');
    const browseTabs = tabStrip?.querySelector<HTMLButtonElement>('[data-testid="topbar-tab-overflow"]');
    expect(newChat?.getAttribute("aria-label")).toBe("New chat");
    expect(browseTabs?.getAttribute("aria-label")).toBe("Browse tabs");
    expect(container.querySelector('[data-testid="topbar-get-desktop"]')).toBeNull();
    expect(container.querySelector('a[href^="/install"]')).toBeNull();

    await act(async () => browseTabs?.click());
    const currentTab = document.querySelector('[data-testid="topbar-tab-item-conversation-1"]');
    expect(currentTab?.textContent).toBe("Draft chat");
    expect(currentTab?.getAttribute("aria-current")).toBe("page");
  });

  it.each([
    { posture: "wide with tabs", isLargeScreen: true, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false },
    { posture: "wide without tabs", isLargeScreen: true, hasTabs: false, controllerProjectMissing: false, projectAccessBlocked: false },
    { posture: "wide with a missing project", isLargeScreen: true, hasTabs: true, controllerProjectMissing: true, projectAccessBlocked: false },
    { posture: "wide with blocked project access", isLargeScreen: true, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: true },
    { posture: "mobile", isLargeScreen: false, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false },
    { posture: "mobile Home", isLargeScreen: false, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "home" },
    { posture: "mobile team", isLargeScreen: false, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "team" },
    { posture: "mobile account", isLargeScreen: false, hasTabs: true, controllerProjectMissing: false, projectAccessBlocked: false, navigationPage: "account" },
  ])("has no separate notification bell in $posture", async (posture) => {
    Object.assign(mocks, posture);
    await act(async () => root.render(
      <StudioTopBar />,
    ));

    const bells = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Notifications"]');
    expect(bells).toHaveLength(0);
    expect(container.querySelector('[data-testid="topbar-get-desktop"]')).toBeNull();
    expect(container.querySelector('a[href^="/install"]')).toBeNull();
  });
});
