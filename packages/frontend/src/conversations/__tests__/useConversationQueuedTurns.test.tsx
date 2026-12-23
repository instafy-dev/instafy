/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunRecord } from "../../types";
import type { ConversationState } from "../conversationState";
import { STALE_QUEUED_RUN_TIMEOUT_MS } from "../runLiveness";

const mocks = vi.hoisted(() => ({
  activeConversation: null as unknown,
  runs: {} as Record<string, unknown>,
}));

vi.mock("../ConversationsProvider", () => ({
  useConversations: () => ({
    conversations: [mocks.activeConversation],
    activeConversationId: "conversation-1",
    activeConversation: mocks.activeConversation,
  }),
}));
vi.mock("../useConversationHistoryState", () => ({
  useConversationHistoryState: () => ({
    messages: [],
    latestArrivalMessages: [],
    hasMoreHistory: false,
    hasResolvedHistory: true,
    isHistoryLoading: false,
    isInitialHistoryLoading: false,
    initialHistoryError: null,
    retryInitialHistory: vi.fn(),
    loadOlderMessages: vi.fn(),
  }),
}));
vi.mock("../useConversationSubmitFlow", () => ({
  buildConversationAgentHandles: () => [],
  useConversationSubmitFlow: () => ({
    maybeAutoTitleConversation: vi.fn(),
    ensureConversation: vi.fn(),
    pendingAgentEvaluationRunIdsRef: { current: new Set<string>() },
    stickyMentionedAgentByConversationRef: { current: new Map<string, string>() },
  }),
}));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus: vi.fn() }) }));
vi.mock("../../projects/useProject", () => ({ useProject: () => ({ activeProjectId: "space-1" }) }));
vi.mock("../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: "user-sam" } }) }));
vi.mock("../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    preferredRuntimeId: null,
    runtimeStatuses: {},
    effectiveRuntimeId: null,
    effectiveRuntimeSource: null,
    runs: mocks.runs,
  }),
}));

import { useConversation } from "../useConversation";

const CONTROLLER_ID = "0c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5";

/** A turn of the chat, queued six minutes ago with "@claudy …, @codey …" and not started since. */
function queuedTurn(id: string, metadata: Record<string, unknown>, overrides: Partial<RunRecord> = {}): RunRecord {
  const at = new Date(Date.now() - STALE_QUEUED_RUN_TIMEOUT_MS - 60_000).toISOString();
  return {
    id,
    projectId: "space-1",
    sessionId: null,
    conversationId: CONTROLLER_ID,
    promptId: null,
    runType: "prompt",
    status: "queued",
    progress: 0,
    progressStage: null,
    previewUrl: null,
    lastMessage: null,
    metadata,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

const claudy = () => queuedTurn("run-claudy", { aiAccessMode: "claude-code", claudeCode: { version: 1 } });
const CODEY_WAITS = { takesTurns: { version: 1, after: [{ runId: "run-claudy", agent: "claudy" }] } };

// docs/Local-Engine-Turns.md 11.22: a turn that waits for an earlier one is not
// stuck, however long that one takes. The chat dropped it after five minutes,
// so its typing row went while both turns were still queued.
describe("the typing row's turns after five minutes in the queue", () => {
  let container: HTMLDivElement;
  let root: Root;
  let isAssistantTyping: boolean | null;

  function Harness() {
    isAssistantTyping = useConversation().isAssistantTyping;
    return null;
  }

  async function typingWith(runs: RunRecord[], conversation: Partial<ConversationState> = {}) {
    mocks.runs = Object.fromEntries(runs.map((run) => [run.id, run]));
    mocks.activeConversation = {
      localId: "conversation-1",
      controllerId: CONTROLLER_ID,
      title: "Changelog",
      messages: [],
      pendingRunIds: [],
      awaitingLeaseRunIds: [],
      pendingRunSubmittedAt: {},
      ...conversation,
    };
    await act(async () => root.render(<Harness key={JSON.stringify([runs, conversation])} />));
    return isAssistantTyping;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    isAssistantTyping = null;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps the turn that waits for an earlier one, also after a reload or on a teammate's page", async () => {
    expect(await typingWith([claudy(), queuedTurn("run-codey", CODEY_WAITS)])).toBe(true);
  });

  it("keeps it on its sender's page before its run names the chat", async () => {
    const codey = queuedTurn("run-codey", CODEY_WAITS, { conversationId: null });
    expect(await typingWith([claudy(), codey], { pendingRunIds: ["run-codey"] })).toBe(true);
  });

  it("lets go of one that waits for no earlier turn, as before", async () => {
    expect(await typingWith([claudy()])).toBe(false);
    expect(await typingWith([claudy()], { pendingRunIds: ["run-claudy"] })).toBe(false);
    // The earlier turn ended six minutes ago, so this one's own wait is over too.
    const ended = { ...claudy(), status: "success" as const };
    expect(await typingWith([ended, queuedTurn("run-codey", CODEY_WAITS)])).toBe(false);
  });
});
