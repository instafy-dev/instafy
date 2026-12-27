// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installNotificationAccountClick } from "../notificationAccountClick";
import { beginAccountNavigation, invalidateAccountNavigation } from "../../navigation/accountNavigation";
import { buildNotificationClickUrl } from "../notificationContract";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), enabled: vi.fn(), signedIn: vi.fn(), session: vi.fn(), change: vi.fn(),
}));
vi.mock("../../auth/session", () => ({
  currentAccountSlot: "default", isAccountSignedIn: mocks.signedIn, getAccountSession: mocks.session, switchAccount: mocks.change,
}));
vi.mock("../assistantMessageNotifications", () => ({ desktopNotificationAccountsEnabled: mocks.enabled }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: { list: mocks.list } } }));

const current = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const slot = "33333333-3333-4333-8333-333333333333";
const eventId = "44444444-4444-4444-8444-444444444444";
const url = `/studio?projectId=${other}&conversationControllerId=${eventId}`;
const path = buildNotificationClickUrl({ url, accountId: other, eventId })!;
const event = { id: eventId, url, archivedAt: null };
const account = { slot, userId: other };
let click: (path: string, slot: string) => void;
let stop: (() => void) | undefined;
const navigate = vi.fn();
const guard = vi.fn();
const proceed = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  mocks.enabled.mockReturnValue(true);
  mocks.signedIn.mockImplementation(({ slot, userId }) => userId === (slot === "default" ? current : other));
  mocks.session.mockImplementation(async ({ userId }) => ({ userId, accessToken: "owner-only" }));
  mocks.change.mockImplementation(async (_account, _path, confirm, options) => {
    confirm(() => options.isCurrent() && proceed(), options.revalidate);
  });
  mocks.list.mockResolvedValue({ items: [event], nextCursor: null });
  window.instafyDesktop = { notify: vi.fn(), onNotificationClick: listener => { click = listener; return vi.fn(); } };
  stop = installNotificationAccountClick(current, navigate, guard);
});
afterEach(() => { stop?.(); delete window.instafyDesktop; });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("native notification activation", () => {
  it("finds old events under the owner session and waits for unsaved work before switching", async () => {
    mocks.list.mockResolvedValueOnce({ items: [], nextCursor: "older" });
    click(path, slot);
    await flush();
    expect(mocks.session).toHaveBeenCalledWith(account);
    expect(mocks.list).toHaveBeenLastCalledWith({
      accessToken: "owner-only", expectedUserId: other, isCurrent: expect.any(Function), before: "older", view: "all", limit: 100,
    });
    expect(mocks.change).toHaveBeenCalledWith(account, path, guard,
      { isCurrent: expect.any(Function), revalidate: expect.any(Function) });
    expect(proceed).not.toHaveBeenCalled();
    guard.mock.calls[0][0]();
    expect(proceed).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("uses router navigation for the visible login, preserving the receipt for the hydrated destination", async () => {
    const activePath = buildNotificationClickUrl({ url, accountId: current, eventId })!;
    click(activePath, "default");
    await flush();
    expect(navigate).toHaveBeenCalledWith(activePath);
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("rejects foreign slot/user pairs, forged links and custom bindings before reading", async () => {
    expect(window.__INSTAFY_IS_NOTIFICATION_OWNER__?.(slot, other)).toBe(true);
    click(path, "default");
    click(path + "&controllerUrl=bad", slot);
    mocks.enabled.mockReturnValue(false);
    expect(window.__INSTAFY_IS_NOTIFICATION_OWNER__?.(slot, other)).toBe(false);
    click(path, slot);
    await flush();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it.each([[], [{ ...event, url: "/studio" }], [{ ...event, archivedAt: "now" }], [{ ...event, id: other }]])(
    "does not switch for unavailable, changed or stale events (%#)", async (...items) => {
      mocks.list.mockResolvedValue({ items, nextCursor: "same" });
      click(path, slot);
      await flush();
      expect(mocks.list.mock.calls.length).toBeLessThanOrEqual(2);
      expect(mocks.change).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it("abandons a click if the source document is replaced during access checks", async () => {
    mocks.list.mockImplementation(async () => { stop?.(); return { items: [event] }; });
    click(path, slot);
    await flush();
    expect(window.__INSTAFY_IS_NOTIFICATION_OWNER__).toBeUndefined();
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("a login removed during the unsaved work prompt cannot be selected", async () => {
    click(path, slot);
    await flush();
    mocks.signedIn.mockReturnValue(false);
    guard.mock.calls[0][0]();
    expect(proceed).not.toHaveBeenCalled();
  });

  it("requires the same authorized event when confirming a delayed switch", async () => {
    click(path, slot);
    await flush();
    mocks.list.mockResolvedValue({ items: [{ ...event, archivedAt: "now" }], nextCursor: null });
    expect(await guard.mock.calls[0][1]()).toBe(false);
    expect(proceed).not.toHaveBeenCalled();
  });

  it.each([beginAccountNavigation, invalidateAccountNavigation])(
    "ignores a slow banner lookup after a newer press or route change (%#)", async supersede => {
      mocks.list.mockImplementation(async () => {
        supersede();
        return { items: [event], nextCursor: null };
      });
      click(path, slot);
      await flush();
      expect(mocks.list).toHaveBeenCalledOnce();
      expect(mocks.change).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    },
  );
});
