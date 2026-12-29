import { Capacitor } from "@capacitor/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { flushSync } from "react-dom";
import { getChatScrollObstructionPaddingPx } from "./browserSessionLayout";
import { rememberComposerRow } from "./chat-input/composerOutline";
import { hasNotScrolledUpFromPin } from "./useChatScrollOrchestration";
import { isNativeKeyboardViewportOpen } from "../../../utils/keyboardViewport";
export { isNativeKeyboardViewportOpen } from "../../../utils/keyboardViewport";

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;
const COMPOSER_SCROLL_THRESHOLD_PX = 12;
const BROWSER_SURFACE_GAP_PX = 8;
const HISTORY_PREFETCH_MIN_THRESHOLD_PX = 48;

// Fetch two screens ahead on the way up. Keep the smaller threshold for
// short pages whose insertion leaves the reader near the top.
export function getHistoryPrefetchThresholdPx(clientHeight: number, scrollDelta = 0): number {
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) {
    return HISTORY_PREFETCH_MIN_THRESHOLD_PX;
  }
  return Math.max(HISTORY_PREFETCH_MIN_THRESHOLD_PX, scrollDelta < 0 ? clientHeight * 2 : clientHeight / 2);
}

type UseChatComposerLayoutStateOptions = {
  activeConversationId: string | null;
  autoScrollPendingRef: MutableRefObject<boolean>;
  browserModeActive: boolean;
  browserSessionOpen: boolean;
  chatSendQueueExpanded: boolean;
  compactBrowserViewport: boolean;
  composerGhostSuggestionRemainder: string | null;
  composerOverlayRef: MutableRefObject<HTMLDivElement | null>;
  editingQueuedItemActive: boolean;
  hasMoreHistory: boolean;
  imageAttachmentCount: number;
  inputValue: string;
  isChatInputFocused: () => boolean;
  isHistoryLoading: boolean;
  /** The last page of older messages failed, and its error shows above the rows. */
  olderHistoryFailed: boolean;
  /** Of a chat opened at a message: the window around it, and how the messages after it load. */
  openedWindowKey: string | null;
  newerHistoryLoading: boolean;
  newerHistoryFailed: boolean;
  lastComposerScrollTopRef: MutableRefObject<number>;
  lastScrollHeightRef: MutableRefObject<number>;
  pinnedScrollTopRef: MutableRefObject<number | null>;
  queuedSummaryItemCount: number;
  recordScrollPosition: () => void;
  requestOlderMessages: () => void;
  rootRef: MutableRefObject<HTMLDivElement | null>;
  scrollContainerRef: MutableRefObject<HTMLDivElement | null>;
  sendingAttachment: boolean;
  shouldAutoScrollRef: MutableRefObject<boolean>;
  totalQueuedCount: number;
  touchLikeInput: boolean;
  voiceHoldActive: boolean;
  voiceInputListening: boolean;
};

