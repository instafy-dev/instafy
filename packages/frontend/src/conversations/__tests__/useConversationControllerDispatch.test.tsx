/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveRuntimeSelection } from "../../runtime/hooks/hostedRuntimePolicySelectors";
import type { ControllerRuntimeStatusEntry } from "../../sdk/instafy";
import type { ConversationState } from "../conversationState";
import { observeConversationDelivery } from "../conversationSendConfirmation";
import { ControllerApiError } from "../../services/runtimeController/core";
import { STALE_DISPATCHING_SEND_TIMEOUT_MS } from "../runLiveness";

const ensureRuntimeMock = vi.hoisted(() => vi.fn(async () => null));
const sendMessageMock = vi.hoisted(() => vi.fn());
const listMessagesMock = vi.hoisted(() => vi.fn());
const recordMessageMock = vi.hoisted(() => vi.fn());
const createBlankMock = vi.hoisted(() => vi.fn());
const setConversationControllerIdMock = vi.hoisted(() => vi.fn());

vi.mock("../../sdk/instafy", async () => {
  const actual = await vi.importActual<typeof import("../../sdk/instafy")>("../../sdk/instafy");
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      core: { ...actual.controllerClient.core, enabled: true },
      conversations: {
        ...actual.controllerClient.conversations,
        createBlank: createBlankMock,
        recordMessage: recordMessageMock,
        sendMessage: sendMessageMock,
        listMessages: listMessagesMock,
      },
      runtimes: {
        ...actual.controllerClient.runtimes,
        ensure: ensureRuntimeMock,
        fetchStatus: vi.fn(),
      },
    },
  };
});

import {
  sendShowsTypingWhileDispatching,
  useConversationControllerDispatch,
} from "../useConversationControllerDispatch";

const PROJECT_ID = "11111111-2222-4333-8444-555555555555";
const CONTROLLER_CONVERSATION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const showStatusMock = vi.fn();

function buildConversation(): ConversationState {
  return {
    localId: "conversation-local",
    controllerId: CONTROLLER_CONVERSATION_ID,
    title: "Test conversation",
    messages: [],
  } as unknown as ConversationState;
}

type DispatchApi = ReturnType<typeof useConversationControllerDispatch>;

function HookHarness({
  activeConversation = null,
  conversations = [buildConversation()],
  machines = { preferredRuntimeId: null, runtimeStatuses: [], effectiveRuntimeId: null, effectiveRuntimeSource: "auto" },
  onReady,
}: {
  activeConversation?: ConversationState | null;
  conversations?: ConversationState[];
  machines?: Pick<
    Parameters<typeof useConversationControllerDispatch>[0],
    "preferredRuntimeId" | "runtimeStatuses" | "effectiveRuntimeId" | "effectiveRuntimeSource"
  >;
  onReady: (api: DispatchApi) => void;
}) {
  const api = useConversationControllerDispatch({
    conversations,
    activeConversation,
    activeProjectId: PROJECT_ID,
    currentUserId: "user-1",
    ...machines,
    showStatus: showStatusMock,
    createConversation: vi.fn(),
    selectConversation: vi.fn(),
    markConversationRead: vi.fn(),
    setConversationDraft: vi.fn(),
    setConversationControllerId: setConversationControllerIdMock,
    appendMessages: vi.fn(),
    linkRunToConversation: vi.fn(),
  } as unknown as Parameters<typeof useConversationControllerDispatch>[0]);
  onReady(api);
  return null;
}

