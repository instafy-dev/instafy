// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioAccount } from "../../../auth/session";
import type { RecentChatVisit } from "../../../navigation/recentChatVisits";
import type { ProductNotification } from "../../../notifications/notificationContract";
import { PROJECT_ACCESS_REFRESH_EVENT } from "../../../projects/projectAccessEvents";
import { CONVERSATION_LIFECYCLE_CHANGED } from "../../../conversations/conversationMetadata";
import { NOTIFICATION_RECEIVED_EVENT } from "../../../notifications/notificationPresentation";
import { useRecentChats } from "../useRecentChats";

const mocks = vi.hoisted(() => ({
  slots: true, allowed: true, signedIn: vi.fn(), session: vi.fn(),
  activity: vi.fn(), visits: vi.fn(), watchVisits: vi.fn(),
}));
vi.mock("../../../auth/session", () => ({
  get accountSwitchingAvailable() { return mocks.slots; },
  currentAccountSlot: "default", isCurrentAccountSelected: () => true,
  isAccountSignedIn: mocks.signedIn, getAccountSession: mocks.session,
}));
vi.mock("../../../services/runtimeController/core", () => ({ isAccountSwitchingAllowed: () => mocks.allowed }));
vi.mock("../../../sdk/instafy", () => ({ controllerClient: {
  activity: { recentChats: mocks.activity },
} }));
vi.mock("../../../navigation/recentChatVisits", () => ({
  readRecentChatVisits: mocks.visits, subscribeRecentChatVisits: mocks.watchVisits,
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const active = { slot: "default", userId: uuid(1), email: "one@example.test" };
const other = { slot: uuid(2), userId: uuid(3), email: "two@example.test" };
const projectId = uuid(4), shared = uuid(5), second = uuid(6);
const when = (at: number) => new Date(at).toISOString();
function shortcut(conversationId: string, title: string, at: number, unread = false) {
  return { projectId, projectName: "One space", conversationId, title, at: when(at), unread };
}
function reply(conversationId: string, at: number, patch: Partial<ProductNotification> = {}): ProductNotification {
  return {
    id: uuid(12), resourceId: uuid(13), resourceType: "message", version: 1, title: "", body: "",
    url: `/studio?projectId=${projectId}&conversationControllerId=${conversationId}`,
    eventName: "conversation.reply", category: "conversations", occurredAt: when(at),
    archivedAt: null, seenAt: null, readAt: null, ...patch,
  };
}
const inbox = (conversationId: string, at: number) => ({
  projectId, conversationId, lastMessageId: uuid(15), lastMessageAt: when(at), orgId: null,
});
type Props = Partial<Parameters<typeof useRecentChats>[0]>;
let root: Root, output: ReturnType<typeof useRecentChats>, accounts: StudioAccount[], visits: RecentChatVisit[];
let visitChange: () => void;

function Harness(props: Props) {
  output = useRecentChats({ userId: active.userId, accessToken: "active", signedIn: accounts, notifications: [], inboxItems: [], ...props });
  return null;
}
async function render(props: Props = {}) { await act(async () => root.render(<Harness {...props} />)); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.resetAllMocks();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  window.dispatchEvent(new Event("pointerdown"));
  root = createRoot(document.createElement("div"));
  accounts = [active, other];
  visits = [];
  mocks.slots = mocks.allowed = true;
  mocks.signedIn.mockImplementation(({ slot, userId }) => accounts.some(a => a.slot === slot && a.userId === userId));
  mocks.session.mockImplementation(async ({ userId }) => ({ userId, accessToken: userId === active.userId ? "active" : "retained" }));
  mocks.watchVisits.mockImplementation(onChange => { visitChange = onChange; return () => {}; });
  mocks.visits.mockImplementation(id => id === active.userId ? visits : []);
  mocks.activity.mockImplementation(async ({ expectedUserId }) => expectedUserId === active.userId
    ? [shortcut(shared, "First login", 100), shortcut(second, "Older", 50)]
    : [shortcut(shared, "Other login", 250, true)]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

describe("recent chats across logins", () => {
  it("uses visits for inclusion without changing activity or read state across logins", async () => {
    visits = [{ projectId, conversationId: second, visitedAt: 300 }, { projectId, conversationId: uuid(99), visitedAt: 400 }];
    await render({ notifications: [reply(shared, 100, { eventName: "run.failed" })] });
    expect(output.chats.map(chat => [chat.title, chat.at, chat.visitedAt, chat.unread])).toEqual([
      ["Older", 50, 300, false], ["Other login", 250, undefined, true], ["First login", 100, undefined, false],
    ]);
    expect(mocks.activity).toHaveBeenCalledTimes(2);
    expect(mocks.activity).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "retained", expectedUserId: other.userId, isCurrent: expect.any(Function),
    }));
    visits = [{ projectId, conversationId: shared, visitedAt: 500 }];
    await act(async () => visitChange());
    expect(output.chats[0]).toMatchObject({ account: active, at: 100, visitedAt: 500, unread: false });
    await render({ notifications: [reply(shared, 450)] });
    expect(output.chats[0]).toMatchObject({ account: active, at: 450, visitedAt: 500, unread: true });
    expect(mocks.activity).toHaveBeenCalledTimes(2);
  });

  it("ignores stale unread state only for the conversation on screen in this login", async () => {
    const notifications = [reply(shared, 400)];
    await render({ visibleConversationId: shared, notifications });
    expect(output.chats.map(chat => [chat.title, chat.unread])).toEqual([
      ["First login", false], ["Other login", true], ["Older", false],
    ]);
    await render({ visibleConversationId: second, notifications });
    expect(output.chats[0].unread).toBe(true);
    expect(mocks.activity).toHaveBeenCalledTimes(2);
  });

  it("uses active inbox and reply state immediately without refetching known destinations on read", async () => {
    accounts = [active];
    await render({ inboxItems: [inbox(shared, 200)], notifications: [reply(second, 250)] });
    expect(output.chats.map(chat => chat.unread)).toEqual([true, true]);
    await render({ notifications: [reply(second, 250, { readAt: when(300) })] });
    expect(output.chats.map(chat => chat.unread)).toEqual([false, false]);
    expect(mocks.activity).toHaveBeenCalledOnce();
    const newer = uuid(20);
    await advance(1000);
    mocks.activity.mockResolvedValueOnce([shortcut(newer, "New", Date.now())]);
    await render({ notifications: [reply(newer, Date.now())], inboxItems: [inbox(newer, Date.now())] });
    expect(output.chats[0]).toMatchObject({ title: "New", unread: true });
    expect(mocks.activity).toHaveBeenCalledTimes(2);
  });

  it("does not invent destinations from local visits or unverified notifications", async () => {
    accounts = [active];
    visits = [{ projectId, conversationId: uuid(44), visitedAt: 350 }];
    mocks.activity.mockResolvedValue([
      shortcut(shared, "Older", 100), shortcut(shared, "Newer", 150), shortcut("bad", "Malformed", 200),
    ]);
    await render({ inboxItems: [inbox(second, 500)], notifications: [reply(uuid(56), 600)] });
    expect(mocks.activity).toHaveBeenCalledWith(expect.objectContaining({ includeIds: [uuid(44)] }));
    expect(output.chats).toMatchObject([{ title: "Newer", at: 150, unread: false }]);
  });

  it("refreshes the owning account on read without clearing another login's identical chat", async () => {
    mocks.activity.mockResolvedValueOnce([shortcut(shared, "First login", 100, true)]);
    await render();
    expect(output.chats.every(chat => chat.unread)).toBe(true);
    await act(async () => { window.dispatchEvent(new Event(NOTIFICATION_RECEIVED_EVENT)); });
    expect(output.chats.filter(chat => chat.unread).map(chat => chat.account.slot)).toEqual([other.slot]);
    mocks.activity.mockResolvedValueOnce([shortcut(shared, "Other login", 250)]);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(NOTIFICATION_RECEIVED_EVENT, { detail: { userId: other.userId } }));
    });
    expect(mocks.activity).toHaveBeenLastCalledWith(expect.objectContaining({ expectedUserId: other.userId }));
    expect(output.chats.some(chat => chat.unread)).toBe(false);
  });

  it.each(["hidden", "archived", "deleted"])("removes %s chats immediately for their owner and reconciles restore", async status => {
    await render();
    const update = (status: string, settled: boolean) => act(async () => {
      window.dispatchEvent(new CustomEvent(CONVERSATION_LIFECYCLE_CHANGED, { detail: {
        userId: active.userId, conversationId: shared, status, settled,
      } }));
    });
    await update(status, false);
    await act(async () => output.refresh());
    expect(output.chats.map(chat => chat.title)).toEqual(["Other login", "Older"]);
    // The controller can restore this chat in a different window.
    await update(status, true);
    expect(output.chats.map(chat => chat.title)).toContain("First login");
    await update(status, false);
    await update("active", false);
    await update("active", true);
    expect(output.chats.map(chat => chat.title)).toEqual(["Other login", "First login", "Older"]);
  });

  it("distinguishes partial errors from empty chats and clears stale titles until retry succeeds", async () => {
    await render();
    mocks.activity.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"));
    await act(async () => output.refresh());
    expect(output.chats).toEqual([]);
    expect(output.loading).toBe(false);
    expect(output.unavailable).toBe(true);
    mocks.activity.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await act(async () => output.refresh());
    expect(output.unavailable).toBe(false);
    expect(output.chats).toEqual([]);
    await act(async () => output.refresh());
    expect(output.chats).toHaveLength(3);
  });

  it("does not use a wrong session or follow a removed login's in-flight response", async () => {
    mocks.session.mockResolvedValue({ userId: active.userId, accessToken: "active" });
    await render();
    expect(output.chats.every(chat => chat.account.userId === active.userId)).toBe(true);
    expect(mocks.activity).toHaveBeenCalledOnce();
    mocks.session.mockImplementation(async ({ userId }) => ({ userId, accessToken: "valid" }));
    await act(async () => output.refresh());
    const chat = output.chats.find(row => row.account.slot === other.slot)!;
    expect(chat).toBeTruthy();
    let finish!: () => void;
    mocks.activity.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([shortcut(shared, "Stale", 500)]);
    }));
    const opening = output.revalidate(chat);
    accounts = [active];
    await render();
    finish();
    expect(await opening).toBe(false);
    expect(output.chats.every(row => row.account.userId === active.userId)).toBe(true);
    expect(await output.revalidate(chat)).toBe(false);
  });

  it("requires a fresh exact account, project and conversation match before switching", async () => {
    await render();
    const chat = output.chats[0];
    expect(await output.revalidate(chat)).toBe(true);
    expect(mocks.activity).toHaveBeenLastCalledWith(expect.objectContaining({
      conversationId: chat.conversationId, includeIds: undefined,
    }));
    await act(async () => { expect(await output.revalidate({ ...chat, projectId: uuid(89) })).toBe(false); });
    mocks.activity.mockResolvedValueOnce([]);
    await act(async () => { expect(await output.revalidate(chat)).toBe(false); });
    expect(output.chats.map(row => row.title)).toEqual(["First login", "Older"]);
    mocks.allowed = false;
    expect(await output.revalidate(chat)).toBe(false);
    await render();
    expect(output.chats).toEqual([]);
  });

  it("does not restore a revoked title from an older poll", async () => {
    await render();
    const chat = output.chats[0];
    let finish!: () => void;
    mocks.activity.mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([shortcut(shared, "Stale", 500)]);
    }));
    await act(async () => output.refresh());
    mocks.activity.mockRejectedValueOnce(new Error("denied"));
    await act(async () => { expect(await output.revalidate(chat)).toBe(false); });
    await act(async () => finish());
    expect(output.chats).toEqual([]);
    expect(output.unavailable).toBe(true);
    expect(output.loading).toBe(false);
  });

  it("preserves rows during refresh and removes a deleted space immediately", async () => {
    await render();
    const chat = output.chats[0];
    let finish!: () => void;
    mocks.activity.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([shortcut(shared, "Stale", 500)]);
    }));
    const opening = output.revalidate(chat);
    await act(async () => {});
    mocks.activity.mockImplementation(() => new Promise(() => {}));
    await act(async () => output.refresh());
    expect(output.chats).toHaveLength(3);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(PROJECT_ACCESS_REFRESH_EVENT, { detail: { deletedProjectId: projectId } }));
    });
    expect(output.chats).toEqual([]);
    finish();
    expect(await opening).toBe(false);
    await render({ userId: null, accessToken: null });
    expect(output.chats).toEqual([]);
    expect(output.loading).toBe(false);
  });

  it("does not restart account reads on active token rotation and clears rows on logout", async () => {
    await render();
    await render({ accessToken: "rotated" });
    expect(mocks.activity).toHaveBeenCalledTimes(2);
    expect(output.chats).toHaveLength(3);
    const chat = output.chats[0];
    await render({ userId: null, accessToken: null });
    expect(output.chats).toHaveLength(0);
    expect(await output.revalidate(chat)).toBe(false);
    await advance(120_000);
    expect(mocks.activity).toHaveBeenCalledTimes(2);
  });

  it("uses the active session alone when login slots are unavailable", async () => {
    mocks.slots = false;
    await render();
    expect(output.chats.map(row => row.title)).toEqual(["First login", "Older"]);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.activity).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "active", expectedUserId: active.userId }));
  });

  it("uses a single small retained-login read per interval and suspends in the background", async () => {
    await render();
    await advance(90_000);
    expect(mocks.activity).toHaveBeenCalledTimes(5);
    await advance(30_000);
    expect(mocks.activity).toHaveBeenCalledTimes(7);
    mocks.activity.mockResolvedValueOnce([shortcut(shared, "Other login", 250)]);
    await advance(30_000);
    expect(mocks.activity).toHaveBeenCalledTimes(8);
    expect(output.chats.find(row => row.account.slot === other.slot)?.unread).toBe(false);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(600_000);
    expect(mocks.activity).toHaveBeenCalledTimes(8);
  });
});
