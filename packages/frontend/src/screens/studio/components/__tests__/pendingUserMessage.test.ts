import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../types";
import type { QueuedChatSendItem } from "../chatSendQueueStorage";
import { pendingUserMessageForTranscript as pendingRow } from "../pendingUserMessage";

const pending: ChatMessage = {
  id: "local", role: "user", authorId: "me", content: "hello", timestamp: 100,
  metadata: { clientMessageId: "send-2" },
};

describe("pending user bubble", () => {
  it("keeps identical sends distinct and ignores an assistant echo", () => {
    const earlier = { ...pending, id: "earlier", metadata: { clientMessageId: "send-1" } };
    expect(pendingRow(pending, [earlier, { ...pending, role: "assistant" }], [])).toBe(pending);
    expect(pendingRow(null, [earlier], [])).toBeNull();
  });

  it.each([
    { clientMessageId: "send-2" },
    { prompt_metadata: { client_message_id: "send-2" } },
  ])("yields immediately to the optimistic or stored user message with the same id", metadata => {
    expect(pendingRow(pending, [{ ...pending, id: "new-id", metadata }], [])).toBeNull();
  });

  it("hands off to the matching local or server queue entry exactly once", () => {
    const queued: QueuedChatSendItem = {
      id: "send-2", message: "hello", editorState: null, targetAgentHandles: ["octo"],
      createdAt: 100, browserPageTarget: null, browserLaunchMode: null,
    };
    expect(pendingRow(pending, [], [queued])).toBeNull();
    expect(pendingRow(pending, [], [{ ...queued, id: "server", clientMessageId: "send-2" }])).toBeNull();
    expect(pendingRow(pending, [], [{ ...queued, clientMessageId: "edited" }])).toBe(pending);
  });
});
