// @vitest-environment jsdom

import { act, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatComposerLayoutState } from "../useChatComposerLayoutState";

// The composer overlays the bottom of the transcript, so the transcript
// needs bottom padding equal to that overlap. The two nodes arrive at
// different moments; the padding used to be measured once and stay at zero
// when the scroller was not mounted yet, leaving the last message under the
// composer.

const rect = (top: number, bottom: number): DOMRect =>
  ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

let reported: string | undefined;

// The frame the scroller fills: top 114, bottom 1132.
const FRAME_TOP = 114;
const FRAME_BOTTOM = 1132;
let overlayTop = 1074;
let translateY = 0;
let inputFocused = false;

function Harness({ mountScroller, stacked = false, draft = "", touchLikeInput = false, suggestion = null }: {
  mountScroller: boolean;
  stacked?: boolean;
  draft?: string;
  touchLikeInput?: boolean;
  suggestion?: string | null;
}) {
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const flag = useRef(false);
  const num = useRef(0);
  const pinned = useRef<number | null>(null);
  const { chatScrollPaddingBottom, syncComposerOverlap } = useChatComposerLayoutState({
    activeConversationId: "conversation-1",
    autoScrollPendingRef: flag,
    browserModeActive: false,
    browserSessionOpen: false,
    chatSendQueueExpanded: false,
    compactBrowserViewport: false,
    composerGhostSuggestionRemainder: suggestion,
    composerOverlayRef,
    editingQueuedItemActive: false,
    hasMoreHistory: false,
    imageAttachmentCount: 0,
    inputValue: draft,
    isChatInputFocused: () => inputFocused,
    isHistoryLoading: false,
    olderHistoryFailed: false,
    openedWindowKey: null,
    newerHistoryLoading: false,
    newerHistoryFailed: false,
    lastComposerScrollTopRef: num,
    lastScrollHeightRef: num,
    pinnedScrollTopRef: pinned,
    queuedSummaryItemCount: 0,
    requestOlderMessages: () => {},
    rootRef,
    scrollContainerRef,
    sendingAttachment: false,
    shouldAutoScrollRef: flag,
    totalQueuedCount: 0,
    touchLikeInput,
    voiceHoldActive: false,
    voiceInputListening: false,
  });
  reported = chatScrollPaddingBottom;
  useLayoutEffect(() => {
    if (stacked) syncComposerOverlap();
  }, [stacked, syncComposerOverlap]);
  return (
    <div ref={rootRef}>
      {mountScroller ? (
        <div
          data-testid="frame"
          ref={(node) => {
            if (node) node.getBoundingClientRect = () => rect(FRAME_TOP, FRAME_BOTTOM);
          }}
        >
          <div
            data-testid="scroller"
            style={{ paddingBottom: chatScrollPaddingBottom }}
            ref={(node) => {
              // A border-box scroller fills its frame until its own padding
              // is taller than the frame; then the padding stretches it.
              if (node) {
                node.getBoundingClientRect = () => {
                  const padding = Number.parseFloat(node.style.paddingBottom) || 0;
                  return rect(FRAME_TOP, FRAME_TOP + Math.max(FRAME_BOTTOM - FRAME_TOP, padding));
                };
              }
              scrollContainerRef.current = node;
            }}
          />
        </div>
      ) : null}
      <div
        data-testid="overlay"
        ref={(node) => {
          if (node) node.getBoundingClientRect = () => rect(overlayTop + translateY, FRAME_BOTTOM + translateY);
          composerOverlayRef.current = node;
        }}
      />
    </div>
  );
}

