import { describe, expect, it } from "vitest";

import type { ChatMessage } from "../../screens/studio/types";
import {
  conversationsReducer,
  createInitialConversation,
  type ConversationsState,
} from "../conversationState";

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "message-id",
    role: "user",
    authorId: "user-1",
    content: "Fix the failing login test",
    timestamp: 1,
    files: null,
    messageType: null,
    metadata: null,
    ...overrides,
  };
}

const UNSENT = message({ id: "local-2", metadata: { clientMessageId: "client-2" } });

function stateWith(messages: ChatMessage[]): ConversationsState {
  const chat = { ...createInitialConversation({ localId: "chat" }), messages };
  const other = { ...createInitialConversation({ localId: "other" }), messages: [UNSENT] };
  return { projectKey: "project", conversations: [chat, other], activeId: chat.localId, sequence: 2, runMap: {} };
}

// docs/Local-Engine-Turns.md 11.6: a send the controller refused because a
// turn engine can't take it was never recorded, so only this page's copy of
// the person's message goes.
describe("REMOVE_UNSENT_MESSAGE", () => {
  it("takes the person's unsent message out of that chat only, by its client id", () => {
    const earlier = message({ id: "server-1", metadata: { clientMessageId: "client-1" } });
    const refusal = message({
      id: "error-1",
      role: "assistant",
      content: "Claude Code can't take attachments yet. Send your message without them.",
      messageType: "error",
      metadata: { messageType: "error" },
    });
    const next = conversationsReducer(stateWith([earlier, UNSENT, refusal]), {
      type: "REMOVE_UNSENT_MESSAGE",
      id: "chat",
      clientMessageId: "client-2",
    });

    expect(next.conversations[0]?.messages.map((entry) => entry.id)).toEqual(["server-1", "error-1"]);
    // Another chat's message with the same client id stays.
    expect(next.conversations[1]?.messages.map((entry) => entry.id)).toEqual(["local-2"]);
  });

  it("clears an accepted image draft in its own tab only if both text and editor still match", () => {
    const state = stateWith([]);
    state.activeId = "other";
    const expected = { draft: "Size", draftEditorState: "rich" };
    Object.assign(state.conversations[0], expected);
    Object.assign(state.conversations[1], expected);
    const clear = { type: "SET_DRAFT", id: "chat", draft: "", editorState: null, expected } as const;
    const result = conversationsReducer(state, clear);
    expect(result.conversations[0]).toMatchObject({ draft: "", draftEditorState: null });
    expect(result.conversations[1]).toBe(state.conversations[1]);
    Object.assign(state.conversations[0], { draft: "Size " });
    expect(conversationsReducer(state, clear)).toBe(state);
    Object.assign(state.conversations[0], { draft: "Size", draftEditorState: "new" });
    expect(conversationsReducer(state, clear)).toBe(state);
  });

  it("clears a sent message from its own chat's box by its words, never newer ones", () => {
    const state = stateWith([]);
    state.activeId = "other";
    Object.assign(state.conversations[0], { draft: "Size ", draftEditorState: "rich" });
    const clear = { type: "SET_DRAFT", id: "chat", draft: "", editorState: null, expected: { draft: "Size" } } as const;
    expect(conversationsReducer(state, clear).conversations[0]).toMatchObject({ draft: "", draftEditorState: null });
    Object.assign(state.conversations[0], { draft: "Another question" });
    expect(conversationsReducer(state, clear)).toBe(state);
  });

  it("restores the draft to its own chat without changing a newer message", () => {
    const state = stateWith([UNSENT]);
    const recover = { draft: UNSENT.content, draftEditorState: "editor" };
    const action = { type: "REMOVE_UNSENT_MESSAGE", id: "chat", clientMessageId: "client-2", recover } as const;
    expect(conversationsReducer(state, action).conversations[0]).toMatchObject({ ...recover, messages: [] });
    state.activeId = "other";
    const newer = { draft: "New question", draftEditorState: "newer" };
    Object.assign(state.conversations[0], newer);
    const result = conversationsReducer(state, action);
    expect(result.conversations[0]).toMatchObject({ ...newer, nextDraft: UNSENT.content, messages: [] });
    expect(result.conversations[1]).toBe(state.conversations[1]);
  });

  it("recovers a refused steer without an optimistic row and preserves a newer draft", () => {
    const state = stateWith([]);
    const recover = { draft: "Correction", draftEditorState: "editor" };
    const action = { type: "RECOVER_DRAFT", id: "chat", recover } as const;
    expect(conversationsReducer(state, action).conversations[0]).toMatchObject(recover);
    const newer = { draft: "New question", draftEditorState: "newer" };
    Object.assign(state.conversations[0], newer);
    expect(conversationsReducer(state, action).conversations[0]).toMatchObject({ ...newer, nextDraft: "Correction" });
  });

  it("still recovers the draft when a teammate sends the same text", () => {
    const teammate = message({ id: "00000000-0000-4000-8000-000000000001", authorId: "other", metadata: { clientMessageId: "other" } });
    const state = conversationsReducer(stateWith([UNSENT]), {
      type: "APPLY_REMOTE_MESSAGE", conversationId: "chat", message: teammate, currentUserId: "user-1",
    });
    const result = conversationsReducer(state, {
      type: "REMOVE_UNSENT_MESSAGE", id: "chat", clientMessageId: "client-2",
      recover: { draft: UNSENT.content, draftEditorState: null },
    });
    expect(result.conversations[0].draft).toBe(UNSENT.content);
    expect(result.conversations[0].messages.map(row => row.id)).toEqual([teammate.id]);
  });

  it("keeps a late controller echo with the same client ID", () => {
    const state = stateWith([{ ...UNSENT, id: "00000000-0000-4000-8000-000000000001" }]);
    expect(conversationsReducer(state, {
      type: "REMOVE_UNSENT_MESSAGE", id: "chat", clientMessageId: "client-2",
    })).toBe(state);
  });

  it("never takes out an assistant message, and changes nothing when no message matches", () => {
    const reply = message({ id: "reply-1", role: "assistant", metadata: { clientMessageId: "client-2" } });
    const state = stateWith([reply]);
    const next = conversationsReducer(state, { type: "REMOVE_UNSENT_MESSAGE", id: "chat", clientMessageId: "client-2" });
    expect(next).toBe(state);
    expect(
      conversationsReducer(state, { type: "REMOVE_UNSENT_MESSAGE", id: "chat", clientMessageId: "client-9" }),
    ).toBe(state);
  });
});
