import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { detectTouchLikeInput } from "../../hooks/useTouchLikeInput";

const LEFT_FADE = 32;
const RIGHT_FADE = 40;

export type HorizontalTabStripDirection = -1 | 1;

export interface HorizontalTabStripScrollControlProps {
  direction: HorizontalTabStripDirection;
  canScroll: boolean;
  hasOverflow: boolean;
  scrollByDirection: (direction: HorizontalTabStripDirection) => void;
}

interface HorizontalTabStripProps {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
  contentClassName?: string;
  overflowActions?: ReactNode;
  inlineOverflowActionsClassName?: string;
  overflowActionsClassName?: string;
  inlineOverflowActionsTestId?: string;
  overflowActionsTestId?: string;
  activeItemId?: string | null;
  activeItemAttribute?: string;
  renderScrollControl?: (
    props: HorizontalTabStripScrollControlProps,
  ) => ReactNode;
  minScrollDistancePx?: number;
  scrollDistanceRatio?: number;
  enableWheelHorizontal?: boolean;
  testId?: string;
}

export function HorizontalTabStrip({
  children,
  className,
  viewportClassName = "no-scrollbar min-w-0 flex-1 overflow-x-auto",
  contentClassName = "flex w-max items-end pr-1",
  overflowActions,
  inlineOverflowActionsClassName = "flex items-end",
  overflowActionsClassName = "flex flex-none items-end",
  inlineOverflowActionsTestId,
  overflowActionsTestId,
  activeItemId = null,
  activeItemAttribute = "data-tab-id",
  renderScrollControl,
  minScrollDistancePx = 160,
  scrollDistanceRatio = 0.7,
  enableWheelHorizontal = true,
  testId,
}: HorizontalTabStripProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const leftControlRef = useRef<HTMLDivElement | null>(null);
  const rightControlRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const revealedActiveItemRef = useRef<HTMLElement | null>(null);
  const [scrollState, setScrollState] = useState({ hasOverflow: false, canScrollLeft: false, canScrollRight: false });
  const lastMeasured = useRef(scrollState);
  const { hasOverflow, canScrollLeft, canScrollRight } = scrollState;

  const syncScrollState = useCallback(() => {
    const node = viewportRef.current;
    if (!node) return;
    const maxScrollLeft = Math.max(0, node.scrollWidth - node.clientWidth);
    // Controls consume space themselves. Decide whether content needs them
    // using the space available without those controls; otherwise arrows can
    // keep their own overflow alive after a pane grows or text gets smaller.
    const gap = rootRef.current ? parseFloat(getComputedStyle(rootRef.current).columnGap) || 0 : 0;
    const controlsWidth = [leftControlRef.current, rightControlRef.current]
      .reduce((total, control) => total + (control ? control.getBoundingClientRect().width + gap : 0), 0);
    const overflow = maxScrollLeft > controlsWidth + 1;
    const left = overflow && node.scrollLeft > 1;
    const right = overflow && node.scrollLeft < maxScrollLeft - 1;
    // A burst of draft edits can rerender the tabs before the last measurement
    // commits. Requeuing even unchanged flags can hit React's update limit.
    const previous = lastMeasured.current;
    if (previous.hasOverflow === overflow && previous.canScrollLeft === left && previous.canScrollRight === right) return;
    const next = { hasOverflow: overflow, canScrollLeft: left, canScrollRight: right };
    lastMeasured.current = next;
    setScrollState(next);
  }, []);

  const findActiveItem = useCallback(() => {
    const candidates = viewportRef.current?.querySelectorAll<HTMLElement>(`[${activeItemAttribute}]`) ?? [];
    return Array.from(candidates).find(
      (candidate) => candidate.getAttribute(activeItemAttribute) === activeItemId,
    );
  }, [activeItemAttribute, activeItemId]);

  const revealActiveItem = useCallback(() => {
    const node = viewportRef.current;
    // A strip can remain mounted while responsive navigation hides it. Reveal
    // the active item after it has a visible viewport again.
    if (!node || node.clientWidth === 0 || !activeItemId) {
      return;
    }
    const activeNode = findActiveItem();
    if (!activeNode) {
      return;
    }
    const active = activeNode.getBoundingClientRect();
    const start = node.getBoundingClientRect().left + node.clientLeft;
    // Keep the tab and close button out of the fades. Reveal the padding
    // at either end so the arrow and fade switch off together.
    const room = Math.max(0, (node.clientWidth - active.width) / 2);
    const left = start + Math.min(LEFT_FADE, room);
    const right = start + node.clientWidth - Math.min(RIGHT_FADE, room);
    if (active.left < left || active.width > node.clientWidth) {
      node.scrollLeft = Math.max(0, node.scrollLeft + active.left - left);
    } else if (active.right > right) {
      node.scrollLeft = Math.min(node.scrollWidth - node.clientWidth, node.scrollLeft + active.right - right);
    }
    revealedActiveItemRef.current = activeNode;
    syncScrollState();
  }, [activeItemId, findActiveItem, syncScrollState]);

  const scrollByDirection = useCallback(
    (direction: HorizontalTabStripDirection) => {
      const node = viewportRef.current;
      if (!node) {
        return;
      }
      const distance = Math.max(
        minScrollDistancePx,
        Math.floor(node.clientWidth * scrollDistanceRatio),
      );
      // After an animated arrow scroll, iOS Safari can paint the old tabs
      // while hit testing the new ones when a chat link reveals a file.
      const instant = detectTouchLikeInput() || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      node.scrollBy({ left: direction * distance, behavior: instant ? "instant" : "smooth" });
    },
    [minScrollDistancePx, scrollDistanceRatio],
  );

  useEffect(() => {
    const node = viewportRef.current;
    if (!node || !enableWheelHorizontal) {
      return;
    }
    const handleWheel = (event: WheelEvent) => {
      if (node.scrollWidth <= node.clientWidth) {
        return;
      }
      if (event.shiftKey) {
        return;
      }
      if (Math.abs(event.deltaX) > 0) {
        return;
      }
      node.scrollLeft += event.deltaY;
      syncScrollState();
      event.preventDefault();
    };
    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", handleWheel);
    };
  }, [enableWheelHorizontal, syncScrollState]);

  useEffect(() => {
    const node = viewportRef.current;
    if (!node) {
      return;
    }
    syncScrollState();

    const handleScroll = () => {
      syncScrollState();
    };
    const handleResize = () => {
      revealActiveItem();
      syncScrollState();
    };
    node.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleResize);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(node);
      const contentNode = node.firstElementChild;
      if (contentNode instanceof HTMLElement) {
        resizeObserver.observe(contentNode);
      }
    }

    return () => {
      node.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleResize);
      resizeObserver?.disconnect();
    };
  }, [revealActiveItem, syncScrollState]);

  useEffect(() => {
    // With Chat pinned, a tab change can affect scrollWidth without resizing either observed box.
    syncScrollState();
    // Restored tabs may arrive after their active ID, including a layout whose
    // overall width did not change. Ordinary child rerenders retain manual scroll.
    if (findActiveItem() !== revealedActiveItemRef.current) {
      revealActiveItem();
    }
  }, [children, findActiveItem, overflowActions, revealActiveItem, syncScrollState]);

  useEffect(() => {
    // Overflow controls take space when they first appear. Repeat after that
    // layout change, but not when scrolling only updates enabled controls.
    revealActiveItem();
  }, [hasOverflow, revealActiveItem]);

  const hasOverflowActions = Boolean(overflowActions);
  const showInlineOverflowActions = hasOverflowActions && !hasOverflow;
  const showOverflowOverflowActions = hasOverflowActions && hasOverflow;
  const leftFade = canScrollLeft ? `transparent, black ${LEFT_FADE}px` : "black";
  const rightFade = canScrollRight ? `black calc(100% - ${RIGHT_FADE}px), transparent` : "black";
  // Fade only scrolling content. Painted overlays also cover the rail's
  // dividers and assume a background color that may not match their host.
  const scrollMask = canScrollLeft || canScrollRight
    ? `linear-gradient(to right, ${leftFade}, ${rightFade})`
    : undefined;

  const leftControl = useMemo(() => {
    if (!hasOverflow || !renderScrollControl) {
      return null;
    }
    return renderScrollControl({
      direction: -1,
      canScroll: canScrollLeft,
      hasOverflow,
      scrollByDirection,
    });
  }, [canScrollLeft, hasOverflow, renderScrollControl, scrollByDirection]);

  const rightControl = useMemo(() => {
    if (!hasOverflow || !renderScrollControl) {
      return null;
    }
    return renderScrollControl({
      direction: 1,
      canScroll: canScrollRight,
      hasOverflow,
      scrollByDirection,
    });
  }, [canScrollRight, hasOverflow, renderScrollControl, scrollByDirection]);

  return (
    <div
      ref={rootRef}
      className={[
        "relative flex min-w-0 flex-1 self-stretch items-end gap-1",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-testid={testId}
    >
      {leftControl ? <div ref={leftControlRef} className="flex shrink-0 items-end">{leftControl}</div> : null}
      <div className="relative min-w-0 flex-1">
        <div
          ref={viewportRef}
          className={viewportClassName}
          style={{ maskImage: scrollMask, WebkitMaskImage: scrollMask }}
        >
          <div className={contentClassName}>
            {children}
            {showInlineOverflowActions ? (
              <div
                className={inlineOverflowActionsClassName}
                data-testid={inlineOverflowActionsTestId}
              >
                {overflowActions}
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {showOverflowOverflowActions ? (
        <div
          className={["relative z-20", overflowActionsClassName].filter(Boolean).join(" ")}
          data-testid={overflowActionsTestId}
        >
          {overflowActions}
        </div>
      ) : null}
      {rightControl ? <div ref={rightControlRef} className="flex shrink-0 items-end">{rightControl}</div> : null}
    </div>
  );
}
