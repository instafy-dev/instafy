// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNotificationSession } from "../notificationSession";
import { publishNotificationAccount } from "../notificationPresentation";
import { ensureWebPushSubscriptionRegistered, hasActiveWebPushSubscription, unregisterWebPushSubscription } from "../webPushRegistration";

const mocks = vi.hoisted(() => ({ upsert: vi.fn(), remove: vi.fn() }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: {
  getWebPushVapidPublicKey: async () => ({ success: true, publicKey: "test" }),
  upsertWebPushSubscription: mocks.upsert, removeWebPushSubscription: mocks.remove,
} } }));
const first = { userId: "11111111-1111-4111-8111-111111111111", accessToken: "test-first" };
const second = { userId: "22222222-2222-4222-8222-222222222222", accessToken: "test-second" };
const unsubscribe = vi.fn();

// The two logins share a push subscription and the worker's presentation store.
function sharedStore() {
  const entries = new Map<string, unknown>();
  const database = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: undefined as (() => void) | undefined,
        objectStore: () => ({
          get(key: string) {
            const read = { result: entries.get(key), onsuccess: undefined as (() => void) | undefined };
            queueMicrotask(() => read.onsuccess?.());
            return read;
          },
          put(value: unknown, key: string) { entries.set(key, value); },
          delete(key: string) { entries.delete(key); },
        }),
      };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return tx;
    },
  };
  return { open() {
    const request = { result: database, onsuccess: undefined as (() => void) | undefined };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  } };
}

beforeEach(() => {
  vi.resetAllMocks();
  setNotificationSession(first);
  const subscription = { endpoint: "https://example.test/fixture", unsubscribe, toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: "test", auth: "test" } };
  } };
  const registration = { pushManager: { getSubscription: async () => subscription } };
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("indexedDB", sharedStore());
  vi.stubGlobal("PushManager", {});
  vi.stubGlobal("navigator", { serviceWorker: {
    register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration,
  } });
  mocks.upsert.mockResolvedValue({ success: true });
});
afterEach(() => { setNotificationSession(null); vi.unstubAllGlobals(); });

describe("shared browser notification ownership", () => {
  it("requires both a successful registration and a matching presentation gate", async () => {
    await publishNotificationAccount(first.userId);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
    expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
    await publishNotificationAccount(second.userId);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
    expect(await hasActiveWebPushSubscription(second.userId)).toBe(false);
    setNotificationSession(second);
    mocks.upsert.mockResolvedValueOnce({ success: false });
    expect(await ensureWebPushSubscriptionRegistered()).toBe(false);
    expect(await hasActiveWebPushSubscription(second.userId)).toBe(false);
    expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
    expect(await hasActiveWebPushSubscription(second.userId)).toBe(true);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
  });

  it("keeps the confirmed owner when the same login refreshes during registration", async () => {
    mocks.upsert.mockImplementationOnce(async () => {
      setNotificationSession({ ...first, accessToken: "refreshed" });
      return { success: true };
    });
    expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("does not disconnect the owner when a different tab signs out", async () => {
    await ensureWebPushSubscriptionRegistered();
    await publishNotificationAccount(null, { releasing: second.userId });
    expect(await unregisterWebPushSubscription(second)).toBe(true);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
    await publishNotificationAccount(null, { releasing: first.userId });
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
    mocks.remove.mockResolvedValue({ success: true });
    expect(await unregisterWebPushSubscription(first)).toBe(true);
    expect(unsubscribe).toHaveBeenCalledOnce();
    await publishNotificationAccount(first.userId);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
  });
});
