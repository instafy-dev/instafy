// @vitest-environment jsdom

import { act, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialConversation, type ConversationState } from "../../conversations/conversationState";
import { ConversationHistoryTab, type ConversationHistoryTabProps } from "../ConversationHistoryTab";
import { StudioListNavigationProvider, useStudioListNavigation } from "../../navigation/StudioListNavigation";
import { MobileStudioNavigationHeader } from "../../screens/studio/components/MobileStudioNavigationHeader";

const mocks = vi.hoisted(() => ({
  conversations: [] as ConversationState[],
  activeConversationId: "a" as string | null,
  setConversationLifecycleStatus: vi.fn(),
  setConversationTitle: vi.fn(),
  closeTab: vi.fn(),
  keepTabOpen: vi.fn(),
  preview: false,
  startThread: vi.fn(),
  requestConversationInvite: vi.fn(),
  openConversationTab: vi.fn(),
  requestUrlPush: vi.fn(),
  showStatus: vi.fn(),
}));

vi.mock("../../conversations/ConversationsProvider", () => ({
  useConversations: () => ({ ...mocks, remoteConversationHistoryResolved: true }),
}));
vi.mock("../WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({
    ...mocks,
    tabs: [{ id: "tab-a", kind: "conversation", conversationId: "a", preview: mocks.preview }],
  }),
}));
vi.mock("../useStartConversationThread", () => ({ useStartConversationThread: () => mocks.startThread }));
vi.mock("../useWorkspace", () => ({ useWorkspaceUi: () => mocks }));
vi.mock("../../status/useStatus", () => ({ useStatus: () => mocks }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { conversations: { updateMetadata: vi.fn() } } }));

function conversation(id: string, overrides: Partial<ConversationState> = {}): ConversationState {
  return { ...createInitialConversation({ localId: id }), title: `Chat ${id}`, ...overrides };
}

