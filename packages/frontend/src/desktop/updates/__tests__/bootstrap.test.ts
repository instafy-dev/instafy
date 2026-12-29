// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { installDesktopUpdateBootstrap } from "../bootstrap";
import { writeStoredDesktopUpdaterSnapshot } from "../state";
import { postDesktopUpdateEvent, readDesktopUpdaterStatus } from "../client";

vi.mock("../client", () => ({
  desktopUpdaterBridgeAvailable: () => true,
  readDesktopUpdaterStatus: vi.fn(),
  postDesktopUpdateEvent: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(window, "instafyDesktop");
  window.localStorage.clear();
});

it("offers the setting after an installed version change, independent of telemetry", async () => {
  vi.useFakeTimers();
  const offer = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "instafyDesktop", {
    configurable: true, value: { desktopUpdaterOfferAutomatic: offer },
  });
  const status = {
    isEnabled: true, channel: "stable", currentVersion: "1.2.3",
    feedUrl: "https://example.test/updates", phase: "idle" as const,
  };
  vi.mocked(readDesktopUpdaterStatus).mockResolvedValue(status);
  writeStoredDesktopUpdaterSnapshot(null);
  installDesktopUpdateBootstrap();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(offer).not.toHaveBeenCalled();
  vi.mocked(readDesktopUpdaterStatus).mockResolvedValue({ ...status, currentVersion: "1.2.4" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(offer).toHaveBeenCalledOnce();
  expect(postDesktopUpdateEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "install_applied" }));
});
