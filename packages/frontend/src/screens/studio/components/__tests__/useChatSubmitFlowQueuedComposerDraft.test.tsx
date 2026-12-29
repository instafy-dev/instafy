/** @vitest-environment jsdom */

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePromptAgentSelection, type ResolvedPromptAgentSelection } from "../../../../conversations/assistantMentions";
import { useChatSubmitFlow } from "../useChatSubmitFlow";
import { queuedMentionComposer, QUEUED_MENTION_USER_ID } from "./fixtures/queuedMentionComposer";
import { readQueuedComposerMetadata } from "../chatSendQueueComposer";

type HookOptions = Parameters<typeof useChatSubmitFlow>[0];
type HookResult = ReturnType<typeof useChatSubmitFlow>;

const OCTO_SELECTION: ResolvedPromptAgentSelection = {
  activeHandles: ["octo"],
  explicitMentionedHandles: [],
  mentionedHandles: [],
  targetHandles: ["octo"],
  nextStickyMentionedAgent: null,
  usesDefaultAssistantOnly: true,
};

const TYPED_DRAFT = "Rewrite the pricing paragraph once you are done";
const UNDO_REQUEST = "Please undo the change from your message at 2:16 PM.";

function Harness({
  options,
  resultRef,
}: {
  options: HookOptions;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = useChatSubmitFlow(options);
  return null;
}

/**
 * Mirrors useChatSubmitDispatch's real clearing behavior: the composer is only
 * emptied when it still holds the draft the caller says was consumed. Tracking
 * the live value here makes the assertions about the user's typed text real
 * rather than assertions about which argument was passed.
 */
function createComposer(initialDraft: string) {
  const composer = { draft: initialDraft };
  const clearComposerIfUnchanged = vi.fn((_conversationId: string, expectedDraft: string) => {
    if (composer.draft.trim() !== expectedDraft.trim()) {
      return;
    }
    composer.draft = "";
  });
  return {
    composer,
    clearComposerIfUnchanged,
    clearComposerAfterQueue: vi.fn((conversationId: string, expectedDraft: string) => {
      clearComposerIfUnchanged(conversationId, expectedDraft);
    }),
  };
}

function createOptions(overrides: Partial<HookOptions> = {}): HookOptions {
  return {
    activeConversationEntry: {
      controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      visibility: "public",
    },
    activeConversationId: "conversation-local",
    activeConversationMessages: [],
    activeOrgId: null,
    activeProjectId: null,
    appendMessages: vi.fn(),
    broadcastTyping: vi.fn(),
    clearComposerAfterQueue: vi.fn(),
    clearComposerIfUnchanged: vi.fn(),
    clearPendingBrowserLaunchMode: vi.fn(),
    createConversation: vi.fn(() => ({ localId: "conversation-local" })),
    createOrgInvitation: vi.fn(),
    credentialsReady: true,
    currentUserId: "user-1",
    effectiveRuntimeId: null,
    enqueueChatSendQueueItem: vi.fn(),
    enqueueServerSendQueueItem: vi.fn(async () => true),
    fetchRuntimeStatus: vi.fn(async () => null),
    focusInput: vi.fn(),
    hasHiddenBrowserSession: false,
    browserSessionOpen: false,
    humanPeerContext: null,
    imageFiles: [],
    // The assistant is mid-reply and the target agent is the busy one, so the
    // send takes the queue path instead of dispatching.
    isAssistantTyping: true,
    inputEditorState: null,
    inputValue: TYPED_DRAFT,
    interruptConversationRuns: vi.fn(async () => []),
    invitePrompt: null,
    leaveOpenedMessage: vi.fn(),
    listConversationParticipants: vi.fn(async () => []),
    localTypingStateRef: { current: { isTyping: false, lastSentAt: 0 } },
    onMaybeAutoTitleConversation: vi.fn(),
    onPreparedEmailInvite: vi.fn(),
    onRecordMessage: vi.fn(async () => null),
    openInvitePrompt: vi.fn(),
    openPanelTab: vi.fn(),
    outOfCredits: false,
    pendingBrowserLaunchMode: null,
    pendingTypingBroadcastRef: { current: null },
    performSubmit: vi.fn(async () => true),
    personalBrowserActive: false,
    personalBrowserAgentControlEnabled: false,
    personalBrowserAgentError: null,
    personalBrowserAgentPhase: "idle" as const,
    personalBrowserAgentSurfaceReady: false,
    personalBrowserRetryAgentControl: vi.fn(),
    personalBrowserRuntimeOverride: null,
    personalBrowserSetAgentControlEnabled: vi.fn(),
    preferredBrowserPage: null,
    preferredRuntimeId: null,
    revealAiGatesForCurrentDraft: vi.fn(() => true),
    requestRuntimeRecovery: vi.fn(),
    resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
      mode: "unchanged" as const,
      metadata: metadata ?? null,
    })),
    resolvePromptAgentTargets: vi.fn(() => OCTO_SELECTION),
    runtimeControllerEnabled: true,
    runtimeReady: true,
    scrollToBottom: vi.fn(),
    sendingAttachment: false,
    sharedBrowserActive: false,
    sharedBrowserBindingPage: null,
    sharedBrowserRuntimeId: null,
    showCredentialsGate: vi.fn(),
    showStatus: vi.fn(),
    shouldAutoScrollRef: { current: false },
    submitSendIntent: vi.fn(async () => true),
    targetsOverlapActiveRuns: vi.fn(() => true),
    targetsWaitForBusyAgents: vi.fn(() => true),
    ...overrides,
  };
}

