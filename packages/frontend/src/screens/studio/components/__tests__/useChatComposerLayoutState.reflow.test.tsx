// @vitest-environment jsdom

import { Capacitor } from "@capacitor/core";
import { act, useRef, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatComposerLayoutState } from "../useChatComposerLayoutState";

// Opening a pane beside chat narrows the transcript from the full panel to the
// chat column. Every message grows taller and the browser's scroll anchoring
// raises a scroll event that leaves the transcript far from the bottom. That
// event is a reflow, not the reader scrolling away: a transcript that was
// following the latest message must keep following it.

let state: ReturnType<typeof useChatComposerLayoutState> | null = null;
let scroller: HTMLDivElement | null = null;
let autoScrollRef: MutableRefObject<boolean> | null = null;
let heightRef: MutableRefObject<number> | null = null;
let pinnedRef: MutableRefObject<number | null> | null = null;
const box = { width: 1152, height: 848, scrollHeight: 1578 };

function Harness({ requestOlderMessages, loading, failed, openedWindow = null, mobile = false, hasChatDock = mobile, inputValue = "" }: {
  requestOlderMessages?: () => void;
  loading?: "older" | "newer";
  failed?: "older" | "newer";
  openedWindow?: string | null;
  mobile?: boolean;
  hasChatDock?: boolean;
  inputValue?: string;
}) {
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pending = useRef(false);
  const autoScroll = useRef(true);
  autoScrollRef = autoScroll;
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  heightRef = lastHeight;
  const pinned = useRef<number | null>(null);
  pinnedRef = pinned;
  state = useChatComposerLayoutState({
    activeConversationId: "conversation-1",
    autoScrollPendingRef: pending,
    browserModeActive: false,
    browserSessionOpen: false,
    chatSendQueueExpanded: false,
    compactBrowserViewport: mobile,
    hasChatDock,
    composerGhostSuggestionRemainder: null,
    composerOverlayRef,
    editingQueuedItemActive: false,
    hasMoreHistory: Boolean(requestOlderMessages),
    imageAttachmentCount: 0,
    inputValue,
    isChatInputFocused: () => document.activeElement?.tagName === "TEXTAREA",
    isHistoryLoading: Boolean(loading),
    olderHistoryFailed: failed === "older",
    openedWindowKey: openedWindow,
    newerHistoryLoading: loading === "newer",
    newerHistoryFailed: failed === "newer",
    lastComposerScrollTopRef: lastTop,
    lastScrollHeightRef: lastHeight,
    pinnedScrollTopRef: pinned,
    queuedSummaryItemCount: 0,
    // As ChatPanel has it, a new function whenever loading changes.
    requestOlderMessages: () => requestOlderMessages?.(),
    rootRef,
    scrollContainerRef,
    sendingAttachment: false,
    shouldAutoScrollRef: autoScroll,
    totalQueuedCount: 0,
    touchLikeInput: mobile,
    voiceHoldActive: false,
    voiceInputListening: false,
  });
  return (
    <div ref={rootRef}>
      <div
        ref={(node) => {
          scrollContainerRef.current = node;
          scroller = node;
          if (node) {
            Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => box.scrollHeight });
            Object.defineProperty(node, "clientHeight", { configurable: true, get: () => box.height });
            Object.defineProperty(node, "clientWidth", { configurable: true, get: () => box.width });
          }
        }}
      />
      <div ref={composerOverlayRef}>
        <form className="chat-composer-form"><button type="button" /><textarea /></form>
      </div>
    </div>
  );
}

