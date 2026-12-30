/** @vitest-environment jsdom */

import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedPromptAgentSelection } from "../../../../conversations/assistantMentions";
import { useChatSubmitFlow } from "../useChatSubmitFlow";

type HookOptions = Parameters<typeof useChatSubmitFlow>[0];
type HookResult = ReturnType<typeof useChatSubmitFlow>;

// @claude runs on a turn engine. @octo, the default assistant, has no AI of
// its own, so its turns fall back to the person's default AI.
const ON_TURN_ENGINE = new Set(["claude"]);

function selection(targetHandles: string[], mentioned: boolean): ResolvedPromptAgentSelection {
  return {
    activeHandles: ["octo"],
    explicitMentionedHandles: mentioned ? targetHandles : [],
    mentionedHandles: mentioned ? targetHandles : [],
    targetHandles,
    nextStickyMentionedAgent: null,
    usesDefaultAssistantOnly: true,
  };
}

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

/** A person with no AI connection, in a chat where nothing runs. */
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
    isAssistantTyping: false,
    inputEditorState: null,
    inputValue: "@claude Hi! What is in this space?",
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
    resolvePromptAgentTargets: vi.fn(() => selection(["claude"], true)),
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
    targetsOverlapActiveRuns: vi.fn(() => false),
    targetsRunOnTurnEngines: vi.fn(
      (handles: string[]) => handles.length > 0 && handles.every((handle) => ON_TURN_ENGINE.has(handle)),
    ),
    targetsWaitForBusyAgents: vi.fn(() => false),
    ...overrides,
  };
}

/**
 * A turn on a turn engine such as Claude Code runs on the sender's own
 * computer, on no AI connection of theirs and for no credits
 * (docs/Local-Engine-Turns.md 11.6), so the submit's AI connection and credit
 * gates hold only a message that reaches some other agent.
 */