describe("ConversationHistoryTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let viewportWidth: number;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    viewportWidth = 1280;
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: viewportWidth >= Number(query.match(/min-width:\s*(\d+)px/)?.[1] ?? Infinity),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    mocks.conversations = [conversation("a"), conversation("b")];
    mocks.activeConversationId = "a";
    mocks.preview = false;
    vi.clearAllMocks();
    mocks.setConversationLifecycleStatus.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(props: ConversationHistoryTabProps = {}) {
    await act(async () => root.render(<ConversationHistoryTab {...props} />));
  }

  async function click(selector: string) {
    const element = document.querySelector<HTMLElement>(selector);
    expect(element).not.toBeNull();
    await act(async () => element?.click());
  }

  async function search(value: string) {
    if (!container.querySelector('[data-testid="conversation-history-search"]')) {
      await click('[data-testid="conversation-history-search-toggle"]');
    }
    const input = container.querySelector<HTMLInputElement>('[data-testid="conversation-history-search"]');
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function selectFilter(status: string) {
    await click('[data-testid="conversation-history-filter"]');
    await click(`[role="menuitemradio"][data-key="${status}"]`);
  }

  it.each([320, 800, 900, 1280])("uses compact mobile search and persistent desktop search at %ipx", async (width) => {
    viewportWidth = width;
    await render();
    expect(container.querySelector("h2")?.textContent).toBe("Chats");
    const toggle = container.querySelector('[data-testid="conversation-history-search-toggle"]');
    expect(Boolean(toggle)).toBe(width < 900);
    expect(Boolean(container.querySelector('[data-testid="conversation-history-search"]'))).toBe(width >= 900);
    expect(container.querySelector('[data-testid="conversation-history-filter"]')).not.toBeNull();
    await search("Chat b");
    if (width < 900) {
      expect(document.activeElement).toBe(container.querySelector('[data-testid="conversation-history-search"]'));
      expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    }
    const rows = container.querySelectorAll('[data-testid="conversation-history-item"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toBe("Chat b");
    await search("");
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(2);
  });

  it.each([899, 900])("opens chats as previews and closes only below the shared desktop breakpoint (%ipx)", async (width) => {
    viewportWidth = width;
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    await click('[data-testid="conversation-history-item"]:not([aria-current])');
    expect(mocks.requestUrlPush).toHaveBeenCalledTimes(1);
    expect(mocks.openConversationTab).toHaveBeenCalledWith("b", { preview: true });
    expect(onRequestClose).toHaveBeenCalledTimes(width < 900 ? 1 : 0);
  });

  it.each(["archive", "hide", "delete"])("expires the %s Undo offer after six seconds even if its callback was retained", async action => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    vi.stubGlobal("confirm", vi.fn(() => true));
    mocks.setConversationLifecycleStatus.mockImplementation((id: string, lifecycleStatus: ConversationState["lifecycleStatus"]) => {
      mocks.conversations = mocks.conversations.map(entry => entry.localId === id ? { ...entry, lifecycleStatus } : entry);
    });
    await render();
    await click('[data-testid="conversation-history-menu-a"]');
    await click(`[role="menuitem"][data-key="${action}"]`);
    await render();
    const options = mocks.showStatus.mock.calls.at(-1)![3];
    expect(options.behavior).toEqual({ kind: "deadline", expiresAt: 7000 });
    mocks.setConversationLifecycleStatus.mockClear();
    now.mockReturnValue(7000);
    await act(async () => options.onAction());
    expect(mocks.setConversationLifecycleStatus).not.toHaveBeenCalled();
  });

  it("undoes only unchanged, still-present lifecycle entries within the offer window", async () => {
    mocks.conversations = [
      conversation("a", { controllerId: "remote-a" }),
      conversation("b", { parentConversationId: "remote-a" }),
      conversation("c", { parentConversationId: "remote-a" }),
    ];
    mocks.setConversationLifecycleStatus.mockImplementation((id: string, lifecycleStatus: ConversationState["lifecycleStatus"]) => {
      mocks.conversations = mocks.conversations.map(entry => entry.localId === id ? { ...entry, lifecycleStatus } : entry);
    });
    await render();
    await click('[data-testid="conversation-history-menu-a"]');
    await click('[role="menuitem"][data-key="archive"]');
    const options = mocks.showStatus.mock.calls.at(-1)![3];
    mocks.conversations = mocks.conversations.filter(entry => entry.localId !== "c")
      .map(entry => entry.localId === "b" ? { ...entry, lifecycleStatus: "hidden" } : entry);
    await render();
    mocks.setConversationLifecycleStatus.mockClear();
    await act(async () => options.onAction());
    expect(mocks.setConversationLifecycleStatus.mock.calls).toEqual([["a", "active"]]);
  });

  it("keeps roots and siblings in list order even when a reply precedes its parent", async () => {
    mocks.conversations = [
      conversation("c", { controllerId: "superseded" }),
      conversation("z", { parentConversationId: "parent" }),
      conversation("b", { parentConversationId: "unknown" }),
      conversation("a", { controllerId: "parent" }),
      conversation("c", { parentConversationId: "parent" }),
    ];
    await render();
    const rows = container.querySelectorAll('[data-testid="conversation-history-item"]');
    expect(Array.from(rows, row => row.textContent)).toEqual(["Chat b", "Chat a", "Chat z", "Chat c"]);
  });

  it("keeps thread creation and private invitations reachable in each chat menu", async () => {
    mocks.conversations = [conversation("a", { visibility: "private" }), conversation("b")];
    await render();
    await click('[data-testid="conversation-history-menu-a"]');
    await click('[data-testid="conversation-history-menu-new-thread"]');
    expect(mocks.startThread).toHaveBeenCalledWith("a");
    await click('[data-testid="conversation-history-menu-a"]');
    await click('[data-testid="conversation-history-menu-invite"]');
    expect(mocks.openConversationTab).toHaveBeenCalledWith("a");
    expect(mocks.requestConversationInvite).toHaveBeenCalledWith("a");
    await click('[data-testid="conversation-history-menu-b"]');
    expect(document.querySelector('[data-testid="conversation-history-menu-invite"]')).toBeNull();
  });

  function DockedHistory({ portaled = true, onClose = () => {}, onNewChat = () => {} }: {
    portaled?: boolean; onClose?: () => void; onNewChat?: () => void;
  }) {
    const [header, setHeader] = useState<HTMLDivElement | null>(null);
    return <>
      <div ref={setHeader} data-testid="docked-header" />
      <ConversationHistoryTab headerPortalTarget={portaled ? header : null}
        onRequestClose={onClose} onStartNewConversation={onNewChat} />
    </>;
  }

  it("puts desktop Chats controls in the shared row, filters on demand, and leaves the list open when selecting", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<DockedHistory onClose={onClose} />));
    const header = container.querySelector('[data-testid="docked-header"]')!;
    const panel = container.querySelector('[data-testid="conversation-history-panel"]')!;
    expect(header.querySelector("h2")?.textContent).toBe("Chats");
    expect(panel.querySelector("h2")).toBeNull();
    expect(container.querySelector('[data-testid="conversation-history-search"]')).toBeNull();
    expect(header.querySelector('[data-testid="conversation-history-filter"]')).not.toBeNull();
    await search("Chat b");
    expect(document.activeElement).toBe(panel.querySelector("input"));
    await click('[data-testid="conversation-history-item"]');
    expect(mocks.openConversationTab).toHaveBeenCalledWith("b", { preview: true });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => panel.querySelector('input')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(panel.querySelector("input")).toBeNull();
    expect(document.activeElement).toBe(header.querySelector('[data-testid="conversation-history-search-toggle"]'));
    expect(panel.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(2);
    await click('[data-testid="conversation-history-close"]');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("preserves the filter when moving the heading back into a collapsed navigation pane", async () => {
    await act(async () => root.render(<DockedHistory />));
    await search("Chat b");
    await act(async () => root.render(<DockedHistory portaled={false} />));
    expect(container.querySelector('[data-testid="docked-header"]')?.textContent).toBe("");
    expect(container.querySelector('[data-testid="conversation-history-panel"] h2')?.textContent).toBe("Chats");
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe("Chat b");
    await act(async () => root.render(<DockedHistory />));
    expect(container.querySelectorAll("h2")).toHaveLength(1);
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe("Chat b");
  });

  it.each([800, 1280])("keeps New chat accessible, clears filters, and closes only the narrow drawer (%ipx)", async (width) => {
    viewportWidth = width;
    const onStartNewConversation = vi.fn();
    const onRequestClose = vi.fn();
    await render({ onStartNewConversation, onRequestClose });
    const newChat = container.querySelector('[data-testid="conversation-history-new-chat"]');
    expect(newChat?.getAttribute("aria-label")).toBe("New chat");
    expect(newChat?.getAttribute("title")).toBe("New chat");
    await search("Older chat");
    await selectFilter("archived");
    await click('[data-testid="conversation-history-new-chat"]');
    expect(onStartNewConversation).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledTimes(width < 900 ? 1 : 0);
    expect(container.querySelector<HTMLInputElement>('[data-testid="conversation-history-search"]')?.value).toBe(width < 900 ? undefined : "");
    expect(container.querySelector("h2")?.textContent).toBe("Chats");
    expect(container.querySelector('[data-testid="conversation-history-filter"]')?.getAttribute("aria-label")).toBe("Filter chats: Active");
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(2);
  });

  it.each([320, 390])("combines the mobile title and working controls in one navigation header (%ipx)", async (width) => {
    viewportWidth = width;
    const history = { canGoBack: true, canGoForward: true, goBack: vi.fn(), goForward: vi.fn() };
    const onStartNewConversation = vi.fn();
    const onRequestClose = vi.fn();
    await render({
      onStartNewConversation, onRequestClose,
      renderMobileHeader: ({ title, actions }) => <MobileStudioNavigationHeader
        title={title} primaryActions={actions} spaceName="Autofix" showSpaceName={false}
        history={history} onOpenPicker={vi.fn()}
      />,
    });
    const header = container.querySelector('[data-testid="mobile-studio-navigation-header"]')!;
    expect(container.querySelectorAll("h1, h2")).toHaveLength(1);
    expect(container.querySelector("h1")?.textContent).toBe("Chats");
    expect(container.textContent).not.toContain("Chats in Autofix");
    for (const action of ["search-toggle", "filter", "new-chat"]) {
      expect(header.contains(container.querySelector(`[data-testid="conversation-history-${action}"]`))).toBe(true);
    }
    expect(container.querySelector('[data-testid="conversation-history-close"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-history-controls"]')).toBeNull();
    await search("Chat b");
    expect(document.activeElement).toBe(container.querySelector('input'));
    expect(header.contains(container.querySelector('input'))).toBe(false);
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(1);
    await click('[data-testid="conversation-history-search-toggle"]');
    await selectFilter("archived");
    expect(container.querySelector("h1")?.textContent).toBe("Archived");
    expect(container.querySelectorAll("h1, h2")).toHaveLength(1);
    await selectFilter("active");
    expect(container.querySelector("h1")?.textContent).toBe("Chats");
    await click('[data-testid="mobile-header-more"]');
    await click('[data-testid="mobile-header-back"]');
    expect(history.goBack).toHaveBeenCalledOnce();
    await click('[data-testid="conversation-history-new-chat"]');
    expect(onStartNewConversation).toHaveBeenCalledOnce();
    expect(onRequestClose).toHaveBeenCalledOnce();
  });

  it("keeps the desktop drawer title and controls when a mobile header renderer is supplied", async () => {
    const renderMobileHeader = vi.fn(() => null);
    await render({ renderMobileHeader, onRequestClose: vi.fn() });
    expect(renderMobileHeader).not.toHaveBeenCalled();
    expect(container.querySelector("h2")?.textContent).toBe("Chats");
    expect(container.querySelector('[data-testid="conversation-history-close"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="conversation-history-search"]')).not.toBeNull();
  });

  it("keeps mobile status filters accessible while name search is collapsed", async () => {
    viewportWidth = 390;
    mocks.conversations.push(conversation("archived", { lifecycleStatus: "archived" }));
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    expect(container.querySelector('[data-testid="conversation-history-close"]')).toBeNull();
    await selectFilter("archived");
    expect(container.querySelector('[data-testid="conversation-history-search"]')).toBeNull();
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="conversation-history-item"]')?.textContent).toBe("Chat archived");
    await selectFilter("active");
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).toBeNull();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it.each(["toggle", "Escape"])("clears and collapses name search with %s without closing Chats", async (method) => {
    viewportWidth = 390;
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    await search("Chat b");
    if (method === "toggle") await click('[data-testid="conversation-history-search-toggle"]');
    else await act(async () => {
      container.querySelector('input')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="conversation-history-search"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(2);
    expect(document.activeElement).toBe(container.querySelector('[data-testid="conversation-history-search-toggle"]'));
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it("reveals a restored query when Chats remounts without focusing the input", async () => {
    viewportWidth = 390;
    function Harness() {
      const navigation = useStudioListNavigation("viewer");
      const [visible, setVisible] = useState(true);
      return <StudioListNavigationProvider value={navigation}>
        <button data-testid="return-to-chats" onClick={() => setVisible(true)}>Return to Chats</button>
        {visible ? <ConversationHistoryTab onRequestClose={() => setVisible(false)} /> : null}
      </StudioListNavigationProvider>;
    }
    await act(async () => root.render(<MemoryRouter initialEntries={["/studio?workspaceTab=history"]}><Harness /></MemoryRouter>));
    await search("Chat b");
    await click('[data-testid="conversation-history-item"]');
    expect(container.querySelector('[data-testid="conversation-history-panel"]')).toBeNull();
    const back = container.querySelector<HTMLButtonElement>('[data-testid="return-to-chats"]')!;
    back.focus();
    await click('[data-testid="return-to-chats"]');
    expect(container.querySelector<HTMLInputElement>('[data-testid="conversation-history-search"]')?.value).toBe("Chat b");
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(1);
    expect(document.activeElement).toBe(back);
  });

  it("shows status counts and selection, dismissing the menu without clearing the search", async () => {
    mocks.conversations = [
      conversation("a"),
      conversation("b"),
      conversation("archived-match", { lifecycleStatus: "archived" }),
      conversation("archived-other", { lifecycleStatus: "archived" }),
      conversation("hidden", { lifecycleStatus: "hidden" }),
      conversation("deleted", { lifecycleStatus: "deleted" }),
    ];
    await render();
    await search("archived-match");
    await click('[data-testid="conversation-history-filter"]');

    const menu = document.querySelector('[role="menu"][aria-label="Show chats"]');
    expect(menu).not.toBeNull();
    const options = Array.from(menu?.querySelectorAll('[role="menuitemradio"]') ?? []);
    expect(options.map((option) => option.textContent)).toEqual([
      "Active (2)", "Archived (2)", "Hidden (1)", "Trash (1)",
    ]);
    expect(options.map((option) => option.getAttribute("aria-checked"))).toEqual([
      "true", "false", "false", "false",
    ]);

    await click('[role="menuitemradio"][data-key="archived"]');
    expect(document.querySelector('[role="menu"][aria-label="Show chats"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[data-testid="conversation-history-search"]')?.value).toBe("archived-match");
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="conversation-history-item"]')?.textContent).toBe("Chat archived-match");
    await click('[data-testid="conversation-history-filter"]');
    expect(document.querySelector('[role="menuitemradio"][data-key="archived"]')?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[role="menuitemradio"][data-key="active"]')?.getAttribute("aria-checked")).toBe("false");
  });

  it.each([
    ["archived", "Archived", "Archived chats"],
    ["hidden", "Hidden", "Hidden chats"],
    ["deleted", "Trash", "Trash"],
  ])("makes the %s filter visible and clears its indication when returning to active chats", async (status, label, title) => {
    await render();
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).toBeNull();
    await selectFilter(status);
    expect(container.querySelector("h2")?.textContent).toBe(title);
    expect(container.querySelector('[data-testid="conversation-history-filter"]')?.getAttribute("aria-label")).toBe(`Filter chats: ${label}`);
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).not.toBeNull();
    await selectFilter("active");
    expect(container.querySelector("h2")?.textContent).toBe("Chats");
    expect(container.querySelector('[data-testid="conversation-history-filter"]')?.getAttribute("aria-label")).toBe("Filter chats: Active");
    expect(container.querySelector('[data-testid="conversation-history-filter-indicator"]')).toBeNull();
  });

  it("returns focus to the filter on Escape without closing the drawer", async () => {
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="conversation-history-filter"]');
    await act(async () => trigger?.focus());
    await click('[data-testid="conversation-history-filter"]');
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Show chats"]');
    expect(menu).not.toBeNull();
    await act(async () => {
      menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    expect(document.querySelector('[role="menu"][aria-label="Show chats"]')).toBeNull();
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes an open tab from its single row menu without selecting or changing the chat", async () => {
    await render();
    await click('[data-testid="conversation-history-menu-a"]');
    expect(document.querySelector('[data-testid="conversation-history-menu-keep-open"]')).toBeNull();
    await click('[data-testid="conversation-history-menu-close-tab"]');
    expect(mocks.closeTab).toHaveBeenCalledWith("tab-a");
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.setConversationLifecycleStatus).not.toHaveBeenCalled();
  });

  it.each([800, 1280])("keeps a preview open from its row menu without navigating (%ipx)", async (width) => {
    viewportWidth = width;
    mocks.preview = true;
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    await click('[data-testid="conversation-history-menu-a"]');
    await click('[data-testid="conversation-history-menu-keep-open"]');
    expect(mocks.keepTabOpen).toHaveBeenCalledWith("tab-a");
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.requestUrlPush).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it("dismisses history without changing its underlying conversation", async () => {
    const onRequestClose = vi.fn();
    await render({ onRequestClose });
    await click('[data-testid="conversation-history-close"]');
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
    expect(mocks.closeTab).not.toHaveBeenCalled();
  });

  it("lists a tool's own active work thread only under From tools, never among the person's chats", async () => {
    mocks.conversations = [
      conversation("a", { controllerId: "remote-a" }),
      conversation("b"),
      // a tool's own root work thread: a private row the tool wrote, not the person
      conversation("tool-root", { title: "Site work: orders", toolSource: "example-tool", visibility: "private" }),
      // a tool thread nested under the person's chat stays with that chat
      conversation("tool-child", { title: "Site work: notes", toolSource: "example-tool", parentConversationId: "remote-a", threadKind: "tool" }),
    ];
    await render();
    const titles = () => Array.from(container.querySelectorAll('[data-testid="conversation-history-item"]')).map((row) => row.textContent);
    expect(titles()).not.toContain("Site work: orders");
    expect(titles()).toEqual(expect.arrayContaining(["Chat a", "Chat b"]));

    await click('[data-testid="conversation-history-filter"]');
    const options = Array.from(document.querySelectorAll('[role="menu"][aria-label="Show chats"] [role="menuitemradio"]'));
    expect(options.map((option) => option.textContent)).toEqual([
      "Active (3)", "Archived (0)", "Hidden (0)", "Trash (0)", "From tools (1)",
    ]);
    await click('[role="menuitemradio"][data-key="tools"]');
    expect(titles()).toEqual(["Site work: orders"]);
    expect(container.querySelector("h2")?.textContent).toBe("From tools");
  });

  it.each([
    ["archive", "archived"],
    ["hide", "hidden"],
    ["delete", "deleted"],
  ] as const)("keeps a tool's work thread reachable after %s: it is listed under that status and restores to From tools", async (action, status) => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    mocks.conversations = [
      conversation("a"),
      conversation("tool-root", { title: "Site work: orders", toolSource: "example-tool" }),
    ];
    mocks.setConversationLifecycleStatus.mockImplementation((id: string, next: ConversationState["lifecycleStatus"]) => {
      mocks.conversations = mocks.conversations.map((entry) => entry.localId === id ? { ...entry, lifecycleStatus: next } : entry);
    });
    const titles = () => Array.from(container.querySelectorAll('[data-testid="conversation-history-item"]')).map((row) => row.textContent);
    const counts = async () => {
      await click('[data-testid="conversation-history-filter"]');
      const labels = Array.from(document.querySelectorAll('[role="menu"][aria-label="Show chats"] [role="menuitemradio"]'))
        .map((option) => option.textContent);
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      return labels;
    };
    await render();
    await selectFilter("tools");
    expect(titles()).toEqual(["Site work: orders"]);

    await click('[data-testid="conversation-history-menu-tool-root"]');
    await click(`[role="menuitem"][data-key="${action}"]`);
    expect(mocks.setConversationLifecycleStatus).toHaveBeenCalledWith("tool-root", status);
    await render();
    expect(titles()).toEqual([]);
    const label = { archived: "Archived", hidden: "Hidden", deleted: "Trash" }[status];
    expect(await counts()).toContain(`${label} (1)`);
    await selectFilter(status);
    expect(titles()).toEqual(["Site work: orders"]);

    await click('[data-testid="conversation-history-menu-tool-root"]');
    await click('[role="menuitem"][data-key="restore"]');
    expect(mocks.setConversationLifecycleStatus).toHaveBeenLastCalledWith("tool-root", "active");
    await render();
    expect(titles()).toEqual([]);
    await selectFilter("tools");
    expect(titles()).toEqual(["Site work: orders"]);
    await selectFilter("active");
    expect(titles()).toEqual(["Chat a"]);
  });

  it("keeps a nested tool thread whose parent is not loaded among the person's chats", async () => {
    mocks.conversations = [
      conversation("a"),
      conversation("orphan", { title: "Site work: notes", toolSource: "example-tool", parentConversationId: "remote-missing", threadKind: "tool" }),
    ];
    await render();
    const titles = Array.from(container.querySelectorAll('[data-testid="conversation-history-item"]')).map((row) => row.textContent);
    expect(titles).toEqual(expect.arrayContaining(["Chat a", "Site work: notes"]));
    await click('[data-testid="conversation-history-filter"]');
    expect(document.querySelector('[role="menuitemradio"][data-key="tools"]')).toBeNull();
  });

  it("offers no From tools filter when no tool wrote a thread", async () => {
    await render();
    await click('[data-testid="conversation-history-filter"]');
    expect(document.querySelector('[role="menuitemradio"][data-key="tools"]')).toBeNull();
  });

  it("keeps search results nested under matching parents and status filters usable", async () => {
    mocks.activeConversationId = null;
    mocks.conversations = [
      conversation("a", { controllerId: "remote-a" }),
      conversation("child", { parentConversationId: "remote-a" }),
      conversation("archived", { lifecycleStatus: "archived" }),
    ];
    await render();
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(1);
    await search("child");
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="conversation-history-toggle"]')?.getAttribute("aria-expanded")).toBe("true");
    await search("");
    await click('[data-testid="conversation-history-filter"]');
    await click('[role="menuitemradio"][data-key="archived"]');
    expect(container.querySelectorAll('[data-testid="conversation-history-item"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="conversation-history-item"]')?.textContent).toBe("Chat archived");
  });
});