describe("transcript padding under the composer", () => {
  let container: HTMLDivElement;
  let root: Root;
  // Frames are cancellable, as in a browser: detaching cancels a pending
  // measurement, so a swapped-out scroller is never measured after the fact.
  let frames: Map<number, () => void>;
  let nextFrameId: number;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reported = undefined;
    overlayTop = 1074;
    translateY = 0;
    inputFocused = false;
    frames = new Map();
    nextFrameId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
      nextFrameId += 1;
      frames.set(nextFrameId, callback);
      return nextFrameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const flushFrames = async () => {
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      for (const frame of pending) frame();
    });
  };

  it("measures the overlap once the scroller mounts, not only if it was there first", async () => {
    await act(async () => root.render(<Harness mountScroller={false} />));
    await flushFrames();
    expect(reported).toBeUndefined();

    await act(async () => root.render(<Harness mountScroller />));
    // The first paint must already clear the composer, before any animation frame.
    // 1132 - 1074 = 58px of composer over the scroller, plus 12px of air.
    expect(reported).toBe("70px");
  });

  it.each([false, true])("handles rapid touch edits before the next frame (autocomplete %s)", async complete => {
    inputFocused = true;
    await act(async () => root.render(<Harness mountScroller touchLikeInput />));
    const draft = "A draft that wraps. ".repeat(6);
    await act(async () => {
      for (let i = 1; i <= draft.length; i++) {
        const suggestion = complete ? draft.slice(i) : null;
        flushSync(() => root.render(
          <Harness mountScroller touchLikeInput draft={draft.slice(0, i)} suggestion={suggestion} />
        ));
      }
    });
    expect(reported).toBe("70px");
  });

  it("reserves a focused desktop draft before the first frame after a paste or wrap", async () => {
    inputFocused = true;
    await act(async () => root.render(<Harness mountScroller />));
    expect(reported).toBe("70px");
    overlayTop -= 40;
    await act(async () => root.render(<Harness mountScroller draft={"One\nTwo\nThree"} />));
    expect(reported).toBe("110px");
    overlayTop -= 20;
    await act(async () => root.render(<Harness mountScroller draft={"One\nTwo\nThree more words"} />));
    expect(reported).toBe("130px");
  });

  it.each(["idle", "editing", "closing"])("only flushes a late inset while idle (%s)", async phase => {
    vi.stubGlobal("innerHeight", FRAME_BOTTOM);
    inputFocused = phase === "editing";
    if (phase === "closing") container.dataset.keyboardMoving = "closing";
    const resizeOverlay: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target.matches('[data-testid="overlay"]')) {
          resizeOverlay.push(() => this.callback([{ target } as ResizeObserverEntry], this));
        }
      }
      unobserve() {}
      disconnect() {}
    });

    overlayTop = FRAME_BOTTOM - 66;
    await act(async () => root.render(<Harness mountScroller />));
    const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    expect(scroller.style.paddingBottom).toBe("78px");

    // iOS replaces the 8px minimum with a 34px inset before paint.
    overlayTop = FRAME_BOTTOM - 92;
    act(() => {
      for (const notify of resizeOverlay) notify();
      expect(scroller.style.paddingBottom).toBe(phase === "idle" ? "104px" : "78px");
    });
    await flushFrames();
    expect(scroller.style.paddingBottom).toBe("104px");

    // Room given back, as when the keyboard closes, is not committed there.
    overlayTop = FRAME_BOTTOM - 66;
    act(() => {
      for (const notify of resizeOverlay) notify();
      expect(scroller.style.paddingBottom).toBe("104px");
    });
    await flushFrames();
    expect(scroller.style.paddingBottom).toBe("78px");

    // On rotation the draft rewraps while the transcript is still portrait-sized.
    vi.stubGlobal("innerHeight", 348);
    overlayTop -= 20;
    act(() => {
      for (const notify of resizeOverlay) notify();
      expect(scroller.style.paddingBottom).toBe("78px");
    });
    await flushFrames();
    expect(scroller.style.paddingBottom).toBe("98px");
  });

  it("ignores the old portrait frame during rotation but still clears a visual-only keyboard", async () => {
    const viewport = Object.assign(new EventTarget(), { height: FRAME_BOTTOM, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    vi.stubGlobal("innerHeight", FRAME_BOTTOM);
    overlayTop = FRAME_BOTTOM - 66;
    await act(async () => root.render(<Harness mountScroller />));
    expect(reported).toBe("78px");

    // Both viewports shrink one frame before the transcript and its composer.
    viewport.height -= 460;
    vi.stubGlobal("innerHeight", viewport.height);
    viewport.dispatchEvent(new Event("resize"));
    await flushFrames();
    expect(reported).toBe("78px");

    // The same visual height with a full-height layout is a real obstruction.
    vi.stubGlobal("innerHeight", FRAME_BOTTOM);
    window.dispatchEvent(new Event("resize"));
    await flushFrames();
    expect(reported).toBe("472px");
  });

  it("keeps keyboard reveals above the latest row without changing the scroll range", async () => {
    await act(async () => root.render(<Harness mountScroller />));
    const scroller = container.querySelector<HTMLElement>('[data-testid="scroller"]')!;
    const bar = document.createElement("div");
    bar.className = "chat-latest-bar";
    Object.defineProperty(bar, "offsetHeight", { value: 48 });
    container.querySelector('[data-testid="overlay"]')!.prepend(bar);
    window.dispatchEvent(new Event("resize"));
    await flushFrames();
    expect(scroller.style.scrollPaddingBottom).toBe("106px");
    expect(reported).toBe("70px");
    bar.remove();
    window.dispatchEvent(new Event("resize"));
    await flushFrames();
    expect(scroller.style.scrollPaddingBottom).toBe("");
  });

  it("reserves the full composer while it slides out and back", async () => {
    await act(async () => root.render(<Harness mountScroller />));
    for (translateY of [24, 58, 12, 0]) {
      window.dispatchEvent(new Event("resize"));
      await flushFrames();
      expect(reported).toBe("70px");
    }
  });

  it("clears the controls when a restored draft stacks them before the first frame", async () => {
    await act(async () => root.render(<Harness mountScroller />));
    expect(reported).toBe("70px");
    overlayTop -= 28;
    await act(async () => root.render(<Harness mountScroller stacked />));
    expect(reported).toBe("98px");
    await flushFrames();
    expect(reported).toBe("98px");
  });

  it("re-measures against a scroller that was swapped for a new one", async () => {
    await act(async () => root.render(<Harness mountScroller />));
    await flushFrames();
    expect(reported).toBe("70px");

    await act(async () => root.render(<Harness mountScroller={false} />));
    await flushFrames();
    expect(reported).toBeUndefined();

    await act(async () => root.render(<Harness mountScroller />));
    await flushFrames();
    expect(reported).toBe("70px");
  });
  it("does not feed its own padding back into the measurement", async () => {
    await act(async () => root.render(<Harness mountScroller />));
    await flushFrames();
    expect(reported).toBe("70px");

    // One layout pass measures the composer near the top of the transcript,
    // for example while it is being laid out. The padding may cover the
    // frame, but it must not grow frame over frame by measuring a scroller
    // its own padding has stretched.
    overlayTop = 100;
    const seen: number[] = [];
    for (let pass = 0; pass < 6; pass += 1) {
      await act(async () => root.render(<Harness mountScroller />));
      await flushFrames();
      seen.push(Number.parseFloat(reported ?? "0"));
    }
    expect(Math.max(...seen)).toBeLessThanOrEqual(FRAME_BOTTOM - FRAME_TOP + 12);
    expect(new Set(seen).size).toBe(1);

    // Once the composer is back in place, the padding is the real overlap.
    overlayTop = 1074;
    await act(async () => root.render(<Harness mountScroller />));
    await flushFrames();
    expect(reported).toBe("70px");
  });
});
