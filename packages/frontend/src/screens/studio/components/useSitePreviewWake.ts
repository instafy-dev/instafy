import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

/** Card, pane and wake state share only within one project. */
export type SitePreviewKey = string & { readonly sitePreview: unique symbol };

export function sitePreviewKey(projectId: string | null, previewId: string): SitePreviewKey {
  return JSON.stringify([projectId, previewId]) as SitePreviewKey;
}

// A stopped preview can be started from its pane and its card at the same
// time. Share only the busy state. The initiating view owns the request.
const active = new Map<SitePreviewKey, AbortController>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify() {
  for (const listener of listeners) listener();
}

export function useSitePreviewWake(projectId: string | null, previewId: string) {
  const key = sitePreviewKey(projectId, previewId);
  const pending = useCallback(() => active.has(key), [key]);
  const waking = useSyncExternalStore(subscribe, pending, () => false);
  const own = useRef<AbortController | null>(null);
  const begin = useCallback(() => {
    if (active.has(key)) return null;
    const controller = new AbortController();
    own.current = controller;
    active.set(key, controller);
    notify();
    return controller;
  }, [key]);
  const finish = useCallback((controller: AbortController) => {
    if (active.get(key) !== controller) return;
    active.delete(key);
    own.current = null;
    notify();
  }, [key]);
  useEffect(() => () => {
    const controller = own.current;
    if (controller) {
      controller.abort();
      finish(controller);
    }
  }, [finish]);
  return { key, waking, pending, begin, finish };
}
