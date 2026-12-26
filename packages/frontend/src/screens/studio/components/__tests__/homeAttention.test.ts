import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationState } from "../../../../conversations/ConversationsProvider";
import type { NotificationInboxItem } from "../../../../sdk/instafy";
import type { RunRecord } from "../../../../types";
import type { ChatMessage } from "../../types";
import {
  buildHomeAttentionEntries,
  excludeVisibleConversationInboxItems,
  resolveVisibleChatControllerId,
} from "../../homeAttention";

function createMessage(id: string, content: string, timestamp: number): ChatMessage {
  return {
    id,
    role: "assistant",
    content,
    timestamp,
  };
}

function createConversation(
  localId: string,
  overrides: Partial<ConversationState> = {},
): ConversationState {
  return {
    localId,
    title: overrides.title ?? `Conversation ${localId}`,
    visibility: overrides.visibility ?? "public",
    lifecycleStatus: overrides.lifecycleStatus ?? "active",
    controllerId: overrides.controllerId ?? localId,
    parentConversationId: overrides.parentConversationId ?? null,
    threadKind: overrides.threadKind ?? null,
    ownerAgent: overrides.ownerAgent ?? null,
    originMessageId: overrides.originMessageId ?? null,
    delegatedByAgentId: overrides.delegatedByAgentId ?? null,
    messages:
      overrides.messages ??
      [createMessage(`${localId}-message`, `Preview for ${localId}`, Date.parse("2026-03-16T11:55:00Z"))],
    draft: overrides.draft ?? "",
    draftEditorState: overrides.draftEditorState ?? null,
    assistantEnabled: overrides.assistantEnabled ?? true,
    extraAgentHandles: overrides.extraAgentHandles ?? [],
    unreadCount: overrides.unreadCount ?? 0,
    createdAt: overrides.createdAt ?? Date.parse("2026-03-16T11:50:00Z"),
    pendingRunIds: overrides.pendingRunIds ?? [],
    awaitingLeaseRunIds: overrides.awaitingLeaseRunIds ?? [],
    pendingRunSubmittedAt: overrides.pendingRunSubmittedAt ?? {},
    runtimePreference: overrides.runtimePreference ?? null,
    activeGoal: overrides.activeGoal ?? null,
  };
}

function createInboxItem(
  conversationId: string,
  overrides: Partial<NotificationInboxItem> = {},
): NotificationInboxItem {
  return {
    projectId: overrides.projectId ?? "project-1",
    projectName: overrides.projectName ?? "Alpha Space",
    orgId: overrides.orgId ?? "org-1",
    orgName: overrides.orgName ?? "Instafy",
    conversationId,
    conversationTitle: overrides.conversationTitle ?? `Inbox ${conversationId}`,
    lastMessageId: overrides.lastMessageId ?? `${conversationId}-message`,
    lastMessageAt: overrides.lastMessageAt ?? "2026-03-16T11:55:00Z",
    lastMessagePreview: overrides.lastMessagePreview ?? `Reply for ${conversationId}`,
    lastMessageType: overrides.lastMessageType ?? "assistant_message",
  };
}

