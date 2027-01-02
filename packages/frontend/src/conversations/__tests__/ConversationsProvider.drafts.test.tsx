// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ userId: "user-a", projectId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }));
const updateMetadata = vi.hoisted(() => vi.fn());
vi.mock("../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: session.userId } }) }));
vi.mock("../../projects/useProject", () => ({ useProject: () => ({ activeProjectId: session.projectId }) }));
vi.mock("../../runtime/useRuntime", () => ({ useRuntime: () => ({ runtime: {}, runs: [] }) }));
vi.mock("../../sdk/instafy", () => ({ controllerClient: { core: { enabled: true }, conversations: { updateMetadata } } }));
vi.mock("../useConversationProviderEffects", async () => ({
  useConversationControllerSync: () => ({ remoteConversationHistoryResolved: true }),
  useConversationRunEffects: vi.fn(), usePendingConversationEffects: vi.fn(),
  useConversationMetadataPersistence: (await import("../useConversationMetadataPersistence")).useConversationMetadataPersistence,
}));
import { ConversationsProvider, useConversations } from "../ConversationsProvider";
import { persistWorkspaceTabsState } from "../../workspace/workspaceTabPersistence";
import { createConversationGoal } from "../conversationGoals";

let current: ReturnType<typeof useConversations>;
let root: Root;
let container: HTMLDivElement;
function Consumer() { current = useConversations(); return null; }
async function render() {
  await act(async () => root.render(<StrictMode><ConversationsProvider><Consumer /></ConversationsProvider></StrictMode>));
}
async function draft(value: string) {
  await act(async () => current.setConversationDraft(current.activeConversationId!, value));
}
beforeEach(() => {
  updateMetadata.mockReset().mockResolvedValue(true);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  session.userId = "user-a"; session.projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  window.history.replaceState(null, "", `/?projectId=${session.projectId}&conversationId=draft-chat`);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); sessionStorage.clear();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

it("restores the mounted composer after reload and clears persisted text after sending", async () => {
  await render(); await draft("Keep this message");
  await act(async () => root.unmount()); root = createRoot(container); await render();
  expect(current.activeConversation?.draft).toBe("Keep this message");
  await draft("");
  await act(async () => root.unmount()); root = createRoot(container); await render();
  expect(current.activeConversation?.draft).toBe("");
});

it("skips duplicate edits and message-only saves, but commits editor and title changes immediately", async () => {
  await render();
  await draft("Follow up");
  const chat = current.activeConversation!;
  const key = sessionStorage.key(0)!;
  const read = vi.spyOn(Storage.prototype, "getItem");
  try {
    await draft("Follow up");
    expect(current.activeConversation).toBe(chat);
    await act(async () => current.appendMessages(chat.localId, [{
      id: "reply", role: "assistant", authorId: null, content: "Start", timestamp: 1,
      files: null, messageType: null, metadata: null,
    }]));
    await act(async () => current.updateMessage(chat.localId, "reply", message => ({ ...message, content: "Done" })));
    expect(current.activeConversation?.messages[0].content).toBe("Done");
    expect(read).not.toHaveBeenCalledWith(key);
  } finally { read.mockRestore(); }
  await act(async () => current.setConversationDraft(chat.localId, chat.draft, "formatting"));
  expect(JSON.parse(sessionStorage.getItem(key)!).drafts[0].draftEditorState).toBe("formatting");
  await act(async () => current.setConversationTitle(chat.localId, "New title"));
  expect(JSON.parse(sessionStorage.getItem(key)!).drafts[0].title).toBe("New title");
});

it("retries a failed draft write on the next commit even when only unread state changes", async () => {
  await render();
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("blocked"); });
  try { await draft("Keep this"); } finally { write.mockRestore(); }
  expect(sessionStorage.length).toBe(0);
  await act(async () => current.markConversationRead(current.activeConversationId!));
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).toContain("Keep this");
});

it.each([null, "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"])("reopens the selected draft on a bare launch with controller %s", async (controllerId) => {
  await render();
  if (controllerId) await act(async () => current.setConversationControllerId("draft-chat", controllerId));
  await draft("Keep this message");
  await act(async () => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, "", "/studio");
  persistWorkspaceTabsState({ projects: { [session.projectId]: {
    conversations: ["draft-chat"], activeConversationId: "draft-chat",
  } } });
  try {
    await render();
    expect(current.activeConversation).toMatchObject({ localId: "draft-chat", controllerId, draft: "Keep this message" });
  } finally {
    localStorage.removeItem("instafy.workspace.tabs");
  }
});

