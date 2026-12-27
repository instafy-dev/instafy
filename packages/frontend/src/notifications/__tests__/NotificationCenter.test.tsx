// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ list: vi.fn(), state: vi.fn(), readAll: vi.fn(), getPreferences: vi.fn(), savePreferences: vi.fn(), navigate: vi.fn(), show: vi.fn(), hide: vi.fn(), foreground: false, subscription: false }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: { list: mocks.list, updateState: mocks.state, readAll: mocks.readAll, getPreferences: mocks.getPreferences, savePreferences: mocks.savePreferences } } }));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.show, hideStatus: mocks.hide }) }));
vi.mock("../notificationPresentation", () => ({ NOTIFICATION_RECEIVED_EVENT: "instafy:notification-received", claimNotificationPresentation: vi.fn(async () => true) }));
vi.mock("../assistantMessageNotifications", () => ({ areMessageNotificationsEnabled: () => false, enableMessageNotifications: async () => true, isAppInForeground: () => mocks.foreground, notifyAssistantMessage: vi.fn() }));
vi.mock("../webPushRegistration", () => ({ hasActiveWebPushSubscription: async (owner: string) => mocks.subscription && owner === A }));
const listSessions = vi.hoisted(() => vi.fn());
vi.mock("../../services/runtimeController/previewSessions", () => ({
  PREVIEW_SESSION_EVENT: "instafy:preview-session",
  listPreviewSessions: listSessions,
}));
import { claimNotificationPresentation } from "../notificationPresentation";
import { useNotificationCenter } from "../useNotificationCenter";
import { CONVERSATION_REPLY_NOTIFIED_EVENT, registerOpenConversation, registerOpenPreviewSession, resetOpenConversationsForTests } from "../openConversations";
import { NOTIFICATION_FEED_CHANGED_EVENT } from "../notificationFeedEvents";
// A push (Web Push, native or a local acknowledgement): refresh everything now.
const RECEIVED = "instafy:notification-received";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const RECEIPT = "33333333-3333-4333-8333-333333333333";
function previewSignal(action?: "invite" | "join", notificationEventId = RECEIPT) {
  window.dispatchEvent(new CustomEvent("instafy:preview-session", { detail: {
    projectId: A, conversationId: B, previewId: "preview",
    ...(action && { action, notificationEventId }), name: "Untrusted", title: "Not authoritative",
  } }));
}
const event = (id = A) => ({ id, eventName: "support.reply", version: 1, category: "support", resourceId: id, resourceType: "support_report", occurredAt: "2026-09-06T12:00:00Z", title: "Instafy", body: "Support replied to your report.", url: `/studio?supportReportId=${id}`, readAt: null as string | null, seenAt: null, archivedAt: null });
const reply = (id: string, conversation: string) => ({
  ...event(id), eventName: "conversation.reply", category: "conversations", resourceType: "conversation", resourceId: conversation,
  body: "There is a new reply in your conversation.", url: `/studio?projectId=${A}&conversationControllerId=${conversation}`,
});
const page = (items = [event()], nextCursor: string | null = null) => ({ items, nextCursor, unreadCount: items.length, asOf: "2026-09-06T12:01:00Z" });
const preferences = { hidePreviews: true, preferences: [{ category: "support", channel: "local", enabled: true }] };
function Harness({ userId = A, token = `token-${userId}`, chatName }: { userId?: string; token?: string; chatName?: (id: string) => string | null }) {
  const center = useNotificationCenter({ userId, accessToken: token, navigate: mocks.navigate, chatName, activeProjectId: A });
  return <div>
    {center.error ? <p role="alert">{center.error}</p> : null}
    <span data-testid="count">{center.page.items.length}</span>
    <span data-testid="loading">{String(center.loading)}</span>
    {center.page.items.map(item => <button key={item.id} data-testid={`notification-${item.id}`} data-read={Boolean(item.readAt)} onClick={() => void center.markRead([item])}>{item.body}</button>)}
    <button onClick={() => void center.refresh()}>Retry</button>
    <button onClick={() => void center.loadMore()}>Load more</button>
    <button onClick={() => void center.markRead(center.page.items)}>Mark loaded read</button>
  </div>;
}
let root: Root;
let container: HTMLDivElement;
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
  expect(button, `button ${text}`).toBeTruthy();
  await act(async () => button?.click());
}
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks(); mocks.foreground = false; mocks.subscription = false;
  mocks.list.mockResolvedValue(page()); mocks.state.mockResolvedValue(undefined); mocks.readAll.mockResolvedValue(undefined); mocks.getPreferences.mockResolvedValue(preferences); mocks.savePreferences.mockResolvedValue(preferences);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(<Harness />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
describe("notification center", () => {
  it("clears the offer only on account change without marking a queued reply seen", async () => {
    await act(async () => root.render(<Harness token="refreshed" />));
    expect(mocks.hide).not.toHaveBeenCalledWith("reply-notifications");
    mocks.foreground = true;
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    const queued = mocks.show.mock.calls.at(-1)![3];
    // Closing a visible offer can synchronously promote the next toast.
    mocks.hide.mockImplementationOnce((id) => {
      if (id === "reply-notifications") queued.onShow();
    });
    mocks.list.mockResolvedValue(page([]));
    await act(async () => root.render(<Harness key={B} userId={B} />));
    expect(mocks.hide).toHaveBeenCalledWith("reply-notifications");
    expect(mocks.state).not.toHaveBeenCalledWith(expect.objectContaining({ action: "seen" }));
  });

  it.each(["chat", "preview"])("acknowledges a targeted invite on the foreground %s without repeating it", surface => {
    mocks.foreground = true;
    const close = surface === "chat" ? registerOpenConversation(B) : registerOpenPreviewSession(B, "preview");
    try {
      previewSignal();
      previewSignal("invite", "malformed");
      expect(mocks.state).not.toHaveBeenCalled();
      previewSignal("invite");
      expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: RECEIPT, expectedUserId: A, action: "seen" }));
      expect(listSessions).not.toHaveBeenCalled();
      expect(mocks.show).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalled();
      mocks.foreground = false;
      previewSignal("invite");
      expect(mocks.state).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each([true, false])("joins the push receipt to the existing invitation toast (receipt before presentation: %s)", async early => {
    mocks.foreground = true;
    listSessions.mockResolvedValue([{ previewId: "preview", sessionId: "session", previewTitle: "Coffee ride",
      organizerUserId: B, members: [{ userId: B, name: "Nora", status: "joined" }, { userId: A, status: "invited" }] }]);
    await act(async () => { previewSignal(); });
    const toast = mocks.show.mock.calls[0][3];
    if (early) await act(async () => { previewSignal("invite"); });
    expect(mocks.state).not.toHaveBeenCalled();
    toast.onShow();
    if (!early) await act(async () => { previewSignal("invite"); });
    await act(async () => { previewSignal("invite"); });
    expect(mocks.show).toHaveBeenCalledOnce();
    expect(mocks.state).toHaveBeenCalledOnce();
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: RECEIPT, action: "seen", expectedUserId: A }));
    toast.onAction();
    expect(mocks.state).toHaveBeenLastCalledWith(expect.objectContaining({ id: RECEIPT, action: "read", expectedUserId: A }));
    expect(mocks.navigate).toHaveBeenCalledWith(`/studio?projectId=${A}&conversationControllerId=${B}`);
  });

  it.each([true, false])("presents a fresh invite receipt for the same session after a missed leave (closed: %s)", async closed => {
    mocks.foreground = true;
    listSessions.mockResolvedValue([{ previewId: "preview", sessionId: "session", previewTitle: "Coffee ride",
      organizerUserId: B, members: [{ userId: B, name: "Nora", status: "joined" }, { userId: A, status: "invited" }] }]);
    await act(async () => { previewSignal("invite"); });
    const first = mocks.show.mock.calls[0][3];
    first.onShow();
    if (closed) first.onClose();
    // The following invite overtakes the leave read. Membership appears
    // unchanged and only the distinct receipt identifies a new invitation.
    const next = "44444444-4444-4444-8444-444444444444";
    await act(async () => { previewSignal(); previewSignal("invite", next); });
    expect(mocks.show).toHaveBeenCalledTimes(2);
    expect(mocks.state).toHaveBeenCalledOnce();
    first.onAction();
    expect(mocks.navigate).not.toHaveBeenCalled();
    const second = mocks.show.mock.calls[1][3];
    second.onShow();
    expect(mocks.state).toHaveBeenLastCalledWith(expect.objectContaining({ id: next, action: "seen" }));
    await act(async () => { previewSignal("invite", next); });
    expect(mocks.show).toHaveBeenCalledTimes(2);
    expect(mocks.state).toHaveBeenCalledTimes(2);
  });

  it("preserves the organizer receipt if another member joins before the first roster returns", async () => {
    mocks.foreground = true;
    const group = { previewId: "preview", sessionId: "session", previewTitle: "Coffee ride", organizerUserId: A,
      members: [{ userId: B, status: "joined" }, { userId: A, status: "joined" }] };
    listSessions.mockResolvedValue([group]);
    // The controller batches arrivals, so the second invalidation has no receipt of its own.
    await act(async () => { previewSignal("join"); previewSignal(); });
    expect(mocks.show).toHaveBeenCalledOnce();
    expect(mocks.state).not.toHaveBeenCalled();
    mocks.show.mock.calls[0][3].onShow();
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: RECEIPT, expectedUserId: A, action: "seen" }));
  });

  it("only announces a guest to the verified organizer away from the session and drops old-account actions", async () => {
    mocks.foreground = true;
    const group = { previewId: "preview", sessionId: "session", previewTitle: "Coffee ride", organizerUserId: A,
      members: [{ userId: B, name: "Nora", status: "joined" }, { userId: A, status: "joined" }] };
    listSessions.mockResolvedValueOnce([{ ...group, organizerUserId: B }]).mockResolvedValue([group]);
    await act(async () => { previewSignal("join"); });
    await act(async () => { previewSignal(); });
    expect(mocks.show).not.toHaveBeenCalled();
    await act(async () => { previewSignal("join"); });
    expect(mocks.show).toHaveBeenCalledWith("Someone joined “Coffee ride”.", "info", 10_000,
      expect.objectContaining({ actionLabel: "Open chat" }));
    const toast = mocks.show.mock.calls[0][3];
    expect(mocks.state).not.toHaveBeenCalled();
    toast.onShow();
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: RECEIPT, action: "seen", expectedUserId: A }));
    await act(async () => { root.render(<Harness userId={B} />); });
    toast.onAction();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.state).toHaveBeenCalledOnce();
  });

  it("announces a verified invitation in another chat once and opens that chat without joining", async () => {
    const change = () => window.dispatchEvent(new CustomEvent("instafy:preview-session", {
      detail: { projectId: A, conversationId: B, previewId: "preview", name: "Untrusted", title: "Not authoritative" },
    }));
    mocks.foreground = true;
    listSessions.mockResolvedValue([{ previewId: "preview", sessionId: "session", previewTitle: "Coffee ride",
      organizerUserId: B, members: [{ userId: B, name: "Nora", status: "joined" }, { userId: A, status: "invited" }] }]);
    const close = registerOpenConversation(B);
    try { change(); expect(listSessions).not.toHaveBeenCalled(); } finally { close(); }
    await act(async () => { change(); });
    await act(async () => { change(); });
    expect(mocks.show).toHaveBeenCalledOnce();
    expect(mocks.show).toHaveBeenCalledWith("Nora invited you to “Coffee ride”.", "info", 10_000,
      expect.objectContaining({ actionLabel: "Open chat", nonPreemptive: true }));
    mocks.show.mock.calls[0][3].onAction();
    expect(mocks.navigate).toHaveBeenCalledWith(`/studio?projectId=${A}&conversationControllerId=${B}`);
    listSessions.mockResolvedValue([]);
    await act(async () => { change(); });
    expect(mocks.hide).toHaveBeenCalledWith(`session-invite:${A}:preview`);
  });

  it("lets a visible preview present its own reinvitation while still announcing other sites", async () => {
    mocks.foreground = true;
    const change = (previewId: string) => window.dispatchEvent(new CustomEvent("instafy:preview-session", {
      detail: { projectId: A, conversationId: B, previewId },
    }));
    listSessions.mockResolvedValue(["ride", "hike"].map(previewId => ({
      previewId, sessionId: previewId, previewTitle: previewId, organizerUserId: B,
      members: [{ userId: B, name: "Nora", status: "joined" }, { userId: A, status: "invited" }],
    })));
    const close = registerOpenPreviewSession(B, "ride");
    try {
      await act(async () => { change("ride"); });
      expect(listSessions).not.toHaveBeenCalled();
      expect(mocks.show).not.toHaveBeenCalled();
      await act(async () => { change("hike"); });
      expect(mocks.show.mock.calls[0][0]).toContain("hike");
    } finally { close(); }
    await act(async () => { change("ride"); });
    expect(mocks.show.mock.calls[1][0]).toContain("ride");
  });

  it("does not fetch an invitation when local conversation alerts are disabled", async () => {
    mocks.getPreferences.mockResolvedValue({ preferences: [{ category: "conversations", channel: "local", enabled: false }] });
    await act(async () => root.render(<Harness token="changed" />));
    mocks.foreground = true;
    window.dispatchEvent(new CustomEvent("instafy:preview-session", { detail: { projectId: A, conversationId: B, previewId: "preview" } }));
    expect(listSessions).not.toHaveBeenCalled();
  });

  it("exposes Home data and acknowledges only the displayed IDs", async () => {
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("1");
    await click("Mark loaded read");
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: A, action: "read", accessToken: `token-${A}`, expectedUserId: A, isCurrent: expect.any(Function) }));
    expect(mocks.readAll).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="notification-center-bell"]')).toBeNull();
    const pin = mocks.state.mock.calls.find(([args]) => args.action === "read")?.[0].isCurrent;
    expect(pin()).toBe(true);
    await act(async () => root.render(<Harness token="updated-token" />));
    expect(pin()).toBe(false);
  });
  it("loads older unread pages even when they are outside the first Recent page", async () => {
    mocks.list.mockImplementation(async ({ view, before }) => view === "unread" ? (before ? page([event(B)]) : page([event()], "unread-next")) : page([event()]));
    await click("Retry");
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("2");
    expect(mocks.list).toHaveBeenCalledWith({ view: "unread", before: "unread-next", accessToken: `token-${A}` });
  });
  it("preserves loaded Recent pages while refreshing their read states", async () => {
    mocks.list.mockImplementation(async ({ view, before }) => view === "unread" ? page([]) : before ? page([{ ...event(B), readAt: "2026-09-07T00:00:00Z" }]) : page([event()], "older"));
    await click("Retry"); await click("Load more"); await click("Retry");
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("2");
    await click("Mark loaded read");
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: A, action: "read", accessToken: `token-${A}`, expectedUserId: A }));
    expect(mocks.state).not.toHaveBeenCalledWith(expect.objectContaining({ id: B }));
  });
  it("retains the oldest loaded row when new arrivals shift page boundaries", async () => {
    const C = "33333333-3333-4333-8333-333333333333";
    const D = "44444444-4444-4444-8444-444444444444";
    const E = "55555555-5555-4555-8555-555555555555";
    let rows = [A, B, C, D].map((id, index) => ({
      ...event(id), occurredAt: `2026-09-07T12:0${4 - index}:00Z`, readAt: "2026-09-07T13:00:00Z",
    }));
    mocks.list.mockImplementation(async ({ view, before }) => {
      if (view === "unread") return page([]);
      const offset = before ? rows.findIndex(item => item.id === before) + 1 : 0;
      const selected = rows.slice(offset, offset + 2);
      return page(selected, offset + 2 < rows.length ? selected.at(-1)!.id : null);
    });
    await click("Retry");
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("2");
    await click("Load more");
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("4");
    rows = [{ ...event(E), occurredAt: "2026-09-07T12:05:00Z", readAt: "2026-09-07T13:00:00Z" }, ...rows];
    await click("Retry");
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("5");
    expect(container.querySelector(`[data-testid="notification-${D}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="notification-${E}"]`)).not.toBeNull();
    expect(mocks.list).toHaveBeenCalledWith({ view: "all", before: C, accessToken: `token-${A}` });
  });
  it("restarts a StrictMode request and ignores its delayed cleanup response", async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    let resolveAbandoned: ((value: ReturnType<typeof page>) => void) | undefined;
    let allRequests = 0;
    mocks.list.mockImplementation(({ view }) => {
      if (view === "unread") return Promise.resolve(page([]));
      allRequests += 1;
      if (allRequests === 1) return new Promise(resolve => { resolveAbandoned = resolve; });
      return Promise.resolve(page([event(B)]));
    });
    await act(async () => root.render(<StrictMode><Harness /></StrictMode>));
    expect(allRequests).toBe(2);
    expect(container.querySelector('[data-testid="loading"]')?.textContent).toBe("false");
    expect(container.querySelector(`[data-testid="notification-${B}"]`)).not.toBeNull();
    await act(async () => resolveAbandoned?.(page([event(A)])));
    expect(container.querySelector(`[data-testid="notification-${A}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("1");
    await click("Retry");
    expect(allRequests).toBe(3);
    expect(container.querySelector('[data-testid="loading"]')?.textContent).toBe("false");
  });
  it("reports server unavailability and recovers without claiming an empty inbox", async () => {
    mocks.list.mockRejectedValue(new Error("Unable to load notifications (404)"));
    await click("Retry");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Notifications are unavailable on this server.");
    mocks.list.mockResolvedValue(page([]));
    await click("Retry");
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
  it("clears account data immediately and ignores delayed responses, including token changes", async () => {
    let complete: ((value: ReturnType<typeof page>) => void) | undefined;
    mocks.list.mockImplementation(({ accessToken }) => accessToken === `token-${A}` ? new Promise(resolve => { complete = resolve; }) : Promise.resolve(page([])));
    await act(async () => window.dispatchEvent(new Event(RECEIVED)));
    await act(async () => root.render(<Harness userId={A} token="refreshed-token" />));
    await act(async () => complete?.(page([event()])));
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("0");
    await act(async () => root.render(<Harness userId={B} />));
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("0");
  });
  it("leaves foreground presentation to Web Push while that channel is active", async () => {
    mocks.foreground = true; mocks.subscription = true;
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      // The transport modules are loaded lazily; React act alone does not wait
      // for a cold dynamic import to finish on the CI runner.
      await vi.dynamicImportSettled();
    });
    expect(mocks.show).not.toHaveBeenCalled();
    expect(mocks.state).not.toHaveBeenCalledWith(expect.objectContaining({ action: "seen" }));
  });

  it("keeps the in-app alert for a tab whose login does not own the browser subscription", async () => {
    mocks.foreground = true; mocks.subscription = true;
    await act(async () => root.render(<Harness userId={B} />));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(mocks.show).toHaveBeenCalledWith("Support replied to your report.", "info", 10_000,
      expect.objectContaining({ id: `notification:${B}:${A}` }));
  });

  it("presents from the unread page a refresh already fetched (2 list calls, not 3)", async () => {
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.list.mock.calls.map(([args]) => args.view)).toEqual(["all", "unread"]);
    mocks.foreground = true;
    mocks.list.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    expect(mocks.list.mock.calls.map(([args]) => args.view)).toEqual(["all", "unread"]);
    expect(mocks.show).toHaveBeenCalledWith("Support replied to your report.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${A}` }));
  });

  describe("polling", () => {
    function setVisibility(state: "visible" | "hidden") {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    }
    beforeEach(async () => {
      await act(async () => root.unmount());
      vi.useFakeTimers();
      setVisibility("visible");
      window.dispatchEvent(new Event("pointerdown"));
      mocks.list.mockClear();
      root = createRoot(container);
      await act(async () => root.render(<Harness />));
      expect(mocks.list).toHaveBeenCalledTimes(2);
    });
    afterEach(() => { setVisibility("visible"); vi.useRealTimers(); });
    it("checks only the newest unread page every 30 s and refreshes the rest only when it changed", async () => {
      const changed = vi.fn();
      window.addEventListener(NOTIFICATION_FEED_CHANGED_EVENT, changed);
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
        expect(mocks.list).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(mocks.list.mock.calls.slice(2).map(([args]) => args.view)).toEqual(["unread"]);
        expect(changed).not.toHaveBeenCalled();
        mocks.list.mockResolvedValue(page([event(), event(B)]));
        window.dispatchEvent(new Event("pointerdown"));
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        // The changed check reuses its unread page for the full refresh.
        expect(mocks.list.mock.calls.slice(3).map(([args]) => args.view)).toEqual(["unread", "all"]);
        expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("2");
        expect(changed).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener(NOTIFICATION_FEED_CHANGED_EVENT, changed);
      }
    });
    it("does not poll while the document is hidden and checks once when it is visible again", async () => {
      await act(async () => setVisibility("hidden"));
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(mocks.list).toHaveBeenCalledTimes(2);
      await act(async () => setVisibility("visible"));
      expect(mocks.list).toHaveBeenCalledTimes(3);
      expect(mocks.list.mock.calls.at(-1)?.[0].view).toBe("unread");
    });
    it("backs off to 5 min after three minutes without input", async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      await act(async () => window.dispatchEvent(new Event("pointerdown")));
      await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
      const settled = mocks.list.mock.calls.length;
      expect(settled).toBe(2 + 6);
      await act(async () => { await vi.advanceTimersByTimeAsync(294_999); });
      expect(mocks.list).toHaveBeenCalledTimes(settled);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(mocks.list).toHaveBeenCalledTimes(settled + 1);
    });
    it("runs a push that lands during a timer check right after that check", async () => {
      let resolveCheck: ((value: ReturnType<typeof page>) => void) | undefined;
      mocks.list.mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(mocks.list.mock.calls.slice(2).map(([args]) => args.view)).toEqual(["unread"]);
      mocks.list.mockResolvedValue(page([event(), event(B)]));
      await act(async () => window.dispatchEvent(new Event(RECEIVED)));
      // The check answers with the page from before the push.
      await act(async () => { resolveCheck?.(page()); await vi.advanceTimersByTimeAsync(0); });
      expect(mocks.list.mock.calls.slice(3).map(([args]) => args.view)).toEqual(["all", "unread"]);
      expect(container.querySelector('[data-testid="count"]')?.textContent).toBe("2");
    });
    // Measurement A: the tab flipped hidden and back every 4.6 s with no focus
    // event, and each flip re-read both notification views (28 per 64 s).
    it("does not re-read on every quick visibility flip or window focus", async () => {
      for (let flip = 0; flip < 14; flip += 1) {
        await act(async () => setVisibility("hidden"));
        await act(async () => { await vi.advanceTimersByTimeAsync(2_300); });
        await act(async () => setVisibility("visible"));
        await act(async () => window.dispatchEvent(new Event("focus")));
        await act(async () => { await vi.advanceTimersByTimeAsync(2_300); });
      }
      // One check at 30 s and one on the return at 62.1 s.
      expect(mocks.list).toHaveBeenCalledTimes(4);
      expect(mocks.list.mock.calls.slice(2).map(([args]) => args.view)).toEqual(["unread", "unread"]);
    });
  });

  it("acknowledges a queued foreground toast only on actual presentation", async () => {
    mocks.foreground = true;
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    expect(mocks.show).toHaveBeenCalled();
    const options = mocks.show.mock.calls.at(-1)?.[3];
    expect(options).toMatchObject({ behavior: { kind: "informational" }, nonPreemptive: true });
    expect(mocks.state).not.toHaveBeenCalledWith(expect.objectContaining({ action: "seen" }));
    await act(async () => options.onShow());
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: A, action: "seen", accessToken: `token-${A}`, expectedUserId: A }));
    await act(async () => root.render(<Harness userId={B} />));
    mocks.state.mockClear();
    await act(async () => options.onShow());
    expect(mocks.state).not.toHaveBeenCalled();
  });

  it("dismisses the queued and visible replies only for the chat brought on screen", async () => {
    mocks.foreground = true;
    const failed = { ...reply("failure", B), eventName: "run.failed", category: "runs", resourceType: "run" };
    mocks.list.mockResolvedValue(page([failed, reply(RECEIPT, A), reply(B, B), reply(A, B)]));
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    expect(mocks.show).toHaveBeenCalledTimes(4);
    mocks.show.mock.calls[0][3].onShow();
    const closePreview = registerOpenPreviewSession(B, "preview");
    expect(mocks.hide).not.toHaveBeenCalled();
    closePreview();
    const closeChat = registerOpenConversation(B);
    closeChat();
    expect(mocks.hide.mock.calls).toEqual([[`notification:${A}:${B}`], [`notification:${A}:${A}`]]);
    expect(mocks.state).toHaveBeenCalledOnce();
    expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: A, action: "seen" }));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each([true, false])("skips a reply when its chat opens during the claim (foreground %s)", async foreground => {
    mocks.foreground = true;
    mocks.list.mockResolvedValue(page([reply(A, B)]));
    let close: (() => void) | undefined;
    vi.mocked(claimNotificationPresentation).mockImplementationOnce(async () => {
      close = registerOpenConversation(B);
      mocks.foreground = foreground;
      return true;
    });
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    close?.();
    expect(mocks.show).not.toHaveBeenCalled();
    if (foreground) expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: A, action: "seen" }));
    else expect(mocks.state).not.toHaveBeenCalled();
  });

  it("asks an open conversation to re-read each new reply once and leaves its banner to the chat", async () => {
    const OPEN = "66666666-6666-4666-8666-666666666666";
    const ELSEWHERE = "77777777-7777-4777-8777-777777777777";
    const C = "88888888-8888-4888-8888-888888888888";
    const D = "99999999-9999-4999-8999-999999999999";
    const announced: string[][] = [];
    const listener = (e: Event) => announced.push((e as CustomEvent<{ conversationIds: string[] }>).detail.conversationIds);
    window.addEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, listener);
    const release = registerOpenConversation(OPEN.toUpperCase());
    try {
      mocks.foreground = true;
      mocks.list.mockResolvedValue(page([reply(C, OPEN), reply(D, ELSEWHERE)]));
      await act(async () => {
        window.dispatchEvent(new Event(RECEIVED));
        await vi.dynamicImportSettled();
      });
      expect(announced).toEqual([[OPEN, ELSEWHERE]]);
      expect(mocks.show).toHaveBeenCalledTimes(1);
      expect(mocks.show).toHaveBeenCalledWith("There is a new reply in your conversation.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${D}` }));
      expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: C, action: "seen", expectedUserId: A }));
      await act(async () => {
        window.dispatchEvent(new Event(RECEIVED));
        await vi.dynamicImportSettled();
      });
      expect(announced).toHaveLength(1);
      // Once the chat is closed, a reply there is presented as a banner again.
      release();
      const E = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      mocks.list.mockResolvedValue(page([reply(E, OPEN)]));
      await act(async () => {
        window.dispatchEvent(new Event(RECEIVED));
        await vi.dynamicImportSettled();
      });
      expect(announced).toEqual([[OPEN, ELSEWHERE], [OPEN]]);
      expect(mocks.show).toHaveBeenCalledWith("There is a new reply in your conversation.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${E}` }));
    } finally {
      release();
      resetOpenConversationsForTests();
      window.removeEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, listener);
    }
  });

  // Local test, Oct 31: a reply in another chat toasted "There is a new reply
  // in your conversation." without saying which chat.
  it("names the chat a reply's toast is about when Studio knows it", async () => {
    const NAMED = "66666666-6666-4666-8666-666666666666";
    const UNKNOWN = "77777777-7777-4777-8777-777777777777";
    const C = "88888888-8888-4888-8888-888888888888";
    const D = "99999999-9999-4999-8999-999999999999";
    const names: Record<string, string> = { [NAMED]: "Open github.com in your browser, sign me…" };
    await act(async () => root.render(<Harness chatName={(id) => names[id] ?? null} />));
    mocks.foreground = true;
    mocks.list.mockResolvedValue(page([reply(C, NAMED), reply(D, UNKNOWN)]));
    await act(async () => {
      window.dispatchEvent(new Event(RECEIVED));
      await vi.dynamicImportSettled();
    });
    expect(mocks.show).toHaveBeenCalledWith("There is a new reply in “Open github.com in your browser, sign me…”.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${C}` }));
    // A chat this tab cannot name keeps the plain words.
    expect(mocks.show).toHaveBeenCalledWith("There is a new reply in your conversation.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${D}` }));
    await act(async () => mocks.show.mock.calls.find(call => call[3].id === `notification:${A}:${C}`)![3].onAction());
    expect(mocks.navigate).toHaveBeenCalledWith(reply(C, NAMED).url, "reply");
  });

  it("leaves a failed run in the open chat to the chat, and toasts one elsewhere", async () => {
    const PROJECT = "55555555-5555-4555-8555-555555555555";
    const OPEN = "66666666-6666-4666-8666-666666666666";
    const ELSEWHERE = "77777777-7777-4777-8777-777777777777";
    const C = "88888888-8888-4888-8888-888888888888";
    const D = "99999999-9999-4999-8999-999999999999";
    const failed = (id: string, conversation: string) => ({
      ...event(id), eventName: "run.failed", category: "runs", resourceType: "run", resourceId: id,
      body: "A run could not finish.", url: `/studio?projectId=${PROJECT}&conversationControllerId=${conversation}`,
    });
    const announced: string[][] = [];
    const listener = (e: Event) => announced.push((e as CustomEvent<{ conversationIds: string[] }>).detail.conversationIds);
    window.addEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, listener);
    const release = registerOpenConversation(OPEN);
    try {
      mocks.foreground = true;
      mocks.list.mockResolvedValue(page([failed(C, OPEN), failed(D, ELSEWHERE)]));
      await act(async () => {
        window.dispatchEvent(new Event(RECEIVED));
        await vi.dynamicImportSettled();
      });
      expect(mocks.show).toHaveBeenCalledTimes(1);
      expect(mocks.show).toHaveBeenCalledWith("A run could not finish.", "info", 10_000, expect.objectContaining({ id: `notification:${A}:${D}` }));
      expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: C, action: "seen", expectedUserId: A }));
      // Only replies ask the open chat to re-read.
      expect(announced).toEqual([]);
    } finally {
      release();
      resetOpenConversationsForTests();
      window.removeEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, listener);
    }
  });

});
