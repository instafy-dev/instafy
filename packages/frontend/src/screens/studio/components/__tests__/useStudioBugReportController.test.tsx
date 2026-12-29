// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BugReportScreenshotDraft } from "../bugReportDrafts";
import type { BuildLogEntry } from "../../../../types";

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  showStatus: vi.fn(),
  hideStatus: vi.fn(),
  listPage: vi.fn(),
  appLogs: [] as BuildLogEntry[],
  logListeners: new Set<() => void>(),
  hostRender: vi.fn(),
  dialogRender: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("../../../../debug/appLogs", () => ({ logAppInfo: vi.fn(), logAppWarn: vi.fn() }));
vi.mock("../../../../debug/useAppLogs", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useAppLogs: () => ({
      logs: useSyncExternalStore(
        (listener) => {
          mocks.logListeners.add(listener);
          return () => { mocks.logListeners.delete(listener); };
        },
        () => mocks.appLogs,
      ),
    }),
  };
});
vi.mock("../../../../status/useStatus", () => ({
  useStatus: () => ({ showStatus: mocks.showStatus, hideStatus: mocks.hideStatus }),
}));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { bugReports: { listPage: mocks.listPage } },
}));
vi.mock("../bugReportCapture", () => ({ captureCurrentScreenBugReportDraft: mocks.capture }));
vi.mock("../BugReportInboxDialog", () => ({ BugReportInboxDialog: () => null }));
vi.mock("../BugReportDialog", () => ({
  BugReportDialog: ({ isOpen, onOpenChange, initialMessage, initialScreenshots, appLogs }: {
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
    initialMessage?: string;
    initialScreenshots: BugReportScreenshotDraft[];
    appLogs: BuildLogEntry[];
  }) => {
    mocks.dialogRender(appLogs);
    return isOpen ? (
    <div role="dialog">
      <span>{initialMessage ?? "Report issue"}</span>
      <span data-testid="screenshot-count">{initialScreenshots.length}</span>
      <button onClick={() => onOpenChange(false)}>Close report</button>
    </div>
    ) : null;
  },
}));

import { dispatchOpenBugReport } from "../bugReportEvents";
import { NATIVE_SHAKE_REPORT_EVENT } from "../useShakeToReport";
import { useStudioBugReportController } from "../useStudioBugReportController";

function Harness({ currentUserId = "00000000-0000-0000-0000-000000000001", diagnostics = false }: {
  currentUserId?: string;
  diagnostics?: boolean;
}) {
  mocks.hostRender();
  const controller = useStudioBugReportController({
    currentUserId,
    activeProjectId: null,
    activeConversationId: null,
    activeConversationLocalId: null,
    activeRuntimeId: null,
    controllerProjectMissing: false,
  });
  return (
    <>
      {controller.dialogs}
      {diagnostics && controller.shakeToReportStatus}
      {controller.onSimulateShakeToReport && (
        <button data-testid="simulate" onClick={controller.onSimulateShakeToReport}>Simulate</button>
      )}
      <button data-testid="manual" onClick={controller.onTestShakeToReport}>Test report</button>
    </>
  );
}

const screenshot: BugReportScreenshotDraft = {
  id: "screenshot-1",
  fileName: "screen.png",
  mediaType: "image/png",
  dataBase64: "AA==",
  byteLength: 1,
  previewUrl: "data:image/png;base64,AA==",
};

function deferredCapture() {
  let resolve!: (value: BugReportScreenshotDraft) => void;
  const promise = new Promise<BugReportScreenshotDraft>((next) => { resolve = next; });
  return { promise, resolve };
}

