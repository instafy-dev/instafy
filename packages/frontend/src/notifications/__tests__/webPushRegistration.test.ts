// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { areMessageNotificationsEnabled, disableMessageNotifications, enableMessageNotifications } from "../assistantMessageNotifications";
import { getNotificationSession, isNotificationSessionCurrent, setNotificationSession } from "../notificationSession";

const api = vi.hoisted(() => ({
  getWebPushVapidPublicKey: async () => ({ success: true, publicKey: "AQID" }),
  upsertWebPushSubscription: vi.fn(),
  removeWebPushSubscription: vi.fn(),
}));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: api } }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));

const account = { userId: "a", accessToken: "before" };
const permission = vi.fn();
const subscribe = vi.fn();
const subscription = { toJSON: () => ({ endpoint: "https://example.test/push", keys: { p256dh: "key", auth: "auth" } }) };

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  setNotificationSession(account);
  permission.mockResolvedValue("granted");
  subscribe.mockResolvedValue(subscription);
  api.upsertWebPushSubscription.mockResolvedValue({ success: true });
  api.removeWebPushSubscription.mockResolvedValue({ success: true });
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: permission });
  vi.stubGlobal("PushManager", {});
  const ready = Promise.resolve({ pushManager: { getSubscription: async () => null, subscribe } });
  vi.stubGlobal("navigator", { serviceWorker: { register: () => ready, ready, getRegistration: async () => null } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("uses fresh credentials after browser permission and subscription, without reviving stale sessions", async () => {
  const previous = getNotificationSession()!;
  const pending = enableMessageNotifications();
  setNotificationSession({ ...account, accessToken: "after-permission" });
  subscribe.mockImplementation(async () => {
    setNotificationSession({ ...account, accessToken: "after-subscription" });
    return subscription;
  });
  api.upsertWebPushSubscription.mockImplementation(async () => {
    setNotificationSession({ ...account, accessToken: "after-write" });
    return { success: true };
  });
  expect(await pending).toBe(true);
  expect(isNotificationSessionCurrent(previous)).toBe(false);
  expect(api.upsertWebPushSubscription).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "after-subscription" }));
  expect(areMessageNotificationsEnabled()).toBe(true);
});

it.each(["sign-out", "switch", "opt-out"])("drops a pending permission grant after %s", async (action) => {
  const pending = enableMessageNotifications();
  if (action === "opt-out") await disableMessageNotifications();
  else setNotificationSession(action === "sign-out" ? null : { userId: "b", accessToken: "b" });
  setNotificationSession({ ...account, accessToken: "after" });
  expect(await pending).toBe(false);
  expect(subscribe).not.toHaveBeenCalled();
  expect(api.upsertWebPushSubscription).not.toHaveBeenCalled();
  expect(areMessageNotificationsEnabled()).toBe(false);
});

it("cleans up a late success before re-enabling the same endpoint", async () => {
  let finish!: () => void;
  const writes: string[] = [];
  api.upsertWebPushSubscription.mockImplementation(async () => {
    writes.push("save");
    if (writes.length === 1) await new Promise<void>(resolve => { finish = resolve; });
    return { success: true };
  });
  api.removeWebPushSubscription.mockImplementation(async () => {
    writes.push("remove");
    return { success: true };
  });
  const first = enableMessageNotifications();
  await vi.waitFor(() => expect(writes).toEqual(["save"]));
  await disableMessageNotifications();
  const next = enableMessageNotifications();
  await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
  finish();
  expect(await first).toBe(false);
  expect(await next).toBe(true);
  expect(writes).toEqual(["save", "remove", "save"]);
  expect(areMessageNotificationsEnabled()).toBe(true);
});
