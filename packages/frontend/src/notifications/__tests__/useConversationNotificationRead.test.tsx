// @vitest-environment jsdom
import { act, useRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../services/runtimeController/productNotifications", () => ({ readConversationProductNotifications: read }));
vi.mock("../notificationPresentation", () => ({ NOTIFICATION_RECEIVED_EVENT: "notification-read-test" }));
import { useConversationNotificationRead, type ArrivedMessage } from "../useConversationNotificationRead";
import { setNotificationSession } from "../notificationSession";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
const id = (index: number) => `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`;
const rect = (top = 0, height = 2) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 300, width: 300, height, toJSON: () => ({}) }) as DOMRect;
const observers: FakeIntersectionObserver[] = [];
class FakeIntersectionObserver {
  readonly elements = new Set<Element>();
  readonly observe = vi.fn((element: Element) => this.elements.add(element));
  readonly unobserve = vi.fn((element: Element) => this.elements.delete(element));
  readonly disconnect = vi.fn(() => this.elements.clear());
  constructor(readonly callback: IntersectionObserverCallback, readonly options: IntersectionObserverInit) { observers.push(this); }
  emit(elements = [...this.elements], intersecting = true) {
    this.callback(elements.map((element) => ({ target: element, isIntersecting: intersecting, intersectionRect: element.getBoundingClientRect() })) as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
  }
}
function Harness({ userId = ACCOUNT, messages = [id(1)], enabled = true, hidden = false, grouped, arrivals = null, open = false }: {
  userId?: string; messages?: string[]; enabled?: boolean; hidden?: boolean; grouped?: string[];
  arrivals?: ArrivedMessage[] | null; open?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useConversationNotificationRead({ currentUserId: userId, conversationId: CONVERSATION, rootRef: ref as RefObject<HTMLElement | null>, enabled, arrivals, open });
  return <div ref={ref} data-testid="transcript" hidden={hidden}>
    {messages.map((messageId, index) => <div key={messageId} data-chat-message-id={messageId} data-top={index * 3}>{messageId}</div>)}
    {grouped ? <div data-chat-message-id="agent-job-thread:job-1" data-chat-message-ids={grouped.join(" ")} data-top={messages.length * 3}>thread</div> : null}
  </div>;
}

describe("reading only visible persisted conversation messages", () => {
  let root: Root;
  let container: HTMLDivElement;
  let visibility: DocumentVisibilityState;
  let covered: boolean;
  const acknowledged = vi.fn();
  async function render(props: Parameters<typeof Harness>[0] = {}) {
    await act(async () => root.render(<Harness {...props} />));
  }
  async function advance(ms = 250) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
  async function emit(elements?: Element[], intersecting = true) {
    await act(async () => observers.at(-1)!.emit(elements, intersecting));
  }
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers(); read.mockReset(); read.mockResolvedValue(undefined); observers.length = 0;
    visibility = "visible"; covered = false; acknowledged.mockReset();
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-chat-message-id") ? rect(Number(this.dataset.top), 2) : rect(0, 700);
    });
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn((_x: number, y: number) => {
      if (covered) return document.body;
      // Harness rows occupy two pixels of each three-pixel slot. Resolve the
      // current slot directly, including rows moved after observation, rather
      // than rescanning and measuring every row for each production hit test.
      const element = document.querySelector(`[data-chat-message-id][data-top="${Math.floor(y / 3) * 3}"]`);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return box.top <= y && box.bottom >= y ? element : null;
    }) });
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    setNotificationSession({ userId: ACCOUNT, accessToken: "token-a" });
    window.addEventListener("notification-read-test", acknowledged);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    window.removeEventListener("notification-read-test", acknowledged);
    setNotificationSession(null); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("does not read on selection or hydration; sends only exact visible source UUIDs", async () => {
    await render({ messages: [id(1), id(2), "synthetic-thread-preview"] });
    await advance(5_000); expect(read).not.toHaveBeenCalled();
    expect(observers[0].options.root).toBeNull(); expect(observers[0].elements.size).toBe(2);
    const first = container.querySelector(`[data-chat-message-id="${id(1)}"]`)!;
    await emit([first]); await advance();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0]).toMatchObject({ conversationId: CONVERSATION, messageIds: [id(1)], expectedUserId: ACCOUNT, accessToken: "token-a" });
    await emit([first]); await advance(); expect(read).toHaveBeenCalledOnce();
    const second = container.querySelector(`[data-chat-message-id="${id(2)}"]`)!;
    await emit([second]); await advance();
    expect(read.mock.calls[1][0].messageIds).toEqual([id(2)]);
  });

  it("skips geometry and hit tests for acknowledged rows while scrolling", async () => {
    await render({ grouped: [id(2), id(3)] });
    await emit();
    await advance();
    expect(read).toHaveBeenCalledOnce();
    vi.mocked(document.elementFromPoint).mockClear();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockClear();
    const transcript = container.querySelector('[data-testid="transcript"]')!;
    for (let i = 0; i < 60; i++) transcript.dispatchEvent(new Event("scroll"));
    expect(HTMLElement.prototype.getBoundingClientRect).not.toHaveBeenCalled();
    expect(document.elementFromPoint).not.toHaveBeenCalled();
    await render({ grouped: [id(2), id(3), id(4)] });
    await emit();
    await advance();
    expect(read.mock.calls[1][0].messageIds).toEqual([id(4)]);
  });

  it("requires fresh viewport observation after a hidden document becomes visible", async () => {
    visibility = "hidden"; await render(); await emit(); await advance(); expect(read).not.toHaveBeenCalled();
    visibility = "visible";
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await advance(); expect(read).not.toHaveBeenCalled();
    await emit(); await advance(); expect(read).toHaveBeenCalledOnce();
  });

  it("keeps an open Desktop chat unread when Electron reports visible after minimization", async () => {
    vi.stubGlobal("instafyDesktop", { notify: vi.fn() });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const first = { id: id(1), timestamp: 1 };
    const next = { id: id(2), timestamp: 2 };
    await render({ open: true, arrivals: [first] });
    await emit();
    focus.mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("blur")));
    await render({ open: true, messages: [id(1), id(2)], arrivals: [first, next] });
    await emit(); await advance(5_000);
    expect(read).not.toHaveBeenCalled();

    focus.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await advance();
    expect(read).not.toHaveBeenCalled();
    await emit(); await advance();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].messageIds).toEqual([id(1), id(2)]);
  });

  it("does not read a hidden chat pane or messages covered by a modal", async () => {
    await render({ hidden: true }); await emit(); await advance(); expect(read).not.toHaveBeenCalled();
    await render(); covered = true; await emit(); await advance(); expect(read).not.toHaveBeenCalled();
    covered = false; await act(async () => window.dispatchEvent(new Event("focus")));
    await advance(); expect(read).not.toHaveBeenCalled();
    await emit(); await advance(); expect(read).toHaveBeenCalledOnce();
  });

  it("drops a pending acknowledgement when scrolling away or switching chat tabs", async () => {
    await render(); const elements = [...observers[0].elements]; await emit(elements); await emit(elements, false);
    await advance(); expect(read).not.toHaveBeenCalled();
    await emit(elements); await render({ enabled: false }); await advance(); expect(read).not.toHaveBeenCalled();
  });

  it("uses current hit-test geometry when scrolling without another intersection callback", async () => {
    covered = true; await render(); await emit(); await advance(); expect(read).not.toHaveBeenCalled();
    const message = container.querySelector<HTMLElement>("[data-chat-message-id]")!;
    message.dataset.top = "120";
    covered = false;
    await act(async () => container.querySelector('[data-testid="transcript"]')!.dispatchEvent(new Event("scroll")));
    await advance(); expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].messageIds).toEqual([id(1)]);
  });

  it("chunks exact visible IDs into bounded nonoverlapping requests", async () => {
    const messages = Array.from({ length: 205 }, (_, index) => id(index));
    await render({ messages }); await emit(); await advance(1_000);
    expect(read.mock.calls.map(([request]) => request.messageIds.length)).toEqual([100, 100, 5]);
    expect(read.mock.calls.flatMap(([request]) => request.messageIds)).toEqual(messages);
  });

  it("retries transient failures with the same captured account and stops after three attempts", async () => {
    read.mockRejectedValue(new Error("Offline")); await render(); await emit();
    await advance(250); await advance(1_000); await advance(2_000); await advance(20_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls.every(([request]) => request.accessToken === "token-a" && request.messageIds[0] === id(1))).toBe(true);
    read.mockResolvedValue(undefined);
    await act(async () => window.dispatchEvent(new Event("online"))); await emit(); await advance();
    expect(read).toHaveBeenCalledTimes(4); expect(acknowledged).toHaveBeenCalledOnce();
  });

  it("never retries or publishes late results after an account switch, including A→B→A", async () => {
    let reject!: (error: Error) => void;
    read.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no; }));
    await render(); await emit(); await advance();
    const captured = read.mock.calls[0][0]; expect(captured.isCurrent()).toBe(true);
    await act(async () => setNotificationSession({ userId: OTHER, accessToken: "token-b" }));
    await render({ userId: OTHER, messages: [id(2)] });
    await act(async () => setNotificationSession({ userId: ACCOUNT, accessToken: "token-a" }));
    await render(); expect(captured.isCurrent()).toBe(false);
    await act(async () => reject(new Error("Late failure"))); await advance(20_000);
    expect(read).toHaveBeenCalledOnce(); expect(acknowledged).not.toHaveBeenCalled();
  });

  it("observes newly rendered source IDs without treating all hydrated messages as read", async () => {
    await render(); await emit(); await advance();
    await render({ messages: [id(1), id(2)] });
    await advance(); expect(read).toHaveBeenCalledOnce();
    await emit([container.querySelector(`[data-chat-message-id="${id(2)}"]`)!]); await advance();
    expect(read.mock.calls[1][0].messageIds).toEqual([id(2)]);
  });

  it("tracks changed subtrees and moved rows without rescanning the transcript on streamed text", async () => {
    await render();
    const transcript = container.querySelector('[data-testid="transcript"]')!;
    const original = transcript.firstElementChild!;
    const scan = vi.spyOn(transcript, "querySelectorAll");
    const wrapper = document.createElement("section");
    const reply = document.createElement("div");
    reply.dataset.chatMessageId = id(2);
    reply.dataset.top = "3";
    wrapper.append(reply);
    await act(async () => { transcript.append(wrapper); });
    const observer = observers[0];
    expect(observer.elements.has(reply)).toBe(true);
    await act(async () => {
      reply.append(document.createElement("strong"), "more text");
      wrapper.append(original);
    });
    expect(observer.unobserve).not.toHaveBeenCalled();
    await emit();
    await advance();
    expect(new Set(read.mock.calls[0][0].messageIds)).toEqual(new Set([id(1), id(2)]));
    await act(async () => { reply.removeAttribute("data-chat-message-id"); });
    expect(observer.elements.has(reply)).toBe(false);
    await act(async () => { wrapper.remove(); });
    expect(observer.elements.size).toBe(0);
    expect(scan).not.toHaveBeenCalled();
  });

  it("acknowledges the source replies a synthesized agent job thread row presents", async () => {
    await render({ messages: [], grouped: [id(7), "local-optimistic", id(8)] });
    const row = container.querySelector('[data-chat-message-id="agent-job-thread:job-1"]')!;
    expect(observers[0].elements.has(row)).toBe(true);
    await emit([row]); await advance();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].messageIds).toEqual([id(7), id(8)]);
    // A reply appended to the running thread is acknowledged once it shows.
    await render({ messages: [], grouped: [id(9), id(7), id(8)] });
    await emit(); await advance();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0].messageIds).toEqual([id(9)]);
  });
});

