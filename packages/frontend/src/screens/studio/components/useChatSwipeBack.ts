import { useLayoutEffect, useRef, type RefObject } from "react";

const EDGE_PX = 24;
const CONTROL = 'button, a, input, textarea, select, summary, [contenteditable], [role="button"], [role="link"], '
  + '[role="slider"], [role="textbox"], pre, code, img, video, audio, canvas';

function ownsGesture(node: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(CONTROL)) return false;
  for (let el: Element | null = target; el && el !== node; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth && /^(auto|scroll)$/.test(getComputedStyle(el).overflowX)) return false;
  }
  return true;
}

/** An optional shortcut for the same guarded action as the visible Back button.
 * Keep native scrolling, pinch zoom and edge gestures in charge. */
export function useChatSwipeBack(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  onBack?: () => void,
  visitKey?: string,
) {
  const latest = useRef(onBack);
  useLayoutEffect(() => { latest.current = onBack; }, [onBack]);
  const enabled = Boolean(onBack);
  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (!node || !enabled) return;
    let start: { touch: Touch; time: number; distance: number; moving: boolean } | null = null;
    const events = new AbortController();
    const options = { passive: true, signal: events.signal };
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const available = () => !node.closest('[hidden], [inert], [aria-hidden="true"]')
      && !document.querySelector('[aria-modal="true"]') && document.getSelection()?.isCollapsed;
    const reset = () => {
      if (start?.moving) node.style.removeProperty("translate");
      start = null;
    };

    // A second finger can land outside the transcript.
    window.addEventListener("touchstart", reset, { ...options, capture: true });
    node.addEventListener("touchstart", event => {
      if (event.defaultPrevented || event.touches.length !== 1 || !available() || !ownsGesture(node, event.target)) return;
      const touch = event.touches[0];
      const rect = node.getBoundingClientRect();
      if (touch.clientX < rect.left + EDGE_PX || touch.clientX > rect.right - EDGE_PX) return;
      const distance = Math.min(116, Math.max(72, rect.width * 0.24));
      start = { touch, time: event.timeStamp, distance, moving: false };
    }, options);
    node.addEventListener("touchmove", event => {
      if (!start) return;
      const point = event.touches[0];
      if (event.defaultPrevented || event.touches.length !== 1 || point.identifier !== start.touch.identifier) return reset();
      const dx = point.clientX - start.touch.clientX;
      const dy = Math.abs(point.clientY - start.touch.clientY);
      if (!start.moving && Math.max(Math.abs(dx), dy) < 10) return;
      if (dx <= dy * 1.5 || (!start.moving && event.timeStamp - start.time > 450)) return reset();
      start.moving = true;
      if (!reducedMotion?.matches) {
        node.style.translate = Math.min(1, dx / start.distance) * 16 + "px";
      }
    }, options);
    node.addEventListener("touchend", event => {
      const gesture = start;
      reset();
      if (!gesture?.moving || event.defaultPrevented || event.touches.length || !available()) return;
      const point = event.changedTouches[0];
      if (point?.identifier !== gesture.touch.identifier) return;
      const dx = point.clientX - gesture.touch.clientX;
      if (dx >= gesture.distance && dx > 1.5 * Math.abs(point.clientY - gesture.touch.clientY)) latest.current?.();
    }, options);
    node.addEventListener("touchcancel", reset, options);
    node.addEventListener("contextmenu", reset, options);
    node.addEventListener("scroll", reset, options);
    window.addEventListener("blur", reset, options);
    return () => { events.abort(); reset(); };
  }, [enabled, scrollContainerRef, visitKey]);
}
