// @vitest-environment jsdom

import { Capacitor } from "@capacitor/core";
import { useLayoutEffect, useRef, type MutableRefObject } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserRouter, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useStudioNavigation } from "../../../../navigation/useStudioNavigation";
import { persistWorkspaceTabsState } from "../../../../workspace/workspaceTabPersistence";
import type { ChatMessage } from "../../types";
import {
  getConversationScrollAnchorMessageId,
  useChatAutoScrollSync,
  useChatScrollController,
} from "../useChatScrollOrchestration";
import { useChatNewMessages } from "../useChatNewMessages";
import { useReplyBurst } from "../useReplyBurst";
import { ChatScrollSnapshotBoundary } from "../ChatScrollSnapshotBoundary";
import { artifactScrollVisit, chatScrollSnapshotKey, resolveChatScrollHistoryVisit, type ChatScrollHistoryVisit } from "../chatScrollHistory";

function visit(conversationId: string, key = "test-visit", userId = "test-user", projectId = "test-project"): ChatScrollHistoryVisit {
  return { key, userId, projectId, conversationId };
}

function savedAnchor(conversationId: string): string | null {
  return getConversationScrollAnchorMessageId(chatScrollSnapshotKey(visit(conversationId)));
}

function createMessage(id: string): ChatMessage {
  return {
    id,
    role: "assistant",
    content: id,
    timestamp: 0,
  };
}

function createCommandExecutionMessage(id: string): ChatMessage {
  return {
    id,
    role: "assistant",
    content: "",
    timestamp: 0,
    messageType: "command_execution",
    metadata: { messageType: "command_execution" },
  };
}

type HarnessProps = {
  autoScrollSuspended?: boolean;
  clientHeight?: number;
  hasMoreHistory?: boolean;
  isHistoryLoading?: boolean;
  loadOlderMessages: () => void;
  messages: ChatMessage[];
  scrollHeight: number;
};

function defineScrollMetrics(
  node: HTMLDivElement,
  metricsRef: MutableRefObject<{ scrollHeight: number; clientHeight: number }>,
) {
  Object.defineProperty(node, "scrollHeight", {
    configurable: true,
    get: () => metricsRef.current.scrollHeight,
  });
  Object.defineProperty(node, "clientHeight", {
    configurable: true,
    get: () => metricsRef.current.clientHeight,
  });
}

function ScrollHarness({
  autoScrollSuspended = false,
  clientHeight = 200,
  hasMoreHistory = true,
  isHistoryLoading = false,
  loadOlderMessages,
  messages,
  scrollHeight,
}: HarnessProps) {
  const metricsRef = useRef({ scrollHeight, clientHeight });
  metricsRef.current = { scrollHeight, clientHeight };
  const {
    handleScrollContentRef,
    historyWindowUnderfilled,
    restoringPosition,
    requestOlderMessages,
    scrollContainerRef,
    scrollToBottom,
    setAutoScrollSuspended,
    showHistoryLoadButton,
  } = useChatScrollController({
    activeConversationId: "conv-test",
    historyVisit: visit("conv-test"),
    hasMoreHistory,
    isHistoryLoading,
    loadOlderMessages,
    messages,
  });
  useLayoutEffect(() => {
    setAutoScrollSuspended(autoScrollSuspended);
  }, [autoScrollSuspended, setAutoScrollSuspended]);

  return (
    <div>
      <div
        data-testid="scroll-container"
        data-restoring={restoringPosition}
        ref={(node) => {
          scrollContainerRef.current = node;
          if (node) {
            defineScrollMetrics(node, metricsRef);
          }
        }}
      >
        <div ref={handleScrollContentRef} />
      </div>
      {showHistoryLoadButton ? (
        <button type="button" onClick={requestOlderMessages}>
          Load older messages
        </button>
      ) : null}
      <button type="button" data-testid="scroll-bottom" onClick={() => scrollToBottom()}>
        Scroll to bottom
      </button>
      <span data-testid="history-underfilled">{historyWindowUnderfilled ? "underfilled" : "filled"}</span>
    </div>
  );
}

type AnchorRow = { id: string; top: number; height: number; replyInset?: number; text?: string[]; draftJobId?: string;
  /** The messages a turn's row shows, which have no row of their own. */ shows?: string };

