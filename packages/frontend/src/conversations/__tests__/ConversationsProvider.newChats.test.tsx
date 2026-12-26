// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ControllerConversationCreated } from "../../services/runtimeController/conversations";

const SPACE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ME = "99999999-8888-4777-8666-555555555555";
const ADA = "77777777-6666-4555-8444-333333333333";
const CHAT = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const page = vi.hoisted(() => ({ creations: [] as unknown[] }));
const server = vi.hoisted(() => ({
  createBlank: vi.fn(), listForProject: vi.fn(), recordMessage: vi.fn(), sendMessage: vi.fn(), updateMetadata: vi.fn(),
}));
vi.mock("../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: ME } }) }));
vi.mock("../../projects/useProject", () => ({ useProject: () => ({ activeProjectId: SPACE }) }));
vi.mock("../../runtime/useRuntime", () => {
  const none: unknown[] = [];
  const ack = () => {};
  return { useRuntime: () => ({
    runtime: {}, runs: none, leasedRunIds: {}, clearRunLease: ack, pendingConversationCreations: page.creations,
    ackConversationCreations: () => { page.creations = none; }, pendingConversationUpdates: none, ackConversationUpdates: ack,
    pendingConversationMessages: none, ackConversationMessages: ack,
  }) };
});
vi.mock("../../sdk/instafy", () => ({ controllerClient: {
  core: { enabled: true }, conversations: server, runtimes: { ensure: vi.fn(), fetchStatus: vi.fn() },
} }));

import { ConversationsProvider, useConversations } from "../ConversationsProvider";
import { useConversationControllerDispatch } from "../useConversationControllerDispatch";
import { useCreatePrivateConversation } from "../../screens/studio/hooks/useCreatePrivateConversation";

let chats: ReturnType<typeof useConversations>;
let record: ReturnType<typeof useConversationControllerDispatch>["recordMessageToController"];
let startPrivateChat: ReturnType<typeof useCreatePrivateConversation>;
const showStatus = vi.fn();
const onCreated = vi.fn();
let root: Root;

function Page() {
  chats = useConversations();
  record = useConversationControllerDispatch({
    ...chats, activeProjectId: SPACE, currentUserId: ME, showStatus,
    preferredRuntimeId: null, runtimeStatuses: [], effectiveRuntimeId: null, effectiveRuntimeSource: "auto",
  } as unknown as Parameters<typeof useConversationControllerDispatch>[0]).recordMessageToController;
  startPrivateChat = useCreatePrivateConversation({
    projectId: SPACE, userId: ME, accessToken: "token", createConversation: chats.createConversation, showStatus, onCreated,
  });
  return null;
}
const render = () => act(async () => root.render(<ConversationsProvider><Page /></ConversationsProvider>));
const open = async (address: string) => {
  window.history.replaceState(null, "", `/studio?projectId=${SPACE}${address}`);
  await render();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  // The chat list is still loading all the while.
  server.listForProject.mockReturnValue(new Promise(() => {}));
  page.creations = [];
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

// The server tells every device of a new chat before it answers the one that asked.
it("starts one private chat when the live event is ahead of the server's answer", async () => {
  await open("&conversationId=unsent");
  await act(async () => chats.setConversationDraft("unsent", "Between us"));
  const unsent = chats.activeConversation;
  let answer: (made: unknown) => void = () => {};
  server.createBlank.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  await act(async () => { void startPrivateChat({ userId: ADA, displayName: "Ada" }); });
  const { metadata } = server.createBlank.mock.calls[0][0];

  page.creations = [{ conversationId: CHAT, projectId: SPACE, sessionId: null, createdBy: ME, metadata, visibility: "private",
    createdAt: "2026-12-25T12:00:00.000Z", updatedAt: "2026-12-25T12:00:00.000Z" } satisfies ControllerConversationCreated];
  await render();
  expect(chats.activeConversation).toEqual(unsent);

  await act(async () => answer({ conversationId: CHAT, initialParticipantUserIds: [ADA] }));
  expect(chats.conversations).toEqual([unsent, expect.objectContaining({
    localId: metadata.localId, controllerId: CHAT, title: "Chat with Ada", visibility: "private", draft: "",
    messages: [expect.objectContaining({ content: expect.stringContaining("This chat is private") })],
  })]);
  expect(chats.activeConversationId).toBe(metadata.localId);
  expect(onCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ localId: metadata.localId }));
});

it("records a message in the chat of the link the page was opened with", async () => {
  server.recordMessage.mockResolvedValue({ id: "message-1", conversationId: CHAT, projectId: SPACE, role: "user", content: "Hello" });
  await open(`&conversationControllerId=${CHAT}`);
  await act(async () => { await record(chats.activeConversationId!, "Hello"); });
  expect(server.recordMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: CHAT, content: "Hello" }));
  expect(server.createBlank).not.toHaveBeenCalled();
});

it("records a private message in a chat of its own while the chat of a link pressed meanwhile is looked up", async () => {
  const own = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  server.createBlank.mockResolvedValue({ conversationId: own });
  server.recordMessage.mockResolvedValue({ id: "message-1", conversationId: own, projectId: SPACE, role: "user", content: "Between us" });
  await open("&conversationId=unsent");
  await act(async () => { chats.createConversation({ visibility: "private", assistantEnabled: false }); });
  const localId = chats.activeConversationId!;
  await open(`&conversationControllerId=${CHAT}`);
  await act(async () => { await record(localId, "Between us"); });
  expect(server.recordMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: own, content: "Between us" }));
  expect(chats.activeConversation).toMatchObject({ localId, controllerId: own, visibility: "private" });
});
