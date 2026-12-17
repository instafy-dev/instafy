import type { CSSProperties } from "react";

const STUDIO_VIEWPORT_HEIGHT_VALUE = "var(--studio-vh, 100dvh)";

/** A landscape phone's keyboard can leave less space than two headers and a composer. */
export function shouldHideContextWhileTyping({
  isTouchConversation,
  keyboardOpen,
  viewportHeightPx,
}: {
  isTouchConversation: boolean;
  keyboardOpen: boolean;
  viewportHeightPx: number | null;
}): boolean {
  return isTouchConversation && keyboardOpen && viewportHeightPx !== null &&
    Number.isFinite(viewportHeightPx) && viewportHeightPx > 0 && viewportHeightPx < 240;
}

export function resolveStudioViewportHeightPx(viewportHeight: number | null | undefined): number | null {
  if (viewportHeight === null || viewportHeight === undefined || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return null;
  }
  return Math.round(viewportHeight);
}

export function shouldResetStudioDocumentScroll(scrollX: number, scrollY: number): boolean {
  return (
    (Number.isFinite(scrollX) && Math.abs(scrollX) > 0.5) ||
    (Number.isFinite(scrollY) && Math.abs(scrollY) > 0.5)
  );
}

export function buildStudioViewportStyle(viewportHeightPx: number | null, keyboardOpen = false): CSSProperties {
  // The Studio root also carries viewport-unit fallback utilities. Override both
  // dimensions so `min-height: 100vh` cannot outgrow the visual viewport while
  // a mobile browser's address bar or software keyboard is visible.
  return {
    height: STUDIO_VIEWPORT_HEIGHT_VALUE,
    minHeight: STUDIO_VIEWPORT_HEIGHT_VALUE,
    ...(viewportHeightPx !== null && { "--studio-vh": `${viewportHeightPx}px` }),
    // The keyboard covers the home indicator before the iPhone web view shrinks.
    ...(keyboardOpen && { "--instafy-safe-area-inset-bottom": "0px" }),
  };
}