it("isolates drafts through space changes and an A to B to A account switch", async () => {
  await render(); await draft("Space A, account A");
  session.projectId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  expect(current.conversations.every(c => !c.draft)).toBe(true);
  await draft("Space B, account A");
  session.userId = "user-b"; await render();
  expect(current.conversations.every(c => !c.draft)).toBe(true);
  await draft("Space B, account B");
  session.userId = "user-a"; await render();
  expect(current.conversations.map(c => c.draft)).toContain("Space B, account A");
  session.projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  expect(current.conversations.map(c => c.draft)).toContain("Space A, account A");
  expect(current.conversations.map(c => c.draft)).not.toContain("Space B, account B");
});

it.each(["preflight", "dispatch"])("recovers a released draft when %s fails after the sender signed out", async stage => {
  await render();
  const chat = current.activeConversationId!;
  const recover = { draft: "  Lunch at noon?\n", draftEditorState: "rich text" };
  await draft(recover.draft);
  const sender = current;
  await draft("");
  if (stage === "dispatch") await act(async () => sender.appendMessages(chat, [{
    id: "local", role: "user", authorId: session.userId, content: "Optimistic copy", timestamp: 1,
    files: null, messageType: null, metadata: { clientMessageId: "client-1" },
  }]));
  session.userId = "user-b"; await render();
  await draft("B's own words");
  await act(async () => {
    if (stage === "dispatch") sender.removeUnsentMessage(chat, "client-1", recover);
    else sender.recoverDraft(chat, recover);
  });
  expect(current.activeConversation).toMatchObject({ draft: "B's own words", messages: [] });
  expect(current.activeConversation?.nextDraft).toBeUndefined();
  expect(JSON.stringify(sessionStorage)).not.toContain("Optimistic copy");
  session.userId = "user-a"; await render();
  expect(current.activeConversation).toMatchObject({ ...recover, messages: [] });
  session.userId = "user-b"; await render();
  expect(current.activeConversation?.draft).toBe("B's own words");
});

it("merges a departed sender's recovery with newer saved drafts, including another chat", async () => {
  await render();
  const sender = current;
  const chat = sender.activeConversationId!;
  session.userId = "user-b"; await render();
  session.userId = "user-a"; await render();
  await act(async () => {
    current.setConversationDraft(chat, "New words", "new editor state");
    current.setNextDraft(chat, "Later idea");
    current.createConversation({ localId: "other-chat", select: false });
    current.setConversationDraft("other-chat", "Also new", "another editor state");
  });
  session.userId = "user-b"; await render();
  await act(async () => sender.recoverDraft(chat, { draft: "Earlier words", draftEditorState: "older" }));
  expect(current.conversations.every(c => !c.draft && !c.nextDraft)).toBe(true);
  session.userId = "user-a"; await render();
  expect(current.activeConversation).toMatchObject({
    draft: "New words", draftEditorState: "new editor state", nextDraft: "Earlier words\n\nLater idea",
  });
  expect(current.conversations.find(c => c.localId === "other-chat")).toMatchObject({
    draft: "Also new", draftEditorState: "another editor state",
  });
});

it.each([false, true])("recovers into the live composer after A to B to A with explicit sign-out %s", async signOut => {
  // RequireAuth removes the entire provider while signed out.
  const leave = async () => {
    if (signOut) await act(async () => root.render(null));
  };
  await render();
  const sender = current;
  const chat = sender.activeConversationId!;
  await leave();
  session.userId = "user-b"; await render();
  await draft("B's own words");
  await leave();
  session.userId = "user-a"; await render();
  await draft("A newer draft");
  await act(async () => sender.removeUnsentMessage(chat, "client-1", {
    draft: "Earlier words", draftEditorState: "older",
  }));
  expect(current.activeConversation).toMatchObject({ draft: "A newer draft", nextDraft: "Earlier words" });
  await draft("A newer edit");
  await leave();
  session.userId = "user-b"; await render();
  expect(current.activeConversation?.draft).toBe("B's own words");
  expect(current.activeConversation?.nextDraft).toBeUndefined();
  await leave();
  session.userId = "user-a"; await render();
  expect(current.activeConversation).toMatchObject({ draft: "A newer edit", nextDraft: "Earlier words" });
});

it("leaves a departed sender's saved drafts intact if a recovery would exceed storage limits", async () => {
  await render();
  const sender = current;
  await draft("Keep this");
  session.userId = "user-b"; await render();
  await act(async () => sender.recoverDraft(sender.activeConversationId!, {
    draft: "x".repeat(1_000_000), draftEditorState: null,
  }));
  session.userId = "user-a"; await render();
  expect(current.activeConversation?.draft).toBe("Keep this");
});