describe("useChatSubmitFlow and a message to agents on a turn engine", () => {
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

  async function submit(options: HookOptions, onNeedsAi = vi.fn()) {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    let sent: boolean | undefined;
    await act(async () => {
      sent = await resultRef.current?.submitMessage(undefined, { onNeedsAi });
    });
    return { sent, onNeedsAi };
  }

  it("sends it with no AI connection, releasing the composer as for any message that is free to go", async () => {
    const options = createOptions();

    const { sent, onNeedsAi } = await submit(options);

    expect(sent).toBe(true);
    expect(options.targetsRunOnTurnEngines).toHaveBeenCalledWith(["claude"]);
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(onNeedsAi).not.toHaveBeenCalled();
    expect(options.clearComposerIfUnchanged).toHaveBeenCalledWith(
      "conversation-local",
      "@claude Hi! What is in this space?",
    );
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
    expect(options.performSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ composerReleased: true, message: "@claude Hi! What is in this space?" }),
    );
  });

  it("sends a message without a mention when the default assistant itself runs on a turn engine", async () => {
    const options = createOptions({
      inputValue: "Hi! What is in this space?",
      resolvePromptAgentTargets: vi.fn(() => selection(["octo"], false)),
      targetsRunOnTurnEngines: vi.fn(() => true),
    });

    const { sent } = await submit(options);

    expect(sent).toBe(true);
    expect(options.targetsRunOnTurnEngines).toHaveBeenCalledWith(["octo"]);
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
  });

  it("sends it while the team is out of credits, without opening Credits", async () => {
    const options = createOptions({ outOfCredits: true });

    const { sent } = await submit(options);

    expect(sent).toBe(true);
    expect(options.openPanelTab).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.performSubmit).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("checks a pinned connection at submit and keeps the separate credit check (out of credits %s)", async outOfCredits => {
    const targetsConnected = vi.fn(() => true);
    const options = createOptions({
      inputValue: "@reviewer Hi",
      outOfCredits,
      targetsConnected,
      resolvePromptAgentTargets: vi.fn(() => selection(["reviewer"], true)),
    });
    const { sent } = await submit(options);
    expect(targetsConnected).toHaveBeenCalledWith(["reviewer"]);
    expect(sent).toBe(!outOfCredits);
    expect(options.performSubmit).toHaveBeenCalledTimes(outOfCredits ? 0 : 1);
  });

  it("holds a message that also reaches an agent on the person's default AI, as before", async () => {
    const options = createOptions({
      inputValue: "@claude and @octo, compare your notes",
      resolvePromptAgentTargets: vi.fn(() => selection(["claude", "octo"], true)),
    });

    const { sent, onNeedsAi } = await submit(options);

    expect(sent).toBe(false);
    expect(options.targetsRunOnTurnEngines).toHaveBeenCalledWith(["claude", "octo"]);
    expect(options.showCredentialsGate).toHaveBeenCalledTimes(1);
    expect(onNeedsAi).toHaveBeenCalledTimes(1);
    expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("holds such a message while the team is out of credits and opens Credits, as before", async () => {
    const options = createOptions({
      credentialsReady: true,
      inputValue: "@claude and @octo, compare your notes",
      outOfCredits: true,
      resolvePromptAgentTargets: vi.fn(() => selection(["claude", "octo"], true)),
    });

    const { sent } = await submit(options);

    expect(sent).toBe(false);
    expect(options.openPanelTab).toHaveBeenCalledWith("credits", { activate: true });
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  // From a phone, with the Mac asleep, "@claude …" started the space's hosted
  // machine: nothing of the message runs there, so it idled on the team's credits.
  it("asks for no hosted machine for a message that only the person's own computer runs", async () => {
    const machineAskedFor = async (overrides: Partial<HookOptions>) => {
      const options = createOptions({ credentialsReady: true, runtimeReady: false, ...overrides });
      await submit(options);
      expect(options.requestRuntimeRecovery).toHaveBeenCalledTimes(1);
      return vi.mocked(options.requestRuntimeRecovery).mock.calls[0]?.[0];
    };

    expect(await machineAskedFor({})).toEqual({ hostedMachine: false });
    // An agent on a connection and a command do need one.
    expect(await machineAskedFor({
      inputValue: "@claude and @octo, compare your notes",
      resolvePromptAgentTargets: vi.fn(() => selection(["claude", "octo"], true)),
    })).toEqual({ hostedMachine: true });
    expect(await machineAskedFor({
      inputValue: "/terminal ls",
      resolvePromptAgentTargets: vi.fn(() => selection(["claude"], false)),
    })).toEqual({ hostedMachine: true });
  });

  describe("that carries an image", () => {
    const IMAGE = new File(["x"], "screen.png", { type: "image/png" });
    const REFUSAL = "@claude runs on Claude Code, which can’t take attachments yet. Remove it or change AI.";
    const attachmentRefusal = vi.fn((handles: readonly string[]) => handles.includes("claude") ? REFUSAL : null);

    // It was uploaded, and the controller then refused the whole message. With
    // no machine ready, a hosted one was started for it first.
    it("is held back before anything is uploaded or started, and says what to change", async () => {
      for (const runtimeReady of [true, false]) {
        const options = createOptions({ attachmentRefusal, imageFiles: [IMAGE], runtimeReady });

        const { sent } = await submit(options);

        expect(sent).toBe(false);
        expect(attachmentRefusal).toHaveBeenLastCalledWith(["claude"]);
        expect(options.showStatus).toHaveBeenCalledExactlyOnceWith(REFUSAL, "warning", 5000);
        expect(options.performSubmit).not.toHaveBeenCalled();
        expect(options.fetchRuntimeStatus).not.toHaveBeenCalled();
        expect(options.requestRuntimeRecovery).not.toHaveBeenCalled();
        expect(options.clearComposerIfUnchanged).not.toHaveBeenCalled();
      }
    });

    it("goes out to an agent that can take it", async () => {
      const options = createOptions({
        attachmentRefusal,
        credentialsReady: true,
        imageFiles: [IMAGE],
        inputValue: "@octo what is wrong here?",
        resolvePromptAgentTargets: vi.fn(() => selection(["octo"], true)),
      });

      const { sent } = await submit(options);

      expect(sent).toBe(true);
      expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [IMAGE] }));
    });

    // It names no agent, so it is for the people there: the controller asks
    // the agent only whether to join in, and one that can't sits it out.
    it.each([
      ["the controller asks the agent whether to join in", "dispatch", {
        groupParticipation: { decision: "respond", reason: "skill_mode_ambient" },
        groupParticipationPreflight: { status: "resolved" },
      }],
      ["the controller has yet to decide", "controller_deferred", {
        groupParticipationPreflight: { status: "controller_deferred" },
      }],
      ["it is only recorded", "record_only", null],
    ] as const)("goes out to teammates when %s", async (_label, mode, metadata) => {
      const options = createOptions({
        attachmentRefusal,
        imageFiles: [IMAGE],
        inputValue: "Look at this one",
        resolveGroupParticipationBeforeSubmit: vi.fn(async () => ({ mode, metadata })),
        resolvePromptAgentTargets: vi.fn(() => selection(["claude"], false)),
      });

      const { sent } = await submit(options);

      expect(sent).toBe(true);
      expect(options.showStatus).not.toHaveBeenCalled();
      expect(options.performSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageFiles: [IMAGE] }));
    });
  });

  // The draft in the box may be for teammates, which needs no AI: its gate
  // turning on would switch Send off (useAmbientCredentialGatePresentation).
  it.each([
    { what: "no AI", ai: { credentialsReady: false, outOfCredits: false } },
    { what: "no credits", ai: { credentialsReady: true, outOfCredits: true } },
  ])("leaves the gate of the draft in the box alone for a button's message with $what", async ({ ai }) => {
    const options = createOptions({ ...ai, inputValue: "Lunch at noon?", targetsRunOnTurnEngines: undefined });
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => root.render(<Harness options={options} resultRef={resultRef} />));

    const onNeedsAi = vi.fn();
    await act(async () => {
      await expect(
        resultRef.current?.submitMessage({ message: "Undo that change", editorState: null }, { onNeedsAi }),
      ).resolves.toBe(false);
    });

    expect(options.revealAiGatesForCurrentDraft).not.toHaveBeenCalled();
    expect(options.showCredentialsGate).not.toHaveBeenCalled();
    expect(onNeedsAi).toHaveBeenCalledTimes(ai.credentialsReady ? 0 : 1);
    if (ai.outOfCredits) {
      expect(options.openPanelTab).toHaveBeenCalledWith("credits", { activate: true });
    }
    expect(options.performSubmit).not.toHaveBeenCalled();
  });

  it("holds every AI message to both gates for a caller that knows no agent's AI", async () => {
    const options = createOptions({ targetsRunOnTurnEngines: undefined });

    const { sent } = await submit(options);

    expect(sent).toBe(false);
    expect(options.showCredentialsGate).toHaveBeenCalledTimes(1);
    expect(options.performSubmit).not.toHaveBeenCalled();
  });
});
