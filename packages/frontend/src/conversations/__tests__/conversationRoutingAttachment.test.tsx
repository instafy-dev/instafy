/** @vitest-environment jsdom */

import { act, useCallback, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ControllerConversationCreated,
  ControllerConversationMessage,
  ControllerConversationUpdated,
  ControllerProjectConversation,
} from "../../services/runtimeController/conversations";
import {
  conversationsReducer,
  createInitialConversation,
  createInitialState,
  type ConversationState,
  type ConversationsAction,
  type ConversationsState,
} from "../conversationState";
import { createConversationRoutingMetadataPatch } from "../conversationRoutingMetadata";
import { persistWorkspaceTabsState } from "../../workspace/workspaceTabPersistence";
import { buildHomeAttentionEntries } from "../../screens/studio/homeAttention";

vi.mock("../../sdk/instafy", async () => {
  const actual = await vi.importActual<typeof import("../../sdk/instafy")>("../../sdk/instafy");
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      core: { ...actual.controllerClient.core, enabled: true },
    },
  };
});

import { useConversationControllerSync } from "../useConversationControllerSync";
import { usePendingConversationEffects } from "../usePendingConversationEffects";

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const CONTROLLER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const USER_ID = "99999999-8888-4777-8666-555555555555";
const LOCAL_ID = "conversation-local";

function buildState(): ConversationsState {
  const conversation = {
    ...createInitialConversation({ localId: LOCAL_ID }),
    assistantEnabled: false,
    extraAgentHandles: ["reviewer"],
  };
  return {
    projectKey: PROJECT_ID,
    conversations: [conversation],
    activeId: LOCAL_ID,
    sequence: 2,
    runMap: {},
  };
}

function buildRemoteConversation(
  metadata: Record<string, unknown> = { localId: LOCAL_ID },
  createdBy: string | null = USER_ID,
): ControllerProjectConversation {
  return {
    id: CONTROLLER_ID,
    projectId: PROJECT_ID,
    sessionId: null,
    createdBy,
    metadata,
    createdAt: "2026-07-13T20:00:00.000Z",
    updatedAt: "2026-07-13T20:00:00.000Z",
  };
}

function buildConversationCreated(
  metadata: Record<string, unknown> = { localId: LOCAL_ID },
  createdBy: string | null = USER_ID,
): ControllerConversationCreated {
  return {
    conversationId: CONTROLLER_ID,
    projectId: PROJECT_ID,
    sessionId: null,
    createdBy,
    metadata,
    createdAt: "2026-07-13T20:00:00.000Z",
    updatedAt: "2026-07-13T20:00:00.000Z",
  };
}

function ControllerSyncHarness({
  state,
  dispatch,
  fetchProjectConversations,
  fetchInternalConversations,
  currentUserId = USER_ID,
  syncEpoch = 0,
  updateMetadata = vi.fn(),
}: {
  state: ConversationsState;
  dispatch: (action: ConversationsAction) => void;
  fetchProjectConversations: () => Promise<ControllerProjectConversation[] | null>;
  fetchInternalConversations?: () => Promise<ControllerProjectConversation[] | null>;
  currentUserId?: string | null;
  syncEpoch?: number;
  updateMetadata?: (args: { conversationId: string; metadata: Record<string, unknown> }) => Promise<unknown>;
}) {
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const fetchConversations = useCallback((args: { internalOnly?: boolean }) => args.internalOnly
    ? fetchInternalConversations?.() ?? Promise.resolve([])
    : fetchProjectConversations(), [fetchInternalConversations, fetchProjectConversations]);
  useConversationControllerSync({
    state,
    currentUserId,
    controllerProjectMissing: false,
    projectAccessPending: false,
    projectAccessBlocked: false,
    latestStateRef,
    dispatch,
    controllerConversationSyncEpoch: syncEpoch,
    bumpControllerConversationSyncEpoch: vi.fn(),
    fetchProjectConversationsFromController: fetchConversations,
    updateControllerConversationMetadata: updateMetadata,
  });
  return null;
}

function PendingCreationHarness({
  state,
  dispatch,
  creation,
  updates = [],
  messages = [],
  internalConversationIds,
}: {
  state: ConversationsState;
  dispatch: (action: ConversationsAction) => void;
  creation?: ControllerConversationCreated;
  updates?: ControllerConversationUpdated[];
  messages?: ControllerConversationMessage[];
  internalConversationIds?: Readonly<Record<string, true>>;
}) {
  const lastBackgroundAtRef = useRef(0);
  const notifiedMessageIdsRef = useRef(new Set<string>());
  usePendingConversationEffects({
    state,
    projectKey: PROJECT_ID,
    currentUserId: USER_ID,
    pendingConversationCreations: creation ? [creation] : [],
    ackConversationCreations: vi.fn(),
    pendingConversationUpdates: updates,
    ackConversationUpdates: vi.fn(),
    pendingConversationMessages: messages,
    internalConversationIds,
    ackConversationMessages: vi.fn(),
    lastBackgroundAtRef,
    notifiedMessageIdsRef,
    dispatch,
  });
  return null;
}