// A check can find that a message needs an AI once its sender is in another space.
// Or the send can fail by then, whether its message had shown in the chat or not.
it.each([
  ["it needs an AI", false, () => current.recoverDraft],
  ["it failed before it showed", false, () => null],
  ["it failed after it showed", true, () => null],
])("puts words that come back into the chat they left, in a space that was left too: %s", async (_why, shown, recoverDraft) => {
  await render();
  const chat = current.activeConversationId!;
  const recover = { draft: "Lunch at noon?", draftEditorState: null };
  if (shown) await act(async () => current.appendMessages(chat, [{
    id: "sent", role: "user", authorId: session.userId, content: recover.draft, timestamp: 1,
    files: null, messageType: null, metadata: { clientMessageId: "client-1" },
  }]));
  session.projectId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  await act(async () => { (recoverDraft() ?? ((id: string) => current.removeUnsentMessage(id, "client-1", recover)))(chat, recover); });
  expect(current.conversations.every(c => !c.draft)).toBe(true);
  session.projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  expect(current.conversations.find(c => c.localId === chat)).toMatchObject({ draft: "Lunch at noon?", messages: [] });
});

it("takes a sent message out of the box in a space that was left, unless other words are there", async () => {
  await render(); await draft("Lunch at noon?");
  const chat = current.activeConversationId!;
  const inSpace = async (id: string) => { session.projectId = id; await render(); };
  await inSpace("bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  await act(async () => current.setConversationDraft(chat, "", null, { draft: "Something else" }));
  await inSpace("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  expect(current.conversations.find(c => c.localId === chat)?.draft).toBe("Lunch at noon?");
  await inSpace("bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  await act(async () => current.setConversationDraft(chat, "", null, { draft: "Lunch at noon?" }));
  await inSpace("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  expect(current.conversations.find(c => c.localId === chat)?.draft).toBe("");
});

it("keeps words that came back to a space that was left through a reload", async () => {
  await render();
  const chat = current.activeConversationId!;
  session.projectId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  await act(async () => current.recoverDraft(chat, { draft: "Lunch at noon?", draftEditorState: null }));
  await act(async () => root.unmount()); root = createRoot(container);
  session.projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  expect(current.conversations.map(c => c.draft)).toContain("Lunch at noon?");
});

// unavailableChat.integration.test.tsx plays how a chat is lost, and which words come back.
it("puts what a lost chat never got in the message box of the new one in its place", async () => {
  await render(); await draft("Bring the cups");
  const chat = current.activeConversationId!;
  await act(async () => current.setConversationControllerId(chat, "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
  await act(async () => current.setConversationControllerId(chat, null, [{ draft: "Lunch at noon?", draftEditorState: null }]));
  expect(current.activeConversation).toMatchObject({
    localId: chat, controllerId: null, draft: "Bring the cups", nextDraft: "Lunch at noon?",
  });
});

// Otherwise the reply to a first message goes to a second chat with the same words in it.
it("links a chat to the one made for its first message in a space that was left meanwhile", async () => {
  await render();
  const chat = current.activeConversationId!;
  session.projectId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  await act(async () => current.setConversationControllerId(chat, "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
  expect(current.conversations.every(c => !c.controllerId)).toBe(true);
  session.projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"; await render();
  expect(current.conversations.find(c => c.localId === chat)).toMatchObject({ controllerId: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
});

it("projects a local goal edit without racing the command's awaited controller write", async () => {
  await render();
  const id = current.activeConversationId!;
  await act(async () => current.setConversationControllerId(id, "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
  const goal = createConversationGoal("Verify the change", session.userId);
  await act(async () => current.setConversationGoal(id, goal));
  expect(current.activeConversation?.activeGoal).toEqual(goal);
  expect(updateMetadata).not.toHaveBeenCalled();
});


it("does not let a saved command overwrite a newer goal snapshot", async () => {
  await render();
  const id = current.activeConversationId!;
  const original = createConversationGoal("Original objective", session.userId);
  await act(async () => current.setConversationGoal(id, original, null));
  expect(current.activeConversation?.activeGoal).toEqual(original);
  const replacement = createConversationGoal("New objective", session.userId);
  await act(async () => current.setConversationGoal(id, replacement));
  await act(async () => current.setConversationGoal(id, { ...original, status: "completed" }, original));
  expect(current.activeConversation?.activeGoal).toEqual(replacement);
  expect(updateMetadata).not.toHaveBeenCalled();
});

// docs/Local-Engine-Turns.md 5.5: a send the controller refused was never
// recorded, so its message leaves the chat, and nothing else does.
it("takes a refused send's own message out of the chat, and only that one", async () => {
  await render();
  const id = current.activeConversationId!;
  const message = (messageId: string, clientMessageId: string, role: "user" | "assistant" = "user") => ({
    id: messageId, role, authorId: role === "user" ? session.userId : null, content: messageId, timestamp: 1,
    files: null, messageType: null, metadata: { clientMessageId },
  });
  await act(async () => current.appendMessages(id, [message("earlier", "client-1"), message("unsent", "client-2")]));
  await act(async () => current.removeUnsentMessage(id, "client-2"));
  expect(current.activeConversation?.messages.map((entry) => entry.id)).toEqual(["earlier"]);
});
