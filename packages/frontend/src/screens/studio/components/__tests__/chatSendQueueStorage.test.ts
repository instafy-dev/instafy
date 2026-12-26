// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  chatSendQueueKeys,
  queuedItemNotSent,
  readChatSendQueue,
  restoreEditedQueueItem,
  writeChatSendQueue,
  type QueuedChatSendItem,
} from "../chatSendQueueStorage";

describe("chatSendQueueStorage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it.each([
    { current: ["a", "c", "new"], expected: ["a", "b", "c", "new"] },
    { current: ["a", "new"], expected: ["a", "b", "new"] },
    { current: ["new"], expected: ["b", "new"] },
    { current: ["b", "a", "c"], expected: ["a", "b", "c"] },
  ])("preserves the original local slot as neighbours change: %j", ({ current, expected }) => {
    const item = (id: string): QueuedChatSendItem => ({
      id, message: id, editorState: null, createdAt: 1, targetAgentHandles: [], browserPageTarget: null, browserLaunchMode: null,
    });
    expect(restoreEditedQueueItem(current.map(item), item("b"), ["a", "b", "c"]).map((entry) => entry.id)).toEqual(expected);
  });

  it("never keeps two chats' messages in one place", () => {
    // A link opened before its chat could be read leaves an empty chat behind,
    // whose local id is the linked chat's on the server.
    const leftBehind = chatSendQueueKeys("project-1", "server-c", null, "user-1");
    const linked = chatSendQueueKeys("project-1", "conv-1", "server-c", "user-1");
    expect(linked.filter((key) => leftBehind.includes(key))).toEqual([]);
  });

  it("preserves an exact Shared Browser runtime override across reloads", () => {
    const [key] = chatSendQueueKeys("project-1", "conversation-1", null, "user-1");
    const item: QueuedChatSendItem = {
      id: "queued-1",
      message: "Click the visible link",
      editorState: null,
      createdAt: 1_786_000_000_000,
      targetAgentHandles: ["octo"],
      browserPageTarget: {
        id: "page-1",
        url: "https://example.com/",
        host: "example.com",
        label: "Example Domain",
      },
      browserLaunchMode: null,
      metadata: { browserTransport: "shared" },
      runtimeOverride: {
        runtimeId: "shared-runtime-1",
        runtimeDisplayName: null,
        preferRuntime: true,
      },
      clientMessageId: "edited-1",
    };

    writeChatSendQueue(key, [item]);

    expect(readChatSendQueue(key)).toEqual([item]);
  });

  it.each(["allowance", { reason: "No." }, { reason: "" }, "not-sent", "ai", "credits"] as const)(
    "remembers across reloads why a message was not sent (%j)", (why) => {
      const [key] = chatSendQueueKeys("project-1", "conversation-1", null, "user-1");
      const item: QueuedChatSendItem = {
        id: "a", message: "a", editorState: null, createdAt: 1, targetAgentHandles: [], browserPageTarget: null, browserLaunchMode: null,
        metadata: null,
      };
      const kept = queuedItemNotSent(item, why);
      // Either the person sends it again, or it has a time for its next try.
      expect(Boolean(kept.needsManualSend ?? kept.reason)).toBe(!kept.retry);
      // A late failure of an older try doesn't change that. Their Send now does.
      expect(Boolean(queuedItemNotSent(kept, "not-sent").retry)).toBe(Boolean(kept.retry));
      expect(queuedItemNotSent(kept, "not-sent", true).retry).toBeDefined();
      // However often it failed, the next try is never far.
      const worn = Array.from({ length: 20 }).reduce<QueuedChatSendItem>((last) => queuedItemNotSent(last, why), item);
      expect(worn.retry?.wait ?? 30_000).toBe(30_000);
      writeChatSendQueue(key, [kept]);
      expect(readChatSendQueue(key)).toEqual([kept]);
      window.localStorage.setItem(key, JSON.stringify([{ ...item, retry: { at: "soon" } }]));
      expect(readChatSendQueue(key)).toEqual([item]);
    });
});
