// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationState } from "../../../conversations/ConversationsProvider";
import { NEW_CHAT_GREETING, useStartNewChat } from "../useStartNewChat";

const PROJECT = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  conversations: [] as ConversationState[],
  activeConversationId: null as string | null,
  createConversation: vi.fn(),
  setConversationControllerId: vi.fn(),
  openConversationTab: vi.fn(),
  createBlank: vi.fn(),
}));

vi.mock("../../../conversations/ConversationsProvider", () => ({
  useConversations: () => ({
    conversations: mocks.conversations,
    activeConversationId: mocks.activeConversationId,
    createConversation: mocks.createConversation,
    setConversationControllerId: mocks.setConversationControllerId,
  }),
}));
vi.mock("../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({ openConversationTab: mocks.openConversationTab }),
}));
vi.mock("../../../sdk/instafy", () => ({
  controllerClient: { conversations: { createBlank: mocks.createBlank } },
}));

function chat(overrides: Partial<ConversationState>): ConversationState {
  return {
    localId: "chat", controllerId: null, title: "New chat", visibility: "public", lifecycleStatus: "active",
    parentConversationId: null, threadKind: null, ownerAgent: null, activeGoal: null, originMessageId: null,
    delegatedByAgentId: null, messages: [], draft: "", draftEditorState: null, assistantEnabled: true,
    extraAgentHandles: [], unreadCount: 0, createdAt: 1, pendingRunIds: [], awaitingLeaseRunIds: [],
    pendingRunSubmittedAt: {}, runtimePreference: null, ...overrides,
  } as ConversationState;
}

const greeting = (id: string) => ({
  id, role: "assistant" as const, content: NEW_CHAT_GREETING, timestamp: 1, files: null, messageType: "status", metadata: null,
});

describe("New chat", () => {
  let container: HTMLDivElement;
  let root: Root;
  let start: () => void;
  const beforeOpen = vi.fn();
  /** The tab opens in the press itself, from the chat just made: the workspace lists it a render later. */
  const opensMade = ["made", { fallbackConversation: expect.objectContaining({ localId: "made" }) }];

  function Probe() {
    start = useStartNewChat({ activeProjectId: PROJECT, beforeOpen });
    return null;
  }

  async function render() {
    await act(async () => root.render(<Probe />));
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.createConversation.mockImplementation(() => chat({ localId: "made" }));
    mocks.createBlank.mockResolvedValue({ conversationId: "22222222-2222-4222-8222-222222222222" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("requests desktop focus after opening, unless focus has moved elsewhere", async () => {
    const focus = vi.fn();
    const other = document.createElement("button");
    document.body.appendChild(other);
    window.addEventListener("instafy:focus-composer", focus);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.useFakeTimers();
    try {
      mocks.conversations = [];
      await render();
      await act(async () => start());
      expect(focus).not.toHaveBeenCalled();
      vi.advanceTimersToNextFrame();
      expect(focus).toHaveBeenCalledOnce();
      await act(async () => start());
      other.focus();
      vi.advanceTimersToNextFrame();
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      window.removeEventListener("instafy:focus-composer", focus);
      other.remove();
    }
  });

  // A local test: the space's first, empty "New chat" stayed in the tab bar
  // beside every chat New chat made after it.
  it("stays in an empty chat instead of making another", async () => {
    mocks.conversations = [chat({ localId: "first", controllerId: "33333333-3333-4333-8333-333333333333", messages: [greeting("g")] })];
    mocks.activeConversationId = "first";
    await render();
    await act(async () => start());
    expect(mocks.createConversation).not.toHaveBeenCalled();
    expect(mocks.createBlank).not.toHaveBeenCalled();
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith("first");
    expect(beforeOpen).toHaveBeenCalledOnce();
    expect(beforeOpen).toHaveBeenCalledBefore(mocks.openConversationTab);
  });

  it("goes to an empty chat that is open elsewhere", async () => {
    mocks.conversations = [
      chat({ localId: "empty" }),
      chat({ localId: "busy", title: "Plan a weekend", messages: [{ id: "u", role: "user", content: "Plan a weekend", timestamp: 2 }] }),
    ];
    mocks.activeConversationId = "busy";
    await render();
    await act(async () => start());
    expect(mocks.createConversation).not.toHaveBeenCalled();
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith("empty");
  });

  // A chat loaded from the server keeps its history there until it is
  // opened, and an untitled one is still "New chat": that is no empty chat.
  it("never takes a chat with history on the server for an empty one", async () => {
    const history = chat({ localId: "history", controllerId: "44444444-4444-4444-8444-444444444444", hasRemoteMessages: true });
    mocks.conversations = [history, chat({ localId: "rebuilt", remoteSummaryPending: true })];
    mocks.activeConversationId = "history";
    await render();
    await act(async () => start());
    expect(mocks.createConversation).toHaveBeenCalledOnce();
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith(...opensMade);
  });

  // In a team space every member sees the others' chats: one a teammate just
  // made, empty, is theirs. Nor is a tool's own thread a chat to land in.
  it("never takes someone else's empty chat, or a tool's", async () => {
    mocks.conversations = [
      chat({ localId: "teammate", controllerId: "55555555-5555-4555-8555-555555555555", startedByOther: true }),
      chat({ localId: "tool", toolSource: "site" }),
    ];
    for (const active of ["teammate", "tool", null]) {
      vi.clearAllMocks();
      mocks.createConversation.mockImplementation(() => chat({ localId: "made" }));
      mocks.activeConversationId = active;
      await render();
      await act(async () => start());
      expect(mocks.createConversation, String(active)).toHaveBeenCalledOnce();
      expect(mocks.openConversationTab, String(active)).toHaveBeenCalledExactlyOnceWith(...opensMade);
    }
  });

  it("makes a chat when every chat has something in it, or a draft", async () => {
    mocks.conversations = [
      chat({ localId: "busy", title: "Plan a weekend", messages: [{ id: "u", role: "user", content: "Plan a weekend", timestamp: 2 }] }),
      chat({ localId: "drafted", draft: "Find a hotel" }),
      chat({ localId: "private", visibility: "private" }),
    ];
    mocks.activeConversationId = "busy";
    await render();
    await act(async () => start());
    expect(mocks.createConversation).toHaveBeenCalledOnce();
    expect(beforeOpen).toHaveBeenCalledBefore(mocks.openConversationTab);
    expect(mocks.openConversationTab).toHaveBeenCalledExactlyOnceWith(...opensMade);
    expect(mocks.createBlank).toHaveBeenCalledWith({ projectId: PROJECT, metadata: { title: "New chat", localId: "made" } });
  });
});
