// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatSendQueueKeys, readChatSendQueue, type QueuedChatSendItem } from "../chatSendQueueStorage";
import { useChatLocalSendQueue } from "../useChatLocalSendQueue";
import type { ChatMessage } from "../../types";

const A = chatSendQueueKeys("project-1", "conv-a", "chat-a", "user-1");
const B = chatSendQueueKeys("project-1", "conv-b", "chat-b", "user-1");

const item = (message: string): QueuedChatSendItem => ({
  id: message, message, editorState: null, createdAt: 1, targetAgentHandles: ["octo"], browserPageTarget: null, browserLaunchMode: null,
});
const words = (items: QueuedChatSendItem[]) => items.map((entry) => entry.message);

describe("useChatLocalSendQueue", () => {
  let container: HTMLDivElement;
  let root: Root;
  let renders: string[][];
  let setQueue: ReturnType<typeof useChatLocalSendQueue>[1];

  function Panel({ keys, messages }: { keys: string[]; messages: ChatMessage[] }) {
    const [queue, set] = useChatLocalSendQueue(keys, messages);
    renders.push(words(queue));
    setQueue = set;
    return null;
  }
  const open = (keys: string[], messages: ChatMessage[] = []) => act(async () => {
    renders = [];
    root.render(<Panel keys={keys} messages={messages} />);
  });
  const add = (set: typeof setQueue, message: string) => act(async () => set((previous) => [...previous, item(message)]));

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("never shows a chat, not for one render, what waits in another", async () => {
    await open(A);
    await add(setQueue, "for A");
    await open(B);
    expect(renders).toEqual([[]]);
    expect(window.localStorage.getItem(B[0])).toBeNull();
    await open(A);
    expect(renders).toEqual([["for A"]]);
  });

  it("changes the queue of the chat it was made for once another chat is open", async () => {
    await open(A);
    const setA = setQueue;
    await open(B);
    await add(setA, "sent from A");
    expect(renders.at(-1)).toEqual([]);
    expect(words(readChatSendQueue(A[0]))).toEqual(["sent from A"]);
    expect(readChatSendQueue(B[0])).toEqual([]);
  });

  it("keeps what is added after its panel closed, and shows it in the next one", async () => {
    await open(A);
    const setA = setQueue;
    await act(async () => root.unmount());
    root = createRoot(container);
    await add(setA, "sent as the panel closed");
    await open(A);
    expect(renders).toEqual([["sent as the panel closed"]]);
  });

  it("keeps a person's messages from who signs in next", async () => {
    await open(A);
    await add(setQueue, "mine");
    await open(chatSendQueueKeys("project-1", "conv-a", "chat-a", "user-2"));
    expect(renders).toEqual([[]]);
  });

  it("finds a chat's messages again after a restart that gives it another local id", async () => {
    await open(A);
    await add(setQueue, "before the restart");
    await open(chatSendQueueKeys("project-1", "chat-a", "chat-a", "user-1"));
    expect(renders).toEqual([["before the restart"]]);
  });

  it("takes over what waits from before the chat was on the server, and from before queues named their person", async () => {
    await open(chatSendQueueKeys("project-1", "conv-a", null, "user-1"));
    await add(setQueue, "sent as the chat was made");
    window.localStorage.setItem("instafy.chat.sendQueue.v1:project-1:conv-a",
      JSON.stringify([item("from last week"), { ...item("sent as the chat was made"), message: "as it was before an edit" }]));
    await open(A);
    expect(renders).toEqual([["sent as the chat was made", "from last week"]]);
    await act(async () => setQueue((previous) => previous.slice(1)));
    expect(renders.at(-1)).toEqual(["from last week"]);
    expect(A.map((key) => window.localStorage.getItem(key) !== null)).toEqual([true, false, false]);
  });

  it("lets go of a message the controller answers already, which a page that closed never heard", async () => {
    const message = (id: string, clientMessageId: string, runId?: string): ChatMessage => ({
      id, role: "user", content: clientMessageId, timestamp: 1, files: null,
      metadata: { prompt_metadata: { clientMessageId }, ...(runId ? { runId } : {}) },
    });
    await open(A);
    for (const waiting of ["answered", "recorded", "on its way"]) await add(setQueue, waiting);
    // Two whose words were edited: one was answered since, of the other only what it was.
    await act(async () => setQueue((previous) => [...previous,
      { ...item("edited, then answered"), clientMessageId: "answered too" }, { ...item("answered"), message: "edited since", clientMessageId: "new" }]));
    await open(A, [
      message("aaaaaaaa-0000-4000-8000-000000000001", "answered", "run-1"),
      message("aaaaaaaa-0000-4000-8000-000000000002", "recorded"),
      message("aaaaaaaa-0000-4000-8000-000000000003", "answered too", "run-3"),
      message("user-1798236186504", "on its way", "run-2"),
    ]);
    // Not for one render: the automatic send would take it.
    expect(renders.every((shown) => shown.join() === "recorded,on its way,edited since")).toBe(true);
    expect(words(readChatSendQueue(A[0]))).toEqual(["recorded", "on its way", "edited since"]);
  });

  it("follows another window that sends from the same queue", async () => {
    await open(A);
    await add(setQueue, "sent over there");
    await act(async () => {
      window.localStorage.removeItem(A[0]);
      window.dispatchEvent(new StorageEvent("storage", { key: A[0] }));
    });
    expect(renders.at(-1)).toEqual([]);
  });

  it("holds on to a message that storage has no room for, and leaves there what it had", async () => {
    // A chat of its own: what storage doesn't hold, the page remembers.
    const full = chatSendQueueKeys("project-1", "conv-full", "chat-full", "user-1");
    window.localStorage.setItem(full[2], JSON.stringify([item("from last week")]));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    await open(full);
    await add(setQueue, "no room");
    expect(renders.at(-1)).toEqual(["from last week", "no room"]);
    await open(B);
    await open(full);
    expect(renders).toEqual([["from last week", "no room"]]);
    expect(words(readChatSendQueue(full[2]))).toEqual(["from last week"]);
  });
});
