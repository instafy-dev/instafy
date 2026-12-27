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

const SIX_MINUTES_MS = STALE_QUEUED_RUN_TIMEOUT_MS + 60_000;

/** A turn of the chat, queued with "@claudy …, @codey …" and not started since. */
function queuedTurn(id: string, metadata: Record<string, unknown>, ageMs: number): RunRecord {
  const at = new Date(Date.now() - ageMs).toISOString();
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
  };
}

const claudy = (ageMs: number) =>
  queuedTurn("run-claudy", { aiAccessMode: "claude-code", claudeCode: { version: 1 } }, ageMs);
const codey = (ageMs: number) =>
  queuedTurn("run-codey", { takesTurns: { version: 1, after: [{ runId: "run-claudy", agent: "claudy" }] } }, ageMs);

// isAssistantTyping holds up an image, a browser card, a hand-back to Octo and
// an automatic retry, for everyone in the chat. A turn that waits for an earlier
// one can wait for days, as while a teammate's computer is off
// (docs/Local-Engine-Turns.md 11.22), so only the typing row goes on counting it
// (typingRowQueuedTurns.test.ts).
describe("whether a reply is on its way while a turn waits for an earlier one", () => {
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

  it("lets go of that turn after five minutes, so an image can go out", async () => {
    const turns = [claudy(SIX_MINUTES_MS), codey(SIX_MINUTES_MS)];
    // On its sender's page, and after a reload or on a teammate's.
    for (const pendingRunIds of [["run-claudy", "run-codey"], []]) {
      expect(await typingWith(turns, { pendingRunIds })).toBe(false);
    }
  });

  it("counts it until then, and the earlier turn for as long as that one works", async () => {
    expect(await typingWith([claudy(60_000), codey(60_000)])).toBe(true);
    const atWork = { ...claudy(SIX_MINUTES_MS), status: "in_progress" as const };
    expect(await typingWith([atWork, codey(SIX_MINUTES_MS)])).toBe(true);
  });
});
