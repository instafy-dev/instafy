import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import type { BeforePrepend } from "../../../conversations/useConversationHistoryState";
import { isUuid } from "../../../conversations/conversationMessageUtils";
import { REPLY_DRAFT_ID_PREFIX } from "../../../conversations/replyDrafts";
import type { ChatMessage } from "../types";
import type { AiCredentialsGateState } from "./AiCredentialsStatusBubble";
import { chatScrollSnapshotKey, chatTranscriptPrefix, type ChatArrivalHistory, type ChatScrollHistoryVisit } from "./chatScrollHistory";
import { conversationLayoutKey } from "../../../workspace/workspaceTabPersistence";
import { chatScrollRows, firstRowBelow, trackChatScrollRows } from "./chatScrollRows";
import { desktopChatPosition } from "./desktopChatPosition";

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;
const SCROLL_CHECKPOINT_DELAY_MS = 250;
const HISTORY_SCROLL_ANCHOR_SETTLE_MS = 1_200;
const HISTORY_SCROLL_USER_MOVE_THRESHOLD_PX = 4;
// Auto-fill keeps pulling older pages while the window is underfilled, but it
// has to stop somewhere or a long thread would page itself in entirely. Page
// count is the wrong brake — an automation thread's command_execution run
// updates collapse to almost no rendered height, so three pages can add nothing
// visible while a normal thread would have filled in one. Brake on rendered
// progress instead: a page that fails to grow the scroll content by at least
// HISTORY_AUTO_FILL_MIN_PROGRESS_PX counts as stalled, and
// HISTORY_AUTO_FILL_MAX_STALLED_PAGES consecutive stalled pages stop the loop.
// HISTORY_AUTO_FILL_SAFETY_CAP_PAGES is the hard backstop that bounds a
// pathological thread which keeps growing just enough to look like progress, so
// the loop can never fetch unboundedly. Either brake marks auto-fill exhausted,
// which is what surfaces the manual "Load older messages" button.
const HISTORY_AUTO_FILL_SAFETY_CAP_PAGES = 15;
const HISTORY_AUTO_FILL_MAX_STALLED_PAGES = 2;
const HISTORY_AUTO_FILL_MIN_PROGRESS_PX = 4;
const HISTORY_UNDERFILL_THRESHOLD_PX = 4;
const CHAT_SCROLL_MESSAGE_SELECTOR = "[data-chat-scroll-message-id]";
const MAX_CHAT_SCROLL_SNAPSHOTS = 200;

function readTranscriptTopInset(node: HTMLDivElement): number {
  const inset = Number.parseFloat(getComputedStyle(node).scrollPaddingTop);
  return Number.isFinite(inset) ? Math.max(0, inset) : 0;
}

type MessageScrollAnchor = { messageId: string; offset: number; replyOffset?: number; readFraction?: number; draftId?: string; replyId?: string };

function readVisibleMessageAnchor(node: HTMLDivElement, beforePrepend = false, previous?: MessageScrollAnchor | null): MessageScrollAnchor | null {
  const rows = chatScrollRows(node);
  const viewport = node.getBoundingClientRect();
  const readableTop = viewport.top + readTranscriptTopInset(node);
  const first = firstRowBelow(rows, readableTop);
  if (!first) return null;
  const row = rows[first.index];
  const rect = first.rect;
  const messageId = row.dataset.chatScrollMessageId;
  // Prepending a step can fold a standalone answer into its turn. Its text
  // stays the same, but both the row identity and header height change.
  const reply = beforePrepend ? row.querySelector("[data-chat-reply-body]") : null;
  const tailId = rows[rows.length - 1]?.dataset.chatScrollMessageId;
  // WebKit can truncate a rewrapped position to whole pixels. Keep the
  // original fraction while the same row is within that rounding error.
  const read = Math.max(0, readableTop - rect.top);
  const fraction = previous?.messageId === messageId ? previous?.readFraction : undefined;
  return messageId && rect.top < viewport.bottom
    ? {
        messageId,
        // Keep the turn's row ID for this window. On relaunch we need the
        // saved reply inside it, even if it now belongs to a different row.
        replyId: messageId.startsWith("agent-job-thread:")
          ? row.querySelector<HTMLElement>("[data-chat-message-ids]")?.dataset.chatMessageIds?.split(" ").find(isUuid)
          : undefined,
        draftId: messageId.startsWith(REPLY_DRAFT_ID_PREFIX) ? messageId
          : tailId?.startsWith(REPLY_DRAFT_ID_PREFIX) ? tailId : undefined,
        offset: rect.top - viewport.top,
        replyOffset: reply ? reply.getBoundingClientRect().top - viewport.top : undefined,
        readFraction: fraction && Math.abs(read - fraction * rect.height) < 1
          ? fraction : rect.height > 0 ? read / rect.height : 0,
      }
    : null;
}

/**
 * Whether the reader has not scrolled up since the last bottom pin. Rows that
 * finish rendering after a pin grow the transcript without the reader moving,
 * and the browser reports the pin itself as a scroll event a frame later.
 * Measured from the new bottom, that echo looks like the reader scrolling up;
 * on a cold load it landed the newest message under the composer. Scroll
 * anchoring can also carry the view down when rows above it grow. Only a move
 * up from the pin is the reader leaving the bottom.
 */
export function hasNotScrolledUpFromPin(node: HTMLElement, pinnedScrollTop: number | null): boolean {
  return pinnedScrollTop !== null && node.scrollTop > pinnedScrollTop - 1;
}

function findMessageAnchorRow(node: HTMLDivElement, anchor: Pick<MessageScrollAnchor, "messageId">): HTMLElement | null {
  // Compare dataset values rather than interpolating arbitrary message IDs in a selector.
  for (const row of chatScrollRows(node)) {
    if (row.dataset.chatScrollMessageId === anchor.messageId) return row;
  }
  return null;
}

/**
 * The row of the message a chat is opened at. The answer of an agent's turn
 * has none of its own (messageContextPresentation.ts): its turn's row shows it.
 */
function findOpenedMessageRow(node: HTMLDivElement, messageId: string): HTMLElement | null {
  return findMessageAnchorRow(node, { messageId }) ?? findTurnRow(node, messageId);
}

function findTurnRow(node: HTMLDivElement, messageId: string): HTMLElement | null {
  for (const shown of node.querySelectorAll<HTMLElement>("[data-chat-message-ids]")) {
    if (shown.dataset.chatMessageIds?.split(" ").includes(messageId)) return shown.closest<HTMLElement>(CHAT_SCROLL_MESSAGE_SELECTOR);
  }
  return null;
}

type ScrollToBottomOptions = {
  behavior?: "auto" | "smooth";
  follow?: boolean;
};

type UseChatScrollControllerOptions = {
  activeConversationId: string | null;
  activeConversationControllerId?: string | null;
  historyVisit: ChatScrollHistoryVisit | null;
  pendingTab?: Omit<ChatScrollHistoryVisit, "key">;
  hasMoreHistory: boolean;
  isHistoryLoading: boolean;
  isInitialHistoryLoading?: boolean;
  loadOlderMessages: (beforePrepend: BeforePrepend, reason?: "restore") => void | Promise<unknown>;
  messages: ChatMessage[];
};

