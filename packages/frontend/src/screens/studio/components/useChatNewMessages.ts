import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { isUnreadEligibleConversationMessage } from "../../../conversations/unreadCount";
import { isUUID } from "../../../utils/uuid";
import { hasNotScrolledUpFromPin } from "./useChatScrollOrchestration";
import type { ChatArrivalHistory } from "./chatScrollHistory";
import type { ChatMessage } from "../types";

const LIVE_BOTTOM_THRESHOLD_PX = 24;
/** How many frames the pill waits on the chat finding its place before it waits on the next render. */
const PLACE_LOOK_MAX_FRAMES = 300;

interface NewMessagesOptions {
  visitKey: string | null;
  routeKey: string;
  currentUserId: string | null;
  enabled: boolean;
  hasResolvedHistory: boolean;
  arrivalMessages: readonly ChatMessage[];
  arrivalHistoryRef?: RefObject<ChatArrivalHistory>;
  hasReplyDraft?: boolean;
  messageTargetActive: boolean;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  shouldAutoScrollRef: MutableRefObject<boolean>;
  pinnedScrollTopRef: RefObject<number | null>;
  composerOverlayRef?: RefObject<HTMLDivElement | null>;
  isReadingReady: (purpose?: "measure" | "display") => boolean;
  onJumpToLatest: () => void;
}

function draftCoversChat(options: NewMessagesOptions) {
  return options.composerOverlayRef?.current?.dataset.expanded === "true";
}

/**
 * The live reader sees the newest message: the chat is on screen, in its live
 * window, and scrolled to the bottom.
 */
function readerAtNewest(node: HTMLDivElement, options: NewMessagesOptions): boolean {
  if (draftCoversChat(options) || options.messageTargetActive || !options.hasResolvedHistory || !options.isReadingReady() || node.clientHeight <= 0
    || node.ownerDocument.visibilityState === "hidden" || node.closest('[hidden], [inert], [aria-hidden="true"]')
    || (window.history.state?.key ?? "default") !== options.routeKey) return false;
  return node.scrollHeight - node.clientHeight - node.scrollTop <= LIVE_BOTTOM_THRESHOLD_PX;
}

/** Tracks arrivals after the first authorized history read, independently from
 * the historical window being displayed. It never changes the reading position. */
