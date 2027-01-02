import { Capacitor } from "@capacitor/core";
import { createContext, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isNativeKeyboardViewportOpen } from "../utils/keyboardViewport";
import { resolveStudioViewportHeightPx, shouldResetStudioDocumentScroll } from "./studioViewport";

export const KeyboardTurnContext = createContext(false);

// Capacitor delays shrinking the web view until 200 ms after the opening
// animation. Fall back to measured geometry if the expected resize never comes.
export const NATIVE_KEYBOARD_LEAD_MS = 1200;

type NativeKeyboard = { key: string; fullHeight: number } & (
  | { keyboardHeight: number }
  | { closingAtHeight: number }
);

// Android's IME can make a portrait viewport wider than it is tall.
// Use width and screen orientation to distinguish windows and rotations.
function viewportKey(): string {
  const orientation = window.screen.orientation;
  return `${Math.round(window.innerWidth)}:${orientation?.type ?? ""}:${orientation?.angle ?? ""}`;
}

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

// Cross-origin sites expose focus on the iframe, never the field inside it.
// The pane marks only the visible page. Keyboard-sized occlusion is still required.
function hasFocusedPreview(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLIFrameElement && active.dataset.siteKeyboard === "true" &&
    !!active.closest("[data-preview-compact]") && !active.closest("[hidden], [inert]");
}