async function scrollEvent(top: number) {
  await act(async () => {
    scroller!.scrollTop = top;
    state!.handleScroll();
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(box, { width: 1152, height: 848, scrollHeight: 1578 });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  state = null;
  scroller = null;
  autoScrollRef = null;
  pinnedRef = null;
});

it("retracts navigation first, then an empty composer, and restores both on a small reversal", async () => {
  await act(async () => root.render(<Harness mobile />));
  await scrollEvent(730);
  await scrollEvent(690);
  expect(state!.chatDockMode).toBe("visible");
  for (const top of [680, 670, 660]) await scrollEvent(top);
  expect(state!.chatDockMode).toBe("reading");
  expect(state!.composerAutoHidden).toBe(false);
  await scrollEvent(530);
  expect(state!.composerAutoHidden).toBe(true);
  for (const top of [534, 538, 534, 538]) await scrollEvent(top);
  expect(state!.composerAutoHidden).toBe(true);
  for (const top of [542, 546, 550, 554]) await scrollEvent(top);
  expect(state!.composerAutoHidden).toBe(false);
  expect(state!.chatDockMode).toBe("visible");
  await scrollEvent(360);
  expect(state!.composerAutoHidden).toBe(true);
  await scrollEvent(-32);
  await scrollEvent(0);
  expect(state!.composerAutoHidden).toBe(true);
  await scrollEvent(730);
  expect(state!.composerAutoHidden).toBe(false);
  expect(state!.chatDockMode).toBe("visible");
});

it("reveals controls on a transcript tap or keyboard navigation without moving the reader", async () => {
  await act(async () => root.render(<Harness mobile />));
  await scrollEvent(730);
  await scrollEvent(480);
  const button = scroller!.appendChild(document.createElement("button"));
  await act(async () => button.click());
  expect(state!.composerAutoHidden).toBe(true);
  await act(async () => scroller!.click());
  expect(state!.chatDockMode).toBe("visible");
  expect(scroller!.scrollTop).toBe(480);
  await scrollEvent(400);
  expect(state!.chatDockMode).toBe("reading");
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })); });
  expect(state!.chatDockMode).toBe("visible");
});

it("keeps a focused input or draft visible while reading history", async () => {
  await act(async () => root.render(<Harness mobile />));
  await scrollEvent(730);
  await scrollEvent(520);
  await act(async () => container.querySelector("button")!.focus());
  expect(state!.composerAutoHidden).toBe(false);
  await act(async () => container.querySelector("textarea")!.focus());
  expect(state!.composerAutoHidden).toBe(false);
  expect(state!.chatDockMode).toBe("typing");
  await scrollEvent(300);
  expect(state!.composerAutoHidden).toBe(false);
  await act(async () => container.querySelector("textarea")!.blur());
  expect(state!.chatDockMode).toBe("visible");
  await act(async () => root.render(<Harness mobile inputValue="draft" />));
  await scrollEvent(60);
  expect(state!.chatDockMode).toBe("reading");
  expect(state!.composerAutoHidden).toBe(false);
});

it("skips the focus transition when there is no chat dock to hide", async () => {
  await act(async () => root.render(<Harness mobile hasChatDock={false} inputValue="draft" />));
  const input = container.querySelector("textarea")!;
  await act(async () => input.focus());
  expect(state!.chatDockMode).toBe("visible");
  await act(async () => input.blur());
  expect(input).not.toBe(document.activeElement);
});

