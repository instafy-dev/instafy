// @vitest-environment jsdom

import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatHistoryPlaceholder, ChatHistorySpacer, ChatTranscriptViewport } from "../ChatTranscriptViewport";
import { useOpeningSpeakerLayout } from "../chatTranscriptIdentityLayout";

describe("ChatTranscriptViewport", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("uses the current scroll callback for the transcript only and detaches on unmount", async () => {
    const scrollContainerRef = createRef<HTMLDivElement>();
    const render = (onScroll: () => void) => act(async () => root.render(
      <ChatTranscriptViewport ariaLabel="Conversation" scrollContainerRef={scrollContainerRef} onScroll={onScroll}>
        <div>Nested scroller</div>
      </ChatTranscriptViewport>,
    ));
    const first = vi.fn();
    const next = vi.fn();
    await render(first);
    const node = scrollContainerRef.current!;
    node.firstElementChild!.dispatchEvent(new Event("scroll"));
    node.dispatchEvent(new Event("scroll"));
    await render(next);
    node.dispatchEvent(new Event("scroll"));
    await act(async () => root.render(null));
    node.dispatchEvent(new Event("scroll"));
    expect(first).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
  });

  it("settles a saved solo layout before showing text, without a second wait on refresh", () => {
    const scrollContainerRef = createRef<HTMLDivElement>();
    type Layout = "solo" | "participants" | "unresolved";
    function Chat({ id, layout, live }: { id: string | null; layout: Layout; live: boolean }) {
      const opening = useOpeningSpeakerLayout(id, layout, !live);
      return <ChatTranscriptViewport
        ariaLabel="Conversation"
        scrollContainerRef={scrollContainerRef}
        identityLayout={opening ?? "participants"}
      >
        {opening ? <p>Saved answer</p> : <ChatHistoryPlaceholder />}
      </ChatTranscriptViewport>;
    }
    const render = (id: string | null, layout: Layout, live = false) =>
      act(() => root.render(<Chat id={id} layout={layout} live={live} />));
    const identity = () => container.querySelector("[data-chat-identity-layout]")?.getAttribute("data-chat-identity-layout");
    vi.useFakeTimers();
    try {
      render(null, "unresolved");
      expect(container.textContent).toBe("Saved answer");
      render("a", "unresolved");
      act(() => { vi.advanceTimersByTime(350); });
      expect(container.textContent).toBe("Opening chat…");
      render("a", "solo");
      expect(container.textContent).toBe("Saved answer");
      expect(identity()).toBe("solo");
      render("a", "unresolved");
      expect(container.textContent).toBe("Saved answer");
      render("b", "participants");
      expect(container.textContent).toBe("Saved answer");
      render("c", "unresolved");
      act(() => { vi.advanceTimersByTime(350); });
      render("c", "unresolved");
      act(() => { vi.advanceTimersByTime(150); });
      expect(container.textContent).toBe("Saved answer");
      render("c", "solo");
      expect(identity()).toBe("participants");
      render("d", "unresolved");
      render("d", "unresolved", true);
      expect(container.textContent).toBe("Saved answer");
      render("d", "solo");
      expect(identity()).toBe("participants");
    } finally { vi.useRealTimers(); }
  });

  it("keeps the existing composer and shows progress above readable messages only on a slow fetch", async () => {
    const scrollContainerRef = createRef<HTMLDivElement>();
    const render = (initial: boolean, busy = true) => act(async () => root.render(
      <ChatTranscriptViewport ariaLabel="Conversation" scrollContainerRef={scrollContainerRef}>
        <ChatHistorySpacer loadingEarlier={!initial && busy} />
        {initial ? <ChatHistoryPlaceholder /> : <p>Recent answer</p>}
      </ChatTranscriptViewport>,
    ));
    vi.useFakeTimers();
    try {
      await render(true);
      const placeholder = container.querySelector(".studio-chat-placeholder")!;
      expect(placeholder.getAttribute("aria-hidden")).toBe("true");
      expect(placeholder.querySelector(".border")).toBeNull();
      expect(container.textContent).toBe("");
      await act(async () => vi.advanceTimersByTime(300));
      expect(container.textContent).toBe("Opening chat…");
      await render(false);
      expect(container.textContent).toBe("Recent answer");
      expect(scrollContainerRef.current?.style.visibility).toBe("");
      await act(async () => vi.advanceTimersByTime(300));
      expect(container.querySelector(".chat-history-space [role=status]")?.textContent).toBe("Loading earlier messages…");
      expect(container.querySelector("p")?.textContent).toBe("Recent answer");
      await render(false, false);
      expect(container.textContent).toBe("Recent answer");
    } finally { vi.useRealTimers(); }
  });

  it("keeps a placeholder visible from the first page through desktop restore and offers Jump to latest", async () => {
    const scrollContainerRef = createRef<HTMLDivElement>();
    function Chat({ loading }: { loading: boolean }) {
      const [restoring, setRestoring] = useState(true);
      return <ChatTranscriptViewport ariaLabel="Conversation" scrollContainerRef={scrollContainerRef}
        onSkipPositionRestore={!loading && restoring ? () => setRestoring(false) : undefined}>
        {loading ? <ChatHistoryPlaceholder /> : <p>Latest message</p>}
      </ChatTranscriptViewport>;
    }
    vi.useFakeTimers();
    try {
      await act(async () => root.render(<Chat loading />));
      const scroller = scrollContainerRef.current!;
      expect(scroller.querySelector(".studio-chat-placeholder")).not.toBeNull();

      await act(async () => root.render(<Chat loading={false} />));
      expect(scroller.style.visibility).toBe("hidden");
      expect(scroller.hasAttribute("inert")).toBe(true);
      const placeholder = container.querySelector(".studio-chat-placeholder");
      expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
      expect(scroller.contains(placeholder)).toBe(false);
      expect(container.querySelector('[role="status"]')).toBeNull();
      await act(async () => vi.advanceTimersByTime(300));
      expect(container.querySelector(".studio-chat-placeholder")).toBe(placeholder);
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Finding where you left off…");
      const jump = container.querySelector("button")!;
      expect(jump.textContent).toContain("Jump to latest");
      await act(async () => { jump.focus(); jump.click(); });
      expect(scroller.style.visibility).toBe("");
      expect(scroller.hasAttribute("inert")).toBe(false);
      expect(container.querySelector(".studio-chat-placeholder")).toBeNull();
      expect(container.textContent).toBe("Latest message");
      expect(document.activeElement).toBe(scroller);
    } finally { vi.useRealTimers(); }
  });

  async function renderViewport(options: { scrollPaddingBottom?: number | null; header?: boolean; onScrollbarWidthChange?: (width: number) => void } = {}) {
    const scrollContainerRef = createRef<HTMLDivElement>();
    await act(async () => {
      root.render(
        <ChatTranscriptViewport
          ariaLabel="Conversation"
          scrollContainerRef={scrollContainerRef}
          scrollPaddingBottom={options.scrollPaddingBottom}
          onScrollbarWidthChange={options.onScrollbarWidthChange}
          header={options.header ? <button type="button">Participants</button> : undefined}
        >
          <p data-testid="transcript-line">First message</p>
        </ChatTranscriptViewport>,
      );
    });
    const scroller = container.querySelector<HTMLElement>('[data-testid="chat-message-scroll"]');
    if (!scroller) {
      throw new Error("ChatTranscriptViewport did not render its scroller");
    }
    return { scrollContainerRef, scroller };
  }

  function readStyle(element: HTMLElement): Record<string, string | undefined> {
    // jsdom keeps vendor-prefixed and mask properties as plain fields on the
    // style declaration, so read it untyped.
    return element.style as unknown as Record<string, string | undefined>;
  }

  it("renders a plain scroller with no mask, no fade attribute, and no sticky layer", async () => {
    const { scroller } = await renderViewport({ scrollPaddingBottom: 24 });

    expect(container.querySelector('[data-testid="chat-speaker-sticky-layer"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-speaker-sticky-overlay"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-speaker-sticky-backdrop"]')).toBeNull();
    expect(scroller.dataset.chatTranscriptFade).toBeUndefined();
    expect(readStyle(scroller).maskImage || "").toBe("");
    expect(readStyle(scroller).WebkitMaskImage || "").toBe("");
    expect(scroller.style.paddingBottom).toBe("24px");
  });

  it("keeps presence outside the scrolling messages and reserves the faded area for reveals", async () => {
    const { scroller } = await renderViewport({ header: true });
    const header = container.querySelector('[data-testid="chat-transcript-header"]');
    expect(header?.textContent).toBe("Participants");
    expect(scroller.contains(header)).toBe(false);
    expect(header?.parentElement).toBe(scroller.parentElement);
    expect(scroller.className).toContain("chat-transcript-scroll-with-header");
    expect(scroller.style.paddingTop).toBe("48px");
    expect(scroller.style.scrollPaddingTop).toBe("48px");
    expect(scroller.style.background).toBe("");
  });

  it("keeps the scroller's own testid, hands out the scroll ref, and preserves the scroll orchestration props", async () => {
    const { scrollContainerRef, scroller } = await renderViewport();

    expect(scrollContainerRef.current).toBe(scroller);
    expect(scroller.className).toContain("overflow-y-auto");
    expect(scroller.getAttribute("role")).toBe("log");
    expect(scroller.getAttribute("aria-label")).toBe("Conversation");
    expect(scroller.querySelector('[data-testid="transcript-line"]')).not.toBeNull();
  });

  it("never sets a mask image regardless of scrollPaddingBottom", async () => {
    const withPadding = await renderViewport({ scrollPaddingBottom: 24 });
    const withoutPadding = await renderViewport();

    for (const { scroller } of [withPadding, withoutPadding]) {
      expect(readStyle(scroller).maskImage || "").toBe("");
      expect(readStyle(scroller).WebkitMaskImage || "").toBe("");
    }
  });

  it("reports native scrollbar space as it changes without remounting the transcript", async () => {
    const onScrollbarWidthChange = vi.fn();
    const { scroller, scrollContainerRef } = await renderViewport({ onScrollbarWidthChange, header: true });
    const header = container.querySelector<HTMLElement>('[data-testid="chat-transcript-header"]')!;
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, value: 400 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 385 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onScrollbarWidthChange).toHaveBeenLastCalledWith(15);
    expect(header.style.paddingInlineEnd).toBe("15px");
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 400 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onScrollbarWidthChange).toHaveBeenLastCalledWith(0);
    expect(Number.parseFloat(header.style.paddingInlineEnd)).toBe(0);
    expect(scrollContainerRef.current).toBe(scroller);
  });
});
