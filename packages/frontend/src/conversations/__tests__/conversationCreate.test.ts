import { describe, expect, it } from "vitest";

import type { ChatMessage } from "../../screens/studio/types";
import {
  conversationsReducer,
  createInitialConversation,
  type ConversationsAction,
  type ConversationState,
  type ConversationsState,
} from "../conversationState";

const CONTROLLER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const LOCAL_ID = "with-ada";

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "greeting", role: "assistant", content: "This chat is private.", timestamp: 2,
    files: null, messageType: "status", metadata: null, ...overrides,
  };
}

function chat(overrides: Partial<ConversationState>): ConversationState {
  return { ...createInitialConversation({ localId: LOCAL_ID, controllerId: CONTROLLER_ID }), visibility: "private", ...overrides };
}

const onScreen = chat({ localId: "on-screen", controllerId: null, visibility: "public", draft: "For later" });
const before: ConversationsState = {
  projectKey: "project", conversations: [onScreen], activeId: onScreen.localId, sequence: 2, runMap: {},
};
const run = (...actions: ConversationsAction[]) => actions.reduce(conversationsReducer, before);
const add = (conversation: ConversationState, select = false): ConversationsAction => ({ type: "CREATE", conversation, select });

// The page asks the server for a chat, and hears of it twice: from the answer,
// and from the live event that everyone gets. Either can come first.
describe("CREATE for a chat that is here already", () => {
  const own = add(chat({ title: "Chat with Ada", messages: [message({})] }), true);
  const live = add(chat({ title: "Chat with Ada", createdAt: 1 }));

  it.each([
    ["the live event", [live, own]],
    ["the answer", [own, live]],
  ])("ends in one chat with its name, its greeting and the focus when %s comes first", (_first, actions) => {
    const next = run(...actions);
    expect(next.conversations).toEqual([onScreen, expect.objectContaining({
      localId: LOCAL_ID, controllerId: CONTROLLER_ID, title: "Chat with Ada", visibility: "private", messages: [message({})],
    })]);
    expect(next.activeId).toBe(LOCAL_ID);
  });

  it.each([
    ["the live event", [add(chat({})), own]],
    ["the answer", [own, add(chat({}))]],
  ])("keeps the name that one of them has when %s comes first", (_first, actions) => {
    expect(run(...actions).conversations[1].title).toBe("Chat with Ada");
  });

  it("keeps what came into it meanwhile", () => {
    const hello = message({ id: "hello", content: "Hello!", messageType: null, authorId: "ada", role: "user", timestamp: 3 });
    const next = run(live,
      { type: "APPLY_REMOTE_MESSAGE", conversationId: LOCAL_ID, message: hello, currentUserId: "me" },
      { type: "LINK_RUN", runId: "run-1", conversationId: LOCAL_ID },
      { type: "SET_DRAFT", id: LOCAL_ID, draft: "Lunch?", editorState: null },
      own);
    expect(next.conversations[1]).toMatchObject({
      messages: [message({}), hello], draft: "Lunch?", pendingRunIds: ["run-1"], unreadCount: 0,
    });
    expect(next.runMap).toEqual({ "run-1": LOCAL_ID });
  });

  it("stays in the background, unread, when nobody asked to see it", () => {
    const hello = message({ id: "hello", messageType: null, authorId: "ada", role: "user" });
    const next = run(live, { type: "APPLY_REMOTE_MESSAGE", conversationId: LOCAL_ID, message: hello, currentUserId: "me" }, live);
    expect(next.activeId).toBe(onScreen.localId);
    expect(next.conversations).toEqual([onScreen, expect.objectContaining({ messages: [hello], unreadCount: 1 })]);
  });

  it("does not join two server chats of the same local ID", () => {
    const mine = chat({ title: "Chat with Ada" });
    const other = chat({ controllerId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff", title: "Invoices", visibility: "public" });
    expect(run(add(mine), add(other)).conversations).toEqual([onScreen, mine, other]);
  });
});
