import { describe, expect, it, vi } from "vitest";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import type { ControllerSitePreview } from "../../../../services/runtimeController/previews";
import { PreviewWakeError, WAKE_TIMEOUT_MS, wakeErrorText, wakeUntilLive } from "../sitePreviewWake";

const PREVIEW_ID = "11111111-1111-4111-8111-111111111111";
function record(overrides: Partial<ControllerSitePreview> = {}): ControllerSitePreview {
  return { previewId: PREVIEW_ID, title: "Site", port: 4173, path: "/", runtimeId: "r-1", status: "active",
    health: { listening: true, status: 200 }, messageId: null, createdAt: null,
    restartable: true, wake: { state: "idle", startedAt: null, error: null }, ...overrides };
}
const down = (overrides: Partial<ControllerSitePreview> = {}) => record({ health: { listening: false, status: null }, ...overrides });
const apiError = (status: number) => new ControllerApiError({ status, message: "x", code: null, details: null });

function clock() {
  let now = 0;
  return { now: () => now, sleep: vi.fn(async (ms: number) => { now += ms; }) };
}

describe("wakeUntilLive", () => {
  it("returns at once when the controller says the site already answers", async () => {
    const get = vi.fn();
    await expect(wakeUntilLive({ wake: async () => ({ state: "live" }), get, ...clock() })).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("follows the preview until the wake is done and the site answers", async () => {
    const seen: string[] = [];
    const get = vi.fn()
      .mockResolvedValueOnce(down({ wake: { state: "waking", startedAt: "t", error: null } }))
      // Answering already, but the controller has not finished: keep following.
      .mockResolvedValueOnce(record({ wake: { state: "waking", startedAt: "t", error: null } }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(record());
    const time = clock();
    const live = await wakeUntilLive({ wake: async () => ({ state: "waking" }), get, onPreview: preview => seen.push(preview.wake?.state ?? "idle"), ...time });
    expect(live?.wake?.state).toBe("idle");
    expect(get).toHaveBeenCalledTimes(4);
    expect(seen).toEqual(["waking", "waking", "idle"]);
    expect(time.sleep).toHaveBeenCalledWith(2_000, expect.any(AbortSignal));
  });

  it.each([new TypeError("fetch failed"), apiError(502), apiError(504)])("follows a wake after a lost reply, without a second start (%s)", async cause => {
    const wake = vi.fn().mockRejectedValue(cause);
    const get = vi.fn().mockResolvedValueOnce(down({ wake: { state: "waking", startedAt: "t", error: null } }))
      .mockResolvedValue(record());
    await expect(wakeUntilLive({ wake, get, ...clock() })).resolves.toEqual(record());
    expect(wake).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("does not keep waiting for a lost reply when the controller sees no wake", async () => {
    const get = vi.fn().mockResolvedValue(down());
    const wake = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(wakeUntilLive({ wake, get, ...clock() })).rejects.toThrow("Couldn't start it.");
    expect(get).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 404, 409, 410, 429])("never follows a wake refused with %i", async status => {
    const get = vi.fn();
    await expect(wakeUntilLive({ wake: async () => { throw apiError(status); }, get, ...clock() })).rejects.toThrow(PreviewWakeError);
    expect(get).not.toHaveBeenCalled();
  });

  it("respects a rate limit during confirmation", async () => {
    const get = vi.fn().mockRejectedValue(apiError(429));
    await expect(wakeUntilLive({ wake: async () => ({ state: "waking" }), get, ...clock() })).rejects.toThrow("Asked too often");
    expect(get).toHaveBeenCalledOnce();
  });

  it("discards a late live response after closing the preview", async () => {
    const controller = new AbortController();
    const onPreview = vi.fn();
    const get = async () => { controller.abort(); return record(); };
    await expect(wakeUntilLive({ wake: async () => ({ state: "waking" }), get, onPreview, signal: controller.signal, ...clock() }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(onPreview).not.toHaveBeenCalled();
  });

  // Local drive, Oct 28: no port or other internals in the stopped pane. The failure line is the machine's own words
  // (a port, a command, an exit status); the person reads what to do next.
  it.each([
    "no such command: uw",
    "the site did not answer on port 4173 within 60 s",
    "could not run \"npm\" in /workspace/22c0ee76/site",
  ])("fails in plain words, never with the machine's own line (%s)", async (line) => {
    const get = vi.fn().mockResolvedValue(down({ wake: { state: "failed", startedAt: "t", error: line } }));
    const error = await wakeUntilLive({ wake: async () => ({ state: "waking" }), get, ...clock() }).catch(cause => cause);
    expect(error).toBeInstanceOf(PreviewWakeError);
    expect(error.message).toBe("Couldn't start it. Ask Octo to start it again.");
    expect(error.gone).toBe(false);
  });

  it.each(["wake", "check"])("ends a stalled %s request at the original deadline and ignores its late answer", async phase => {
    vi.useFakeTimers();
    try {
      let rejectLate!: (error: Error) => void;
      const stalled = new Promise<never>((_, reject) => { rejectLate = reject; });
      const wake = vi.fn<(signal?: AbortSignal) => Promise<{ state: "waking" }>>().mockImplementation(
        () => phase === "wake" ? stalled : Promise.resolve({ state: "waking" }),
      );
      const get = vi.fn<(signal?: AbortSignal) => Promise<ControllerSitePreview>>().mockReturnValue(stalled);
      const onPreview = vi.fn();
      const failed = vi.fn();
      const task = wakeUntilLive({ wake, get, onPreview }).catch(failed);
      await vi.advanceTimersByTimeAsync(WAKE_TIMEOUT_MS - 1);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "It's taking too long to start." }));
      expect((phase === "wake" ? wake : get).mock.calls[0][0]?.aborted).toBe(true);
      rejectLate(new TypeError("late response"));
      await task;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(wake).toHaveBeenCalledOnce();
      expect(get).toHaveBeenCalledTimes(phase === "wake" ? 0 : 1);
      expect(onPreview).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after the deadline instead of spinning forever", async () => {
    const time = clock();
    const error = await wakeUntilLive({ wake: async () => ({ state: "waking" }), get: async () => down({ wake: { state: "waking", startedAt: "t", error: null } }), ...time })
      .catch(cause => cause);
    expect(error.message).toBe("It's taking too long to start.");
    expect(time.now()).toBeGreaterThanOrEqual(WAKE_TIMEOUT_MS);
  });

  it("says gone for a preview removed or no longer visible, and words other refusals", async () => {
    const gone = await wakeUntilLive({ wake: async () => { throw apiError(404); }, get: vi.fn(), ...clock() }).catch(cause => cause);
    expect(gone).toMatchObject({ gone: true, message: "This preview is gone." });
    const goneLater = await wakeUntilLive({ wake: async () => ({ state: "waking" }), get: async () => { throw apiError(403); }, ...clock() }).catch(cause => cause);
    expect(goneLater.gone).toBe(true);
    expect(wakeErrorText(apiError(429))).toBe("Asked too often. Try again in a minute.");
    expect(wakeErrorText(apiError(409))).toBe("This preview can't be started from here.");
    expect(wakeErrorText(new Error("stack trace with https://secret"))).toBe("Couldn't start it.");
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    const get = vi.fn(async () => { controller.abort(); return down(); });
    const error = await wakeUntilLive({ wake: async () => ({ state: "waking" }), get, signal: controller.signal, ...clock() }).catch(cause => cause);
    expect(error.name).toBe("AbortError");
  });
});