describe("homeAttention", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-16T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("excludes the chat just opened while the address still names the previous chat", () => {
    const active = { controllerId: "new" };
    const previous = createInboxItem("previous");
    const id = resolveVisibleChatControllerId("conversation", active, "previous");
    expect(excludeVisibleConversationInboxItems([previous, createInboxItem("new")], id)).toEqual([previous]);
    expect(resolveVisibleChatControllerId("conversation", { controllerId: null }, "previous")).toBeNull();
    expect(resolveVisibleChatControllerId("conversation", null, "incoming")).toBe("incoming");
    expect(resolveVisibleChatControllerId("jobThread", active, "job")).toBe("job");
  });

  it("shares one deduped list across conversation and inbox attention sources", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [
        createConversation("running", {
          title: "Running job",
          controllerId: "controller-running",
          pendingRunIds: ["run-1"],
          messages: [createMessage("running-message", "Still generating menu", Date.parse("2026-03-16T11:59:00Z"))],
        }),
        createConversation("queued", {
          title: "Queued job",
          controllerId: "controller-queued",
          awaitingLeaseRunIds: ["lease-1"],
          messages: [createMessage("queued-message", "Waiting for runtime", Date.parse("2026-03-16T11:58:00Z"))],
        }),
        createConversation("unread", {
          title: "Unread reply",
          controllerId: "controller-unread",
          unreadCount: 2,
          messages: [createMessage("unread-message", "Please check the latest changes", Date.parse("2026-03-16T11:57:00Z"))],
        }),
      ],
      inboxItems: [
        createInboxItem("controller-unread", {
          conversationTitle: "Duplicate unread reply",
          lastMessagePreview: "This should be deduped",
        }),
        createInboxItem("controller-inbox", {
          conversationTitle: "Inbox-only reply",
          lastMessageAt: "2026-03-16T11:55:00Z",
        }),
      ],
    });

    expect(entries).toHaveLength(4);
    expect(entries.map((entry) => `${entry.source}:${entry.kind}`)).toEqual([
      "conversation:running",
      "conversation:queued",
      "conversation:reply",
      "inbox:reply",
    ]);
    expect(entries[2]?.title).toBe("Unread reply");
    expect(entries[3]?.title).toBe("Inbox-only reply");
    expect(entries[3]?.meta).toBe("5m ago");
    expect(entries[2]?.testId).toBe("home-attention-conversation-controller-unread");
    expect(entries[3]?.testId).toBe("home-attention-conversation-controller-inbox");
  });

  // Dec 25, found by reading: a message to a teammate put its chat on its
  // sender's Home as "run in progress" while the chat's agent only decided
  // whether to join in.
  it("does not list a chat as running while nobody asked its agent and it has said nothing", () => {
    const run: RunRecord = {
      id: "run-1", projectId: "project-1", sessionId: null, conversationId: "controller-1", promptId: null,
      runType: "prompt", status: "in_progress", progress: 0, progressStage: null, previewUrl: null,
      lastMessage: null, createdAt: null, updatedAt: null,
      metadata: { groupParticipation: { decision: "agent_evaluation", reason: "skill_mode_ambient" } },
    };
    const kinds = (overrides: Partial<ConversationState>) =>
      buildHomeAttentionEntries({
        currentSpaceName: "Alpha Space",
        inboxItems: [],
        runs: { "run-1": run },
        conversations: [createConversation("local-1", { controllerId: "controller-1", ...overrides })],
      }).map((entry) => entry.kind);

    expect(kinds({ pendingRunIds: ["run-1"] })).toEqual([]);
    expect(kinds({ awaitingLeaseRunIds: ["run-1"] })).toEqual([]);
    expect(kinds({ pendingRunIds: ["run-1"], unreadCount: 1 })).toEqual(["reply"]);
    expect(kinds({
      pendingRunIds: ["run-1"],
      messages: [{ ...createMessage("words", "I'll look.", 1), metadata: { runId: "run-1" } }],
    })).toEqual(["running"]);
  });

  // A local test, Nov 3: Home listed a chat with the line an Undo leaves in its
  // history as the preview, a line the chat never shows.
  it("never previews a line the chat keeps out of its transcript", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [
        createConversation("undone", {
          title: "Porto page",
          controllerId: "controller-undone",
          unreadCount: 1,
          messages: [
            createMessage("reply", "Added the section.", Date.parse("2026-03-16T11:56:00Z")),
            {
              ...createMessage(
                "undo-line",
                "The person undid the change from “Add a short section to that page.”",
                Date.parse("2026-03-16T11:57:00Z"),
              ),
              metadata: { source: "controller", kind: "change_undone", presentation: { hidden: true } },
            },
          ],
        }),
      ],
      inboxItems: [],
    });
    expect(entries.map((entry) => entry.preview)).toEqual(["Added the section."]);
  });

  it("previews what someone said, never an agent's step or a prompt nobody wrote", () => {
    const at = Date.parse("2026-03-16T11:56:00Z");
    const said: ChatMessage = { ...createMessage("said", "Which header do we keep?", at), role: "user", authorId: "dana" };
    const step = (id: string, messageType: string, content: string): ChatMessage =>
      ({ ...createMessage(id, content, at + 1000), messageType });
    const goalStep: ChatMessage = {
      ...createMessage("goal-step", "Continue working toward the goal below.", at + 500), role: "user",
      metadata: { prompt_metadata: { goalContinuation: { turn: 2 } } },
    };
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [createConversation("said", {
        unreadCount: 1,
        messages: [
          said,
          goalStep,
          step("tool", "mcp_tool_call", "Tool call started: Read"),
          step("words", "status", "I'll check both."),
          step("usage", "token_usage", "Token usage: input 150"),
        ],
      })],
      inboxItems: [],
    });
    expect(entries.map((entry) => entry.preview)).toEqual(["Which header do we keep?"]);
  });

  it("derives the visible inbox without consuming replies from the active chat", () => {
    const inboxItems = [
      createInboxItem("controller-a"),
      createInboxItem("controller-b"),
    ];

    const whileViewingA = excludeVisibleConversationInboxItems(inboxItems, " CONTROLLER-A ");
    const afterSwitchingToB = excludeVisibleConversationInboxItems(inboxItems, "controller-b");

    expect(whileViewingA.map((item) => item.conversationId)).toEqual(["controller-b"]);
    expect(afterSwitchingToB.map((item) => item.conversationId)).toEqual(["controller-a"]);
    expect(inboxItems.map((item) => item.conversationId)).toEqual([
      "controller-a",
      "controller-b",
    ]);
  });

  it("omits active-chat conversation and inbox attention while keeping other replies", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      visibleConversationLocalId: "local-a",
      visibleConversationControllerId: "controller-a",
      conversations: [
        createConversation("local-a", {
          controllerId: "controller-a",
          unreadCount: 1,
        }),
        createConversation("local-b", {
          controllerId: "controller-b",
          unreadCount: 1,
        }),
      ],
      inboxItems: [
        createInboxItem("controller-a"),
        createInboxItem("controller-c"),
      ],
    });

    expect(entries.map((entry) => entry.key)).toEqual([
      "reply-local-b",
      "inbox-controller-c",
    ]);
  });

  it("keeps the queue uncapped so cross-team inbox items are never crowded out", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [
        createConversation("running-a", { pendingRunIds: ["run-a"], createdAt: Date.parse("2026-03-16T11:59:00Z") }),
        createConversation("running-b", { pendingRunIds: ["run-b"], createdAt: Date.parse("2026-03-16T11:58:00Z") }),
        createConversation("running-c", { pendingRunIds: ["run-c"], createdAt: Date.parse("2026-03-16T11:57:00Z") }),
        createConversation("queued-a", { awaitingLeaseRunIds: ["lease-a"], createdAt: Date.parse("2026-03-16T11:56:00Z") }),
        createConversation("queued-b", { awaitingLeaseRunIds: ["lease-b"], createdAt: Date.parse("2026-03-16T11:55:00Z") }),
        createConversation("unread-a", { unreadCount: 1, createdAt: Date.parse("2026-03-16T11:54:00Z") }),
      ],
      inboxItems: [createInboxItem("controller-inbox-extra")],
    });

    expect(entries).toHaveLength(7);
    expect(entries.map((entry) => entry.kind)).toEqual([
      "running",
      "running",
      "running",
      "queued",
      "queued",
      "reply",
      "reply",
    ]);
    expect(entries.at(-1)?.source).toBe("inbox");
  });

  it("honors an explicit limit when one is passed", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      limit: 5,
      conversations: [
        createConversation("running-a", { pendingRunIds: ["run-a"], createdAt: Date.parse("2026-03-16T11:59:00Z") }),
        createConversation("running-b", { pendingRunIds: ["run-b"], createdAt: Date.parse("2026-03-16T11:58:00Z") }),
        createConversation("running-c", { pendingRunIds: ["run-c"], createdAt: Date.parse("2026-03-16T11:57:00Z") }),
        createConversation("queued-a", { awaitingLeaseRunIds: ["lease-a"], createdAt: Date.parse("2026-03-16T11:56:00Z") }),
        createConversation("queued-b", { awaitingLeaseRunIds: ["lease-b"], createdAt: Date.parse("2026-03-16T11:55:00Z") }),
        createConversation("unread-a", { unreadCount: 1, createdAt: Date.parse("2026-03-16T11:54:00Z") }),
      ],
      inboxItems: [createInboxItem("controller-inbox-extra")],
    });

    expect(entries).toHaveLength(5);
    expect(entries.every((entry) => entry.source === "conversation")).toBe(true);
  });

  it("preserves typed failures without guessing from the preview", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [],
      inboxItems: [
        createInboxItem("failed", { lastMessageType: "error", lastMessagePreview: "Backend said no" }),
        createInboxItem("ordinary", { lastMessagePreview: "The previous run failed; it is fixed now." }),
      ],
    });
    expect(entries.map((entry) => [entry.kind, entry.statusLabel])).toEqual([
      ["reply", "Run failed"],
      ["reply", undefined],
    ]);
    expect(entries[0].source).toBe("inbox");
  });

  it("retains the local unread source when its matching inbox message identifies a failure", () => {
    const conversation = createConversation("local", { controllerId: "controller-local", unreadCount: 1 });
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [conversation],
      inboxItems: [createInboxItem("controller-local", { lastMessageId: "local-message", lastMessageType: "error" })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: "conversation", kind: "reply", statusLabel: "Run failed", localConversationId: "local" });
  });

  it("uses structured local failure reasons and ignores an older inbox failure", () => {
    const entries = buildHomeAttentionEntries({
      currentSpaceName: "Alpha Space",
      conversations: [
        createConversation("failed", {
          unreadCount: 1,
          messages: [{ ...createMessage("failure", "Runtime details", Date.now()), messageType: "error", metadata: { details: { reason: "runtime_unavailable" } } }],
        }),
        createConversation("recovered", { unreadCount: 1 }),
      ],
      inboxItems: [createInboxItem("recovered", { lastMessageId: "older-failure", lastMessageType: "error" })],
    });
    expect(entries.map((entry) => [entry.title, entry.statusLabel])).toEqual([
      ["Conversation failed", "Machine unavailable"],
      ["Conversation recovered", undefined],
    ]);
  });
});
