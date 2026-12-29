/** @vitest-environment jsdom */

import { act, useRef, useState, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedPromptAgentSelection } from "../../../../conversations/assistantMentions";
import { clearManualStop, markManualStop } from "../../../../runtime/idlePauseRegistry";
import { useAmbientCredentialGatePresentation } from "../useAmbientCredentialGatePresentation";
import { useChatSubmitDispatch } from "../useChatSubmitDispatch";
import { useChatSubmitFlow } from "../useChatSubmitFlow";
import { preferredReviewers } from "../reviewerPreference";
import { queuedMentionComposer } from "./fixtures/queuedMentionComposer";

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

function createOptions(
  overrides: Partial<HookOptions> = {},
): HookOptions {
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
    credentialsReady: false,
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
    isAssistantTyping: true,
    inputEditorState: null,
    inputValue: "Taylor, should we choose option A?",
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
    outOfCredits: true,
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
      mode: "record_only" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipation: {
          decision: "silent",
          domain: "human_directed",
          reason: "directed_to_human",
          confidence: 99,
          participantCount: 2,
          policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
        },
        groupParticipationPreflight: { status: "resolved" },
      },
    })),
    resolvePromptAgentTargets: vi.fn(() => OCTO_SELECTION),
    runtimeControllerEnabled: true,
    runtimeReady: false,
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