function runsInIosApp(): boolean {
  try {
    return Capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
}

function alignTurn(element: Element | null | undefined, name: string, startedAt: number) {
  const turn = element?.getAnimations().find(animation =>
    "animationName" in animation && animation.animationName === name);
  if (turn && (turn.startTime === null || Number(turn.startTime) > startedAt)) turn.startTime = startedAt;
}

/** One Studio viewport subscription; observing a keyboard never focuses, blurs, or remounts an editor. */
export function useStudioViewportState({
  trackKeyboard,
  trackPreviewKeyboard = trackKeyboard,
}: { trackKeyboard: boolean; trackPreviewKeyboard?: boolean }) {
  const [dismissStartPx, setDismissStartPx] = useState<number>();
  const [waitingForDismissResize, setWaitingForDismissResize] = useState(false);
  const [keyboardMotion, setKeyboardMotion] = useState<"opening" | "closing">();
  const [state, setState] = useState<{ viewportHeightPx: number | null; rotating?: boolean; rotationStartPx?: number; keyboardOpen: boolean; previewKeyboardOpen: boolean }>({
    viewportHeightPx: null, keyboardOpen: false, previewKeyboardOpen: false,
  });

  // The short keyboard hides the header. Its animation may only exist
  // on the next resize, after the chat has spent several frames wrapping.
  const turnStartedAt = useRef(0);
  useLayoutEffect(() => {
    if (!state.rotationStartPx || state.rotating) return;
    const layout = document.activeElement?.closest('.studio-context-layout[data-rotating="return"]');
    alignTurn(layout?.querySelector(".studio-context-workspace > header"), "studio-return-header", turnStartedAt.current);
  }, [state.rotationStartPx, state.rotating, state.viewportHeightPx]);

  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    let frameId: number | null = null;
    let keyboardOpen = false;
    const closedHeights = new Map<string, number>();
    const awaitingRestoration = new Set<string>();
    const viewport = window.visualViewport;
    const keyboardViewports = new Map<number, number>();
    let turnFromWidth: number | null = null;
    let pendingLandscapeWidth: number | null = null;
    let hidePending = false;
    let chatKeyboard = false;
    let keyboard: NativeKeyboard | null = null;
    let leadTimer: ReturnType<typeof setTimeout> | null = null;
    let dismissed: { frame: Element; width: number; height: number } | null = null;
    let rotation: { width: number; height: number; stale?: number } | null = null;

    const applyViewport = () => {
      frameId = null;
      // Preserve Studio's existing WKWebView page-pan correction. The document
      // is overflow-locked; the transcript/drawers own their own scroll positions.
      if (shouldResetStudioDocumentScroll(window.scrollX, window.scrollY)) window.scrollTo(0, 0);
      let height = viewport?.height ?? window.innerHeight;
      const previewFocused = trackPreviewKeyboard && hasFocusedPreview();
      const { innerWidth, innerHeight } = window;
      const stable = viewport?.scale === 1 && viewport.offsetTop === 0 && viewport.offsetLeft === 0 &&
        Number.isFinite(height) && height > 0 && !keyboard;
      if (!stable) {
        dismissed = null;
        rotation = null;
      }
      let previewKeyboardOpen = false;
      if (!trackKeyboard && !trackPreviewKeyboard) keyboardOpen = false;
      else {
        const offsetTop = Number.isFinite(viewport?.offsetTop) ? Math.max(0, viewport!.offsetTop) : 0;
        const scale = viewport?.scale ?? 1;
        const valid = Number.isFinite(height) && height > 0 && Number.isFinite(window.innerHeight) && window.innerHeight > 0;
        // WebKit can leave the old scale after dismissal. Trust a new iOS
        // announcement only at full size, never a zoomed-in visible rectangle.
        const announcedAtFullSize = leadTimer !== null && keyboard && ("keyboardHeight" in keyboard || chatKeyboard) &&
          viewport?.width === innerWidth && height === innerHeight && offsetTop === 0 && viewport.offsetLeft === 0;
        if (!valid || !Number.isFinite(scale) || (Math.abs(scale - 1) > 0.01 && !announcedAtFullSize)) keyboardOpen = false;
        else {
          const key = viewportKey();
          // A full landscape frame can precede UIKit's keyboard hint. Until it
          // arrives, use the normal expiring estimate for the open chat keyboard.
          if (chatKeyboard && keyboardOpen && !hidePending && keyboard?.fullHeight === innerWidth &&
            innerWidth > innerHeight && keyboardViewports.has(innerHeight) && hasFocusedTextEditor()) {
            const target = keyboardViewports.get(innerWidth) ?? innerHeight / 2;
            announce({ key, fullHeight: innerHeight, keyboardHeight: innerHeight - target });
            return;
          }
          if (keyboard?.key !== key) keyboard = null;
          // During dismissal WebKit can echo an intermediate height even
          // after restoring the full chat. Ignore that echo until did-hide.
          if (keyboard && "closingAtHeight" in keyboard &&
            (innerHeight < keyboard.closingAtHeight - 1 ||
              innerHeight > (chatKeyboard && hidePending ? keyboard.fullHeight : keyboard.closingAtHeight) + 1)) {
            keyboard = null;
          }

          // WebKit can pan a full-height visual viewport down by the keyboard
          // height on dismissal. Only the layout viewport sets the baseline.
          const visibleHeight = window.innerHeight;
          const prediction = leadTimer !== null ? keyboard : null;
          // The first measured landscape frame may already exclude the keyboard.
          const closedHeight = pendingLandscapeWidth === innerWidth
            ? Math.min(window.screen.width, window.screen.height) || visibleHeight
            : prediction?.fullHeight ?? closedHeights.get(key) ?? visibleHeight;
          if (prediction && "keyboardHeight" in prediction) {
            const target = closedHeight - offsetTop - prediction.keyboardHeight;
            if (target > 0) height = Math.min(height, target);
            // did-hide can arrive after the width changes, too late to remember this size.
            if (target === innerHeight) keyboardViewports.set(innerWidth, target);
          } else if (prediction) {
            // Give the composer its room back before the descending keyboard
            // uncovers it.
            height = Math.max(height, closedHeight - offsetTop);
          }
          const editorFocused = trackKeyboard && hasFocusedTextEditor();
          const focused = previewFocused || editorFocused;
          let occluded = isNativeKeyboardViewportOpen({
            closedViewportHeight: closedHeight,
            layoutViewportHeight: window.innerHeight,
            visualViewportHeight: height,
            visualViewportOffsetTop: offsetTop,
          });
          // After Done, Safari can rotate the layout before the visual viewport,
          // then leave the latter at a keyboard-sized height. Require the exact
          // dismissed landscape measurement in the same frame during that gap.
          if (dismissed && previewFocused && dismissed.frame === document.activeElement &&
            viewport?.width === dismissed.width && height === dismissed.height &&
            viewport.width > innerWidth && innerHeight > innerWidth && navigator.userActivation?.isActive === false) {
            rotation = { width: innerWidth, height: innerHeight };
          }
          if (rotation && viewport) {
            // Once widths agree, ignore only this stale reading, even if the
            // user switches to Chat. A new measurement belongs to portrait.
            const changed = rotation.stale === undefined
              ? navigator.userActivation?.isActive
              : viewport.width !== innerWidth || rotation.stale !== height;
            if (changed || editorFocused || rotation.width !== innerWidth || rotation.height !== innerHeight) {
              rotation = null;
            } else {
              if (viewport.width === innerWidth) rotation.stale = height;
              height = innerHeight;
              occluded = false;
            }
          }
          const frame = previewFocused && document.activeElement;
          const closing = keyboardOpen || (dismissed?.frame === frame && dismissed.width === innerWidth);
          dismissed = stable && !occluded && frame && closing && viewport?.width === innerWidth && innerWidth > innerHeight
            ? { frame, width: innerWidth, height } : null;

          // Blur can precede the keyboard's closing animation. Keep the existing
          // state until geometry restores, but never open based on shrink alone.
          keyboardOpen = occluded && (focused || keyboardOpen);
          previewKeyboardOpen = occluded && previewFocused;
          if (focused) awaitingRestoration.add(key);
          // IME animation arrives in many individually small resize steps.
          // Freeze the pre-focus baseline throughout shrinking/closing; lowering
          // it on each sub-threshold frame would hide the total keyboard change.
          closedHeights.set(key, awaitingRestoration.has(key)
            ? Math.max(closedHeight, visibleHeight) : visibleHeight);
          if (!focused && height + offsetTop >= closedHeight - 1) awaitingRestoration.delete(key);
        }
      }
      // WebKit can lay out the portrait page while UIKit still clips it to landscape.
      let rotating = followsAnnouncedKeyboard && !keyboard &&
        window.screen.orientation?.type.startsWith("landscape") && innerHeight > innerWidth;
      let open = keyboardOpen;
      // A stalled turn can outlast the normal announcement timeout. Keep the
      // dock hidden only until the wide web view shrinks or the editor leaves.
      if (pendingLandscapeWidth !== null) {
        const target = keyboardViewports.get(pendingLandscapeWidth);
        if (!hasFocusedTextEditor() || (innerWidth === pendingLandscapeWidth && innerHeight === target)) {
          pendingLandscapeWidth = null;
        } else if (!open && innerWidth === pendingLandscapeWidth) {
          height = target ?? height;
          open = true;
        }
      }
      // While WebKit still reports portrait, fit the keyboard immediately.
      // Rewrapping long history can block even the first transition frame.
      const fromWidth = turnFromWidth !== null && hasFocusedTextEditor() ? turnFromWidth : null;
      const widthChanged = innerWidth !== fromWidth;
      if (fromWidth !== null && (widthChanged || window.screen.orientation?.type.startsWith("portrait"))) {
        const target = widthChanged ? innerWidth : Math.max(window.screen.width, window.screen.height);
        const estimate = keyboardViewports.get(target);
        rotating = innerWidth > fromWidth || (!widthChanged && estimate !== undefined);
        // iOS can report just 13px or the full screen before it reannounces
        // the keyboard. Use the last open size or share the screen on first turn.
        if (!keyboard) {
          height = estimate ?? fromWidth / 2;
          open = true;
        }
      } else if (fromWidth !== null && !keyboard) {
        // A quick return can start while the wide web view is still full height.
        height = keyboardViewports.get(fromWidth) ?? height;
        open = true;
      }
      // Release once. A stale keyboard-sized resize must not pause the draft again.
      if (hidePending && (!keyboard || !("closingAtHeight" in keyboard) || innerHeight > keyboard.closingAtHeight + 1)) {
        setWaitingForDismissResize(false);
      }
      // Let 100dvh follow a desktop resize in the same frame. A pixel override
      // would leave the composer at the old bottom until React commits. For a
      // focused touch preview, commit height and compact chrome together so
      // an IME resize cannot briefly squash the frame and scroll its form.
      const measured = resolveStudioViewportHeightPx(height);
      const viewportHeightPx = !trackKeyboard && !previewFocused && measured === window.innerHeight ? null : measured;
      // WebKit can switch to portrait before the keyboard starts moving.
      const returning = fromWidth !== null && (innerWidth < fromWidth || window.screen.orientation?.type.startsWith("landscape"));
      const rotationStartPx = open && fromWidth !== null && (rotating || returning)
        ? keyboardViewports.get(fromWidth) : undefined;
      setState(previous => previous.rotating === rotating && previous.rotationStartPx === rotationStartPx &&
        previous.viewportHeightPx === viewportHeightPx &&
        previous.keyboardOpen === open && previous.previewKeyboardOpen === previewKeyboardOpen
        ? previous : { viewportHeightPx, rotating, rotationStartPx, keyboardOpen: open, previewKeyboardOpen });
    };
    const schedule = () => {
      if (frameId !== null) return;
      frameId = typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(applyViewport) : (applyViewport(), null);
    };
    const announce = (next: NativeKeyboard | null, direction?: "opening" | "closing") => {
      const motion = chatKeyboard && turnFromWidth === null ? direction : undefined;
      keyboard = next;
      if (leadTimer !== null) clearTimeout(leadTimer);
      leadTimer = next || motion || turnFromWidth !== null ? setTimeout(() => {
        turnFromWidth = null;
        leadTimer = null;
        setKeyboardMotion(undefined);
        // An open keyboard still needs its original height for dismissal.
        if (keyboard && "closingAtHeight" in keyboard) keyboard = null;
        schedule();
      }, NATIVE_KEYBOARD_LEAD_MS) : null;
      // WebKit can hold animation frames while the keyboard moves.
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frameId);
      const update = () => {
        if (motion === "closing") {
          setWaitingForDismissResize(!!next && "closingAtHeight" in next);
          setDismissStartPx(next && "closingAtHeight" in next ? next.closingAtHeight : keyboardViewports.get(window.innerWidth));
        }
        setKeyboardMotion(motion);
        applyViewport();
      };
      if (motion) flushSync(update);
      else update();
    };
    const keyboardHasShrunkView = () =>
      keyboardOpen && window.innerHeight < (closedHeights.get(viewportKey()) ?? 0) - 1;
    const onKeyboardRotation = (event: Event) => {
      const { width, height, keyboardOnLeft } = event as Event & { width: number; height: number; keyboardOnLeft?: boolean };
      if (width > height && height > 0) {
        // WebKit can still report portrait on the first wide paint.
        document.activeElement?.closest(".studio-context-layout")?.toggleAttribute("data-keyboard-left", !!keyboardOnLeft);
        keyboardViewports.set(width, height);
        if (chatKeyboard && hasFocusedTextEditor()) pendingLandscapeWidth = width;
        // A long chat may start rewrapping before the hide event arrives.
        if (turnFromWidth !== null) schedule();
        else if (width > window.innerWidth && !hidePending && keyboardHasShrunkView() && hasFocusedTextEditor()) {
          turnFromWidth = window.innerWidth;
          keyboardViewports.set(turnFromWidth, window.innerHeight);
          flushSync(() => announce(null));
        }
      }
    };
    const onKeyboardWillShow = (event: Event) => {
      const height = Number((event as Event & { keyboardHeight?: unknown }).keyboardHeight);
      if (!Number.isFinite(height) || height <= 0) {
        pendingLandscapeWidth = null;
        turnFromWidth = null;
        return announce(null);
      }
      const key = viewportKey();
      // If the opening event was missed, the web view is already shrunk.
      if (keyboardOpen && keyboard?.key !== key) return;
      // Preserve the first height across keyboard changes and interrupted hides.
      // During a turn WebKit can announce the new keyboard while the window
      // is still growing. Use the closed height for the returning orientation.
      const prior = turnFromWidth !== null && window.innerWidth < turnFromWidth ? closedHeights.get(key) : undefined;
      const fullHeight = keyboard?.key === key ? keyboard.fullHeight : prior ?? window.innerHeight;
      // Blur usually precedes will-hide, so remember who opened the keyboard.
      chatKeyboard = !!document.activeElement?.closest(".chat-composer-form");
      announce({ key, fullHeight, keyboardHeight: height }, "opening");
    };
    const onKeyboardSettled = (event: Event) => {
      // Capacitor queues will-hide. During rotation did-hide arrives first.
      // WebKit can swap widths before UIKit reports the new orientation.
      // Keep both keyboard heights intact instead of caching an intermediate frame.
      const { innerWidth, innerHeight, screen } = window;
      const portrait = Math.min(screen.width, screen.height);
      const landscape = Math.max(screen.width, screen.height);
      const earlyHide = event.type === "keyboardDidHide" && !hidePending;
      if (earlyHide && turnFromWidth === portrait) return; // The native landscape hint started this turn.
      const from = innerWidth === portrait && screen.orientation?.type.startsWith("landscape") ? landscape
        : innerWidth === landscape && screen.orientation?.type.startsWith("portrait") ? portrait : null;
      const swapped = from !== null && keyboardViewports.has(from) && hasFocusedTextEditor();
      // UIKit can turn back before Capacitor applies the announced wide height.
      const returningEarly = innerWidth === landscape && (keyboardOpen || pendingLandscapeWidth === landscape) &&
        keyboardViewports.has(landscape) && keyboardViewports.has(portrait) && hasFocusedTextEditor();
      const shrunk = keyboardHasShrunkView();
      if (earlyHide && (swapped || returningEarly || shrunk)) {
        if (!swapped && shrunk) keyboardViewports.set(innerWidth, innerHeight);
        turnFromWidth = swapped ? from : innerWidth;
        // Count the frame spent rewrapping the chat if the width changed first.
        turnStartedAt.current = Number((swapped ? document.timeline?.currentTime : null) ?? performance.now());
        flushSync(() => announce(null));
        const layout = document.activeElement?.closest(".studio-context-layout[data-rotating]");
        alignTurn(layout, "studio-keyboard-turn", turnStartedAt.current);
      } else if (event.type === "keyboardDidHide" || (keyboard && window.innerWidth !== turnFromWidth)) {
        // Keep the estimate until an opening at the new width or the timeout.
        turnFromWidth = null;
      }
      // A late did-hide must not cut short a new opening (and vice versa).
      const settled = event.type === "keyboardDidHide" ? "closing" : "opening";
      // Dismissing a software keyboard can leave the editor focused. Consume the tap once.
      if (settled === "opening") {
        document.activeElement?.removeAttribute("data-keyboard-tap");
        const root = document.documentElement;
        if (root.hasAttribute("data-iphone-keyboard")) root.dataset.iphoneKeyboard = "ready";
      }
      setKeyboardMotion(current => current === settled ? undefined : current);
      hidePending = false;
    };
    const onKeyboardWillHide = () => {
      if (turnFromWidth === null || turnFromWidth === pendingLandscapeWidth) pendingLandscapeWidth = null;
      const key = viewportKey();
      // The queued native event can follow both the tap and the full resize.
      if (hidePending && keyboard?.key === key && "closingAtHeight" in keyboard) return;
      hidePending = true;
      announce(keyboard?.key === key && window.innerHeight < keyboard.fullHeight - 1
        ? { key, fullHeight: keyboard.fullHeight, closingAtHeight: window.innerHeight }
        : null, "closing");
    };
    const followsAnnouncedKeyboard = trackKeyboard && runsInIosApp();
    const onFocusOut = (event: FocusEvent) => {
      // A tap on chat dismisses the iPhone keyboard. Start before WebKit
      // processes focus on the entire transcript and delivers will-hide.
      if (followsAnnouncedKeyboard && chatKeyboard && keyboardOpen && turnFromWidth === null &&
        event.target instanceof Element && event.target.closest(".chat-composer-form") &&
        event.relatedTarget instanceof Element && event.relatedTarget.matches(".chat-transcript-scroll")) {
        onKeyboardWillHide();
      } else schedule();
    };
    schedule();
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    // Entering another browsing context can blur the parent without focusin.
    if (trackPreviewKeyboard) window.addEventListener("blur", schedule);
    window.addEventListener("focusin", schedule);
    window.addEventListener("focusout", onFocusOut);
    window.addEventListener("scroll", schedule, { passive: true });
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    if (followsAnnouncedKeyboard) {
      window.addEventListener("instafyKeyboardRotation", onKeyboardRotation);
      window.addEventListener("keyboardWillShow", onKeyboardWillShow);
      window.addEventListener("keyboardWillHide", onKeyboardWillHide);
      window.addEventListener("keyboardDidHide", onKeyboardSettled);
      window.addEventListener("keyboardDidShow", onKeyboardSettled);
    }
    return () => {
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      window.removeEventListener("blur", schedule);
      window.removeEventListener("focusin", schedule);
      window.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("scroll", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("instafyKeyboardRotation", onKeyboardRotation);
      window.removeEventListener("keyboardWillShow", onKeyboardWillShow);
      window.removeEventListener("keyboardWillHide", onKeyboardWillHide);
      window.removeEventListener("keyboardDidHide", onKeyboardSettled);
      window.removeEventListener("keyboardDidShow", onKeyboardSettled);
      if (leadTimer !== null) {
        clearTimeout(leadTimer);
        setKeyboardMotion(undefined);
      }
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frameId);
    };
  }, [trackKeyboard, trackPreviewKeyboard]);

  return {
    keyboardMotion,
    waitingForDismissResize: keyboardMotion === "closing" && waitingForDismissResize || undefined,
    dismissStartPx: keyboardMotion === "closing" && !state.keyboardOpen ? dismissStartPx : undefined,
    rotating: state.rotating || undefined,
    rotationStartPx: state.rotationStartPx,
    viewportHeightPx: state.viewportHeightPx,
    keyboardOpen: trackKeyboard && state.keyboardOpen,
    previewKeyboardOpen: (trackPreviewKeyboard && state.previewKeyboardOpen) || undefined,
  };
}