function AnchorHarness({
  conversationId,
  controllerId = conversationId,
  rows,
  historyMessages,
  scrollHeight,
  loading = false,
  live = false,
  historyVisit = visit(conversationId),
  pendingTab,
  pendingJobId,
  clientHeight = 200,
  mobileAnchor = false,
  scrollPaddingTop = 0,
  hasMoreHistory = false,
  isHistoryLoading = false,
  loadOlderMessages = () => undefined,
  onController,
}: {
  conversationId: string;
  controllerId?: string;
  rows: AnchorRow[];
  historyMessages?: ChatMessage[];
  scrollHeight: number;
  loading?: boolean;
  live?: boolean;
  historyVisit?: ChatScrollHistoryVisit | null;
  pendingTab?: Omit<ChatScrollHistoryVisit, "key">;
  pendingJobId?: string;
  clientHeight?: number | (() => number);
  mobileAnchor?: boolean;
  scrollPaddingTop?: number;
  hasMoreHistory?: boolean;
  isHistoryLoading?: boolean;
  loadOlderMessages?: () => void;
  onController?: (controller: ReturnType<typeof useChatScrollController>) => void;
}) {
  const displayedMessages = rows.map(({ id }) => createMessage(id));
  const messages = historyMessages ?? displayedMessages;
  const controller = useChatScrollController({
    activeConversationId: conversationId,
    activeConversationControllerId: controllerId,
    historyVisit,
    pendingTab,
    hasMoreHistory,
    isHistoryLoading,
    isInitialHistoryLoading: loading,
    loadOlderMessages,
    messages,
  });
  onController?.(controller);
  const { hasNewMessages } = useChatNewMessages({
    ...controller, visitKey: controller.scrollSnapshotKey, routeKey: "default",
    currentUserId: historyVisit?.userId ?? null, enabled: true, hasResolvedHistory: !loading,
    arrivalMessages: messages, messageTargetActive: !!historyVisit?.messageId,
    isReadingReady: controller.isHistoryReadingReady, onJumpToLatest: controller.scrollToBottom,
  });
  const { setAutoScrollSuspended, shouldAutoScrollRef, scrollToBottom } = controller;
  const wasMobileAnchored = useRef(false);
  useLayoutEffect(() => {
    setAutoScrollSuspended(mobileAnchor);
    if (mobileAnchor) {
      wasMobileAnchored.current = true;
    } else if (wasMobileAnchored.current) {
      wasMobileAnchored.current = false;
      shouldAutoScrollRef.current = true;
      scrollToBottom({ behavior: "auto" });
    }
  }, [mobileAnchor, setAutoScrollSuspended, shouldAutoScrollRef, scrollToBottom]);
  useChatAutoScrollSync({
    ...controller,
    displayedMessages,
    aiOnboardingOpen: false,
    composerAutoHidden: false,
    composerOverlayHeight: 0,
    credentialGateStateForBubble: null,
    isAssistantTyping: live,
    peerTypingLabel: null,
  });
  return (
    <ChatScrollSnapshotBoundary identity={JSON.stringify([historyVisit, conversationId])} messages={messages}
      capture={leaving => controller.recordScrollPosition(leaving, pendingJobId)}>
    <div style={{ scrollPaddingTop }} ref={(node) => {
      controller.scrollContainerRef.current = node;
      if (node) {
        Object.defineProperty(node, "scrollHeight", { get: () => scrollHeight, configurable: true });
        const height = () => typeof clientHeight === "function" ? clientHeight() : clientHeight;
        Object.defineProperty(node, "clientHeight", { get: height, configurable: true });
        node.getBoundingClientRect = () => ({ top: 0, bottom: height(), height: height() } as DOMRect);
      }
    }} data-testid="anchor-scroll" data-unread={hasNewMessages} data-restoring={controller.restoringPosition} data-above-latest={controller.aboveLatest} data-highlighted-message={controller.highlightedMessageId ?? undefined}>
      <div ref={controller.handleScrollContentRef}>
        {rows.map((row) => (
          <div key={row.id} tabIndex={historyVisit?.messageId === row.id ? -1 : undefined} data-chat-scroll-message-id={row.id} ref={(node) => {
            if (!node) return;
            node.getBoundingClientRect = () => {
              const top = row.top - (controller.scrollContainerRef.current?.scrollTop ?? 0);
              return { top, bottom: top + row.height, height: row.height } as DOMRect;
            };
          }}>
            <div data-chat-message-ids={row.shows} data-chat-draft-job-id={row.draftJobId}>
              {row.replyInset !== undefined && <div data-chat-reply-body ref={body => {
                if (!body) return;
                body.getBoundingClientRect = () => ({
                  top: row.top + (row.replyInset ?? 0) - (controller.scrollContainerRef.current?.scrollTop ?? 0),
                } as DOMRect);
              }}>{row.text?.map((part, i) => <span key={i}>{part}</span>)}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
    </ChatScrollSnapshotBoundary>
  );
}

function RouterHistoryHarness() {
  const location = useLocation();
  const navigate = useNavigate();
  const open = useStudioNavigation();
  const conversationId = new URLSearchParams(location.search).get("conversationId")!;
  const historyVisit = resolveChatScrollHistoryVisit({
    canReadHistory: true,
    location, userId: "router-user", projectId: "router-project", conversationsProjectKey: "router-project",
    conversationId, conversationControllerId: null,
  });
  return <>
    <button onClick={() => navigate("/studio?projectId=router-project&conversationId=b&panel=chat")}>Visit B</button>
    <button onClick={() => open({ kind: "drawer", workspaceTab: null })} data-testid="close-chats">Close Chats</button>
    <button onClick={() => navigate("/studio?projectId=router-project&conversationId=a&panel=chat", { state: { instafyResumeChat: true } })}>Resume A</button>
    <button onClick={() => navigate(-1)}>Back</button>
    <button onClick={() => navigate(1)}>Forward</button>
    <AnchorHarness conversationId={conversationId} historyVisit={historyVisit} scrollHeight={1200} rows={[
      { id: `${conversationId}-first`, top: 0, height: 400 },
      { id: `${conversationId}-second`, top: 400, height: 400 },
      { id: `${conversationId}-third`, top: 800, height: 400 },
    ]} />
  </>;
}

describe("useChatScrollController", () => {
  let container: HTMLDivElement;
  let root: Root;
  let resizeCallback: ResizeObserverCallback | null;
  let originalResizeObserver: typeof ResizeObserver | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const observers = new Set<ResizeObserverCallback>();
    resizeCallback = (entries, observer) => observers.forEach(callback => callback(entries, observer));
    originalResizeObserver = globalThis.ResizeObserver;

    class MockResizeObserver implements ResizeObserver {
      constructor(private callback: ResizeObserverCallback) {}

      disconnect = () => { observers.delete(this.callback); };
      observe = () => { observers.add(this.callback); };
      unobserve = vi.fn();
    }

    globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      queueMicrotask(() => callback(performance.now()));
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      Reflect.deleteProperty(globalThis, "ResizeObserver");
    }
    vi.restoreAllMocks();
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    ["plain", true], ["tall", true], ["grouped", true], ["terminal first", true], ["late", false], ["short list", true], ["last step", true], ["small", false], ["other tab", false],
    ["read above", false], ["reduced motion", false], ["rewritten", false], ["failed", false],
  ] as const)("reveals new height only when following a large matching draft (%s)", async (kind, reveal) => {
    const animate = vi.fn();
    const prefix = "Start of the answer. ";
    const saved = {
      ...createMessage("saved"),
      content: (kind === "rewritten" ? "" : prefix) + "Next sentence. ".repeat(kind === "short list" || kind === "last step" ? 30 : 100),
      metadata: { jobId: "job", outcome: kind === "failed" ? "failed" : "succeeded" },
    };
    const draft = { ...saved, id: "reply-draft:job", content: prefix };
    function Burst({ done, gap = false, update = false }: { done: boolean; gap?: boolean; update?: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useReplyBurst(done && kind === "other tab" ? "other" : "here",
        done || gap ? [] : [update ? { ...draft, content: prefix + "Next sentence." } : draft], done ? [saved] : [], ref, { current: kind !== "read above" });
      return <div ref={node => {
        ref.current = node;
        const completed = kind === "tall" ? 8000 : kind === "small" ? 850 : kind === "last step" ? 1060 : 2000;
        if (node) Object.defineProperty(node, "scrollHeight", { configurable: true, value: done ? completed : update ? 882 : 800 });
      }}>
        <div data-chat-message-ids={kind === "grouped" ? `another ${saved.id}` : undefined}>
          <div className="chat-thread-reply" data-chat-message-id={kind === "grouped" ? undefined : saved.id}
            ref={node => { if (node) node.animate = animate; }}>{done ? saved.content : draft.content}</div>
        </div>
      </div>;
    }
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    vi.stubGlobal("matchMedia", () => ({ matches: kind === "reduced motion" }));
    try {
      await act(async () => root.render(<Burst done={false} />));
      const node = container.firstElementChild as HTMLDivElement;
      const body = node.querySelector(".chat-thread-reply")!;
      const lastStep = kind === "last step";
      Object.defineProperty(node, "clientHeight", { value: lastStep ? 420 : 600 });
      Object.defineProperty(body, "offsetHeight", { value: kind === "tall" ? 7300 : lastStep ? 394 : 1300 });
      if (lastStep) {
        // WebKit can show another 82 px before the next animation frame. Never rewind it.
        vi.mocked(window.requestAnimationFrame).mockImplementation(() => 1);
        await act(async () => root.render(<Burst done={false} update />));
        await act(async () => root.render(<Burst done={false} gap />));
      }
      if (kind === "terminal first" || kind === "late") {
        vi.spyOn(Date, "now").mockReturnValue(1000);
        await act(async () => root.render(<Burst done={false} gap />));
        vi.mocked(Date.now).mockReturnValue(kind === "late" ? 1600 : 1040);
      }
      await act(async () => root.render(<Burst done />));
      expect(body.textContent).toBe(saved.content);
      expect(animate).toHaveBeenCalledTimes(reveal ? 1 : 0);
      if (reveal) {
        expect(animate.mock.calls[0][0].map((frame: Keyframe) => frame.maxHeight)).toEqual(lastStep ? ["216px", "394px"] : ["100px", kind === "tall" ? "7300px" : "1300px"]);
        if (lastStep) expect(animate.mock.calls[0][1].duration).toBeLessThanOrEqual(350);
        else expect(animate.mock.calls[0][1]).toMatchObject({
          easing: "linear", duration: kind === "tall" ? 2400 : 1200,
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([0, 48])("reveals the exact target below a %ipx header and clears its highlight without moving it", async (scrollPaddingTop) => {
    vi.useFakeTimers();
    try {
      const historyVisit = { ...visit("target-chat", `target-visit-${scrollPaddingTop}`), messageId: "old-message" };
      await act(async () => root.render(<AnchorHarness conversationId="target-chat" scrollPaddingTop={scrollPaddingTop} historyVisit={historyVisit} loading rows={[]} scrollHeight={200} />));
      const node = () => container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
      expect(node().scrollTop).toBe(0);
      expect(node().dataset.highlightedMessage).toBeUndefined();
      const rows = [{ id: "old-message", top: 600, height: 200 }, { id: "recent", top: 1000, height: 200 }];
      await act(async () => root.render(<AnchorHarness conversationId="target-chat" scrollPaddingTop={scrollPaddingTop} historyVisit={historyVisit} rows={rows} scrollHeight={1400} />));
      expect(node().scrollTop).toBe(576 - scrollPaddingTop);
      expect(node().dataset.highlightedMessage).toBe("old-message");
      await act(async () => vi.advanceTimersByTime(3001));
      expect(node().dataset.highlightedMessage).toBeUndefined();
      expect(node().scrollTop).toBe(576 - scrollPaddingTop);
    } finally { vi.useRealTimers(); }
  });

  it("does not reveal a departed message target when another visit becomes active", async () => {
    const targetVisit = { ...visit("target-leave", "old-target-visit"), messageId: "old-message" };
    await act(async () => root.render(<AnchorHarness conversationId="target-leave" historyVisit={targetVisit} loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId="other-chat" historyVisit={visit("other-chat", "new-visit")} rows={[
      { id: "other-first", top: 0, height: 300 }, { id: "other-last", top: 900, height: 300 },
    ]} scrollHeight={1200} />));
    const node = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(node.scrollTop).toBe(1000);
    expect(node.dataset.highlightedMessage).toBeUndefined();
  });

  it("preserves the reader's current position when newer history appends at the old bottom", async () => {
    const historyVisit = { ...visit("append-target", "append-target-visit"), messageId: "matched" };
    const rows = [{ id: "first", top: 0, height: 400 }, { id: "matched", top: 400, height: 200 }, { id: "last", top: 600, height: 200 }];
    let controller: ReturnType<typeof useChatScrollController> | null = null;
    const onController = (value: ReturnType<typeof useChatScrollController>) => { controller = value; };
    const render = async (nextRows = rows, scrollHeight = 800, isHistoryLoading = false) => {
      await act(async () => root.render(<AnchorHarness conversationId="append-target" historyVisit={historyVisit}
        rows={nextRows} scrollHeight={scrollHeight} isHistoryLoading={isHistoryLoading} onController={onController} />));
    };
    await render();
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    node.scrollTop = 600;
    await act(async () => node.dispatchEvent(new Event("scroll")));
    await render(rows, 800, true);
    // The reader moves back while the network request is pending. No scroll
    // event is needed: the snapshot boundary reads the position before commit.
    node.scrollTop = 520;
    await render([...rows, { id: "newer", top: 800, height: 500 }], 1300);
    expect(node.scrollTop).toBe(520);
    expect(node.querySelector('[data-chat-scroll-message-id="matched"]')!.getBoundingClientRect().top).toBe(-120);
    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver);
      controller!.shouldAutoScrollRef.current = true;
      controller!.scrollToBottom();
    });
    expect(node.scrollTop).toBe(520);
    expect(controller!.isHistoryReadingReady()).toBe(true);
  });

  it.each(["scrollend", "timeout"])("prefetches during a touch drag and waits for momentum to end via %s", async (end) => {
    vi.useFakeTimers();
    try {
      let controller: ReturnType<typeof useChatScrollController>;
      const insert = vi.fn();
      const load = vi.fn(async (beforePrepend?: () => Promise<void> | null) => {
        await beforePrepend?.();
        insert();
      });
      await act(async () => root.render(<AnchorHarness conversationId={`touch-${end}`} hasMoreHistory
        rows={[{ id: "reading", top: 0, height: 800 }]} scrollHeight={800} loadOlderMessages={load}
        onController={value => { controller = value; }} />));
      const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
      node.dispatchEvent(new TouchEvent("touchstart"));
      await act(async () => controller.requestOlderMessages());
      expect(load).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(insert).not.toHaveBeenCalled();

      if (end === "timeout") {
        node.dispatchEvent(new TouchEvent("touchend", { touches: [{} as Touch] }));
        await act(async () => vi.advanceTimersByTimeAsync(500));
        expect(insert).not.toHaveBeenCalled();
        document.body.dispatchEvent(new TouchEvent("touchcancel"));
      } else {
        node.dispatchEvent(new TouchEvent("touchend"));
      }
      await act(async () => vi.advanceTimersByTimeAsync(80));
      node.dispatchEvent(new Event("scroll"));
      await act(async () => vi.advanceTimersByTimeAsync(80));
      expect(insert).not.toHaveBeenCalled();
      await act(async () => {
        if (end === "scrollend") node.dispatchEvent(new Event("scrollend"));
        else await vi.advanceTimersByTimeAsync(100);
      });
      expect(insert).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("holds the reply text when an older step absorbs its standalone row", async () => {
    let controller: ReturnType<typeof useChatScrollController>;
    const render = async (rows: AnchorRow[], height: number) => {
      await act(async () => root.render(<AnchorHarness conversationId="prepend-step"
        rows={rows} scrollHeight={height} hasMoreHistory onController={value => { controller = value; }} />));
    };
    await render([{ id: "answer", top: 0, height: 900, replyInset: 4 }], 900);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    node.scrollTop = 200;
    await act(async () => controller.requestOlderMessages());
    // The new activity header adds 50px above the reply. Its footer also
    // changes height, so the total height delta cannot locate the text.
    await render([
      { id: "older", top: 0, height: 350 },
      { id: "agent-job-thread:job", shows: "answer", top: 350, height: 962, replyInset: 54 },
    ], 1312);
    expect(node.scrollTop).toBe(600);
    expect(controller!.lastComposerScrollTopRef.current).toBe(600);
  });

  it.each([0, 400])("keeps the live reading position when the browser already compensated %i px of a prepend", async (browserShift) => {
    const conversationId = `prepend-${browserShift}`;
    let controller: ReturnType<typeof useChatScrollController>;
    const render = async (rows: AnchorRow[], height: number, loading = false) => {
      await act(async () => root.render(<AnchorHarness conversationId={conversationId}
        rows={rows} scrollHeight={height} hasMoreHistory isHistoryLoading={loading}
        onController={value => { controller = value; }} />));
    };
    const original = [{ id: "reading", top: 0, height: 300 }, { id: "later", top: 300, height: 500 }];
    await render(original, 800);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    node.scrollTop = 320;
    await act(async () => controller.requestOlderMessages());
    await render(original, 800, true);

    // Momentum carried the reader to a different message before the scroll event.
    // Simulate native anchoring as soon as the older row enters the DOM.
    let top = 70;
    const shift = () => node.querySelector('[data-chat-scroll-message-id="older"]') ? browserShift : 0;
    Object.defineProperty(node, "scrollTop", {
      get: () => top + shift(),
      set: (value: number) => { top = value - shift(); },
    });
    const rows = [{ id: "older", top: 0, height: 400 }, ...original.map(row => ({ ...row, top: row.top + 400 }))];
    // The reply below also grows by 100px in the same commit.
    await render(rows, 1300);
    expect(node.scrollTop).toBe(470);
    expect(controller!.lastComposerScrollTopRef.current).toBe(470);
    await render(rows, 1400);
    expect(node.scrollTop).toBe(470);
    rows[1].top += 60;
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(node.scrollTop).toBe(530);
    expect(controller!.lastComposerScrollTopRef.current).toBe(530);
  });

  it("does not reinterpret a newer append as prepend settling after loading older history", async () => {
    const historyVisit = { ...visit("both-directions", "both-directions-visit"), messageId: "matched" };
    const originalRows = [{ id: "matched", top: 0, height: 300 }, { id: "later", top: 300, height: 300 }];
    const loadOlder = vi.fn();
    let controller: ReturnType<typeof useChatScrollController> | null = null;
    const onController = (value: ReturnType<typeof useChatScrollController>) => { controller = value; };
    const render = async (rows: AnchorRow[], scrollHeight: number, isHistoryLoading = false) => {
      await act(async () => root.render(<AnchorHarness conversationId="both-directions" historyVisit={historyVisit}
        rows={rows} scrollHeight={scrollHeight} hasMoreHistory isHistoryLoading={isHistoryLoading}
        loadOlderMessages={loadOlder} onController={onController} />));
    };
    await render(originalRows, 600);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    node.scrollTop = 100;
    await act(async () => controller!.requestOlderMessages());
    expect(loadOlder).toHaveBeenCalledOnce();
    await render(originalRows, 600, true);
    const olderRows = [{ id: "older", top: 0, height: 400 }, ...originalRows.map(row => ({ ...row, top: row.top + 400 }))];
    await render(olderRows, 1000);
    expect(node.scrollTop).toBe(500);
    // Append before the older-page settle timeout expires; the message under
    // the reader stays put instead of receiving another full-height delta.
    await render([...olderRows, { id: "newer", top: 1000, height: 500 }], 1500);
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(node.scrollTop).toBe(500);
  });

  it("opens an answer at its turn's row, which shows it", async () => {
    const historyVisit = { ...visit("turn-target", "turn-target-visit"), messageId: "answer" };
    let controller: ReturnType<typeof useChatScrollController> | null = null;
    const rows = [
      { id: "before", top: 0, height: 600 },
      { id: "agent-job-thread:job-1", top: 600, height: 200, shows: "note answer" },
      { id: "after", top: 800, height: 600 },
    ];
    const messages = ["before", "note", "answer", "after"].map((id) => createMessage(id));
    await act(async () => root.render(<AnchorHarness conversationId="turn-target" historyVisit={historyVisit}
      rows={rows} historyMessages={messages} scrollHeight={1400} onController={(value) => { controller = value; }} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(node.scrollTop).toBe(576);
    expect(controller!.highlightedMessageId).toBe("agent-job-thread:job-1");
    // It holds that row while the ones above settle, as it holds a message's own.
    rows[1].top += 100;
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(node.scrollTop).toBe(676);
  });

  it("opens what a turn keeps in Details at the row it gets of its own", async () => {
    const historyVisit = { ...visit("note-target", "note-target-visit"), messageId: "note" };
    let controller: ReturnType<typeof useChatScrollController> | null = null;
    await act(async () => root.render(<AnchorHarness conversationId="note-target" historyVisit={historyVisit}
      rows={[
        { id: "agent-job-thread:job-1", top: 0, height: 600, shows: "note answer" },
        { id: "note", top: 600, height: 200 },
        { id: "after", top: 800, height: 600 },
      ]} scrollHeight={1400} onController={(value) => { controller = value; }} />));
    expect(container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!.scrollTop).toBe(576);
    expect(controller!.highlightedMessageId).toBe("note");
  });

  it("focuses the revealed target without scrolling again after its search result unmounts", async () => {
    const historyVisit = { ...visit("focus-target", "focus-visit"), messageId: "matched" };
    await act(async () => root.render(<>
      <button type="button" data-testid="search-result">Open matched message</button>
      <AnchorHarness conversationId="focus-target" historyVisit={historyVisit} loading rows={[]} scrollHeight={200} />
    </>));
    (container.querySelector('[data-testid="search-result"]') as HTMLButtonElement).focus();
    await act(async () => root.render(<>
      {null}
      <AnchorHarness conversationId="focus-target" historyVisit={historyVisit} loading rows={[]} scrollHeight={200} />
    </>));
    expect(document.activeElement).toBe(document.body);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await act(async () => root.render(<>
      {null}
      <AnchorHarness conversationId="focus-target" historyVisit={historyVisit} rows={[
        { id: "before", top: 0, height: 600 }, { id: "matched", top: 600, height: 200 }, { id: "after", top: 800, height: 600 },
      ]} scrollHeight={1400} />
    </>));
    const target = container.querySelector('[data-chat-scroll-message-id="matched"]');
    expect(document.activeElement).toBe(target);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect((container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop).toBe(576);
  });

  it.each(["textarea", "button"] as const)("preserves a %s focused while the exact message is loading", async (tag) => {
    const control = document.createElement(tag);
    document.body.appendChild(control);
    try {
      const historyVisit = { ...visit(`focused-${tag}`, `focus-${tag}-visit`), messageId: "matched" };
      await act(async () => root.render(<AnchorHarness conversationId={`focused-${tag}`} historyVisit={historyVisit} loading rows={[]} scrollHeight={200} />));
      control.focus();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      await act(async () => root.render(<AnchorHarness conversationId={`focused-${tag}`} historyVisit={historyVisit} rows={[
        { id: "before", top: 0, height: 600 }, { id: "matched", top: 600, height: 200 }, { id: "after", top: 800, height: 600 },
      ]} scrollHeight={1400} />));
      expect(document.activeElement).toBe(control);
      expect(focus).not.toHaveBeenCalled();
      const node = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
      expect(node.scrollTop).toBe(576);
      expect(node.dataset.highlightedMessage).toBe("matched");
    } finally {
      control.remove();
    }
  });

  it("restores a previously revealed message visit after mobile onboarding releases its loading placeholder", async () => {
    const conversationId = "mobile-return-target";
    const historyVisit = { ...visit(conversationId), messageId: "matched" };
    const rows = [{ id: "older", top: 0, height: 400 }, { id: "matched", top: 400, height: 400 }, { id: "later", top: 800, height: 400 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} historyVisit={historyVisit} rows={rows} scrollHeight={1200} />));
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    scroller.scrollTop = 520;
    await act(async () => scroller.dispatchEvent(new Event("scroll")));
    await act(async () => root.render(null));

    await act(async () => root.render(<AnchorHarness conversationId={conversationId} historyVisit={historyVisit} mobileAnchor loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} historyVisit={historyVisit} rows={rows} scrollHeight={1200} />));
    const restored = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(restored.scrollTop).toBe(520);
    expect(restored.dataset.highlightedMessage).toBeUndefined();
  });

  it("does not let mobile onboarding release capture placeholder bottom geometry before a cross-space target loads", async () => {
    const historyVisit = { ...visit("mobile-target", "mobile-target-visit", "user", "next-space"), messageId: "matched" };
    await act(async () => root.render(<AnchorHarness conversationId="previous-chat" historyVisit={null} mobileAnchor loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId="mobile-target" historyVisit={historyVisit} mobileAnchor loading rows={[]} scrollHeight={200} />));
    // The old mobile getting-started surface releases its top anchor while
    // the new conversation's around-message request is still pending.
    await act(async () => root.render(<AnchorHarness conversationId="mobile-target" historyVisit={historyVisit} loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId="mobile-target" historyVisit={historyVisit} rows={[
      { id: "before", top: 0, height: 600 }, { id: "matched", top: 600, height: 200 }, { id: "after", top: 800, height: 600 },
    ]} scrollHeight={1400} />));
    const node = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(node.scrollTop).toBe(576);
    expect(node.dataset.highlightedMessage).toBe("matched");
  });

  it("auto-loads older history while the loaded transcript underfills the viewport", async () => {
    const loadOlderMessages = vi.fn();
    const restoring = () => container.querySelector<HTMLElement>('[data-testid="scroll-container"]')!.dataset.restoring;

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={200}
        />,
      );
    });

    expect(loadOlderMessages).toHaveBeenCalledTimes(1);
    expect(restoring()).toBe("false");
    expect(container.querySelector('[data-testid="history-underfilled"]')?.textContent).toBe("underfilled");

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older-1"), createMessage("newest")]}
          scrollHeight={200}
        />,
      );
    });

    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
    expect(restoring()).toBe("false");

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older-2"), createMessage("older-1"), createMessage("newest")]}
          scrollHeight={500}
        />,
      );
    });

    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="history-underfilled"]')?.textContent).toBe("filled");
    expect(restoring()).toBe("false");

    // A taller window can want another page, but the conversation is already open.
    await act(async () => root.render(<ScrollHarness loadOlderMessages={loadOlderMessages}
      messages={[createMessage("newest")]} scrollHeight={500} clientHeight={500} />));
    expect(restoring()).toBe("false");
  });

  it("keeps a sparse page readable while loading older messages and after failure", async () => {
    const messages = [createMessage("newest")];
    const loadOlderMessages = vi.fn();
    const render = (loading: boolean) => act(async () => root.render(
      <ScrollHarness messages={messages} scrollHeight={200} loadOlderMessages={loadOlderMessages}
        isHistoryLoading={loading} />,
    ));
    const restoring = () => container.querySelector<HTMLElement>('[data-testid="scroll-container"]')!.dataset.restoring;
    await render(false);
    await render(true);
    expect(loadOlderMessages).toHaveBeenCalledOnce();
    expect(restoring()).toBe("false");
    expect(container.textContent).not.toContain("Load older messages");
    await render(false);
    expect(restoring()).toBe("false");
    expect(container.textContent).toContain("Load older messages");
  });

  it("keeps following new content if the reader returned to the bottom before older history landed", async () => {
    let controller: ReturnType<typeof useChatScrollController>;
    const render = async (height: number, rows: AnchorRow[]) => {
      await act(async () => root.render(<AnchorHarness conversationId="return-to-bottom" rows={rows}
        scrollHeight={height} hasMoreHistory onController={value => { controller = value; }} />));
    };
    await render(400, [{ id: "latest", top: 0, height: 400 }]);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    node.scrollTop = 50;
    await act(async () => controller.requestOlderMessages());
    node.scrollTop = 200;
    await render(600, [{ id: "older", top: 0, height: 200 }, { id: "latest", top: 200, height: 400 }]);
    expect(node.scrollTop).toBe(400);
    Object.defineProperty(node, "scrollHeight", { configurable: true, value: 680 });
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(node.scrollTop).toBe(480);
  });

  it("restores the visible message after older cached rows are trimmed on a tab revisit", async () => {
    const conversationId = "anchor-trimmed-history";
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={[
      { id: "oldest", top: 0, height: 400 },
      { id: "reading", top: 400, height: 400 },
      { id: "newest", top: 800, height: 400 },
    ]} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 450;
    scroller.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBe("reading");

    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={800} rows={[
      { id: "reading", top: 0, height: 400 },
      { id: "newest", top: 400, height: 400 },
    ]} />));

    expect((container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop).toBe(50);
  });

  it("keeps the reading anchor through a loading placeholder and later row measurement", async () => {
    const conversationId = "anchor-loading-history";
    const rows = [{ id: "older", top: 0, height: 400 }, { id: "reading", top: 400, height: 400 }, { id: "later", top: 800, height: 400 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={rows} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 430;
    scroller.dispatchEvent(new Event("scroll"));
    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} loading scrollHeight={200} rows={[]} />));
    container.querySelector('[data-testid="anchor-scroll"]')?.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBe("reading");
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={rows} />));
    const restored = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(restored.scrollTop).toBe(430);

    rows[0].height = 450;
    rows[1].top = 450;
    rows[2].top = 850;
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(restored.scrollTop).toBe(480);
  });

  it.each([
    { position: "inside", gap: false, top: 681 },
    { position: "inside", gap: true, top: 681 },
    { position: "above", gap: true, top: 312 },
  ])("keeps the reading position $position a long reply through saving (gap $gap)", async ({ position, gap, top }) => {
    const conversationId = "finishing-reply";
    const initial = [createMessage("question")];
    const render = (id: string) => act(async () => root.render(
      <AnchorHarness conversationId={conversationId} historyMessages={id === "answer" ? undefined : initial}
        scrollHeight={id ? 1800 : 500} rows={[
          { id: "question", top: 0, height: 500 }, ...id ? [{ id, top: 500, height: 1300 }] : [],
        ]} />,
    ));
    await render("reply-draft:job");
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBe(position === "inside" ? "reply-draft:job" : "question");
    if (gap) {
      // The terminal event removes the draft before history delivers the answer.
      await render("");
      scroller.scrollTop = 300; // WebKit clamps to the shorter transcript.
      scroller.dispatchEvent(new Event("scroll"));
    }
    await render("answer");
    expect(scroller.scrollTop).toBe(top);
    expect(savedAnchor(conversationId)).toBe(position === "inside" ? "answer" : "question");
  });

  describe("Installed app relaunch", () => {
    const id = "f48485ca-bec2-416e-9f35-4d5179773aef";
    const bottom = { id: "latest", top: 1000, height: 200 };
    const node = () => container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;

    async function quitReading(conversationId: string, platform = "desktop") {
      if (platform === "desktop") vi.stubGlobal("instafyDesktop", {});
      else vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      persistWorkspaceTabsState({ projects: { "test-project": {
        conversations: [conversationId], activeConversationId: conversationId,
        previewConversationId: platform === "mobile" ? conversationId : undefined,
      } } });
      await act(async () => root.render(<AnchorHarness conversationId={conversationId}
        rows={[{ id, top: 350, height: 300 }, bottom]} scrollHeight={1200} />));
      node().scrollTop = 426;
      await act(async () => window.dispatchEvent(new Event("pagehide")));
      expect(localStorage.getItem("instafy.workspace.chat-positions.v1")).toContain(id);
      await act(async () => root.render(null));
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      localStorage.clear();
    });

    it("checkpoints during a swipe, stops measuring at rest and flushes before backgrounding", async () => {
      vi.useFakeTimers();
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      try {
        const storage = "instafy.workspace.chat-positions.v1";
        const offset = () => JSON.parse(localStorage.getItem(storage) ?? "[]")[0]?.anchor.offset;
        await act(async () => root.render(<AnchorHarness conversationId="mobile-swipe"
          rows={[{ id, top: 350, height: 300 }, bottom]} scrollHeight={1200} />));
        const scroll = (top: number) => {
          node().scrollTop = top;
          node().dispatchEvent(new Event("scroll"));
        };
        await act(async () => { scroll(400); });
        await act(async () => vi.advanceTimersByTime(200));
        await act(async () => { scroll(425); });
        await act(async () => vi.advanceTimersByTime(50));
        expect(offset()).toBe(-75);

        const measure = vi.spyOn(node(), "getBoundingClientRect");
        await act(async () => vi.advanceTimersByTime(10_000));
        expect(measure).not.toHaveBeenCalled();
        await act(async () => { scroll(460); });
        expect(offset()).toBe(-75);
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        expect(offset()).toBe(-110);
        await act(async () => vi.advanceTimersByTime(0)); // Deliver the storage event.
        expect(vi.getTimerCount()).toBe(0);
        await act(async () => { scroll(480); });
        await act(async () => root.render(null));
        await act(async () => vi.advanceTimersByTime(0));
        expect(offset()).toBe(-130);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it.each(["loaded", "failed", "stalled"])("restores a grouped answer spanning two pages (earlier step %s)", async result => {
      vi.stubGlobal("instafyDesktop", {});
      const chat = `desktop-grouped-${result}`;
      persistWorkspaceTabsState({ projects: { "test-project": { conversations: [chat], activeConversationId: chat } } });
      const turn = { id: "agent-job-thread:job", top: 350, height: 650, shows: `reply-draft:job ${id}` };
      const step = { ...createCommandExecutionMessage("33714c04-f838-42ce-aa6b-204e8919f81b"), metadata: { jobId: "job" } };
      const answer = { ...createMessage(id), metadata: { jobId: "job" }, content: "private answer", timestamp: 1 };
      const messages = [step, answer, { ...createMessage(bottom.id), timestamp: 2 }];
      let controller: ReturnType<typeof useChatScrollController>;
      await act(async () => root.render(<AnchorHarness conversationId={chat}
        rows={[turn, bottom]} historyMessages={messages} scrollHeight={1200} onController={c => { controller = c; }} />));
      controller!.shouldAutoScrollRef.current = false;
      node().scrollTop = 426;
      await act(async () => window.dispatchEvent(new Event("pagehide")));
      expect(savedAnchor(chat)).toBe(turn.id);
      await act(async () => root.render(null));
      const saved = localStorage.getItem("instafy.workspace.chat-positions.v1");
      expect(saved).toContain(id);
      expect(saved).not.toMatch(/job|private answer/);

      const older = vi.fn();
      if (result === "failed") older.mockRejectedValue(new Error("offline"));
      const render = (loaded: boolean, fetching = false) => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={visit(chat, "cold-grouped")} scrollHeight={1200}
          rows={[loaded ? { ...turn, id: "agent-job-thread:retry", shows: id, top: 200 } : { id, top: 0, height: 590 }, bottom]}
          historyMessages={loaded ? messages : messages.slice(1)} isHistoryLoading={fetching} hasMoreHistory loadOlderMessages={older} />,
      ));
      await render(false);
      if (result === "stalled") {
        await render(false, true);
        await render(false);
      }
      if (result === "loaded") {
        expect(node().dataset.restoring).toBe("true");
        await render(true);
      }
      expect(older).toHaveBeenCalledOnce();
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(result === "loaded" ? 276 : 76);
    });

    it.each(["desktop", "mobile"])("restores a controller link when the %s tab hydrates under its local ID", async platform => {
      const controllerId = `${platform}-direct`;
      await quitReading(controllerId, platform);
      const localId = "conv-" + controllerId;
      await act(async () => root.render(<AnchorHarness conversationId={localId} controllerId={controllerId}
        historyVisit={visit(localId, "cold-direct")} rows={[{ id, top: 350, height: 300 }, bottom]}
        scrollHeight={1200} hasMoreHistory />));
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(426);
    });

    it.each([false, true])("restores only pending arrivals until the reader catches up (unread %s)", async unread => {
      vi.stubGlobal("instafyDesktop", {});
      const chat = "desktop-unread-" + unread;
      persistWorkspaceTabsState({ projects: { "test-project": { conversations: [chat], activeConversationId: chat } } });
      const row = { id, top: 350, height: 300 };
      const reply = { ...bottom, id: "33714c04-f838-42ce-aa6b-204e8919f81b" };
      const render = (key: string, rows: AnchorRow[]) => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={visit(chat, key)} rows={rows} scrollHeight={1200} />,
      ));
      await render("before", unread ? [row] : [row, reply]);
      node().scrollTop = 426;
      await act(async () => node().dispatchEvent(new Event("scroll")));
      if (unread) await render("before", [row, reply]);
      expect(node().dataset.unread).toBe(String(unread));
      await act(async () => window.dispatchEvent(new Event("pagehide")));
      await act(async () => root.render(null));
      await render("cold", [row, reply]);
      expect(node().scrollTop).toBe(426);
      expect(node().dataset.unread).toBe(String(unread));
      node().scrollTop = 1000;
      await act(async () => node().dispatchEvent(new Event("scroll")));
      expect(node().dataset.unread).toBe("false");
    });

    it.each(["same", "trailing step", "other", "running"])("reopens only the completed reply followed before restart (%s)", async state => {
      vi.stubGlobal("instafyDesktop", {});
      const chat = "resume-draft-" + state;
      persistWorkspaceTabsState({ projects: { "test-project": { conversations: [chat, "elsewhere"], activeConversationId: "elsewhere" } } });
      await act(async () => root.render(<AnchorHarness conversationId={chat} live scrollHeight={900}
        rows={[{ id: "reply-draft:private-job", top: 400, height: 500, replyInset: 0, text: ["private words"] }]} />));
      await act(async () => root.render(null));
      const saved = localStorage.getItem("instafy.workspace.chat-positions.v1");
      expect(saved).not.toBeNull();
      expect(saved).not.toMatch(/private|reply-draft/);

      const metadata = { jobId: state === "other" ? "another" : "private-job", outcome: state === "running" ? "in_progress" : "succeeded" };
      const messages = [{ ...createMessage(id), metadata }];
      if (state === "trailing step") messages.push({ ...createMessage("step"), metadata: { ...metadata, outcome: "in_progress" } });
      const resume = state === "same" || state === "trailing step";
      // Reopen under the hydrated local ID so no in-memory visit can match.
      const local = "conv-" + chat;
      const answer = { id, top: 200, height: 1400 };
      await act(async () => root.render(<AnchorHarness conversationId={local} controllerId={chat}
        historyVisit={visit(local, "cold-draft")} loading rows={[]} scrollHeight={200} />));
      await act(async () => root.render(<AnchorHarness conversationId={local} controllerId={chat}
        historyVisit={{ ...visit(local, "cold-draft"), resume: state === "running" ? "reply" : true }}
        historyMessages={messages} rows={[answer]} scrollHeight={1600} />));
      expect(node().scrollTop).toBeCloseTo(resume ? 700 - node().clientHeight / 3 : 1400);
      expect(node().dataset.unread).toBe(String(resume));
      if (resume) {
        // Older rows can finish layout between restoration and the first paint.
        answer.top += 36;
        resizeCallback?.([], {} as ResizeObserver);
        expect(node().scrollTop).toBeCloseTo(736 - node().clientHeight / 3);
        node().scrollTop = 1400;
        await act(async () => window.dispatchEvent(new Event("pagehide")));
        expect(localStorage.getItem("instafy.workspace.chat-positions.v1")).toBeNull();
      }
    });

    it.each([false, true])("restores a saved row across pages and forgets it at the bottom (live %s)", async live => {
      const chat = `desktop-reopen-${live}`;
      await quitReading(chat);
      const older = vi.fn();
      const render = (rows: AnchorRow[], key = "cold") => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={visit(chat, key)} rows={rows} live={live}
          scrollHeight={1200} hasMoreHistory loadOlderMessages={older} />,
      ));
      await render([bottom]);
      expect(node().dataset.restoring).toBe("true");
      expect(older).toHaveBeenCalledTimes(1);
      const mid = { id: "middle", top: 800, height: 200 };
      await render([mid, bottom]);
      expect(node().dataset.restoring).toBe("true");
      expect(older).toHaveBeenCalledTimes(2);
      await render([{ id, top: 100, height: 300 }, mid, bottom]);
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(176);
      expect(node().dataset.aboveLatest).toBe("true");
      expect(older).toHaveBeenCalledTimes(2);
      node().scrollTop = 1000;
      await act(async () => window.dispatchEvent(new Event("pagehide")));
      await act(async () => root.render(null));
      await render([bottom], "at-bottom");
      expect(node().scrollTop).toBe(1000);
      expect(older).toHaveBeenCalledTimes(2);
    });

    it("keeps explicit targets and other accounts separate, and falls back when a saved message is gone", async () => {
      const chat = "desktop-missing";
      await quitReading(chat);
      const older = vi.fn();
      const render = (historyVisit: ChatScrollHistoryVisit, deleted = false) => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={historyVisit} hasMoreHistory loadOlderMessages={older}
          historyMessages={deleted ? [{ ...createMessage("earlier"), timestamp: -1 }, createMessage("latest")] : undefined}
          rows={[{ id: deleted ? "earlier" : id, top: 100, height: 300 }, { id: "matched", top: 400, height: 200 }, bottom]}
          scrollHeight={1200} />,
      ));
      await render({ ...visit(chat, "link"), messageId: "matched" });
      expect(node().scrollTop).toBe(376);
      await render(visit(chat, "other-account", "another-user"));
      expect(node().scrollTop).toBe(1000);
      await render(visit(chat, "cold-missing"), true);
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(1000);
      expect(older).not.toHaveBeenCalled();
    });

    it("releases the transcript when an older page finishes without making progress", async () => {
      const chat = "desktop-failed-page";
      await quitReading(chat);
      const older = vi.fn();
      const render = (fetching: boolean) => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={visit(chat, "cold-error")} rows={[bottom]}
          scrollHeight={1200} hasMoreHistory isHistoryLoading={fetching} loadOlderMessages={older} />,
      ));
      await render(false);
      await render(true);
      expect(node().dataset.restoring).toBe("true");
      await render(false);
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(1000);
      expect(older).toHaveBeenCalledTimes(1);
    });

    it("jumps to latest on request even if the saved position arrives later", async () => {
      const chat = "desktop-skip";
      await quitReading(chat);
      let controller: ReturnType<typeof useChatScrollController>;
      const older = vi.fn();
      const render = (rows: AnchorRow[]) => act(async () => root.render(
        <AnchorHarness conversationId={chat} historyVisit={visit(chat, "skip")} rows={rows}
          scrollHeight={1200} hasMoreHistory loadOlderMessages={older} onController={c => { controller = c; }} />,
      ));
      await render([bottom]);
      expect(node().dataset.restoring).toBe("true");
      await act(async () => controller.skipPositionRestore());
      expect(node().dataset.restoring).toBe("false");
      expect(node().scrollTop).toBe(1000);
      await render([{ id, top: 100, height: 300 }, bottom]);
      expect(node().scrollTop).toBe(1000);
      expect(older).toHaveBeenCalledOnce();
    });

    it("keeps restoring past 15 pages and eight seconds while the cursor advances", async () => {
      const chat = "desktop-deep";
      await quitReading(chat);
      vi.useFakeTimers();
      try {
        const older = vi.fn();
        const render = (rowId: string) => act(async () => root.render(
          <AnchorHarness conversationId={chat} historyVisit={visit(chat, "deep")} hasMoreHistory
            rows={[{ id: rowId, top: 100, height: 300 }, bottom]} scrollHeight={1200} loadOlderMessages={older} />,
        ));
        for (let page = 0; page < 17; page++) {
          await render(`page-${page}`);
          await act(async () => vi.advanceTimersByTime(600));
          expect(node().dataset.restoring).toBe("true");
        }
        expect(older).toHaveBeenCalledTimes(17);
        expect(older).toHaveBeenCalledWith(expect.any(Function), "restore");
        await render(id);
        expect(node().scrollTop).toBe(176);
      } finally { vi.useRealTimers(); }
    });

    it.each([false, true])("keeps a stalled reading position on a tab round trip (resume %s)", async resume => {
      const chat = "desktop-timeout-roundtrip-" + resume;
      await quitReading(chat);
      vi.useFakeTimers();
      try {
        const older = vi.fn();
        const render = (conversationId: string, back = false) => act(async () => root.render(
          <AnchorHarness conversationId={conversationId} historyVisit={back && resume ? { ...visit(conversationId, "return"), resume } : visit(conversationId, "cold-roundtrip")} rows={[bottom]}
            scrollHeight={1200} hasMoreHistory loadOlderMessages={older} />,
        ));
        await render(chat);
        await act(async () => vi.advanceTimersByTime(8001));
        await act(async () => window.dispatchEvent(new Event("pagehide")));
        expect(localStorage.getItem("instafy.workspace.chat-positions.v1")).toContain(id);
        await render("second-tab");
        await render(chat, true);
        await act(async () => window.dispatchEvent(new Event("pagehide")));
        expect(localStorage.getItem("instafy.workspace.chat-positions.v1")).toContain(id);
      } finally { vi.useRealTimers(); }
    });

    it("does not refetch a stalled page or jump back to a late result", async () => {
      const chat = "desktop-timeout";
      await quitReading(chat);
      vi.useFakeTimers();
      try {
        const older = vi.fn();
        const render = (rows: AnchorRow[]) => act(async () => root.render(
          <AnchorHarness conversationId={chat} historyVisit={visit(chat, "cold-stalled")} rows={rows}
            scrollHeight={1200} hasMoreHistory loadOlderMessages={older} />,
        ));
        await render([bottom]);
        await render([bottom]);
        expect(older).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTime(8001));
        await act(async () => window.dispatchEvent(new Event("pagehide")));
        expect(localStorage.getItem("instafy.workspace.chat-positions.v1")).toContain(id);
        expect(node().dataset.restoring).toBe("false");
        expect(node().scrollTop).toBe(1000);
        await render([{ id, top: 100, height: 300 }, bottom]);
        expect(node().scrollTop).toBe(1000);
      } finally { vi.useRealTimers(); }
    });
  });

  it("starts at the oldest retained row when the saved anchor was evicted", async () => {
    const conversationId = "anchor-evicted-history";
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={[
      { id: "evicted", top: 0, height: 800 }, { id: "retained", top: 800, height: 400 },
    ]} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 300;
    scroller.dispatchEvent(new Event("scroll"));
    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={800} rows={[
      { id: "retained", top: 0, height: 400 }, { id: "new", top: 400, height: 400 },
    ]} />));

    expect((container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop).toBe(0);
    expect(savedAnchor(conversationId)).toBe("retained");
  });

  it("reanchors a visible conversation when its retained range changes and respects subsequent scrolling", async () => {
    const conversationId = "anchor-rebased-history";
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={[
      { id: "removed", top: 0, height: 400 }, { id: "reading", top: 400, height: 400 }, { id: "newest", top: 800, height: 400 },
    ]} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 450;
    scroller.dispatchEvent(new Event("scroll"));
    const rows = [{ id: "reading", top: 0, height: 400 }, { id: "newest", top: 400, height: 400 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={800} rows={rows} />));
    expect(scroller.scrollTop).toBe(50);
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event("scroll"));
    rows[0].top = 20;
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(scroller.scrollTop).toBe(100);
  });

  it("continues following the bottom on revisits even when cached history shrank", async () => {
    const conversationId = "anchor-bottom-history";
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={[
      { id: "old", top: 0, height: 400 }, { id: "new", top: 400, height: 800 },
    ]} />));
    expect(savedAnchor(conversationId)).toBeNull();
    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={800} rows={[
      { id: "new", top: 0, height: 800 },
    ]} />));
    expect((container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop).toBe(600);
  });

  it.each(["reply growth", "keyboard opening"])("pins %s before paint unless the reader scrolled up", async kind => {
    const rows = [{ id: "reply-draft:job", top: 0, height: 1000 }];
    await act(async () => root.render(<AnchorHarness conversationId={kind} rows={rows} scrollHeight={1000} />));
    const node = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    const resize = (change: number) => {
      if (kind === "reply growth") Object.defineProperty(node, "scrollHeight", { value: 1000 + change, configurable: true });
      else Object.defineProperty(node, "clientHeight", { value: 200 - change, configurable: true });
      resizeCallback?.([], {} as ResizeObserver);
    };
    expect(node.scrollTop).toBe(800);
    resize(98);
    expect(node.scrollTop).toBe(898);
    node.scrollTop = 740;
    node.dispatchEvent(new Event("scroll"));
    resize(158);
    expect(node.scrollTop).toBe(740);
  });

  it("clamps the old WebKit pin before paint when rows rewrap into a shorter transcript", async () => {
    const rows = [{ id: "last", top: 0, height: 701 }];
    await act(async () => root.render(<AnchorHarness conversationId="rotate" rows={rows} scrollHeight={701} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(node.scrollTop).toBe(501);
    Object.defineProperty(node, "scrollHeight", { value: 437, configurable: true });
    resizeCallback?.([], {} as ResizeObserver);
    expect(node.scrollTop).toBe(237);
  });

  it("defers streaming pins during a touch and catches up only if the reader stayed put", async () => {
    let controller: ReturnType<typeof useChatScrollController>;
    const render = (height: number) => act(async () => root.render(<AnchorHarness conversationId="live-swipe"
      live rows={[{ id: "reply-draft:job", top: 0, height }]} scrollHeight={height}
      onController={value => { controller = value; }} />));
    await render(1000);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    const release = () => act(async () => {
      node.dispatchEvent(new TouchEvent("touchend"));
      node.dispatchEvent(new Event("scrollend"));
    });
    node.dispatchEvent(new TouchEvent("touchstart"));
    await render(1038);
    await act(async () => { resizeCallback?.([], {} as ResizeObserver); });
    expect(node.scrollTop).toBe(800); // WebKit can echo this pin during the first swipe frame.
    await release();
    expect(node.scrollTop).toBe(838); // No further token or resize after the tap.

    node.dispatchEvent(new TouchEvent("touchstart"));
    node.scrollTop = 829;
    await render(1038);
    expect(node.scrollTop).toBe(829); // Still within the usual follow threshold.
    node.scrollTop = 790;
    await render(1060);
    await release();
    expect(node.scrollTop).toBe(790);

    node.dispatchEvent(new TouchEvent("touchstart"));
    await act(async () => controller.scrollToBottom());
    expect(node.scrollTop).toBe(860); // Explicit jumps still work.
    await release();
  });

  it.each([false, true])("recognizes an earlier bottom pin echoed by WebKit (draft removed: %s)", async (clamp) => {
    const conversationId = "delayed-pin-" + clamp;
    let controller: ReturnType<typeof useChatScrollController>;
    const rows = [{ id: "reply", top: 0, height: 2000 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows}
      scrollHeight={1000} historyMessages={[createMessage("reply")]} onController={value => { controller = value; }} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    const pin = (top: number) => {
      Object.defineProperty(node, "scrollHeight", { get: () => top + 200, configurable: true });
      controller.scrollToBottom();
    };
    controller!.lastComposerScrollTopRef.current = node.scrollTop;
    pin(980);
    if (clamp) {
      node.scrollTop = 300; // WebKit clamps when the draft disappears.
      pin(300);
    }
    pin(1700);
    expect(controller!.lastComposerScrollTopRef.current).toBe(980);

    node.scrollTop = 980;
    await act(async () => { node.dispatchEvent(new Event("scroll")); });
    expect(savedAnchor(conversationId)).toBeNull();
    expect(node.dataset.aboveLatest).toBe("false");

    controller!.shouldAutoScrollRef.current = false;
    node.scrollTop = 970;
    await act(async () => { node.dispatchEvent(new Event("scroll")); });
    expect(savedAnchor(conversationId)).toBe("reply");
    expect(node.dataset.aboveLatest).toBe("true");
  });

  it.each(["echo", "touchstart", "wheel", "keydown", "pointerdown", "different offset", "acknowledged"])(
    "distinguishes a stale iPhone scroll after two rapid bottom pins from reading up (%s)", async kind => {
      const conversationId = "rapid-pins-" + kind;
      const grow = (height: number) => act(async () => root.render(<AnchorHarness conversationId={conversationId}
        rows={[{ id: "reply", top: 0, height }]} clientHeight={420} scrollHeight={height} live />));
      await grow(4891);
      const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
      const scroll = (top: number) => act(async () => {
        node.scrollTop = top;
        node.dispatchEvent(new Event("scroll"));
      });
      // WebKit reported the same bottom again after two lines of a live reply.
      await scroll(4471);
      await grow(4915);
      await grow(4939);
      expect(node.scrollTop).toBe(4519);
      if (kind === "acknowledged") await scroll(4519);
      if (["touchstart", "wheel", "keydown", "pointerdown"].includes(kind)) node.dispatchEvent(new Event(kind));
      const reported = kind === "different offset" ? 4470 : 4471;
      await scroll(reported);
      if (kind === "echo") {
        expect(node.scrollTop).toBe(4519);
        expect(savedAnchor(conversationId)).toBeNull();
        expect(node.dataset.aboveLatest).toBe("false");
        await grow(4999);
        expect(node.scrollTop).toBe(4579);
      } else {
        expect(node.scrollTop).toBe(reported);
        expect(savedAnchor(conversationId)).toBe("reply");
        expect(node.dataset.aboveLatest).toBe("true");
      }
    },
  );

  it("keeps the keyboard clamp as the previous bottom when the viewport gets taller", async () => {
    let height = 200;
    let controller: ReturnType<typeof useChatScrollController>;
    await act(async () => root.render(<AnchorHarness conversationId="keyboard-clamp-echo"
      rows={[{ id: "reply", top: 0, height: 930 }]} clientHeight={() => height}
      scrollHeight={930} onController={value => { controller = value; }} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(node.scrollTop).toBe(730);
    height += 335;
    node.scrollTop = 395;
    controller!.lastComposerScrollTopRef.current = node.scrollTop;
    Object.defineProperty(node, "scrollHeight", { get: () => 956, configurable: true });
    controller!.scrollToBottom();
    expect(node.scrollTop).toBe(421);
    expect(controller!.lastComposerScrollTopRef.current).toBe(395);
  });

  it("keeps following the bottom when a row grows between the pin and its scroll event", async () => {
    // Measured on a cold load: the history pin landed at the bottom, a late row
    // grew the transcript by 31px before the browser reported the pin as a
    // scroll event, and that event was saved as a reading position. The next
    // render restored it, so the newest message stayed under the composer.
    const conversationId = "pin-echo-growth";
    const rows = [{ id: "older", top: 0, height: 800 }, { id: "newest", top: 800, height: 455 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows} scrollHeight={1255} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(scroller.scrollTop).toBe(1055);

    Object.defineProperty(scroller, "scrollHeight", { get: () => 1286, configurable: true });
    scroller.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBeNull();

    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows} scrollHeight={1286} />));
    expect(scroller.scrollTop).toBe(1086);
  });

  it("keeps following when scroll anchoring carried the view down past the pin", async () => {
    const conversationId = "pin-echo-anchoring";
    const rows = [{ id: "older", top: 0, height: 800 }, { id: "newest", top: 800, height: 455 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows} scrollHeight={1255} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(scroller.scrollTop).toBe(1055);

    // 20px grew above the browser's scroll anchor (the view moved down with it)
    // and 31px below.
    Object.defineProperty(scroller, "scrollHeight", { get: () => 1306, configurable: true });
    scroller.scrollTop = 1075;
    scroller.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBeNull();

    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows} scrollHeight={1306} />));
    expect(scroller.scrollTop).toBe(1106);
  });

  it("still saves a reading position when the reader scrolls off the pin as rows grow", async () => {
    const conversationId = "pin-echo-reader";
    const rows = [{ id: "older", top: 0, height: 800 }, { id: "newest", top: 800, height: 455 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} loading rows={[]} scrollHeight={200} />));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} rows={rows} scrollHeight={1255} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(scroller.scrollTop).toBe(1055);

    Object.defineProperty(scroller, "scrollHeight", { get: () => 1286, configurable: true });
    scroller.scrollTop = 700;
    scroller.dispatchEvent(new Event("scroll"));
    expect(savedAnchor(conversationId)).toBe("older");
  });

  it("keeps separate message anchors when conversations switch within the same mounted panel", async () => {
    const rows = [{ id: "first", top: 0, height: 400 }, { id: "second", top: 400, height: 400 }, { id: "third", top: 800, height: 400 }];
    await act(async () => root.render(<AnchorHarness conversationId="anchor-switch-a" scrollHeight={1200} rows={rows} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 430;
    scroller.dispatchEvent(new Event("scroll"));

    await act(async () => root.render(<AnchorHarness conversationId="anchor-switch-b" scrollHeight={1200} rows={rows} />));
    expect(scroller.scrollTop).toBe(1000);
    scroller.scrollTop = 70;
    scroller.dispatchEvent(new Event("scroll"));
    await act(async () => root.render(<AnchorHarness conversationId="anchor-switch-a" scrollHeight={1200} rows={rows} />));
    expect(scroller.scrollTop).toBe(430);
    await act(async () => root.render(<AnchorHarness conversationId="anchor-switch-b" scrollHeight={1200} rows={rows} />));
    expect(scroller.scrollTop).toBe(70);
  });

  it("restores the full chat and each artifact's reading position across a filtered history prepend", async () => {
    const conversationId = "artifact-anchors";
    const fullVisit = visit(conversationId);
    const model = "file:pedestal.glb";
    const map = "preview:harbor";
    const loadOlderMessages = vi.fn();
    let controller: ReturnType<typeof useChatScrollController>;
    let history = ["intro", "model1", "map1", "model2", "map2"].map(createMessage);
    const render = async (artifact: string | null, loading = false) => {
      const visible = history.filter(({ id }) => !artifact || id.startsWith(artifact === model ? "model" : "map"));
      const rows = visible.map(({ id }, index) => ({ id, top: 300 * index, height: 300 }));
      await act(async () => root.render(<AnchorHarness conversationId={conversationId}
        historyVisit={artifactScrollVisit(fullVisit, artifact)} historyMessages={history}
        rows={rows} scrollHeight={rows.length * 300} hasMoreHistory isHistoryLoading={loading}
        loadOlderMessages={loadOlderMessages} onController={value => { controller = value; }} />));
    };

    await render(null);
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    // Same visit and raw history, no scroll event. The outgoing view must
    // capture the reader before the filter replaces its rendered rows.
    node.scrollTop = 327;
    await render(model);
    expect(node.scrollTop).toBe(400);
    node.scrollTop = 81;
    await render(map);
    expect(node.scrollTop).toBe(400);
    node.scrollTop = 155;
    await render(null);
    expect(node.scrollTop).toBe(327);
    await render(model);
    expect(node.scrollTop).toBe(81);

    await act(async () => controller.requestOlderMessages());
    await render(model, true);
    history = [createMessage("map0"), createMessage("model0"), ...history];
    await render(model);
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);
    expect(node.scrollTop).toBe(381);
    await render(map);
    expect(node.scrollTop).toBe(455);
    await render(null);
    expect(node.scrollTop).toBe(927);
  });

  it("keeps the line in view when closing Chats creates a new history entry", async () => {
    const { href } = window.location;
    const state = window.history.state;
    try {
      window.history.replaceState(null, "", "/studio?projectId=router-project&conversationId=reading&workspaceTab=history");
      await act(async () => root.render(<BrowserRouter><RouterHistoryHarness /></BrowserRouter>));
      const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
      node.scrollTop = 470;
      node.dispatchEvent(new Event("scroll"));
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="close-chats"]')!.click());
      expect(window.location.search).not.toContain("workspaceTab");
      expect(node.scrollTop).toBe(470);
    } finally {
      window.history.replaceState(state, "", href);
    }
  });

  it("resumes a selected tab while keeping each Back and Forward visit independent", async () => {
    await act(async () => root.render(<MemoryRouter initialEntries={["/studio?projectId=router-project&conversationId=a&panel=chat"]}>
      <RouterHistoryHarness />
    </MemoryRouter>));
    const scroller = () => container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    const navigate = async (label: string) => {
      await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === label)!.click());
    };
    // No scroll event or interval gets a chance to run: the boundary must read
    // A's rows before the synchronous navigation replaces them with B's rows.
    scroller().scrollTop = 430;
    await navigate("Visit B");
    expect(scroller().scrollTop).toBe(1000);
    scroller().scrollTop = 70;
    await navigate("Resume A");
    expect(scroller().scrollTop).toBe(430);
    scroller().scrollTop = 850;
    await navigate("Back");
    expect(scroller().scrollTop).toBe(70);
    await navigate("Back");
    expect(scroller().scrollTop).toBe(430);
    await navigate("Forward");
    expect(scroller().scrollTop).toBe(70);
    await navigate("Forward");
    expect(scroller().scrollTop).toBe(850);
    // Explicit navigation to the latest messages still starts at the bottom.
    await navigate("Visit B");
    expect(scroller().scrollTop).toBe(1000);
    await navigate("Resume A");
    expect(scroller().scrollTop).toBe(850);
  });

  it.each([false, true])("positions the selected tab before its URL arrives without saving under the old visit (following = %s)", async (following) => {
    const conversationId = `first-paint-${following}`;
    const original = visit(conversationId);
    // A restored composer can reflow without changing the messages.
    const historyMessages = [createMessage("first"), createMessage("reply")];
    const render = async (historyVisit: ChatScrollHistoryVisit | null, extra: number) => {
      await act(async () => root.render(<AnchorHarness conversationId={conversationId} historyVisit={historyVisit}
        historyMessages={historyMessages} pendingTab={historyVisit ? undefined : original} scrollHeight={1200 + extra}
        rows={[{ id: "first", top: 0, height: 400 + extra }, { id: "reply", top: 400 + extra, height: 800 }]} />));
    };
    const scroller = () => container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    await render(null, 0);
    expect(scroller().scrollTop).toBe(1000);
    await render(original, 0);
    if (!following) scroller().scrollTop = 430;
    await act(async () => root.render(null));
    await render(null, 100);
    expect(scroller().scrollTop).toBe(following ? 1100 : 530);
    await render(null, 200);
    expect(scroller().scrollTop).toBe(following ? 1200 : 630);
    scroller().scrollTop = 20;
    scroller().dispatchEvent(new Event("scroll"));
    await render({ ...original, key: "next", resume: true }, 200);
    expect(scroller().scrollTop).toBe(following ? 1200 : 630);
    await render(original, 0);
    expect(scroller().scrollTop).toBe(following ? 1000 : 430);
  });

  it.each([
    ["reply", "job", "saved"], ["reply", "job", "turn"], [true, "job", "saved"], [true, "job", "turn"],
    ["reply", "other", "saved"], [true, "other", "saved"], [false, "job", "saved"],
  ] as const)("resumes the same finished draft from a notice or tab (%s, %s, %s)", async (resume, jobId, row) => {
    const id = "notice-" + resume + jobId + row;
    const reading = resume && jobId === "job";
    await act(async () => root.render(<AnchorHarness conversationId={id} live scrollHeight={900}
      rows={[{ id: "reply-draft:job", top: 400, height: 500 }]} />));
    expect(savedAnchor(id)).toBeNull();
    await act(async () => root.render(null));
    const historyVisit = { ...visit(id, "return"), resume };
    await act(async () => root.render(<AnchorHarness conversationId={id} historyVisit={resume === true ? null : historyVisit}
      loading rows={[]} scrollHeight={200} />));
    const saved = (pending = false) => <AnchorHarness conversationId={id} historyVisit={pending ? null : historyVisit}
      pendingTab={pending ? visit(id) : undefined}
      historyMessages={[{ ...createMessage("saved"), metadata: { jobId, outcome: "succeeded" } }]}
      rows={[row === "turn" ? { id: row, top: 40, height: 1560, shows: "saved", replyInset: 160 }
        : { id: row, top: 200, height: 1400 }]} scrollHeight={1600} />;
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    if (resume === true) {
      // The selected tab can paint before the Router publishes its push.
      await act(async () => root.render(saved(true)));
      expect(node.scrollTop).toBeCloseTo(reading ? 700 - node.clientHeight / 3 : 1400);
    }
    await act(async () => root.render(saved()));
    expect(node.dataset.aboveLatest).toBe(String(reading));
    if (reading) {
      // The first unseen line (200 + 500) should be inside the viewport.
      expect(node.scrollTop).toBeLessThan(700);
      expect(node.scrollTop + node.clientHeight).toBeGreaterThan(700);
    } else expect(node.scrollTop).toBe(1400);
  });

  it.each([
    ["reply", "job", "succeeded", 620], [true, "job", "succeeded", 620],
    [true, "other", "succeeded", 1500], [true, "job", "in_progress", 1500], [false, "job", "succeeded", 1500],
  ] as const)("resumes only the finished reply when leaving during Thinking (%s, %s, %s)", async (resume, jobId, outcome, expected) => {
    const id = "unseen-" + resume + jobId + outcome;
    await act(async () => root.render(<AnchorHarness conversationId={id} live pendingJobId="job"
      rows={[{ id: "question", top: 400, height: 100 }]} scrollHeight={500} />));
    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={id} historyVisit={{ ...visit(id, "return"), resume }}
      historyMessages={[{ ...createMessage("saved"), metadata: { jobId, outcome } }]}
      rows={[{ id: "turn", top: 500, height: 1200, shows: "saved", replyInset: 120 }]} scrollHeight={1700} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    // The reply begins 120 px into the turn. Otherwise keep following the bottom.
    expect(node.scrollTop).toBe(expected);
  });

  it("keeps following when the tab reopens before the reply finishes", async () => {
    const id = "return-live";
    await act(async () => root.render(<AnchorHarness conversationId={id} live scrollHeight={900}
      rows={[{ id: "reply-draft:job", top: 400, height: 500 }]} />));
    await act(async () => root.render(null));
    const historyVisit = { ...visit(id, "return"), resume: true };
    await act(async () => root.render(<AnchorHarness conversationId={id} live historyVisit={historyVisit}
      historyMessages={[{ ...createMessage("step"), metadata: { jobId: "job", outcome: "in_progress" } }]}
      rows={[{ id: "step", top: 0, height: 400 }, { id: "reply-draft:job", top: 400, height: 800 }]} scrollHeight={1200} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(node.scrollTop).toBe(1000);
    await act(async () => root.render(<AnchorHarness conversationId={id} historyVisit={historyVisit}
      historyMessages={[{ ...createMessage("saved"), metadata: { jobId: "job", outcome: "succeeded" } }]}
      rows={[{ id: "saved", top: 200, height: 1400 }]} scrollHeight={1600} />));
    expect(node.scrollTop).toBe(1400);
  });

  it.each([250, 850])("resumes at the last streamed text after it rewraps to %i px", async end => {
    const id = "rewrap-" + end;
    await act(async () => root.render(<AnchorHarness conversationId={id} live scrollHeight={900}
      rows={[{ id: "agent-job-thread:job", draftJobId: "job", top: 400, height: 500, replyInset: 0, text: ["first", "sec"] }]} />));
    await act(async () => root.render(null));

    // The completed reply has different text nodes and a different line count.
    const range = document.createRange();
    range.getBoundingClientRect = () => {
      expect(range.endContainer.textContent).toBe("second");
      expect(range.endOffset).toBe(3);
      return { top: 200 + end, height: 20 } as DOMRect;
    };
    vi.spyOn(document, "createRange").mockReturnValue(range);
    await act(async () => root.render(<AnchorHarness conversationId={id} scrollHeight={1600}
      historyVisit={{ ...visit(id, "return"), resume: "reply" }}
      historyMessages={[{ ...createMessage("saved"), metadata: { jobId: "job" } }]}
      rows={[{ id: "turn", top: 40, height: 1560, shows: "saved", replyInset: 160, text: ["fi", "rst", "second", "third"] }]} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(node.scrollTop).toBeLessThan(200 + end);
    expect(node.scrollTop + node.clientHeight).toBeGreaterThan(200 + end);
  });

  it("resumes a tab by message through loading and follows the newest reply after returning to the bottom", async () => {
    const conversationId = "resume-change";
    const render = async (key: string, extra: number, loading = false) => {
      const rows = [{ id: "first", top: 0, height: 400 + extra }, { id: "reading", top: 400 + extra, height: 800 }];
      await act(async () => root.render(<AnchorHarness conversationId={conversationId}
        historyVisit={{ ...visit(conversationId, key), resume: true }} loading={loading}
        scrollHeight={loading ? 200 : 1200 + extra} rows={loading ? [] : rows} />));
    };
    await render("original", 0);
    const scroller = () => container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    expect(scroller().dataset.aboveLatest).toBe("false");
    scroller().scrollTop = 430;
    await act(async () => { scroller().dispatchEvent(new Event("scroll")); });
    expect(scroller().dataset.aboveLatest).toBe("true");
    await act(async () => root.render(null));
    await render("reopened", 200, true);
    await render("reopened", 200);
    expect(scroller().scrollTop).toBe(630);
    expect(scroller().dataset.aboveLatest).toBe("true");
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("none");
    scroller().scrollTop = 1200;
    await act(async () => { scroller().dispatchEvent(new Event("scroll")); });
    expect(scroller().dataset.aboveLatest).toBe("false");
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("");
    await act(async () => root.render(null));
    await render("following", 300);
    expect(scroller().scrollTop).toBe(1300);
    expect(scroller().style.getPropertyValue("overflow-anchor")).toBe("");
  });

  it("keeps the original visit's offset when a resumed tab rewraps", async () => {
    const conversationId = "resume-reflow";
    const render = async (key: string, height: number) => {
      await act(async () => root.render(<AnchorHarness conversationId={conversationId}
        historyVisit={{ ...visit(conversationId, key), resume: true }} scrollHeight={height}
        rows={[{ id: "reply", top: 0, height }]} />));
    };
    await render("original", 1200);
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    scroller.scrollTop = 300;
    scroller.dispatchEvent(new Event("scroll"));
    const width = scroller.clientWidth;
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: width + 500 });
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} historyVisit={null}
      pendingTab={visit(conversationId)} scrollHeight={600} rows={[{ id: "reply", top: 0, height: 600 }]} />));
    expect(scroller.scrollTop).toBe(150);
    await render("wide", 600);
    expect(scroller.scrollTop).toBe(150);
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: width });
    await render("original", 1200);
    expect(scroller.scrollTop).toBe(300);
  });

  it.each(["route-first", "transcript-first"])("does not assign stale transcript geometry during %s hydration", async (order) => {
    const a = visit(`hydrate-a-${order}`, "entry-a");
    const b = visit(`hydrate-b-${order}`, "entry-b");
    const rows = (id: string) => [
      { id: `${id}-first`, top: 0, height: 400 },
      { id: `${id}-reading`, top: 400, height: 400 },
      { id: `${id}-last`, top: 800, height: 400 },
    ];
    const render = async (rendered: ChatScrollHistoryVisit, requested: ChatScrollHistoryVisit) => {
      await act(async () => root.render(<AnchorHarness conversationId={rendered.conversationId} historyVisit={requested}
        scrollHeight={1200} rows={rows(rendered.conversationId)} />));
    };
    await render(a, a);
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 435;
    await render(order === "route-first" ? a : b, order === "route-first" ? b : a);
    scroller.scrollTop = 25;
    scroller.dispatchEvent(new Event("scroll"));
    expect(getConversationScrollAnchorMessageId(chatScrollSnapshotKey(b))).toBeNull();
    await render(b, b);
    expect(scroller.scrollTop).toBe(1000);
    await render(a, a);
    expect(scroller.scrollTop).toBe(435);
  });

  it("captures the outgoing visit before unmount even without a scroll event", async () => {
    const conversationId = "history-unmount";
    const rows = [{ id: "unmount-old", top: 0, height: 400 }, { id: "unmount-reading", top: 400, height: 800 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={rows} />));
    (container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop = 455;
    await act(async () => root.render(null));
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={rows} />));
    expect((container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement).scrollTop).toBe(455);
  });

  it("isolates equal history and conversation IDs across authenticated users, projects and job views", async () => {
    const a = { ...visit("scope-chat", "shared-key", "user-a", "project-a"), resume: true };
    const b = { ...a, userId: "user-b" };
    const c = { ...a, projectId: "project-b" };
    const d = { ...a, jobId: "job-a" };
    const rows = [{ id: "scope-first", top: 0, height: 400 }, { id: "scope-reading", top: 400, height: 800 }];
    const render = async (historyVisit: ChatScrollHistoryVisit) => {
      await act(async () => root.render(<AnchorHarness conversationId="scope-chat" historyVisit={historyVisit} scrollHeight={1200} rows={rows} />));
    };
    await render(a);
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 435;
    for (const other of [b, c, d]) {
      await render(other);
      expect(scroller.scrollTop).toBe(1000);
      scroller.scrollTop = 85;
      await render(a);
      expect(scroller.scrollTop).toBe(435);
    }
  });

  it("ignores a zero-height resize while Search covers the chat", async () => {
    let controller: ReturnType<typeof useChatScrollController>;
    await act(async () => root.render(<AnchorHarness conversationId="covered" scrollHeight={900}
      rows={[{ id: "reading", top: 0, height: 900 }]} onController={c => { controller = c; }} />));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    controller!.shouldAutoScrollRef.current = false;
    node.scrollTop = 320;
    node.dispatchEvent(new Event("scroll"));
    for (const [clientHeight, scrollHeight] of [[0, 0], [200, 900]]) {
      Object.defineProperties(node, {
        clientHeight: { configurable: true, value: clientHeight },
        scrollHeight: { configurable: true, value: scrollHeight },
      });
      await act(async () => resizeCallback?.([], {} as ResizeObserver));
    }
    expect(node.scrollTop).toBe(320);
    expect(controller!.shouldAutoScrollRef.current).toBe(false);
  });

  it("restores the same row when a width change clamps scrollTop before resize delivery", async () => {
    const rows = [{ id: "older", top: 0, height: 500 }, { id: "reading", top: 500, height: 500 }, { id: "later", top: 1000, height: 300 }];
    let controller: ReturnType<typeof useChatScrollController>;
    const chat = <AnchorHarness conversationId="rotate" scrollHeight={1300} rows={rows}
      onController={c => { controller = c; }} />;
    await act(async () => root.render(chat));
    const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
    Object.defineProperty(node, "clientWidth", { configurable: true, value: 402 });
    node.scrollTop = 750;
    node.dispatchEvent(new Event("scroll"));
    rows[0].height = rows[1].top = rows[1].height = 200;
    rows[2].top = 400;
    Object.defineProperties(node, {
      clientWidth: { configurable: true, value: 874 },
      scrollHeight: { configurable: true, value: 700 },
    });
    node.scrollTop = 500;
    node.dispatchEvent(new Event("scroll"));
    expect(controller!.isHistoryReadingReady()).toBe(false);
    expect(controller!.isHistoryReadingReady("display")).toBe(true);
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(node.scrollTop).toBe(300);
    expect(controller!.isHistoryReadingReady()).toBe(true);

    // Revisit at another width without a resize notification.
    await act(async () => root.render(null));
    await act(async () => root.render(chat));
    expect(controller!.isHistoryReadingReady()).toBe(true);
  });

  it.each([false, true])("avoids rounding drift on repeated rotations (late row layout %s)", async late => {
    vi.useFakeTimers();
    try {
      const rows = [{ id: "reading", top: 500, height: 112 }];
      await act(async () => root.render(<AnchorHarness conversationId={`fraction-${late}`} scrollHeight={1300} rows={rows} />));
      const node = container.querySelector<HTMLDivElement>('[data-testid="anchor-scroll"]')!;
      let top = 559;
      Object.defineProperties(node, {
        clientWidth: { configurable: true, value: 402 },
        scrollTop: { configurable: true, get: () => top, set: (y: number) => { top = Math.floor(y); } },
      });
      const turn = async (width: number, height: number) => {
        Object.defineProperty(node, "clientWidth", { configurable: true, value: width });
        rows[0].height = height;
        rows[0].top = 500;
        await act(async () => resizeCallback?.([], {} as ResizeObserver));
        node.dispatchEvent(new Event("scroll"));
        if (late && width === 874) {
          // Offscreen rows rewrap after the keyboard has arrived. A scroll
          // can deliver the temporary offset before the resize correction.
          rows[0].top -= 10;
          node.dispatchEvent(new Event("scroll"));
          await act(async () => resizeCallback?.([], {} as ResizeObserver));
          node.dispatchEvent(new Event("scroll"));
        }
        await act(async () => vi.advanceTimersByTime(2000));
      };
      node.dispatchEvent(new Event("scroll"));
      for (let i = 0; i < 3; i++) {
        await turn(874, 90);
        await turn(402, 112);
        expect(top).toBe(559);
      }
      node.scrollTop = 528;
      node.dispatchEvent(new Event("scroll"));
      await turn(874, 90);
      expect(top).toBe(late ? 512 : 522);
    } finally { vi.useRealTimers(); }
  });

  it("waits for a visible layout before restoring an exact visit", async () => {
    const conversationId = "history-hidden";
    const rows = [{ id: "hidden-first", top: 0, height: 400 }, { id: "hidden-last", top: 400, height: 800 }];
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} scrollHeight={1200} rows={rows} />));
    const scroller = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    scroller.scrollTop = 445;
    await act(async () => root.render(null));
    let height = 0;
    await act(async () => root.render(<AnchorHarness conversationId={conversationId} clientHeight={() => height} scrollHeight={1200} rows={rows} />));
    const hidden = container.querySelector('[data-testid="anchor-scroll"]') as HTMLDivElement;
    expect(hidden.scrollTop).toBe(0);
    hidden.dispatchEvent(new Event("scroll"));
    height = 200;
    await act(async () => resizeCallback?.([], {} as ResizeObserver));
    expect(hidden.scrollTop).toBe(445);
  });

  it("stops automatic underfill loading after two consecutive pages add no height", async () => {
    const loadOlderMessages = vi.fn();

    // Every page leaves the rendered content exactly as tall as it was, so the
    // second page in a row that fails to make progress ends the auto-fill loop.
    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={200}
        />,
      );
    });
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older-1"), createMessage("newest")]}
          scrollHeight={200}
        />,
      );
    });
    // One stalled page is not enough to give up.
    expect(loadOlderMessages).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older-2"), createMessage("older-1"), createMessage("newest")]}
          scrollHeight={200}
        />,
      );
    });

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[
            createMessage("older-3"),
            createMessage("older-2"),
            createMessage("older-1"),
            createMessage("newest"),
          ]}
          scrollHeight={200}
        />,
      );
    });

    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
    expect(
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Load older messages",
      ),
    ).toBeDefined();
  });

  it("keeps auto-filling a command-execution-heavy thread while pages still add height", async () => {
    const loadOlderMessages = vi.fn();
    const findLoadButton = () =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Load older messages",
      ) ?? null;

    // An automation thread's pages are dominated by command_execution run
    // updates that collapse to a sliver of rendered height each. They do make
    // progress, just slowly, so auto-fill has to keep going well past the three
    // pages the old page-count cap allowed — and only stop once the growth does.
    const growingHeights = [120, 150, 180, 210, 240, 270, 300];
    const stalledHeights = [300, 300];
    let messages: ChatMessage[] = [createMessage("newest")];

    for (const [index, scrollHeight] of growingHeights.entries()) {
      if (index > 0) {
        messages = [createCommandExecutionMessage(`run-${index}`), ...messages];
      }
      await act(async () => {
        root.render(
          <ScrollHarness
            clientHeight={800}
            loadOlderMessages={loadOlderMessages}
            messages={messages}
            scrollHeight={scrollHeight}
          />,
        );
      });
      // Each page grew the content, so auto-fill asked for the next one.
      expect(loadOlderMessages).toHaveBeenCalledTimes(index + 1);
      expect(findLoadButton()).toBeNull();
    }

    for (const [index, scrollHeight] of stalledHeights.entries()) {
      messages = [
        createCommandExecutionMessage(`stalled-${index}`),
        ...messages,
      ];
      await act(async () => {
        root.render(
          <ScrollHarness
            clientHeight={800}
            loadOlderMessages={loadOlderMessages}
            messages={messages}
            scrollHeight={scrollHeight}
          />,
        );
      });
    }

    // Growth stopped for two pages running, the window is still underfilled and
    // the server still reports more history: the manual button must appear.
    expect(loadOlderMessages).toHaveBeenCalledTimes(growingHeights.length + 1);
    expect(container.querySelector('[data-testid="history-underfilled"]')?.textContent).toBe("underfilled");
    const loadButton = findLoadButton();
    expect(loadButton).not.toBeNull();

    await act(async () => {
      loadButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loadOlderMessages).toHaveBeenCalledTimes(growingHeights.length + 2);
  });

  it("bounds auto-fill with an absolute page cap when every page keeps inching forward", async () => {
    const loadOlderMessages = vi.fn();

    // A pathological thread whose pages each add just enough height to count as
    // progress must still not page itself in forever: the safety cap stops the
    // loop at fifteen pages and hands over to the manual button.
    let messages: ChatMessage[] = [createMessage("newest")];
    for (let index = 0; index < 20; index += 1) {
      if (index > 0) {
        messages = [createCommandExecutionMessage(`run-${index}`), ...messages];
      }
      const scrollHeight = 100 + index * 20;
      await act(async () => {
        root.render(
          <ScrollHarness
            clientHeight={5000}
            loadOlderMessages={loadOlderMessages}
            messages={messages}
            scrollHeight={scrollHeight}
          />,
        );
      });
    }

    expect(loadOlderMessages).toHaveBeenCalledTimes(15);
    expect(container.querySelector('[data-testid="history-underfilled"]')?.textContent).toBe("underfilled");
    expect(
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Load older messages",
      ),
    ).toBeDefined();
  });

  it("hides the manual history affordance while a filled window has no more history", async () => {
    const loadOlderMessages = vi.fn();

    await act(async () => {
      root.render(
        <ScrollHarness
          hasMoreHistory={false}
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={500}
        />,
      );
    });

    expect(loadOlderMessages).not.toHaveBeenCalled();
    expect(
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Load older messages",
      ),
    ).toBeUndefined();
  });

  it("keeps automatic bottom scrolling suspended through late content growth", async () => {
    const loadOlderMessages = vi.fn();

    await act(async () => {
      root.render(
        <ScrollHarness
          autoScrollSuspended
          hasMoreHistory={false}
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={220}
        />,
      );
    });

    const scrollContainer = container.querySelector('[data-testid="scroll-container"]') as HTMLDivElement;
    scrollContainer.scrollTop = 0;

    await act(async () => {
      root.render(
        <ScrollHarness
          autoScrollSuspended
          hasMoreHistory={false}
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={500}
        />,
      );
      resizeCallback?.([], {} as ResizeObserver);
      await Promise.resolve();
    });

    expect(scrollContainer.scrollTop).toBe(0);

    await act(async () => {
      container
        .querySelector('[data-testid="scroll-bottom"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(scrollContainer.scrollTop).toBe(0);

    await act(async () => {
      root.render(
        <ScrollHarness
          autoScrollSuspended={false}
          hasMoreHistory={false}
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newest")]}
          scrollHeight={500}
        />,
      );
    });
    await act(async () => {
      container
        .querySelector('[data-testid="scroll-bottom"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(scrollContainer.scrollTop).toBe(300);
  });

  it("keeps the same viewport anchored when older history causes late layout growth", async () => {
    const loadOlderMessages = vi.fn();

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newer")]}
          scrollHeight={500}
        />,
      );
    });

    const scrollContainer = container.querySelector('[data-testid="scroll-container"]') as HTMLDivElement;
    scrollContainer.scrollTop = 120;

    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older"), createMessage("newer")]}
          scrollHeight={700}
        />,
      );
    });
    expect(scrollContainer.scrollTop).toBe(320);

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older"), createMessage("newer")]}
          scrollHeight={760}
        />,
      );
    });
    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver);
      await Promise.resolve();
    });

    expect(scrollContainer.scrollTop).toBe(380);
  });

  it("keeps the user's live position when they scroll while an older page is in flight", async () => {
    const loadOlderMessages = vi.fn();

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newer")]}
          scrollHeight={500}
        />,
      );
    });

    const scrollContainer = container.querySelector('[data-testid="scroll-container"]') as HTMLDivElement;
    // The scroll handler asks for the next page as soon as the user crosses the
    // top threshold, so the request fires at 40px...
    scrollContainer.scrollTop = 40;

    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loadOlderMessages).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ScrollHarness
          isHistoryLoading
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newer")]}
          scrollHeight={500}
        />,
      );
    });

    // ...but trackpad momentum keeps carrying the user to the very top while
    // the page is loading.
    scrollContainer.scrollTop = 0;

    await act(async () => {
      root.render(
        <ScrollHarness
          isHistoryLoading={false}
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older"), createMessage("newer")]}
          scrollHeight={1248}
        />,
      );
    });

    // The prepend must offset where the user actually is (0 + 748), not snap
    // them back to where they were when the request went out (40 + 748).
    expect(scrollContainer.scrollTop).toBe(748);
  });

  it("does not fight the user if they scroll after older history loads", async () => {
    const loadOlderMessages = vi.fn();

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("newer")]}
          scrollHeight={500}
        />,
      );
    });

    const scrollContainer = container.querySelector('[data-testid="scroll-container"]') as HTMLDivElement;
    scrollContainer.scrollTop = 120;

    await act(async () => {
      container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older"), createMessage("newer")]}
          scrollHeight={700}
        />,
      );
    });
    expect(scrollContainer.scrollTop).toBe(320);

    scrollContainer.scrollTop = 300;

    await act(async () => {
      root.render(
        <ScrollHarness
          loadOlderMessages={loadOlderMessages}
          messages={[createMessage("older"), createMessage("newer")]}
          scrollHeight={760}
        />,
      );
    });
    await act(async () => {
      resizeCallback?.([], {} as ResizeObserver);
      await Promise.resolve();
    });

    expect(scrollContainer.scrollTop).toBe(300);
  });
});

