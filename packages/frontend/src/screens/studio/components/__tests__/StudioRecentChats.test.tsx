// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecentChat } from "../../recentChats";
import { StudioRecentChats } from "../StudioRecentChats";

const fixture = vi.hoisted(() => ({
  chats: [] as RecentChat[], guard: vi.fn(), refresh: vi.fn(), showStatus: vi.fn(), onOpen: vi.fn(),
  onSelect: vi.fn(), revalidate: vi.fn(), switchAccount: vi.fn(), proceed: vi.fn(),
}));
vi.mock("../../../../navigation/StudioDraftNavigationGuard", () => ({ useStudioGuardedAccountChange: () => fixture.guard }));
vi.mock("../../../../auth/session", () => ({ switchAccount: fixture.switchAccount }));
vi.mock("../../../../services/runtimeController/core", () => ({ isAccountSwitchingAllowed: () => true }));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => fixture }));

const here: RecentChat = {
  account: { userId: "a", email: "local@example.test", slot: "first" },
  projectId: "project", conversationId: "chat", projectName: "Studio", title: "Next steps",
  unread: false, at: 2,
};
const other: RecentChat = {
  ...here, account: { userId: "b", email: "other@example.test", slot: "second" }, unread: true, at: 1,
};

describe("Studio recent chats", () => {
  let host: HTMLDivElement;
  let root: Root;
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-recent-chat"]')];
  const click = async (index: number) => { await act(async () => { rows()[index].click(); }); };
  const render = async (picker = false, unavailable = false, loading = false, visit = 1) => {
    await act(async () => root.render(<MemoryRouter><StudioRecentChats key={visit}
      userId="a" feed={{ ...fixture, loading, unavailable }} onOpen={fixture.onOpen} mobile={picker}
      activeProjectId="project" visibleConversationId="chat"
      picker={picker ? { activeId: "active", onSelect: fixture.onSelect, tabs: [
        { id: "active", projectId: "project", controllerId: "chat", conversationId: "local", orgKey: "org",
          title: here.title, spaceName: here.projectName, preview: false },
        { id: "draft", projectId: "project", conversationId: "draft", orgKey: "org",
          title: "Work in progress", spaceName: here.projectName, preview: false, dirty: true, running: true },
      ] } : undefined} />
    </MemoryRouter>));
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    fixture.chats = [here, other];
    fixture.revalidate.mockResolvedValue(true);
    fixture.switchAccount.mockImplementation((_account, _path, guard) => {
      guard(fixture.proceed);
      return Promise.resolve(true);
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("uses the owner and space for selection and only labels another account", async () => {
    await render();
    const [active, second] = rows();
    expect(active.getAttribute("aria-current")).toBe("page");
    expect(active.getAttribute("aria-label")).toBe("Next steps, Studio");
    expect(second.hasAttribute("aria-current")).toBe(false);
    expect(second.getAttribute("aria-label")).toBe("Next steps, Studio, other@example.test, Unread");
    expect(second.dataset.unread).toBe("true");
    fixture.chats = [here];
    await render();
    expect(rows()).toHaveLength(1);
    expect(host.textContent).not.toContain("@");
    await click(0);
    expect(fixture.onOpen).toHaveBeenCalledWith({ kind: "conversation", projectId: "project", conversationControllerId: "chat" });
    expect(fixture.revalidate).not.toHaveBeenCalled();
    expect(fixture.switchAccount).not.toHaveBeenCalled();
  });

  it("shows the account once without repeating Home as a space label", async () => {
    fixture.chats = [here, other].map(chat => ({ ...chat, title: "Home", projectName: "Home", isPersonalHome: true }));
    await render();
    expect(rows()[0].getAttribute("aria-label")).toBe("Home");
    expect(rows()[1].getAttribute("aria-label")).toBe("Home, other@example.test, Unread");
    expect(rows()[1].textContent).not.toContain("·");
  });

  it("hides stale unread state only for the visible desktop chat", async () => {
    fixture.chats = [{ ...here, unread: true }, other, { ...here, projectId: "another", unread: true }];
    await render();
    expect(rows().map(row => row.dataset.unread)).toEqual(["false", "true", "true"]);
    expect(rows()[0].getAttribute("aria-label")).not.toContain("Unread");
  });

  it("rechecks the destination, guards unfinished work and leaves marking read to the chat", async () => {
    await render();
    await click(1);
    expect(fixture.revalidate).toHaveBeenCalledWith(other);
    expect(fixture.switchAccount).toHaveBeenCalledWith(other.account,
      "/studio?projectId=project&conversationControllerId=chat", expect.any(Function),
      { isCurrent: expect.any(Function), revalidate: expect.any(Function) });
    expect(fixture.guard).toHaveBeenCalledOnce();
    expect(fixture.proceed).not.toHaveBeenCalled();
    expect(rows()[1].dataset.unread).toBe("true");
    fixture.guard.mock.calls[0][0]();
    expect(fixture.proceed).toHaveBeenCalledOnce();
  });

  it("leaves a revoked target alone and refreshes the list", async () => {
    fixture.revalidate.mockResolvedValue(false);
    await render();
    await click(1);
    expect(fixture.switchAccount).not.toHaveBeenCalled();
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(fixture.showStatus).toHaveBeenCalledOnce();
  });

  it("ignores a slow switch after a newer press", async () => {
    let finish!: (value: boolean) => void;
    fixture.revalidate.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
    await render();
    await click(1);
    expect(host.querySelector("ul")?.getAttribute("aria-busy")).toBe("true");
    await click(0);
    await act(async () => finish(true));
    expect(host.querySelector("ul")?.getAttribute("aria-busy")).toBe("false");
    expect(fixture.onOpen).toHaveBeenCalledOnce();
    expect(fixture.switchAccount).not.toHaveBeenCalled();
    expect(fixture.showStatus).not.toHaveBeenCalled();
  });

  it("does not repeat open chats in the compact sheet, even with overlapping IDs across logins", async () => {
    await render(true);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(other.account.email);
    const tabs = host.querySelectorAll<HTMLButtonElement>('[data-testid^="mobile-navigation-chat-tab-"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute("aria-current")).toBe("page");
    expect(tabs[1].getAttribute("aria-label")).toContain("Unsent draft, Reply in progress");
    await act(async () => tabs[1].click());
    expect(fixture.onSelect).toHaveBeenCalledWith("draft");
    expect(fixture.onOpen).not.toHaveBeenCalled();
  });

  it("appends late rows until the next opening, while removing inaccessible chats immediately", async () => {
    fixture.chats = [here];
    await render(true);
    const first = () => host.querySelector("ul button")?.getAttribute("aria-label");
    expect(first()).toBe("Next steps, Studio");
    fixture.chats = [{ ...other, at: 5 }, { ...here, unread: true }];
    await render(true);
    expect(first()).toBe("Next steps, Studio, Unread");
    await render(true, false, false, 2);
    expect(first()).toContain(other.account.email);
    fixture.chats = [here];
    await render(true, false, false, 2);
    expect(host.textContent).not.toContain(other.account.email);
  });

  it("distinguishes partial and total errors, loading and a genuinely empty list", async () => {
    await render(false, true);
    expect(host.textContent).toContain("Couldn’t load some chats");
    expect(rows()).toHaveLength(2);
    fixture.chats = [];
    await render(false, true);
    expect(host.textContent).not.toContain("No recent chats");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="sidebar-recent-retry"]')!.click());
    expect(fixture.refresh).toHaveBeenCalledOnce();
    await render(false, false, true);
    expect(host.textContent).toContain("Loading chats");
    await render();
    expect(host.textContent).toContain("No recent chats yet");
  });

  it("reports a failed feed even when the local open tab and draft remain usable", async () => {
    fixture.chats = [];
    await render(true, true);
    expect(host.textContent).toContain("Couldn’t load chats.");
    expect(host.textContent).toContain("Work in progress");
    const active = host.querySelector<HTMLButtonElement>('[data-testid="mobile-navigation-chat-tab-active"]')!;
    await act(async () => active.click());
    expect(fixture.onSelect).toHaveBeenCalledWith("active");
  });

  it("keeps older unread chats visible after the short recent list", async () => {
    fixture.chats = [...Array.from({ length: 15 }, (_, index) => ({ ...here, conversationId: String(index) })), other];
    await render();
    expect(rows()).toHaveLength(9);
    expect(rows().at(-1)?.dataset.unread).toBe("true");
  });
});