describe("shake issue report opening", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    mocks.appLogs = [];
    mocks.logListeners.clear();
    mocks.capture.mockReset();
    mocks.listPage.mockResolvedValue({ reports: [], unreadCount: 0, hasMore: false, nextCursor: null });
    window.localStorage.clear();
    window.localStorage.setItem("instafy.shakeReportEnabled", "1");
    mocks.capture.mockResolvedValue(screenshot);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mount() {
    await act(async () => root.render(<Harness />));
  }

  async function shake(source = "uikit") {
    await act(async () => {
      window.dispatchEvent(new CustomEvent(NATIVE_SHAKE_REPORT_EVENT, { detail: { source } }));
    });
  }

  async function motionSample(z: number) {
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("devicemotion"), {
        accelerationIncludingGravity: { x: 0, y: 0, z },
      }));
    });
  }

  async function motionGesture() {
    for (const z of [9.8, 29, 8, 30, 9.8, 29, 8]) {
      await advance(70);
      await motionSample(z);
    }
  }

  async function advance(ms: number) {
    await act(async () => vi.advanceTimersByTimeAsync(ms));
  }

  async function closeReport() {
    await act(async () => container.querySelector<HTMLButtonElement>('[role="dialog"] button')?.click());
  }

  it("keeps live motion samples out of Studio renders and shows the latest in Diagnostics", async () => {
    await mount();
    const closedRenders = mocks.hostRender.mock.calls.length;
    for (let n = 0; n < 60; n++) {
      await advance(16);
      await motionSample(9.8);
    }
    expect(mocks.hostRender).toHaveBeenCalledTimes(closedRenders);
    await act(async () => root.render(<Harness diagnostics />));
    const openRenders = mocks.hostRender.mock.calls.length;
    expect(container.textContent).toContain("Monitoring motion");
    expect(container.textContent).toContain("motion · mag 9.8 · peaks 0");
    await motionSample(25);
    expect(container.textContent).toContain("motion · mag 25.0 · peaks 1");
    expect(mocks.hostRender).toHaveBeenCalledTimes(openRenders);
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it("updates report diagnostics without re-rendering the Studio host that may have logged a warning", async () => {
    await mount();
    const hostRenders = mocks.hostRender.mock.calls.length;
    const entry: BuildLogEntry = { id: "warning", timestamp: 1, severity: "warn", message: "Missing control label" };

    await act(async () => {
      mocks.appLogs = [entry];
      for (const listener of mocks.logListeners) listener();
    });

    expect(mocks.hostRender).toHaveBeenCalledTimes(hostRenders);
    expect(mocks.dialogRender).toHaveBeenLastCalledWith([entry]);
    await act(async () => dispatchOpenBugReport({ message: "Check filters" }));
    const openHostRenders = mocks.hostRender.mock.calls.length;
    await act(async () => {
      mocks.appLogs = [entry, { ...entry, id: "next-warning" }];
      for (const listener of mocks.logListeners) listener();
    });
    expect(mocks.hostRender).toHaveBeenCalledTimes(openHostRenders);
    expect(mocks.dialogRender).toHaveBeenLastCalledWith(mocks.appLogs);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("ignores a single impact reported by an older iPhone shell in both bridge formats", async () => {
    await mount();
    await shake("accelerometer");
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event(NATIVE_SHAKE_REPORT_EVENT), { source: "accelerometer" }));
      window.dispatchEvent(new Event(NATIVE_SHAKE_REPORT_EVENT));
    });
    await advance(100);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shares the cooldown across motion, UIKit and closing the report", async () => {
    await mount();
    await motionGesture();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    await closeReport();
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await advance(8_000);
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event(NATIVE_SHAKE_REPORT_EVENT), { source: "uikit" }));
    });
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(2);
    await closeReport();
    await motionGesture();
    expect(mocks.capture).toHaveBeenCalledTimes(2);
  });

  it("receives a native shake and attaches a completed screenshot", async () => {
    await mount();
    await shake();
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("1");
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });

  it("opens without a screenshot when capture fails", async () => {
    mocks.capture.mockRejectedValue(new Error("Screenshot unavailable"));
    await mount();
    await shake();
    await advance(100);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("0");
    expect(mocks.showStatus).toHaveBeenCalledWith("Screenshot unavailable", "warning", 4000);
  });

  it("opens after the capture deadline, ignores a late screenshot, and allows another shake", async () => {
    const first = deferredCapture();
    mocks.capture.mockReturnValueOnce(first.promise);
    await mount();
    await shake();
    await advance(3100);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("0");
    expect(mocks.showStatus).toHaveBeenCalledWith(expect.stringContaining("timed out"), "warning", 4000);

    await closeReport();
    await act(async () => dispatchOpenBugReport({ message: "Manual report" }));
    await act(async () => first.resolve(screenshot));
    expect(container.textContent).toContain("Manual report");
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("0");

    await closeReport();
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    await advance(5_000);
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("1");
  });

  it("also bounds a paused animation-frame callback", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    await mount();
    await shake();
    await advance(3100);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it("does not overwrite a manual report opened while capture is pending", async () => {
    const pending = deferredCapture();
    mocks.capture.mockReturnValueOnce(pending.promise);
    await mount();
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    await act(async () => dispatchOpenBugReport({ message: "Manual report" }));
    await act(async () => pending.resolve(screenshot));
    expect(container.textContent).toContain("Manual report");
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("0");
  });

  it("ignores motion in the background and starts fresh on return", async () => {
    await mount();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await shake();
    await motionGesture();
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await advance(100);
    expect(mocks.capture).not.toHaveBeenCalled();
    await motionGesture();
    expect(mocks.capture).toHaveBeenCalledTimes(1);
  });

  it("allows explicit simulation with shake enabled", async () => {
    await mount();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="simulate"]')?.click());
    await advance(200);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("preserves the opt-in setting", async () => {
    window.localStorage.setItem("instafy.shakeReportEnabled", "0");
    await mount();
    await shake();
    await advance(3100);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="simulate"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="manual"]')?.click());
    await advance(100);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(window.localStorage.getItem("instafy.shakeReportEnabled")).toBe("0");
  });

  it("drops a pending screenshot when the signed-in account changes", async () => {
    const pending = deferredCapture();
    mocks.capture.mockReturnValueOnce(pending.promise);
    await mount();
    await shake();
    await advance(100);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Harness currentUserId="00000000-0000-0000-0000-000000000002" />));
    await act(async () => pending.resolve(screenshot));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => dispatchOpenBugReport({ message: "New account report" }));
    expect(container.textContent).toContain("New account report");
    expect(container.querySelector('[data-testid="screenshot-count"]')?.textContent).toBe("0");
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });
});
