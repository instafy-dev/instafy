import { Capacitor } from "@capacitor/core";
import { useLayoutEffect, useState } from "react";
import { isNativeKeyboardViewportOpen } from "../utils/keyboardViewport";
import { resolveStudioViewportHeightPx, shouldResetStudioDocumentScroll } from "./studioViewport";

/**
 * How long a `keyboardWillShow` height (or a `keyboardWillHide`) stands in for
 * geometry. The iPhone app's keyboard plugin (`resize: "native"`) shrinks the
 * web view only after the keyboard's own animation and another 0.2 s, and grows
 * it back 10 ms after the keyboard starts to close, so the web view catches up
 * well within this; after it, measured geometry decides alone, even if the web
 * view never resized.
 */
export const NATIVE_KEYBOARD_LEAD_MS = 1200;

function hasFocusedTextEditor(): boolean {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active instanceof HTMLInputElement) {
    return !active.disabled && !active.readOnly &&
      ["text", "search", "email", "url", "tel", "password", "number"].includes(active.type);
  }
  if (active instanceof HTMLTextAreaElement) return !active.disabled && !active.readOnly;
  return active instanceof HTMLElement && active.isContentEditable;
}

function runsInIosApp(): boolean {
  try {
    return Capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
}

/** One Studio viewport subscription; observing a keyboard never focuses, blurs, or remounts an editor. */
export function useStudioViewportState({ trackKeyboard }: { trackKeyboard: boolean }) {
  const [state, setState] = useState<{ viewportHeightPx: number | null; keyboardOpen: boolean }>({
    viewportHeightPx: null, keyboardOpen: false,
  });

  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    let frameId: number | null = null;
    let keyboardOpen = false;
    const closedHeights = new Map<string, number>();
    const awaitingRestoration = new Set<string>();
    const viewport = window.visualViewport;
    // The height the iPhone keyboard announced as it started to open, until
    // the web view's own resize, which the plugin delays, has caught up.
    let announcedKeyboard: { height: number; at: number } | null = null;
    // The web view's height when the open iPhone keyboard was first announced,
    // before the plugin shrank it: the plugin gives exactly that back.
    let keyboardOpenedOver: { key: string; innerHeight: number } | null = null;
    // A closing iPhone keyboard, from keyboardWillHide until the plugin gives
    // the web view its height back 10 ms later, while the keyboard still
    // covers the bottom of the screen.
    let announcedClosing: { at: number; key: string; shrunkHeight: number; restoredHeight: number } | null = null;
    let announcedKeyboardExpiry: ReturnType<typeof setTimeout> | null = null;
    // Never infer orientation from innerHeight: Android IME resize can make a
    // portrait viewport wider than it is tall. Width changes also isolate
    // split-screen/window resizing from a previous keyboard baseline.
    const viewportKey = () => {
      const orientation = window.screen.orientation;
      return `${Math.round(window.innerWidth)}:${orientation?.type ?? ""}:${orientation?.angle ?? ""}`;
    };

    const applyViewport = () => {
      frameId = null;
      // Preserve Studio's existing WKWebView page-pan correction. The document
      // is overflow-locked; the transcript/drawers own their own scroll positions.
      if (shouldResetStudioDocumentScroll(window.scrollX, window.scrollY)) window.scrollTo(0, 0);
      let height = viewport?.height ?? window.innerHeight;
      if (!trackKeyboard) keyboardOpen = false;
      else {
        const offsetTop = Number.isFinite(viewport?.offsetTop) ? Math.max(0, viewport!.offsetTop) : 0;
        const scale = viewport?.scale ?? 1;
        const valid = Number.isFinite(height) && height > 0 && Number.isFinite(window.innerHeight) && window.innerHeight > 0;
        // Pinch zoom can shrink the visible rectangle with no keyboard. Do not
        // change a closed baseline from zoomed geometry or mistake it for IME.
        if (!valid || !Number.isFinite(scale) || Math.abs(scale - 1) > 0.01) keyboardOpen = false;
        else {
          const key = viewportKey();
          const closedBaseline = closedHeights.get(key);
          const measuredBottom = height + offsetTop;
          let closing: { restoredHeight: number } | null = null;
          if (
            announcedKeyboard !== null && closedBaseline !== undefined &&
            Date.now() - announcedKeyboard.at < NATIVE_KEYBOARD_LEAD_MS
          ) {
            // Take the room the keyboard is about to cover now, not when the
            // web view shrinks. A keyboard that grows moves the Studio at once;
            // one that shrinks waits for the web view, so nothing is cut off.
            const announcedHeight = closedBaseline - offsetTop - announcedKeyboard.height;
            if (announcedHeight > 0 && announcedHeight < height) height = announcedHeight;
          } else if (announcedClosing !== null) {
            if (
              announcedClosing.key === key &&
              Date.now() - announcedClosing.at < NATIVE_KEYBOARD_LEAD_MS &&
              window.innerHeight <= announcedClosing.shrunkHeight + 1
            ) {
              // A closing keyboard gives all its room back at once. Waiting
              // for the web view left the composer floating over an empty
              // strip as the keyboard slid away; now it is already resting at
              // the bottom, behind the keyboard, when the plugin restores the
              // web view a few milliseconds later, to the height it had before.
              closing = announcedClosing;
              if (closing.restoredHeight - offsetTop > height) height = closing.restoredHeight - offsetTop;
            } else {
              // The web view has its height back (or never will): measured
              // geometry decides alone again.
              announcedClosing = null;
            }
          }
          if (closing !== null) {
            // The keyboard is going, whoever still holds focus, and the web view
            // returns to exactly this height: that is the closed baseline,
            // whatever was learned while the keyboard was open.
            keyboardOpen = false;
            awaitingRestoration.delete(key);
            closedHeights.set(key, closing.restoredHeight);
          } else if (measuredBottom > window.innerHeight + 1) {
            // WebKit can report the visual viewport reaching a keyboard-height
            // below the layout viewport for one frame as the web view grows.
            // That rectangle does not exist; a baseline learned from it would
            // make every later keyboard look smaller than it is.
          } else {
            const visibleHeight = Math.max(window.innerHeight, height + offsetTop);
            const closedHeight = closedBaseline ?? visibleHeight;
            const focused = hasFocusedTextEditor();
            const occluded = isNativeKeyboardViewportOpen({
              closedViewportHeight: closedHeight,
              layoutViewportHeight: window.innerHeight,
              visualViewportHeight: height,
              visualViewportOffsetTop: offsetTop,
            });
            // Blur can precede the keyboard's closing animation. Keep the existing
            // state until geometry restores, but never open based on shrink alone.
            keyboardOpen = occluded && (focused || keyboardOpen);
            if (focused) awaitingRestoration.add(key);
            // IME animation arrives in many individually small resize steps.
            // Freeze the pre-focus baseline throughout shrinking/closing; lowering
            // it on each sub-threshold frame would hide the total keyboard change.
            closedHeights.set(key, awaitingRestoration.has(key)
              ? Math.max(closedHeight, visibleHeight) : visibleHeight);
            if (!focused && height + offsetTop >= closedHeight - 1) awaitingRestoration.delete(key);
          }
        }
      }
      const viewportHeightPx = resolveStudioViewportHeightPx(height);
      setState(previous => previous.viewportHeightPx === viewportHeightPx && previous.keyboardOpen === keyboardOpen
        ? previous : { viewportHeightPx, keyboardOpen });
    };
    const schedule = () => {
      if (frameId !== null) return;
      frameId = typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(applyViewport) : (applyViewport(), null);
    };
    const clearAnnouncedKeyboardExpiry = () => {
      if (announcedKeyboardExpiry !== null) clearTimeout(announcedKeyboardExpiry);
      announcedKeyboardExpiry = null;
    };
    const expireAnnouncementLater = () => {
      clearAnnouncedKeyboardExpiry();
      announcedKeyboardExpiry = setTimeout(() => {
        announcedKeyboardExpiry = null;
        schedule();
      }, NATIVE_KEYBOARD_LEAD_MS);
    };
    // Apply inside the event, not on the next animation frame: WebKit holds
    // frames back while the keyboard animates, which cost about a quarter of
    // a second on an iPhone 17 Pro simulator. Inside the event, the composer
    // is in its new place on the first frame the keyboard draws.
    const applyNow = () => {
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frameId);
      applyViewport();
    };
    // @capacitor/keyboard sends these as window events from the iPhone app,
    // `keyboardWillShow` with the keyboard's height, as the keyboard starts to move.
    const onKeyboardWillShow = (event: Event) => {
      const height = Number((event as Event & { keyboardHeight?: unknown }).keyboardHeight);
      announcedKeyboard = Number.isFinite(height) && height > 0 ? { height, at: Date.now() } : null;
      announcedClosing = null;
      // A keyboard that changes height while open keeps the height the web
      // view had before the first one; a zero-height bar takes nothing.
      const key = viewportKey();
      if (announcedKeyboard === null) keyboardOpenedOver = null;
      else if (keyboardOpenedOver?.key !== key) keyboardOpenedOver = { key, innerHeight: window.innerHeight };
      clearAnnouncedKeyboardExpiry();
      if (announcedKeyboard !== null) expireAnnouncementLater();
      applyNow();
    };
    const onKeyboardWillHide = () => {
      // Only a keyboard seen opening over this same viewport, whose web view
      // the plugin has since shrunk, has a known height to give back; without
      // one, measured geometry follows the web view as before.
      const key = viewportKey();
      const openedOver = keyboardOpenedOver;
      keyboardOpenedOver = null;
      announcedKeyboard = null;
      announcedClosing = openedOver !== null && openedOver.key === key && window.innerHeight < openedOver.innerHeight - 1
        ? { at: Date.now(), key, shrunkHeight: window.innerHeight, restoredHeight: openedOver.innerHeight }
        : null;
      clearAnnouncedKeyboardExpiry();
      if (announcedClosing !== null) expireAnnouncementLater();
      applyNow();
    };
    const followsAnnouncedKeyboard = trackKeyboard && runsInIosApp();
    schedule();
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    window.addEventListener("focusin", schedule);
    window.addEventListener("focusout", schedule);
    window.addEventListener("scroll", schedule, { passive: true });
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    if (followsAnnouncedKeyboard) {
      window.addEventListener("keyboardWillShow", onKeyboardWillShow);
      window.addEventListener("keyboardWillHide", onKeyboardWillHide);
    }
    return () => {
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      window.removeEventListener("focusin", schedule);
      window.removeEventListener("focusout", schedule);
      window.removeEventListener("scroll", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("keyboardWillShow", onKeyboardWillShow);
      window.removeEventListener("keyboardWillHide", onKeyboardWillHide);
      clearAnnouncedKeyboardExpiry();
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frameId);
    };
  }, [trackKeyboard]);

  return { viewportHeightPx: state.viewportHeightPx, keyboardOpen: trackKeyboard && state.keyboardOpen };
}
