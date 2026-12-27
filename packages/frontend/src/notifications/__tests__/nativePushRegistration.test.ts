// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ platform: "ios", debug: false, upsert: vi.fn(), remove: vi.fn(), register: vi.fn(), unregister: vi.fn(), request: vi.fn(), listeners: new Map<string, (value: unknown) => void>() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => mocks.platform, get DEBUG() { return mocks.debug; } } }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { notifications: { upsertNativePushToken: mocks.upsert, removeNativePushToken: mocks.remove } } }));
vi.mock("@capacitor/push-notifications", () => ({ PushNotifications: { addListener: vi.fn(async (name: string, callback: (value: unknown) => void) => { mocks.listeners.set(name, callback); return { remove: vi.fn() }; }), register: mocks.register, unregister: mocks.unregister, checkPermissions: async () => ({ receive: "granted" }), requestPermissions: mocks.request } }));
import { ensureNativePushTokenRegistered, requestNativePushTokenRegistered, unregisterNativePushToken } from "../nativePushRegistration";
import { areMessageNotificationsEnabled, enableMessageNotifications } from "../assistantMessageNotifications";
import { notificationStorageKey, setNotificationSession } from "../notificationSession";
const SESSION = { userId: "11111111-1111-4111-8111-111111111111", accessToken: "old-user-token" };
async function beginRegistration() {
  const count = mocks.register.mock.calls.length;
  const pending = ensureNativePushTokenRegistered();
  await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(count + 1));
  return { pending };
}
describe("native push registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.platform = "ios";
    mocks.debug = false;
    mocks.register.mockResolvedValue(undefined);
    mocks.upsert.mockResolvedValue({ success: true });
    mocks.remove.mockResolvedValue({ success: true });
    setNotificationSession(SESSION);
  });
  it("explicitly disables Android rather than accepting undeliverable tokens", async () => {
    mocks.platform = "android";
    expect(await ensureNativePushTokenRegistered()).toBe(false);
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("signs out on Android without invoking its unconfigured Firebase plugin", async () => {
    mocks.platform = "android";
    expect(await unregisterNativePushToken(SESSION)).toBe(true);
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("removes a legacy Android token with Android, using the captured account", async () => {
    mocks.platform = "android";
    window.localStorage.setItem("instafy.notifications.native_push_token", "legacy-android-token");
    expect(await unregisterNativePushToken(SESSION)).toBe(true);
    expect(mocks.remove).toHaveBeenCalledWith({ token: "legacy-android-token", platform: "android", accessToken: SESSION.accessToken });
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("instafy.notifications.native_push_token")).toBeNull();
  });
  it("keeps failed Android server cleanup available to retry without calling Firebase", async () => {
    mocks.platform = "android";
    const key = notificationStorageKey("instafy.notifications.native_push_token", SESSION.userId);
    window.localStorage.setItem(key, "android-token");
    mocks.remove.mockResolvedValueOnce({ success: false });
    expect(await unregisterNativePushToken(SESSION)).toBe(false);
    expect(window.localStorage.getItem(key)).toBe("android-token");
    expect(await unregisterNativePushToken(SESSION)).toBe(true);
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    expect(mocks.unregister).not.toHaveBeenCalled();
  });
  it("detaches the iOS token after restart even without a registration callback", async () => {
    const key = notificationStorageKey("instafy.notifications.native_push_token", SESSION.userId);
    window.localStorage.setItem(key, "ios-token");
    expect(await unregisterNativePushToken(SESSION)).toBe(true);
    expect(mocks.unregister).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledWith({ token: "ios-token", platform: "ios", accessToken: SESSION.accessToken });
    expect(window.localStorage.getItem(key)).toBeNull();
  });
  it.each([[true, "sandbox"], [false, "production"]] as const)("uses the native Debug=%s entitlement for %s and accepts rotations until signout", async (debug, environment) => {
    mocks.debug = debug;
    const { pending } = await beginRegistration();
    mocks.listeners.get("registration")?.({ value: "ios-token" });
    expect(await pending).toBe(true);
    expect(mocks.upsert).toHaveBeenCalledWith({ token: "ios-token", platform: "ios", environment, accessToken: SESSION.accessToken });
    expect(window.localStorage.getItem(notificationStorageKey("instafy.notifications.native_push_token"))).toBe("ios-token");
    mocks.listeners.get("registration")?.({ value: "rotated-token" });
    await vi.waitFor(() => expect(mocks.upsert).toHaveBeenCalledTimes(2));
    setNotificationSession(null);
    mocks.listeners.get("registration")?.({ value: "late-token" });
    await Promise.resolve();
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
  });
  it("follows a token refresh before the iOS callback and while saving the token", async () => {
    const pending = enableMessageNotifications();
    await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledOnce());
    setNotificationSession({ ...SESSION, accessToken: "refreshed" });
    mocks.upsert.mockImplementation(async () => {
      setNotificationSession({ ...SESSION, accessToken: "refreshed-again" });
      return { success: true };
    });
    mocks.listeners.get("registration")?.({ value: "ios-token" });
    expect(await pending).toBe(true);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "refreshed" }));
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(areMessageNotificationsEnabled()).toBe(true);
  });
  it("rejects a late iOS token after signing out and back in to the same account", async () => {
    const { pending } = await beginRegistration();
    setNotificationSession(null);
    setNotificationSession(SESSION);
    mocks.listeners.get("registration")?.({ value: "ios-token" });
    expect(await pending).toBe(false);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("shares one request and waits for controller acknowledgement before enabling the device", async () => {
    let finish!: (result: { success: boolean }) => void;
    mocks.upsert.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { pending } = await beginRegistration();
    const manual = requestNativePushTokenRegistered();
    const done = vi.fn();
    void manual.then(done);
    mocks.listeners.get("registration")?.({ value: "ios-token" });
    await vi.waitFor(() => expect(mocks.upsert).toHaveBeenCalledOnce());
    expect(mocks.register).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    finish({ success: false });
    expect(await pending).toBe(false);
    expect(await manual).toBe(false);
    expect(window.localStorage.getItem(notificationStorageKey("instafy.notifications.native_push_token"))).toBeNull();
  });
  it("fails on the native error event and ignores late callbacks", async () => {
    const { pending } = await beginRegistration();
    mocks.listeners.get("registrationError")?.({});
    expect(await pending).toBe(false);
    mocks.listeners.get("registration")?.({ value: "late-token" });
    await Promise.resolve();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("cancels a pending permission check when the same account opts out", async () => {
    const pending = requestNativePushTokenRegistered();
    await unregisterNativePushToken();
    expect(await pending).toBe(false);
    expect(mocks.register).not.toHaveBeenCalled();
  });
  it("undoes a controller write that succeeds after this device opted out", async () => {
    let finish!: (result: { success: boolean }) => void;
    mocks.upsert.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { pending } = await beginRegistration();
    mocks.listeners.get("registration")?.({ value: "ios-token" });
    await vi.waitFor(() => expect(mocks.upsert).toHaveBeenCalledOnce());
    await unregisterNativePushToken();
    expect(await pending).toBe(false);
    finish({ success: true });
    await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith({ token: "ios-token", platform: "ios", accessToken: SESSION.accessToken }));
    expect(window.localStorage.getItem(notificationStorageKey("instafy.notifications.native_push_token"))).toBeNull();
  });
  it("times out without a callback and can retry", async () => {
    vi.useFakeTimers();
    try {
      const { pending } = await beginRegistration();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toBe(false);
      mocks.listeners.get("registration")?.({ value: "late-token" });
      await Promise.resolve();
      expect(mocks.upsert).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
    const { pending } = await beginRegistration();
    mocks.listeners.get("registration")?.({ value: "fresh-token" });
    expect(await pending).toBe(true);
  });
  it("does not attach a delayed old-account token callback to a newly signed-in account", async () => {
    const { pending } = await beginRegistration();
    setNotificationSession({ userId: "22222222-2222-4222-8222-222222222222", accessToken: "new-user-token" });
    mocks.listeners.get("registration")?.({ value: "old-account-token" });
    expect(await pending).toBe(false);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("serializes an already-started A upsert and cleanup before the same device's B upsert", async () => {
    const writes: string[] = [];
    let owner: string | null = null;
    let finishA: (() => void) | undefined;
    mocks.upsert.mockImplementation(async ({ accessToken }: { accessToken: string }) => {
      if (accessToken === SESSION.accessToken) await new Promise<void>((resolve) => { finishA = resolve; });
      owner = accessToken; writes.push(`upsert:${accessToken}`); return { success: true };
    });
    mocks.remove.mockImplementation(async ({ accessToken }: { accessToken: string }) => {
      if (owner === accessToken) owner = null;
      writes.push(`remove:${accessToken}`); return { success: true };
    });
    const flush = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
    const { pending: registeringA } = await beginRegistration();
    mocks.listeners.get("registration")?.({ value: "same-device-token" });
    await flush();
    expect(finishA).toBeTypeOf("function");
    setNotificationSession({ userId: "22222222-2222-4222-8222-222222222222", accessToken: "new-user-token" });
    const removingA = unregisterNativePushToken(SESSION);
    await flush();
    expect(mocks.unregister).toHaveBeenCalledOnce();
    const { pending: registeringB } = await beginRegistration();
    mocks.listeners.get("registration")?.({ value: "same-device-token" });
    await flush();
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    finishA?.(); await removingA;
    expect(await registeringA).toBe(false);
    expect(await registeringB).toBe(true);
    expect(owner).toBe("new-user-token");
    expect(writes.at(-1)).toBe("upsert:new-user-token");
    expect(writes.indexOf("remove:old-user-token")).toBeLessThan(writes.indexOf("upsert:new-user-token"));
  });

});