describe("useChatSubmitFlow group participation ordering", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    localStorage.clear();
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("submits a silent ambient turn without AI gates, runtime recovery, or busy queueing", async () => {
    const options = createOptions();
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(options.resolveGroupParticipationBeforeSubmit).toHaveBeenCalledTimes(1);
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.onMaybeAutoTitleConversation).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          groupParticipation: expect.objectContaining({ decision: "silent" }),
        }),
      }),
    );
  });

  it("forwards the human peer context to the participation preflight", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "dispatch" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipationPreflight: { status: "single_human" },
      },
    }));
    const options = createOptions({
      credentialsReady: true,
      humanPeerContext: { hasHumanPeer: false, resolved: true },
      isAssistantTyping: false,
      outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: true,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(resolveParticipation).toHaveBeenCalledWith(
      expect.objectContaining({
        humanPeerContext: { hasHumanPeer: false, resolved: true },
      }),
    );
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          groupParticipationPreflight: { status: "single_human" },
        }),
      }),
    );
  });

  it.each([
    ["single_human_conversation", 1, true],
    ["open_technical_question", 2, false],
  ] as const)("uses the controller’s %s decision while the local directory loads", async (reason, count, solo) => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "dispatch" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipation: {
          decision: "respond",
          domain: "technical",
          reason,
          confidence: 99,
          participantCount: count,
          policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
        },
        groupParticipationPreflight: { status: "resolved" },
      },
    }));
    const options = createOptions({
      humanPeerContext: { hasHumanPeer: false, resolved: false },
      credentialsReady: true,
      isAssistantTyping: false,
      outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: true,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage(undefined, { intent: "send", pluginSetupCatalog: ["example"] })).resolves.toBe(true);
    });

    expect(resolveParticipation).toHaveBeenCalledTimes(1);
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(options.performSubmit).mock.calls[0]![0];
    expect(sent.metadata?.pluginSetupCatalog).toEqual(solo ? ["example"] : undefined);
  });

  it("gates a credentialless responding decision before probing or recovering a runtime", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "dispatch" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipation: {
          decision: "respond",
          domain: "technical",
          reason: "open_technical_question",
          confidence: 99,
          participantCount: 2,
          policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
        },
        groupParticipationPreflight: { status: "resolved" },
      },
    }));
    const options = createOptions({
      activeProjectId: "project-1",
      credentialsReady: false,
      personalBrowserAi: vi.fn(() => ({ connected: true })),
      fetchRuntimeStatus: vi.fn(async () => ({
        preferredRuntimeId: null,
        runtimes: [],
      })),
      isAssistantTyping: false,
      outOfCredits: true,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: false,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    const onNeedsAi = vi.fn();
    await act(async () => {
      await expect(resultRef.current?.submitMessage(undefined, { onNeedsAi })).resolves.toBe(false);
    });

    expect(resolveParticipation).toHaveBeenCalledTimes(1);
    expect(options.personalBrowserAi).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).toHaveBeenCalledTimes(1);
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    expect(onNeedsAi).toHaveBeenCalledTimes(1);
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.fetchRuntimeStatus).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("reveals AI gates for an out-of-credits responding decision before opening credits", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "dispatch" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipation: {
          decision: "respond",
          domain: "technical",
          reason: "open_technical_question",
          confidence: 99,
          participantCount: 2,
          policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
        },
        groupParticipationPreflight: { status: "resolved" },
      },
    }));
    const options = createOptions({
      activeProjectId: "project-1",
      credentialsReady: true,
      isAssistantTyping: false,
      outOfCredits: true,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: false,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
    });

    expect(resolveParticipation).toHaveBeenCalledTimes(1);
    expect(options.revealAiGatesForCurrentDraft).toHaveBeenCalledTimes(1);
    expect(options.openPanelTab).toHaveBeenCalledWith("credits", { activate: true });
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    expect(options.fetchRuntimeStatus).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  // Asking an agent whether to join in is free until it speaks, so a message for
  // teammates goes out whatever the sender's AI (docs/Group-Conversation-Participation.md).
  it.each([
    { sender: "without an AI connection", ai: { credentialsReady: false, outOfCredits: false } },
    { sender: "out of credits", ai: { credentialsReady: true, outOfCredits: true } },
  ])("sends a message for teammates from someone $sender, starting no machine", async ({ ai }) => {
    const options = createOptions({
      ...ai,
      activeProjectId: "project-1",
      isAssistantTyping: false,
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
        mode: "dispatch" as const,
        metadata: {
          ...(metadata ?? {}),
          groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
        },
      })),
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));

    const onNeedsAi = vi.fn();
    await act(async () => {
      await expect(resultRef.current?.submitMessage(undefined, { onNeedsAi })).resolves.toBe(true);
    });

    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(onNeedsAi).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.revealAiGatesForCurrentDraft).not.toHaveBeenCalled();
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
  });

  // The sender's agent has work in the chat, but its teammates read the message
  // now: the controller asks the agent once it is free. "Steer" is what Enter
  // does then, which carries words to that agent only.
  it.each([
    { what: "words", imageFiles: [], options: undefined },
    { what: "an image", imageFiles: [new File(["photo"], "photo.jpg", { type: "image/jpeg" })], options: undefined },
    {
      what: "an image, with Enter set to Steer",
      imageFiles: [new File(["photo"], "photo.jpg", { type: "image/jpeg" })],
      options: { intent: "steer" as const, expectedActiveJobId: "job-1" },
    },
  ])("sends teammates $what while an agent works", async ({ imageFiles, options: submitOptions }) => {
    const options = createOptions({
      activeProjectId: "project-1",
      credentialsReady: true,
      imageFiles,
      outOfCredits: false,
      runtimeReady: true,
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
        mode: "dispatch" as const,
        metadata: {
          ...(metadata ?? {}),
          groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
        },
      })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));

    await act(async () => {
      await expect(resultRef.current?.submitMessage(undefined, submitOptions)).resolves.toBe(true);
    });

    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ expectedLaneIdle: true, imageFiles }),
    );
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.submitSendIntent).not.toHaveBeenCalled();
    expect(options.showStatus).not.toHaveBeenCalled();
  });

  it("keeps a message for teammates behind one that is still being sent", async () => {
    const options = createOptions({
      credentialsReady: true,
      outOfCredits: false,
      runtimeReady: true,
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({
        mode: "dispatch" as const,
        metadata: {
          ...(metadata ?? {}),
          groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
        },
      })),
      sendingAttachment: true,
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
    });

    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).toHaveBeenCalledTimes(1);
  });

  it.each([
    { chat: "original", imageFiles: [] },
    { chat: null, imageFiles: [new File(["photo"], "photo.jpg", { type: "image/jpeg" })] },
  ])("shows a first send in chat $chat through the runtime check and controller request", async ({ chat, imageFiles }) => {
    let finishCheck!: () => void;
    let finishSend!: () => void;
    const options = createOptions({
      activeProjectId: "space",
      imageFiles,
      isAssistantTyping: false,
      runtimeReady: true,
      credentialsReady: true,
      outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: async ({ metadata }) => ({ mode: "dispatch", metadata }),
      fetchRuntimeStatus: () => new Promise(resolve => { finishCheck = () => resolve(null); }),
      performSubmit: () => new Promise(resolve => { finishSend = () => resolve(true); }),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    const render = (id: string | null) => act(async () => root.render(
      <Harness options={{ ...options, activeConversationId: id, activeConversationEntry: id ? options.activeConversationEntry : null }} resultRef={resultRef} />,
    ));
    await render(chat);
    let submit: Promise<boolean> | undefined;
    await act(async () => { submit = resultRef.current?.submitMessage(); });
    expect(resultRef.current?.sendingMessage).toBe(true);
    // Neither the words nor the images wait for the machine check.
    expect(Boolean(finishSend)).toBe(true);
    await render("other");
    expect(resultRef.current?.sendingMessage).toBe(false);
    await render(chat);
    await act(async () => finishCheck());
    expect(resultRef.current?.sendingMessage).toBe(true);
    await act(async () => { finishSend(); await submit; });
    expect(resultRef.current?.sendingMessage).toBe(false);
  });

  it.each(["active", "stopped", "switched", "unmounted"])("handles a late offline result after a text send (%s)", async state => {
    let reportOffline!: () => void;
    const options = createOptions({
      activeProjectId: "space", isAssistantTyping: false, runtimeReady: true,
      credentialsReady: true, outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: async ({ metadata }) => ({ mode: "dispatch", metadata }),
      fetchRuntimeStatus: () => new Promise(resolve => {
        reportOffline = () => resolve({ preferredRuntimeId: null, runtimes: [] });
      }),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current!.submitMessage(); });
    expect(options.performSubmit).toHaveBeenCalledOnce();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    if (state === "switched") {
      await act(async () => root.render(<Harness options={{ ...options, activeProjectId: "other" }} resultRef={resultRef} />));
    }
    if (state === "unmounted") await act(async () => root.render(null));
    if (state === "stopped") markManualStop("space");
    try {
      await act(async () => reportOffline());
      expect(options.requestRuntimeRecovery).toHaveBeenCalledTimes(state === "active" ? 1 : 0);
      expect(options.performSubmit).toHaveBeenCalledOnce();
    } finally {
      clearManualStop("space");
    }
  });

  it("carries a scroll away during the runtime check through to dispatch", async () => {
    const shouldAutoScrollRef = { current: true };
    const options = createOptions({
      activeProjectId: "space", isAssistantTyping: false, runtimeReady: true,
      credentialsReady: true, outOfCredits: false, shouldAutoScrollRef,
      resolveGroupParticipationBeforeSubmit: async ({ metadata }) => ({ mode: "dispatch", metadata }),
      fetchRuntimeStatus: async () => {
        shouldAutoScrollRef.current = false;
        return null;
      },
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current!.submitMessage(); });
    expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({ preserveReadingPosition: true }));
  });

  it.each(["dispatch", "record_only"] as const)("releases the editor before participation resolves (%s)", async mode => {
    let finish!: () => void;
    const options = createOptions({
      isAssistantTyping: false, credentialsReady: true, outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: ({ metadata }) => new Promise(resolve => {
        finish = () => resolve({ mode, metadata });
      }),
    });
    const latestInputValueRef = { current: options.inputValue };
    const clearInputEditor = vi.fn();
    const onSubmit = vi.fn(async () => {});
    let flow!: HookResult;
    function Composer() {
      const dispatch = useChatSubmitDispatch({
        ...options, latestInputValueRef, clearInputEditor, onSubmit, onInputChange: vi.fn(), clearDraft: vi.fn(), recoverDraft: vi.fn(),
        mentionableAgentHandles: [], removeSentImageAttachments: vi.fn(),
        setSendingAttachment: vi.fn(), isChatInputFocused: () => true,
      });
      flow = useChatSubmitFlow({ ...options, ...dispatch });
      return null;
    }
    await act(async () => root.render(<Composer />));
    let send!: Promise<boolean>;
    act(() => { send = flow.submitMessage(); });
    expect(latestInputValueRef.current).toBe("");
    expect(options.focusInput).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    // Even identical text can be a new draft.
    latestInputValueRef.current = options.inputValue;
    options.localTypingStateRef.current.isTyping = true;
    await act(async () => { finish(); await expect(send).resolves.toBe(true); });
    expect(onSubmit).toHaveBeenCalledWith(options.activeConversationId, options.inputValue, expect.objectContaining({
      onDispatchFailed: expect.any(Function),
    }));
    expect(clearInputEditor).toHaveBeenCalledOnce();
    expect(options.focusInput).toHaveBeenCalledOnce();
    expect(latestInputValueRef.current).toBe(options.inputValue);
    expect(options.localTypingStateRef.current.isTyping).toBe(true);
  });

  // Someone with no AI wrote "hi", Enter, "how are you": the box still held "hi"
  // while the check ran, and then read "hihow are you".
  describe("a message for teammates leaves the box at Enter", () => {
    const senders = [
      { sender: "someone without an AI connection", busy: false, credentialsReady: false, outOfCredits: false },
      { sender: "someone out of credits", busy: false, credentialsReady: true, outOfCredits: true },
      { sender: "someone writing while an agent works", busy: true, credentialsReady: true, outOfCredits: false },
      { sender: "someone without AI while an agent works", busy: true, credentialsReady: false, outOfCredits: false },
    ];

    /** A box that renders its draft as ChatPanel does, with the gate that goes by it. */
    async function write(
      { busy, credentialsReady, outOfCredits }: (typeof senders)[number],
      reason: "skill_mode_ambient" | "explicit_octo" = "skill_mode_ambient",
      overrides: Partial<HookOptions> = {},
      { onSubmit = vi.fn(async () => {}), ...sendOptions }: Parameters<HookResult["submitMessage"]>[1] & {
        onSubmit?: () => Promise<void>;
      } = {},
    ) {
      let finish!: (mode?: "dispatch" | "record_only") => void;
      let flow!: HookResult;
      let setBox!: (update: (box: { draft: string; next?: string }) => { draft: string; next?: string }) => void;
      const seen = { box: { draft: "hi" } as { draft: string; next?: string }, gate: false };
      const pin = vi.fn();
      const showStatus = vi.fn();
      const openPanelTab = vi.fn();
      function Composer() {
        const [box, update] = useState(seen.box);
        setBox = update;
        const latestInputValueRef = useRef(box.draft);
        latestInputValueRef.current = box.draft;
        const gate = useAmbientCredentialGatePresentation({
          activeConversationId: "conversation-local", inputValue: box.draft, pinCredentialGateToBottom: pin, pressNeedsAi: false,
          credentialGateState: "missing", credentialGateStateForBubble: "missing",
          inputCanRunAmbientParticipationPreflight: box.draft.trim() !== "",
        });
        Object.assign(seen, { box, gate: box.draft.trim() !== "" && gate.credentialGateStateForBubble !== null });
        const options = createOptions({
          isAssistantTyping: busy, credentialsReady, outOfCredits, showStatus, openPanelTab,
          inputValue: box.draft,
          draftMayBeForTeammates: gate.deferAiGatesForAmbientParticipation,
          revealAiGatesForCurrentDraft: gate.revealAiGatesForCurrentDraft,
          showCredentialsGate: gate.showCredentialsGate,
          resolveGroupParticipationBeforeSubmit: ({ metadata }) => new Promise(resolve => {
            finish = (mode = "dispatch") =>
              resolve({ mode, metadata: { ...metadata, groupParticipation: { decision: "respond", reason } } });
          }),
          recoverDraft: (_chat, { draft }) => update(now => now.draft.trim() ? { ...now, next: draft } : { draft }),
          ...overrides,
        });
        flow = useChatSubmitFlow({ ...options, ...useChatSubmitDispatch({
          ...options, latestInputValueRef, clearInputEditor: vi.fn(), clearDraft: vi.fn(), recoverDraft: vi.fn(), onSubmit,
          onInputChange: (_chat, draft) => update(now => ({ ...now, draft })),
          mentionableAgentHandles: [], removeSentImageAttachments: vi.fn(),
          setSendingAttachment: vi.fn(), isChatInputFocused: () => true,
        }) });
        return null;
      }
      const render = (next: Partial<HookOptions> = {}) => act(async () => {
        Object.assign(overrides, next);
        root.render(<Composer />);
      });
      await render();
      let send!: Promise<boolean>;
      await act(async () => { send = flow.submitMessage(undefined, sendOptions); });
      return {
        render, finish: (mode?: "record_only") => act(async () => finish(mode)),
        seen, pin, onSubmit, showStatus, openPanelTab, flow: () => flow,
        type: (text: string) => act(async () => setBox(box => ({ ...box, draft: box.draft + text }))),
        settle: () => act(async () => { finish(); await send; }),
      };
    }

    it.each(senders)("for $sender", async (sender) => {
      const { seen, flow, onSubmit, showStatus, type, settle } = await write(sender);
      expect(seen.box.draft).toBe("");
      // The chat says "Sending…", or the box does while an agent works.
      expect([flow().sendingMessage, flow().sendingIntent]).toEqual(sender.busy ? [false, "send"] : [true, undefined]);
      await type("how are you");
      await settle();
      expect(onSubmit).toHaveBeenCalledWith("conversation-local", "hi", expect.anything());
      expect(seen).toEqual({ box: { draft: "how are you" }, gate: false });
      expect(showStatus).not.toHaveBeenCalled();
    });

    it("comes back with the AI gate when the check finds it is for an agent, and stays put from then on", async () => {
      const { seen, pin, flow, onSubmit, settle } = await write(senders[0]!, "explicit_octo");
      expect(seen.box.draft).toBe("");
      await settle();
      expect(seen).toEqual({ box: { draft: "hi" }, gate: true });
      expect(pin).toHaveBeenCalledOnce();
      // Enter once more: the gate and the words it speaks of stay.
      let again!: Promise<boolean>;
      await act(async () => { again = flow().submitMessage(); });
      expect(seen).toEqual({ box: { draft: "hi" }, gate: true });
      await settle();
      await again;
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("comes back before the credits tab opens", async () => {
      const { seen, openPanelTab, settle } = await write(senders[1]!, "explicit_octo");
      await settle();
      expect(seen.box.draft).toBe("hi");
      expect(openPanelTab).toHaveBeenCalledWith("credits", { activate: true });
    });

    it("waits beside a draft begun meanwhile when it needs an AI, and says so", async () => {
      const { seen, onSubmit, showStatus, type, settle } = await write(senders[0]!, "explicit_octo");
      await type("how are you");
      await settle();
      expect(seen).toEqual({ box: { draft: "how are you", next: "hi" }, gate: false });
      expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("needs AI"), "warning", expect.any(Number));
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it.each([
      { left: "the chat for Files", go: "close" as const, comesBack: 1 },
      { left: "the space", go: { activeProjectId: "another" }, comesBack: 1 },
      { left: "the account", go: { currentUserId: "someone else" }, comesBack: 0 },
    ])("goes back to its chat when the person left $left meanwhile ($comesBack)", async ({ go, comesBack }) => {
      const recoverDraft = vi.fn();
      const { render, settle, showStatus } = await write(senders[0]!, "explicit_octo", { recoverDraft });
      if (go === "close") await act(async () => root.render(null));
      else await render(go);
      await settle();
      expect(recoverDraft.mock.calls).toEqual(
        Array(comesBack).fill(["conversation-local", { draft: "hi", draftEditorState: null }]),
      );
      expect(showStatus).toHaveBeenCalledTimes(comesBack);
    });

    // Each chat has its queue on this device. The words went out in whichever chat was open.
    it.each([
      { from: "its own chat", go: {} },
      { from: "another chat", go: { activeConversationId: "another" } },
      { from: "a closed panel", go: "close" as const },
    ])("waits in its own chat when the server's queue fails, with the person in $from by then", async ({ go }) => {
      const recoverDraft = vi.fn(), waitsInItsChat = vi.fn(), waitsInTheOpenChat = vi.fn();
      const { render, settle } = await write(senders[2]!, "explicit_octo", {
        recoverDraft, enqueueChatSendQueueItem: waitsInItsChat, enqueueServerSendQueueItem: vi.fn(async () => false), runtimeReady: true,
      });
      if (go === "close") await act(async () => root.render(null));
      else await render({ ...go, enqueueChatSendQueueItem: waitsInTheOpenChat });
      await settle();
      expect(waitsInItsChat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "hi" }));
      expect(waitsInTheOpenChat).not.toHaveBeenCalled();
      expect(recoverDraft).not.toHaveBeenCalled();
    });

    it("stops saying that it goes to the running reply once it turns out to be for people", async () => {
      let sent!: () => void;
      const { seen, flow, finish } = await write(senders[3]!, "skill_mode_ambient", {}, {
        intent: "steer", expectedActiveJobId: "job", onSubmit: () => new Promise(resolve => { sent = resolve; }),
      });
      expect(seen.box.draft).toBe("");
      expect(flow().sendingIntent).toBe("steer");
      await finish("record_only");
      expect(flow().sendingIntent).toBe("send");
      await act(async () => sent());
      expect(flow().sendingIntent).toBeUndefined();
    });

    it.each([
      { chat: "a chat of the whole space", visibility: "public" as const, box: "" },
      { chat: "a private chat, which can ask to invite them", visibility: "private" as const, box: "hi" },
    ])("with a teammate picked in it, in $chat", async ({ visibility, box }) => {
      const { seen, settle } = await write(senders[0]!, "skill_mode_ambient", {
        activeConversationEntry: { controllerId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", visibility },
        inputEditorState: queuedMentionComposer().editorState,
      });
      expect(seen.box.draft).toBe(box);
      await settle();
    });
  });

  it("coalesces repeated sends while ambient participation is resolving", async () => {
    let resolveParticipation:
      | ((value: Awaited<ReturnType<HookOptions["resolveGroupParticipationBeforeSubmit"]>>) => void)
      | null = null;
    const participationPromise = new Promise<
      Awaited<ReturnType<HookOptions["resolveGroupParticipationBeforeSubmit"]>>
    >((resolve) => {
      resolveParticipation = resolve;
    });
    const resolveGroupParticipationBeforeSubmit = vi.fn(() => participationPromise);
    const options = createOptions({ resolveGroupParticipationBeforeSubmit });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    let firstSubmit: Promise<boolean> | undefined;
    await act(async () => {
      firstSubmit = resultRef.current?.submitMessage();
      await expect(resultRef.current?.submitMessage()).resolves.toBe(false);
    });

    expect(resultRef.current?.submissionPending).toBe(true);
    expect(resultRef.current?.sendingMessage).toBe(false); // Another turn is already running.
    expect(resolveGroupParticipationBeforeSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveParticipation?.({
        mode: "record_only",
        metadata: {
          groupParticipation: {
            decision: "silent",
            domain: "human_directed",
            reason: "directed_to_human",
            confidence: 99,
            participantCount: 2,
            policySkillPath: ".agents/skills/instafy-group-participation/SKILL.md",
          },
          groupParticipationPreflight: { status: "resolved" },
        },
      });
      await expect(firstSubmit).resolves.toBe(true);
    });

    expect(resultRef.current?.submissionPending).toBe(false);
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
  });

  it("leaves a controller-deferred turn to the controller while Octo works", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "controller_deferred" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipationPreflight: { status: "controller_deferred" },
      },
    }));
    const options = createOptions({
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    // Refused as busy, it still waits in the send queue: the controller puts it there.
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedLaneIdle: true,
        metadata: expect.objectContaining({
          groupParticipationPreflight: { status: "controller_deferred" },
        }),
      }),
    );
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.openPanelTab).not.toHaveBeenCalled();
  });

  it("dispatches a generic controller-deferred turn when no run is active", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "controller_deferred" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipationPreflight: { status: "controller_deferred" },
      },
    }));
    const options = createOptions({
      isAssistantTyping: false,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          groupParticipationPreflight: { status: "controller_deferred" },
        }),
      }),
    );
  });

  it("dispatches authoritative coverage immediately despite an active Octo run", async () => {
    const resolveParticipation = vi.fn(async ({ metadata }) => ({
      mode: "controller_coverage" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipation: {
          decision: "silent",
          domain: "arithmetic",
          reason: "incorrect_arithmetic_follow_up_covered_by_active_octo",
          coveredRunId: "run-1",
          coveredJobId: "job-1",
          coverage: "await_active_octo",
        },
        groupParticipationPreflight: { status: "controller_coverage" },
      },
    }));
    const options = createOptions({
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          groupParticipation: expect.objectContaining({
            coverage: "await_active_octo",
          }),
          groupParticipationPreflight: { status: "controller_coverage" },
        }),
      }),
    );
  });

  function readyPersonalBrowser(overrides: Partial<HookOptions> = {}) {
    const resolveParticipation = vi.fn(async ({ metadata, hasBrowserTask }) => ({
      mode: "unchanged" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipationPreflight: {
          status: hasBrowserTask ? "bypassed" : "resolved",
        },
      },
    }));
    const runtimeOverride = {
      runtimeId: "desktop-runtime",
      runtimeDisplayName: "This Mac",
      preferRuntime: true,
    };
    return createOptions({
      activeProjectId: "project-1",
      credentialsReady: true,
      fetchRuntimeStatus: vi.fn(async () => ({
        preferredRuntimeId: "desktop-runtime",
        runtimes: [
          {
            runtimeId: "desktop-runtime",
            status: "ready",
            provider: "desktop",
            idleTtlSeconds: 3600,
            isLocal: true,
            isPreferred: true,
            health: "online" as const,
          },
        ],
      })),
      inputValue: "click the blue button",
      isAssistantTyping: false,
      outOfCredits: false,
      personalBrowserActive: true,
      personalBrowserAgentControlEnabled: true,
      personalBrowserAgentPhase: "ready",
      personalBrowserAgentSurfaceReady: true,
      personalBrowserRuntimeOverride: runtimeOverride,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: true,
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
      ...overrides,
    });
  }

  it("keeps a managed recipient’s draft and offers an AI choice before contacting a ready device", async () => {
    const block = {
      message: "Choose a personal AI connection for Sky to use this device.",
      action: { actionLabel: "Choose AI", onAction: vi.fn() },
    };
    const options = readyPersonalBrowser({
      inputValue: "@sky press the blue button",
      resolvePromptAgentTargets: () => ({
        ...OCTO_SELECTION, explicitMentionedHandles: ["sky"], mentionedHandles: ["sky"],
        targetHandles: ["sky"], usesDefaultAssistantOnly: false,
      }),
      personalBrowserAi: vi.fn(() => ({ block })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(false); });

    expect(options.personalBrowserAi).toHaveBeenCalledWith(["sky"]);
    expect(options.showStatus).toHaveBeenCalledWith(block.message, "warning", expect.any(Number), block.action);
    expect(block.action.onAction).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    expect(options.clearComposerAfterQueue).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.fetchRuntimeStatus).not.toHaveBeenCalled();
    expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
    expect(options.enqueueServerSendQueueItem).not.toHaveBeenCalled();
    expect(options.enqueueChatSendQueueItem).not.toHaveBeenCalled();
    expect(options.submitSendIntent).not.toHaveBeenCalled();
    expect(options.onRecordMessage).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("uses Octo’s pinned connection on this device without an account default", async () => {
    const options = readyPersonalBrowser({
      credentialsReady: false,
      personalBrowserAi: vi.fn(() => ({ connected: true })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(true); });

    expect(options.personalBrowserAi).toHaveBeenCalledWith(["octo"]);
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({
      runtimeOverride: options.personalBrowserRuntimeOverride,
      metadata: expect.objectContaining({ browserTransport: "desktop-personal" }),
    }));
  });

  it("uses the saved recipient's own AI when restoring a draft bound to this personal browser", async () => {
    const options = readyPersonalBrowser({
      credentialsReady: false,
      personalBrowserAi: vi.fn(() => ({ connected: true })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const draft = {
      message: "press the blue button", editorState: null, targetAgentHandles: ["writer"],
      runtimeOverride: options.personalBrowserRuntimeOverride,
    };
    await act(async () => { expect(await resultRef.current!.submitMessage(draft, { fromComposer: true })).toBe(true); });
    expect(options.personalBrowserAi).toHaveBeenCalledWith(["writer"]);
    expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({
      targetAgentHandles: ["writer"],
      runtimeOverride: options.personalBrowserRuntimeOverride,
      metadata: expect.objectContaining({ browserTransport: "desktop-personal" }),
    }));
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
  });

  it("blocks a restored device draft edited to address an incompatible engine before any runtime work", async () => {
    const message = "Local can’t use this browser.";
    const options = readyPersonalBrowser({
      resolvePromptAgentTargets: () => ({
        ...OCTO_SELECTION, explicitMentionedHandles: ["local"], mentionedHandles: ["local"], targetHandles: ["local"],
      }),
      personalBrowserAi: vi.fn(() => ({ block: { message } })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const draft = {
      message: "@local press the blue button", editorState: null, targetAgentHandles: ["writer"],
      runtimeOverride: options.personalBrowserRuntimeOverride,
    };
    await act(async () => { expect(await resultRef.current!.submitMessage(draft, { fromComposer: true })).toBe(false); });
    expect(options.personalBrowserAi).toHaveBeenCalledWith(["local"]);
    expect(options.showStatus).toHaveBeenCalledWith(message, "warning", expect.any(Number), undefined);
    expect(options.fetchRuntimeStatus).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("keeps the normal account gate on a restored chat draft even with a personal browser open", async () => {
    const options = readyPersonalBrowser({
      credentialsReady: false,
      personalBrowserAi: vi.fn(() => ({ connected: true })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const draft = { message: "edit my README", editorState: null, targetAgentHandles: ["writer"] };
    await act(async () => { expect(await resultRef.current!.submitMessage(draft, { fromComposer: true })).toBe(false); });
    expect(options.personalBrowserAi).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).toHaveBeenCalledOnce();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("bypasses arbitration and preserves Personal Browser routing", async () => {
    const options = readyPersonalBrowser();
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(options.resolveGroupParticipationBeforeSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ hasBrowserTask: true }),
    );
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeOverride: options.personalBrowserRuntimeOverride,
        metadata: expect.objectContaining({
          browserTransport: "desktop-personal",
          groupParticipationPreflight: { status: "bypassed" },
        }),
      }),
    );
  });

  it("bypasses arbitration and preserves Shared Browser routing", async () => {
    const resolveParticipation = vi.fn(async ({ metadata, hasBrowserTask }) => ({
      mode: "unchanged" as const,
      metadata: {
        ...(metadata ?? {}),
        groupParticipationPreflight: {
          status: hasBrowserTask ? "bypassed" : "resolved",
        },
      },
    }));
    const options = createOptions({
      activeProjectId: "project-1",
      credentialsReady: true,
      fetchRuntimeStatus: vi.fn(async () => ({
        preferredRuntimeId: "shared-runtime",
        runtimes: [
          {
            runtimeId: "shared-runtime",
            status: "ready",
            provider: "hosted",
            idleTtlSeconds: 3600,
            isLocal: false,
            isPreferred: true,
            health: "online" as const,
          },
        ],
      })),
      inputValue: "click the blue button",
      isAssistantTyping: false,
      outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: resolveParticipation,
      runtimeReady: true,
      personalBrowserAi: vi.fn(() => ({ block: { message: "Choose a personal AI connection." } })),
      sharedBrowserActive: true,
      sharedBrowserRuntimeId: "shared-runtime",
      browserSessionOpen: true,
      preferredBrowserPage: { id: "page-1", url: "https://example.com/", host: "example.com",
        label: "Example", title: "Example", lastReferencedAt: 1, isActive: true },
      targetsOverlapActiveRuns: vi.fn(() => false),
      targetsWaitForBusyAgents: vi.fn(() => false),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });

    await act(async () => {
      await expect(resultRef.current?.submitMessage()).resolves.toBe(true);
    });

    expect(resolveParticipation).toHaveBeenCalledWith(
      expect.objectContaining({ hasBrowserTask: true }),
    );
    expect(options.personalBrowserAi).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeOverride: expect.objectContaining({
          runtimeId: "shared-runtime",
          preferRuntime: true,
        }),
        metadata: expect.objectContaining({
          browserTransport: "shared",
          browserRuntimeId: "shared-runtime",
          groupParticipationPreflight: { status: "bypassed" },
        }),
      }),
    );
  });
  it.each([
    ["@sky review", ["sky"], true],
    ["@sky and @north review", ["sky", "north"], false],
    ["@sky work, then @north check, then @sky fix", ["sky", "north"], false],
  ] as const)("checks recipients before submitting %s", async (inputValue, handles, allowed) => {
    const reviewDraft = inputValue.includes("work") ? undefined : {
      mode: "review" as const, requireDifferentAi: true, sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      targetAgentId: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    };
    const options = createOptions({
      inputValue, reviewDraft, credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: [...handles],
        mentionedHandles: [...handles], targetHandles: [...handles] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(allowed); });
    if (allowed) {
      expect(vi.mocked(options.performSubmit).mock.calls[0][0].metadata).toMatchObject({
        agentReview: reviewDraft, execution_mode: "plan_only", writeIntent: false, writeScope: { mode: "read_only" }, workspaceMode: "shared_read",
      });
    } else {
      expect(options.performSubmit).not.toHaveBeenCalled();
      expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["@sky Review the patch and fix the bug.", ["sky"], false],
    ["@sky review it, then @sky fix it if needed.", ["sky"], false],
    ["@sky Follow up on this feedback.\n> From north\n> Consider @north's suggestion.", ["sky"], false],
    ["@sky fix, then @north check.", ["sky", "north"], false],
    ["@sky Review the patch and fix the bug.", ["sky"], true],
  ] as const)("sends %s through ordinary chat unless a provider check is requested (%j, %s)", async (inputValue, handles, requireDifferentAi) => {
    const reviewDraft = { mode: "request" as const, sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      targetAgentId: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", requireDifferentAi };
    const options = createOptions({
      inputValue, reviewDraft, credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: [...handles],
        mentionedHandles: [...handles], targetHandles: [...handles] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(true); });
    const submitted = vi.mocked(options.performSubmit).mock.calls[0][0];
    expect(submitted.message).toBe(inputValue);
    expect(submitted.metadata?.agentReview).toEqual(requireDifferentAi ? reviewDraft : undefined);
    expect(submitted.metadata?.reviewOfMessageId).toBe(!requireDifferentAi && handles.length === 1 ? reviewDraft.sourceMessageId : undefined);
    for (const key of ["execution_mode", "writeIntent", "writeScope", "workspaceMode"]) {
      expect(submitted.metadata).not.toHaveProperty(key);
    }
  });

  it.each([
    ["request", "sky", true, ["sky"]],
    ["review", "sky", true, ["sky"]],
    ["request", "sky", false, []],
    ["request", "other", true, []],
    ["request", undefined, true, []],
    ["feedback", "sky", true, []],
  ] as const)("remembers only a sent review for the addressed profile (%s, %s, %s)", async (mode, reviewerHandle, sent, expected) => {
    const reviewDraft = { mode, sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      targetAgentId: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
    const options = createOptions({
      activeProjectId: "pier", reviewerHandle, reviewDraft, inputValue: "@sky Check this.",
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: ["sky"],
        mentionedHandles: ["sky"], targetHandles: ["sky"] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
      performSubmit: vi.fn(async () => sent),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    const remembered = () => preferredReviewers("user-1", "pier", new Map([[reviewDraft.targetAgentId, { handle: "sky" }]]));
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    expect(remembered()).toEqual([]);
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(sent); });
    expect(remembered()).toEqual(expected);
  });

  it.each(["request", "review"] as const)("uses the selected file only for a normal editable draft (%s)", async mode => {
    const artifact = { kind: "file", path: "plan.txt", startLine: 3, endLine: 5 } as const;
    const reviewDraft = { mode, sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      targetAgentId: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
    const options = createOptions({
      inputValue: "@sky Check these lines.", reviewDraft, composerArtifact: artifact,
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: ["sky"],
        mentionedHandles: ["sky"], targetHandles: ["sky"] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(true); });
    const { metadata } = vi.mocked(options.performSubmit).mock.calls[0][0];
    if (mode === "request") {
      expect(metadata).toMatchObject({ artifactContext: artifact, reviewOfMessageId: reviewDraft.sourceMessageId });
      expect(metadata).not.toHaveProperty("agentReview");
    } else {
      expect(metadata).toMatchObject({ agentReview: reviewDraft, writeScope: { mode: "read_only" } });
      expect(metadata).not.toHaveProperty("artifactContext");
    }
  });

  it.each([
    { reviewOfMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    { retryOfMessageId: "failed" },
    { retryOfMessageId: "failed", artifactAwareness: { mode: "auto", open: [{ kind: "file", path: "a.md" }] } },
  ])("keeps a retry separate from a read-only draft and a newly opened browser (%j)", async metadata => {
    const source = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const options = createOptions({
      inputValue: "@sky Review the patch.", reviewDraft: { mode: "review", sourceMessageId: source },
      sharedBrowserActive: true, pendingBrowserLaunchMode: "new_page",
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: ["sky"],
        mentionedHandles: ["sky"], targetHandles: ["sky"] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const retry = { message: options.inputValue, editorState: null, metadata };
    await act(async () => { expect(await resultRef.current!.submitMessage(retry)).toBe(true); });
    const submitted = vi.mocked(options.performSubmit).mock.calls[0][0];
    expect(submitted).toMatchObject({ message: retry.message, runtimeOverride: null, preserveComposer: true, metadata: retry.metadata });
    expect(submitted.metadata).not.toHaveProperty("browserTransport");
    expect(options.clearPendingBrowserLaunchMode).not.toHaveBeenCalled();
    expect(submitted.metadata).not.toHaveProperty("agentReview");
    expect(submitted.metadata).not.toHaveProperty("writeScope");
  });

  it("retains a manual review retry’s guard without touching a different draft or its images", async () => {
    const review = { mode: "review" as const, sourceMessageId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      targetAgentId: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", requireDifferentAi: true };
    const options = createOptions({
      inputValue: "@north unrelated", reviewDraft: { ...review, mode: "feedback" },
      imageFiles: [new File(["private"], "draft.png")],
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolvePromptAgentTargets: () => ({ ...OCTO_SELECTION, explicitMentionedHandles: ["sky"],
        mentionedHandles: ["sky"], targetHandles: ["sky"] }),
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    const retry = { message: "@sky review", editorState: null, metadata: { agentReview: review } };
    await act(async () => { expect(await resultRef.current!.submitMessage(retry)).toBe(true); });
    expect(vi.mocked(options.performSubmit).mock.calls[0][0]).toMatchObject({
      preserveComposer: true, imageFiles: [], metadata: { agentReview: review, execution_mode: "plan_only",
        writeIntent: false, writeScope: { mode: "read_only" }, workspaceMode: "shared_read" },
    });
    await act(async () => { expect(await resultRef.current!.submitMessage({ ...retry,
      metadata: { agentReview: { ...review, targetAgentId: undefined } } })).toBe(false); });
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps a browser task unsent when no live page is available", async () => {
    const options = createOptions({ sharedBrowserActive: true, sharedBrowserRuntimeId: "shared-runtime",
      browserSessionOpen: true, preferredBrowserPage: null, inputValue: "Click the button",
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(false); });
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    expect(options.showStatus).toHaveBeenCalledWith(expect.stringContaining("Open a page"), "warning", 5000);
  });

  it.each([
    { name: "normal Chat with a browser pane open", sharedBrowserActive: false, pendingBrowserLaunchMode: null },
    { name: "a new-page request without a live page", sharedBrowserActive: true, pendingBrowserLaunchMode: "new_page" as const },
  ])("uses the general agent for $name", async ({ sharedBrowserActive, pendingBrowserLaunchMode }) => {
    const options = createOptions({ browserSessionOpen: true, sharedBrowserActive, pendingBrowserLaunchMode,
      sharedBrowserRuntimeId: "shared-runtime", inputValue: "Create notes.md with a heading",
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage()).toBe(true); });
    expect(options.performSubmit).toHaveBeenCalledWith(expect.objectContaining({ runtimeOverride: null }));
    expect(vi.mocked(options.performSubmit).mock.calls[0][0].metadata).not.toHaveProperty("browserTransport");
  });
  it.each([
    { name: "a message the person sends from the composer says they made it", options: undefined, input: { kind: "person" } },
    { name: "a send the app makes on the person's behalf says nothing", options: { automatic: true }, input: undefined },
    { name: "a press on a question's button says nothing, also when the person sends it from the queue", options: { allowWhileBusy: true, metadata: { choiceAnswer: { agentHandle: "octo" } } }, input: undefined },
    { name: "a message that says a device relayed it keeps that", options: { metadata: { input: { kind: "device", deviceId: "device-1" } } }, input: { kind: "device", deviceId: "device-1" } },
  ])("$name", async ({ options: submitOptions, input }) => {
    const options = createOptions({
      credentialsReady: true, runtimeReady: true, isAssistantTyping: false, outOfCredits: false,
      targetsOverlapActiveRuns: vi.fn(() => false), targetsWaitForBusyAgents: vi.fn(() => false), inputValue: "Look to the left",
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { expect(await resultRef.current!.submitMessage(undefined, submitOptions)).toBe(true); });
    expect(vi.mocked(options.performSubmit).mock.calls[0][0].metadata?.input).toEqual(input);
  });

  it("queues the person's message behind a busy agent still saying they made it", async () => {
    const options = createOptions({
      credentialsReady: true, runtimeReady: true, isAssistantTyping: true, outOfCredits: false,
      targetsOverlapActiveRuns: vi.fn(() => true), targetsWaitForBusyAgents: vi.fn(() => true), inputValue: "Then look right",
      resolveGroupParticipationBeforeSubmit: vi.fn(async ({ metadata }) => ({ mode: "dispatch" as const, metadata })),
    });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));
    await act(async () => { await resultRef.current!.submitMessage(); });
    expect(options.performSubmit).not.toHaveBeenCalled();
    expect(vi.mocked(options.enqueueServerSendQueueItem).mock.calls[0][0].metadata).toMatchObject({ input: { kind: "person" } });
  });
});
