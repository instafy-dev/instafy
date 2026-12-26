import { isAppForeground, subscribeForeground } from "../../../../mobile/appForeground";
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * How long after focus moved into the frame an ask still counts as that click, in a browser without
 * `navigator.userActivation` (the same few seconds browsers give a click's activation).
 */
export const FRAME_GESTURE_MS = 5_000;

type ActivationNavigator = { userActivation?: { isActive: boolean } };

/**
 * The person just used this frame: it has the focus (a click or a key press inside a frame moves focus to it), and
 * the browser saw a click or key press in the last few seconds. A click inside a cross-origin frame activates the
 * pages that embed it too, so Studio can tell, without reading the page, that a real person just clicked in it; a
 * page's script posting on its own, or a click that landed in Studio itself, does not count.
 */
export function frameHasUserGesture({ frame, doc, nav, focusEnteredAt, now }: {
  frame: HTMLIFrameElement | null;
  doc: Document;
  nav: ActivationNavigator;
  /** When focus last moved into the frame (for browsers without `userActivation`), or null. */
  focusEnteredAt: number | null;
  now: number;
}): boolean {
  if (!frame || doc.activeElement !== frame) return false;
  if (nav.userActivation) return nav.userActivation.isActive;
  return focusEnteredAt !== null && now - focusEnteredAt < FRAME_GESTURE_MS;
}

/** WebKit can clear activation between focus entering the frame and delivery
 * of the resulting postMessage. Bridge just that handoff, for layout only. */
const NAVIGATION_HANDOFF_MS = 1_000;

export function useFrameGesture(frame: RefObject<HTMLIFrameElement | null>, visible: boolean, documentKey: string) {
  const focusEnteredAt = useRef<number | null>(null);
  const navigationTap = useRef<{ frame: HTMLIFrameElement; at: number } | null>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    let timer: number | undefined;
    const clear = () => {
      window.clearTimeout(timer);
      focusEnteredAt.current = null;
      navigationTap.current = null;
    };
    // Focus moving into a frame blurs this window; the frame is the active element right after.
    const onBlur = () => {
      clear();
      if (!isAppForeground()) return;
      const target = frame.current;
      navigationTap.current = target && document.activeElement === target
        && (navigator as ActivationNavigator).userActivation?.isActive
        ? { frame: target, at: performance.now() } : null;
      timer = window.setTimeout(() => {
        if (frame.current && document.activeElement === frame.current) focusEnteredAt.current = Date.now();
      }, 0);
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", clear);
    const unsubscribe = subscribeForeground(clear);
    return () => {
      clear();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", clear);
      unsubscribe();
    };
  }, [frame, visible, documentKey]);
  const userGesture = useCallback(() => isAppForeground() && frameHasUserGesture({
    frame: frame.current,
    doc: document,
    nav: navigator as ActivationNavigator,
    focusEnteredAt: focusEnteredAt.current,
    now: Date.now(),
  }), [frame]);
  const navigationGesture = useCallback(() => {
    const tap = navigationTap.current;
    navigationTap.current = null;
    if (!isAppForeground()) return false;
    return userGesture() || (tap !== null && tap.frame === frame.current && document.activeElement === tap.frame
      && performance.now() - tap.at < NAVIGATION_HANDOFF_MS);
  }, [frame, userGesture]);
  return { userGesture, navigationGesture };
}