describe("useConversationControllerDispatch write expectations", () => {
  let container: HTMLDivElement;
  let root: Root;
  let api: DispatchApi | null = null;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState({}, "", "/");
    sendMessageMock.mockReset();
    sendMessageMock.mockResolvedValue({ runId: "run-1" });
    createBlankMock.mockReset();
    setConversationControllerIdMock.mockReset();
    recordMessageMock.mockReset();
    recordMessageMock.mockResolvedValue({
      id: "message-1",
      conversationId: CONTROLLER_CONVERSATION_ID,
      projectId: PROJECT_ID,
      sessionId: null,
      createdBy: "user-1",
      promptId: null,
      runId: null,
      role: "user",
      content: "hello",
      metadata: { clientMessageId: "client-message-1" },
      createdAt: new Date(0).toISOString(),
    });
    showStatusMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<HookHarness onReady={(value) => (api = value)} />);
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    window.history.replaceState({}, "", "/");
    api = null;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function dispatch(
    metadata: Record<string, unknown> | null,
    intent?: string,
  ): Promise<Record<string, unknown>> {
    await act(async () => {
      const result = await api!.sendPromptToController(
        "conversation-local",
        "hello",
        metadata,
        undefined,
        undefined,
        intent,
      );
      expect(result).toEqual({ ok: true, runIds: ["run-1"], jobIds: [] });
    });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    return sendMessageMock.mock.calls[0][0] as Record<string, unknown>;
  }

  // Contract: interactive chat must dispatch write-capable by default without
  // requiring every turn to mutate the workspace. `workspaceFileChanges` is a
  // success expectation and makes correct Q&A replies fail when no edit occurs.
  it("defaults interactive dispatches to writable without requiring file changes", async () => {
    const sent = await dispatch({ client: { sessionId: "session-1" } });
    const metadata = sent.metadata as Record<string, unknown>;
    expect(metadata.writeIntent).toBe(true);
    expect(metadata.runtimeExpectations).toBeUndefined();
  });

  // The page goes by the machine that is up, and the controller takes the
  // machine a message names for the pick: named after the one that stands in,
  // the pick would be lost with the first message.
  it("names the picked machine while another one stands in for it", async () => {
    const machine = (overrides: Partial<ControllerRuntimeStatusEntry>): ControllerRuntimeStatusEntry => ({
      runtimeId: "hosted",
      provider: "instafy-cloud",
      status: "ready",
      health: "online",
      idleTtlSeconds: 300,
      isLocal: false,
      isPreferred: false,
      ...overrides,
    });
    const computer = { runtimeId: "computer", provider: "self-hosted" };
    const off = { status: "stopped", health: "offline" as const };
    for (const [picked, standIn] of [
      [machine(off), machine(computer)],
      [machine({ ...computer, ...off }), machine({})],
    ] as const) {
      const selection = resolveEffectiveRuntimeSelection({
        sessionRuntimeId: null,
        sessionRuntimeEntry: null,
        preferredRuntimeId: picked.runtimeId,
        preferredRuntimeEntry: picked,
        readyRuntimeEntries: [standIn],
        hostedRuntimeRefused: true,
      });
      expect(selection.effectiveRuntimeId).toBe(standIn.runtimeId);
      await act(async () => {
        root.render(
          <HookHarness
            machines={{ preferredRuntimeId: picked.runtimeId, runtimeStatuses: [standIn, picked], ...selection }}
            onReady={(value) => (api = value)}
          />,
        );
      });
      sendMessageMock.mockClear();
      expect(await dispatch(null)).toMatchObject({ runtimeId: picked.runtimeId, preferRuntime: true });
    }
  });

  it("starts the picked machine at the size chosen for the space", async () => {
    const picked: ControllerRuntimeStatusEntry = {
      runtimeId: "hosted",
      provider: "instafy-cloud",
      status: "stopped",
      health: "offline",
      idleTtlSeconds: 300,
      isLocal: false,
      isPreferred: true,
    };
    const selection = resolveEffectiveRuntimeSelection({
      sessionRuntimeId: null,
      sessionRuntimeEntry: null,
      preferredRuntimeId: picked.runtimeId,
      preferredRuntimeEntry: picked,
      readyRuntimeEntries: [],
      hostedRuntimeRefused: false,
    });
    await act(async () => {
      root.render(
        <HookHarness
          machines={{ preferredRuntimeId: picked.runtimeId, runtimeStatuses: [picked], ...selection }}
          onReady={(value) => (api = value)}
        />,
      );
    });
    try {
      for (const size of ["boost", "standard"]) {
        window.localStorage.setItem(`instafy.runtimeSize.${PROJECT_ID}`, size);
        ensureRuntimeMock.mockClear();
        sendMessageMock.mockClear();
        await dispatch(null);
        expect(ensureRuntimeMock).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimeId: picked.runtimeId,
            metadata: expect.objectContaining({ sizeId: size }),
          }),
        );
      }
    } finally {
      window.localStorage.removeItem(`instafy.runtimeSize.${PROJECT_ID}`);
    }
  });

  async function pickStoppedMachine() {
    const picked: ControllerRuntimeStatusEntry = {
      runtimeId: "hosted", provider: "instafy-cloud", status: "stopped", health: "offline",
      idleTtlSeconds: 300, isLocal: false, isPreferred: true,
    };
    await act(async () => {
      root.render(<HookHarness
        machines={{ preferredRuntimeId: picked.runtimeId, runtimeStatuses: [picked],
          effectiveRuntimeId: picked.runtimeId, effectiveRuntimeSource: "preference" }}
        onReady={(value) => (api = value)}
      />);
    });
    ensureRuntimeMock.mockClear();
    return picked;
  }

  it("waits for the start requested by this send and only reuses it for the same pick", async () => {
    const picked = await pickStoppedMachine();
    let started!: (id: string) => void;
    const recovery = {
      projectId: PROJECT_ID,
      userId: "user-1",
      requested: new Promise<string | null>(resolve => { started = resolve; }),
    };
    const send = (runtimeRecovery: typeof recovery) => api!.sendPromptToController(
      "conversation-local", "hello", null, undefined, undefined, undefined, false, { runtimeRecovery },
    );
    const waiting = send(recovery);
    await Promise.resolve();
    expect(ensureRuntimeMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    started(picked.runtimeId);
    expect(await waiting).toMatchObject({ ok: true });
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeId: picked.runtimeId, preferRuntime: true }),
    );
    expect(ensureRuntimeMock).not.toHaveBeenCalled();

    for (const other of [
      { projectId: "other-project" },
      { userId: "other-account" },
      { requested: Promise.resolve("different") },
      { requested: Promise.resolve(null) },
    ]) {
      ensureRuntimeMock.mockClear();
      await send({ ...recovery, ...other });
      expect(ensureRuntimeMock).toHaveBeenCalledTimes(1);
    }
    // A previous attempt never suppresses a new send.
    ensureRuntimeMock.mockClear();
    sendMessageMock.mockClear();
    await dispatch(null);
    expect(ensureRuntimeMock).toHaveBeenCalledTimes(1);
  });

  it.each(["start", "new chat", "confirmation"])(
    "keeps a held message only for a timeout before the message request (%s)",
    async (stage) => {
      const picked = await pickStoppedMachine();
      vi.useFakeTimers();
      try {
        let finish!: (id: string) => void;
        const requested = new Promise<string>(resolve => { finish = resolve; });
        if (stage === "new chat") createBlankMock.mockReturnValueOnce(new Promise(() => {}));
        if (stage === "confirmation") sendMessageMock.mockReturnValueOnce(new Promise(() => {}));
        const pending = api!.sendPromptToController(
          "conversation-local", "hello", null, undefined,
          stage === "new chat" ? { ...buildConversation(), controllerId: null } : undefined,
          undefined, false, {
            recoverManagedAiDraft: true,
            runtimeRecovery: { projectId: PROJECT_ID, userId: "user-1", requested },
          },
        );
        await vi.advanceTimersByTimeAsync(STALE_DISPATCHING_SEND_TIMEOUT_MS - 1000);
        if (stage !== "start") finish(picked.runtimeId);
        await vi.advanceTimersByTimeAsync(1000);
        if (stage === "confirmation") {
          expect(await pending).toEqual({ ok: false, errorMessage: expect.stringContaining("confirm delivery") });
          expect(sendMessageMock).toHaveBeenCalledTimes(1);
        } else {
          expect(await pending).toMatchObject({ ok: false, notSubmitted: true });
          if (stage === "new chat") expect(createBlankMock).toHaveBeenCalledTimes(1);
          finish(picked.runtimeId);
          await vi.advanceTimersByTimeAsync(0);
          expect(sendMessageMock).not.toHaveBeenCalled();
          expect(showStatusMock).toHaveBeenCalledWith(expect.stringContaining("Message not sent"), "error", 5000);
        }
        expect(ensureRuntimeMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("leaves it to the queue to say that a waiting message's machine took too long", async () => {
    await pickStoppedMachine();
    vi.useFakeTimers();
    try {
      const pending = api!.sendPromptToController(
        "conversation-local", "hello", null, undefined, undefined, undefined, false, {
          recoverManagedAiDraft: true, callerReportsErrors: true,
          runtimeRecovery: { projectId: PROJECT_ID, userId: "user-1", requested: new Promise(() => {}) },
        },
      );
      await vi.advanceTimersByTimeAsync(STALE_DISPATCHING_SEND_TIMEOUT_MS);
      expect(await pending).toMatchObject({ ok: false, notSubmitted: true });
      expect(showStatusMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the runs and jobs the controller started for the prompt", async () => {
    sendMessageMock.mockResolvedValue({
      runId: "run-1",
      runIds: ["run-1", "run-2"],
      jobId: "job-1",
      jobIds: ["job-1", "job-2"],
      status: "queued",
    });
    let result: unknown = null;
    await act(async () => {
      result = await api!.sendPromptToController("conversation-local", "hello", null);
    });
    expect(result).toEqual({ ok: true, runIds: ["run-1", "run-2"], jobIds: ["job-1", "job-2"] });

    // A prompt the controller only recorded, or put in its send queue, started none.
    sendMessageMock.mockResolvedValue({ jobId: null, status: "recorded" });
    await act(async () => {
      result = await api!.sendPromptToController("conversation-local", "hello", null);
    });
    expect(result).toEqual({ ok: true, runIds: [], jobIds: [] });
  });

  it("keeps terminal_command dispatch metadata untouched", async () => {
    const sent = await dispatch({ client: { sessionId: "session-1" } }, "terminal_command");
    const metadata = sent.metadata as Record<string, unknown>;
    expect(metadata.runtimeExpectations).toBeUndefined();
  });

  it("honors explicit read-only policy over the writable default", async () => {
    const sent = await dispatch({ writeIntent: false });
    const metadata = sent.metadata as Record<string, unknown>;
    expect(metadata.writeIntent).toBe(false);
    expect(metadata.runtimeExpectations).toBeUndefined();
  });

  it("honors explicit runtime expectations over the writable default", async () => {
    const sent = await dispatch({
      runtimeExpectations: { workspaceFileChanges: false },
    });
    const metadata = sent.metadata as Record<string, unknown>;
    expect(metadata.runtimeExpectations).toEqual({ workspaceFileChanges: false });
  });

  it("records through the route controller id while local hydration is pending", async () => {
    window.history.replaceState(
      {},
      "",
      `/?projectId=${PROJECT_ID}&conversationId=route-local&conversationControllerId=${CONTROLLER_CONVERSATION_ID}`,
    );
    await act(async () => {
      root.render(
        <HookHarness
          conversations={[]}
          onReady={(value) => (api = value)}
        />,
      );
    });

    await act(async () => {
      await api!.recordMessageToController("route-local", "hello", {
        clientMessageId: "client-message-1",
      });
    });

    expect(recordMessageMock).toHaveBeenCalledTimes(1);
    expect(recordMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONTROLLER_CONVERSATION_ID,
        projectId: PROJECT_ID,
        content: "hello",
        metadata: { clientMessageId: "client-message-1" },
      }),
    );
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  it("attaches a controller-only route only after its project-scoped record succeeds", async () => {
    const hydratingConversation = {
      ...buildConversation(),
      localId: CONTROLLER_CONVERSATION_ID,
      controllerId: null,
    };
    window.history.replaceState(
      {},
      "",
      `/?projectId=${PROJECT_ID}&conversationControllerId=${CONTROLLER_CONVERSATION_ID}`,
    );
    await act(async () => {
      root.render(
        <HookHarness
          activeConversation={hydratingConversation}
          conversations={[hydratingConversation]}
          onReady={(value) => (api = value)}
        />,
      );
    });

    await act(async () => {
      await api!.recordMessageToController(CONTROLLER_CONVERSATION_ID, "hello", {
        clientMessageId: "client-message-1",
      });
    });

    expect(setConversationControllerIdMock).toHaveBeenCalledWith(
      CONTROLLER_CONVERSATION_ID,
      CONTROLLER_CONVERSATION_ID,
    );
    expect(createBlankMock).not.toHaveBeenCalled();
    expect(recordMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONTROLLER_CONVERSATION_ID,
        projectId: PROJECT_ID,
        content: "hello",
      }),
    );
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  // Dec 25: agents off in a private new chat, a notification pressed, then Send
  // while Studio still looked up its chat: the words went to everyone in that one.
  it("keeps the message of an unsent chat out of another chat that a link has yet to open", async () => {
    const unsent = { ...buildConversation(), controllerId: null, visibility: "private" as const };
    const newId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    createBlankMock.mockResolvedValue({ conversationId: newId });
    window.history.replaceState({}, "", `/?projectId=${PROJECT_ID}&conversationControllerId=${CONTROLLER_CONVERSATION_ID}`);
    await act(async () => root.render(
      <HookHarness activeConversation={unsent} conversations={[unsent]} onReady={(value) => (api = value)} />,
    ));
    await act(async () => { await api!.recordMessageToController(unsent.localId, "Between us"); });

    expect(createBlankMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      metadata: expect.objectContaining({ localId: unsent.localId, visibility: "private" }) }));
    expect(setConversationControllerIdMock.mock.calls).toEqual([[unsent.localId, newId]]);
    expect(recordMessageMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: newId, content: "Between us" }));
  });

  it.each([
    ["the lost chat", CONTROLLER_CONVERSATION_ID],
    ["another chat, still being looked up", "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"],
  ])("starts a new chat for a message from the one left in place of a lost chat, while the address names %s", async (_name, named) => {
    const left = { ...buildConversation(), controllerId: null, unavailableControllerId: CONTROLLER_CONVERSATION_ID };
    const newId = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    createBlankMock.mockResolvedValue({ conversationId: newId });
    window.history.replaceState({}, "", `/?projectId=${PROJECT_ID}&conversationControllerId=${named}`);
    await act(async () => root.render(
      <HookHarness activeConversation={left} conversations={[left]} onReady={(value) => (api = value)} />,
    ));
    await act(async () => { await api!.recordMessageToController(left.localId, "hello"); });

    expect(createBlankMock).toHaveBeenCalledOnce();
    expect(setConversationControllerIdMock.mock.calls).toEqual([[left.localId, newId]]);
    expect(recordMessageMock).toHaveBeenCalledOnce();
    expect(recordMessageMock).toHaveBeenCalledWith(expect.objectContaining({ conversationId: newId, content: "hello" }));
  });

  it("does not poison local state when a route conversation fails project validation", async () => {
    const hydratingConversation = {
      ...buildConversation(),
      localId: CONTROLLER_CONVERSATION_ID,
      controllerId: null,
    };
    window.history.replaceState(
      {},
      "",
      `/?projectId=${PROJECT_ID}&conversationControllerId=${CONTROLLER_CONVERSATION_ID}`,
    );
    recordMessageMock.mockResolvedValueOnce(null);
    await act(async () => {
      root.render(
        <HookHarness
          activeConversation={hydratingConversation}
          conversations={[hydratingConversation]}
          onReady={(value) => (api = value)}
        />,
      );
    });

    let result: Awaited<ReturnType<DispatchApi["recordMessageToController"]>> | undefined;
    await act(async () => {
      result = await api!.recordMessageToController(CONTROLLER_CONVERSATION_ID, "hello", {
        clientMessageId: "client-message-1",
      });
    });

    expect(result).toBeNull();
    expect(recordMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONTROLLER_CONVERSATION_ID,
        projectId: PROJECT_ID,
      }),
    );
    expect(setConversationControllerIdMock).not.toHaveBeenCalled();
    expect(showStatusMock).toHaveBeenCalledWith(
      "Message error: Unable to send message. Try again shortly.",
      "error",
      4000,
    );

    // A waiting message that goes out by itself stays in its queue, which says so.
    showStatusMock.mockClear();
    recordMessageMock.mockResolvedValueOnce(null);
    await act(async () => { await api!.recordMessageToController("hydrating-local", "hello", { input: null }); });
    expect(showStatusMock).not.toHaveBeenCalled();
  });

  it("visibly fails when a record-only turn cannot be matched to a conversation", async () => {
    window.history.replaceState({}, "", `/?projectId=${PROJECT_ID}`);
    await act(async () => {
      root.render(
        <HookHarness
          conversations={[]}
          onReady={(value) => (api = value)}
        />,
      );
    });

    let result: Awaited<ReturnType<DispatchApi["recordMessageToController"]>> | undefined;
    await act(async () => {
      result = await api!.recordMessageToController("missing-local", "hello", {
        clientMessageId: "client-message-1",
      });
    });

    expect(result!).toBeNull();
    expect(recordMessageMock).not.toHaveBeenCalled();
    expect(showStatusMock).toHaveBeenCalledWith(
      "Message error: Conversation is still syncing. Try again shortly.",
      "error",
      4000,
    );
  });
});