export function useChatNewMessages(options: NewMessagesOptions) {
  const { visitKey, currentUserId, enabled, hasResolvedHistory, arrivalMessages, messageTargetActive,
    scrollContainerRef, shouldAutoScrollRef } = options;
  const scope = visitKey && currentUserId ? JSON.stringify([currentUserId, visitKey]) : null;
  const latest = useRef(options);
  latest.current = options;
  const lastScope = useRef<string | null>(null);
  const localHistory = useRef<ChatArrivalHistory>({});
  const history = options.arrivalHistoryRef ?? localHistory;
  const [pendingScope, setPendingScope] = useState<string | null>(null);

  useLayoutEffect(() => {
    const changed = lastScope.current !== scope;
    if (changed) {
      lastScope.current = scope;
      localHistory.current = {};
      setPendingScope(null);
    }
    if (!scope || !currentUserId || !hasResolvedHistory) return;
    const known = history.current.baseline;
    const persisted = arrivalMessages.filter(message => isUUID(message.id) && Number.isFinite(message.timestamp));
    if (!known || known.userId !== currentUserId) {
      // Keep the cutoff at the initial history read. Later events can arrive
      // out of order, including a reply just behind the viewer’s own message.
      history.current.baseline = {
        userId: currentUserId, pending: false,
        initialNewest: persisted.reduce((value, message) => Math.max(value, message.timestamp), -Infinity),
        seenContent: new Map(persisted.map(message => [message.id, Boolean(message.content.trim() || message.files?.length)])),
      };
      return;
    }
    // Restoring an off-bottom visit must preserve arrivals from before and
    // during the switch until that reader actually catches up.
    if (known.pending) setPendingScope(scope);
    let arrived = false;
    for (const message of persisted) {
      if (!isUnreadEligibleConversationMessage(message, currentUserId)) continue;
      const hadContent = known.seenContent.get(message.id);
      if (hadContent === true) continue;
      if (!(message.content.trim() || message.files?.length)) {
        known.seenContent.set(message.id, false);
        continue;
      }
      known.seenContent.set(message.id, true);
      // Persisted streaming rows can be blank in the initial baseline. Their
      // first content is new even when it predates the cutoff.
      if (hadContent === false || message.timestamp >= known.initialNewest) arrived = true;
    }
    const node = scrollContainerRef.current;
    // An arrival the reader already sees at the bottom is no news.
    if (arrived && enabled && node && readerAtNewest(node, latest.current)) return;
    if (arrived && (messageTargetActive || draftCoversChat(latest.current) || !shouldAutoScrollRef.current)) {
      known.pending = true;
      setPendingScope(scope);
    }
  }, [arrivalMessages, currentUserId, enabled, hasResolvedHistory, history, messageTargetActive, scope, scrollContainerRef, shouldAutoScrollRef]);

  // The visible live reader at the newest message has seen every arrival. It
  // gets there by scrolling, or without a scroll: the chat came back from its
  // Browser view (hidden, it noted a reply) already at the bottom, the
  // transcript resized under it, or its content grew (a reply, a row that
  // finished rendering). A chat that fits on screen never scrolls, and a reply
  // grows the content, not the scroller, so only a scroll or a resize of the
  // scroller left the pill over the newest turn of a chat at the bottom.
  // Live drafts grow in place before a saved message exists. Watch the
  // reading position throughout the stream, including a mid-reply scroll.
  const liveDraft = options.hasReplyDraft && !messageTargetActive;
  const [draftBelow, setDraftBelow] = useState<string | null>(null);
  const pending = Boolean(scope && (pendingScope === scope || liveDraft));
  const settle = useCallback(() => {
    const node = scrollContainerRef.current;
    const current = latest.current;
    if (!node || !scope || !current.enabled) return;
    if (current.visitKey !== visitKey || current.currentUserId !== currentUserId) return;
    const atNewest = readerAtNewest(node, current);
    if (atNewest) {
      if (history.current.baseline) history.current.baseline.pending = false;
      setPendingScope(null);
    }
    // A reply can grow for several frames without the reader leaving the
    // last bottom pin. Only movement above it warrants a live jump.
    const following = current.shouldAutoScrollRef.current ||
      hasNotScrolledUpFromPin(node, current.pinnedScrollTopRef.current);
    setDraftBelow(liveDraft && !atNewest && (draftCoversChat(current) || !following) ? scope : null);
  }, [currentUserId, history, liveDraft, scope, scrollContainerRef, visitKey]);
  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (!node || !scope || !enabled || !pending) return;
    settle();
    node.addEventListener("scroll", settle, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => settle());
    resize?.observe(node);
    const overlay = latest.current.composerOverlayRef?.current;
    if (overlay) resize?.observe(overlay);
    for (const child of Array.from(node.children)) resize?.observe(child);
    // A streaming reply changes the transcript many times a second: one look per frame.
    let frame: number | null = null;
    const settleOnce = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        settle();
      });
    };
    const grown = typeof MutationObserver === "undefined" ? null : new MutationObserver(settleOnce);
    grown?.observe(node, { childList: true, subtree: true, characterData: true });
    return () => {
      node.removeEventListener("scroll", settle);
      resize?.disconnect();
      grown?.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [enabled, pending, scope, scrollContainerRef, settle]);
  // The chat restores its place after it shows again (a frame or two later,
  // with no scroll when it lands where it was): each render asks again while
  // the pill is up, so it goes the moment the place is the newest message.
  useLayoutEffect(() => {
    if (pending) settle();
  });
  // Initial restoration can finish without a render, so poll briefly for it.
  // Later width changes suspend bottom measurements, not the visible notice.
  const placeFound = options.messageTargetActive || options.isReadingReady("display");
  const [, setPlaceLooks] = useState(0);
  useLayoutEffect(() => {
    if (!pending || !enabled || placeFound || typeof window.requestAnimationFrame !== "function") return;
    let frames = 0;
    let frame = window.requestAnimationFrame(function look() {
      const current = latest.current;
      if (current.messageTargetActive || current.isReadingReady("display")) {
        setPlaceLooks((looks) => looks + 1);
        return;
      }
      frames += 1;
      if (frames < PLACE_LOOK_MAX_FRAMES) frame = window.requestAnimationFrame(look);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [enabled, pending, placeFound]);

  const jumpToLatest = useCallback(() => {
    const current = latest.current;
    const node = current.scrollContainerRef.current;
    if (!current.enabled || !current.hasResolvedHistory || !node || (!current.messageTargetActive && !current.isReadingReady())
      || current.visitKey !== visitKey || current.currentUserId !== currentUserId
      || (window.history.state?.key ?? "default") !== current.routeKey) return;
    if (history.current.baseline) history.current.baseline.pending = false;
    current.onJumpToLatest();
    setPendingScope(null);
  }, [currentUserId, history, visitKey]);

  // A saved arrival takes precedence over any in-progress reply.
  const show = pending && enabled && hasResolvedHistory && placeFound;
  return {
    hasNewMessages: show && pendingScope === scope,
    replyInProgress: show && pendingScope !== scope && draftBelow === scope,
    jumpToLatest,
  };
}
