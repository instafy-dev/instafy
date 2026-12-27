import { Capacitor } from "@capacitor/core";
import { useEffect, useState, useSyncExternalStore } from "react";

// A native WebView can stay DOM-visible while the app is backgrounded.
// Deliver stops synchronously, including to pending GPS and network callbacks.
const listeners = new Set<(event?: Event) => void>();
let away = false;
let nativeActive = !Capacitor.isNativePlatform();
let stopNative: (() => void) | undefined;

export function isAppForeground() {
  return nativeActive && !away && (typeof document === "undefined" || (!document.hidden && document.visibilityState !== "hidden"));
}

function notify(event?: Event) {
  if (event?.type === "pagehide") away = true;
  if (event?.type === "pageshow") away = false;
  for (const listener of [...listeners]) listener(event);
}

function listenNative() {
  let disposed = false;
  let received = false;
  const handle = import("@capacitor/app").then(async ({ App }) => {
    if (disposed) return;
    const subscription = await App.addListener("appStateChange", ({ isActive }) => {
      if (disposed) return;
      received = true;
      nativeActive = isActive;
      notify();
    });
    // The initial read can finish after a more recent state event.
    if (!disposed) void App.getState().then(({ isActive }) => {
      if (disposed || received) return;
      nativeActive = isActive;
      notify();
    }).catch(() => undefined);
    return subscription;
  }).catch(() => undefined);
  return () => {
    disposed = true;
    nativeActive = false;
    void handle.then(listener => listener?.remove()).catch(() => undefined);
  };
}

export function subscribeForeground(listener: (event?: Event) => void) {
  if (!listeners.size) {
    document.addEventListener("visibilitychange", notify);
    window.addEventListener("pagehide", notify);
    window.addEventListener("pageshow", notify);
    if (Capacitor.isNativePlatform()) stopNative = listenNative();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    document.removeEventListener("visibilitychange", notify);
    window.removeEventListener("pagehide", notify);
    window.removeEventListener("pageshow", notify);
    stopNative?.();
    away = false;
  };
}

export function useAppForeground() {
  const [visible, setVisible] = useState(isAppForeground);
  useEffect(() => {
    const sync = () => setVisible(isAppForeground());
    sync();
    return subscribeForeground(sync);
  }, []);
  return visible;
}

// A hidden browser tab retains its transport. A backgrounded native app must
// release the driver, even when the WebView still reports a visible document.
export function useNativeAppActive() {
  return useSyncExternalStore(subscribeForeground, () => nativeActive, () => false);
}