it.each(["ios", "web"])("keeps the dock stable through a tap and keyboard resize on %s", async platform => {
  const mockPlatform = vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  try {
    await act(async () => root.render(<Harness mobile />));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const editor = container.querySelector("textarea")!;
    await act(async () => editor.focus());
    expect(state!.chatDockMode).toBe(platform === "ios" ? "visible" : "typing");
    const resize = (height: number) => act(async () => {
      viewport.height = height;
      viewport.dispatchEvent(new Event("resize"));
      await vi.advanceTimersByTimeAsync(50);
    });
    await resize(window.innerHeight - 300);
    expect(state!.nativeKeyboardOpen).toBe(true);
    expect(state!.chatDockMode).toBe("typing");
    await resize(window.innerHeight);
    expect(document.activeElement).toBe(editor);
    expect(state!.chatDockMode).toBe("visible");
  } finally {
    mockPlatform.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("restores the composer when collapsing history leaves no room to scroll", async () => {
  await act(async () => root.render(<Harness mobile />));
  await scrollEvent(730);
  await scrollEvent(0);
  expect(state!.composerAutoHidden).toBe(true);
  box.scrollHeight = box.height;
  await act(async () => state!.syncComposerOverlap());
  expect(state!.composerAutoHidden).toBe(false);
});

it("prefetches two screens ahead on the way up without loading on a bottom pin or a downward scroll", async () => {
  const load = vi.fn();
  Object.assign(box, { height: 700, scrollHeight: 2000 });
  await act(async () => root.render(<Harness requestOlderMessages={load} />));
  pinnedRef!.current = 1300;
  await scrollEvent(1300);
  expect(load).not.toHaveBeenCalled();
  await scrollEvent(1200);
  expect(load).toHaveBeenCalledOnce();
  await scrollEvent(1250);
  expect(load).toHaveBeenCalledOnce();
});

// A chat opened at an old message goes on loading for the end of that turn. A
// reader who scrolled up meanwhile was at the top when it was done, where
// nothing scrolls any more, and the messages before never loaded.
describe("useChatComposerLayoutState: scrolling up while an opened message loads on", () => {
  const show = async (load: () => void, props: Omit<Parameters<typeof Harness>[0], "requestOlderMessages"> = {}) =>
    act(async () => root.render(<Harness openedWindow="opened" {...props} requestOlderMessages={load} />));

  beforeEach(() => Object.assign(box, { height: 700, scrollHeight: 4000 }));

  it("asks for the messages before once, when what came after is in", async () => {
    const load = vi.fn();
    await show(load, { loading: "newer" });
    for (const top of [2000, 0]) await scrollEvent(top);
    expect(load).not.toHaveBeenCalled();
    await show(load);
    expect(load).toHaveBeenCalledOnce();
    // The next page that way asks for nothing by itself.
    await show(load, { loading: "newer" });
    await show(load);
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    { what: "the reader went back down, also in a short window", tops: [900, 0, 700], after: {} },
    { what: "what came after failed to load, whose Retry stays", tops: [900, 0], after: { failed: "newer" as const } },
    { what: "the reader returned to the live chat", tops: [900, 0], after: { openedWindow: null } },
    { what: "another message was opened", tops: [900, 0], after: { openedWindow: "another" } },
  ])("asks for nothing when $what", async ({ tops, after }) => {
    const load = vi.fn();
    Object.assign(box, { scrollHeight: 1700 });
    await show(load, { loading: "newer" });
    for (const top of tops) await scrollEvent(top);
    await show(load, after);
    expect(load).not.toHaveBeenCalled();
  });

  it("asks once while a page of older messages is on its way", async () => {
    const load = vi.fn();
    await show(load, { loading: "older" });
    for (const top of [2000, 0]) await scrollEvent(top);
    await show(load);
    expect(load).not.toHaveBeenCalled();
  });

  // Its error moved the rows, each move asked again, and so on without an end.
  it("tries a failed page of older messages again only for a reader who scrolls up", async () => {
    const load = vi.fn();
    await show(load);
    await scrollEvent(100);
    load.mockClear();
    await show(load, { failed: "older" });
    for (const top of [100, 136, 136]) await scrollEvent(top);
    expect(load).not.toHaveBeenCalled();
    await scrollEvent(90);
    expect(load).toHaveBeenCalledOnce();
  });
});

describe("useChatComposerLayoutState: a reflow is not the reader scrolling", () => {
  it("keeps following the latest message when a pane narrows the transcript", async () => {
    await act(async () => root.render(<Harness />));
    await scrollEvent(1578 - 848);
    expect(autoScrollRef!.current).toBe(true);

    // A pane opens beside chat: 1152px -> 420px, the transcript grows and
    // scroll anchoring leaves it 492px above the bottom (measured live).
    Object.assign(box, { width: 420, scrollHeight: 2229 });
    await scrollEvent(889);
    expect(autoScrollRef!.current).toBe(true);
    expect(scroller!.scrollTop).toBe(2229 - 848);
  });

  it("honors the first wheel after a sidebar resize that produced no scroll event", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => root.render(<Harness />));
      await scrollEvent(730);
      box.width += 208;
      window.dispatchEvent(new Event("resize"));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      await scrollEvent(220);
      expect(scroller!.scrollTop).toBe(220);
      expect(autoScrollRef!.current).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still lets the reader scroll up, and does not pull a reader back down on a reflow", async () => {
    await act(async () => root.render(<Harness />));
    await scrollEvent(1578 - 848);

    // The reader scrolls up at the same size: following stops.
    await scrollEvent(200);
    expect(autoScrollRef!.current).toBe(false);

    // A reflow while they read older messages leaves them where they are.
    Object.assign(box, { width: 420, scrollHeight: 2229 });
    await scrollEvent(300);
    expect(autoScrollRef!.current).toBe(false);
    expect(scroller!.scrollTop).toBe(300);
  });
});

// The same holds when the transcript grows between our own bottom pin and the
// scroll event the browser raises for it a frame later. Measured on a cold load:
// the pin landed at the bottom, a late row added 31px before that event, and
// reading the event as "the reader scrolled up" left the newest message under
// the composer.
describe("useChatComposerLayoutState: the echo of our own pin is not the reader scrolling", () => {
  it("keeps following the previous bottom when keyboard dismissal clamps the old pin", async () => {
    await act(async () => root.render(<Harness />));
    pinnedRef!.current = 730;
    await scrollEvent(730);
    box.height += 335;
    state!.syncComposerOverlap();
    box.scrollHeight += 26;
    await scrollEvent(395);
    expect(scroller!.scrollTop).toBe(421);
    expect(autoScrollRef!.current).toBe(true);
  });

  it.each([true, false])("ignores a delayed keyboard clamp (initial scroll event: %s)", async (initialScroll) => {
    await act(async () => root.render(<Harness mobile />));
    pinnedRef!.current = 730;
    await scrollEvent(730);
    box.height += 335;
    if (initialScroll) await scrollEvent(395);
    state!.syncComposerOverlap();
    box.scrollHeight += 26;
    pinnedRef!.current = 421;
    heightRef!.current = box.scrollHeight;

    await scrollEvent(395);
    expect(scroller!.scrollTop).toBe(421);
    expect(autoScrollRef!.current).toBe(true);
    await scrollEvent(380);
    expect(autoScrollRef!.current).toBe(false);
  });

  it("keeps following and closes the gap when rows grew after the pin", async () => {
    await act(async () => root.render(<Harness />));
    pinnedRef!.current = 1578 - 848;
    Object.assign(box, { scrollHeight: 1578 + 31 });
    await scrollEvent(1578 - 848);
    expect(autoScrollRef!.current).toBe(true);
    expect(scroller!.scrollTop).toBe(1609 - 848);
    expect(pinnedRef!.current).toBe(1609 - 848);
  });

  it("keeps following when scroll anchoring carried the view down with rows that grew above it", async () => {
    await act(async () => root.render(<Harness />));
    pinnedRef!.current = 1578 - 848;
    // 20px grew above the browser's scroll anchor, which moved the view down by
    // that much, and 40px grew below it.
    Object.assign(box, { scrollHeight: 1578 + 60 });
    await scrollEvent(1578 - 848 + 20);
    expect(autoScrollRef!.current).toBe(true);
    expect(scroller!.scrollTop).toBe(1638 - 848);
    expect(pinnedRef!.current).toBe(1638 - 848);

    // A move up is still measured from where the view was left.
    await scrollEvent(1638 - 848 - 50);
    expect(autoScrollRef!.current).toBe(false);
    expect(pinnedRef!.current).toBeNull();
  });

  it("still stops following once the reader moves off the pin, even back onto it later", async () => {
    await act(async () => root.render(<Harness />));
    pinnedRef!.current = 1578 - 848;
    Object.assign(box, { scrollHeight: 1578 + 31 });

    await scrollEvent(600);
    expect(autoScrollRef!.current).toBe(false);
    expect(pinnedRef!.current).toBeNull();

    // Returning to the old pinned offset is the reader too, not our echo.
    await scrollEvent(1578 - 848);
    expect(autoScrollRef!.current).toBe(false);
    expect(scroller!.scrollTop).toBe(1578 - 848);
  });

  it("does not start following on an echo the reader had already left", async () => {
    await act(async () => root.render(<Harness />));
    autoScrollRef!.current = false;
    pinnedRef!.current = 1578 - 848;
    Object.assign(box, { scrollHeight: 1578 + 31 });
    await scrollEvent(1578 - 848);
    expect(autoScrollRef!.current).toBe(false);
    expect(scroller!.scrollTop).toBe(1578 - 848);
  });
});
