import { useCallback, useLayoutEffect, useRef, useState } from "react";

type Camera<T> = {
  state: "off" | "starting" | "live" | "error";
  error: string | null;
  frame: T | null;
};

type Options<T> = {
  lens: "user" | "environment";
  maxWidth: number;
  maxHeight: number;
  intervalMs: number;
  unavailable: string;
  interrupted: string;
  resized: string;
  analyze: (image: ImageData) => T | null;
};

const off = { state: "off", error: null, frame: null } as const;

// Desktop webcams often have no facingMode. Require a confirmed lens
// on mobile and multi-touch devices, including tablets in desktop mode.
function requireKnownLens() {
  const hints = (navigator as Navigator & { userAgentData?: { mobile?: boolean; platform?: string } }).userAgentData;
  return hints?.mobile || navigator.maxTouchPoints > 1 ||
    /Android|iPhone|iPad|iPod|Mobile/i.test([navigator.userAgent, hints?.platform].join(" "));
}

async function observe<T>(
  options: Options<T>,
  signal: AbortSignal,
  publish: (frame: T | null) => void,
  fail: (message: string) => void,
) {
  const { lens, maxWidth, maxHeight, intervalMs, unavailable, interrupted, resized, analyze } = options;
  const strict = requireKnownLens();
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia || (strict && !devices.getSupportedConstraints().facingMode)) return fail(unavailable);
  const prompt = window.setTimeout(() => fail("Camera access timed out. Try again."), 30_000);
  signal.addEventListener("abort", () => window.clearTimeout(prompt), { once: true });
  const stream = await devices.getUserMedia({
    audio: false,
    video: {
      facingMode: strict ? { exact: lens } : { ideal: lens },
      width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 20 },
    },
  });
  window.clearTimeout(prompt);
  // A system permission prompt can resolve after stop, timeout or unmount.
  const release = () => stream.getTracks().forEach(track => track.stop());
  if (signal.aborted) return release();
  if (document.hidden) {
    release();
    return fail(interrupted);
  }
  signal.addEventListener("abort", release, { once: true });

  // Native shells emit pause when the app leaves the foreground. An OS
  // permission prompt can itself pause Android before a grant.
  document.addEventListener("pause", () => fail(interrupted), { signal });
  const [track] = stream.getVideoTracks();
  const facing = track?.getSettings().facingMode;
  if (!track || stream.getTracks().length !== 1 || ((strict || facing) && facing !== lens)) return fail(unavailable);
  const lost = () => fail(interrupted);
  // Some devices grant a live but initially muted track. Wait for data
  // under the startup watchdog and never analyze muted frames.
  if (track.readyState !== "live") return lost();
  track.addEventListener("ended", lost, { signal });
  track.addEventListener("mute", lost, { signal });
  stream.addEventListener("inactive", lost, { signal });

  // The source stays detached. Both previews and measurements use the full, unmirrored frame.
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fail(unavailable);
  let width = 0;
  let height = 0;
  let lastFrame = -Infinity;
  let lastTime = -1;
  let callback: number | undefined;
  let watchdog = window.setTimeout(lost, 5000);
  signal.addEventListener("abort", () => {
    window.clearTimeout(watchdog);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.pause();
    video.srcObject = null;
    canvas.width = canvas.height = 0;
  }, { once: true });

  function geometryChanged() {
    return width > 0 && (video.videoWidth !== width || video.videoHeight !== height);
  }
  const sample = (now: number) => {
    if (signal.aborted || track.muted || now - lastFrame < intervalMs) return;
    if (geometryChanged()) return fail(resized);
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return;
    try {
      if (!width) {
        width = video.videoWidth;
        height = video.videoHeight;
        const scale = Math.min(1, maxWidth / width, maxHeight / height);
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
      }
      const { width: frameWidth, height: frameHeight } = canvas;
      context.drawImage(video, 0, 0, frameWidth, frameHeight);
      const result = analyze(context.getImageData(0, 0, frameWidth, frameHeight));
      lastFrame = now;
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(lost, 1000);
      publish(result);
    } catch {
      lost();
    }
  };

  video.addEventListener("resize", () => { if (geometryChanged()) fail(resized); }, { signal });
  for (const event of ["error", "stalled", "ended", "pause"]) video.addEventListener(event, lost, { signal });
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  if (signal.aborted) return;
  // Some engines expose frame callbacks but don't composite detached
  // video. Poll only while waiting for the first callback in those engines.
  const callbacks = typeof video.requestVideoFrameCallback === "function";
  if (callbacks) lastTime = video.currentTime;
  const interval = window.setInterval(() => {
    if (video.currentTime === lastTime) return;
    lastTime = video.currentTime;
    sample(performance.now());
  }, intervalMs);
  signal.addEventListener("abort", () => window.clearInterval(interval), { once: true });
  if (callbacks) {
    const frame = (now: number) => {
      window.clearInterval(interval);
      sample(now);
      if (!signal.aborted) callback = video.requestVideoFrameCallback(frame);
    };
    callback = video.requestVideoFrameCallback(frame);
  }
}

/** Only start() requests permission. Hiding or leaving never resumes capture. */
export function useCameraFrames<T>(options: Options<T>) {
  const [camera, setCamera] = useState<Camera<T>>(off);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const stop = useCallback(() => {
    active.current?.abort();
    active.current = null;
    if (mounted.current) setCamera(off);
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stop();
    };
  }, [stop]);

  const start = useCallback(() => {
    if (!mounted.current || active.current || document.hidden) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setCamera({ ...off, state: "starting" });
    const fail = (error: string) => {
      if (signal.aborted) return;
      controller.abort();
      active.current = null;
      setCamera({ state: "error", error, frame: null });
    };
    const rotate = () => fail(options.resized);
    window.screen.orientation?.addEventListener("change", rotate, { signal });
    window.addEventListener("orientationchange", rotate, { signal });
    document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); }, { signal });
    window.addEventListener("pagehide", stop, { signal });
    void observe(options, signal, frame => {
      setCamera({ state: "live", frame, error: null });
    }, fail).catch(() => fail(options.unavailable));
  }, [options, stop]);

  return { ...camera, start, stop };
}