type UseChatAutoScrollSyncOptions = {
  followLatest?: boolean;
  aiOnboardingOpen: boolean;
  autoScrollSuspendedRef: MutableRefObject<boolean>;
  autoScrollPendingRef: MutableRefObject<boolean>;
  composerAutoHidden: boolean;
  composerOverlayHeight: number;
  /**
   * The transcript's bottom padding that keeps the newest message clear of the
   * composer. It settles a frame after the composer is measured.
   */
  composerScrollPaddingBottom?: string;
  credentialGateStateForBubble: AiCredentialsGateState | null;
  displayedMessages: ChatMessage[];
  isAssistantTyping: boolean;
  lastScrollHeightRef: MutableRefObject<number>;
  peerTypingLabel: string | null;
  scrollContainerRef: MutableRefObject<HTMLDivElement | null>;
  scrollToBottom: (options?: ScrollToBottomOptions) => void;
  shouldAutoScrollRef: MutableRefObject<boolean>;
};

type ConversationScrollSnapshot = {
  scrollTop: number;
  clientWidth: number;
  wasAtBottom: boolean;
  restoreFailed?: boolean;
  followedDraft?: { jobId: string; height: number; characters: number };
  anchor: MessageScrollAnchor | null;
  revealedMessageId: string | null;
  arrivals: ChatArrivalHistory;
};

// The same words can wrap very differently by the time the reader returns.
// Count rendered text across Markdown and shimmer spans without retaining the reply.
function readDraftEnd(body: Element | null, characters: number): number | undefined {
  if (!body || !characters) return;
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const length = text.textContent?.length ?? 0;
    if (characters <= length) {
      const range = body.ownerDocument.createRange();
      range.setStart(text, characters - 1);
      range.setEnd(text, characters);
      const rect = range.getBoundingClientRect();
      return rect.height ? rect.top - body.getBoundingClientRect().top : undefined;
    }
    characters -= length;
  }
}

// A previous visit may have used a different width without this scroller resizing.
function restoreScrollPosition(node: HTMLDivElement, snapshot: ConversationScrollSnapshot) {
  const maxScrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
  const row = snapshot.anchor && findMessageAnchorRow(node, snapshot.anchor);
  const anchor = row && snapshot.anchor ? { ...snapshot.anchor } : null;
  let target = snapshot.scrollTop;
  if (row && anchor) {
    const rect = row.getBoundingClientRect();
    if (snapshot.clientWidth !== node.clientWidth && anchor.readFraction) {
      anchor.offset = readTranscriptTopInset(node) - rect.height * anchor.readFraction;
    }
    target = node.scrollTop + rect.top - node.getBoundingClientRect().top - anchor.offset;
  } else if (snapshot.anchor && !snapshot.anchor.messageId.startsWith(REPLY_DRAFT_ID_PREFIX)) {
    // Saving a streamed answer replaces its temporary row in place.
    // Keep that offset. Only an evicted history row starts at the top.
    target = 0;
  }
  node.scrollTop = Math.max(0, Math.min(target, maxScrollTop));
  return anchor;
}

const conversationScrollSnapshots = new Map<string, ConversationScrollSnapshot>();

export function getConversationScrollAnchorMessageId(snapshotKey: string | null): string | null {
  const snapshot = snapshotKey ? conversationScrollSnapshots.get(snapshotKey) : null;
  return snapshot && !snapshot.wasAtBottom ? snapshot.anchor?.messageId ?? null : null;
}