describe("useChatAutoScrollSync", () => {
  function PaddingHarness({ padding, scrollToBottom, following = true }: {
    padding: string | undefined;
    scrollToBottom: () => void;
    following?: boolean;
  }) {
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const shouldAutoScrollRef = useRef(following);
    const autoScrollSuspendedRef = useRef(false);
    const autoScrollPendingRef = useRef(true);
    const lastScrollHeightRef = useRef(0);
    const messages = useRef([createMessage("newest")]).current;
    useChatAutoScrollSync({
      aiOnboardingOpen: false,
      autoScrollSuspendedRef,
      autoScrollPendingRef,
      composerAutoHidden: false,
      composerOverlayHeight: 120,
      composerScrollPaddingBottom: padding,
      credentialGateStateForBubble: null,
      displayedMessages: messages,
      isAssistantTyping: false,
      lastScrollHeightRef,
      peerTypingLabel: null,
      scrollContainerRef,
      scrollToBottom,
      shouldAutoScrollRef,
    });
    return <div ref={scrollContainerRef} style={{ paddingBottom: padding }} />;
  }

  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  // Local drive, Oct 28: the newest message sat under the composer on load,
  // once on a phone until the reader scrolled. The padding that clears the
  // composer lands a frame after the composer is measured, and growing
  // padding does not scroll by itself.
  it("pins the newest message again once the composer's padding settles", async () => {
    const scrollToBottom = vi.fn();
    await act(async () => root.render(<PaddingHarness padding={undefined} scrollToBottom={scrollToBottom} />));
    const before = scrollToBottom.mock.calls.length;
    await act(async () => root.render(<PaddingHarness padding="132px" scrollToBottom={scrollToBottom} />));
    expect(scrollToBottom.mock.calls.length).toBe(before + 1);
    // Padding that does not change asks for nothing.
    await act(async () => root.render(<PaddingHarness padding="132px" scrollToBottom={scrollToBottom} />));
    expect(scrollToBottom.mock.calls.length).toBe(before + 1);
  });

  it("leaves a reader who scrolled up where they are when the padding changes", async () => {
    const scrollToBottom = vi.fn();
    await act(async () => root.render(<PaddingHarness padding={undefined} scrollToBottom={scrollToBottom} following={false} />));
    await act(async () => root.render(<PaddingHarness padding="132px" scrollToBottom={scrollToBottom} following={false} />));
    expect(scrollToBottom).not.toHaveBeenCalled();
  });
});