describe("useChatSubmitFlow queued composer draft", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const request = { primaryId: "primary", partnerId: "second", partnerHandle: "lee", research: true } as const;
  const partnerChoice = {
    primaryHandle: "octo", draftKey: JSON.stringify(["user-1", "project-1", "conversation-local"]), request,
  };
  const direct = {
    isAssistantTyping: false,
    activeProjectId: "project-1",
    inputValue: "@octo Which claims in the report have supporting evidence?",
    resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: ["octo"], mentionedHandles: ["octo"] }),
  };

  it("requests a sleeping machine on the first permitted send, without needing a prior composer wake", async () => {
    const options = createOptions({ ...direct, runtimeReady: false, credentialsReady: false });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current?.submitMessage(); });
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();

    await act(async () => root.render(<Harness options={{ ...options, credentialsReady: true }} resultRef={resultRef} />));
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    await act(async () => { await resultRef.current?.submitMessage(); });
    expect(options.requestRuntimeRecovery).toHaveBeenCalledExactlyOnceWith({ hostedMachine: true });
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].message).toBe(direct.inputValue);
  });

  it("offers help on this direct human send without changing the prompt or a follow-up", async () => {
    const options = createOptions(direct);
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current?.submitMessage(undefined, { intent: "send", partnerChoice }); });
    await act(async () => { await resultRef.current?.submitMessage(); });
    const [first, next] = vi.mocked(options.performSubmit).mock.calls;
    expect(first?.[0].message).toBe(direct.inputValue);
    expect(first?.[0].metadata).toEqual({ input: { kind: "person" }, automaticPartner: request });
    expect(next?.[0].metadata).not.toHaveProperty("automaticPartner");
  });

  it("keeps helper consent out of queues, retries, other scopes and restricted sends", async () => {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    const mount = async (overrides: Partial<HookOptions>) => {
      const options = createOptions({ ...direct, ...overrides });
      await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
      return options;
    };
    const busy = await mount({ isAssistantTyping: true });
    await act(async () => { await resultRef.current?.submitMessage(undefined, { intent: "send", partnerChoice }); });
    expect(vi.mocked(busy.enqueueServerSendQueueItem).mock.calls[0]?.[0].metadata).not.toHaveProperty("automaticPartner");
    const idle = await mount({});
    await act(async () => {
      await resultRef.current?.submitMessage({ message: direct.inputValue, editorState: null, metadata: { automaticPartner: request } },
        { automatic: true, partnerChoice });
      await resultRef.current?.submitMessage(undefined, { partnerChoice, metadata: { writeIntent: false } });
      await resultRef.current?.submitMessage(undefined, { partnerChoice, metadata: { replyContext: { text: "private" } } });
    });
    expect(idle.performSubmit).toHaveBeenCalledTimes(3);
    for (const [payload] of vi.mocked(idle.performSubmit).mock.calls) expect(payload.metadata).not.toHaveProperty("automaticPartner");
    for (const overrides of [
      { activeProjectId: "project-2" }, { currentUserId: "user-2" }, { activeConversationId: "other" },
      { inputValue: "@octo [[message:other]]" }, { imageFiles: [new File(["x"], "example.png")] },
      { composerArtifact: { kind: "file" as const, path: "notes.md" } },
    ]) {
      const options = await mount(overrides);
      await act(async () => { await resultRef.current?.submitMessage(undefined, { intent: "send", partnerChoice }); });
      expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].metadata).not.toHaveProperty("automaticPartner");
    }
  });

  it("keeps the typed draft when a programmatic send is queued behind a busy assistant", async () => {
    // The conversational-undo chip sends its own text while the user is still
    // typing. Queueing it must not empty the composer: that text never came
    // from the draft, so clearing it would destroy unsent work.
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } =
      createComposer(TYPED_DRAFT);
    const options = createOptions({ clearComposerAfterQueue, clearComposerIfUnchanged });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({
          message: UNDO_REQUEST,
          editorState: null,
          metadata: { undoTargetMessageId: "2ee0ad74-1111-2222-3333-444455556666" },
        }),
      ).resolves.toBe(false);
    });

    // The undo request itself did reach the durable queue...
    expect(options.enqueueServerSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({
        message: UNDO_REQUEST,
        metadata: expect.objectContaining({
          undoTargetMessageId: "2ee0ad74-1111-2222-3333-444455556666",
        }),
      }),
    );
    // ...and the user's unrelated draft survived it.
    expect(composer.draft).toBe(TYPED_DRAFT);
    expect(clearComposerAfterQueue).toHaveBeenCalledWith("conversation-local", UNDO_REQUEST);
  });

  it("queues a programmatic send behind a busy assistant while an image waits in the tray", async () => {
    // A programmatic send carries no image: the screenshot the person staged
    // is for their own next message. Counted as the send's, it was refused
    // with "Wait for the current reply before sending images." and dropped.
    const options = createOptions({
      imageFiles: [new File(["png"], "screenshot.png", { type: "image/png" })],
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await resultRef.current?.submitMessage({
        message: UNDO_REQUEST,
        editorState: null,
        metadata: { undoTargetMessageId: "2ee0ad74-1111-2222-3333-444455556666" },
      });
    });

    expect(options.showStatus).not.toHaveBeenCalledWith(
      "Wait for the current reply before sending images.",
      expect.anything(),
      expect.anything(),
    );
    expect(options.enqueueServerSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({ message: UNDO_REQUEST }),
    );
  });

  it.each(["/learn off", "/LEARN help", "/learn:", "/learn collect 2 more", "/learn apply -5"])(
    "keeps %s in the composer without sending or queuing it",
    async (inputValue) => {
      const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } = createComposer(inputValue);
      const options = createOptions({ inputValue, clearComposerAfterQueue, clearComposerIfUnchanged });
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
      await act(async () => {
        await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
      });
      expect(options.showStatus).toHaveBeenCalledWith(expect.stringContaining("/learn collect"), "warning", 5000);
      expect(options.performSubmit).not.toHaveBeenCalled();
      expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
      expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
      expect(composer.draft).toBe(inputValue);
    },
  );

  it.each([{ targetHandles: [] }, { targetHandles: ["octo", "lee"] }])(
    "keeps /learn out of the queue without a single target ($targetHandles)",
    async ({ targetHandles }) => {
      const options = createOptions({
        inputValue: "/learn",
        resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, targetHandles, activeHandles: targetHandles }),
      });
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
      await act(async () => {
        await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
      });
      expect(options.showStatus).toHaveBeenCalledWith("Choose one agent for /learn.", "warning", 4500);
      expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
      expect(options.performSubmit).not.toHaveBeenCalled();
      expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    },
  );

  it("queues a scan as its own turn even when the busy chat still offers Steer", async () => {
    const options = createOptions({ inputValue: "/learn collect 1" });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => {
      await resultRef.current?.submitMessage(undefined, { intent: "steer", expectedActiveJobId: "busy-job" });
    });
    expect(options.submitSendIntent).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "queue", expectedActiveJobId: null }),
    );
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("still clears the composer when the queued message is the user's own draft", async () => {
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } =
      createComposer(TYPED_DRAFT);
    const options = createOptions({ clearComposerAfterQueue, clearComposerIfUnchanged });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
    });

    expect(options.enqueueServerSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({ message: TYPED_DRAFT }),
    );
    expect(composer.draft).toBe("");
    expect(clearComposerAfterQueue).toHaveBeenCalledWith("conversation-local", TYPED_DRAFT);
  });

  it("forwards selected people into the durable queue before a busy assistant finishes", async () => {
    const composer = queuedMentionComposer();
    const options = createOptions({ inputValue: composer.message, inputEditorState: composer.editorState });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current?.submitMessage(); });
    expect(options.enqueueServerSendQueueItem).toHaveBeenCalledWith(expect.objectContaining({
      composerMessage: composer.message, editorState: composer.editorState,
      metadata: expect.objectContaining({ mentionedUserIds: [QUEUED_MENTION_USER_ID] }),
    }));
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it.each([true, false])("releases a steer immediately and leaves the next draft alone (accepted=%s)", async (accepted) => {
    const { composer, clearComposerIfUnchanged } = createComposer(TYPED_DRAFT);
    let settle!: (ok: boolean) => void;
    const options = createOptions({
      clearComposerIfUnchanged, recoverDraft: vi.fn(),
      submitSendIntent: () => new Promise(resolve => { settle = resolve; }),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    let submit!: Promise<boolean>;
    await act(async () => {
      submit = resultRef.current!.submitMessage(undefined, { intent: "steer", expectedActiveJobId: "job" });
      expect(composer.draft).toBe("");
      composer.draft = accepted ? TYPED_DRAFT : "New question";
    });
    await act(async () => { settle(accepted); await submit; });
    expect(composer.draft).toBe(accepted ? TYPED_DRAFT : "New question");
    expect(options.focusInput).toHaveBeenCalledTimes(1);
    if (accepted) expect(options.recoverDraft).not.toHaveBeenCalled();
    else expect(options.recoverDraft).toHaveBeenCalledWith(
      "conversation-local", { draft: TYPED_DRAFT, draftEditorState: null },
    );
  });

  it.each([[true, true], [true, false], [false, false]])(
    "serializes distinct corrections for one job and preserves later typing (first=%s, second=%s)",
    async (firstAccepted, secondAccepted) => {
      const { composer, clearComposerIfUnchanged } = createComposer(TYPED_DRAFT);
      let settle!: (ok: boolean) => void;
      const options = createOptions({
        clearComposerIfUnchanged, recoverDraft: vi.fn(),
        submitSendIntent: vi.fn(() => new Promise<boolean>(resolve => { settle = resolve; })),
      });
      const resultRef: MutableRefObject<HookResult | null> = { current: null };
      const render = async (overrides: Partial<HookOptions> = {}) => act(async () => {
        root.render(<Harness options={{ ...options, inputValue: composer.draft, ...overrides }} resultRef={resultRef} />);
      });
      const steer = (job = "job") => resultRef.current!.submitMessage(undefined, { intent: "steer", expectedActiveJobId: job });
      await render();
      let first!: Promise<boolean>;
      await act(async () => { first = steer(); });
      expect(resultRef.current?.followUpJobId).toBeNull();
      await expect(steer()).resolves.toBe(false);

      composer.draft = "And make it vegan.";
      await render();
      expect(resultRef.current?.followUpJobId).toBe("job");
      await expect(steer("replacement")).resolves.toBe(false);
      let second!: Promise<boolean>;
      await act(async () => {
        second = steer();
        expect(composer.draft).toBe("");
        await expect(steer()).resolves.toBe(false);
      });
      expect(options.submitSendIntent).toHaveBeenCalledOnce();

      composer.draft = "Later draft";
      const otherChat = vi.fn(async () => true);
      await render({ activeConversationId: "elsewhere", submitSendIntent: otherChat });
      expect(resultRef.current?.followUpJobId).toBeNull();
      expect(resultRef.current?.sendingIntent).toBeUndefined();
      await act(async () => { settle(firstAccepted); await expect(first).resolves.toBe(firstAccepted); });
      if (firstAccepted) {
        expect(resultRef.current?.submissionPending).toBe(true);
        expect(options.submitSendIntent).toHaveBeenNthCalledWith(2, expect.objectContaining({
          mode: "steer", expectedActiveJobId: "job", request: expect.objectContaining({ promptText: "And make it vegan." }),
        }));
        await act(async () => { settle(secondAccepted); await expect(second).resolves.toBe(secondAccepted); });
      } else {
        await expect(second).resolves.toBe(false);
        expect(options.recoverDraft).toHaveBeenCalledWith("conversation-local", { draft: TYPED_DRAFT, draftEditorState: null });
      }
      expect(options.submitSendIntent).toHaveBeenCalledTimes(firstAccepted ? 2 : 1);
      expect(otherChat).not.toHaveBeenCalled();
      expect(resultRef.current?.submissionPending).toBe(false);
      expect(composer.draft).toBe("Later draft");
      expect(options.focusInput).toHaveBeenCalledTimes(2);
      if (secondAccepted) expect(options.recoverDraft).not.toHaveBeenCalled();
      else expect(options.recoverDraft).toHaveBeenCalledWith("conversation-local", { draft: "And make it vegan.", draftEditorState: null });
    },
  );

  it.each(["queue", "steer"] as const)("shows a pending %s and unlocks without clearing an unconfirmed draft", async (intent) => {
    let settle!: (accepted: boolean) => void;
    const options = createOptions({ submitSendIntent: () => new Promise(resolve => { settle = resolve; }) });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    let submit: Promise<boolean> | undefined;
    await act(async () => { submit = resultRef.current?.submitMessage(undefined, { intent }); });
    expect(resultRef.current?.sendingIntent).toBe(intent);
    expect(resultRef.current?.submissionPending).toBe(true);
    await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
    await act(async () => { settle(false); await submit; });
    expect(resultRef.current?.submissionPending).toBe(false);
    expect(resultRef.current?.sendingIntent).toBeUndefined();
    expect(options.clearComposerAfterQueue).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
  });

  it.each(["queue", "steer"] as const)("preserves editor identity in explicit %s requests", async (intent) => {
    const composer = queuedMentionComposer();
    const options = createOptions({ inputValue: composer.message, inputEditorState: composer.editorState });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current?.submitMessage(undefined, { intent }); });
    const request = vi.mocked(options.submitSendIntent).mock.calls[0][0].request;
    const restored = readQueuedComposerMetadata(request.metadata as Record<string, unknown>, request.promptText as string);
    expect(restored.composer?.editorState).toBe(composer.editorState);
    expect(restored.metadata?.mentionedUserIds).toEqual([QUEUED_MENTION_USER_ID]);
  });

  it("keeps the composer intact when more than 32 people are selected", async () => {
    const options = createOptions({ inputEditorState: JSON.stringify({ root: { children: Array.from({ length: 33 }, (_, i) => ({ type: "user-mention", userId: `${i.toString(16).padStart(8, "0")}-bbbb-4ccc-8ddd-eeeeeeeeeeee`, handle: `person${i}` })) } }) });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current?.submitMessage(); });
    expect(options.showStatus).toHaveBeenCalledWith("Mention up to 32 people in one message.", "error", 4500);
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.clearComposerAfterQueue).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
  });

  it("keeps the typed draft when a programmatic send falls back to the local queue", async () => {
    // Same guarantee on the localStorage fallback path, which is what runs when
    // the controller send queue is unavailable.
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } =
      createComposer(TYPED_DRAFT);
    const options = createOptions({
      clearComposerAfterQueue,
      clearComposerIfUnchanged,
      enqueueServerSendQueueItem: vi.fn(async () => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(false);
    });

    expect(options.enqueueChatSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({ message: UNDO_REQUEST }),
    );
    expect(composer.draft).toBe(TYPED_DRAFT);
    // The server's queue may have it although its answer was lost, so both copies go out under one id.
    const { id } = vi.mocked(options.enqueueChatSendQueueItem).mock.calls[0][0];
    expect(id).toEqual(expect.any(String));
    expect(vi.mocked(options.enqueueServerSendQueueItem).mock.calls[0][0].metadata?.clientMessageId).toBe(id);
  });

  it("keeps the typed draft when an explicit Queue send carries its own text", async () => {
    // The Queue/Steer intent branch clears through the same helper, so it needs
    // the same guarantee.
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } =
      createComposer(TYPED_DRAFT);
    const options = createOptions({ clearComposerAfterQueue, clearComposerIfUnchanged });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage(
          { message: UNDO_REQUEST, editorState: null },
          { intent: "queue" },
        ),
      ).resolves.toBe(true);
    });

    expect(options.submitSendIntent).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "queue" }),
    );
    expect(composer.draft).toBe(TYPED_DRAFT);
  });
});

