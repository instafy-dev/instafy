import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ready: vi.fn(), channel: vi.fn(), check: vi.fn(), addListener: vi.fn(),
  disabled: vi.fn(), error: vi.fn(), dispatchEvent: vi.fn(), removeItem: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/app", () => ({ App: { addListener: mocks.addListener } }));
vi.mock("../shared", () => ({
  otaIsSupportedOnThisClient: () => true,
  resolveNativeOtaChannel: () => "internal",
}));
vi.mock("../nativeRuntimeConfig", () => ({ nativeBuildDisablesOta: mocks.disabled }));
vi.mock("../client", () => ({
  buildNativeOtaIdentity: async () => ({
    device_id: "device-1", platform: "ios", channel: "internal", native_version: "1.0", native_build: "80",
  }),
  checkForNativeOtaUpdate: mocks.check,
  postNativeOtaEvent: async () => undefined,
}));
vi.mock("../liveUpdate", () => ({
  markNativeLiveUpdateReady: mocks.ready,
  setNativeLiveUpdateChannel: mocks.channel,
  getNativeLiveUpdateCurrentBundleId: async () => null,
}));
vi.mock("../state", () => ({
  NATIVE_OTA_STATUS_CHANGED_EVENT: "instafy:native-ota-status-changed",
  storeLastNativeOtaError: mocks.error,
  readStoredNativeOtaState: () => ({}),
  reconcileNativeOtaState: () => ({
    state: { current: { bundle_version: null, git_sha: null }, pending: { bundle_version: null } },
  }),
  writeStoredNativeOtaState: vi.fn(),
  readLastNativeOtaError: () => null,
}));

describe("native OTA startup acknowledgment ordering", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.disabled.mockResolvedValue(false);
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: { getItem: () => "1", removeItem: mocks.removeItem },
      addEventListener: vi.fn(),
      dispatchEvent: mocks.dispatchEvent,
    });
    mocks.ready.mockResolvedValue({ currentBundleId: null, previousBundleId: null, rollback: false });
    mocks.channel.mockResolvedValue(undefined);
    mocks.check.mockResolvedValue({ update_available: false, reason: "already_active" });
    mocks.addListener.mockResolvedValue({ remove: vi.fn() });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("recovers from a test flag left behind by a previous binary and coalesces manual checks", async () => {
    const { installNativeOtaBootstrap, triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    const installing = installNativeOtaBootstrap();
    const first = triggerNativeOtaCheck();
    const second = triggerNativeOtaCheck();
    await installing;
    expect(mocks.removeItem).toHaveBeenCalledWith("instafy.nativeOtaDisabled");
    expect(mocks.removeItem).toHaveBeenCalledTimes(1);
    expect(mocks.ready).not.toHaveBeenCalled();
    markNativeOtaAppMounted();
    expect(await first).toEqual({ update_available: false, reason: "already_active" });
    expect(await second).toEqual(await first);
    expect(mocks.check).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "instafy:native-ota-status-changed" }));
    await triggerNativeOtaCheck();
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(mocks.addListener).toHaveBeenCalledTimes(1);
  });

  it.each([
    { currentBundleId: "ota-v123456abcdef", rollback: false },
    { currentBundleId: null, rollback: true },
    { currentBundleId: null, rollback: false },
  ])("retains the first native result through a later check ($currentBundleId, rollback $rollback)", async first => {
    const { triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    const { readNativeOtaStartup } = await import("../startup");
    mocks.ready.mockResolvedValueOnce({ ...first, previousBundleId: "old" });
    markNativeOtaAppMounted();
    await triggerNativeOtaCheck();
    expect(readNativeOtaStartup()).toEqual(first);
    mocks.ready.mockResolvedValueOnce({ currentBundleId: "other", rollback: false });
    await triggerNativeOtaCheck();
    expect(readNativeOtaStartup()).toEqual(first);
    expect(mocks.ready).toHaveBeenCalledTimes(2);
  });

  it.each(["failure", "missing ID", "missing rollback"])("keeps unavailable startup evidence after %s", async reason => {
    const { triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    const { readNativeOtaStartup } = await import("../startup");
    if (reason === "failure") mocks.ready.mockRejectedValueOnce(new Error("not ready"));
    else mocks.ready.mockResolvedValueOnce(reason === "missing ID" ? { rollback: false } : { currentBundleId: null });
    markNativeOtaAppMounted();
    await triggerNativeOtaCheck();
    await triggerNativeOtaCheck();
    expect(readNativeOtaStartup()).toBeNull();
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it.each(["query", "iOS UI test", "Android debug"])("respects the %s guard on a manual check", async (guard) => {
    if (guard === "query") window.location.search = "?disableNativeOta=1";
    if (guard === "iOS UI test") Object.assign(window, { __INSTAFY_UI_TEST_DISABLE_NATIVE_OTA__: true });
    if (guard === "Android debug") mocks.disabled.mockResolvedValue(true);
    const { installNativeOtaBootstrap, triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    markNativeOtaAppMounted();
    await installNativeOtaBootstrap();
    window.location.search = "";
    expect(await triggerNativeOtaCheck()).toBeNull();
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
    expect(mocks.ready).not.toHaveBeenCalled();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("keeps manual refresh available after a failed startup check, even without storage", async () => {
    window.localStorage.getItem = () => { throw new Error("storage disabled"); };
    mocks.check.mockRejectedValueOnce(new Error("network unavailable"));
    const { triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    markNativeOtaAppMounted();
    expect(await triggerNativeOtaCheck()).toBeNull();
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining("connection"));
    expect(await triggerNativeOtaCheck()).toMatchObject({ reason: "already_active" });
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("keeps checks working across a cancelled navigation or a cached page", async () => {
    const { installNativeOtaBootstrap, triggerNativeOtaCheck } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    const events = new EventTarget();
    window.addEventListener = events.addEventListener.bind(events);
    markNativeOtaAppMounted();
    await installNativeOtaBootstrap();
    await vi.waitFor(() => expect(mocks.addListener).toHaveBeenCalledTimes(1));
    events.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    events.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(await triggerNativeOtaCheck()).toMatchObject({ reason: "already_active" });
    expect(mocks.check).toHaveBeenCalledTimes(2);
    events.dispatchEvent(new Event("pagehide"));
    expect(mocks.addListener.mock.calls[0][0]).toBe("appStateChange");
    expect(await triggerNativeOtaCheck()).toBeNull();
  });

  it("keeps the native rollback timer armed and postpones checks until the shell commits", async () => {
    const { installNativeOtaBootstrap } = await import("../bootstrap");
    const { markNativeOtaAppMounted } = await import("../appReady");
    await installNativeOtaBootstrap();
    await Promise.resolve();
    expect(mocks.ready).not.toHaveBeenCalled();
    expect(mocks.channel).not.toHaveBeenCalled();
    expect(mocks.check).not.toHaveBeenCalled();

    markNativeOtaAppMounted();
    await vi.waitFor(() => expect(mocks.addListener).toHaveBeenCalledTimes(1));
    expect(mocks.ready).toHaveBeenCalledTimes(1);
    expect(mocks.channel).toHaveBeenCalledWith("internal");
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });

  it("does not lose a shell acknowledgment that arrives before async bootstrap installation", async () => {
    const { markNativeOtaAppMounted } = await import("../appReady");
    markNativeOtaAppMounted();
    const { installNativeOtaBootstrap } = await import("../bootstrap");
    await installNativeOtaBootstrap();
    await vi.waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(1));
    expect(mocks.ready).toHaveBeenCalledTimes(1);
  });
});