// A send takes seconds before the controller answers with its run when the
// space's machine has stopped (the page checks it, starts it, then sends).
// The typing row shows from the press of Send: the send marks its chat on its
// way, and its run carries the row from the controller's answer on.
describe("useConversationControllerDispatch marks a send on its way", () => {
  let container: HTMLDivElement;
  let root: Root;
  let api: DispatchApi | null = null;
  const order: string[] = [];
  const appendMessagesMock = vi.fn();

  function MarkingHarness({ onReady }: { onReady: (api: DispatchApi) => void }) {
    const value = useConversationControllerDispatch({
      conversations: [buildConversation()],
      activeConversation: null,
      activeProjectId: PROJECT_ID,
      currentUserId: "user-1",
      preferredRuntimeId: null,
      runtimeStatuses: [],
      effectiveRuntimeId: null,
      effectiveRuntimeSource: "auto",
      showStatus: showStatusMock,
      createConversation: vi.fn(),
      selectConversation: vi.fn(),
      markConversationRead: vi.fn(),
      setConversationDraft: vi.fn(),
      setConversationControllerId: setConversationControllerIdMock,
      appendMessages: appendMessagesMock,
      linkRunToConversation: (runId: string, conversationId: string) => order.push(`link ${runId} ${conversationId}`),
      beginConversationDispatch: (conversationId: string, token: string) => order.push(`begin ${conversationId} ${token}`),
      endConversationDispatch: (conversationId: string, token: string) => order.push(`end ${conversationId} ${token}`),
    } as unknown as Parameters<typeof useConversationControllerDispatch>[0]);
    onReady(value);
    return null;
  }

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState({}, "", "/");
    order.length = 0;
    appendMessagesMock.mockReset();
    listMessagesMock.mockReset();
    sendMessageMock.mockReset();
    showStatusMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<MarkingHarness onReady={(value) => (api = value)} />);
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    api = null;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("marks the chat before the controller answers, and ends the mark after its run is linked", async () => {
    let answer: (value: unknown) => void = () => {};
    sendMessageMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    let pending: Promise<unknown> | null = null;
    await act(async () => {
      pending = api!.sendPromptToController("conversation-local", "how are you?", null);
    });
    // The controller has not answered: the chat is marked, nothing else yet.
    expect(order).toHaveLength(1);
    expect(order[0]).toMatch(/^begin conversation-local \S+$/);
    const token = order[0]!.split(" ")[2];

    await act(async () => {
      answer({ runId: "run-1" });
      await pending;
    });
    expect(order).toEqual([
      `begin conversation-local ${token}`,
      "link run-1 conversation-local",
      `end conversation-local ${token}`,
    ]);
  });

  it("ends the mark when the send fails or starts no run", async () => {
    sendMessageMock.mockRejectedValueOnce(new Error("Controller unavailable. Try again shortly."));
    await act(async () => {
      await api!.sendPromptToController("conversation-local", "hello", null);
    });
    sendMessageMock.mockResolvedValueOnce({ jobId: null, status: "recorded" });
    await act(async () => {
      await api!.sendPromptToController("conversation-local", "hello", null);
    });
    expect(order.map((entry) => entry.split(" ")[0])).toEqual(["begin", "end", "begin", "end"]);
    expect(order[0]!.split(" ")[2]).toBe(order[1]!.split(" ")[2]);
    expect(order[2]!.split(" ")[2]).toBe(order[3]!.split(" ")[2]);
    expect(order[0]!.split(" ")[2]).not.toBe(order[2]!.split(" ")[2]);
    // The failure still shows in the chat as before.
    expect(appendMessagesMock).toHaveBeenCalledTimes(1);
  });

  const echo = {
    projectId: PROJECT_ID, conversationId: CONTROLLER_CONVERSATION_ID, role: "user" as const,
    id: "row", promptId: "prompt", runId: "run-1", content: "hello", createdBy: "user-1",
    metadata: { prompt_metadata: { clientMessageId: "mine" } }, sessionId: null, createdAt: new Date().toISOString(),
  };

  it.each(["echo", "reply only"])("releases the composer when a late %s beats the POST", async source => {
    vi.useFakeTimers();
    try {
      sendMessageMock.mockReturnValueOnce(new Promise(() => {}));
      listMessagesMock.mockResolvedValueOnce({ messages: [echo] });
      const pending = api!.sendPromptToController("conversation-local", "hello", { clientMessageId: "mine" });
      await vi.advanceTimersByTimeAsync(5_000);
      observeConversationDelivery({ ...echo, conversationId: "elsewhere" });
      observeConversationDelivery({ ...echo, createdBy: "other" });
      observeConversationDelivery({ ...echo, runId: null });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(order).toHaveLength(1);
      if (source === "echo") {
        observeConversationDelivery(echo);
        observeConversationDelivery({ ...echo, role: "assistant", runId: "other-run", content: "Unrelated" });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sendMessageMock.mock.calls[0][0].signal.aborted).toBe(false);
      }
      observeConversationDelivery({ ...echo, role: "assistant", content: "Hi" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(order[1]).toBe("link run-1 conversation-local");
      expect(await pending).toMatchObject({ ok: true, runIds: ["run-1"] });
      expect(sendMessageMock).toHaveBeenCalledOnce();
      expect(sendMessageMock.mock.calls[0][0].signal.aborted).toBe(true);
      expect(listMessagesMock).toHaveBeenCalledTimes(source === "echo" ? 0 : 1);
      expect(appendMessagesMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the full receipt when the reply check finishes after the POST", async () => {
    vi.useFakeTimers();
    try {
      let accept!: (value: unknown) => void;
      let finishRead!: (value: unknown) => void;
      sendMessageMock.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
      listMessagesMock.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
      const pending = api!.sendPromptToController("conversation-local", "hello", { clientMessageId: "mine" });
      await vi.advanceTimersByTimeAsync(0);
      observeConversationDelivery({ ...echo, role: "assistant", content: "Hi" });
      await vi.advanceTimersByTimeAsync(500);
      expect(listMessagesMock).toHaveBeenCalledOnce();
      accept({ runIds: ["run-1", "run-2"] });
      expect(await pending).toMatchObject({ ok: true, runIds: ["run-1", "run-2"] });
      finishRead({ messages: [echo] });
      await vi.advanceTimersByTimeAsync(0);
      expect(sendMessageMock.mock.calls[0][0].signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks a lost response and keeps explicit controller refusals", async () => {
    listMessagesMock.mockResolvedValue({ messages: [echo] });
    sendMessageMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ControllerApiError({ status: 403, code: null, message: "Denied", details: null }));
    const send = () => api!.sendPromptToController("conversation-local", "hello", { clientMessageId: "mine" });
    expect(await send()).toMatchObject({ ok: true, runIds: ["run-1"] });
    expect(await send()).toMatchObject({ ok: false, errorMessage: "Denied" });
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(listMessagesMock).toHaveBeenCalledOnce();
    expect(appendMessagesMock).toHaveBeenCalledOnce();
  });

  // A message that starts no agent, as one for teammates can, is kept without a
  // run. Its lost answer read "Couldn’t confirm delivery" under a message
  // everyone had.
  it.each(["history", "live event"])("confirms a message the chat holds without a run (%s)", async (source) => {
    const kept = { ...echo, runId: null };
    if (source === "history") listMessagesMock.mockResolvedValueOnce({ messages: [kept] });
    else listMessagesMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    sendMessageMock.mockImplementationOnce(async () => {
      if (source === "live event") observeConversationDelivery(kept);
      throw new TypeError("Failed to fetch");
    });
    expect(await api!.sendPromptToController("conversation-local", "hello", { clientMessageId: "mine" }))
      .toEqual({ ok: true, runIds: [], jobIds: [] });
    expect(sendMessageMock).toHaveBeenCalledOnce();
    expect(appendMessagesMock).not.toHaveBeenCalled();
  });

  // Studio can record a message before it asks the agent, with the client's
  // metadata as it is: that row says nothing of the send that followed.
  it("does not take a row recorded before the send, nor one without a run for a send that needs it", async () => {
    const send = (requirements?: { requireRun: boolean }) => api!.sendPromptToController(
      "conversation-local", "hello", { clientMessageId: "mine" }, undefined, undefined, undefined, false, requirements);
    sendMessageMock.mockRejectedValue(new TypeError("Failed to fetch"));
    listMessagesMock.mockResolvedValueOnce({ messages: [{ ...echo, runId: null, metadata: { clientMessageId: "mine" } }] });
    expect(await send()).toEqual({ ok: false, errorMessage: expect.stringContaining("confirm delivery") });
    listMessagesMock.mockResolvedValueOnce({ messages: [{ ...echo, runId: null }] });
    expect(await send({ requireRun: true })).toEqual({ ok: false, errorMessage: "Failed to fetch" });
  });

  it.each(["same", "other message", "other author", "other text"])("checks a stalled send against history (%s)", async (match) => {
    vi.useFakeTimers();
    try {
      sendMessageMock.mockReturnValueOnce(new Promise(() => {}));
      listMessagesMock.mockResolvedValueOnce({ messages: [{
        ...echo, content: match === "other text" ? "hi" : "hello",
        createdBy: match === "other author" ? "user-2" : "user-1",
        metadata: { prompt_metadata: { clientMessageId: match === "other message" ? "another" : "mine" } },
      }] });
      const pending = api!.sendPromptToController("conversation-local", "hello", { clientMessageId: "mine" });
      await vi.advanceTimersByTimeAsync(STALE_DISPATCHING_SEND_TIMEOUT_MS);
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      expect(sendMessageMock.mock.calls[0][0].signal.aborted).toBe(true);
      expect(order.at(-1)).toBe(order[0]!.replace("begin", "end"));
      if (match === "same") {
        expect(await pending).toMatchObject({ ok: true, runIds: ["run-1"] });
        expect(order[1]).toBe("link run-1 conversation-local");
        expect(appendMessagesMock).not.toHaveBeenCalled();
      } else {
        expect(await pending).toMatchObject({ ok: false, errorMessage: expect.stringContaining("confirm delivery") });
        expect(appendMessagesMock).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("never posts after conversation creation misses the send deadline", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { conversationId: string }) => void;
      createBlankMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const pending = api!.sendPromptToController("conversation-local", "hello", null, undefined,
        { ...buildConversation(), controllerId: null });
      await vi.advanceTimersByTimeAsync(STALE_DISPATCHING_SEND_TIMEOUT_MS);
      expect(await pending).toMatchObject({ ok: false });
      finish({ conversationId: CONTROLLER_CONVERSATION_ID });
      await vi.advanceTimersByTimeAsync(0);
      expect(sendMessageMock).not.toHaveBeenCalled();
      expect(order.at(-1)).toBe(order[0]!.replace("begin", "end"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("never marks a send that may start no agent, and still sends it", async () => {
    sendMessageMock.mockResolvedValue({ runId: "run-1" });
    const controllerDecides = { groupParticipationPreflight: { status: "controller_deferred" } };
    const skillModeAmbient = { groupParticipation: { decision: "respond", reason: "skill_mode_ambient" } };
    await act(async () => {
      await api!.sendPromptToController("conversation-local", "ls", null, undefined, undefined, "terminal_command");
      await api!.sendPromptToController("conversation-local", "hi all", controllerDecides);
      await api!.sendPromptToController("conversation-local", "hi all", skillModeAmbient);
    });
    expect(sendMessageMock).toHaveBeenCalledTimes(3);
    expect(order.some((entry) => entry.startsWith("begin") || entry.startsWith("end"))).toBe(false);
  });
});

describe("sendShowsTypingWhileDispatching", () => {
  it("shows the typing row only for a send that starts the agent", () => {
    expect(sendShowsTypingWhileDispatching(null)).toBe(true);
    expect(sendShowsTypingWhileDispatching({ groupParticipationPreflight: { status: "single_human" } })).toBe(true);
    expect(sendShowsTypingWhileDispatching({ groupParticipationPreflight: { status: "resolved" } })).toBe(true);
    expect(sendShowsTypingWhileDispatching(null, "terminal_command")).toBe(false);
    for (const status of ["controller_deferred", "controller_coverage"]) {
      expect(sendShowsTypingWhileDispatching({ groupParticipationPreflight: { status } })).toBe(false);
    }
    expect(
      sendShowsTypingWhileDispatching({ groupParticipation: { decision: "respond", reason: "skill_mode_ambient" } }),
    ).toBe(false);
  });
});