// A chat opened at an old message shows a fixed stretch of itself, where nothing
// sent ever comes: the box emptied, and the view stayed as it was.
describe("useChatSubmitFlow in a chat opened at an old message", () => {
  const IDLE = { isAssistantTyping: false } satisfies Partial<HookOptions>;
  const NO_AI = { ...IDLE, credentialsReady: false } satisfies Partial<HookOptions>;
  const UNDO = { message: "@octo Please undo the change", editorState: null, metadata: { undoOfMessageId: "change-1" } };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function send(overrides: Partial<HookOptions>, ...args: Parameters<HookResult["submitMessage"]>) {
    const options = createOptions(overrides);
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current!.submitMessage(...args); });
    return options;
  }

  it.each<[string, Partial<HookOptions>, ...Parameters<HookResult["submitMessage"]>]>([
    ["a typed message", IDLE],
    ["a button's, such as Undo", IDLE, UNDO],
    ["Try again", IDLE, { message: "Fix the header", editorState: null, metadata: { retryOfMessageId: "failure-1" } }],
    ["one that waits for a busy agent", {}],
    ["one added to the running reply", {}, undefined, { intent: "steer", expectedActiveJobId: "busy-job" }],
    // The words stay in the box, and "Connect AI" shows at the chat's end.
    ["a typed one that finds no AI", NO_AI],
    ["a button's that finds no AI", NO_AI, UNDO],
  ])("goes to the newest messages for %s", async (_sent, overrides, ...args) => {
    const options = await send(overrides, ...args);
    expect(options.leaveOpenedMessage).toHaveBeenCalledOnce();
  });

  it.each<[string, Partial<HookOptions>, ...Parameters<HookResult["submitMessage"]>]>([
    ["the app's own retry", IDLE, { message: "Fix the header", editorState: null }, { automatic: true }],
    ["a queued message going out by itself", IDLE,
      { message: "Fix the header", editorState: null, metadata: { input: null } }, { allowWhileBusy: true }],
    ["Enter in an empty box", { ...IDLE, inputValue: " " }],
  ])("stays at the old message for %s", async (_sent, overrides, ...args) => {
    const options = await send(overrides, ...args);
    expect(options.leaveOpenedMessage).not.toHaveBeenCalled();
  });
});