export function useChatScrollController({
  activeConversationId,
  activeConversationControllerId,
  historyVisit,
  pendingTab,
  hasMoreHistory,
  isHistoryLoading,
  isInitialHistoryLoading = false,
  loadOlderMessages,
  messages,
}: UseChatScrollControllerOptions) {
  const scrollSnapshotKey = historyVisit?.conversationId === activeConversationId
    ? chatScrollSnapshotKey(historyVisit)
    : null;
  // Workspace selections start a new visit. Materialize the previous anchor
  // before layout, but always save under the new visit's own Back/Forward key.
  let anchorSnapshotKey = scrollSnapshotKey;
  const pending = !historyVisit && pendingTab?.conversationId === activeConversationId;
  const resume = pending ? pendingTab : historyVisit?.resume && scrollSnapshotKey &&
    !conversationScrollSnapshots.has(scrollSnapshotKey) ? historyVisit : null;
  if (resume) {
    const prefix = chatTranscriptPrefix(resume);
    anchorSnapshotKey = [...conversationScrollSnapshots.keys()].findLast(key => key.startsWith(prefix)) ?? scrollSnapshotKey;
  }
  const tab = pending ? pendingTab : scrollSnapshotKey ? historyVisit : null;
  const userId = tab && !tab.messageId && !tab.artifactId && !tab.jobId ? tab.userId : null;
  const projectId = tab?.projectId;
  const desktop = useMemo(() => userId && projectId && activeConversationId && activeConversationControllerId
    ? desktopChatPosition(userId, projectId, activeConversationId, activeConversationControllerId)
    : null, [userId, projectId, activeConversationId, activeConversationControllerId]);
  const [abandoned, setAbandoned] = useState<typeof desktop>(null);
  const [skipped, setSkipped] = useState<typeof desktop>(null);
  // A reply already running at launch can grow below a saved reading position.
  // An explicit jump discards even a partially loaded turn. A failed page,
  // on the other hand, can still restore a reply that's already present.
  const position = desktop === skipped || (anchorSnapshotKey && conversationScrollSnapshots.has(anchorSnapshotKey))
    ? undefined : desktop?.initial;
  const oldest = messages[0];
  // If the step that grouped a reply is unavailable, stop fetching but
  // still restore the reply itself when its page is already here.
  const restoringPosition = !!position && desktop !== abandoned && !isInitialHistoryLoading && (pending ||
    (hasMoreHistory && oldest && oldest.timestamp >= position.timestamp &&
      !messages.some(message => message.id === (position.turnStartId ?? position.anchor.messageId))));

  // Fetch only until the saved row is present. A missing row, a stalled
  // cursor or a failed request must not leave the chat obscured.
  const recovery = useRef<{ position: typeof position; requested: Set<string>; fetching: boolean } | null>(null);
  useEffect(() => {
    if (!restoringPosition) return;
    // Time out a stalled cursor, not a long sequence of successful reads.
    const timeout = window.setTimeout(() => setAbandoned(desktop), 8_000);
    return () => window.clearTimeout(timeout);
  }, [desktop, oldest?.id, restoringPosition]);
  useEffect(() => {
    if (!restoringPosition || pending || !oldest) return;
    if (!recovery.current || recovery.current.position !== position) {
      recovery.current = { position, requested: new Set(), fetching: false };
    }
    const { requested, fetching } = recovery.current;
    recovery.current.fetching = isHistoryLoading;
    if (isHistoryLoading || (!fetching && requested.has(oldest.id))) return;
    if (requested.has(oldest.id)) {
      setAbandoned(desktop);
      return;
    }
    requested.add(oldest.id);
    void Promise.resolve(loadOlderMessages(() => null, "restore")).catch(() => setAbandoned(desktop));
  }, [desktop, isHistoryLoading, loadOlderMessages, oldest, pending, position, restoringPosition]);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollContentNode, setScrollContentNode] = useState<HTMLDivElement | null>(null);
  const [layoutRevision, setLayoutRevision] = useState(0);
  const [historyWindowUnderfilled, setHistoryWindowUnderfilled] = useState(false);
  const [historyAutoFillExhausted, setHistoryAutoFillExhausted] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoScrollSuspendedRef = useRef(false);
  const shouldAutoScrollRef = useRef(true);
  const autoScrollPendingRef = useRef(false);
  const lastScrollHeightRef = useRef(0);
  const lastComposerScrollTopRef = useRef(0);
  // The scrollTop the last bottom pin wrote, until the reader scrolls up from it.
  const pinnedScrollTopRef = useRef<number | null>(null);
  const scrollAnimationFrameRef = useRef<number | null>(null);
  const scrollAnimationStartRef = useRef<number | null>(null);
  const scrollAnimationStartTopRef = useRef(0);
  const historyAutoFillRef = useRef<{
    snapshotKey: string | null;
    attempts: number;
    stalledPages: number;
    pendingPage: { messages: ChatMessage[]; scrollHeight: number } | null;
  }>({
    snapshotKey: null,
    attempts: 0,
    stalledPages: 0,
    pendingPage: null,
  });
  // Height is a fallback for windows without a visible message to anchor.
  const historyPaginationRef = useRef<{ pending: boolean; scrollHeight: number }>({
    pending: false,
    scrollHeight: 0,
  });
  // Only a committed, route/data-matched visit can own geometry. During route
  // hydration this is null, even if the old transcript is still on screen.
  const arrivalHistoryRef = useRef<ChatArrivalHistory>({});
  const activeSnapshotKeyRef = useRef<string | null>(null);
  const activeMessageTargetRef = useRef<string | null>(null);
  const pendingMessageTargetRef = useRef<string | null>(null);
  const restoredSnapshotKeyRef = useRef<string | null>(null);
  const restoringInitialHistoryRef = useRef(false);
  const restoreFailedRef = useRef(false);
  const historyScrollAnchorRef = useRef<{
    node: HTMLDivElement | null;
    baseScrollTop: number;
    baseScrollHeight: number;
    appliedScrollTop: number;
    timeoutId: number | null;
    messageAnchor: MessageScrollAnchor | null;
  }>({
    node: null,
    baseScrollTop: 0,
    baseScrollHeight: 0,
    appliedScrollTop: 0,
    timeoutId: null,
    messageAnchor: null,
  });

  // The browser can clamp the reader to the bottom before ResizeObserver
  // runs. That transient position must not overwrite the row or clear a notice.
  const awaitingReflow = useCallback(() => {
    const key = activeSnapshotKeyRef.current;
    const snapshot = key ? conversationScrollSnapshots.get(key) : null;
    return snapshot?.anchor && typeof ResizeObserver !== "undefined" &&
      snapshot.clientWidth !== scrollContainerRef.current?.clientWidth;
  }, []);

  const [aboveLatest, setAboveLatest] = useState(false);
  const saveCurrentConversationScrollSnapshot = useCallback((leaving = false, pendingJobId?: string | null) => {
    const snapshotKey = activeSnapshotKeyRef.current;
    const node = scrollContainerRef.current;
    if (!snapshotKey || !node || node.clientHeight <= 0 || restoringInitialHistoryRef.current || pendingMessageTargetRef.current || autoScrollSuspendedRef.current || autoScrollPendingRef.current) {
      return;
    }
    if (awaitingReflow()) return;
    const distanceFromBottom = node.scrollHeight - (node.scrollTop + node.clientHeight);
    // A terminal event can remove the draft one render before the saved
    // message arrives. The shorter transcript can clamp the reader to the
    // bottom even when the first visible row is above that draft.
    const prior = conversationScrollSnapshots.get(snapshotKey);
    if (distanceFromBottom <= 1 && prior?.anchor?.draftId &&
        prior.scrollTop > node.scrollTop && !findMessageAnchorRow(node, { messageId: prior.anchor.draftId })) return;
    // Not scrolled up from our own pin while following: the transcript grew
    // below the reader, who never left the bottom. Saving that as a reading
    // position made the next render restore it and stop following.
    const stillPinned = shouldAutoScrollRef.current && pinnedScrollTopRef.current !== null &&
      (hasNotScrolledUpFromPin(node, pinnedScrollTopRef.current) ||
        (node.scrollTop > 0 && node.scrollTop === lastComposerScrollTopRef.current));
    const followsBottom = !activeMessageTargetRef.current
      && (distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX || stillPinned);
    if (!followsBottom) restoreFailedRef.current = false;
    setAboveLatest(!followsBottom && !activeMessageTargetRef.current);
    // Only measure the draft on departure, never on every token or scroll.
    const departingAtBottom = leaving && followsBottom;
    const draft = departingAtBottom
      ? node.querySelector<HTMLElement>(`[data-chat-scroll-message-id^="${REPLY_DRAFT_ID_PREFIX}"], [data-chat-draft-job-id]`) : null;
    // Before the first word, remember the job with zero characters read.
    const jobId = draft?.dataset.chatDraftJobId ??
      draft?.dataset.chatScrollMessageId?.slice(REPLY_DRAFT_ID_PREFIX.length) ?? pendingJobId;
    conversationScrollSnapshots.delete(snapshotKey);
    conversationScrollSnapshots.set(snapshotKey, {
      scrollTop: node.scrollTop,
      clientWidth: node.clientWidth,
      wasAtBottom: followsBottom,
      restoreFailed: restoreFailedRef.current,
      followedDraft: departingAtBottom && jobId ? {
        jobId,
        height: draft?.getBoundingClientRect().height ?? 0,
        characters: draft?.querySelector("[data-chat-reply-body]")?.textContent?.length ?? 0,
      } : undefined,
      // Offscreen rows may rewrap after a turn. Keep the unrounded
      // fraction from the active anchor through that second correction.
      anchor: followsBottom ? null : readVisibleMessageAnchor(node, historyPaginationRef.current.pending,
        historyScrollAnchorRef.current.messageAnchor ?? prior?.anchor),
      revealedMessageId: activeMessageTargetRef.current,
      arrivals: arrivalHistoryRef.current,
    });
    if (conversationScrollSnapshots.size > MAX_CHAT_SCROLL_SNAPSHOTS) {
      const oldest = conversationScrollSnapshots.keys().next().value;
      if (oldest) conversationScrollSnapshots.delete(oldest);
    }
  }, [awaitingReflow]);

  const cancelScrollAnimation = useCallback(() => {
    if (scrollAnimationFrameRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(scrollAnimationFrameRef.current);
    }
    scrollAnimationFrameRef.current = null;
    scrollAnimationStartRef.current = null;
    autoScrollPendingRef.current = false;
  }, []);

  const setAutoScrollSuspended = useCallback(
    (suspended: boolean) => {
      const wasSuspended = autoScrollSuspendedRef.current;
      autoScrollSuspendedRef.current = suspended;
      if (!suspended) {
        // A revisited target has already been revealed, but its saved reading
        // position still needs restoring after the mobile placeholder releases.
        if (wasSuspended && (pendingMessageTargetRef.current || restoringInitialHistoryRef.current)) {
          setLayoutRevision((revision) => revision + 1);
        }
        return;
      }
      cancelScrollAnimation();
      shouldAutoScrollRef.current = false;
    },
    [cancelScrollAnimation],
  );

  const clearHistoryScrollAnchor = useCallback(() => {
    const anchor = historyScrollAnchorRef.current;
    if (anchor.timeoutId !== null && typeof window !== "undefined") {
      window.clearTimeout(anchor.timeoutId);
    }
    if (anchor.messageAnchor) anchor.node?.style.removeProperty("overflow-anchor");
    historyScrollAnchorRef.current = {
      node: null,
      baseScrollTop: 0,
      baseScrollHeight: 0,
      appliedScrollTop: 0,
      timeoutId: null,
      messageAnchor: null,
    };
  }, []);

  const measureHistoryWindowUnderfill = useCallback(() => {
    const node = scrollContainerRef.current;
    const underfilled = Boolean(
      node && node.scrollHeight <= node.clientHeight + HISTORY_UNDERFILL_THRESHOLD_PX,
    );
    setHistoryWindowUnderfilled((current) => (current === underfilled ? current : underfilled));
    return underfilled;
  }, []);

  const applyHistoryScrollAnchor = useCallback((widthChanged = false) => {
    const node = scrollContainerRef.current;
    const anchor = historyScrollAnchorRef.current;
    if (!node || node !== anchor.node) {
      return false;
    }

    if (Math.abs(node.scrollTop - anchor.appliedScrollTop) > HISTORY_SCROLL_USER_MOVE_THRESHOLD_PX) {
      clearHistoryScrollAnchor();
      return false;
    }

    const { messageAnchor } = anchor;
    const own = messageAnchor && findMessageAnchorRow(node, messageAnchor);
    const reply = !own && messageAnchor?.replyOffset !== undefined
      ? findTurnRow(node, messageAnchor.messageId)?.querySelector("[data-chat-reply-body]")
      : null;
    const row = (own ?? reply)?.getBoundingClientRect();
    if (messageAnchor && !row) {
      clearHistoryScrollAnchor();
      return false;
    }
    // Halfway through a long reply, the old pixel offset can exceed the
    // entire rewrapped row. Keep the same fraction visible on rotation.
    const offsetKey = reply ? "replyOffset" : "offset";
    if (widthChanged && row && messageAnchor?.readFraction) {
      messageAnchor[offsetKey] = readTranscriptTopInset(node) - row.height * messageAnchor.readFraction;
    }
    const offset = messageAnchor?.[offsetKey];
    const delta = row && offset !== undefined
      ? row.top - node.getBoundingClientRect().top - offset
      : anchor.baseScrollTop + Math.max(0, node.scrollHeight - anchor.baseScrollHeight) - node.scrollTop;
    if (Math.abs(delta) >= 0.5) node.scrollTop += delta;
    anchor.appliedScrollTop = node.scrollTop;
    // The correction's scroll event must not hide the mobile composer.
    lastComposerScrollTopRef.current = node.scrollTop;
    lastScrollHeightRef.current = node.scrollHeight;
    return true;
  }, [clearHistoryScrollAnchor]);

  const startHistoryScrollAnchor = useCallback((node: HTMLDivElement, messageAnchor: MessageScrollAnchor | null = null) => {
    clearHistoryScrollAnchor();
    // While we hold the message offset, Chromium can independently anchor a
    // line inside the reply and shift the reader as Markdown finishes layout.
    if (messageAnchor) node.style.setProperty("overflow-anchor", "none");
    historyScrollAnchorRef.current = {
      node,
      baseScrollTop: node.scrollTop,
      baseScrollHeight: node.scrollHeight,
      appliedScrollTop: node.scrollTop,
      messageAnchor,
      timeoutId:
        typeof window !== "undefined"
          ? window.setTimeout(() => {
              clearHistoryScrollAnchor();
            }, HISTORY_SCROLL_ANCHOR_SETTLE_MS)
          : null,
    };
  }, [clearHistoryScrollAnchor]);

  const scrollToBottom = useCallback((options?: ScrollToBottomOptions) => {
    const node = scrollContainerRef.current;
    if (!node || !activeSnapshotKeyRef.current || activeMessageTargetRef.current || pendingMessageTargetRef.current) {
      return;
    }
    if (autoScrollSuspendedRef.current) {
      cancelScrollAnimation();
      return;
    }
    if (autoScrollPendingRef.current) {
      return;
    }
    // Even a pin just before a swipe starts can echo mid-drag on WebKit,
    // briefly hiding the live jump button. Explicit jumps still take effect.
    if (options?.follow && touchScrollIdleRef.current) return;

    cancelScrollAnimation();

    const targetTop = Math.max(0, node.scrollHeight - node.clientHeight);
    const currentTop = node.scrollTop;

    // WebKit can report an earlier pin after the next one. Remember that
    // bottom for the scroll handler even if removing a draft briefly clamped
    // the transcript to a smaller offset before the saved reply arrived.
    const pin = pinnedScrollTopRef.current;
    // A taller viewport already has its own keyboard-clamped bottom.
    if (shouldAutoScrollRef.current && pin !== null && pin > lastComposerScrollTopRef.current &&
        pin !== targetTop && Math.abs(pin + node.clientHeight - lastScrollHeightRef.current) < 1) {
      lastComposerScrollTopRef.current = pin;
    }
    if (Math.abs(targetTop - currentTop) < 1) {
      node.scrollTop = targetTop;
      pinnedScrollTopRef.current = node.scrollTop;
      lastScrollHeightRef.current = node.scrollHeight;
      autoScrollPendingRef.current = false;
      return;
    }

    autoScrollPendingRef.current = true;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior = options?.behavior ?? "auto";

    const complete = (finalNode: HTMLDivElement) => {
      autoScrollPendingRef.current = false;
      pinnedScrollTopRef.current = finalNode.scrollTop;
      lastScrollHeightRef.current = finalNode.scrollHeight;
      saveCurrentConversationScrollSnapshot();
      cancelScrollAnimation();
    };

    if (
      behavior === "auto" ||
      prefersReducedMotion ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      typeof window.cancelAnimationFrame !== "function"
    ) {
      node.scrollTop = targetTop;
      complete(node);
      return;
    }

    const duration = 360;
    const startTime =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    scrollAnimationStartRef.current = startTime;
    scrollAnimationStartTopRef.current = currentTop;

    const animate = (time: number) => {
      const container = scrollContainerRef.current;
      if (!container || !activeSnapshotKeyRef.current || autoScrollSuspendedRef.current) {
        cancelScrollAnimation();
        return;
      }
      const elapsed = time - (scrollAnimationStartRef.current ?? startTime);
      const progress = Math.min(elapsed / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const latestTarget = Math.max(0, container.scrollHeight - container.clientHeight);
      const startTop = scrollAnimationStartTopRef.current ?? container.scrollTop;
      container.scrollTop = startTop + (latestTarget - startTop) * eased;

      if (progress < 1) {
        scrollAnimationFrameRef.current = window.requestAnimationFrame(animate);
      } else {
        container.scrollTop = latestTarget;
        complete(container);
      }
    };

    scrollAnimationFrameRef.current = window.requestAnimationFrame(animate);
  }, [cancelScrollAnimation, saveCurrentConversationScrollSnapshot]);

  // Coming back to a finished reply via its tab should match View on its
  // notice. A step from a still-running job must keep following the draft.
  const readVisitSnapshot = useCallback((node: HTMLDivElement | null) => {
    const snapshot = anchorSnapshotKey ? conversationScrollSnapshots.get(anchorSnapshotKey) : null;
    const draft = snapshot ? snapshot.followedDraft : desktop?.draft;
    if (!node || !draft || (snapshot && anchorSnapshotKey === scrollSnapshotKey)) return snapshot;
    const latest = messages.findLast(message => message.role === "assistant");
    const jobId = latest?.metadata?.jobId;
    if (typeof jobId !== "string") return snapshot;
    if ("jobId" in draft ? draft.jobId !== jobId : draft.draftKey !== conversationLayoutKey(jobId)) return snapshot;
    // On cold load a progress update can sort after the answer from the same job.
    const reply = messages.findLast(message =>
      message.role === "assistant" && message.metadata?.jobId === jobId && message.metadata.outcome === "succeeded")
      ?? (snapshot && historyVisit?.resume === "reply" ? latest : undefined);
    if (!reply) return snapshot;
    const row = findOpenedMessageRow(node, reply.id);
    const messageId = row?.dataset.chatScrollMessageId;
    if (!row || !messageId) return snapshot;
    const body = row.querySelector("[data-chat-reply-body]");
    const inset = body ? body.getBoundingClientRect().top - row.getBoundingClientRect().top : 0;
    const end = readDraftEnd(body, draft.characters) ?? draft.height;
    const offset = readTranscriptTopInset(node) - inset - Math.max(0, end - node.clientHeight / 3);
    return {
      ...(snapshot ?? { clientWidth: node.clientWidth, scrollTop: 0, arrivals: { pending: true }, revealedMessageId: null }),
      wasAtBottom: false, anchor: { messageId, offset },
    };
  }, [anchorSnapshotKey, scrollSnapshotKey, historyVisit?.resume, messages, desktop]);

  // The selected tab mounts before Router publishes its push. Its composer
  // can reflow on another commit with the same messages. Position each such
  // layout without saving anything under the previous visit.
  useLayoutEffect(() => {
    if (!pending || isInitialHistoryLoading || autoScrollSuspendedRef.current) return;
    const node = scrollContainerRef.current;
    if (!node || node.clientHeight <= 0) return;
    const snapshot = readVisitSnapshot(node);
    if (!snapshot || snapshot.wasAtBottom) node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
    else restoreScrollPosition(node, snapshot);
    lastComposerScrollTopRef.current = node.scrollTop;
  });

  useLayoutEffect(() => {
    const conversationChanged = restoredSnapshotKeyRef.current !== scrollSnapshotKey;
    activeSnapshotKeyRef.current = scrollSnapshotKey;
    activeMessageTargetRef.current = historyVisit?.messageId ?? null;
    restoredSnapshotKeyRef.current = scrollSnapshotKey;
    if (conversationChanged) {
      setAboveLatest(false);
      const requestedMessageId = activeMessageTargetRef.current;
      const saved = scrollSnapshotKey ? conversationScrollSnapshots.get(scrollSnapshotKey) : null;
      // A placeholder's bottom position must never count as having revealed
      // an explicit target. Only snapshots captured after that reveal can
      // restore a later reading position on Back/Forward.
      pendingMessageTargetRef.current = scrollSnapshotKey && requestedMessageId && saved?.revealedMessageId !== requestedMessageId
        ? requestedMessageId : null;
      pinnedScrollTopRef.current = null;
      historyPaginationRef.current = { pending: false, scrollHeight: 0 };
      clearHistoryScrollAnchor();
      cancelScrollAnimation();
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      setHighlightedMessageId(null);
    }
    const node = scrollContainerRef.current;
    let snapshot = readVisitSnapshot(node);
    if (!snapshot && position && node) {
      const rowId = findOpenedMessageRow(node, position.anchor.messageId)?.dataset.chatScrollMessageId;
      if (rowId) snapshot = {
        ...position, anchor: { ...position.anchor, messageId: rowId },
        wasAtBottom: false, scrollTop: 0, arrivals: { pending: position.unread === true }, revealedMessageId: null,
      };
    }
    if (conversationChanged) {
      arrivalHistoryRef.current = snapshot && !snapshot.wasAtBottom ? snapshot.arrivals : {};
    }
    if (!node || !scrollSnapshotKey) {
      cancelScrollAnimation();
      shouldAutoScrollRef.current = false;
      autoScrollPendingRef.current = true;
      restoringInitialHistoryRef.current = true;
      return;
    }
    measureHistoryWindowUnderfill();

    if (autoScrollSuspendedRef.current) {
      cancelScrollAnimation();
      shouldAutoScrollRef.current = false;
      lastScrollHeightRef.current = node.scrollHeight;
      return;
    }

    if (isInitialHistoryLoading || restoringPosition || node.clientHeight <= 0) {
      cancelScrollAnimation();
      shouldAutoScrollRef.current = false;
      // Neither hydration placeholders nor hidden panels are a reading position.
      autoScrollPendingRef.current = true;
      restoringInitialHistoryRef.current = true;
      return;
    }
    const targetMessageId = pendingMessageTargetRef.current;
    if (targetMessageId) {
      cancelScrollAnimation();
      shouldAutoScrollRef.current = false;
      const row = findOpenedMessageRow(node, targetMessageId);
      const rowId = row?.dataset.chatScrollMessageId;
      if (!row || !rowId || row.dataset.chatRowDeferred === "true") {
        autoScrollPendingRef.current = true;
        restoringInitialHistoryRef.current = true;
        return;
      }
      const anchor = { messageId: rowId, offset: readTranscriptTopInset(node) + 24 };
      restoringInitialHistoryRef.current = false;
      node.scrollTop = Math.max(0, Math.min(
        node.scrollTop + row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset,
        node.scrollHeight - node.clientHeight,
      ));
      lastScrollHeightRef.current = node.scrollHeight;
      pendingMessageTargetRef.current = null;
      startHistoryScrollAnchor(node, anchor);
      saveCurrentConversationScrollSnapshot();
      setHighlightedMessageId(rowId);
      highlightTimerRef.current = setTimeout(() => setHighlightedMessageId(null), 3_000);
      // Selecting a search result unmounts its focused button. Give that empty
      // focus position a destination without overriding a control the reader
      // deliberately focused while this message's context was loading.
      const ownerDocument = row.ownerDocument;
      const focusedElement = ownerDocument.activeElement;
      if (!focusedElement || focusedElement === ownerDocument.body || focusedElement === ownerDocument.documentElement) {
        row.focus({ preventScroll: true });
      }
      return;
    }
    if (!conversationChanged && !restoringInitialHistoryRef.current) {
      // Pagination already owns its prepend/settle correction. Otherwise only
      // reanchor a reader; normal new-message bottom-following stays with the
      // existing scroll synchronizer.
      if (historyPaginationRef.current.pending) return;
      if (historyScrollAnchorRef.current.node) {
        if (!historyScrollAnchorRef.current.messageAnchor) {
          applyHistoryScrollAnchor();
          return;
        }
        clearHistoryScrollAnchor();
      }
      if (!snapshot?.anchor || snapshot.wasAtBottom) return;
    }
    restoringInitialHistoryRef.current = false;
    if (historyPaginationRef.current.pending) return;
    // A stalled restore can expose the bottom without the reader choosing it.
    restoreFailedRef.current = snapshot ? !!snapshot.restoreFailed : !!position && desktop === abandoned;
    if (!snapshot || snapshot.wasAtBottom) {
      cancelScrollAnimation();
      if (activeMessageTargetRef.current) {
        shouldAutoScrollRef.current = false;
        node.scrollTop = Math.max(0, Math.min(snapshot?.scrollTop ?? node.scrollTop, node.scrollHeight - node.clientHeight));
        lastScrollHeightRef.current = node.scrollHeight;
        return;
      }
      shouldAutoScrollRef.current = true;
      scrollToBottom({ behavior: "auto" });
      return;
    }

    cancelScrollAnimation();
    shouldAutoScrollRef.current = false;
    const anchor = restoreScrollPosition(node, snapshot);
    lastComposerScrollTopRef.current = node.scrollTop;
    lastScrollHeightRef.current = node.scrollHeight;
    if (anchor) {
      // The saved row can arrive after this visit established its baseline.
      if (snapshot.arrivals.pending) arrivalHistoryRef.current.pending = true;
      startHistoryScrollAnchor(node, anchor);
    } else if (snapshot.anchor?.messageId.startsWith(REPLY_DRAFT_ID_PREFIX)) {
      startHistoryScrollAnchor(node, readVisibleMessageAnchor(node));
    }
    if (anchorSnapshotKey === scrollSnapshotKey) snapshot.clientWidth = node.clientWidth;
    saveCurrentConversationScrollSnapshot();
  }, [scrollSnapshotKey, anchorSnapshotKey, position, desktop, abandoned, restoringPosition, historyVisit?.messageId, readVisitSnapshot, applyHistoryScrollAnchor, cancelScrollAnimation, clearHistoryScrollAnchor, isInitialHistoryLoading, layoutRevision, measureHistoryWindowUnderfill, saveCurrentConversationScrollSnapshot, scrollToBottom, startHistoryScrollAnchor]);

  useEffect(() => () => { if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current); }, []);

  const handleScrollContentRef = useCallback((node: HTMLDivElement | null) => {
    setScrollContentNode(node);
  }, []);

  const scheduleCheckpoint = useRef<(() => void) | null>(null);
  const touchScrollIdleRef = useRef<Promise<void> | null>(null);
  const requestOlderMessages = useCallback(() => {
    if (!activeSnapshotKeyRef.current || restoringInitialHistoryRef.current || !hasMoreHistory || isHistoryLoading) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container || historyPaginationRef.current.pending) {
      return;
    }
    const request = {
      pending: true,
      scrollHeight: container.scrollHeight,
    };
    historyPaginationRef.current = request;
    shouldAutoScrollRef.current = false;
    const result = loadOlderMessages(() => touchScrollIdleRef.current);
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => {
        if (historyPaginationRef.current === request) {
          historyPaginationRef.current = { pending: false, scrollHeight: 0 };
          setHistoryAutoFillExhausted(true);
        }
      });
    }
  }, [hasMoreHistory, isHistoryLoading, loadOlderMessages]);

  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (!node) {
      return;
    }
    measureHistoryWindowUnderfill();
    lastScrollHeightRef.current = node.scrollHeight;
    return () => {
      cancelScrollAnimation();
      clearHistoryScrollAnchor();
    };
  }, [cancelScrollAnimation, clearHistoryScrollAnchor, measureHistoryWindowUnderfill]);

  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!node) {
      return;
    }
    // WebKit can overwrite a prepend's scrollTop correction on the next native
    // scroll frame. Fetch during the swipe but wait to insert until momentum ends.
    let touching = false;
    let timer: number | undefined;
    let finish: (() => void) | undefined;
    const settle = () => {
      if (touching || !finish) return;
      window.clearTimeout(timer);
      finish();
      finish = undefined;
      touchScrollIdleRef.current = null;
      // A stationary tap can outlast the final token.
      if (!events.signal.aborted && shouldAutoScrollRef.current &&
          hasNotScrolledUpFromPin(node, pinnedScrollTopRef.current) && node.scrollTop + node.clientHeight < node.scrollHeight) {
        scrollToBottom();
      }
    };
    // WebKit can echo the last bottom it reported after several new pins
    // have already been written. Correct that exact echo before the composer's
    // scroll handler mistakes it for the reader scrolling up.
    let reportedBottom: number | null = null;
    const forgetBottom = () => { reportedBottom = null; };
    const checkBottom = (event: Event) => {
      if (event.target !== node) return;
      const pin = pinnedScrollTopRef.current;
      const top = node.scrollTop;
      const echo = top === reportedBottom && pin !== null && top < pin;
      reportedBottom = top === pin && top > 0 ? top : null;
      if (echo && shouldAutoScrollRef.current) scrollToBottom({ follow: true });
    };
    const start = () => {
      forgetBottom();
      touching = true;
      window.clearTimeout(timer);
      touchScrollIdleRef.current ??= new Promise<void>(resolve => { finish = resolve; });
    };
    const scheduleSettle = () => {
      if (touching || !finish) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, 120);
    };
    const end = (event: TouchEvent) => {
      if (!finish) return;
      touching = event.touches.length > 0;
      scheduleSettle();
    };
    const handleScroll = () => {
      scheduleSettle();
      if (autoScrollPendingRef.current) {
        return;
      }
      // This is the one snapshot per scroll, including momentum and
      // programmatic scrolls. Only installed clients also write to storage.
      saveCurrentConversationScrollSnapshot();
      if (desktop) scheduleCheckpoint.current?.();
    };
    const events = new AbortController();
    const options = { passive: true, signal: events.signal };
    // The last finger can belong to a second touch outside the transcript.
    const touchOptions = { ...options, capture: true };
    node.addEventListener("scroll", checkBottom, touchOptions);
    node.addEventListener("wheel", forgetBottom, touchOptions);
    node.addEventListener("pointerdown", forgetBottom, touchOptions);
    node.addEventListener("keydown", forgetBottom, touchOptions);
    node.addEventListener("touchstart", start, touchOptions);
    window.addEventListener("touchend", end, touchOptions);
    window.addEventListener("touchcancel", end, touchOptions);
    const stopTrackingRows = trackChatScrollRows(node);
    node.addEventListener("scroll", handleScroll, options);
    node.addEventListener("scrollend", settle, options);
    return () => {
      stopTrackingRows();
      events.abort();
      touching = false;
      settle();
    };
  }, [desktop, saveCurrentConversationScrollSnapshot, scrollContentNode, scrollSnapshotKey, scrollToBottom]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleNavigationSnapshot = () => {
      saveCurrentConversationScrollSnapshot();
    };
    window.addEventListener("popstate", handleNavigationSnapshot, { capture: true });
    window.addEventListener("pagehide", handleNavigationSnapshot, { capture: true });
    return () => {
      window.removeEventListener("popstate", handleNavigationSnapshot, { capture: true });
      window.removeEventListener("pagehide", handleNavigationSnapshot, { capture: true });
    };
  }, [saveCurrentConversationScrollSnapshot]);

  const latestMessages = useRef(messages);
  useEffect(() => { latestMessages.current = messages; }, [messages]);
  useEffect(() => {
    if (typeof window === "undefined" || !scrollSnapshotKey) {
      return;
    }
    const persist = () => {
      const snapshot = conversationScrollSnapshots.get(scrollSnapshotKey);
      if (snapshot && !snapshot.restoreFailed) desktop?.save(snapshot, latestMessages.current);
    };
    // One trailing checkpoint after layout changes, or at most one per
    // 250ms during ongoing activity. An unchanged chat has no ticking clock.
    let timer: number | null = null;
    const checkpoint = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      if (activeSnapshotKeyRef.current !== scrollSnapshotKey) return;
      saveCurrentConversationScrollSnapshot();
      persist();
    };
    scheduleCheckpoint.current = () => {
      timer ??= window.setTimeout(checkpoint, SCROLL_CHECKPOINT_DELAY_MS);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") checkpoint();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", persist);
    return () => {
      scheduleCheckpoint.current = null;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", persist);
      persist();
    };
  }, [desktop, scrollSnapshotKey, saveCurrentConversationScrollSnapshot]);

  useEffect(() => {
    scheduleCheckpoint.current?.();
  }, [desktop, scrollSnapshotKey, scrollContentNode, isInitialHistoryLoading, messages]);

  useLayoutEffect(() => {
    if (!scrollContentNode || typeof ResizeObserver === "undefined") {
      return;
    }

    let frameId: number | null = null;
    const syncBottomState = () => {
      frameId = null;
      const node = scrollContainerRef.current;
      if (!node || !activeSnapshotKeyRef.current || node.clientHeight <= 0) return;
      if (restoringInitialHistoryRef.current) {
        setLayoutRevision((revision) => revision + 1);
        return;
      }
      if (autoScrollPendingRef.current) {
        return;
      }
      measureHistoryWindowUnderfill();
      if (applyHistoryScrollAnchor()) {
        return;
      }
      if (autoScrollSuspendedRef.current || activeMessageTargetRef.current) {
        shouldAutoScrollRef.current = false;
        lastScrollHeightRef.current = node.scrollHeight;
        return;
      }
      const distanceFromBottom = node.scrollHeight - (node.scrollTop + node.clientHeight);
      const isNearBottom = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
      if (isNearBottom) {
        shouldAutoScrollRef.current = true;
      }
      if (!shouldAutoScrollRef.current) {
        lastScrollHeightRef.current = node.scrollHeight;
        return;
      }
      scrollToBottom({ follow: true });
    };

    const scheduleSync = () => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        syncBottomState();
        return;
      }
      if (frameId !== null) {
        return;
      }
      frameId = window.requestAnimationFrame(syncBottomState);
    };

    const observer = new ResizeObserver(() => {
      scheduleCheckpoint.current?.();
      // Correct width changes before paint, including a rotation that clamped
      // the browser to the bottom.
      const node = scrollContainerRef.current;
      const key = activeSnapshotKeyRef.current;
      const snapshot = key ? conversationScrollSnapshots.get(key) : null;
      if (node && node.clientHeight > 0 && snapshot?.anchor && snapshot.clientWidth !== node.clientWidth
          && !autoScrollSuspendedRef.current && !autoScrollPendingRef.current) {
        snapshot.clientWidth = node.clientWidth;
        shouldAutoScrollRef.current = false;
        startHistoryScrollAnchor(node, snapshot.anchor);
        applyHistoryScrollAnchor(true);
      } else if (historyScrollAnchorRef.current.messageAnchor) {
        // Rows above a restored reply can grow before its first paint.
        applyHistoryScrollAnchor();
      }
      // Pin before paint in either direction. On rotation WebKit can leave
      // scrollTop beyond the new bottom for a frame after text reflows.
      if (node && shouldAutoScrollRef.current && hasNotScrolledUpFromPin(node, pinnedScrollTopRef.current) &&
          (node.scrollHeight > lastScrollHeightRef.current || Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) >= 1)) {
        if (frameId !== null) window.cancelAnimationFrame(frameId);
        syncBottomState();
      } else {
        scheduleSync();
      }
    });
    observer.observe(scrollContentNode);
    // A docked/hidden transcript can regain a viewport without changing content.
    if (scrollContainerRef.current) observer.observe(scrollContainerRef.current);

    return () => {
      observer.disconnect();
      if (frameId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [applyHistoryScrollAnchor, measureHistoryWindowUnderfill, scrollContentNode, scrollToBottom, startHistoryScrollAnchor]);

  useLayoutEffect(() => {
    if (!historyPaginationRef.current.pending || isHistoryLoading) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      historyPaginationRef.current = { pending: false, scrollHeight: 0 };
      return;
    }
    const { scrollHeight } = historyPaginationRef.current;
    historyPaginationRef.current = { pending: false, scrollHeight: 0 };
    // A failed fetchNextPage can resolve without integrating a page. Keep
    // the saved rows readable and offer the existing manual retry.
    if (historyAutoFillRef.current.pendingPage?.messages === messages) {
      setHistoryAutoFillExhausted(true);
    }
    // The boundary captured the reader's position just before React inserted
    // the page. Only correct what the browser hasn't already anchored, even
    // if a reply below the reader grew while the request was in flight.
    const key = activeSnapshotKeyRef.current;
    const anchor = key && conversationScrollSnapshots.get(key)?.anchor;
    if (anchor) {
      startHistoryScrollAnchor(container, anchor);
      if (applyHistoryScrollAnchor()) return;
    }
    container.scrollTop += Math.max(0, container.scrollHeight - scrollHeight);
    lastComposerScrollTopRef.current = container.scrollTop;
    lastScrollHeightRef.current = container.scrollHeight;
    if (activeMessageTargetRef.current) {
      // A search window can next append newer messages below the target.
      const visible = readVisibleMessageAnchor(container);
      if (visible) startHistoryScrollAnchor(container, visible);
      else clearHistoryScrollAnchor();
    } else {
      startHistoryScrollAnchor(container);
    }
  }, [applyHistoryScrollAnchor, clearHistoryScrollAnchor, isHistoryLoading, messages, startHistoryScrollAnchor]);

  useLayoutEffect(() => {
    if (historyAutoFillRef.current.snapshotKey === scrollSnapshotKey) {
      return;
    }
    historyAutoFillRef.current = {
      snapshotKey: scrollSnapshotKey,
      attempts: 0,
      stalledPages: 0,
      pendingPage: null,
    };
    setHistoryAutoFillExhausted(false);
  }, [scrollSnapshotKey]);

  useLayoutEffect(() => {
    if (!scrollSnapshotKey || restoringInitialHistoryRef.current || !hasMoreHistory || isHistoryLoading) {
      return;
    }
    if (historyPaginationRef.current.pending) {
      return;
    }
    const node = scrollContainerRef.current;
    if (!node) {
      return;
    }

    const autoFill = historyAutoFillRef.current;

    // Score the page auto-fill last asked for before deciding anything else.
    // The page has integrated once a new `messages` array arrives; comparing
    // identity (not length) keeps an unrelated effect re-run from being scored
    // as a stalled page, and still scores a page that came back empty.
    if (autoFill.pendingPage && autoFill.pendingPage.messages !== messages) {
      const grewBy = node.scrollHeight - autoFill.pendingPage.scrollHeight;
      autoFill.stalledPages =
        grewBy > HISTORY_AUTO_FILL_MIN_PROGRESS_PX ? 0 : autoFill.stalledPages + 1;
      autoFill.pendingPage = null;
    }

    if (!measureHistoryWindowUnderfill()) {
      return;
    }

    if (
      autoFill.stalledPages >= HISTORY_AUTO_FILL_MAX_STALLED_PAGES ||
      autoFill.attempts >= HISTORY_AUTO_FILL_SAFETY_CAP_PAGES
    ) {
      // Consecutive pages added no measurable height, or the safety cap is
      // spent. Either way the window will not fill on its own and an
      // underfilled container cannot be scrolled, so surface the manual
      // affordance instead of dead-ending with history still unreachable.
      setHistoryAutoFillExhausted(true);
      return;
    }

    if (autoFill.pendingPage) {
      // The page auto-fill asked for has not integrated yet — wait for it
      // rather than stacking another request on top of it.
      return;
    }

    autoFill.attempts += 1;
    autoFill.pendingPage = { messages, scrollHeight: node.scrollHeight };
    requestOlderMessages();
  }, [
    scrollSnapshotKey,
    hasMoreHistory,
    isHistoryLoading,
    measureHistoryWindowUnderfill,
    messages,
    requestOlderMessages,
  ]);

  // Hide the manual affordance while auto-fill is still expected to satisfy an
  // underfilled window, but never once auto-fill has given up with history
  // remaining — at that point the button is the only way left to reach it.
  const showHistoryLoadButton =
    hasMoreHistory && (!historyWindowUnderfilled || historyAutoFillExhausted);

  const isHistoryReadingReady = useCallback((purpose: "measure" | "display" = "measure") => Boolean(scrollSnapshotKey
    && activeSnapshotKeyRef.current === scrollSnapshotKey && !pendingMessageTargetRef.current
    && !restoringInitialHistoryRef.current && !autoScrollPendingRef.current && !autoScrollSuspendedRef.current
    && (purpose === "display" || !awaitingReflow())), [awaitingReflow, scrollSnapshotKey]);

  return {
    arrivalHistoryRef,
    autoScrollSuspendedRef,
    autoScrollPendingRef,
    handleScrollContentRef,
    highlightedMessageId,
    isHistoryReadingReady,
    followLatest: !historyVisit?.messageId,
    historyWindowUnderfilled,
    restoringPosition,
    skipPositionRestore: () => setSkipped(desktop),
    lastComposerScrollTopRef,
    lastScrollHeightRef,
    pinnedScrollTopRef,
    recordScrollPosition: saveCurrentConversationScrollSnapshot,
    aboveLatest,
    anchorSnapshotKey,
    scrollSnapshotKey,
    requestOlderMessages,
    scrollContainerRef,
    scrollToBottom,
    setAutoScrollSuspended,
    shouldAutoScrollRef,
    showHistoryLoadButton,
  };
}

