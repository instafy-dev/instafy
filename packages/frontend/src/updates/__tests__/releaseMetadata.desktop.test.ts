// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeStoredDesktopUpdaterSnapshot } from "../../desktop/updates/state";
import { collectAppReleaseMetadata, summarizeAppUpdateState } from "../releaseMetadata";

describe("collectAppReleaseMetadata desktop fallback", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: undefined,
    });
  });

  it("only exposes automatic updates to the UI with a live, writable Desktop setting", async () => {
    const status = {
      isEnabled: true,
      channel: "stable",
      currentVersion: "1.2.3",
      feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
      phase: "downloaded",
      automaticUpdates: true,
    };
    const bridge = {
      desktopUpdaterStatus: vi.fn().mockResolvedValue(status),
      desktopUpdaterSetAutomatic: vi.fn(),
    };
    Object.defineProperty(window, "instafyDesktop", { configurable: true, value: bridge });

    const collect = () => collectAppReleaseMetadata({ forUpdateUI: true });
    const metadata = await collect();
    expect(metadata.updates.automatic_updates).toBe(true);
    expect(metadata.updates.primary_action).toBe("install");
    expect(summarizeAppUpdateState(metadata)).toMatchObject({
      detail: "Restarts when idle",
      emphasis: "neutral",
    });
    expect((await collectAppReleaseMetadata()).updates).not.toHaveProperty("automatic_updates");

    bridge.desktopUpdaterStatus.mockResolvedValueOnce({ ...status, automaticUpdates: "false" });
    expect((await collect()).updates.automatic_updates).toBeUndefined();
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: { desktopUpdaterStatus: bridge.desktopUpdaterStatus },
    });
    expect((await collect()).updates.automatic_updates).toBeUndefined();
  });

  it("only shows live progress during a download, including preparation at 100%", async () => {
    const status = {
      isEnabled: true,
      channel: "stable",
      currentVersion: "1.2.3",
      feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
      phase: "downloading",
      downloadProgress: { percent: 42.6 },
    };
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: { desktopUpdaterStatus: vi.fn().mockResolvedValue(status) },
    });
    const collect = () => collectAppReleaseMetadata({ forUpdateUI: true });
    expect((await collect()).updates.download_percent).toBe(42.6);
    expect((await collectAppReleaseMetadata()).updates).not.toHaveProperty("download_percent");
    status.downloadProgress.percent = 100;
    expect(summarizeAppUpdateState(await collect()).title).toBe("Preparing update");
    status.phase = "downloaded";
    expect((await collect()).updates.download_percent).toBeUndefined();
  });

  it("keeps the last verified desktop snapshot when the live IPC read fails", async () => {
    writeStoredDesktopUpdaterSnapshot({
      channel: "stable",
      currentVersion: "1.2.3",
      availableVersion: "1.2.4",
      phase: "downloaded",
      feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
      lastCheckedAt: "2026-07-21T12:00:00.000Z",
      lastDownloadedAt: "2026-07-21T12:01:00.000Z",
      lastError: null,
    });
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: {
        desktopUpdaterStatus: vi.fn().mockRejectedValue(new Error("IPC temporarily unavailable")),
      },
    });

    const result = await collectAppReleaseMetadata();

    expect(result.runtime_surface).toBe("desktop");
    expect(result.updates).toMatchObject({
      supported: true,
      is_enabled: true,
      phase: "downloaded",
      primary_action: "install",
      available_version: "1.2.4",
    });
  });

  it("does not treat a browser as desktop solely because old snapshot data exists", async () => {
    writeStoredDesktopUpdaterSnapshot({
      channel: "stable",
      currentVersion: "1.2.3",
      availableVersion: "1.2.4",
      phase: "update_available",
      feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
      lastCheckedAt: null,
      lastDownloadedAt: null,
      lastError: null,
    });

    const result = await collectAppReleaseMetadata();

    expect(result.runtime_surface).toBe("web");
  });

  it("keeps a failed desktop download directly retryable when a version is known", async () => {
    Object.defineProperty(window, "instafyDesktop", {
      configurable: true,
      value: {
        desktopUpdaterStatus: vi.fn().mockResolvedValue({
          isEnabled: true,
          channel: "stable",
          currentVersion: "1.2.3",
          availableVersion: "1.2.4",
          feedUrl: "https://downloads.instafy.dev/desktop-app/stable",
          phase: "error",
          lastError: "network unavailable",
        }),
      },
    });

    const result = await collectAppReleaseMetadata();

    expect(result.updates).toMatchObject({
      phase: "error",
      primary_action: "download",
      available_version: "1.2.4",
      last_error: "network unavailable",
    });
  });
});