describe("useChatSubmitFlow and /goal commands", () => {
  const START = "/goal Tidy up the header";
  const STEER = { intent: "steer", expectedActiveJobId: "busy-job" } as const;
  const QUEUE = { intent: "queue" } as const;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function send(overrides: Partial<HookOptions>, ...args: Parameters<HookResult["submitMessage"]>) {
    const options = createOptions(overrides);
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    let sent: boolean | undefined;
    await act(async () => { sent = await resultRef.current!.submitMessage(...args); });
    return { options, sent };
  }

  function expectNotSentAsWords(options: HookOptions) {
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.submitSendIntent).not.toHaveBeenCalled();
  }

  // While an agent worked, "/goal pause" waited in the send queue, or was
  // steered into the running turn, as plain words: the goal went on.
  it.each([
    ["/goal pause", undefined], ["/goal pause", STEER], ["/goal pause", QUEUE],
    ["/goal", STEER],
    [START, undefined], [START, STEER], [START, QUEUE],
  ] as const)("carries out %s at once while an agent works (%o)", async (inputValue, sendOptions) => {
    const { options, sent } = await send({ inputValue }, undefined, sendOptions);
    expect(sent).toBe(true);
    expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(
      // The turn it starts still waits for the running one, at the controller.
      expect.objectContaining({ message: inputValue, expectedLaneIdle: true }),
    );
    expectNotSentAsWords(options);
  });

  it("has the turn Resume starts wait for the one still running", async () => {
    // The goal bar's button. Its turn ran beside the paused goal's last one.
    const { options } = await send({}, { message: "/goal resume", editorState: null }, { allowWhileBusy: true });
    expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "/goal resume", expectedLaneIdle: true }),
    );
  });

  it("does not hold a command for the last message's images", async () => {
    const { options } = await send({ inputValue: "/goal pause", sendingAttachment: true });
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expectNotSentAsWords(options);
  });

  it.each(["/goal", "/goal pause", "/goal clear", "/goal done"])(
    "asks for no AI, credits, machine or browser before %s, which starts no turn",
    async (inputValue) => {
      const { options, sent } = await send({
        inputValue, isAssistantTyping: false,
        credentialsReady: false, outOfCredits: true, runtimeReady: false,
        sharedBrowserActive: true, sharedBrowserRuntimeId: null,
      });
      expect(sent).toBe(true);
      expect(options.performSubmit).toHaveBeenCalledTimes(1);
      expect(options.showCredentialsGate).not.toHaveBeenCalled();
      expect(options.openPanelTab).not.toHaveBeenCalled();
      expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
      expect(options.showStatus).not.toHaveBeenCalled();
    },
  );

  it("still needs an AI to start a goal", async () => {
    const { options, sent } = await send({ inputValue: START, isAssistantTyping: false, credentialsReady: false });
    expect(sent).toBe(false);
    expect(options.showCredentialsGate).toHaveBeenCalledTimes(1);
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it.each([
    [START, "No agent is in this chat. Name one, like /goal @octo fix the header."],
    ["/goal resume", "No agent is in this chat. Name one, like /goal resume @octo."],
  ])("asks for an agent before %s in a chat without one", async (inputValue, notice) => {
    const nobody = () => ({ ...OCTO_SELECTION, activeHandles: [], targetHandles: [], usesDefaultAssistantOnly: false });
    const { options, sent } = await send({ inputValue, resolvePromptAgentTargets: nobody });
    expect(sent).toBe(false);
    expect(options.showStatus).toHaveBeenCalledExactlyOnceWith(notice, "warning", 6000);
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();

    const pause = await send({ inputValue: "/goal pause", resolvePromptAgentTargets: nobody });
    expect(pause.sent).toBe(true);
    // An agent's own thread needs no name: a goal there is that agent's.
    const ownThread = await send({
      inputValue, resolvePromptAgentTargets: nobody,
      activeConversationEntry: { controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", threadKind: "agent" },
    });
    expect(ownThread.sent).toBe(true);
  });

  it("keeps the images and the words when a goal can't take them", async () => {
    const imageFiles = [new File(["png"], "mockup.png", { type: "image/png" })];
    // They were dropped without a word, and the goal started without them.
    const { options, sent } = await send({ inputValue: START, imageFiles, isAssistantTyping: false });
    expect(sent).toBe(false);
    expect(options.showStatus).toHaveBeenCalledExactlyOnceWith(
      "A goal can't take images yet. Send them in a message of their own first.", "warning", 5000,
    );
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
  });

  it("leaves the images in the tray to a command that starts no turn, and to the goal bar", async () => {
    const imageFiles = [new File(["png"], "mockup.png", { type: "image/png" })];
    const typed = await send({ inputValue: "/goal pause", imageFiles });
    expect(typed.options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [] }));
    const pressed = await send({ imageFiles }, { message: "/goal resume", editorState: null }, { allowWhileBusy: true });
    expect(pressed.options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [] }));
    expect(pressed.options.showStatus).not.toHaveBeenCalled();
  });
});

