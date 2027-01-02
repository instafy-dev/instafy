// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNotificationSession } from "../notificationSession";
import { publishNotificationAccount } from "../notificationPresentation";
import { ensureWebPushSubscriptionRegistered, hasActiveWebPushSubscription, unregisterWebPushSubscription } from "../webPushRegistration";

const mocks = vi.hoisted(() => ({ slot: "default", upsert: vi.fn(), remove: vi.fn() }));
vi.mock("../../auth/accountSlots", () => ({ DEFAULT_SLOT: "default", storedAccounts: () => [], get currentAccountSlot() { return mocks.slot; } }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: {
  getWebPushVapidPublicKey: async () => ({ success: true, publicKey: "test" }),
  upsertWebPushSubscription: mocks.upsert, removeWebPushSubscription: mocks.remove,
} } }));
const first = { userId: "11111111-1111-4111-8111-111111111111", accessToken: "test-first" };
const second = { userId: "22222222-2222-4222-8222-222222222222", accessToken: "test-second" };
const unsubscribe = vi.fn();

// All worker registrations in this browser share a presentation store.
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
  mocks.slot = "default";
  setNotificationSession(first);
  const subscription = { endpoint: "https://example.test/fixture", unsubscribe, toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: "test", auth: "test" } };
  } };
  const registration = { scope: location.origin + "/", active: {}, pushManager: { getSubscription: async () => subscription } };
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

const slot = "33333333-3333-4333-8333-333333333333";
const path = `/instafy-push/${slot}/`;

async function withSecondaryWorker() {
  const root = await navigator.serviceWorker.ready;
  const detach = vi.fn();
  const sub = { endpoint: "https://example.test/other", unsubscribe: detach, toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: "test", auth: "auth" } };
  } };
  const secondary = { scope: location.origin + path, active: {}, pushManager: { getSubscription: async () => sub } };
  const register = vi.fn(async (_url, options) => options.scope === path ? secondary : root);
  vi.stubGlobal("navigator", { serviceWorker: {
    register, ready: Promise.resolve(root),
    getRegistration: async (scope: string) => scope === path ? secondary : root,
  } });
  return { register, detach };
}

it("keeps the first subscription when another slot is disabled, registers, then signs out", async () => {
  const { register, detach } = await withSecondaryWorker();
  expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
  mocks.slot = slot;
  setNotificationSession(second);
  await publishNotificationAccount(second.userId);
  expect(await hasActiveWebPushSubscription(second.userId)).toBe(false);
  mocks.slot = "default";
  expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
  mocks.slot = slot;
  expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
  expect(register).toHaveBeenLastCalledWith("/sw.js", { scope: path });
  expect(mocks.upsert.mock.calls.map(([r]) => r.subscription.endpoint)).toEqual([
    "https://example.test/fixture", "https://example.test/other",
  ]);
  expect(await hasActiveWebPushSubscription(second.userId)).toBe(true);
  mocks.remove.mockResolvedValue({ success: true });
  await publishNotificationAccount(null, { releasing: second.userId });
  expect(await unregisterWebPushSubscription(second)).toBe(true);
  expect(detach).toHaveBeenCalledOnce();
  expect(unsubscribe).not.toHaveBeenCalled();
  mocks.slot = "default";
  expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
});

it("does not mistake the root fallback for a missing secondary registration", async () => {
  mocks.slot = "33333333-3333-4333-8333-333333333333";
  setNotificationSession(second);
  expect(await unregisterWebPushSubscription(second)).toBe(true);
  expect(unsubscribe).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});

it.each(["migration", "opt-out", "sign-out"])("retires only the old owner's endpoint on %s", async action => {
  expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
  mocks.remove.mockResolvedValue({ success: true });
  mocks.slot = slot;
  await publishNotificationAccount(first.userId);
  if (action === "migration") {
    await withSecondaryWorker();
    expect(await ensureWebPushSubscriptionRegistered()).toBe(true);
    expect(await hasActiveWebPushSubscription(first.userId)).toBe(true);
  } else {
    // Cleanup must work before the new registration has succeeded.
    if (action === "sign-out") {
      setNotificationSession(null);
      await publishNotificationAccount(null, { releasing: first.userId });
    }
    expect(await unregisterWebPushSubscription(first)).toBe(true);
  }
  mocks.slot = "default";
  expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
  expect(unsubscribe).not.toHaveBeenCalled();
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({
    endpoint: "https://example.test/fixture", accessToken: first.accessToken,
  });
});

it("retries a failed controller removal without reopening the old worker gate", async () => {
  await ensureWebPushSubscriptionRegistered();
  mocks.slot = slot;
  mocks.remove.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
  expect(await unregisterWebPushSubscription(first)).toBe(false);
  mocks.slot = "default";
  expect(await hasActiveWebPushSubscription(first.userId)).toBe(false);
  mocks.slot = slot;
  expect(await unregisterWebPushSubscription(first)).toBe(true);
  expect(mocks.remove).toHaveBeenCalledTimes(2);
  expect(mocks.remove.mock.calls[0]).toEqual(mocks.remove.mock.calls[1]);
  expect(unsubscribe).not.toHaveBeenCalled();
});
