import { Capacitor } from "@capacitor/core";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { KeyboardTurnContext } from "../../useStudioViewportState";
import type { ChatMessage } from "../types";
import { chatScrollRows, firstRowBelow } from "./chatScrollRows";
import "./DeferredChatMessageRow.css";

const OVERSCAN_PX = 1_000;
// Keep a small, bounded history for reversing a swipe. Replacing a message
// body also tears down its controls, Markdown and read observer.
const RECENT_ROW_LIMIT = 12;
type Measurement = { width: number; height: number; viewportWidth: number; layoutKey: string };
// Geometry only. Immutable message keys disappear with their history-cache data;
// this must never become a strong map retaining another copy of chat history.
const measurements = new WeakMap<ChatMessage, Measurement>();

function hideUntilFound(node: HTMLSpanElement | null) {
  // React's current HTML types only expose boolean `hidden`.
  node?.setAttribute("hidden", "until-found");
}

// Only a mounted message body has a natural height to check for visibility.
type MeasureBody = () => DOMRect | null;
type RowObserver = {
  observe: (node: HTMLElement, update: (visible: boolean) => void, measure: MeasureBody) => () => void;
  measurePending: () => void;
  disconnect: () => void;
};

function createRowObserver(enabled: boolean): RowObserver {
  const rows = new Map<Element, { update: (visible: boolean) => void; measure: MeasureBody; enteredAt?: number }>();
  const recent = new Set<Element>();
  const android = enabled && Capacitor.getPlatform() === "android";
  const recentLimit = android ? RECENT_ROW_LIMIT * 2 : RECENT_ROW_LIMIT;
  let trimTimer: ReturnType<typeof setTimeout> | null = null;
  const trimRecent = (limit: number) => {
    while (recent.size > limit) {
      const oldest = recent.values().next().value!;
      recent.delete(oldest);
      // An offscreen action/menu trigger must keep keyboard focus.
      if (!oldest.contains(document.activeElement)) rows.get(oldest)?.update(false);
    }
  };
  const pending = new Map<Element, "mount" | "resize">();
  let intersection: IntersectionObserver | null = null;
  let scroller: HTMLElement | null = null;
  let previousTop = 0;
  const revealJump = () => {
    if (!scroller) return;
    const distance = Math.abs(scroller.scrollTop - previousTop);
    previousTop = scroller.scrollTop;
    if (distance < OVERSCAN_PX / 2) return;
    const viewport = scroller.getBoundingClientRect();
    const ordered = chatScrollRows(scroller);
    // Map insertion order changes as history is prepended. Search the DOM
    // order and synchronously mount just the destination before paint.
    const start = firstRowBelow(ordered, viewport.top);
    if (!start) return;
    const atBottom = Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 1;
    flushSync(() => {
      for (let i = start.index; i < ordered.length; i++) {
        const node = ordered[i];
        const rect = i === start.index ? start.rect : node.getBoundingClientRect();
        if (rect.top >= viewport.bottom) break;
        // The timer may still be pending, or React may have queued the
        // trim without updating the DOM yet. Protect both jump orders.
        if (android) recent.delete(node);
        if (android || node.hasAttribute("data-chat-row-deferred")) rows.get(node)?.update(true);
      }
    });
    // After narrowing the column, a jump to the end can reveal taller rows.
    if (atBottom && scroller) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
  };
  let resize: ResizeObserver | null = null;
  let observingWindowResize = false;
  let measurementFrame: number | null = null;
  let resized = false;
  const measurePending = (onFrame = false) => {
    // ResizeObserver tracks already mounted shells. A draft keystroke or
    // unrelated parent render should not measure the entire transcript.
    if (resized || !resize) {
      for (const row of rows.values()) row.measure();
      pending.clear();
    } else {
      for (const [node, reason] of pending) {
        if (reason === "resize" && !onFrame) continue;
        rows.get(node)?.measure();
        pending.delete(node);
      }
    }
    resized = false;
    if (!pending.size && measurementFrame !== null) {
      cancelAnimationFrame(measurementFrame);
      measurementFrame = null;
    }
  };
  const scheduleMeasurement = () => {
    measurementFrame ??= requestAnimationFrame(() => measurePending(true));
  };
  const handleWindowResize = () => {
    resized = true;
    measurePending();
    resized = true;
    scheduleMeasurement();
  };
  return {
    measurePending,
    observe(node, update, measure) {
      const root = node.closest<HTMLElement>('[data-testid="chat-message-scroll"]');
      if (!observingWindowResize) {
        window.addEventListener("resize", handleWindowResize);
        observingWindowResize = true;
      }
      if (enabled && root && !intersection) {
        scroller = root;
        previousTop = root.scrollTop;
        root.addEventListener("scroll", revealJump);
        intersection = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            const node = entry.target;
            const row = rows.get(node);
            if (!row) continue;
            if (entry.isIntersecting) {
              recent.delete(node);
              row.enteredAt = previousTop;
              row.update(true);
              continue;
            }
            // Never retain an initial offscreen measurement. Only a row
            // which crossed the overscan boundary during a scroll qualifies.
            const moved = row.enteredAt !== undefined && row.enteredAt !== previousTop;
            row.enteredAt = undefined;
            if (!moved) {
              row.update(node.contains(document.activeElement));
              continue;
            }
            recent.add(node);
            if (recent.size <= RECENT_ROW_LIMIT) continue;
            trimRecent(recentLimit);
            // A quick reversal on Android otherwise rebuilds rich bodies mid-swipe.
            // Keep the extra rows only while crossing the overscan boundary.
            if (recent.size > RECENT_ROW_LIMIT) {
              if (trimTimer !== null) clearTimeout(trimTimer);
              trimTimer = setTimeout(() => {
                trimTimer = null;
                trimRecent(RECENT_ROW_LIMIT);
              }, 750);
            }
          }
        }, { root, rootMargin: `${OVERSCAN_PX}px 0px` });
      }
      if (!resize && typeof ResizeObserver !== "undefined") {
        const ios = enabled && Capacitor.getPlatform() === "ios";
        resize = new ResizeObserver((entries) => {
          const viewport = enabled && root?.getBoundingClientRect();
          for (const entry of entries) {
            const row = rows.get(entry.target);
            if (!row) continue;
            // A sidebar resize changes every shell's width. Keep its estimated
            // height until the body returns to overscan and can reflow.
            if (entry.target.getAttribute("data-chat-row-deferred") === "true") {
              // WebKit can resize before announcing a keyboard turn.
              if (ios) {
                pending.set(entry.target, "resize");
                scheduleMeasurement();
              }
              continue;
            }
            const rect = row.measure();
            // A width change can require one eager remeasurement even when
            // IntersectionObserver's visibility threshold did not change.
            if (viewport && rect) {
              recent.delete(entry.target);
              row.update(rect.bottom >= viewport.top - OVERSCAN_PX && rect.top <= viewport.bottom + OVERSCAN_PX ||
                entry.target.contains(document.activeElement));
            }
          }
        });
      }
      rows.set(node, { update, measure });
      pending.set(node, "mount");
      scheduleMeasurement();
      if (intersection) intersection.observe(node);
      else update(true);
      resize?.observe(node);
      return () => {
        rows.delete(node);
        recent.delete(node);
        pending.delete(node);
        intersection?.unobserve(node);
        resize?.unobserve(node);
      };
    },
    disconnect() {
      scroller?.removeEventListener("scroll", revealJump);
      scroller = null;
      intersection?.disconnect();
      resize?.disconnect();
      intersection = null;
      resize = null;
      rows.clear();
      recent.clear();
      if (trimTimer !== null) clearTimeout(trimTimer);
      trimTimer = null;
      pending.clear();
      if (measurementFrame !== null) cancelAnimationFrame(measurementFrame);
      measurementFrame = null;
      window.removeEventListener("resize", handleWindowResize);
      observingWindowResize = false;
    },
  };
}

