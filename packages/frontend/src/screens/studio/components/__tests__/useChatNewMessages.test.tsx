// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ChatMessage } from "../../types";
import { chatReadingLocation, chatScrollSnapshotKey, resolveChatScrollHistoryVisit } from "../chatScrollHistory";
import { useChatNewMessages } from "../useChatNewMessages";
import { ChatNewMessagesButton } from "../ChatNewMessagesButton";

type Options = Parameters<typeof useChatNewMessages>[0];
const message = (index: number, overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  timestamp: index * 1000, role: "user", authorId: "other-person", content: `Message ${index}`,
  ...overrides,
});

describe("new arrivals above the composer", () => {
  let root: Root;
  let container: HTMLDivElement;
  let options: Options;
  let metrics: { scrollTop: number; scrollHeight: number; clientHeight: number };
  let result: ReturnType<typeof useChatNewMessages>;
  let onJumpToLatest: Mock<() => void>;
  const action = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-new-messages"]');
  function Harness() {
    result = useChatNewMessages(options);
    return <><div ref={node => {
      options.scrollContainerRef.current = node;
      if (node) Object.defineProperties(node, {
        scrollTop: { configurable: true, get: () => metrics.scrollTop },
        scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
        clientHeight: { configurable: true, get: () => metrics.clientHeight },
      });
    }} />{result.hasNewMessages || result.replyInProgress ? (
      <ChatNewMessagesButton {...result} onPress={result.jumpToLatest} />
    ) : null}</>;
  }
  const render = async () => { await act(async () => root.render(<Harness />)); };
  const scroll = async () => { await act(async () => options.scrollContainerRef.current!.dispatchEvent(new Event("scroll"))); };
  const frame = () => act(async () => { await new Promise(requestAnimationFrame); });
  const update = async (values: Partial<Options>) => { options = { ...options, ...values }; await render(); };
  const setRoute = (key: string) => window.history.replaceState({ key, idx: 1 }, "", "/studio");

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    metrics = { scrollTop: 100, scrollHeight: 1000, clientHeight: 200 };
    onJumpToLatest = vi.fn();
    options = { visitKey: "visit-a", routeKey: "route-a", currentUserId: "viewer-a", enabled: true,
      hasResolvedHistory: true, arrivalMessages: [message(1)], messageTargetActive: false,
      scrollContainerRef: createRef<HTMLDivElement>(), shouldAutoScrollRef: { current: false }, pinnedScrollTopRef: { current: null },
      isReadingReady: () => true, onJumpToLatest };
    setRoute(options.routeKey);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await render();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("baselines initial history and preserves reading position when another person sends a message", async () => {
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()?.textContent).toBe("New messages");
    expect(action()?.getAttribute("aria-label")).toBe("New messages, jump to latest");
    expect(action()?.className).toContain("min-h-11");
    expect(action()?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(metrics.scrollTop).toBe(100);
    expect(onJumpToLatest).not.toHaveBeenCalled();
  });

  it("carries unseen replies with a restored reading position until the reader catches up", async () => {
    const history = { current: {} };
    await update({ visitKey: "reading", arrivalHistoryRef: history });
    await update({ visitKey: "other", arrivalHistoryRef: { current: {} }, arrivalMessages: [] });
    await update({ visitKey: "return", arrivalHistoryRef: history, hasResolvedHistory: false });
    expect(action()).toBeNull();
    const replies = [message(1), message(2, { role: "assistant" })];
    await update({ arrivalMessages: replies, hasResolvedHistory: true });
    expect(action()?.textContent).toBe("New messages");
    await update({ visitKey: "second-return" });
    expect(action()?.textContent).toBe("New messages");
    metrics.scrollTop = 800;
    await scroll();
    expect(action()).toBeNull();
    metrics.scrollTop = 100;
    await update({ visitKey: "caught-up" });
    expect(action()).toBeNull();
  });

  it("offers a working jump as soon as the selected chat is pushed, before Router catches up", async () => {
    const routed = { key: "route-a", pathname: "/studio", search: "?projectId=p&conversationId=a" };
    const entry = { key: "route-b", usr: { instafyResumeChat: true } };
    window.history.replaceState(entry, "", "/studio?projectId=p&conversationId=b");
    expect(chatReadingLocation(routed, false)).toBe(routed);
    const location = chatReadingLocation(routed, true);
    const visit = resolveChatScrollHistoryVisit({
      location, canReadHistory: true, userId: "viewer-a", projectId: "p", conversationsProjectKey: "p",
      conversationId: "b", conversationControllerId: null,
    });
    await update({ visitKey: chatScrollSnapshotKey(visit), routeKey: location.key, enabled: !!visit,
      arrivalHistoryRef: { current: { pending: true } } });
    expect(action()?.textContent).toBe("New messages");
    await act(async () => action()!.click());
    expect(onJumpToLatest).toHaveBeenCalledOnce();
    expect(action()).toBeNull();
  });

  it("leaves other navigations and explicit message links to Router", () => {
    const routed = { key: "route-a", pathname: "/studio", search: "?projectId=p&conversationId=a" };
    window.history.replaceState({ key: "other" }, "", "/studio?projectId=p&conversationId=b");
    expect(chatReadingLocation(routed, true)).toBe(routed);
    window.history.replaceState({ key: "target", usr: { instafyResumeChat: true } }, "", "?conversationId=b&messageId=m");
    expect(chatReadingLocation(routed, true)).toBe(routed);
  });

  it("does not promote old history or a self message when returning above the bottom", async () => {
    await update({ visitKey: "quiet", arrivalHistoryRef: { current: {} } });
    await update({ visitKey: "quiet-return", arrivalMessages: [message(0), message(1), message(2, { authorId: "viewer-a" })] });
    expect(action()).toBeNull();
  });

  it("keeps an unread notice visible when reflow temporarily clamps the reader to the bottom", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    metrics.scrollTop = 800;
    await update({ isReadingReady: purpose => purpose === "display" });
    expect(action()?.textContent).toBe("New messages");
    metrics.scrollTop = 100;
    await update({ isReadingReady: () => true });
    expect(action()?.textContent).toBe("New messages");
  });

  it("waits for movement away from the pin even if growth takes several frames to settle", async () => {
    metrics.scrollTop = 800;
    await update({ hasReplyDraft: true });
    options.pinnedScrollTopRef.current = 800;
    metrics.scrollHeight += 98;
    await render();
    expect(action()).toBeNull();
    await frame();
    expect(action()).toBeNull();
    metrics.scrollTop += 98;
    options.pinnedScrollTopRef.current = metrics.scrollTop;
    await frame();
    expect(action()).toBeNull();
    metrics.scrollTop -= 150;
    await scroll();
    expect(action()?.textContent).toBe("Reply in progress");
  });

  it("offers a jump mid-stream and replaces it with one notice when the reply is saved", async () => {
    metrics.scrollTop = 800;
    await update({ hasReplyDraft: true });
    expect(action()).toBeNull();
    metrics.scrollTop = 100;
    await scroll();
    expect(action()?.textContent).toBe("Reply in progress");
    expect(action()?.getAttribute("aria-label")).toBe("Reply in progress, jump to latest");
    expect(result.hasNewMessages).toBe(false);
    expect(metrics.scrollTop).toBe(100);
    await update({ arrivalMessages: [message(1), message(2, { role: "assistant" })] });
    expect(result.replyInProgress).toBe(false);
    expect(action()?.textContent).toBe("New messages");
    await update({ hasReplyDraft: false });
    expect(action()?.textContent).toBe("New messages");
  });

  it("clears the temporary action on a jump or a discarded draft without creating unread messages", async () => {
    onJumpToLatest.mockImplementation(() => { metrics.scrollTop = 800; });
    await update({ hasReplyDraft: true });
    await act(async () => action()!.click());
    await scroll();
    expect(onJumpToLatest).toHaveBeenCalledOnce();
    expect(action()).toBeNull();
    metrics.scrollTop = 100;
    await scroll();
    expect(action()).not.toBeNull();
    await update({ hasReplyDraft: false });
    expect(action()).toBeNull();
  });

  it("waits for initial authorization/history even when local or SSE messages already exist", async () => {
    await update({ visitKey: "new-visit", hasResolvedHistory: false, arrivalMessages: [message(1)] });
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).toBeNull();
    await update({ hasResolvedHistory: true, arrivalMessages: [message(1), message(2), message(3)] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), message(2), message(3), message(4)] });
    expect(action()).not.toBeNull();
  });

  it("baselines a successful empty history then notices its first arrival", async () => {
    await update({ visitKey: "empty-visit", arrivalMessages: [] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1)] });
    expect(action()).not.toBeNull();
  });

  it("does not signal older rows, duplicate rows, or content edits", async () => {
    await update({ arrivalMessages: [message(0), message(1, { content: "Edited" })] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(0), message(1)] });
    expect(action()).toBeNull();
  });

  it("notices an out-of-order reply once even when a newer self message arrived first", async () => {
    const own = message(3, { authorId: "viewer-a" });
    const reply = message(2, { role: "assistant", timestamp: own.timestamp - 100 });
    await update({ arrivalMessages: [message(1), own] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), reply, own] });
    expect(action()?.textContent).toBe("New messages");
    await act(async () => action()!.click());
    await update({ arrivalMessages: [message(1), reply, own] });
    expect(action()).toBeNull();
  });

  it("offers streaming and saved arrivals behind a full-screen draft even while following", async () => {
    const overlay = document.createElement("div");
    overlay.dataset.expanded = "true";
    metrics.scrollTop = 800;
    options.shouldAutoScrollRef.current = true;
    await update({ composerOverlayRef: { current: overlay }, hasReplyDraft: true });
    expect(action()?.textContent).toBe("Reply in progress");
    await update({ arrivalMessages: [message(1), message(2)], hasReplyDraft: false });
    expect(action()?.textContent).toBe("New messages");
    delete overlay.dataset.expanded;
    await render();
    expect(action()).toBeNull();
  });

  it("accepts a distinct authoritative newest-page arrival at the same timestamp", async () => {
    await update({ arrivalMessages: [message(1), message(2, { timestamp: 1000 })] });
    expect(action()).not.toBeNull();
  });

  it.each([
    { authorId: "viewer-a" },
    { id: "user-local-pending" },
    { id: "assistant-local-placeholder", role: "assistant" as const },
    { role: "assistant" as const, messageType: "reasoning" },
    { content: "" },
  ])("ignores own, synthetic, timeline, or empty arrivals: %j", async overrides => {
    await update({ arrivalMessages: [message(1), message(2, overrides)] });
    expect(action()).toBeNull();
  });

  it("counts an assistant response even when its createdBy is the viewer", async () => {
    await update({ arrivalMessages: [message(1), message(2, { role: "assistant", authorId: "viewer-a" })] });
    expect(action()).not.toBeNull();
  });

  it("waits for content in a newly persisted empty response", async () => {
    await update({ arrivalMessages: [message(1), message(2, { role: "assistant", content: "" })] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), message(2, { role: "assistant", content: "Reply" })] });
    expect(action()).not.toBeNull();
  });

  it("notices first content in a baseline assistant row while ordinary edits stay quiet", async () => {
    const blank = message(1, { role: "assistant", content: "", authorId: "viewer-a" });
    const existing = message(2);
    await update({ visitKey: "baseline-stream", arrivalMessages: [blank, existing] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [blank, { ...existing, content: "Edited existing message" }] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [{ ...blank, content: "First reply text" }, existing] });
    expect(action()).not.toBeNull();
    await act(async () => action()!.click());
    await update({ arrivalMessages: [{ ...blank, content: "First reply text, continued" }, existing] });
    expect(action()).toBeNull();
  });

  it("does not display arrivals when ordinary live following is active", async () => {
    options.shouldAutoScrollRef.current = true;
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).toBeNull();
    options.shouldAutoScrollRef.current = false;
    await render();
    expect(action()).toBeNull();
  });

  it("clears only when the visible live reader reaches bottom, without resurfacing seen arrivals", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    await scroll();
    expect(action()).not.toBeNull();
    metrics.scrollTop = 780;
    await scroll();
    expect(action()).toBeNull();
    metrics.scrollTop = 100;
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), message(2), message(3)] });
    expect(action()).not.toBeNull();
  });

  it("keeps the indicator at a historical window's bottom until it returns to live history", async () => {
    options.shouldAutoScrollRef.current = true;
    await update({ messageTargetActive: true, arrivalMessages: [message(1), message(2)] });
    metrics.scrollTop = 800;
    await scroll();
    expect(action()).not.toBeNull();
    await act(async () => action()!.click());
    expect(onJumpToLatest).toHaveBeenCalledOnce();
    expect(action()).toBeNull();
  });

  it("uses the latest live jump callback without navigating on arrival", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    const liveJump = vi.fn();
    await update({ onJumpToLatest: liveJump });
    await act(async () => action()!.click());
    expect(liveJump).toHaveBeenCalledOnce();
    expect(onJumpToLatest).not.toHaveBeenCalled();
    expect(action()).toBeNull();
  });

  it("does not trap the historical exit when target loading/reveal has failed", async () => {
    await update({ messageTargetActive: true, isReadingReady: () => false, arrivalMessages: [message(1), message(2)] });
    await act(async () => action()!.click());
    expect(onJumpToLatest).toHaveBeenCalledOnce();
  });

  it.each(["account", "visit"] as const)("resets on %s change and never exposes the preceding indicator", async change => {
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).not.toBeNull();
    await update(change === "account" ? { currentUserId: "viewer-b" } : { visitKey: "visit-b" });
    expect(action()).toBeNull();
    await update({ arrivalMessages: [message(1), message(2), message(3)] });
    expect(action()).not.toBeNull();
  });

  it("rejects stale actions before Router catches up", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    setRoute("route-b");
    await act(async () => action()!.click());
    expect(onJumpToLatest).not.toHaveBeenCalled();
    expect(action()).not.toBeNull();
  });

  it("does not clear unread arrivals from a hidden pane's programmatic bottom scroll", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    metrics.scrollTop = 800;
    container.setAttribute("hidden", "");
    await scroll();
    expect(action()).not.toBeNull();
    container.removeAttribute("hidden");
    await scroll();
    expect(action()).toBeNull();
  });

  // A local test: a turn failed while the chat's Browser view was in front;
  // back in Chat, at the bottom, "New messages ↓" covered the failure block.
  it("clears once the chat comes back already at its newest message, with no scroll", async () => {
    await update({ enabled: false, arrivalMessages: [message(1), message(2)] });
    expect(action()).toBeNull();
    metrics.scrollTop = 800;
    await update({ enabled: true });
    expect(action()).toBeNull();
    // Back somewhere above the newest message, the same arrival still shows.
    metrics.scrollTop = 100;
    await update({ enabled: false, arrivalMessages: [message(1), message(2), message(3)] });
    await update({ enabled: true });
    expect(action()).not.toBeNull();
  });

  // A local test: back from the Browser view, "New messages ↓" sat for 40 s
  // over a reply in a chat that fit on screen, and flashed for 1 to 2 s on
  // every switch back. The chat restores its place a frame after it shows,
  // and a chat that fits never scrolls.
  it("clears once the chat has found its place at the newest message, with no scroll, and never shows before", async () => {
    let ready = false;
    await update({ enabled: false, isReadingReady: () => ready, arrivalMessages: [message(1), message(2)] });
    metrics = { scrollTop: 0, scrollHeight: 200, clientHeight: 200 };
    await update({ enabled: true });
    // Still finding its place: whether the reply is out of view is not known.
    expect(action()).toBeNull();
    ready = true;
    // The panel renders once its place is restored; nothing scrolls.
    await render();
    expect(action()).toBeNull();
    // A newer arrival it sees at the bottom is no news either.
    await update({ arrivalMessages: [message(1), message(2), message(3)] });
    expect(action()).toBeNull();
  });

  // The chat finds its place a frame or two after it shows again, with no
  // render of its own: a reply that came while it was hidden still gets its
  // pill once that place turns out to be above the newest message.
  it("shows once the chat has found its place above the newest message, with no render after", async () => {
    let ready = false;
    await update({ enabled: false, isReadingReady: () => ready, arrivalMessages: [message(1), message(2)] });
    await update({ enabled: true });
    expect(action()).toBeNull();
    ready = true;
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
    });
    expect(action()).not.toBeNull();
  });

  it("clears when a reply grows the content under a reader at the bottom", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).not.toBeNull();
    // The reader got to the newest message without a scroll event: the
    // transcript's content changed under them.
    metrics.scrollTop = 800;
    await act(async () => {
      options.scrollContainerRef.current!.appendChild(document.createElement("div"));
      // Looked at once per frame.
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
    });
    expect(action()).toBeNull();
  });

  it("does not signal an arrival the reader already sees at the bottom", async () => {
    metrics.scrollTop = 800;
    await update({ arrivalMessages: [message(1), message(2)] });
    expect(action()).toBeNull();
    container.setAttribute("hidden", "");
    await update({ arrivalMessages: [message(1), message(2), message(3)] });
    expect(action()).not.toBeNull();
  });

  it("suppresses the action while access is unresolved or the chat surface is inactive", async () => {
    await update({ arrivalMessages: [message(1), message(2)] });
    await update({ hasResolvedHistory: false });
    expect(action()).toBeNull();
    await update({ hasResolvedHistory: true, enabled: false });
    expect(action()).toBeNull();
  });
});
