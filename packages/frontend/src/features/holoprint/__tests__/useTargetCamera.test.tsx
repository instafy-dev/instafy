// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectTarget } from "../trackingTarget";
import { useTargetCamera } from "../useTargetCamera";

vi.mock("../trackingTarget", () => ({ detectTarget: vi.fn() }));

function webcam(facingMode?: string) {
  const track = Object.assign(new EventTarget(), {
    readyState: "live", muted: false, stop: vi.fn(), getSettings: () => ({ facingMode }),
  });
  const stream = Object.assign(new EventTarget(), { getTracks: () => [track], getVideoTracks: () => [track] });
  return { track, stream };
}

describe("useTargetCamera", () => {
  const marker = { x: 123, y: 145, width: 63 };
  const getUserMedia = vi.fn<() => Promise<ReturnType<typeof webcam>["stream"]>>();
  const drawImage = vi.fn();
  const cancelFrame = vi.fn();
  let root: Root;
  let camera: ReturnType<typeof useTargetCamera>;
  let source: ReturnType<typeof webcam>;
  let video: HTMLVideoElement;
  let frame: (now: number) => void;
  let fallback: boolean;
  let width: number;
  let height: number;

  function Probe() {
    camera = useTargetCamera();
    return null;
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("navigator", {
      userAgent: "Desktop", mediaDevices: { getUserMedia, getSupportedConstraints: () => ({ facingMode: true }) },
    });
    source = webcam();
    getUserMedia.mockResolvedValue(source.stream);
    vi.mocked(detectTarget).mockReturnValue(marker);
    width = 1280;
    height = 720;
    fallback = false;
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function(this: HTMLVideoElement) {
      video = Object.defineProperties(this, {
        videoWidth: { get: () => width }, videoHeight: { get: () => height }, readyState: { value: 4 },
        requestVideoFrameCallback: { value: fallback ? undefined : (fn: typeof frame) => { frame = fn; return 42; } },
        cancelVideoFrameCallback: { value: cancelFrame },
      });
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData: (_x: number, _y: number, width: number, height: number) => ({ width, height }),
    } as unknown as CanvasRenderingContext2D);
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const start = () => act(async () => camera.start());
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it("uses an unlabelled desktop webcam only on request, limits analysis and immediately clears a lost target", async () => {
    expect(camera).toMatchObject({ state: "off", error: null, target: null });
    expect(getUserMedia).not.toHaveBeenCalled();
    await start();
    await start();
    expect(camera.state).toBe("starting");
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      video: expect.objectContaining({ facingMode: { ideal: "user" } }), audio: false,
    });
    expect(video.isConnected).toBe(false);
    expect(video.muted && video.playsInline).toBe(true);
    act(() => { frame(0); frame(33); });
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(video, 0, 0, 640, 360);
    expect(camera).toMatchObject({ state: "live", target: { ...marker, frameWidth: 640, frameHeight: 360 } });
    vi.mocked(detectTarget).mockReturnValueOnce(null);
    act(() => frame(50));
    expect(camera).toMatchObject({ state: "live", target: null });
    act(() => camera.stop());
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(cancelFrame).toHaveBeenCalledWith(42);
    act(() => frame(100));
    expect(detectTarget).toHaveBeenCalledTimes(2);
    expect(camera.state).toBe("off");
  });

  it("requires a confirmed front-facing camera on mobile and preserves portrait aspect", async () => {
    Object.assign(navigator, { platform: "MacIntel", maxTouchPoints: 5 });
    await start();
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false, video: expect.objectContaining({ facingMode: { exact: "user" } }),
    });
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(camera.state).toBe("error");
    getUserMedia.mockResolvedValueOnce(webcam("user").stream);
    width = 720;
    height = 1280;
    await start();
    act(() => frame(0));
    expect(camera.target).toEqual({ ...marker, frameWidth: 270, frameHeight: 480 });
  });

  it.each(["Desktop", "Android"])("rejects a rear camera before reading frames on %s", async userAgent => {
    Object.assign(navigator, { userAgent });
    const rear = webcam("environment");
    getUserMedia.mockResolvedValueOnce(rear.stream);
    await start();
    expect(camera.state).toBe("error");
    expect(rear.track.stop).toHaveBeenCalledOnce();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it("does not prompt for an unselectable mobile lens", async () => {
    Object.assign(navigator, { userAgent: "iPhone" });
    vi.spyOn(navigator.mediaDevices, "getSupportedConstraints").mockReturnValue({});
    await start();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(camera.state).toBe("error");
  });

  it.each(["stop", "timeout", "unmount"])("releases a late permission grant after %s", async reason => {
    const late = webcam("user");
    let grant!: (stream: typeof late.stream) => void;
    getUserMedia.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    await start();
    if (reason === "timeout") {
      await tick(30_000);
      expect(camera.error).toMatch(/timed out/i);
    } else if (reason === "stop") {
      act(() => camera.stop());
      await start();
      act(() => frame(0));
    } else {
      await act(async () => root.render(null));
    }
    await act(async () => grant(late.stream));
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(source.track.stop).not.toHaveBeenCalled();
    if (reason === "stop") expect(camera.state).toBe("live");
  });

  it.each(["pagehide", "visibilitychange", "unmount"])("stops a live camera on %s and never auto-resumes", async event => {
    await start();
    act(() => frame(0));
    if (event === "visibilitychange") {
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      act(() => { document.dispatchEvent(new Event(event)); });
      await start();
      hidden.mockReturnValue(false);
      act(() => { document.dispatchEvent(new Event(event)); });
    } else if (event === "pagehide") {
      act(() => { window.dispatchEvent(new Event(event)); });
    } else {
      await act(async () => root.render(null));
    }
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    if (event !== "unmount") expect(camera).toMatchObject({ state: "off", target: null });
  });

  it.each(["mute", "ended", "stall", "orientationchange", "resize", "detector"])("invalidates the view on %s", async event => {
    await start();
    act(() => frame(0));
    expect(camera.state).toBe("live");
    if (event === "stall") {
      await tick(1000);
    } else if (event === "detector") {
      vi.mocked(detectTarget).mockImplementationOnce(() => { throw new Error("private frame error"); });
      act(() => frame(50));
    } else if (event === "resize") {
      act(() => { video.dispatchEvent(new Event(event)); });
      expect(camera.state).toBe("live");
      height = 960;
      act(() => { video.dispatchEvent(new Event(event)); });
    } else {
      const sender = event === "orientationchange" ? window : source.track;
      act(() => { sender.dispatchEvent(new Event(event)); });
    }
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(camera).toMatchObject({ state: "error", target: null });
    expect(camera.error).not.toContain("private");
    expect(video.srcObject).toBeNull();
  });

  it("waits for a muted lens to start, and handles a detached video without frame callbacks", async () => {
    source.track.muted = true;
    await start();
    act(() => frame(0));
    expect(camera.state).toBe("starting");
    expect(drawImage).not.toHaveBeenCalled();
    source.track.muted = false;
    act(() => frame(100));
    expect(camera.state).toBe("live");
    act(() => camera.stop());
    getUserMedia.mockResolvedValueOnce(webcam().stream);
    await start();
    video.currentTime = 0.1;
    await tick(200);
    expect(camera.state).toBe("live");
    expect(drawImage).toHaveBeenCalledTimes(2);
    await tick(1100);
    expect(camera.state).toBe("error");
  });

  it("ends fallback capture when video time freezes instead of reusing stale frames", async () => {
    fallback = true;
    await start();
    await tick(200);
    expect(camera.state).toBe("live");
    expect(drawImage).toHaveBeenCalledOnce();
    video.currentTime = 0.25;
    await tick(1100);
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(camera).toMatchObject({ state: "error", target: null });
  });

  it("shows a safe permission error and times out a retry with no frames", async () => {
    getUserMedia.mockRejectedValueOnce(new Error("private device label"));
    await start();
    expect(camera.state).toBe("error");
    expect(camera.error).not.toContain("private");
    await start();
    await tick(5000);
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(camera.state).toBe("error");
  });

  it("releases the camera immediately if the browser blocks playback", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("Playback blocked"));
    await start();
    expect(camera.state).toBe("error");
    expect(source.track.stop).toHaveBeenCalledOnce();
    expect(detectTarget).not.toHaveBeenCalled();
  });
});