describe("useChatSubmitFlow and the images in the tray", () => {
  const IMAGE = new File(["png"], "screenshot.png", { type: "image/png" });
  // What ChatPanel sends for a restored stash: the composer's own draft, as an
  // override that carries the recipients it was stashed with.
  const RESTORED_STASH = { message: TYPED_DRAFT, editorState: null, targetAgentHandles: ["octo"] };
  const FROM_COMPOSER = { fromComposer: true };
  const NO_AGENT: ResolvedPromptAgentSelection = {
    activeHandles: [],
    explicitMentionedHandles: [],
    mentionedHandles: [],
    targetHandles: [],
    nextStickyMentionedAgent: null,
    usesDefaultAssistantOnly: false,
  };

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function mount(options: HookOptions) {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    return resultRef;
  }

  it.each(["queue", "steer"] as const)(
    "sends a programmatic %s request while an image waits in the tray",
    async (intent) => {
      const options = createOptions({ imageFiles: [IMAGE] });
      const resultRef = await mount(options);

      await act(async () => {
        await expect(
          resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }, { intent }),
        ).resolves.toBe(true);
      });

      expect(options.submitSendIntent).toHaveBeenCalledWith(expect.objectContaining({ mode: intent }));
      expect(options.showStatus).not.toHaveBeenCalled();
    },
  );

  it.each([
    { what: "a retried turn", metadata: { continuedStopMessageId: "stop" }, named: ["octo"], keeps: true },
    { what: "a restored stash", metadata: null, named: [], keeps: true },
    { what: "a restored stash whose words name someone now", metadata: null, named: ["octo"], keeps: false },
  ])("keeps whom $what is for: $keeps", async ({ metadata, named, keeps }) => {
    const options = createOptions({
      isAssistantTyping: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: named, mentionedHandles: named }),
    });
    const resultRef = await mount(options);
    await act(async () => {
      await resultRef.current!.submitMessage(
        { message: "And which candles?", editorState: null, targetAgentHandles: ["claude"], metadata },
        metadata ? { automatic: true } : FROM_COMPOSER,
      );
    });
    const [sent] = vi.mocked(options.performSubmit).mock.calls[0];
    expect(sent.targetAgentHandles).toEqual(keeps ? ["claude"] : undefined);
  });

  it("returns the exact released text if the panel closes during participation", async () => {
    let finish!: () => void;
    const recoverDraft = vi.fn();
    const inputValue = "  Move it  ";
    const options = createOptions({
      isAssistantTyping: false,
      inputValue, inputEditorState: "rich", recoverDraft,
      resolveGroupParticipationBeforeSubmit: ({ metadata }) => new Promise(resolve => {
        finish = () => resolve({ mode: "unchanged", metadata: metadata ?? null });
      }),
    });
    const resultRef = await mount(options);
    let pending!: Promise<boolean>;
    await act(async () => { pending = resultRef.current!.submitMessage(); });
    expect(options.clearComposerIfUnchanged).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    await act(async () => {
      finish();
      await expect(pending).resolves.toBe(false);
    });
    expect(recoverDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", {
      draft: inputValue, draftEditorState: "rich",
    });
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("does not enqueue a new busy message if the sender leaves during the runtime check", async () => {
    let finish!: () => void;
    const options = createOptions({
      isAssistantTyping: true,
      activeProjectId: "project-1",
      fetchRuntimeStatus: () => new Promise(resolve => { finish = () => resolve(null); }),
    });
    const resultRef = await mount(options);
    let pending!: Promise<boolean>;
    await act(async () => { pending = resultRef.current!.submitMessage(); });
    expect(finish).toBeTypeOf("function");
    await act(async () => root.render(null));
    await act(async () => {
      finish();
      await expect(pending).resolves.toBe(false);
    });
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.clearComposerAfterQueue).not.toHaveBeenCalled();
  });

  it.each(["unmount", "switch"])("stops a waiting send if its sender leaves during preflight (%s)", async mode => {
    let finish!: () => void;
    const onNotSent = vi.fn();
    const options = createOptions({
      isAssistantTyping: false,
      activeProjectId: "project-1",
      fetchRuntimeStatus: () => new Promise(resolve => { finish = () => resolve(null); }),
    });
    const resultRef = await mount(options);
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = resultRef.current!.submitMessage(
        { message: "Move it", editorState: null, clientMessageId: "waited-1" },
        { allowWhileBusy: true, preserveComposer: true, onNotSent },
      );
    });
    expect(finish).toBeTypeOf("function");
    if (mode === "unmount") await act(async () => root.render(null));
    else await mount({ ...options, currentUserId: "user-2" });
    await act(async () => {
      finish();
      await expect(pending).resolves.toBe(false);
    });
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(onNotSent).not.toHaveBeenCalled();
  });

  it.each([true, false])("says why the AI check held a waiting message back (allowance used up: %s)", async exhausted => {
    const onNotSent = vi.fn();
    const options = createOptions({ isAssistantTyping: false, credentialsReady: false, managedAiAllowanceUsedUp: exhausted });
    const resultRef = await mount(options);
    await act(async () => {
      expect(await resultRef.current!.submitMessage(
        { message: "Move it", editorState: null, clientMessageId: "waited-1" },
        { allowWhileBusy: true, onNotSent },
      )).toBe(false);
    });
    expect(onNotSent).toHaveBeenCalledExactlyOnceWith(exhausted ? "allowance" : "ai");
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("says that a waiting message lacks credits, and opens no tab", async () => {
    const onNotSent = vi.fn();
    const options = createOptions({ isAssistantTyping: false, outOfCredits: true });
    const resultRef = await mount(options);
    await act(async () => {
      expect(await resultRef.current!.submitMessage(
        { message: "Move it", editorState: null, clientMessageId: "waited-1" }, { allowWhileBusy: true, onNotSent },
      )).toBe(false);
    });
    expect(onNotSent).toHaveBeenCalledExactlyOnceWith("credits");
    expect(options.openPanelTab).not.toHaveBeenCalled();
  });

  it.each(["in the queue", "being edited"])("says what stops a waiting message where it is (%s)", async (where) => {
    const onNotSent = vi.fn();
    const options = createOptions({ isAssistantTyping: false });
    const resultRef = await mount(options);
    await act(async () => {
      expect(await resultRef.current!.submitMessage(
        { message: "/learn everything", editorState: null, clientMessageId: "waited-1" },
        { allowWhileBusy: true, onNotSent, ...(where === "being edited" ? { onInviteSent: vi.fn() } : {}) },
      )).toBe(false);
    });
    const words = "Use /learn to update space memory or /learn collect to show recent messages.";
    expect(onNotSent.mock.calls).toEqual(where === "in the queue" ? [[{ reason: words }]] : []);
    expect(vi.mocked(options.showStatus).mock.calls.map(([text]) => text)).toEqual(where === "in the queue" ? [] : [words]);
  });

  it.each([
    ["Shared Browser still connects", { sharedBrowserActive: true, sharedBrowserRuntimeId: null }],
    ["Personal Browser is paused", { personalBrowserActive: true, personalBrowserAgentSurfaceReady: true }],
  ])("sends a waiting message as the chat's, though the %s in front", async (_what, browser) => {
    const onNotSent = vi.fn();
    const options = createOptions({ isAssistantTyping: false, inputValue: "Move it", ...browser });
    const resultRef = await mount(options);
    await act(async () => {
      expect(await resultRef.current!.submitMessage(
        { message: "Move it", editorState: null, clientMessageId: "waited-1" }, { allowWhileBusy: true, onNotSent },
      )).toBe(true);
    });
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(options.performSubmit).mock.calls[0][0].metadata?.browserTransport).toBeUndefined();
    expect(onNotSent).not.toHaveBeenCalled();
    // What the person sends there goes to that browser.
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(false); });
    expect(options.showStatus).toHaveBeenCalledTimes(1);
  });

  it("only requests text recovery for the composer, never for a local queue drain", async () => {
    const options = createOptions({ isAssistantTyping: false });
    const resultRef = await mount(options);
    await act(async () => {
      await resultRef.current!.submitMessage();
      await resultRef.current!.submitMessage(
        { message: "continue", editorState: null, clientMessageId: "waited-1" }, { allowWhileBusy: true, preserveComposer: true, onNotSent: vi.fn() },
      );
    });
    const [typed, queued] = vi.mocked(options.performSubmit).mock.calls;
    expect(typed[0].recoverDraft).toBe(true);
    expect(queued[0].recoverDraft).toBeFalsy();
    expect(queued[0].preserveComposer).toBe(true);
    expect(queued[0].onNotSent).toEqual(expect.any(Function));
    // The drain's message keeps the id it waited under. A typed one gets its own.
    expect(typed[0].clientMessageId).toBeTypeOf("string");
    expect(queued[0].clientMessageId).toBe("waited-1");
    expect(typed[0].clientMessageId).not.toBe(queued[0].clientMessageId);
  });

  it("does not start the machine for a programmatic send because of the tray's image", async () => {
    // A message for people only needs no machine. The image in the tray is
    // not this send's, so it does not make it need one either.
    const options = createOptions({
      imageFiles: [IMAGE],
      isAssistantTyping: false,
      resolvePromptAgentTargets: vi.fn(() => NO_AGENT),
      runtimeReady: false,
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(true);
    });

    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].imageFiles).toEqual([]);
  });

  it("passes the start requested by this send with its account and space", async () => {
    const requested = Promise.resolve("hosted");
    const options = createOptions({
      activeProjectId: "space",
      preferredRuntimeId: "hosted",
      effectiveRuntimeId: "hosted",
      runtimeReady: false,
      isAssistantTyping: false,
      requestRuntimeRecovery: vi.fn(() => requested),
    });
    const resultRef = await mount(options);

    await act(async () => {
      await resultRef.current!.submitMessage({ message: UNDO_REQUEST, editorState: null });
    });
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].runtimeRecovery).toEqual({
      projectId: "space", userId: "user-1", requested,
    });
  });

  it("sends a programmatic message to Octo while the machine starts, whatever waits in the tray", async () => {
    // The machine is asked to start and the send goes on, as it does with an
    // empty tray. Counted as the send's, the tray's image left it neither
    // sent nor queued, and nothing was said.
    const options = createOptions({ imageFiles: [IMAGE], isAssistantTyping: false, runtimeReady: false });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(true);
    });

    expect(options.requestRuntimeRecovery).toHaveBeenCalledTimes(1);
    expect(options.showStatus).not.toHaveBeenCalled();
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].imageFiles).toEqual([]);
  });

  it("puts a programmatic send in the local queue while the last message's images are still going out", async () => {
    // Was refused with "Wait for your last message to finish sending."
    const options = createOptions({ imageFiles: [IMAGE], isAssistantTyping: false, sendingAttachment: true });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(false);
    });

    expect(options.showStatus).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({ message: UNDO_REQUEST }),
    );
  });

  it("sends a programmatic message at once while Octo is busy with a run it does not touch", async () => {
    // Was refused with "Wait for the current reply before sending images."
    const options = createOptions({ imageFiles: [IMAGE], targetsOverlapActiveRuns: vi.fn(() => false), targetsWaitForBusyAgents: vi.fn(() => false) });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(true);
    });

    expect(options.showStatus).not.toHaveBeenCalled();
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0].imageFiles).toEqual([]);
  });

  it("sends a message that names an idle agent beside a busy one, expecting its agents idle", async () => {
    // "@clara …, @claudy …" while @claudy works: its agents overlap the
    // running turn, yet it goes out now, and the controller has @claudy's
    // part wait for @claudy's turn (docs/Local-Engine-Turns.md 11.22, D61).
    const toBoth = { ...OCTO_SELECTION, targetHandles: ["clara", "claudy"] };
    const targetsWaitForBusyAgents = vi.fn(() => false);
    const options = createOptions({
      resolvePromptAgentTargets: vi.fn(() => toBoth),
      targetsOverlapActiveRuns: vi.fn(() => true),
      targetsWaitForBusyAgents,
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(targetsWaitForBusyAgents).toHaveBeenCalledWith(["clara", "claudy"]);
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0]).toMatchObject({
      expectedLaneIdle: true,
    });
  });

  it("falls back to the local queue for a programmatic send the server queue does not take", async () => {
    const options = createOptions({
      imageFiles: [IMAGE],
      enqueueServerSendQueueItem: vi.fn(async () => false),
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: UNDO_REQUEST, editorState: null }),
      ).resolves.toBe(false);
    });

    expect(options.showStatus).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).toHaveBeenCalledWith(
      expect.objectContaining({ message: UNDO_REQUEST }),
    );
  });

  it("sends a restored stash with the image the person attached to it", async () => {
    const options = createOptions({ imageFiles: [IMAGE], isAssistantTyping: false });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage(RESTORED_STASH, FROM_COMPOSER)).resolves.toBe(true);
    });

    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0]).toMatchObject({
      imageFiles: [IMAGE], recoverDraft: true, composerMessage: TYPED_DRAFT,
    });
  });

  it("preserves the exact composer input for recovery while sending the trimmed prompt", async () => {
    const inputValue = "  Round the corners\nplease   ";
    const options = createOptions({ imageFiles: [IMAGE], isAssistantTyping: false, inputValue });
    const resultRef = await mount(options);
    await act(async () => { await resultRef.current?.submitMessage(); });
    expect(vi.mocked(options.performSubmit).mock.calls[0]?.[0]).toMatchObject({
      message: inputValue.trim(), composerMessage: inputValue, imageFiles: [IMAGE], recoverDraft: true,
    });
  });

  it("holds a restored stash with an image back while Octo is replying, draft and image kept", async () => {
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } = createComposer(TYPED_DRAFT);
    const options = createOptions({ imageFiles: [IMAGE], clearComposerAfterQueue, clearComposerIfUnchanged });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage(RESTORED_STASH, FROM_COMPOSER)).resolves.toBe(false);
    });

    expect(options.showStatus).toHaveBeenCalledWith(
      "Wait for the current reply before sending images.",
      "warning",
      4000,
    );
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(composer.draft).toBe(TYPED_DRAFT);
  });

  it.each(["queue", "steer"] as const)(
    "does not %s a restored stash without the image the person attached to it",
    async (intent) => {
      const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } = createComposer(TYPED_DRAFT);
      const options = createOptions({ imageFiles: [IMAGE], clearComposerAfterQueue, clearComposerIfUnchanged });
      const resultRef = await mount(options);

      await act(async () => {
        await expect(
          resultRef.current?.submitMessage(RESTORED_STASH, { ...FROM_COMPOSER, intent }),
        ).resolves.toBe(false);
      });

      expect(options.showStatus).toHaveBeenCalledWith(
        "Wait for the current reply before sending images.",
        "warning",
        4000,
      );
      expect(options.submitSendIntent).not.toHaveBeenCalled();
      expect(composer.draft).toBe(TYPED_DRAFT);
    },
  );

  it.each([
    ["a typed message", undefined, undefined],
    ["a restored stash", RESTORED_STASH, FROM_COMPOSER],
  ])("sends %s with its image while the machine is asleep, and starts it", async (_label, message, sendOptions) => {
    const options = createOptions({ imageFiles: [IMAGE], isAssistantTyping: false, runtimeReady: false });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage(message, sendOptions)).resolves.toBe(true);
    });

    expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [IMAGE] }));
    expect(options.requestRuntimeRecovery).toHaveBeenCalledTimes(1);
    expect(options.showStatus).not.toHaveBeenCalled();
  });

  it("starts no machine for an image that only people get", async () => {
    const options = createOptions({
      imageFiles: [IMAGE],
      isAssistantTyping: false,
      resolvePromptAgentTargets: vi.fn(() => NO_AGENT),
      runtimeReady: false,
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [IMAGE] }));
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
  });

  it("keeps the typed draft through the private invitation decision", async () => {
    const mention = queuedMentionComposer(" please check this  ");
    const options = createOptions({
      activeConversationEntry: { controllerId: "chat", visibility: "private" },
      inputEditorState: mention.editorState, inputValue: mention.message,
      imageFiles: [IMAGE], isAssistantTyping: false,
    });
    const result = await mount(options);
    await act(async () => { await result.current!.submitMessage(); });
    expect(options.openInvitePrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      composerDraft: mention.message, editorState: mention.editorState, imageFiles: [IMAGE],
    }));
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ["the tray's image for a restored stash", FROM_COMPOSER, [IMAGE]],
    ["no image for a programmatic send", undefined, []],
    ["a waiting message", { allowWhileBusy: true, onNotSent: vi.fn() }, []],
    ["a waiting edit", { allowWhileBusy: true, onNotSent: vi.fn(), onInviteSent: vi.fn() }, []],
  ] as const)(
    "asks about a person who is not in a private chat with %s",
    async (_label, sendOptions, carried) => {
      // The message waits for the invite prompt, which sends it afterwards
      // with the images it was given here.
      const mention = queuedMentionComposer();
      const workspaceMetadata = {
        artifactContext: { kind: "preview", previewId: "lisbon-1234" },
        artifactAwareness: { mode: "auto", open: [{ kind: "file", path: "places.md" }] },
      };
      const options = createOptions({
        composerArtifact: { kind: "file", path: "unrelated.md" },
        activeConversationEntry: {
          controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          visibility: "private",
        },
        imageFiles: [IMAGE],
        isAssistantTyping: false,
        listConversationParticipants: vi.fn(async () => [
          { userId: "user-1", role: "owner", addedBy: null, createdAt: "2026-12-04T00:00:00Z" },
        ]),
      });
      const resultRef = await mount(options);

      await act(async () => {
        await expect(
          resultRef.current?.submitMessage(
            { message: mention.message, editorState: mention.editorState, targetAgentHandles: ["octo"], metadata: workspaceMetadata, clientMessageId: "waited-1" },
            sendOptions,
          ),
        ).resolves.toBe(false);
      });

      expect(options.openInvitePrompt).toHaveBeenCalledTimes(1);
      const prompt = vi.mocked(options.openInvitePrompt).mock.calls[0][0];
      expect(prompt.missingUsers.map((user) => user.userId)).toEqual([QUEUED_MENTION_USER_ID]);
      expect(prompt.imageFiles).toEqual(carried);
      expect(prompt.composerDraft).toBe(sendOptions === FROM_COMPOSER ? mention.message : undefined);
      expect(prompt.workspaceMetadata).toEqual(workspaceMetadata);
      expect(prompt.clientMessageId).toBe("waited-1");
      expect(prompt.targetAgentHandles).toEqual(["octo"]);
      if (sendOptions && "onInviteSent" in sendOptions) expect(prompt.onInviteSent).toBe(sendOptions.onInviteSent);
      // A message in the queue is held as the question opens, so that it comes back only with Send now.
      if (sendOptions && "onNotSent" in sendOptions) {
        expect(prompt.onNotSent).toBe(sendOptions.onNotSent);
        expect(sendOptions.onNotSent).toHaveBeenCalledTimes("onInviteSent" in sendOptions ? 0 : 1);
      }
      expect(options.performSubmit).not.toHaveBeenCalled();
    },
  );
});

