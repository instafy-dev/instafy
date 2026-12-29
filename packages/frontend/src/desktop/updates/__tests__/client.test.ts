// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { installDesktopUpdaterNow, setAutomaticDesktopUpdates } from "../client";

describe("desktop updater client", () => {
  afterEach(() => {
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: undefined,
    });
  });

  it("returns the confirmed preference and tolerates older Desktop bridges", async () => {
    await expect(setAutomaticDesktopUpdates(true)).resolves.toBeNull();
    const desktopUpdaterSetAutomatic = vi.fn().mockResolvedValue({
      isEnabled: true,
      automaticUpdates: false,
      channel: "stable",
      currentVersion: "1.2.3",
      feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
      phase: "idle",
    });
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: { desktopUpdaterSetAutomatic },
    });
    await expect(setAutomaticDesktopUpdates(false)).resolves.toMatchObject({ automaticUpdates: false });
    expect(desktopUpdaterSetAutomatic).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("preserves an explicit declined install request from the main process", async () => {
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: {
        desktopUpdaterInstall: vi.fn().mockResolvedValue({
          isEnabled: true,
          channel: "stable",
          currentVersion: "1.2.3",
          feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
          phase: "downloaded",
          availableVersion: "1.2.4",
          lastInstallRequestAccepted: false,
        }),
      },
    });

    await expect(installDesktopUpdaterNow()).resolves.toMatchObject({
      phase: "downloaded",
      lastInstallRequestAccepted: false,
    });
  });
});
