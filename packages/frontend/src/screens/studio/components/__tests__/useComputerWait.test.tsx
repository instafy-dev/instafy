// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { COMPUTER_BACK_LINE_MS, type ComputerWait } from "../../../../conversations/computerWait";
import type { ControllerRuntimeStatusEntry } from "../../../../services/runtimeController/runtimes";
import type { RunRecord } from "../../../../types";
import { useComputerWait } from "../useComputerWait";

const NOW = Date.parse("2026-12-12T09:00:00.000Z");
const VIEWER = "viewer";
const ago = (ms: number) => new Date(NOW - ms).toISOString();

/** The viewer's message to their own AI, sent ten minutes ago and never started. */
const waiting: RunRecord = {
  id: "run",
  projectId: "space",
  sessionId: null,
  conversationId: "chat",
  promptId: null,
  runType: "prompt",
  status: "queued",
  progress: 0,
  progressStage: null,
  previewUrl: null,
  lastMessage: null,
  metadata: { aiAccessMode: "byoc", initiatingUserId: VIEWER },
  createdAt: ago(600_000),
  updatedAt: ago(600_000),
};

/** The viewer's own computer, as the page last read it. */
function computer(patch: Partial<ControllerRuntimeStatusEntry>): ControllerRuntimeStatusEntry {
  return {
    runtimeId: "computer",
    status: "ready",
    provider: "self-hosted",
    idleTtlSeconds: 300,
    lastSeenAt: ago(5_000),
    isUpOrStarting: true,
    isLocal: true,
    isPrivateSelfHosted: true,
    isPreferred: true,
    health: "online",
    ...patch,
  };
}

describe("useComputerWait", () => {
  let root: Root;
  let container: HTMLDivElement;
  const seen: Array<ComputerWait | null> = [];
  const refreshRuntimeStatuses = vi.fn(async () => undefined);

  function Row({ entry }: { entry: ControllerRuntimeStatusEntry }) {
    seen.push(useComputerWait({ run: waiting, computer: entry, viewerUserId: VIEWER, refreshRuntimeStatuses }));
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    seen.length = 0;
    refreshRuntimeStatuses.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function show(entry: ControllerRuntimeStatusEntry) {
    await act(async () => root.render(createElement(Row, { entry })));
  }

  async function advance(ms: number) {
    // Async, so that each read settles before the next timer, as in a browser.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  // After a wake the computer read as up, so nothing read the machines again,
  // and the row went on saying it was back after it had gone back to sleep.
  it("reads the machines every five seconds while the row says the computer is back", async () => {
    await show(computer({ backSince: ago(60_000) }));
    expect(seen.at(-1)).toBe("back");
    expect(refreshRuntimeStatuses).not.toHaveBeenCalled();
    await advance(5_000);
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
    await advance(10_000);
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(3);
  });

  // The picked machine's own poll reads the list while it is off.
  it("reads nothing more while the computer is away", async () => {
    await show(computer({ isUpOrStarting: false, health: "idle", lastSeenAt: ago(95_000) }));
    expect(seen.at(-1)).toBe("asleep");
    await advance(30_000);
    expect(refreshRuntimeStatuses).not.toHaveBeenCalled();
  });

  // Nothing else may draw the row again when the line ends.
  it("ends the line on time, and the reads with it", async () => {
    await show(computer({ backSince: ago(COMPUTER_BACK_LINE_MS - 7_000) }));
    expect(seen.at(-1)).toBe("back");
    await advance(7_000);
    expect(seen.at(-1)).toBeNull();
    const reads = refreshRuntimeStatuses.mock.calls.length;
    await advance(30_000);
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(reads);
  });
});