const DeferredRowsContext = createContext<{ observer: RowObserver; enabled: boolean } | null>(null);

export function DeferredChatRows({ children, messageCount }: {
  children: ReactNode;
  messageCount: number;
}) {
  const [readAll, setReadAll] = useState(false);
  // A single page of rich messages can already fill many Android screens.
  const eagerLimit = Capacitor.getPlatform() === "android" ? 40 : 100;
  // Browser Find must remain able to discover a deferred message. Browsers
  // without beforematch keep the full renderer. See hidden-until-found:
  // https://developer.chrome.com/docs/css-ui/hidden-until-found
  const enabled = !readAll && messageCount > eagerLimit &&
    typeof IntersectionObserver !== "undefined" &&
    typeof document !== "undefined" && "onbeforematch" in document.documentElement;
  const observer = useMemo(() => createRowObserver(enabled), [enabled]);
  const value = useMemo(() => ({ observer, enabled }), [observer, enabled]);
  // Child refs write hidden-until-found attributes during commit. Reading row
  // geometry in each child's layout effect interleaves writes and reads and
  // forces a layout for every shell. Measure once after all children commit.
  useLayoutEffect(() => observer.measurePending());
  useLayoutEffect(() => () => observer.disconnect(), [observer]);

  useEffect(() => {
    if (!enabled) return;
    let revealTimer: ReturnType<typeof setTimeout> | null = null;
    const handleFind = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") setReadAll(true);
    };
    const handleSelection = () => {
      const selection = document.getSelection();
      const node = selection?.anchorNode;
      const element = node instanceof Element ? node : node?.parentElement;
      if (selection && !selection.isCollapsed && element?.closest('[data-chat-scroll-message-id]')) {
        setReadAll(true);
      }
    };
    const handleBeforeMatch = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-chat-row-deferred="true"]')) return;
      // Let the browser scroll to the searchable shell before replacing its
      // text with the rich message. Keyboard Find expands before searching.
      revealTimer = setTimeout(() => setReadAll(true), 0);
    };
    document.addEventListener("keydown", handleFind);
    document.addEventListener("selectionchange", handleSelection);
    document.addEventListener("beforematch", handleBeforeMatch, true);
    return () => {
      document.removeEventListener("keydown", handleFind);
      document.removeEventListener("selectionchange", handleSelection);
      document.removeEventListener("beforematch", handleBeforeMatch, true);
      if (revealTimer !== null) clearTimeout(revealTimer);
    };
  }, [enabled]);

  return (
    <DeferredRowsContext.Provider value={value}>
      {enabled ? (
        <button type="button" className="sr-only focus:not-sr-only" onClick={() => setReadAll(true)}>
          Read all loaded messages
        </button>
      ) : null}
      {children}
    </DeferredRowsContext.Provider>
  );
}