describe("conversation routing during controller attachment", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("retires a reused paused review anchor without a recent run, while preserving the current draft", async () => {
    const initialState = buildState();
    initialState.conversations[0].draft = "Keep my unfinished draft";
    const audit = { ...createInitialConversation({ localId: "cached-audit", controllerId: CONTROLLER_ID }),
      unreadCount: 1, title: "Old review", pendingRunIds: ["old-run"] };
    initialState.conversations.push(audit);
    initialState.runMap = { "old-run": audit.localId };
    let nextState = initialState;
    const dispatch = vi.fn<(action: ConversationsAction) => void>((action) => {
      nextState = conversationsReducer(nextState, action);
    });
    await act(async () => root.render(<ControllerSyncHarness state={initialState} dispatch={dispatch}
      fetchProjectConversations={async () => []}
      fetchInternalConversations={async () => [{ ...buildRemoteConversation({ title: "Old review" }), internalPurpose: "space_review" }]} />));
    expect(nextState.conversations).toHaveLength(2);
    expect(nextState.conversations[1]).toMatchObject({ lifecycleStatus: "hidden", unreadCount: 0, pendingRunIds: [] });
    expect(nextState.runMap).toEqual({});
    expect(nextState.activeId).toBe(initialState.activeId);
    expect(nextState.conversations[0]).toEqual(initialState.conversations[0]);
    expect(dispatch.mock.calls.some(([action]) => action.type === "CREATE" || action.type === "SELECT")).toBe(false);
  });

  it("ignores ordinary rows from an older controller that ignores internalOnly, even with forged metadata", async () => {
    const initialState = buildState();
    initialState.conversations[0].controllerId = CONTROLLER_ID;
    const dispatch = vi.fn();
    await act(async () => root.render(<ControllerSyncHarness state={initialState} dispatch={dispatch}
      fetchProjectConversations={async () => []}
      fetchInternalConversations={async () => [buildRemoteConversation({ internalPurpose: "space_review" })]} />));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["history", "event"] as const)("retires the cached internal tree via %s, without requiring its root in cache", async (source) => {
    const initialState = buildState();
    initialState.conversations[0].draft = "Keep my unfinished draft";
    const child = { ...createInitialConversation({ localId: "audit-child", controllerId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" }),
      parentConversationId: CONTROLLER_ID, unreadCount: 2, pendingRunIds: ["child-run"],
      awaitingLeaseRunIds: ["child-run"], pendingRunSubmittedAt: { "child-run": 1 } };
    const grandchild = { ...createInitialConversation({ localId: "audit-grandchild", controllerId: "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa" }),
      parentConversationId: child.controllerId, unreadCount: 3, pendingRunIds: ["grandchild-run"] };
    // An unrelated malformed ancestry cycle must terminate without hiding it.
    const otherA = { ...createInitialConversation({ localId: "other-a", controllerId: "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb" }),
      parentConversationId: "eeeeeeee-ffff-4aaa-8bbb-cccccccccccc", unreadCount: 1 };
    const otherB = { ...createInitialConversation({ localId: "other-b", controllerId: "eeeeeeee-ffff-4aaa-8bbb-cccccccccccc" }),
      parentConversationId: otherA.controllerId, unreadCount: 1 };
    initialState.conversations.push(child, grandchild, otherA, otherB);
    initialState.runMap = { "child-run": child.localId, "grandchild-run": grandchild.localId };
    let nextState = initialState;
    const dispatch = vi.fn<(action: ConversationsAction) => void>((action) => {
      nextState = conversationsReducer(nextState, action);
    });
    await act(async () => root.render(source === "history"
      ? <ControllerSyncHarness state={initialState} dispatch={dispatch}
        fetchProjectConversations={async () => []}
        fetchInternalConversations={async () => [{ ...buildRemoteConversation({}), internalPurpose: "space_review" }]} />
      : <PendingCreationHarness state={initialState} dispatch={dispatch}
        internalConversationIds={{ [CONTROLLER_ID]: true }}
        messages={[child, grandchild].map((conversation, index) => ({
          id: `late-child-${index}`, conversationId: conversation.controllerId!, projectId: PROJECT_ID,
          sessionId: null, promptId: null, runId: null, role: "assistant", content: "Late audit message",
          metadata: null, createdAt: "2026-10-02T12:00:00Z",
        }))} />));
    expect(nextState.activeId).toBe(initialState.activeId);
    expect(nextState.conversations[0]).toEqual(initialState.conversations[0]);
    expect(nextState.conversations.slice(3)).toEqual([otherA, otherB]);
    expect(nextState.runMap).toEqual({});
    for (const conversation of nextState.conversations.slice(1, 3)) {
      expect(conversation).toMatchObject({ lifecycleStatus: "hidden", unreadCount: 0,
        pendingRunIds: [], awaitingLeaseRunIds: [], pendingRunSubmittedAt: {}, messages: [] });
    }
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["RETIRE_INTERNAL", "RETIRE_INTERNAL"]);
  });

  it.each([false, true])("retires a cached internal anchor's attention while retaining its audit history (audit open: %s)", async (auditOpen) => {
    const initialState = buildState();
    initialState.conversations[0].draft = "Keep my unfinished draft";
    const audit = {
      ...createInitialConversation({ localId: "cached-audit", controllerId: CONTROLLER_ID }),
      title: "Space review", unreadCount: 1, pendingRunIds: ["internal-run"],
      awaitingLeaseRunIds: ["queued-internal-run"], pendingRunSubmittedAt: { "internal-run": 1 },
      messages: [{ id: "audit-message", role: "assistant" as const, content: "Earlier audit evidence", timestamp: 1 }],
    };
    const normal = {
      ...createInitialConversation({ localId: "normal-delivery", controllerId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" }),
      title: "Useful finding", unreadCount: 1,
    };
    initialState.conversations.push(audit, normal);
    initialState.runMap = { "internal-run": audit.localId, "queued-internal-run": audit.localId };
    if (auditOpen) initialState.activeId = audit.localId;
    const attention = (state: ConversationsState) => buildHomeAttentionEntries({
      conversations: state.conversations, inboxItems: [], currentSpaceName: "Space",
    });
    expect(attention(initialState)).toHaveLength(2);
    let nextState = initialState;
    const dispatch = vi.fn<(action: ConversationsAction) => void>((action) => {
      nextState = conversationsReducer(nextState, action);
    });
    await act(async () => root.render(<PendingCreationHarness state={initialState} dispatch={dispatch}
      internalConversationIds={{ [CONTROLLER_ID]: true }}
      creation={buildConversationCreated({ title: "Space review" })}
      messages={[{
        id: "late-internal-message", conversationId: CONTROLLER_ID, projectId: PROJECT_ID,
        sessionId: null, promptId: null, runId: null, role: "assistant", content: "Late queued audit event",
        metadata: null, createdAt: "2026-10-02T12:00:00Z",
      }]} />));

    expect(nextState.conversations).toHaveLength(3);
    expect(nextState.activeId).toBe(initialState.activeId);
    expect(nextState.conversations[0]).toEqual(initialState.conversations[0]);
    expect(nextState.conversations[1]).toMatchObject({
      lifecycleStatus: "hidden", unreadCount: 0, pendingRunIds: [], awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {}, messages: audit.messages,
    });
    expect(nextState.conversations[2]).toEqual(normal);
    expect(nextState.runMap).toEqual({});
    expect(attention(nextState).map((entry) => entry.title)).toEqual(["Useful finding"]);
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual(["RETIRE_INTERNAL"]);
  });

  it.each([
    ["history", ""], ["history", "My unsent work"],
    ["creation", ""], ["creation", "My unsent work"],
    ["message", ""], ["message", "My unsent work"],
    ["batched creation/message", ""], ["batched creation/message", "My unsent work"],
  ])("keeps a proactive %s separate without claiming or focusing the draft '%s'", async (source, draft) => {
    const initialState = buildState();
    initialState.conversations[0].draft = draft;
    initialState.conversations[0].draftEditorState = draft ? '{"draft":"editor-state"}' : null;
    let nextState = initialState;
    const dispatch = vi.fn<(action: ConversationsAction) => void>((action) => {
      nextState = conversationsReducer(nextState, action);
    });
    const metadata = {
      recommendationId: "12345678-1234-4234-8234-123456789012",
      title: "Check mobile signup",
      visibility: "private",
    };
    const updateMetadata = vi.fn();
    const message: ControllerConversationMessage = {
      id: "12345678-1234-4234-8234-123456789013",
      conversationId: CONTROLLER_ID, projectId: PROJECT_ID, sessionId: null,
      createdBy: null, promptId: null, runId: null, role: "assistant",
      content: "Mobile signup is still unchecked. Shall we try it next?", metadata,
      createdAt: "2026-10-02T12:00:00.000Z",
    };
    await act(async () => {
      root.render(source === "history" ? (
        <ControllerSyncHarness state={initialState} dispatch={dispatch}
          fetchProjectConversations={async () => [buildRemoteConversation(metadata)]}
          updateMetadata={updateMetadata} />
      ) : (
        <PendingCreationHarness state={initialState} dispatch={dispatch}
          creation={source === "message" ? undefined : buildConversationCreated(metadata)}
          messages={source === "creation" ? [] : [message]} />
      ));
    });

    expect(nextState.conversations).toHaveLength(2);
    expect(nextState.activeId).toBe(LOCAL_ID);
    expect(nextState.conversations[0]).toEqual(initialState.conversations[0]);
    const delivered = nextState.conversations[1];
    expect(delivered).toMatchObject({
      controllerId: CONTROLLER_ID, visibility: "private", draft: "", draftEditorState: null,
      assistantEnabled: true, extraAgentHandles: [], runtimePreference: null,
    });
    expect(delivered.localId).not.toBe(LOCAL_ID);
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("SET_CONTROLLER");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("SELECT");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("CLOSE");
    if (source === "message" || source === "batched creation/message") {
      expect(delivered.messages.map((entry) => entry.content)).toEqual([message.content]);
      expect(delivered.unreadCount).toBe(1);
    }
    if (source === "message") {
      // A delayed creation event must not add another chat or steal focus.
      await act(async () => root.render(<PendingCreationHarness state={nextState} dispatch={dispatch}
        creation={buildConversationCreated(metadata)} />));
      expect(nextState.conversations).toHaveLength(2);
      expect(nextState.activeId).toBe(LOCAL_ID);
    }
  });

  it("preserves local routing when history attaches a remote conversation without routing metadata", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const fetchProjectConversations = vi.fn().mockResolvedValue([buildRemoteConversation()]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={buildState()}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_CONTROLLER",
      id: LOCAL_ID,
      controllerId: CONTROLLER_ID,
    });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain(
      "SET_ROUTING_PREFERENCES",
    );
  });

  it.each([
    { name: "active placeholder", firstMetadata: {}, secondMetadata: {} },
    { name: "single placeholder", firstMetadata: { title: "Chat 1" }, secondMetadata: { title: "Chat 2" } },
    { name: "duplicate remote local IDs", firstMetadata: { localId: LOCAL_ID }, secondMetadata: { localId: LOCAL_ID } },
  ])("hydrates both remote chats immediately with a $name", async ({ firstMetadata, secondMetadata }) => {
    const secondControllerId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const initialState = buildState();
    let hydratedState = initialState;
    const dispatch = vi.fn<(action: ConversationsAction) => void>((action) => {
      hydratedState = conversationsReducer(hydratedState, action);
    });
    const updateMetadata = vi.fn().mockResolvedValue(undefined);
    const fetchProjectConversations = vi.fn().mockResolvedValue([
      buildRemoteConversation(firstMetadata),
      {
        ...buildRemoteConversation(secondMetadata),
        id: secondControllerId,
        // Selecting the newest row must not close the placeholder after it
        // has become the first row's real conversation in this same batch.
        createdAt: "2026-07-14T20:00:00.000Z",
      },
    ]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={initialState}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
          updateMetadata={updateMetadata}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(hydratedState.conversations.map((conversation) => conversation.controllerId)).toEqual([
      CONTROLLER_ID,
      secondControllerId,
    ]);
    expect(new Set(hydratedState.conversations.map((conversation) => conversation.localId)).size).toBe(2);
    expect(hydratedState.activeId).toBe(secondControllerId);
    expect(dispatch.mock.calls.filter(([action]) => action.type === "SET_CONTROLLER")).toHaveLength(1);
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("CLOSE");
    if ("localId" in firstMetadata) {
      expect(updateMetadata).not.toHaveBeenCalled();
    } else {
      expect(updateMetadata).toHaveBeenCalledTimes(1);
      expect(updateMetadata).toHaveBeenCalledWith({
        conversationId: CONTROLLER_ID,
        metadata: expect.objectContaining({ localId: LOCAL_ID }),
      });
    }
  });

  it("preserves local routing when an SSE creation attaches without routing metadata", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();

    await act(async () => {
      root.render(
        <PendingCreationHarness
          state={buildState()}
          dispatch={dispatch}
          creation={buildConversationCreated()}
        />,
      );
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_CONTROLLER",
      id: LOCAL_ID,
      controllerId: CONTROLLER_ID,
    });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain(
      "SET_ROUTING_PREFERENCES",
    );
  });

  it("applies current-user routing metadata when history attaches a remote conversation", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const routingPreferences = {
      assistantEnabled: true,
      extraAgentHandles: ["planner"],
    };
    const fetchProjectConversations = vi.fn().mockResolvedValue([
      buildRemoteConversation({
        localId: LOCAL_ID,
        ...createConversationRoutingMetadataPatch(USER_ID, routingPreferences),
      }),
    ]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={buildState()}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_ROUTING_PREFERENCES",
      id: LOCAL_ID,
      ...routingPreferences,
    });
  });

  it("confirms a chat rebuilt from one message once the chat list includes it", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const rebuilt: ConversationsState = {
      ...buildState(),
      conversations: [{
        ...createInitialConversation({ localId: LOCAL_ID, controllerId: CONTROLLER_ID }),
        title: "Conversation 7",
        remoteSummaryPending: true,
      }],
    };
    const fetchProjectConversations = vi.fn().mockResolvedValue([{
      ...buildRemoteConversation({ localId: LOCAL_ID, title: "Quarterly VAT filing" }),
      lastMessageAt: "2026-07-13T20:05:00.000Z",
    }]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={rebuilt}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const actions = dispatch.mock.calls.map(([action]) => action);
    expect(actions).toContainEqual({ type: "SET_REMOTE_HISTORY", id: LOCAL_ID, hasMessages: true });
    expect(actions).toContainEqual({ type: "SET_TITLE", id: LOCAL_ID, title: "Quarterly VAT filing" });
    expect(actions).toContainEqual({ type: "SET_REMOTE_SUMMARY_PENDING", id: LOCAL_ID, pending: false });
  });

  it("creates a separate tab when history backfills a teammate conversation", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const teammateId = "77777777-6666-4555-8444-333333333333";
    const fetchProjectConversations = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildRemoteConversation({ title: "Conversation 2" }, teammateId),
      ]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={buildState()}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
          syncEpoch={0}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchProjectConversations).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={buildState()}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
          syncEpoch={1}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(fetchProjectConversations).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith({
      type: "CREATE",
      select: false,
      conversation: expect.objectContaining({
        controllerId: CONTROLLER_ID,
        title: "Conversation 2",
      }),
    });
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("SET_CONTROLLER");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("SELECT");
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("CLOSE");
  });

  // In a team space every member sees the others' chats, empty ones too: New
  // chat must never take one over (isReusableBlankConversation).
  it("marks a chat someone else started, from the chat list and created live", async () => {
    const teammateId = "77777777-6666-4555-8444-333333333333";
    const listed = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => {
      root.render(<ControllerSyncHarness state={buildState()} dispatch={listed}
        fetchProjectConversations={vi.fn().mockResolvedValue([buildRemoteConversation({ title: "New chat" }, teammateId)])} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listed).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: CONTROLLER_ID, startedByOther: true }) });

    const live = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => {
      root.render(<PendingCreationHarness state={buildState()} dispatch={live}
        creation={buildConversationCreated({ title: "New chat" }, teammateId)} />);
    });
    expect(live).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: CONTROLLER_ID, startedByOther: true }) });
  });

  it("marks a loaded chat once the chat list says who started it, and never the person's own", async () => {
    const teammateId = "77777777-6666-4555-8444-333333333333";
    const rebuilt = buildState();
    rebuilt.conversations[0] = { ...rebuilt.conversations[0], controllerId: CONTROLLER_ID, remoteSummaryPending: true };
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => {
      root.render(<ControllerSyncHarness state={rebuilt} dispatch={dispatch}
        fetchProjectConversations={vi.fn().mockResolvedValue([buildRemoteConversation({ localId: LOCAL_ID }, teammateId)])} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_STARTED_BY_OTHER", id: LOCAL_ID, startedByOther: true });

    const own = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => {
      root.render(<ControllerSyncHarness state={rebuilt} dispatch={own} syncEpoch={1}
        fetchProjectConversations={vi.fn().mockResolvedValue([buildRemoteConversation({ localId: LOCAL_ID })])} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(own.mock.calls.some(([action]) => action.type === "SET_STARTED_BY_OTHER")).toBe(false);
  });

  it("selects remote history during the first successful non-empty hydration", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const teammateId = "77777777-6666-4555-8444-333333333333";
    const fetchProjectConversations = vi.fn().mockResolvedValue([
      buildRemoteConversation({ title: "Shared history" }, teammateId),
    ]);

    await act(async () => {
      root.render(
        <ControllerSyncHarness
          state={buildState()}
          dispatch={dispatch}
          fetchProjectConversations={fetchProjectConversations}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "CREATE",
      select: false,
      conversation: expect.objectContaining({
        localId: CONTROLLER_ID,
        controllerId: CONTROLLER_ID,
        title: "Shared history",
      }),
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT", id: CONTROLLER_ID });
    expect(dispatch).toHaveBeenCalledWith({ type: "CLOSE", id: LOCAL_ID });
  });

  it("uses a stable tab id when a link only names a controller conversation", () => {
    try {
      window.history.replaceState(null, "", `/?projectId=${PROJECT_ID}&conversationControllerId=${CONTROLLER_ID}`);
      expect(createInitialState(PROJECT_ID).activeId).toBe(CONTROLLER_ID);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it.each([
    { name: "kept tab", expected: "older" },
    { name: "controller-only tab", controllerOnly: true, expected: "older" },
    { name: "preview tab", preview: true, expected: "older" },
    { name: "closed tab", closed: true, expected: "newer" },
    { name: "another space", differentProject: true, expected: "newer" },
    { name: "tool thread", source: "review", expected: "newer" },
    { name: "draft in progress", draft: "Writing", expected: LOCAL_ID },
    { name: "explicit link", query: "?conversationControllerId=" + CONTROLLER_ID, expected: LOCAL_ID },
    { name: "local link", query: "?conversationId=" + LOCAL_ID, expected: LOCAL_ID },
  ])("resolves the initial chat before displaying history for a $name", async (scenario) => {
    const initial = buildState();
    initial.conversations[0].draft = scenario.draft ?? "";
    const olderId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const savedId = scenario.controllerOnly ? olderId : "older";
    persistWorkspaceTabsState({ projects: {
      [scenario.differentProject ? CONTROLLER_ID : PROJECT_ID]: {
        activeConversationId: savedId, conversations: scenario.closed ? ["newer"] : ["newer", savedId],
        previewConversationId: scenario.preview ? "older" : undefined,
      },
    } });
    try {
      if (scenario.query) window.history.replaceState(null, "", scenario.query);
      let state = initial;
      const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
      await act(async () => root.render(<ControllerSyncHarness state={initial} dispatch={dispatch}
        fetchProjectConversations={async () => [
          buildRemoteConversation({ localId: "newer" }),
          { ...buildRemoteConversation({ localId: "older", source: scenario.source }),
            id: olderId, createdAt: "2026-07-12T20:00:00.000Z" },
        ]} />));
      expect(state.activeId).toBe(scenario.expected);
    } finally {
      window.localStorage.removeItem("instafy.workspace.tabs");
      window.history.replaceState(null, "", "/");
    }
  });

  it("marks a tool's work thread from the chat list and never lands in it on first hydration", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const teammateId = "77777777-6666-4555-8444-333333333333";
    const toolThreadId = "99999999-8888-4777-8666-555555555555";
    const fetchProjectConversations = vi.fn().mockResolvedValue([
      buildRemoteConversation({ title: "Shared history" }, teammateId),
      // Newer, but a tool wrote it (metadata.source): not the chat to land in.
      { ...buildRemoteConversation({ title: "Site work: orders", source: "  example-tool " }, teammateId),
        id: toolThreadId, createdAt: "2026-07-13T21:00:00.000Z", updatedAt: "2026-07-13T21:00:00.000Z" },
    ]);

    await act(async () => {
      root.render(<ControllerSyncHarness state={buildState()} dispatch={dispatch}
        fetchProjectConversations={fetchProjectConversations} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(dispatch).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: toolThreadId, toolSource: "example-tool" }) });
    expect(dispatch).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: CONTROLLER_ID, toolSource: null }) });
    expect(dispatch).toHaveBeenCalledWith({ type: "SELECT", id: CONTROLLER_ID });
    expect(dispatch).not.toHaveBeenCalledWith({ type: "SELECT", id: toolThreadId });
  });

  // A new space, live, Dec 25: a draft typed into its first chat, then an
  // automation made. 30 s later the chat was the automation's private thread.
  it.each<[string, Pick<ControllerProjectConversation, "threadKind" | "parentConversationId">, Record<string, unknown>]>([
    ["an automation's thread", { threadKind: "automation" }, { title: "Weekly digest", automationId: "a" }],
    ["an agent's thread", { threadKind: "delegated", parentConversationId: "77777777-6666-4555-8444-333333333333" }, { title: "Check the links" }],
    ["a tool's own thread", {}, { title: "Site work: orders", source: "example-tool" }],
  ])("keeps the blank chat, and the draft in it, when the list brings %s", async (_name, thread, metadata) => {
    const initial = buildState();
    initial.conversations[0].draft = "Plan the launch page";
    let state = initial;
    const updateMetadata = vi.fn();
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<ControllerSyncHarness state={initial} dispatch={dispatch} updateMetadata={updateMetadata}
      fetchProjectConversations={async () => [{ ...buildRemoteConversation(metadata), ...thread }]} />));

    expect(state.activeId).toBe(LOCAL_ID);
    expect(state.conversations.map(({ localId, controllerId, title, draft, threadKind }) => ({ localId, controllerId, title, draft, threadKind }))).toEqual([
      { localId: LOCAL_ID, controllerId: null, title: "New chat", draft: "Plan the launch page", threadKind: null },
      { localId: CONTROLLER_ID, controllerId: CONTROLLER_ID, title: metadata.title, draft: "", threadKind: thread.threadKind ?? null },
    ]);
    // Nor is the thread told that it goes by the blank chat's ID.
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it.each([
    ["the person's newest chat, not a newer automation's thread", true],
    ["the blank chat when the space has only an automation's thread", false],
  ])("lands in %s", async (_name, hasChat) => {
    const threadId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    let state = buildState();
    const initial = state;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<ControllerSyncHarness state={initial} dispatch={dispatch}
      fetchProjectConversations={async () => [
        { ...buildRemoteConversation({ title: "Weekly digest", automationId: "a" }), id: threadId, threadKind: "automation",
          createdAt: "2026-07-14T20:00:00.000Z" },
        ...(hasChat ? [buildRemoteConversation({ localId: "launch", title: "Launch page" })] : []),
      ]} />));
    expect(state.activeId).toBe(hasChat ? "launch" : LOCAL_ID);
    expect(state.conversations.map((chat) => chat.title)).toEqual(hasChat ? ["Weekly digest", "Launch page"] : ["New chat", "Weekly digest"]);
  });

  // Run now on an automation made seconds ago: the first the page hears of its
  // thread is the message that the run sends there.
  it("gives an automation's first run a chat of its own, named and marked at once", async () => {
    const initial = buildState();
    let state = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch} messages={[{
      id: "77777777-6666-4555-8444-333333333333", conversationId: CONTROLLER_ID, projectId: PROJECT_ID, sessionId: null,
      createdBy: USER_ID, promptId: null, runId: null, role: "user", content: "Write one line about the week.",
      metadata: { conversation_metadata: { title: "Weekly digest", visibility: "private", automationId: "a" } },
      createdAt: "2026-07-13T20:00:00.000Z",
    }]} />));

    expect(state.activeId).toBe(LOCAL_ID);
    expect(state.conversations).toHaveLength(2);
    expect(state.conversations[0]).toMatchObject({ localId: LOCAL_ID, controllerId: null, title: "New chat", messages: [] });
    expect(state.conversations[1]).toMatchObject({ controllerId: CONTROLLER_ID, title: "Weekly digest", visibility: "private",
      threadKind: "automation", remoteSummaryPending: true, messages: [expect.objectContaining({ content: "Write one line about the week." })] });
  });

  /** A chat of theirs, and the one left in place of a private chat that the controller said is gone, or not theirs to read. */
  const leftByARefusal = (left: Partial<ConversationState>, active: boolean, otherControllerId: string | null = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff") => {
    const mine = createInitialConversation({ localId: LOCAL_ID, controllerId: "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa" });
    const state = conversationsReducer(
      { ...buildState(), activeId: active ? LOCAL_ID : "other", conversations: [{ ...mine, visibility: "private" },
        { ...createInitialConversation({ localId: "other", controllerId: otherControllerId }), draft: "For later" }] },
      { type: "SET_CONTROLLER", id: LOCAL_ID, controllerId: null },
    );
    return { ...state, conversations: [{ ...state.conversations[0], ...left }, state.conversations[1]] };
  };

  it.each([
    ["on screen", true, undefined],
    ["on screen, beside another one not sent yet", true, null],
    ["in the background", false, undefined],
  ])("keeps what the person wrote in a chat they lost out of one they start elsewhere (%s)", async (_where, active, other) => {
    const initial = leftByARefusal({ draft: "Between us" }, active, other);
    let state: ConversationsState = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch}
      creation={buildConversationCreated({ title: "New chat", localId: "made-on-the-phone" })} />));

    expect(state.conversations.slice(0, 2)).toEqual(initial.conversations);
    expect(state.conversations.slice(2)).toEqual([expect.objectContaining(
      { localId: "made-on-the-phone", controllerId: CONTROLLER_ID, visibility: "public", draft: "" })]);
  });

  const sent: ConversationState["messages"][number] = { id: "sent-just-now", role: "user", authorId: USER_ID, content: "Thanks!",
    timestamp: 1, files: null, messageType: "user", metadata: null };
  it.each<[string, Partial<ConversationState>, boolean, Partial<ControllerConversationMessage>]>([
    ["any message, while it is empty", {}, true, { role: "assistant", content: "The menu is set." }],
    ["the same words, while its own are on their way", { messages: [sent] }, true, { content: "Thanks!" }],
    ["the same words, in the background", { messages: [sent] }, false, { content: "Thanks!" }],
    ["one that names the local ID it kept", { draft: "Between us" }, true, { metadata: { conversation_metadata: { localId: LOCAL_ID } } }],
  ])("gives the chat left in place of a lost one no message of another chat: %s", async (_case, left, active, message) => {
    const initial = leftByARefusal(left, active);
    let state: ConversationsState = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch} messages={[{
      id: "77777777-6666-4555-8444-333333333333", conversationId: CONTROLLER_ID, projectId: PROJECT_ID, sessionId: null,
      createdBy: "someone-else", promptId: null, runId: null, role: "user", content: "The menu is set.", metadata: null,
      createdAt: "2026-07-13T20:00:00.000Z", ...message,
    }]} />));

    expect(state.conversations.slice(0, 2)).toEqual(initial.conversations);
    expect(state.conversations.slice(2)).toEqual([expect.objectContaining({ controllerId: CONTROLLER_ID, remoteSummaryPending: true,
      messages: [expect.objectContaining({ content: message.content ?? "The menu is set." })] })]);
  });

  it.each([true, false])("keeps both drafts when a public chat reuses a private chat's local ID (active: %s)", async (active) => {
    const initial = leftByARefusal({ draft: "Between us" }, active, null);
    let state: ConversationsState = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch}
      creation={buildConversationCreated({ title: "New chat", localId: LOCAL_ID, visibility: "public" })} />));

    expect(state.conversations.slice(0, 2)).toEqual(initial.conversations);
    expect(state.conversations[2]).toMatchObject({ controllerId: CONTROLLER_ID, visibility: "public", draft: "" });
    expect(state.conversations[2].localId).not.toBe(LOCAL_ID);
  });

  it("links the chat left in place of a lost one to the chat that is made for its first message", async () => {
    const initial = leftByARefusal({ messages: [sent] }, true);
    let state: ConversationsState = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch}
      creation={buildConversationCreated({ title: "New chat", localId: LOCAL_ID, visibility: "private" })} />));

    expect(state.conversations).toEqual([expect.objectContaining(
      { localId: LOCAL_ID, controllerId: CONTROLLER_ID, visibility: "private", unavailableControllerId: undefined, messages: [sent] }), initial.conversations[1]]);
  });

  it("shows a lost chat in its place again when a message of it arrives and nothing was written there", async () => {
    const initial = leftByARefusal({}, true);
    const conversationId = initial.conversations[0].unavailableControllerId!;
    let state: ConversationsState = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch} messages={[{
      id: "77777777-6666-4555-8444-333333333333", conversationId, projectId: PROJECT_ID, sessionId: null,
      createdBy: "someone-else", promptId: null, runId: null, role: "user", content: "The menu is set.", metadata: null,
      createdAt: "2026-07-13T20:00:00.000Z",
    }]} />));

    expect(state.conversations).toEqual([expect.objectContaining({ localId: LOCAL_ID, controllerId: conversationId,
      unavailableControllerId: undefined, messages: [expect.objectContaining({ content: "The menu is set." })] }), initial.conversations[1]]);
  });

  /** What the page holds once live events have come in, all of them in one piece. */
  const afterEvents = async (
    initial: ConversationsState,
    events: { creation?: ControllerConversationCreated; messages?: Partial<ControllerConversationMessage>[] },
  ) => {
    let state = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<PendingCreationHarness state={initial} dispatch={dispatch} creation={events.creation}
      messages={events.messages?.map((message, index) => ({
        id: `77777777-6666-4555-8444-33333333333${index}`, conversationId: CONTROLLER_ID, projectId: PROJECT_ID, sessionId: null,
        createdBy: USER_ID, promptId: null, runId: null, role: "user", content: "Milk", metadata: null,
        createdAt: "2026-07-13T20:00:01.000Z", ...message,
      }))} />));
    return state;
  };

  /** A new chat that is not sent yet, private unless said otherwise, and a chat of theirs beside it. */
  const besideAnUnsentChat = (unsent: Partial<ConversationState>, active = true): ConversationsState => ({
    ...buildState(), activeId: active ? LOCAL_ID : "other",
    conversations: [
      { ...createInitialConversation({ localId: LOCAL_ID }), visibility: "private", ...unsent },
      { ...createInitialConversation({ localId: "other", controllerId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" }), title: "Invoices" },
    ],
  });
  const shoppingList = { title: "Shopping list", visibility: "public" };

  // Dec 25: private words typed on the computer stood in the message box of the
  // public chat that the person had just started on the phone.
  it.each([
    ["on screen", { draft: "Between us" }, true, { localId: "made-on-the-phone" }],
    ["in the background", { draft: "Between us" }, false, { localId: "made-on-the-phone" }],
    ["still blank", {}, true, { localId: "made-on-the-phone" }],
    ["on its way", { messages: [sent] }, false, { localId: "made-on-the-phone" }],
    ["on screen, next to one a tool made", { draft: "Between us" }, true, {}],
    ["in the background, next to one a tool made", { nextDraft: "Between us" }, false, {}],
    ["on its way, next to one a tool made", { messages: [sent] }, true, {}],
  ])("leaves an unsent chat alone when the person starts another one elsewhere: %s", async (_case, unsent, active, metadata) => {
    const initial = besideAnUnsentChat(unsent, active);
    const state = await afterEvents(initial, { creation: buildConversationCreated({ ...shoppingList, ...metadata }) });

    expect(state.activeId).toBe(initial.activeId);
    expect(state.conversations.slice(0, 2)).toEqual(initial.conversations);
    expect(state.conversations.slice(2)).toEqual([expect.objectContaining({
      ...metadata, controllerId: CONTROLLER_ID, title: "Shopping list", visibility: "public", draft: "", messages: [] })]);
  });

  it.each([["on screen", LOCAL_ID], ["in the background", "other"]])("still finds the chat the page has just started, %s, beside another unsent one", async (_where, activeId) => {
    const unsent = { ...createInitialConversation({ localId: "unsent" }), visibility: "private" as const, draft: "Between us" };
    const initial = besideAnUnsentChat({ visibility: "public", messages: [sent] });
    const state = await afterEvents({ ...initial, activeId, conversations: [unsent, ...initial.conversations] }, {
      creation: buildConversationCreated({ ...shoppingList, localId: LOCAL_ID }),
    });
    expect(state.conversations).toEqual([unsent,
      { ...initial.conversations[0], controllerId: CONTROLLER_ID, title: "Shopping list" }, initial.conversations[1]]);
  });

  // Both live events can arrive before the page has drawn either.
  it.each<[string, Partial<ConversationState>, string]>([
    ["elsewhere, beside a blank one", {}, "made-on-the-phone"],
    ["elsewhere, beside an unsent one", { draft: "Between us" }, "made-on-the-phone"],
    ["here", { visibility: "public", messages: [sent] }, LOCAL_ID],
  ])("holds a chat once when it comes together with its first message: started %s", async (_where, unsent, localId) => {
    const initial = besideAnUnsentChat(unsent);
    const state = await afterEvents(initial, {
      creation: buildConversationCreated({ ...shoppingList, localId }),
      messages: [{ role: "assistant", content: "Anything else?" }],
    });
    const started = localId === LOCAL_ID;
    expect(state.conversations.filter((chat) => chat.controllerId === CONTROLLER_ID)).toEqual([expect.objectContaining({
      localId, title: "Shopping list", visibility: "public",
      messages: [...(started ? [sent] : []), expect.objectContaining({ content: "Anything else?" })] })]);
    expect(state.conversations).toHaveLength(started ? 2 : 3);
    if (!started) expect(state.conversations.slice(0, 2)).toEqual(initial.conversations);
  });

  it.each([
    ["on screen", true], ["in the background", false],
  ])("links a first message on its way to the chat with the same words only if they are this person's (%s)", async (_where, active) => {
    const initial = besideAnUnsentChat({ messages: [sent] }, active);
    const theirs = await afterEvents(initial, { messages: [{ createdBy: "someone-else", content: "Thanks!" }] });
    expect(theirs.conversations.slice(0, 2)).toEqual(initial.conversations);
    expect(theirs.conversations.slice(2)).toEqual([expect.objectContaining({ controllerId: CONTROLLER_ID })]);

    await act(async () => root.render(null));
    const own = await afterEvents(initial, { messages: [{ createdBy: USER_ID, content: "Thanks!" }] });
    expect(own.conversations).toEqual([expect.objectContaining({ localId: LOCAL_ID, controllerId: CONTROLLER_ID }), initial.conversations[1]]);
  });

  /** What the page holds once the chat list has come in. */
  const afterList = async (initial: ConversationsState, metadata: Record<string, unknown>) => {
    let state = initial;
    const dispatch = (action: ConversationsAction) => { state = conversationsReducer(state, action); };
    await act(async () => root.render(<ControllerSyncHarness state={initial} dispatch={dispatch}
      fetchProjectConversations={async () => [buildRemoteConversation(metadata)]} />));
    return state;
  };

  it.each<[string, Partial<ConversationState>]>([
    ["its first message is on its way", { messages: [sent] }],
    ["its first run has started", { messages: [sent], pendingRunIds: ["run-1"], awaitingLeaseRunIds: ["run-1"] }],
  ])("finds a chat the page has just started when the chat list is the first to name it, while %s", async (_case, started) => {
    const initial = besideAnUnsentChat({ visibility: "public", ...started });
    const state = await afterList(initial, { ...shoppingList, localId: LOCAL_ID });
    expect(state.conversations).toEqual([
      expect.objectContaining({ ...started, localId: LOCAL_ID, controllerId: CONTROLLER_ID, title: "Shopping list" }),
      initial.conversations[1],
    ]);
  });

  it.each<[string, Partial<ConversationState>, number]>([
    ["back in its place when nothing was sent from there", { draft: "Between us" }, 2],
    ["beside its place while a message sent from there is on its way", { messages: [sent] }, 3],
  ])("puts a lost chat that the chat list has again %s", async (_case, left, chats) => {
    const initial = leftByARefusal({ unavailableControllerId: CONTROLLER_ID, ...left }, true);
    const state = await afterList(initial, { localId: LOCAL_ID, visibility: "private" });
    expect(state.conversations).toHaveLength(chats);
    expect(state.conversations[0]).toMatchObject({ localId: LOCAL_ID, controllerId: chats === 2 ? CONTROLLER_ID : null, ...left });
    expect(state.conversations.filter((chat) => chat.controllerId === CONTROLLER_ID)).toHaveLength(1);
  });

  it.each<[string, Partial<ConversationState>, Record<string, unknown>, boolean]>([
    ["on screen", { draft: "For the team" }, {}, true],
    ["of the same name, in the background", { draft: "For the team" }, { title: "New chat" }, false],
    ["the only one", { nextDraft: "For the team" }, { title: "Shopping list" }, false],
    ["private and still blank", { visibility: "private" }, {}, true],
    ["left in place of a lost one", { unavailableControllerId: "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa" }, {}, true],
  ])("leaves an unsent chat alone when the chat list brings one that a tool made: %s", async (_case, unsent, metadata, active) => {
    const initial = besideAnUnsentChat({ visibility: "public", ...unsent }, active);
    const state = await afterList(initial, metadata);
    expect(state.conversations.slice(0, 2)).toEqual([initial.conversations[0], expect.objectContaining({ localId: "other" })]);
    expect(state.conversations.slice(2)).toEqual([expect.objectContaining({ controllerId: CONTROLLER_ID, draft: "" })]);
  });

  it("keeps the blank chat when a tool of the person's own starts a thread live", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => root.render(<PendingCreationHarness state={buildState()} dispatch={dispatch}
      creation={buildConversationCreated({ title: "Site work: orders", source: "example-tool" })} />));
    expect(dispatch.mock.calls.map(([action]) => action.type)).not.toContain("SET_CONTROLLER");
    expect(dispatch).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: CONTROLLER_ID, toolSource: "example-tool" }) });
  });

  it("marks a tool's work thread created live", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    await act(async () => {
      root.render(<PendingCreationHarness state={buildState()} dispatch={dispatch}
        creation={buildConversationCreated({ title: "Site work: orders", source: "example-tool" },
          "77777777-6666-4555-8444-333333333333")} />);
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "CREATE", select: false,
      conversation: expect.objectContaining({ controllerId: CONTROLLER_ID, toolSource: "example-tool" }) });
  });

  it.each([
    ["marks", null, { localId: LOCAL_ID, source: "example-tool" }, "example-tool"],
    ["clears", "example-tool", { localId: LOCAL_ID }, null],
  ] as const)("%s the tool source of an already-loaded chat when a re-sync changes metadata.source", async (_verb, current, metadata, next) => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const state = buildState();
    state.conversations[0] = { ...state.conversations[0], controllerId: CONTROLLER_ID, toolSource: current };
    await act(async () => {
      root.render(<ControllerSyncHarness state={state} dispatch={dispatch}
        fetchProjectConversations={vi.fn().mockResolvedValue([buildRemoteConversation({ ...metadata })])} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_TOOL_SOURCE", id: LOCAL_ID, toolSource: next });
  });

  it("leaves the tool source alone when a re-sync does not change it", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const state = buildState();
    state.conversations[0] = { ...state.conversations[0], controllerId: CONTROLLER_ID, toolSource: "example-tool" };
    await act(async () => {
      root.render(<ControllerSyncHarness state={state} dispatch={dispatch}
        fetchProjectConversations={vi.fn().mockResolvedValue([buildRemoteConversation({ localId: LOCAL_ID, source: " example-tool " })])} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dispatch.mock.calls.some(([action]) => action.type === "SET_TOOL_SOURCE")).toBe(false);
  });

  it.each([
    ["marks", null, { source: "example-tool" }, "example-tool"],
    ["clears", "example-tool", { title: "Renamed" }, null],
  ] as const)("%s the tool source when a live conversation update changes metadata.source", async (_verb, current, metadata, next) => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const state = buildState();
    state.conversations[0] = { ...state.conversations[0], controllerId: CONTROLLER_ID, toolSource: current };
    await act(async () => {
      root.render(<PendingCreationHarness state={state} dispatch={dispatch}
        updates={[{ ...buildConversationCreated({ ...metadata }), updatedAt: "2026-07-13T20:05:00.000Z" }]} />);
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_TOOL_SOURCE", id: LOCAL_ID, toolSource: next });
  });

  it("keeps the tool source when a live update carries no metadata", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const state = buildState();
    state.conversations[0] = { ...state.conversations[0], controllerId: CONTROLLER_ID, toolSource: "example-tool" };
    await act(async () => {
      root.render(<PendingCreationHarness state={state} dispatch={dispatch}
        updates={[{ ...buildConversationCreated(), metadata: null }]} />);
    });
    expect(dispatch.mock.calls.some(([action]) => action.type === "SET_TOOL_SOURCE")).toBe(false);
  });

  it("applies current-user routing metadata when an SSE creation attaches", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const routingPreferences = {
      assistantEnabled: true,
      extraAgentHandles: ["planner"],
    };

    await act(async () => {
      root.render(
        <PendingCreationHarness
          state={buildState()}
          dispatch={dispatch}
          creation={buildConversationCreated({
            localId: LOCAL_ID,
            ...createConversationRoutingMetadataPatch(USER_ID, routingPreferences),
          })}
        />,
      );
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_ROUTING_PREFERENCES",
      id: LOCAL_ID,
      ...routingPreferences,
    });
  });

  it("uses default routing for a genuinely new remote conversation without routing metadata", async () => {
    const dispatch = vi.fn<(action: ConversationsAction) => void>();
    const state = buildState();
    state.conversations[0] = {
      ...state.conversations[0],
      controllerId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
    };

    await act(async () => {
      root.render(
        <PendingCreationHarness
          state={state}
          dispatch={dispatch}
          creation={buildConversationCreated({}, "77777777-6666-4555-8444-333333333333")}
        />,
      );
    });

    expect(dispatch).toHaveBeenCalledWith({
      type: "CREATE",
      select: false,
      conversation: expect.objectContaining({
        controllerId: CONTROLLER_ID,
        assistantEnabled: true,
        extraAgentHandles: [],
      }),
    });
  });
});
