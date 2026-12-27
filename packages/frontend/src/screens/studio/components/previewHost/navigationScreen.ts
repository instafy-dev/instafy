import { isAppForeground, subscribeForeground } from "../../../../mobile/appForeground";
// Only the trusted Studio document talks to the iOS shell. The broker owns
// eligibility. Multiple visible panes share one expiring native request.
type ScreenBridge = { postMessage: (command: "hold" | "release") => void };
type IOSWindow = Window & { webkit?: { messageHandlers?: { instafyNavigationScreen?: ScreenBridge } } };

let users = 0;
let stop: (() => void) | undefined;

// A reloaded Studio document has no active watches. A terminated WebView
// may not have had a chance to release its last native hold. The native
// bridge ignores releases for idle timers it does not own.
if (typeof window !== "undefined" && window === window.top) {
  try { (window as IOSWindow).webkit?.messageHandlers?.instafyNavigationScreen?.postMessage("release"); }
  catch { /* Older shells can rely on the native timeout. */ }
}

function whileVisible(hold: () => void, release: () => void) {
  const sync = () => isAppForeground() ? hold() : release();
  const unsubscribe = subscribeForeground(sync);
  sync();
  return () => { unsubscribe(); release(); };
}

function start(bridge: ScreenBridge) {
  let timer: number | undefined;
  const send = (command: "hold" | "release") => {
    try { bridge.postMessage(command); } catch { /* Navigation still works without the idle timer. */ }
  };
  function release() {
    if (timer === undefined) return;
    window.clearInterval(timer);
    timer = undefined;
    send("release");
  }
  function sync() {
    if (timer !== undefined) return;
    send("hold");
    // A vanished or reloaded WebView cannot renew the 60 s native timeout.
    timer = window.setInterval(() => send("hold"), 20_000);
  }
  return whileVisible(sync, release);
}

// A cross-origin preview cannot ordinarily request a browser screen lock.
// Keep it in the visible Studio document with the same lifetime as the feature.
export function holdBrowserScreen() {
  if (!navigator.wakeLock?.request) return;
  let sentinel: WakeLockSentinel | undefined;
  let generation = 0;
  let active = false;
  function release() {
    active = false;
    ++generation;
    void sentinel?.release().catch(() => undefined);
    sentinel = undefined;
  }
  async function sync() {
    if (active) return;
    active = true;
    const request = ++generation;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (request === generation) sentinel = lock;
      else await lock.release();
    } catch { /* The browser or power policy can decline a screen lock. */ }
  }
  return whileVisible(sync, release);
}

export function createNavigationScreenRequest() {
  let active = false;
  return (next: boolean) => {
    if (active === next) return;
    active = next;
    if (active) {
      if (++users !== 1) return;
      const bridge = (window as IOSWindow).webkit?.messageHandlers?.instafyNavigationScreen;
      stop = bridge ? start(bridge) : holdBrowserScreen();
    } else if (--users === 0) {
      stop?.();
      stop = undefined;
    }
  };
}