describe("useChatSubmitFlow sends made for the person", () => {
  const RETRY_PROMPT = "Check https://example.com/pricing again";
  const PRICING_PAGE = {
    id: "page-1",
    url: "https://example.com/pricing",
    host: "example.com",
    label: "Pricing",
    title: null,
    lastReferencedAt: 1,
    isActive: true,
  };

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function mount(options: HookOptions) {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    return resultRef;
  }

  describe("manual Send with two enabled agents", () => {
    function manualOptions(overrides: Partial<HookOptions> = {}, stickyMentionedAgent?: string) {
      return createOptions({
        activeProjectId: "project-1",
        activeConversationEntry: { controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", visibility: "private" },
        humanPeerContext: { resolved: true, hasHumanPeer: false },
        isAssistantTyping: false,
        inputValue: "what is the weather like?",
        resolvePromptAgentTargets: (prompt) => resolvePromptAgentSelection({
          prompt, assistantEnabled: true, extraAgentHandles: ["sage"], stickyMentionedAgent,
        }),
        routeManualMessage: vi.fn(async () => "sage"),
        recoverDraft: vi.fn(),
        ...overrides,
      });
    }

    async function startRouting(overrides: Partial<HookOptions> = {}) {
      let decide!: (handle: string | null) => void;
      const options = manualOptions({
        inputValue: "  hello  ",
        routeManualMessage: () => new Promise(resolve => { decide = resolve; }),
        ...overrides,
      });
      const result = await mount(options);
      let submitted!: Promise<boolean>;
      await act(async () => { submitted = result.current!.submitMessage(); });
      expect(decide).toBeTypeOf("function");
      return { options, result, decide, submitted };
    }

    it.each([true, false])(
      "shows the message through routing and dispatch under the same ID (accepted=%s)",
      async accepted => {
        let finish!: (accepted: boolean) => void;
        const { options, result, decide, submitted } = await startRouting({
          performSubmit: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; })),
        });
        const pending = result.current!.pendingUserMessage;
        expect(pending).toMatchObject({
          role: "user", authorId: options.currentUserId, content: "hello",
          metadata: { clientMessageId: expect.any(String) },
        });
        expect(options.clearComposerIfUnchanged).toHaveBeenCalledOnce();
        expect(options.performSubmit).not.toHaveBeenCalled();
        expect(options.appendMessages).not.toHaveBeenCalled();

        await act(async () => { decide("sage"); });
        expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          message: "hello", targetAgentHandles: ["sage"], clientMessageId: pending?.metadata?.clientMessageId,
        }));
        expect(result.current!.pendingUserMessage).toEqual(pending);
        await act(async () => {
          finish(accepted);
          await expect(submitted).resolves.toBe(accepted);
        });
        expect(result.current!.pendingUserMessage).toBeNull();
      },
    );

    it("removes the pending bubble when a stale decision returns the draft", async () => {
      const { options, result, decide, submitted } = await startRouting();
      expect(result.current!.pendingUserMessage?.content).toBe("hello");
      await act(async () => {
        decide(null);
        await expect(submitted).resolves.toBe(false);
      });
      expect(result.current!.pendingUserMessage).toBeNull();
      expect(options.recoverDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", {
        draft: options.inputValue, draftEditorState: null,
      });
      expect(options.performSubmit).not.toHaveBeenCalled();
    });

    it.each([
      { activeConversationId: "another-chat" },
      { activeProjectId: "another-project" },
      { currentUserId: "another-user" },
    ])("hides the pending words immediately when switching scope %j", async next => {
      const { options, result, decide, submitted } = await startRouting();
      expect(result.current!.pendingUserMessage?.content).toBe("hello");
      await act(async () => root.render(<Harness options={{ ...options, ...next }} resultRef={result} />));
      expect(result.current!.pendingUserMessage).toBeNull();
      await act(async () => {
        decide(null);
        await submitted;
      });
      expect(result.current!.pendingUserMessage).toBeNull();
    });

    it.each(["unchanged", "single_human", "resolved"] as const)(
      "pins a single recipient without rewriting the message after %s preflight",
      async status => {
        const options = manualOptions(status === "unchanged" ? {} : {
          resolveGroupParticipationBeforeSubmit: async ({ metadata }) => ({
            mode: "dispatch",
            metadata: {
              ...metadata,
              groupParticipationPreflight: { status },
              ...(status === "resolved" ? { groupParticipation: { reason: "single_human_conversation" } } : {}),
            },
          }),
        });
        const result = await mount(options);
        await act(async () => { await expect(result.current!.submitMessage()).resolves.toBe(true); });

        expect(options.routeManualMessage).toHaveBeenCalledExactlyOnceWith(options.inputValue, ["octo", "sage"]);
        expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          message: options.inputValue, targetAgentHandles: ["sage"],
        }));
      },
    );

    it("also chooses a recipient for a new private chat before it has a participant directory", async () => {
      const options = manualOptions({
        activeConversationEntry: { controllerId: null, visibility: "private" },
        humanPeerContext: { resolved: false, hasHumanPeer: false },
      });
      const result = await mount(options);
      await act(async () => { await result.current!.submitMessage(); });
      expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({ targetAgentHandles: ["sage"] }));
    });

    it("checks the selected agent's availability and queues only that agent", async () => {
      const options = manualOptions({ isAssistantTyping: true, inputValue: "what happened?" });
      const result = await mount(options);
      await act(async () => { await expect(result.current!.submitMessage()).resolves.toBe(false); });

      expect(options.targetsWaitForBusyAgents).toHaveBeenCalledWith(["sage"]);
      expect(options.enqueueServerSendQueueItem).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        message: options.inputValue, targetAgentHandles: ["sage"],
        metadata: expect.objectContaining({ agentSelection: expect.objectContaining({ active: ["sage"] }) }),
      }));
      expect(options.performSubmit).not.toHaveBeenCalled();
    });

    it.each(["fresh", "sticky", "busy", "unavailable", "human peer", "disabled"])(
      "routes manual Auto sends to exactly one enabled agent (%s)", async mode => {
        const options = manualOptions({
          inputValue: "Hello?", isAssistantTyping: mode === "busy",
          ...(mode === "human peer" ? { humanPeerContext: { resolved: true, hasHumanPeer: true } } : {}),
          ...(mode === "unavailable" ? { routeManualMessage: undefined } : {}),
        }, mode === "sticky" ? "sage" : mode === "disabled" ? "planner" : undefined);
        if (mode === "disabled") options.resolvePromptAgentTargets = prompt =>
          resolvePromptAgentSelection({ prompt, assistantEnabled: true, extraAgentHandles: ["sage"],
            configuredAgentHandles: ["planner"], stickyMentionedAgent: "planner" });
        const result = await mount(options);
        await act(async () => {
          await result.current!.submitMessage(undefined, { intent: "send", requireSingleRecipient: true });
        });
        if (mode === "busy") {
          expect(options.enqueueServerSendQueueItem).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ targetAgentHandles: ["sage"], message: "Hello?" }));
          expect(options.performSubmit).not.toHaveBeenCalled();
        } else if (mode === "fresh" || mode === "sticky") {
          expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ targetAgentHandles: ["sage"] }));
          expect(options.routeManualMessage).toHaveBeenCalledTimes(mode === "sticky" ? 0 : 1);
        } else {
          expect(options.performSubmit).not.toHaveBeenCalled();
          expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
          expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
          expect(options.recoverDraft).toHaveBeenCalledOnce();
        }
      });

    it("keeps both explicit recipients in the queue", async () => {
      const options = manualOptions({ isAssistantTyping: true, inputValue: "@octo and @sage review this" });
      const result = await mount(options);
      await act(async () => { await result.current!.submitMessage(); });

      expect(options.routeManualMessage).not.toHaveBeenCalled();
      expect(options.enqueueServerSendQueueItem).toHaveBeenCalledWith(expect.objectContaining({
        targetAgentHandles: ["octo", "sage"],
      }));
    });

    it("pins the sticky recipient through dispatch without a new decision", async () => {
      const options = manualOptions({ inputValue: "what happened?" }, "sage");
      const result = await mount(options);
      await act(async () => { await expect(result.current!.submitMessage()).resolves.toBe(true); });

      expect(options.routeManualMessage).not.toHaveBeenCalled();
      expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({ targetAgentHandles: ["sage"] }));
    });

    it("leaves a group turn to the controller without routing it to a single agent", async () => {
      const options = manualOptions({
        humanPeerContext: { resolved: true, hasHumanPeer: true },
        resolveGroupParticipationBeforeSubmit: async ({ metadata }) => ({
          mode: "controller_deferred",
          metadata: { ...metadata, groupParticipationPreflight: { status: "controller_deferred" } },
        }),
      });
      const result = await mount(options);
      await act(async () => { await expect(result.current!.submitMessage()).resolves.toBe(true); });

      expect(options.routeManualMessage).not.toHaveBeenCalled();
      const [sent] = vi.mocked(options.performSubmit).mock.calls[0];
      expect(sent.targetAgentHandles).toBeUndefined();
      expect(sent.metadata?.groupParticipationPreflight).toEqual({ status: "controller_deferred" });
    });

    it("restores the original draft if the recipient check becomes stale", async () => {
      const options = manualOptions({
        inputValue: "  what happened?  ", inputEditorState: "rich",
        routeManualMessage: vi.fn(async () => null),
      });
      const result = await mount(options);
      await act(async () => { await expect(result.current!.submitMessage()).resolves.toBe(false); });

      expect(options.routeManualMessage).toHaveBeenCalledOnce();
      expect(options.clearComposerIfUnchanged).toHaveBeenCalledOnce();
      expect(options.recoverDraft).toHaveBeenCalledExactlyOnceWith("conversation-local", {
        draft: options.inputValue, draftEditorState: options.inputEditorState,
      });
      expect(options.performSubmit).not.toHaveBeenCalled();
      expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
      expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    });
  });

  it("tells the caller when the send was queued behind a busy agent", async () => {
    // A queued message goes out later, so a "Try again" resend that was
    // queued must count as done even though the submit resolves false.
    const onQueued = vi.fn();
    const resultRef = await mount(createOptions());

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage(
          { message: RETRY_PROMPT, editorState: null },
          { onQueued },
        ),
      ).resolves.toBe(false);
    });

    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("does not call onQueued for a send that went out or was refused", async () => {
    const onQueued = vi.fn();
    const idle = await mount(createOptions({ isAssistantTyping: false }));
    await act(async () => {
      await expect(
        idle.current?.submitMessage({ message: RETRY_PROMPT, editorState: null }, { onQueued }),
      ).resolves.toBe(true);
    });

    const outOfCredits = await mount(
      createOptions({ isAssistantTyping: false, outOfCredits: true }),
    );
    await act(async () => {
      await expect(
        outOfCredits.current?.submitMessage(
          { message: RETRY_PROMPT, editorState: null },
          { onQueued },
        ),
      ).resolves.toBe(false);
    });

    expect(onQueued).not.toHaveBeenCalled();
  });

  it.each([
    [true, true],
    [false, false],
  ])("uses up an armed new browser page only when the send went out (sent=%s)", async (sent, consumed) => {
    // A failed attachment upload resolves false: the draft is back in the
    // composer and must still open the new page when it is sent again.
    const options = createOptions({
      isAssistantTyping: false,
      browserSessionOpen: true,
      pendingBrowserLaunchMode: "new_page",
      performSubmit: vi.fn(async () => sent),
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(sent);
    });

    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(options.clearPendingBrowserLaunchMode).toHaveBeenCalledTimes(consumed ? 1 : 0);
  });

  // Local drive, Oct 29: a chat turn was sent with "Use the existing … page
  // in the current shared browser session", naming another chat's page.
  it("sends a typed message in the person's own words, with nothing naming the open browser page", async () => {
    const options = createOptions({
      isAssistantTyping: false,
      browserSessionOpen: true,
      preferredBrowserPage: PRICING_PAGE,
    });
    const resultRef = await mount(options);

    await act(async () => {
      await resultRef.current?.submitMessage({ message: RETRY_PROMPT, editorState: null });
    });

    const payload = vi.mocked(options.performSubmit).mock.calls[0]?.[0];
    expect(payload?.message).toBe(RETRY_PROMPT);
    expect(payload?.message).not.toContain("Pricing");
    expect(payload?.metadata ?? {}).not.toHaveProperty("browserPageId");
    expect(payload?.automatic).toBe(false);
  });

  it("leaves the composer, the typing state and the browser alone for an automatic send", async () => {
    // A countdown can fire while the person writes their next message, reads
    // further up, or uses the browser for something else.
    const options = createOptions({
      isAssistantTyping: false,
      browserSessionOpen: true,
      hasHiddenBrowserSession: true,
      preferredBrowserPage: PRICING_PAGE,
      pendingBrowserLaunchMode: "new_page",
      sharedBrowserActive: true,
      sharedBrowserRuntimeId: "runtime-shared",
      localTypingStateRef: { current: { isTyping: true, lastSentAt: 0 } },
      pendingTypingBroadcastRef: {
        current: { conversationLocalId: "conversation-local", controllerId: null, at: 1 },
      },
    });
    const resultRef = await mount(options);

    await act(async () => {
      await expect(
        resultRef.current?.submitMessage(
          { message: RETRY_PROMPT, editorState: null, metadata: { retryOfMessageId: "failure-1" } },
          { automatic: true },
        ),
      ).resolves.toBe(true);
    });

    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(options.performSubmit).mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      message: RETRY_PROMPT,
      composerMessage: RETRY_PROMPT,
      imageFiles: [],
      runtimeOverride: null,
      automatic: true,
    });
    expect(payload?.metadata).toMatchObject({ retryOfMessageId: "failure-1" });
    expect(payload?.metadata).not.toHaveProperty("browserTransport");
    // The armed "new page" launch is still the person's to use.
    expect(options.clearPendingBrowserLaunchMode).not.toHaveBeenCalled();
    expect(options.broadcastTyping).not.toHaveBeenCalled();
    expect(options.localTypingStateRef.current.isTyping).toBe(true);
    expect(options.pendingTypingBroadcastRef.current).not.toBeNull();
    expect(options.focusInput).not.toHaveBeenCalled();
    expect(options.scrollToBottom).not.toHaveBeenCalled();
  });

  it("does not take focus or clear the composer when an automatic send is queued", async () => {
    const { composer, clearComposerAfterQueue, clearComposerIfUnchanged } =
      createComposer(RETRY_PROMPT);
    const onQueued = vi.fn();
    const options = createOptions({ clearComposerAfterQueue, clearComposerIfUnchanged });
    const resultRef = await mount(options);

    await act(async () => {
      await resultRef.current?.submitMessage(
        { message: RETRY_PROMPT, editorState: null },
        { automatic: true, onQueued },
      );
    });

    expect(options.enqueueServerSendQueueItem).toHaveBeenCalledTimes(1);
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(composer.draft).toBe(RETRY_PROMPT);
    expect(options.focusInput).not.toHaveBeenCalled();
  });

  it("an Ask Octo send that would only be recorded (no Octo turn) is not sent at all", async () => {
    const options = createOptions({
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
        mode: "record_only" as const,
        metadata: metadata ?? null,
      })),
    });
    const resultRef = await mount(options);
    let sent: boolean | undefined;
    await act(async () => {
      sent = await resultRef.current?.submitMessage(
        { message: "Is size 10 in stock? · via Running shoes", editorState: null, metadata: { siteIntent: { askId: "a" } }, targetAgentHandles: ["octo"] },
        { automatic: true, requireAgentTurn: true, onQueued: vi.fn() },
      );
    });
    expect(sent).toBe(false);
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.onRecordMessage).not.toHaveBeenCalled();
  });

  // Enter in an empty composer sent the last reply's first suggestion, which
  // Studio never showed: the metro reply's "Try the route again in a fresh
  // browser session." would have gone out in the person's name. An empty
  // composer sends nothing, whatever the last reply carries.
  it("Enter in an empty composer after a reply sends nothing", async () => {
    const options = createOptions({
      inputValue: "",
      isAssistantTyping: false,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
      activeConversationMessages: [
        { id: "ask", role: "user", content: "Please keep going and find the metro route.", timestamp: 1 },
        {
          id: "reply",
          role: "assistant",
          content: "Instafy's browser stopped this step to keep it safe, so it wasn't done. Send a message to try again.",
          timestamp: 2,
          metadata: {
            source: "agent",
            ui: { suggestedReplies: ["Try the route again in a fresh browser session."], suggestedRepliesMode: "send" },
          },
        },
      ],
    });
    const resultRef = await mount(options);
    let sent: boolean | undefined;
    await act(async () => {
      sent = await resultRef.current?.submitMessage(undefined, { intent: "send" });
    });
    expect(sent).toBe(false);
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.submitSendIntent).not.toHaveBeenCalled();
    expect(options.onRecordMessage).not.toHaveBeenCalled();
    expect(options.focusInput).toHaveBeenCalled();
  });
});
