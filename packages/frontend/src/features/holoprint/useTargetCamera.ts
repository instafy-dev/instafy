import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { detectTarget, type Target } from "./trackingTarget";

type Camera = {
  state: "off" | "starting" | "live" | "error";
  error: string | null;
  target: (Target & { frameWidth: number; frameHeight: number }) | null;
};

const off: Camera = { state: "off", error: null, target: null };
const frameInterval = 50;
const unavailable = "Couldn’t open the front camera. Check camera access and try again.";
const interrupted = "The camera stopped. Restart tracking and calibrate again.";
const resized = "The camera view changed. Restart tracking and calibrate again.";

// Desktop webcams often have no facingMode. Require a confirmed front lens
// on mobile and multi-touch devices, including tablets in desktop mode.
function requireFrontLens() {
  const hints = (navigator as Navigator & { userAgentData?: { mobile?: boolean; platform?: string } }).userAgentData;
  return hints?.mobile || navigator.maxTouchPoints > 1 ||
    /Android|iPhone|iPad|iPod|Mobile/i.test([navigator.userAgent, hints?.platform].join(" "));
}

async function observe(
  signal: AbortSignal,
  publish: (target: Camera["target"]) => void,
  fail: (message: string) => void,
) {
  const strict = requireFrontLens();
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia || (strict && !devices.getSupportedConstraints().facingMode)) return fail(unavailable);
  const prompt = window.setTimeout(() => fail("Camera access timed out. Try again."), 30_000);
  signal.addEventListener("abort", () => window.clearTimeout(prompt), { once: true });
  const stream = await devices.getUserMedia({
    audio: false,
    video: {
      facingMode: strict ? { exact: "user" } : { ideal: "user" },
      width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 20 },
    },
  });
  window.clearTimeout(prompt);
  // A system permission prompt can resolve after stop, timeout or unmount.
  const release = () => stream.getTracks().forEach(track => track.stop());
  if (signal.aborted) return release();
  signal.addEventListener("abort", release, { once: true });

  const [track] = stream.getVideoTracks();
  const facing = track?.getSettings().facingMode;
  if (!track || ((strict || facing) && facing !== "user")) return fail(unavailable);
  const lost = () => fail(interrupted);
  if (track.readyState !== "live" || track.muted) return lost();
  track.addEventListener("ended", lost, { signal });
  track.addEventListener("mute", lost, { signal });
  stream.addEventListener("inactive", lost, { signal });

  // Both elements stay detached. The detector sees the raw, unmirrored image.
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fail(unavailable);
  let width = 0;
  let height = 0;
  let lastFrame = -Infinity;
  let lastTime = -1;
  let callback: number | undefined;
  let interval: number | undefined;
  let watchdog = window.setTimeout(lost, 5000);
  signal.addEventListener("abort", () => {
    window.clearTimeout(watchdog);
    window.clearInterval(interval);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    video.pause();
    video.srcObject = null;
    canvas.width = canvas.height = 0;
  }, { once: true });

  function geometryChanged() {
    return width > 0 && (video.videoWidth !== width || video.videoHeight !== height);
  }
  const sample = (now: number) => {
    if (signal.aborted || now - lastFrame < frameInterval) return;
    if (geometryChanged()) return fail(resized);
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return;
    try {
      if (!width) {
        width = video.videoWidth;
        height = video.videoHeight;
        const scale = Math.min(1, 640 / width, 480 / height);
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
      }
      const { width: frameWidth, height: frameHeight } = canvas;
      context.drawImage(video, 0, 0, frameWidth, frameHeight);
      const target = detectTarget(context.getImageData(0, 0, frameWidth, frameHeight));
      lastFrame = now;
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(lost, 1000);
      publish(target && { ...target, frameWidth, frameHeight });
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
  if (typeof video.requestVideoFrameCallback === "function") {
    const frame = (now: number) => {
      sample(now);
      if (!signal.aborted) callback = video.requestVideoFrameCallback(frame);
    };
    callback = video.requestVideoFrameCallback(frame);
  } else {
    interval = window.setInterval(() => {
      if (video.currentTime === lastTime) return;
      lastTime = video.currentTime;
      sample(performance.now());
    }, frameInterval);
  }
}

/** Only start() requests permission. Hiding or leaving never resumes capture. */
export function useTargetCamera() {
  const [camera, setCamera] = useState(off);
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
      setCamera({ state: "error", error, target: null });
    };
    const rotate = () => fail(resized);
    window.screen.orientation?.addEventListener("change", rotate, { signal });
    window.addEventListener("orientationchange", rotate, { signal });
    document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); }, { signal });
    window.addEventListener("pagehide", stop, { signal });
    void observe(signal, target => {
      setCamera({ state: "live", target, error: null });
    }, fail).catch(() => fail(unavailable));
  }, [stop]);

  return { ...camera, start, stop };
}