// Seen Oct 30: a reply landed while its chat's Browser view was in
// front, stayed unread, and Home showed it under Unread with a badge on the
// rail, the team and the space. A reply that lands in the chat the person has
// open, with the window visible, is read in either view.
describe("reading a reply as it lands in the open chat", () => {
  let root: Root;
  let container: HTMLDivElement;
  let visibility: DocumentVisibilityState;
  const at = (index: number) => ({ id: id(index), timestamp: 1_000 + index });
  async function render(props: Parameters<typeof Harness>[0] = {}) {
    await act(async () => root.render(<Harness {...props} />));
  }
  async function advance(ms = 250) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers(); read.mockReset(); read.mockResolvedValue(undefined); observers.length = 0;
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    setNotificationSession({ userId: ACCOUNT, accessToken: "token-a" });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    setNotificationSession(null); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("reads a reply that lands while the chat's Browser view is in front, and never the history it opened on", async () => {
    // The transcript is hidden behind the Browser view: no row of it is on screen.
    const view = { messages: [id(1), id(2)], enabled: false, hidden: true, open: true };
    await render({ ...view, arrivals: [at(1), at(2)] });
    await advance(5_000);
    expect(read).not.toHaveBeenCalled();
    await render({ ...view, messages: [id(1), id(2), id(3)], arrivals: [at(1), at(2), at(3)] });
    await advance();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0]).toMatchObject({ conversationId: CONVERSATION, messageIds: [id(3)], expectedUserId: ACCOUNT });
    // Read once: the next look sends nothing more.
    await advance(5_000);
    expect(read).toHaveBeenCalledOnce();
  });

  it("reads a reply that lands in Chat wherever the transcript is scrolled", async () => {
    await render({ messages: [id(1)], open: true, arrivals: [at(1)] });
    await advance();
    await render({ messages: [id(1), id(2)], open: true, arrivals: [at(1), at(2)] });
    await advance();
    // No intersection was reported: the new row is not on screen.
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].messageIds).toEqual([id(2)]);
  });

  it.each([
    ["the window is hidden", { open: true }, () => { visibility = "hidden"; }],
    ["a file or a preview is in front of the chat", { open: false }, () => {}],
  ] as const)("leaves a reply unread that lands while %s", async (_name, view, arrange) => {
    await render({ ...view, enabled: false, hidden: true, arrivals: [at(1)] });
    arrange();
    await render({ ...view, enabled: false, hidden: true, messages: [id(1), id(2)], arrivals: [at(1), at(2)] });
    visibility = "visible";
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await advance(5_000);
    expect(read).not.toHaveBeenCalled();
  });

  it("counts an older message the newest page lists later as history", async () => {
    await render({ enabled: false, hidden: true, open: true, arrivals: [at(5)] });
    await render({ enabled: false, hidden: true, open: true, arrivals: [at(3), at(5)] });
    await advance(5_000);
    expect(read).not.toHaveBeenCalled();
  });
});

