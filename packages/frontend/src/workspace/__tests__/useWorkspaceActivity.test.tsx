// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ updateActivity: vi.fn(), running: false, projectId: "space" }));
vi.mock("../../sdk/instafy", () => ({
  controllerClient: { core: { enabled: true }, runtimes: { updateActivity: mocks.updateActivity } },
}));
vi.mock("../../projects/useProject", () => ({
  useProject: () => ({ activeProjectId: mocks.projectId, canWriteProject: true }),
}));
vi.mock("../../conversations/ConversationsProvider", () => ({
  useConversations: () => ({ conversations: [{ controllerId: "conversation" }] }),
}));
vi.mock("../../runtime/useRuntime", () => ({
  useRuntime: () => ({ runtime: {}, runs: {}, leasedRunIds: mocks.running ? { turn: true } : {} }),
}));

import { useWorkspaceActivity } from "../useWorkspaceActivity";

function Probe() {
  useWorkspaceActivity();
  return null;
}

describe("workspace activity during hosted slot reclaim", () => {
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.updateActivity.mockReset().mockResolvedValue(true);
    mocks.running = false;
    mocks.projectId = "space";
    root = createRoot(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reports sustained editing inside the 120-second reclaim window without a request per key", async () => {
    const start = Date.now();
    await act(async () => root.render(<Probe />));
    for (let second = 10; second <= 180; second += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      expect(mocks.updateActivity).toHaveBeenCalledTimes(1 + Math.floor(second / 60));
    }
    expect(mocks.updateActivity).toHaveBeenLastCalledWith({
      projectId: "space",
      status: "active",
      idleTtlSeconds: 90,
      lastInteractionAt: new Date(start + 170_000).toISOString(),
    });
  });

  it("reports fresh input again after a missed update without waiting for an idle transition", async () => {
    await act(async () => root.render(<Probe />));
    mocks.updateActivity.mockResolvedValueOnce(false);
    await vi.advanceTimersByTimeAsync(30_000);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(35_000);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.updateActivity.mock.calls.map(([report]) => report.status)).toEqual(["active", "active", "active"]);
  });

  it("does not extend an untouched space's activity before the idle signal", async () => {
    await act(async () => root.render(<Probe />));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(mocks.updateActivity.mock.calls.map(([report]) => report.status)).toEqual(["active", "idle"]);
  });

  it("reports a wheel burst after idle once while the wake request is pending", async () => {
    await act(async () => root.render(<Probe />));
    await vi.advanceTimersByTimeAsync(90_000);
    let finish!: (ok: boolean) => void;
    mocks.updateActivity.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    for (let n = 0; n < 120; n++) {
      vi.advanceTimersByTime(8);
      window.dispatchEvent(new Event("wheel"));
    }
    expect(mocks.updateActivity).toHaveBeenCalledTimes(3);
    finish(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.updateActivity.mock.calls.map(([report]) => report.status)).toEqual(["active", "idle", "active", "active"]);
  });

  it("can wake before the idle response arrives and ignores its late acknowledgement", async () => {
    await act(async () => root.render(<Probe />));
    let finish!: (ok: boolean) => void;
    mocks.updateActivity.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(90_000);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.updateActivity.mock.calls.map(([report]) => report.status)).toEqual(["active", "idle", "active"]);
    finish(true);
    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event("wheel"));
    expect(mocks.updateActivity).toHaveBeenCalledTimes(3);
  });

  it("does not let a previous space's late idle response put the new space to sleep", async () => {
    await act(async () => root.render(<Probe />));
    let finish!: (ok: boolean) => void;
    mocks.updateActivity.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(90_000);
    mocks.projectId = "other";
    await act(async () => root.render(<Probe />));
    finish(true);
    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event("wheel"));
    expect(mocks.updateActivity).toHaveBeenCalledTimes(3);
    expect(mocks.updateActivity).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "other", status: "active" }));
  });

  it("keeps the slower reporting cadence while a leased job already protects the space", async () => {
    mocks.running = true;
    await act(async () => root.render(<Probe />));
    expect(mocks.updateActivity).toHaveBeenCalledTimes(1);
    mocks.updateActivity.mockClear();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(mocks.updateActivity).not.toHaveBeenCalled();
  });
});
