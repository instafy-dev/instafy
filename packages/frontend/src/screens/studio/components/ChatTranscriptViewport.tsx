import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "../../../components/Button";
import { ChatEntryPlaceholder } from "../../../components/StudioEntryFrame";
import { ChatLoadingPill } from "./ChatLoadingPill";
import { useChatSwipeBack } from "./useChatSwipeBack";
import "./ChatTranscriptViewport.css";
import "./ChatReadingLayout.css";

// The 32px presence controls have 8px above and below them. Keep transcript
// padding and programmatic message reveals below the same readable edge.
const CHAT_TRANSCRIPT_HEADER_INSET_PX = 48;

/** The real composer is already mounted while the first page opens. */
export function ChatHistoryPlaceholder({ targeted = false }: { targeted?: boolean }) {
  return (
    <div className="flex flex-col gap-5">
      <ChatLoadingPill>{targeted ? "Loading messages…" : "Opening chat…"}</ChatLoadingPill>
      <ChatEntryPlaceholder showComposer={false} />
    </div>
  );
}

export function ChatHistorySpacer({ loadingEarlier }: { loadingEarlier: boolean }) {
  return (
    <div className="relative flex-1">
      {loadingEarlier && <div className="chat-history-space absolute inset-0">
        <ChatLoadingPill>Loading earlier messages…</ChatLoadingPill>
      </div>}
    </div>
  );
}

/**
 * The message scroll container.
 *
 * Presence stays fixed while messages scroll behind it. Fade the transcript
 * itself to the existing conversation surface; painting a tinted backdrop
 * here produces a separate grey band in both themes.
 */
export function ChatTranscriptViewport({
  ariaLabel,
  children,
  header,
  identityLayout = "participants",
  onContextMenu,
  onScroll,
  onSwipeBack,
  visitKey,
  onScrollbarWidthChange,
  scrollContainerRef,
  scrollPaddingBottom,
  onSkipPositionRestore,
}: {
  ariaLabel: string;
  children: ReactNode;
  header?: ReactNode;
  identityLayout?: "solo" | "participants";
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  onScroll?: () => void;
  onSwipeBack?: () => void;
  visitKey?: string;
  onScrollbarWidthChange?: (width: number) => void;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Only a specific saved reading position may obscure a loaded transcript. */
  onSkipPositionRestore?: () => void;
  scrollPaddingBottom?: CSSProperties["paddingBottom"] | null;
}) {
  const [scrollbarWidth, setScrollbarWidth] = useState(0);
  useChatSwipeBack(scrollContainerRef, onSwipeBack, visitKey);
  // Only the transcript itself can move the composer or request history.
  // Keep the passive listener ahead of the reading-position snapshot, even
  // when a new page replaces the callback during a swipe.
  const onScrollRef = useRef(onScroll);
  useLayoutEffect(() => { onScrollRef.current = onScroll; }, [onScroll]);
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const handleScroll = () => onScrollRef.current?.();
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    const measure = () => {
      const width = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
      setScrollbarWidth(width);
      onScrollbarWidthChange?.(width);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(scroller);
    window.addEventListener("resize", measure);
    return () => {
      scroller.removeEventListener("scroll", handleScroll);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [onScrollbarWidthChange, scrollContainerRef]);

  const restoringPosition = Boolean(onSkipPositionRestore);
  const focusAfterJump = useRef(false);
  useLayoutEffect(() => {
    if (restoringPosition || !focusAfterJump.current) return;
    focusAfterJump.current = false;
    scrollContainerRef.current?.focus({ preventScroll: true });
  }, [restoringPosition, scrollContainerRef]);

  const scrollStyle: CSSProperties = {};
  if (header) {
    scrollStyle.paddingTop = CHAT_TRANSCRIPT_HEADER_INSET_PX;
    scrollStyle.scrollPaddingTop = CHAT_TRANSCRIPT_HEADER_INSET_PX;
  }
  if (restoringPosition) scrollStyle.visibility = "hidden";
  if (scrollPaddingBottom) {
    scrollStyle.paddingBottom = scrollPaddingBottom;
  }

  return (
    <div className="chat-transcript-viewport relative flex min-h-0 flex-1 flex-col" data-testid="chat-transcript-viewport" data-chat-identity-layout={identityLayout}>
      {header ? (
        <div className="chat-transcript-header pointer-events-none absolute inset-x-0 top-0 z-10" data-testid="chat-transcript-header" style={{ paddingInlineEnd: scrollbarWidth }}>
          {header}
        </div>
      ) : null}
      <div
        className={["studio-scrollbar chat-transcript-scroll chat-reading-inset min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-4 pt-2 sm:pb-2", header ? "chat-transcript-scroll-with-header" : ""].join(" ")}
        data-testid="chat-message-scroll"
        aria-label={ariaLabel}
        role="log"
        inert={restoringPosition}
        tabIndex={-1}
        onContextMenu={onContextMenu}
        ref={scrollContainerRef}
        style={scrollStyle}
      >
        {children}
      </div>
      {onSkipPositionRestore ? (
        <div className="chat-reading-inset absolute inset-x-0 grid grid-rows-[1fr_auto] items-center overflow-hidden" style={{
          top: header ? CHAT_TRANSCRIPT_HEADER_INSET_PX : 0,
          bottom: scrollPaddingBottom ?? 0,
          marginInlineEnd: scrollbarWidth,
        }}>
          <ChatLoadingPill action={
            <Button variant="ghost" preset="inline" onPress={event => {
              focusAfterJump.current = event.target === event.target.ownerDocument.activeElement;
              onSkipPositionRestore();
            }}>
              Jump to latest
            </Button>
          }>
            Finding where you left off…
          </ChatLoadingPill>
          {/* Keep the first-page skeleton above the composer while the status is delayed. */}
          <ChatEntryPlaceholder showComposer={false} />
        </div>
      ) : null}
    </div>
  );
}
