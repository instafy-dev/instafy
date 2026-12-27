// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createNavigationScreenRequest } from "../previewHost/navigationScreen";

afterEach(() => {
  Reflect.deleteProperty(navigator, "wakeLock");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a single browser lock while visible and drops late acquisitions after a stop", async () => {
  const first = vi.fn(async () => {});
  const late = vi.fn(async () => {});
  let finish!: () => void;
  const request = vi.fn().mockResolvedValueOnce({ release: first }).mockImplementationOnce(() =>
    new Promise(resolve => { finish = () => resolve({ release: late }); }));
  Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
  const a = createNavigationScreenRequest(), b = createNavigationScreenRequest();
  a(true); b(true); a(false);
  await Promise.resolve();
  expect(request).toHaveBeenCalledExactlyOnceWith("screen");
  expect(first).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("pagehide"));
  expect(first).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("pageshow"));
  b(false);
  finish();
  await Promise.resolve();
  expect(late).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("pageshow"));
  expect(request).toHaveBeenCalledTimes(2);
});

it("clears a previous document's iOS hold when Studio reloads", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
  vi.resetModules();
  await import("../previewHost/navigationScreen");
  expect(postMessage.mock.calls).toEqual([["release"]]);
});

it("shares an iOS hold across panes, releases it while hidden and removes all listeners on last stop", () => {
  vi.useFakeTimers();
  const postMessage = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const a = createNavigationScreenRequest(), b = createNavigationScreenRequest();
  a(true); a(true); b(true); a(false); a(false);
  expect(postMessage.mock.calls).toEqual([["hold"]]);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(65_000);
  expect(postMessage.mock.calls).toEqual([["hold"], ["release"]]);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("pageshow"));
  b(false);
  window.dispatchEvent(new Event("pageshow"));
  vi.advanceTimersByTime(65_000);
  expect(postMessage.mock.calls).toEqual([["hold"], ["release"], ["hold"], ["release"], ["hold"], ["release"]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("tolerates older shells and an unavailable handler without interrupting GPS", () => {
  const change = createNavigationScreenRequest();
  change(true);
  change(false);
  const postMessage = vi.fn(() => { throw new Error("unavailable"); });
  vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
  change(true);
  change(false);
  expect(postMessage).toHaveBeenCalledTimes(2);
});

it("renews a single hold every 20 seconds beyond the native timeout and stops renewing on release", () => {
  vi.useFakeTimers();
  const postMessage = vi.fn();
  vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const change = createNavigationScreenRequest();
  change(true);
  vi.advanceTimersByTime(19_999);
  expect(postMessage.mock.calls).toEqual([["hold"]]);
  vi.advanceTimersByTime(45_001);
  expect(postMessage.mock.calls).toEqual([["hold"], ["hold"], ["hold"], ["hold"]]);
  change(false);
  vi.advanceTimersByTime(65_000);
  expect(postMessage).toHaveBeenLastCalledWith("release");
  expect(postMessage).toHaveBeenCalledTimes(5);
});
