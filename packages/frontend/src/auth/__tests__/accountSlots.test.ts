// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const primary = "sb-127-auth-token";
const selected = "instafy.account.127";
const slot = "11111111-1111-4111-8111-111111111111";
const secondary = `${primary}:account:${slot}`;
const first = { slot: "default", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "a@example.test" };
const second = { slot, userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "b@example.test" };
const replace = vi.fn();

function session(account: typeof first) {
  return JSON.stringify({
    user: { id: account.userId, email: account.email },
    access_token: `test-${account.email}`,
    refresh_token: "unused",
    expires_at: 4_102_444_800,
  });
}

const { createClient, native } = vi.hoisted(() => ({ createClient: vi.fn(), native: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: native } }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "anon");
  native.mockReturnValue(false);
  createClient.mockImplementation((_url, _anon, { auth }) => ({
    auth: {
      initialize: async () => ({}),
      getSession: async () => ({
        data: { session: JSON.parse(localStorage.getItem(auth.storageKey ?? primary) ?? "null") },
      }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
    },
  }));
  localStorage.setItem(primary, session(first));
  localStorage.setItem(secondary, session(second));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  delete (window as { instafyDesktop?: unknown }).instafyDesktop;
});

describe("retained Studio sessions", () => {
  it("isolates secondary clients and checks a slot's owner again after an async read", async () => {
    localStorage.setItem(`${primary}:account:bogus`, session(second));
    localStorage.setItem(`${secondary}-code-verifier`, "not-a-session");
    localStorage.setItem("sb-other-auth-token", session(second));
    const api = await import("../session");
    expect(await api.getSignedInAccounts()).toEqual([first, second]);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient.mock.calls[1][2].auth).toMatchObject({
      storageKey: secondary, detectSessionInUrl: false, flowType: "pkce",
    });
    expect(await api.currentSession()).toMatchObject({ userId: first.userId });
    expect(await api.getAccountSession(second)).toEqual({
      userId: second.userId, accessToken: `test-${second.email}`, expiresAt: 4_102_444_800,
    });
    const waiting = api.getAccountSession(second);
    localStorage.setItem(secondary, session(first));
    expect(await waiting).toBeNull();
    expect(api.isAccountSignedIn(second)).toBe(false);
    expect(await api.getSignedInAccounts()).toEqual([first]);
  });

  it("switches only this tab and refuses an unsafe or differently owned destination", async () => {
    const api = await import("../session");
    vi.stubGlobal("window", { localStorage, sessionStorage, location: { replace } });
    const event = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const path = `/studio?notificationEventId=${event}&notificationAccountId=`;
    expect(await api.switchAccount(second, path + first.userId)).toBe(false);
    expect(await api.switchAccount(second, "/studio?controllerBaseUrl=other")).toBe(false);
    expect(await api.switchAccount(second, "//external.test/studio")).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(await api.switchAccount(second, path + second.userId)).toBe(true);
    expect(replace).toHaveBeenCalledExactlyOnceWith(path + second.userId);
    expect(sessionStorage.getItem(selected)).toBe(slot);
    expect(api.currentAccountSlot).toBe("default");
    expect(api.isCurrentAccountSelected()).toBe(false);
    expect(await api.getAccountSession(first)).toBeNull();
    expect(localStorage.getItem(primary)).toBe(session(first));
  });

  it("refuses a deferred switch if the destination signed out while the user confirmed", async () => {
    const api = await import("../session");
    vi.stubGlobal("window", { localStorage, sessionStorage, location: { replace } });
    const guard = vi.fn();
    expect(await api.switchAccount(second, "/studio", guard)).toBe(true);
    localStorage.removeItem(secondary);
    expect(await guard.mock.calls[0][1]()).toBe(false);
    guard.mock.calls[0][0]();
    expect(replace).not.toHaveBeenCalled();
    expect(api.isCurrentAccountSelected()).toBe(true);
    expect(await api.switchAccount(second)).toBe(false);
  });

  it("rebuilds the selected account's notification route from canonical IDs", async () => {
    const api = await import("../session");
    vi.stubGlobal("window", { localStorage, sessionStorage, location: { replace } });
    const event = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const path = `/studio?notificationAccountId=${second.userId}&notificationEventId=${event}&projectId=${slot}`;
    expect(await api.switchAccount(second, path)).toBe(true);
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      `/studio?projectId=${slot}&notificationEventId=${event}&notificationAccountId=${second.userId}`,
    );
  });

  it("checks destination access again after confirmation and supersedes older presses", async () => {
    const api = await import("../session");
    const guard = vi.fn();
    const isCurrent = vi.fn(() => true);
    const revalidate = vi.fn(async () => false);
    expect(await api.switchAccount(second, "/studio", guard, { isCurrent, revalidate })).toBe(true);
    expect(revalidate).not.toHaveBeenCalled();
    const [proceed, verify] = guard.mock.calls[0];
    expect(await verify()).toBe(false);
    revalidate.mockResolvedValue(true);
    expect(await verify()).toBe(true);
    isCurrent.mockReturnValue(false);
    expect(proceed()).toBe(false);
    expect(api.isCurrentAccountSelected()).toBe(true);
  });

  it("restores selection if the browser refuses the document replacement", async () => {
    const api = await import("../session");
    replace.mockImplementationOnce(() => { throw new Error("Page is no longer active"); });
    vi.stubGlobal("window", { localStorage, sessionStorage, location: { replace } });
    expect(await api.switchAccount(second, "/studio", proceed => proceed())).toBe(false);
    expect(api.isCurrentAccountSelected()).toBe(true);
  });

  it("opens a fresh slot for a new login and preserves it over a cold Desktop OAuth return", async () => {
    const api = await import("../session");
    vi.stubGlobal("window", { localStorage, sessionStorage, instafyDesktop: {}, location: { replace } });
    expect(api.startAddingAccount()).toBe(true);
    const pending = sessionStorage.getItem(selected);
    expect(pending).toMatch(/^[a-f0-9-]{36}$/);
    expect(pending).not.toBe(slot);
    expect(replace).toHaveBeenCalledExactlyOnceWith("/login?mode=add-account");
    expect(localStorage.getItem(primary)).toBe(session(first));
    expect(localStorage.getItem(secondary)).toBe(session(second));
    vi.resetModules();
    const { writePendingNativeAuthAttempt } = await import("../nativeAuth");
    writePendingNativeAuthAttempt({ attemptId: "attempt", startedAt: new Date().toISOString(), platform: "web", provider: "google" });
    sessionStorage.clear();
    vi.resetModules();
    expect((await import("../accountSlots")).currentAccountSlot).toBe(pending);
  });

  it("tracks sign-outs from other tabs and drops subscriptions when the observer stops", async () => {
    const api = await import("../session");
    const changed = vi.fn();
    const stop = api.observeSignedInAccounts(changed);
    expect(changed).toHaveBeenLastCalledWith([first, second]);
    localStorage.removeItem(secondary);
    window.dispatchEvent(new StorageEvent("storage", { key: secondary }));
    expect(changed).toHaveBeenLastCalledWith([first]);
    stop();
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage"));
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("ignores browser slot selection in native mobile clients", async () => {
    native.mockReturnValue(true);
    localStorage.setItem(selected, slot);
    const api = await import("../session");
    expect(api.accountSwitchingAvailable).toBe(false);
    expect(api.currentAccountSlot).toBe("default");
    expect(await api.getSignedInAccounts()).toEqual([]);
  });
});
