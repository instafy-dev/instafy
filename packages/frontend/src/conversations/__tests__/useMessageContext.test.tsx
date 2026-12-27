// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMessageContext, type MessageContextTarget } from "../useMessageContext";
import { fetchMessageContext, MessageContextUnavailableError, type MessageContextPage } from "../../services/runtimeController/messageContext";
import type { ChatMessage } from "../../screens/studio/types";
import { mapControllerMessageToChat } from "../conversationMessageUtils";

vi.mock("../../services/runtimeController/messageContext", () => ({
  fetchMessageContext: vi.fn(), MessageContextUnavailableError: class extends Error { constructor(message: string, readonly accessDenied = false) { super(message); } },
}));
const target: MessageContextTarget = { userId: "user-a", projectId: "project-a", conversationId: "chat-a", messageId: "middle", visitKey: "visit-a" };
function page(ids: string[], overrides: Partial<MessageContextPage> = {}): MessageContextPage {
  return { anchorMessageId: "middle", messages: ids.map((id) => ({
    id, conversationId: "chat-a", projectId: "project-a", sessionId: null, promptId: null, runId: null,
    role: "user", content: id, metadata: null, createdAt: "2026-09-10T10:00:00Z",
  })), olderCursor: ids.at(-1) ?? null, newerCursor: ids[0] ?? null, hasOlder: true, hasNewer: true, ...overrides };
}
/** A page of an agent's turns, newest first. "a:step", "a:reply" and "a:usage" are job a's; "middle" and "ask" are the person's. */
function turnPage(ids: string[], overrides: Partial<MessageContextPage> = {}): MessageContextPage {
  const window = page(ids, overrides);
  return { ...window, messages: window.messages.map((message) => {
    const [jobId, kind] = message.id.split(":");
    if (!kind) return message;
    return { ...message, role: "assistant", metadata: kind.startsWith("reply")
      ? { source: "agent", jobId, outcome: "succeeded" }
      : { source: "agent", jobId, kind: "update", outcome: "in_progress", messageType: "command_execution" } };
  }) };
}
/** What the chat itself shows, oldest first. */
function chat(ids: string[]): ChatMessage[] {
  return turnPage(ids).messages.map(mapControllerMessageToChat);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("targeted message context", () => {
  let root: Root;
  let container: HTMLDivElement;
  let api: ReturnType<typeof useMessageContext>;
  function Probe({ selected, latest }: { selected: MessageContextTarget | null; latest?: ChatMessage[] }) { api = useMessageContext(selected, latest); return <div>{api.messages.map((message) => message.content).join(",")}</div>; }
  async function render(selected: MessageContextTarget | null = target, latest?: ChatMessage[]) { await act(async () => root.render(<Probe selected={selected} latest={latest} />)); }
  const shown = () => api.messages.map((message) => message.id);
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.mocked(fetchMessageContext).mockReset();
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT; });

  it("loads the exact scoped target, then extends both boundaries with deduplicated anchors", async () => {
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["new", "middle", "old"]))
      .mockResolvedValueOnce(page(["old", "older"], { hasOlder: false }))
      .mockResolvedValueOnce(page(["newest", "new"], { hasNewer: false }));
    await render();
    expect(fetchMessageContext).toHaveBeenNthCalledWith(1, expect.objectContaining(target));
    expect(api.messages.map((message) => message.id)).toEqual(["old", "middle", "new"]);
    const idle = deferred<void>();
    await act(async () => { void api.loadOlder(() => idle.promise); });
    expect(api.messages.map(message => message.id)).toEqual(["old", "middle", "new"]);
    await act(async () => idle.resolve());
    expect(fetchMessageContext).toHaveBeenNthCalledWith(2, expect.objectContaining({ messageId: "old", before: 40, after: 0 }));
    await act(async () => api.loadNewer());
    expect(fetchMessageContext).toHaveBeenNthCalledWith(3, expect.objectContaining({ messageId: "new", before: 0, after: 40 }));
    expect(api.messages.map((message) => message.id)).toEqual(["older", "old", "middle", "new", "newest"]);
    expect(api.hasOlder).toBe(false); expect(api.hasNewer).toBe(false);
  });

  it.each([
    { ...target, userId: "user-b" },
    { ...target, projectId: "project-b", conversationId: "chat-b" },
    { ...target, messageId: "second", visitKey: "visit-b" },
    null,
  ])("cancels and ignores a late result when target scope changes: %j", async (next) => {
    const pending = deferred<MessageContextPage>();
    vi.mocked(fetchMessageContext).mockReturnValueOnce(pending.promise).mockResolvedValue(page(["second"]));
    await render();
    const signal = vi.mocked(fetchMessageContext).mock.calls[0][0].signal;
    await render(next);
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(page(["middle"])));
    expect(container.textContent).toBe(next ? "second" : "");
  });

  it("clears the targeted window on revoked access during pagination", async () => {
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"]))
      .mockRejectedValueOnce(new MessageContextUnavailableError("Unavailable", true));
    await render();
    await act(async () => api.loadOlder());
    expect(api.messages).toEqual([]); expect(api.unavailable).toBe(true);
    expect(api.accessDenied).toBe(true);
    await act(async () => api.loadNewer());
    expect(fetchMessageContext).toHaveBeenCalledTimes(2);
  });

  it("keeps the readable window on a transient page error and retries the same boundary", async () => {
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"]))
      .mockRejectedValueOnce(new Error("Try again"))
      .mockResolvedValueOnce(page(["old", "older"], { hasOlder: false }));
    await render();
    await act(async () => api.loadOlder());
    expect(api.messages.map((message) => message.id)).toEqual(["old", "middle"]);
    expect(api.error).toBe("Try again");
    expect(api.newerError).toBeNull();
    await act(async () => api.loadOlder());
    expect(api.messages.map((message) => message.id)).toEqual(["older", "old", "middle"]);
    expect(api.error).toBeNull();
  });

  it("keeps newer-page failure and retry scoped to the boundary without discarding loaded history", async () => {
    const pending = deferred<MessageContextPage>();
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["new", "middle", "old"]))
      .mockResolvedValueOnce(page(["old", "older"], { hasOlder: false }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page(["newest", "new"], { hasNewer: false }));
    await render();
    await act(async () => api.loadOlder());
    let request!: Promise<void>;
    await act(async () => { request = api.loadNewer(); });
    expect(api.loadingNewer).toBe(true);
    expect(api.newerError).toBeNull();
    await act(async () => api.loadNewer());
    expect(fetchMessageContext).toHaveBeenCalledTimes(3);
    await act(async () => { pending.reject(new Error("Could not load newer messages.")); await request; });
    expect(api.loadingNewer).toBe(false);
    expect(api.newerError).toBe("Could not load newer messages.");
    expect(api.messages.map(message => message.id)).toEqual(["older", "old", "middle", "new"]);
    await act(async () => api.loadNewer());
    expect(fetchMessageContext).toHaveBeenNthCalledWith(4, expect.objectContaining({ messageId: "new", before: 0, after: 40 }));
    expect(api.messages.map(message => message.id)).toEqual(["older", "old", "middle", "new", "newest"]);
    expect(api.newerError).toBeNull();
    expect(api.loadingNewer).toBe(false);
  });

  it("does not expose access failures as a retryable newer-page error", async () => {
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"]))
      .mockRejectedValueOnce(new MessageContextUnavailableError("Access revoked", true));
    await render();
    await act(async () => api.loadNewer());
    expect(api.accessDenied).toBe(true);
    expect(api.messages).toEqual([]);
    expect(api.error).toBe("Access revoked");
    expect(api.newerError).toBeNull();
    expect(api.loadingNewer).toBe(false);
  });

  // An agent's turn is one row, which says how the turn is going. Cut off, a
  // turn that had ended long ago read "Status unavailable", without its answer.
  describe("around an agent's turn", () => {
    it("reads on to the end of the turn it would cut, and stops there", async () => {
      const more = deferred<MessageContextPage>();
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step2", "a:step1", "middle"]))
        .mockReturnValueOnce(more.promise)
        .mockResolvedValueOnce(turnPage(["b:reply", "b:step", "ask", "a:usage"], { hasNewer: false, newerCursor: null }));
      await render();
      // The message itself does not wait for the rest of the turn.
      expect(shown()).toEqual(["middle", "a:step1", "a:step2"]);
      expect(api.loadingNewer).toBe(true);
      expect(fetchMessageContext).toHaveBeenNthCalledWith(2, expect.objectContaining({ messageId: "a:step2", before: 0, after: 50 }));
      await act(async () => more.resolve(turnPage(["b:step", "ask", "a:usage", "a:reply", "a:step3", "a:step2"])));
      expect(shown()).toEqual(["middle", "a:step1", "a:step2", "a:step3", "a:reply", "a:usage"]);
      expect(api.loadingNewer).toBe(false); expect(api.hasNewer).toBe(true);
      await act(async () => api.loadNewer());
      expect(fetchMessageContext).toHaveBeenNthCalledWith(3, expect.objectContaining({ messageId: "a:usage", before: 0, after: 40 }));
      expect(shown()).toEqual(["middle", "a:step1", "a:step2", "a:step3", "a:reply", "a:usage", "ask", "b:step", "b:reply"]);
      expect(api.hasNewer).toBe(false);
    });

    it("does not cut a turn that began before the first one ended", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step1", "middle"]))
        .mockResolvedValueOnce(turnPage(["b:step2", "a:reply", "b:step1", "a:step1"]))
        .mockResolvedValueOnce(turnPage(["c:step", "ask", "b:reply", "b:step2"]));
      await render();
      expect(shown()).toEqual(["middle", "a:step1", "b:step1", "a:reply", "b:step2", "b:reply"]);
      expect(api.hasNewer).toBe(true);
    });

    it("reads on after a page of newer messages too", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"]))
        .mockResolvedValueOnce(turnPage(["a:step1", "ask", "middle"]))
        .mockResolvedValueOnce(turnPage(["later", "a:reply", "a:step1"]));
      await render();
      expect(fetchMessageContext).toHaveBeenCalledTimes(1);
      await act(async () => api.loadNewer());
      expect(shown()).toEqual(["old", "middle", "ask", "a:step1", "a:reply"]);
      expect(api.hasNewer).toBe(true);
    });

    it("takes a turn the next page says nothing of for one that ended without a last word", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step1", "middle"]))
        .mockResolvedValueOnce(turnPage(["b:step1", "ask", "a:step1"]));
      await render();
      expect(fetchMessageContext).toHaveBeenCalledTimes(2);
      expect(shown()).toEqual(["middle", "a:step1"]);
      expect(api.hasNewer).toBe(true); expect(api.loading).toBe(false);
    });

    it("reads a bounded number of pages for a turn without end", async () => {
      let step = 1;
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step1", "middle"]))
        .mockImplementation(async () => turnPage([`a:step${step + 1}`, `a:step${step++}`]));
      await render();
      expect(fetchMessageContext).toHaveBeenCalledTimes(11);
      expect(shown().at(-1)).toBe("a:step11");
      expect(api.hasNewer).toBe(true); expect(api.loading).toBe(false);
    });

    it("keeps the message readable when the rest of the turn does not load, and offers it again", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step1", "middle"]))
        .mockRejectedValueOnce(new Error("Try again"))
        .mockResolvedValueOnce(turnPage(["a:reply", "a:step1"], { hasNewer: false, newerCursor: null }));
      await render();
      expect(shown()).toEqual(["middle", "a:step1"]);
      expect(api.newerError).toBe("Try again"); expect(api.loading).toBe(false);
      await act(async () => api.loadNewer());
      expect(shown()).toEqual(["middle", "a:step1", "a:reply"]);
      expect(api.newerError).toBeNull();
    });

    it("follows the chat once it reaches the newest message", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(turnPage(["a:step1", "middle", "old"], { hasNewer: false, newerCursor: null }));
      await render(target, chat(["middle", "a:step1"]));
      expect(shown()).toEqual(["old", "middle", "a:step1"]);
      await render(target, chat(["middle", "a:step1", "a:step2", "a:reply"]));
      expect(shown()).toEqual(["old", "middle", "a:step1", "a:step2", "a:reply"]);
      expect(fetchMessageContext).toHaveBeenCalledTimes(1);
    });

    it("never joins the chat's newest messages across a gap", async () => {
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["new", "middle", "old"]));
      await render(target, chat(["new", "newest"]));
      expect(shown()).toEqual(["old", "middle", "new"]);
      vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"], { hasNewer: false, newerCursor: null }));
      await render({ ...target, visitKey: "visit-b" }, chat(["new", "newest"]));
      expect(shown()).toEqual(["old", "middle"]);
    });
  });

  it("discards a newer-page failure after navigating to another message", async () => {
    const pending = deferred<MessageContextPage>();
    vi.mocked(fetchMessageContext).mockResolvedValueOnce(page(["middle", "old"]))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page(["second"]));
    await render();
    let request!: Promise<void>;
    await act(async () => { request = api.loadNewer(); });
    const signal = vi.mocked(fetchMessageContext).mock.calls[1][0].signal;
    await render({ ...target, messageId: "second", visitKey: "visit-b" });
    expect(signal.aborted).toBe(true);
    await act(async () => { pending.reject(new Error("Old request failed")); await request; });
    expect(api.messages.map(message => message.id)).toEqual(["second"]);
    expect(api.newerError).toBeNull();
    expect(api.loadingNewer).toBe(false);
  });
});