export function useChatComposerLayoutState({
  activeConversationId,
  autoScrollPendingRef,
  browserModeActive,
  browserSessionOpen,
  chatSendQueueExpanded,
  compactBrowserViewport,
  composerGhostSuggestionRemainder,
  composerOverlayRef,
  editingQueuedItemActive,
  hasMoreHistory,
  imageAttachmentCount,
  inputValue,
  isChatInputFocused,
  isHistoryLoading,
  olderHistoryFailed,
  openedWindowKey,
  newerHistoryLoading,
  newerHistoryFailed,
  lastComposerScrollTopRef,
  lastScrollHeightRef,
  pinnedScrollTopRef,
  queuedSummaryItemCount,
  recordScrollPosition,
  requestOlderMessages,
  rootRef,
  scrollContainerRef,
  sendingAttachment,
  shouldAutoScrollRef,
  totalQueuedCount,
  touchLikeInput,
  voiceHoldActive,
  voiceInputListening,
}: UseChatComposerLayoutStateOptions) {
  const [nativeKeyboardOpen, setNativeKeyboardOpen] = useState(false);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0);
  const [composerScrollOverlapPaddingPx, setComposerScrollOverlapPaddingPx] = useState(0);
  const [composerAutoHidden, setComposerAutoHidden] = useState(false);
  const browserSurfaceGapPx = browserModeActive ? 0 : BROWSER_SURFACE_GAP_PX;

  const composerTravelRef = useRef(0);
  const showComposer = useCallback(() => {
    composerTravelRef.current = 0;
    setComposerAutoHidden(false);
  }, []);
  const canAutoHideComposer =
    touchLikeInput &&
    compactBrowserViewport &&
    !nativeKeyboardOpen &&
    !voiceInputListening &&
    !voiceHoldActive &&
    inputValue.trim().length === 0 &&
    imageAttachmentCount === 0 &&
    !sendingAttachment &&
    !editingQueuedItemActive &&
    totalQueuedCount === 0;

  const chatScrollPaddingBottom = useMemo(() => {
    if (composerScrollOverlapPaddingPx <= 0) {
      return undefined;
    }
    return `${Math.ceil(composerScrollOverlapPaddingPx + 12)}px`;
  }, [composerScrollOverlapPaddingPx]);

  const browserModalBottomInset = useMemo(() => {
    if (composerOverlayHeight <= 0) {
      return undefined;
    }
    return `${Math.ceil(composerOverlayHeight + browserSurfaceGapPx)}px`;
  }, [browserSurfaceGapPx, composerOverlayHeight]);

  // A pane that narrows the chat can produce a scroll before the next
  // measurement. The reader following the bottom should stay there.
  const lastScrollViewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (node && lastScrollViewportSizeRef.current === null) {
      lastScrollViewportSizeRef.current = { width: node.clientWidth, height: node.clientHeight };
    }
  });

  // The transcript loads one way at a time. A reader who reaches the top while
  // an opened message loads what came after it has nothing left to scroll there,
  // so the messages before it are asked for once those are in.
  const waitsAtTopRef = useRef(false);
  useLayoutEffect(() => { waitsAtTopRef.current = false; }, [openedWindowKey]);
  useEffect(() => {
    if (newerHistoryLoading || !waitsAtTopRef.current) return;
    waitsAtTopRef.current = false;
    if (!newerHistoryFailed) requestOlderMessages();
  }, [newerHistoryFailed, newerHistoryLoading, requestOlderMessages]);

  const handleScroll = useCallback(() => {
    const node = scrollContainerRef.current;
    if (!node || node.clientHeight <= 0 || autoScrollPendingRef.current) {
      return;
    }
    const viewportSize = { width: node.clientWidth, height: node.clientHeight };
    const previousViewportSize = lastScrollViewportSizeRef.current;
    lastScrollViewportSizeRef.current = viewportSize;
    const reflowed = previousViewportSize !== null
      && (previousViewportSize.width !== viewportSize.width || previousViewportSize.height !== viewportSize.height);
    const distanceFromBottom = node.scrollHeight - (node.scrollTop + node.clientHeight);
    // iOS can echo the keyboard clamp after we pin the new composer padding.
    const atPreviousBottom = shouldAutoScrollRef.current && pinnedScrollTopRef.current !== null &&
      node.scrollTop === lastComposerScrollTopRef.current;
    const fromPin = atPreviousBottom || hasNotScrolledUpFromPin(node, pinnedScrollTopRef.current);
    pinnedScrollTopRef.current = fromPin ? node.scrollTop : null;
    const grewBelowPin = fromPin && distanceFromBottom > 1;
    const reflowedAway = reflowed && distanceFromBottom > AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
    if (shouldAutoScrollRef.current && (grewBelowPin || reflowedAway)) {
      // Still following the latest message: put it back in view instead.
      node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
      pinnedScrollTopRef.current = node.scrollTop;
      lastScrollHeightRef.current = node.scrollHeight;
      lastComposerScrollTopRef.current = node.scrollTop;
      return;
    }
    shouldAutoScrollRef.current = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
    if (shouldAutoScrollRef.current) {
      lastScrollHeightRef.current = node.scrollHeight;
    }
    recordScrollPosition();
    const currentScrollTop = node.scrollTop;
    const previousScrollTop = lastComposerScrollTopRef.current;
    const scrollDelta = currentScrollTop - previousScrollTop;
    lastComposerScrollTopRef.current = currentScrollTop;
    if (canAutoHideComposer) {
      if (shouldAutoScrollRef.current || isChatInputFocused()) {
        showComposer();
      } else if (!reflowed && !fromPin) {
        // Count slow drags across events, ignoring iOS rubber-banding above the first row.
        const delta = Math.max(0, currentScrollTop) - Math.max(0, previousScrollTop);
        const travel = composerTravelRef.current;
        composerTravelRef.current = travel * delta < 0 ? delta : travel + delta;
        if (Math.abs(composerTravelRef.current) >= COMPOSER_SCROLL_THRESHOLD_PX) {
          setComposerAutoHidden(composerTravelRef.current < 0);
          composerTravelRef.current = 0;
        }
      }
    }
    waitsAtTopRef.current = newerHistoryLoading && !fromPin && currentScrollTop <= HISTORY_PREFETCH_MIN_THRESHOLD_PX;
    if (
      hasMoreHistory &&
      !isHistoryLoading &&
      !fromPin &&
      // The error of a failed page moves the rows: that is no ask to try again.
      (!olderHistoryFailed || scrollDelta < 0) &&
      currentScrollTop <= getHistoryPrefetchThresholdPx(node.clientHeight, scrollDelta)
    ) {
      requestOlderMessages();
    }
  }, [
    autoScrollPendingRef,
    canAutoHideComposer,
    hasMoreHistory,
    isChatInputFocused,
    isHistoryLoading,
    newerHistoryLoading,
    olderHistoryFailed,
    lastComposerScrollTopRef,
    lastScrollHeightRef,
    pinnedScrollTopRef,
    recordScrollPosition,
    requestOlderMessages,
    scrollContainerRef,
    shouldAutoScrollRef,
    showComposer,
  ]);

  useLayoutEffect(() => {
    showComposer();
    lastComposerScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
  }, [activeConversationId, lastComposerScrollTopRef, scrollContainerRef, showComposer]);

  useEffect(() => {
    // Software-keyboard occlusion happens on touch-like web browsers (mobile
    // Safari, Android Chrome) exactly like in the native shells; only
    // fine-pointer desktop sessions are exempt, where window resizes would
    // read as keyboard churn.
    if (!Capacitor.isNativePlatform() && !touchLikeInput) {
      setNativeKeyboardOpen(false);
      return;
    }
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const root = rootRef.current;
    if (!root) {
      return;
    }

    let blurTimer: number | null = null;
    let frameId: number | null = null;
    const closedViewportHeightByOrientation = new Map<string, number>();

    const isKeyboardRelevantNode = (node: EventTarget | null) => {
      if (!node || typeof node !== "object") {
        return false;
      }
      const element = node as HTMLElement;
      if (!root.contains(element)) {
        return false;
      }
      if (element.isContentEditable) {
        return true;
      }
      const tag = element.tagName?.toLowerCase?.() ?? "";
      return tag === "input" || tag === "textarea";
    };

    const computeKeyboardOpen = () => {
      const active = document.activeElement as HTMLElement | null;
      const visualViewport = window.visualViewport;
      const visibleViewportHeight = Math.max(
        window.innerHeight,
        (visualViewport?.height ?? window.innerHeight) + (visualViewport?.offsetTop ?? 0),
      );
      const orientationKey = window.innerWidth > window.innerHeight ? "landscape" : "portrait";
      if (!isKeyboardRelevantNode(active)) {
        closedViewportHeightByOrientation.set(orientationKey, visibleViewportHeight);
        return false;
      }
      const closedViewportHeight = closedViewportHeightByOrientation.get(orientationKey);
      if (!closedViewportHeight) {
        closedViewportHeightByOrientation.set(orientationKey, visibleViewportHeight);
        return false;
      }
      return isNativeKeyboardViewportOpen({
        closedViewportHeight,
        layoutViewportHeight: window.innerHeight,
        visualViewportHeight: visualViewport?.height ?? window.innerHeight,
        visualViewportOffsetTop: visualViewport?.offsetTop ?? 0,
      });
    };

    const syncKeyboardOpen = () => {
      frameId = null;
      setNativeKeyboardOpen(computeKeyboardOpen());
    };

    const scheduleKeyboardSync = () => {
      if (frameId !== null) {
        return;
      }
      frameId = window.requestAnimationFrame(syncKeyboardOpen);
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest(".chat-composer-form")) {
        showComposer();
      }
      if (!isKeyboardRelevantNode(event.target)) {
        return;
      }
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      scheduleKeyboardSync();
    };

    const handleFocusOut = () => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
      }
      blurTimer = window.setTimeout(() => {
        scheduleKeyboardSync();
        blurTimer = null;
      }, 0);
    };

    root.addEventListener("focusin", handleFocusIn);
    root.addEventListener("focusout", handleFocusOut);
    window.addEventListener("resize", scheduleKeyboardSync);
    window.visualViewport?.addEventListener("resize", scheduleKeyboardSync);
    window.visualViewport?.addEventListener("scroll", scheduleKeyboardSync);
    scheduleKeyboardSync();

    return () => {
      root.removeEventListener("focusin", handleFocusIn);
      root.removeEventListener("focusout", handleFocusOut);
      window.removeEventListener("resize", scheduleKeyboardSync);
      window.visualViewport?.removeEventListener("resize", scheduleKeyboardSync);
      window.visualViewport?.removeEventListener("scroll", scheduleKeyboardSync);
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
      }
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [rootRef, showComposer, touchLikeInput]);

  useEffect(() => {
    const overlay = composerOverlayRef.current;
    if (!overlay) {
      setComposerOverlayHeight(0);
      return;
    }

    const syncHeight = () => {
      const nextHeight = Math.ceil(overlay.getBoundingClientRect().height);
      setComposerOverlayHeight((current) => (current === nextHeight ? current : nextHeight));
    };

    syncHeight();
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(() => syncHeight());
    observer.observe(overlay);
    return () => observer.disconnect();
  }, [
    activeConversationId,
    browserSessionOpen,
    chatSendQueueExpanded,
    composerGhostSuggestionRemainder,
    composerOverlayRef,
    editingQueuedItemActive,
    imageAttachmentCount,
    inputValue,
    nativeKeyboardOpen,
    queuedSummaryItemCount,
  ]);

  useEffect(() => {
    if (!canAutoHideComposer) {
      showComposer();
    }
  }, [canAutoHideComposer, showComposer]);

  // The two nodes this measures arrive at different moments: the composer
  // with the panel, the transcript once the conversation resolves, and a
  // conversation switch can hand out a fresh scroller. Attaching once behind
  // a dependency list left the padding at zero whenever a node was not there
  // yet, and nothing re-ran it, which is what put the composer over the last
  // message. So this runs after every render and re-attaches only when the
  // nodes it watches change; the measurement itself is re-run on the layout
  // changes that move the composer without resizing it.
  const observedOverlapNodesRef = useRef<{
    overlay: HTMLDivElement | null;
    scroller: HTMLDivElement | null;
  }>({ overlay: null, scroller: null });
  const committedOverlapRef = useRef(0);
  const detachOverlapRef = useRef<(() => void) | null>(null);
  const overlapRef = useRef<{ sync: () => void; schedule: () => void } | null>(null);
  const syncComposerOverlap = useCallback(() => overlapRef.current?.sync(), []);

  // No dependency list on purpose: the nodes are read from refs, which React
  // cannot list, and the guard above the setter keeps it to once per change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const overlay = composerOverlayRef.current;
    const scrollContainer = scrollContainerRef.current;
    committedOverlapRef.current = composerScrollOverlapPaddingPx;
    const observed = observedOverlapNodesRef.current;
    if (observed.overlay === overlay && observed.scroller === scrollContainer) {
      // Same nodes: one deduplicated re-measure per render, so a first frame
      // measured before layout settled cannot stick.
      overlapRef.current?.schedule();
      return;
    }
    detachOverlapRef.current?.();
    detachOverlapRef.current = null;
    overlapRef.current = null;
    observedOverlapNodesRef.current = { overlay, scroller: scrollContainer };
    if (!overlay || !scrollContainer) {
      setComposerScrollOverlapPaddingPx(0);
      return;
    }

    // The scroller is border-box and fills its frame, so padding larger than
    // the room it has stretches the scroller and moves its own bottom edge
    // down. Measuring that edge fed the padding back into itself: one frame
    // with the composer measured high grew it past 200,000px, and it then
    // shrank a few hundred pixels per frame with the transcript blank. The
    // frame's edge does not move with the padding, and the padding never
    // needs to exceed the frame.
    const frame = scrollContainer.parentElement ?? scrollContainer;
    let frameId: number | null = null;
    const syncOverlap = (beforePaint = false) => {
      // A pane can finish resizing without scrolling. The next wheel event
      // belongs to the reader, even if the previous scroll was at another size.
      const previous = lastScrollViewportSizeRef.current;
      const height = scrollContainer.clientHeight;
      if (previous && height > previous.height && shouldAutoScrollRef.current) {
        // A taller viewport clamps the old bottom even before its scroll event.
        lastComposerScrollTopRef.current = Math.max(0, lastScrollHeightRef.current - height);
      }
      lastScrollViewportSizeRef.current = { width: scrollContainer.clientWidth, height };
      // Collapsing a row can remove the scroll range without a scroll event at the top.
      if (scrollContainer.clientHeight > 0 && scrollContainer.scrollHeight <= scrollContainer.clientHeight) {
        showComposer();
      }
      // On rotation both viewports shrink before the portrait frame reflows.
      // Only a visual viewport shorter than the layout can add keyboard overlap.
      const viewport = window.visualViewport;
      const occluded = viewport && Math.ceil(viewport.height + viewport.offsetTop) < window.innerHeight;
      const frameRect = frame.getBoundingClientRect();
      // Reserve the bottom-aligned composer even if measured partway through its slide.
      const overlayRect = overlay.getBoundingClientRect();
      const overlapPx = Math.min(
        getChatScrollObstructionPaddingPx({
          scrollContainerBottom: frameRect.bottom,
          composerOverlayTop: Math.min(overlayRect.top, frameRect.bottom - overlayRect.height),
          visualViewportHeight: occluded ? viewport.height : null,
          visualViewportOffsetTop: occluded ? viewport.offsetTop : null,
        }),
        Math.max(0, Math.floor(frameRect.height)),
      );
      // Keep focus reveals above the jump row without adding scrollable space.
      const bar = overlay.firstElementChild;
      scrollContainer.style.scrollPaddingBottom = bar instanceof HTMLElement && bar.classList.contains("chat-latest-bar")
        ? `${overlapPx + bar.offsetHeight}px` : "";
      // iOS can resolve the safe area just before paint. Commit larger
      // padding and the bottom pin together, without waiting another frame.
      // Smaller padding covers nothing, so it can wait: as the keyboard
      // closes, a commit here resizes the observed panes again (a
      // ResizeObserver loop).
      if (beforePaint && overlapPx > committedOverlapRef.current) {
        flushSync(() => setComposerScrollOverlapPaddingPx(overlapPx));
      } else {
        setComposerScrollOverlapPaddingPx(overlapPx);
      }
    };
    const scheduleSync = () => {
      if (frameId !== null) {
        return;
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        syncOverlap();
      });
    };
    overlapRef.current = { sync: syncOverlap, schedule: scheduleSync };

    // Include the composer in the very first bottom pin after a tab switch.
    syncOverlap();
    window.addEventListener("resize", scheduleSync);
    window.visualViewport?.addEventListener("resize", scheduleSync);
    window.visualViewport?.addEventListener("scroll", scheduleSync);
    const row = overlay.querySelector('[data-testid="chat-composer-text-row"]');
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
      const resize = entries.find(entry => entry.target === row);
      if (resize && !overlay.hasAttribute("data-expanded")) rememberComposerRow(resize.contentRect);
      // While typing, the editor can reflow again as its controls wrap.
      // Let those resize notifications settle together.
      if (entries.some(entry => entry.target === overlay) && !isChatInputFocused()) syncOverlap(true);
      else scheduleSync();
    });
    if (row) observer?.observe(row);
    observer?.observe(overlay);
    observer?.observe(scrollContainer);
    if (frame !== scrollContainer) {
      observer?.observe(frame);
    }

    detachOverlapRef.current = () => {
      observer?.disconnect();
      window.removeEventListener("resize", scheduleSync);
      window.visualViewport?.removeEventListener("resize", scheduleSync);
      window.visualViewport?.removeEventListener("scroll", scheduleSync);
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
    };
  });

  useEffect(
    () => () => {
      detachOverlapRef.current?.();
      detachOverlapRef.current = null;
      overlapRef.current = null;
      observedOverlapNodesRef.current = { overlay: null, scroller: null };
    },
    [],
  );

  // Reserve wrapped desktop text in the edit commit. A focused editor
  // defers ResizeObserver updates, which would cover the last reply for a frame.
  useLayoutEffect(() => {
    if (!touchLikeInput) syncComposerOverlap();
  }, [inputValue, syncComposerOverlap, touchLikeInput]);

  // A browser session moves the composer without resizing it, which a
  // ResizeObserver does not see.
  useEffect(() => {
    overlapRef.current?.schedule();
  }, [activeConversationId, browserSessionOpen, composerOverlayHeight]);

  return {
    browserModalBottomInset,
    chatScrollPaddingBottom,
    composerAutoHidden,
    composerOverlayHeight,
    handleScroll,
    nativeKeyboardOpen,
    syncComposerOverlap,
  };
}
