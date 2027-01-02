// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotificationCenter } from "../useNotificationCenter";
import { setNotificationSession } from "../notificationSession";
import type { ProductNotification } from "../notificationContract";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), preferences: vi.fn(), state: vi.fn(), show: vi.fn(), hide: vi.fn(), navigate: vi.fn(),
  notify: vi.fn(), claim: vi.fn(), release: vi.fn(), observe: vi.fn(), getSession: vi.fn(), signedIn: vi.fn(),
  allowed: vi.fn(), selected: vi.fn(), stop: vi.fn(),
}));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: {
  list: mocks.list, getPreferences: mocks.preferences, updateState: mocks.state,
} } }));
vi.mock("../../auth/session", () => ({
  currentAccountSlot: "default", accountSwitchingAvailable: true, isCurrentAccountSelected: mocks.selected,
  observeSignedInAccounts: mocks.observe, getAccountSession: mocks.getSession, isAccountSignedIn: mocks.signedIn,
}));
vi.mock("../../services/runtimeController/core", () => ({ isAccountSwitchingAllowed: mocks.allowed }));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.show, hideStatus: mocks.hide }) }));
vi.mock("../notificationPresentation", () => ({
  NOTIFICATION_RECEIVED_EVENT: "instafy:notification-received",
  claimNotificationPresentation: mocks.claim, releaseNotificationPresentation: mocks.release,
}));
vi.mock("../webPushRegistration", () => ({}));
vi.mock("../nativePushRegistration", () => ({}));
vi.mock("../previewSessionNotifications", () => ({}));

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const SLOT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTIVE = { slot: "default", userId: A };
const RETAINED = { slot: SLOT, userId: B };
const SINCE = "2026-09-06T12:01:00Z";
const prefs = { hidePreviews: true, preferences: [] };
function reply(id: string): ProductNotification {
  return {
    id, eventName: "conversation.reply", version: 1, category: "conversations", resourceId: id,
    resourceType: "conversation", occurredAt: "2026-09-06T12:02:00Z", title: "sensitive title",
    body: "There is a new reply in your conversation.", url: `/studio?projectId=${A}&conversationControllerId=${id}`,
    readAt: null, seenAt: null, archivedAt: null,
  };
}
let active: ProductNotification[];
let retained: ProductNotification[];
let foreground: boolean;
let root: Root;
function Harness({ navigate = mocks.navigate }: { navigate?: typeof mocks.navigate }) {
  const { page } = useNotificationCenter({ userId: A, accessToken: "a", navigate });
  return <div>{page.items.map(item => item.id).join(",")}</div>;
}
async function mount() {
  await act(async () => root.render(<Harness />));
}
async function tick() {
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("instafyDesktop", { notify: mocks.notify, onNotificationClick: vi.fn() });
  foreground = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => foreground);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => foreground ? "visible" : "hidden");
  active = [];
  retained = [reply(B)];
  mocks.allowed.mockReturnValue(true);
  mocks.selected.mockReturnValue(true);
  mocks.signedIn.mockReturnValue(true);
  mocks.observe.mockImplementation(callback => { callback([ACTIVE, RETAINED]); return mocks.stop; });
  mocks.getSession.mockResolvedValue({ userId: B, accessToken: "b" });
  mocks.claim.mockResolvedValue(true);
  mocks.notify.mockResolvedValue(true);
  mocks.preferences.mockResolvedValue(prefs);
  mocks.state.mockResolvedValue(undefined);
  mocks.list.mockImplementation(async ({ accessToken }) => {
    const items = accessToken === "a" ? active : retained;
    return { items, nextCursor: null, asOf: SINCE, unreadCount: items.length };
  });
  document.body.innerHTML = "<main></main>";
  root = createRoot(document.querySelector("main")!);
  setNotificationSession({ userId: A, accessToken: "a" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  setNotificationSession(null);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Desktop background notification polling", () => {
  it("keeps polling other logins while the active chat changes", async () => {
    await mount();
    for (let second = 10; second <= 60; second += 10) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      await act(async () => root.render(<Harness navigate={vi.fn()} />));
      if (second === 30) {
        expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ accountId: B, eventId: B }));
        retained = [];
      }
    }
    expect(mocks.getSession).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledOnce();
  });

  it("opens a queued alert with the latest navigation callback", async () => {
    foreground = true;
    await mount();
    active = [reply(A)];
    await act(async () => { window.dispatchEvent(new Event("instafy:notification-received")); });
    const action = mocks.show.mock.calls[0][3].onAction;
    const navigate = vi.fn();
    await act(async () => root.render(<Harness navigate={navigate} />));
    await act(async () => action());
    expect(navigate).toHaveBeenCalledWith(reply(A).url, "reply");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("uses each login's event, device preference, receipt and credential without mixing Home feeds", async () => {
    await mount();
    active = [reply(A)];
    mocks.preferences.mockResolvedValue({ ...prefs, hidePreviews: false });
    await tick();
    expect(mocks.getSession).toHaveBeenCalledWith(RETAINED);
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "b", expectedUserId: B, view: "unread" }));
    expect(mocks.preferences).toHaveBeenCalledWith("b", expect.objectContaining({ expectedUserId: B }));
    expect(mocks.notify).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledWith({
      accountId: B, accountSlot: SLOT, eventId: B, url: reply(B).url, title: "Instafy", body: reply(B).body,
    });
    expect(mocks.notify).toHaveBeenCalledWith({
      accountId: A, accountSlot: "default", eventId: A, url: reply(A).url, title: "Instafy", body: "You have a new notification.",
    });
    expect(mocks.state).toHaveBeenCalledTimes(2);
    for (const [userId, accessToken] of [[A, "a"], [B, "b"]]) {
      expect(mocks.state).toHaveBeenCalledWith(expect.objectContaining({ id: userId, action: "seen", expectedUserId: userId, accessToken }));
    }
    expect(document.body.textContent).toBe(A);
    expect(mocks.show).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("ignores old, read, archived and seen events and never sends retained alerts while focused", async () => {
    retained = [
      { ...reply(B), occurredAt: SINCE }, { ...reply(B), seenAt: SINCE },
      { ...reply(B), readAt: SINCE }, { ...reply(B), archivedAt: SINCE },
    ];
    await mount();
    await tick();
    expect(mocks.getSession).toHaveBeenCalledOnce();
    retained = [reply(B)];
    foreground = true;
    await tick();
    expect(mocks.getSession).toHaveBeenCalledOnce();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("checks each login's device and local category preferences independently", async () => {
    localStorage.setItem(`instafy.notifications.enabled:${A}`, "0");
    await mount();
    mocks.preferences.mockResolvedValueOnce({ hidePreviews: false, preferences: [{ category: "conversations", channel: "local", enabled: false }] });
    await tick();
    expect(mocks.notify).not.toHaveBeenCalled();
    localStorage.setItem(`instafy.notifications.enabled:${B}`, "0");
    await tick();
    expect(mocks.getSession).toHaveBeenCalledOnce();
    localStorage.setItem(`instafy.notifications.enabled:${B}`, "1");
    await tick();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ accountId: B }));
  });

  it.each(["old shell", "custom binding"])("keeps single-login background delivery with %s", async mode => {
    if (mode === "old shell") vi.stubGlobal("instafyDesktop", { notify: mocks.notify });
    else mocks.allowed.mockReturnValue(false);
    await mount();
    active = [reply(A)];
    await tick();
    expect(mocks.observe).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.notify.mock.calls[0][0]).not.toHaveProperty("accountSlot");
  });

  it("does not fall back to legacy delivery in an active window that started switching accounts", async () => {
    await mount();
    active = [reply(A)];
    mocks.selected.mockReturnValue(false);
    await tick();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.state).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(A, A);
  });

  it.each(["login replaced", "switching", "controller changed", "focused", "refused"])("does not mark seen when presentation is interrupted (%s)", async mode => {
    await mount();
    mocks.claim.mockImplementationOnce(async () => {
      if (mode === "login replaced") mocks.signedIn.mockImplementation(({ userId }) => userId !== B);
      if (mode === "switching") mocks.selected.mockReturnValue(false);
      if (mode === "controller changed") mocks.allowed.mockReturnValue(false);
      if (mode === "focused") foreground = true;
      return true;
    });
    mocks.notify.mockResolvedValue(false);
    await tick();
    expect(mocks.claim).toHaveBeenCalledWith(B, B);
    expect(mocks.notify).toHaveBeenCalledTimes(mode === "refused" ? 1 : 0);
    expect(mocks.release).toHaveBeenCalledWith(B, B);
    expect(mocks.state).not.toHaveBeenCalled();
  });

  it("does not overlap a slow login refresh or use it after unmount", async () => {
    let resolveSession: ((session: { userId: string; accessToken: string }) => void) | undefined;
    mocks.getSession.mockImplementation(() => new Promise(resolve => { resolveSession = resolve; }));
    await mount();
    await tick();
    await tick();
    expect(mocks.getSession).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    expect(mocks.stop).toHaveBeenCalledOnce();
    resolveSession?.({ userId: B, accessToken: "b" });
    await tick();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.list.mock.calls.every(([arg]) => arg.accessToken === "a")).toBe(true);
  });
});