export function DeferredChatMessageRow({ message, layoutKey, eager, eligible, targeted = false, highlighted = false, children }: {
  message: ChatMessage;
  layoutKey: string;
  eager: boolean;
  eligible: boolean;
  targeted?: boolean;
  highlighted?: boolean;
  children: ReactNode;
}) {
  const context = useContext(DeferredRowsContext);
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const cached = measurements.get(message);
  // Rebuilding hundreds of offscreen bodies on the first width change
  // can stall the composer behind the moving iPhone keyboard.
  const turning = useContext(KeyboardTurnContext);
  // Keep the observers attached when the turn starts.
  const turningRef = useRef(turning);
  useLayoutEffect(() => { turningRef.current = turning; }, [turning]);
  const viewportWidth = turning && cached ? cached.viewportWidth : window.innerWidth;
  const validMeasurement = cached?.layoutKey === layoutKey && cached.viewportWidth === viewportWidth
    ? cached : null;
  // Paint the opening window immediately, even on a warm mount. Once the
  // observer confirms a row is outside that window it can be deferred like
  // any other row. Otherwise the opening and current windows both stay live.
  // Reobserve the settled width even when a row stayed outside the viewport.
  const observationKey = `${eager ? "opening:" : ""}${layoutKey}:${viewportWidth}`;
  const [offscreenLayout, setOffscreenLayout] = useState(() => !eager && validMeasurement ? observationKey : null);
  const reserveHeight = Boolean(context?.enabled && eligible && !targeted && !highlighted &&
    offscreenLayout === observationKey && validMeasurement);
  // On iOS, removing rich content in the same commit that sets its height
  // can subtract the entire row from scrollTop. Size it before detaching it.
  const pendingLayout = reserveHeight && Capacitor.getPlatform() === "ios" ? layoutKey : null;
  const [reserved, setReserved] = useState(pendingLayout);
  const deferred = reserveHeight && reserved === pendingLayout;
  useLayoutEffect(() => {
    if (reserved === pendingLayout) return;
    if (pendingLayout === null) {
      setReserved(null);
      return;
    }
    const frame = requestAnimationFrame(() => setReserved(pendingLayout));
    return () => cancelAnimationFrame(frame);
  }, [pendingLayout, reserved]);

  const measure = useCallback(() => {
    const node = nodeRef.current;
    if (!node || (turningRef.current && node.dataset.chatRowDeferred)) return null;
    const rect = node.getBoundingClientRect();
    if (node.dataset.chatRowDeferred) {
      const previous = measurements.get(message);
      if (previous?.width !== rect.width || previous.viewportWidth !== window.innerWidth) setOffscreenLayout(null);
      return null;
    }
    if (rect.height > 0 && rect.width > 0) {
      measurements.set(message, {
        width: rect.width, height: rect.height, viewportWidth: window.innerWidth, layoutKey,
      });
    }
    return rect;
  }, [layoutKey, message]);
  useLayoutEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    if (!context) { measure(); return; }
    return context.observer.observe(node, (visible) => setOffscreenLayout(visible ? null : observationKey), measure);
  }, [context, observationKey, measure]);

  return (
    <div
      ref={nodeRef}
      className="chat-message-row relative w-full rounded-lg transition-colors"
      data-testid="chat-message-row"
      data-chat-scroll-message-id={message.id}
      data-chat-message-target={highlighted ? "true" : undefined}
      data-chat-row-deferred={deferred ? "true" : reserveHeight ? "pending" : undefined}
      style={reserveHeight ? { height: validMeasurement?.height } : undefined}
      tabIndex={targeted ? -1 : undefined}
      role={targeted || deferred ? "article" : undefined}
      aria-label={targeted ? "Search result" : deferred ? `${message.role === "user" ? "User" : "Assistant"}: ${message.content}` : undefined}
    >
      {deferred ? <span ref={hideUntilFound} className="block">{message.content}</span> : children}
    </div>
  );
}