export function useChatAutoScrollSync({
  followLatest = true,
  aiOnboardingOpen,
  autoScrollSuspendedRef,
  autoScrollPendingRef,
  composerAutoHidden,
  composerOverlayHeight,
  composerScrollPaddingBottom,
  credentialGateStateForBubble,
  displayedMessages,
  isAssistantTyping,
  lastScrollHeightRef,
  peerTypingLabel,
  scrollContainerRef,
  scrollToBottom,
  shouldAutoScrollRef,
}: UseChatAutoScrollSyncOptions) {
  useLayoutEffect(() => {
    if (!followLatest || autoScrollSuspendedRef.current) {
      shouldAutoScrollRef.current = false;
      return;
    }
    if (autoScrollPendingRef.current) {
      return;
    }
    const node = scrollContainerRef.current;
    if (!node) {
      return;
    }
    const currentBottom = node.scrollTop + node.clientHeight;
    const previousHeight = lastScrollHeightRef.current || node.scrollHeight;
    const wasAtBottom = previousHeight - currentBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
    if (wasAtBottom) {
      shouldAutoScrollRef.current = true;
    }
    if (!shouldAutoScrollRef.current) {
      return;
    }
    scrollToBottom({ follow: true });
  }, [
    aiOnboardingOpen,
    autoScrollSuspendedRef,
    autoScrollPendingRef,
    credentialGateStateForBubble,
    displayedMessages,
    followLatest,
    isAssistantTyping,
    lastScrollHeightRef,
    peerTypingLabel,
    scrollContainerRef,
    scrollToBottom,
    shouldAutoScrollRef,
  ]);

  // The composer's height, and the padding that keeps the transcript clear of
  // it, settle after the messages are drawn (the padding one frame later).
  // Growing padding does not scroll, so without pinning again the newest
  // message stayed under the composer until something else scrolled.
  useLayoutEffect(() => {
    if (
      !followLatest || autoScrollSuspendedRef.current ||
      composerOverlayHeight <= 0 ||
      !shouldAutoScrollRef.current
    ) {
      return;
    }
    scrollToBottom();
  }, [
    autoScrollSuspendedRef,
    composerOverlayHeight,
    composerScrollPaddingBottom,
    followLatest,
    scrollToBottom,
    shouldAutoScrollRef,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const viewport = window.visualViewport;
    if (!viewport) {
      return;
    }

    let frameId: number | null = null;
    const handleViewportResize = () => {
      if (!followLatest || autoScrollSuspendedRef.current || !shouldAutoScrollRef.current) {
        return;
      }
      if (frameId !== null) {
        return;
      }
      if (typeof window.requestAnimationFrame !== "function") {
        scrollToBottom();
        return;
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        scrollToBottom();
      });
    };

    viewport.addEventListener("resize", handleViewportResize);
    window.addEventListener("resize", handleViewportResize);

    return () => {
      viewport.removeEventListener("resize", handleViewportResize);
      window.removeEventListener("resize", handleViewportResize);
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [autoScrollSuspendedRef, composerAutoHidden, followLatest, scrollToBottom, shouldAutoScrollRef]);
}
