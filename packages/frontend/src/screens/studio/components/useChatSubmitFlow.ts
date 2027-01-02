import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { flushSync } from "react-dom";
import { createConversationMessage } from "../../../conversations/conversationSubmitHelpers";
import type { RecoveredDraft } from "../../../conversations/conversationState";
import type { ResolvedPromptAgentSelection } from "../../../conversations/assistantMentions";
import { agentSteps } from "../../../conversations/agentHandoff";
import { guardedReview, readPromptAgentReview, readReviewSourceId, type AgentReview } from "../../../conversations/agentReview";
import { rememberReviewer } from "./reviewerPreference";
import { isChoiceAnswer } from "../../../conversations/choiceAnswer";
import { goalCommandStartsTurn } from "../../../conversations/conversationGoals";
import { parseLearnCommand } from "../../../conversations/learnCommand";
import { readRunFailureRetryOf } from "../../../conversations/runFailurePresentation";
import {
  isSentAgainByHand,
  readGroupParticipationPreflightStatus,
  isSkillModeAmbientDispatchMetadata,
  type ConversationGroupParticipationPreflightInput,
  type ConversationGroupParticipationPreflightResult,
  type ConversationHumanPeerPresence,
} from "../../../conversations/groupParticipation";
import type { SubmitConversationRuntimeOverride } from "../../../conversations/useConversation";
import type { ControllerConversationParticipant } from "../../../services/runtimeController/conversations";
import type {
  FetchRuntimeStatusParams,
  FetchRuntimeStatusResult,
} from "../../../services/runtimeController/runtimes";
import type { StatusIntent } from "../../../status/useStatus";
import { logAppWarn } from "../../../debug/appLogs";
import { manualStopHold } from "../../../runtime/idlePauseRegistry";
import {
  runtimeEntryIsDispatchable,
  runtimeEntryIsReady,
} from "../../../runtime/utils/runtimeEntry";
import type { ChatMessage } from "../types";
import type { StudioPanel } from "../types";
import {
  toBrowserSessionPageTarget,
  type BrowserSessionPage,
  type BrowserSessionPageTarget,
} from "./browserSessionPages";
import { resolvePrivateConversationInvitePrompt } from "./chatPrivateConversationInvitePrompt";
import { workspaceArtifactMetadata, type ArtifactAwareness, type ComposerArtifact } from "./composerArtifact";
import { buildChatSubmitPlan, type ChatSubmitOverride } from "./chatSubmitPlanning";
import { restoredPersonalBrowserHandles } from "./personalBrowserAi";
import type { PersonalBrowserAiSetup } from "./usePersonalBrowserAiSetup";
import { partnerPrimary, type PartnerChoice } from "./useAutomaticPartner";
import { runChatSubmitPreflight } from "./chatSubmitPreflight";
import { pressedBrowserCardSites, privateBrowserIssue, type BrowserRequestHost } from "./browserRequest";
import {
  buildSharedBrowserSubmitMetadata,
  resolveSharedBrowserSubmitRouting,
  withPersonalBrowserRuntimeExpectations,
} from "./sharedBrowserSubmitRouting";
import type { PendingConversationInvitePrompt } from "./useChatInvitePromptHandlers";
import type { ChatSubmitDispatchPayload } from "./useChatSubmitDispatch";
import type { EnqueueServerSendQueuePayload } from "./useChatServerSendQueue";
import { buildServerSendQueuePromptBody } from "./useChatServerSendQueue";
import type { PersonalBrowserAgentPhase } from "./usePersonalBrowserBridge";
import type { PreparedEmailInvite } from "../../../sharing/preparedEmailInvite";
import { withUserMentionMetadata } from "../../../conversations/userMentions";
import { isRecord } from "../../../utils/isRecord";
import { generateUUID } from "../../../utils/uuid";

export type SubmitMessageFn = (
  override?: ChatSubmitOverride,
  options?: {
    allowWhileBusy?: boolean;
    metadata?: Record<string, unknown> | null;
    intent?: "send" | "queue" | "steer";
    expectedActiveJobId?: string | null;
    /** A one-send choice from the agent menu. Never read it from saved metadata. */
    partnerChoice?: PartnerChoice;
    /** A plain send can offer setup only in a chat without other people. */
    pluginSetupCatalog?: readonly string[];
    /**
     * Sent by the app on the person's behalf (the automatic retry of a failed
     * run), not by them. Such a send leaves the composer, its staged
     * attachments, focus, the scroll position, the typing state and any
     * browser targeting alone: the person may be writing their next message,
     * reading further up, or using the browser for something else.
     */
    automatic?: boolean;
    /**
     * The override is the composer's own draft, not a message from elsewhere:
     * a restored stash, sent as an override to keep the recipients it was
     * stashed with. The images in the tray go with it.
     */
    fromComposer?: boolean;
    /** A fresh voice transcript uses the visible target, without sending staged attachments. */
    voiceTranscript?: boolean;
    /**
     * Called when the message was put in a send queue behind a busy agent
     * instead of being sent. It goes out later, though the submit resolves
     * `false`.
     */
    onQueued?: () => void;
    /**
     * Called when no AI is connected to read the message, so it was not sent.
     * The "Connect AI" bubble goes by the words in the message box, and not
     * every message comes from there.
     */
    onNeedsAi?: () => void;
    /** As in ChatSubmitDispatchPayload, also when a check before the send held the message back. */
    onNotSent?: ChatSubmitDispatchPayload["onNotSent"];
    /**
     * Only for a queued edit, which can also finish after participant
     * confirmation. What stops it shows as a notice, not in the queue.
     */
    onInviteSent?: () => void;
    /** Sending a saved message outside the editor must leave even a matching draft alone. */
    preserveComposer?: boolean;
    /**
     * The send must start an agent turn (an Ask Octo click from a site): when
     * the conversation would only record it, nothing is sent and the submit
     * resolves `false`.
     */
    requireAgentTurn?: boolean;
    /** Enter or Send on unnamed text in a multi-agent Auto composer. */
    requireSingleRecipient?: boolean;
  },
) => Promise<boolean>;

/**
 * A message the person sends from the composer says they made it
 * (`metadata.input`), so the controller can tell it from a send the app makes
 * on their behalf, which says nothing. A message that already says how it was
 * made keeps that, and so does a press on a question's button, whose words the
 * person did not write, also when they send it from the queue themselves.
 */
export function withPersonInput(
  metadata: Record<string, unknown>,
  automatic: boolean,
): Record<string, unknown> {
  if (automatic || metadata.input !== undefined || isChoiceAnswer(metadata)) {
    return metadata;
  }
  return { ...metadata, input: { kind: "person" } };
}

export function resolvePersonalBrowserSubmitRouting(input: {
  active: boolean;
  messageRequiresAi: boolean;
  runtimeOverride: SubmitConversationRuntimeOverride | null;
  terminalRequest: unknown;
}):
  | { kind: "standard"; runtimeOverride: null }
  | { kind: "blocked"; runtimeOverride: null }
  | { kind: "personal"; runtimeOverride: SubmitConversationRuntimeOverride } {
  if (!input.active || !input.messageRequiresAi || input.terminalRequest) {
    return { kind: "standard", runtimeOverride: null };
  }
  if (!input.runtimeOverride?.runtimeId) {
    return { kind: "blocked", runtimeOverride: null };
  }
  return { kind: "personal", runtimeOverride: input.runtimeOverride };
}

export function resolvePersonalBrowserAgentBlockNotice(input: {
  agentControlEnabled: boolean;
  agentError: string | null;
  agentPhase: PersonalBrowserAgentPhase;
  surfaceReady: boolean;
}): { message: string; action: "retry" | "resume" | null } {
  // Mirrors the controls PersonalBrowserSurface actually renders: nothing while
  // the browser itself is not ready, "Retry agent control" while the agent is
  // unavailable, and "Resume agent control" only while it is paused.
  if (!input.surfaceReady) {
    return {
      message:
        input.agentError ??
        "Personal Browser is still opening on this device. Wait for it to be ready before sending this browser task.",
      action: null,
    };
  }
  if (input.agentPhase === "unavailable") {
    return {
      message:
        input.agentError ??
        "Personal Browser agent control is unavailable. Retry agent control before sending this browser task.",
      action: "retry",
    };
  }
  if (!input.agentControlEnabled) {
    return {
      message:
        "Personal Browser agent control is paused. Resume it before sending this browser task.",
      action: "resume",
    };
  }
  return {
    message:
      "Personal Browser agent control is still starting. Wait for it to be ready before sending this browser task.",
    action: null,
  };
}

type ShowStatus = (
  message: string,
  intent?: StatusIntent,
  durationMs?: number,
  options?: { actionLabel?: string; onAction?: () => void },
) => void;

type ConversationEntryLike = {
  controllerId?: string | null;
  threadKind?: string | null;
  visibility?: string | null;
} | null;

export function useChatSubmitFlow({
  activeConversationEntry,
  activeConversationId,
  activeConversationMessages,
  reviewDraft,
  reviewerHandle,
  supportsReview = true,
  activeOrgId,
  activeProjectId,
  appendMessages,
  attachmentRefusal,
  broadcastTyping,
  clearComposerAfterQueue,
  clearComposerIfUnchanged,
  recoverDraft,
  clearPendingBrowserLaunchMode,
  composerArtifact,
  composerAwareness,
  browserPrivacy,
  composerBrowserTransport,
  createConversation,
  createOrgInvitation,
  credentialsReady,
  targetsConnected,
  managedAiAllowanceUsedUp,
  currentUserId,
  effectiveRuntimeId,
  enqueueChatSendQueueItem,
  enqueueServerSendQueueItem,
  fetchRuntimeStatus,
  focusInput,
  hasHiddenBrowserSession,
  browserSessionOpen,
  humanPeerContext,
  imageFiles,
  isAssistantTyping,
  draftMayBeForTeammates = false,
  inputEditorState,
  inputValue,
  interruptConversationRuns,
  invitePrompt,
  leaveOpenedMessage,
  listConversationParticipants,
  localTypingStateRef,
  onMaybeAutoTitleConversation,
  onPreparedEmailInvite,
  onRecordMessage,
  openInvitePrompt,
  openPanelTab,
  outOfCredits,
  pendingBrowserLaunchMode,
  pendingTypingBroadcastRef,
  performSubmit,
  personalBrowserActive: personalBrowserShown,
  personalBrowserAi,
  personalBrowserAgentControlEnabled,
  personalBrowserAgentError,
  personalBrowserAgentPhase,
  personalBrowserAgentSurfaceReady,
  personalBrowserRetryAgentControl,
  personalBrowserRuntimeOverride,
  personalBrowserSetAgentControlEnabled,
  preferredBrowserPage,
  preferredRuntimeId,
  revealAiGatesForCurrentDraft,
  requestRuntimeRecovery,
  resolveGroupParticipationBeforeSubmit,
  resolvePromptAgentTargets,
  routeManualMessage,
  runtimeControllerEnabled,
  runtimeReady,
  scrollToBottom,
  sendingAttachment,
  sharedBrowserActive: sharedBrowserShown,
  sharedBrowserBindingPage,
  resolveSharedBrowserTab,
  sharedBrowserRuntimeId,
  showCredentialsGate,
  showStatus,
  shouldAutoScrollRef,
  skillSetupConversation = false,
  submitSendIntent,
  targetsOverlapActiveRuns,
  targetsRunOnTurnEngines,
  targetsWaitForBusyAgents,
}: {
  activeConversationEntry: ConversationEntryLike;
  activeConversationId: string | null;
  activeConversationMessages: ChatMessage[];
  activeOrgId: string | null;
  activeProjectId: string | null;
  appendMessages: (conversationId: string, messages: ChatMessage[]) => void;
  reviewDraft?: AgentReview;
  /** Current handle of a different agent reviewing a confirmed save. */
  reviewerHandle?: string;
  supportsReview?: boolean;
  broadcastTyping: (isTyping: boolean, conversationId: string | null) => void;
  clearComposerAfterQueue: (conversationId: string, expectedDraft: string) => void;
  clearComposerIfUnchanged: (conversationId: string, expectedDraft: string) => void;
  recoverDraft?: (conversationId: string, recover: RecoveredDraft) => void;
  clearPendingBrowserLaunchMode: () => void;
  /** A choice on the current draft. Replays always carry their own context. */
  composerArtifact?: ComposerArtifact | null;
  composerAwareness?: ArtifactAwareness | null;
  browserPrivacy?: BrowserRequestHost["browserPrivacy"];
  composerBrowserTransport?: "personal" | "shared" | null;
  createConversation: () => { localId: string };
  createOrgInvitation: (input: {
    orgId: string;
    projectId?: string;
    conversationId?: string;
    email: string;
    role: string;
  }) => Promise<{
    acceptUrl: string;
    email: string;
    role: string;
    expiresAt?: string | null;
  }>;
  credentialsReady: boolean;
  targetsConnected?: (handles: readonly string[]) => boolean;
  managedAiAllowanceUsedUp?: boolean;
  currentUserId: string | null;
  effectiveRuntimeId: string | null;
  enqueueChatSendQueueItem: (payload: {
    id: string;
    message: string;
    editorState: string | null;
    targetAgentHandles: string[];
    browserPageTarget: BrowserSessionPageTarget | null;
    browserLaunchMode: "new_page" | null;
    metadata?: Record<string, unknown> | null;
    runtimeOverride?: SubmitConversationRuntimeOverride | null;
  }) => void;
  enqueueServerSendQueueItem: (payload: EnqueueServerSendQueuePayload) => Promise<boolean>;
  fetchRuntimeStatus: (input: FetchRuntimeStatusParams) => Promise<FetchRuntimeStatusResult | null>;
  focusInput: (options?: { force?: boolean }) => void;
  hasHiddenBrowserSession: boolean;
  browserSessionOpen: boolean;
  humanPeerContext: ConversationHumanPeerPresence | null;
  imageFiles: File[];
  isAssistantTyping: boolean;
  /**
   * The draft names no agent in a chat with other people, and no AI gate shows
   * for it yet: a check decides whether it is for them.
   */
  draftMayBeForTeammates?: boolean;
  inputEditorState: string | null;
  inputValue: string;
  interruptConversationRuns: (input: {
    conversationId: string;
    reason?: string | null;
    accessToken: null;
  }) => Promise<string[] | null>;
  invitePrompt: PendingConversationInvitePrompt | null;
  /**
   * Goes to the chat's newest messages when the chat is opened at an old one.
   * That view shows a fixed stretch of the chat, where nothing sent ever comes.
   */
  leaveOpenedMessage: () => void;
  listConversationParticipants: (input: {
    conversationId: string;
    accessToken: null;
  }) => Promise<ControllerConversationParticipant[] | null>;
  localTypingStateRef: MutableRefObject<{ isTyping: boolean; lastSentAt: number }>;
  onMaybeAutoTitleConversation: (conversationId: string, prompt: string) => void | Promise<void>;
  onPreparedEmailInvite: (invite: PreparedEmailInvite) => void;
  onRecordMessage: (
    conversationId: string,
    message: string,
    metadata?: Record<string, unknown> | null,
    role?: "assistant" | "user",
  ) => Promise<ChatMessage | null>;
  openInvitePrompt: (prompt: PendingConversationInvitePrompt) => void;
  openPanelTab: (panelId: StudioPanel, options?: { activate?: boolean }) => void;
  outOfCredits: boolean;
  pendingBrowserLaunchMode: "new_page" | null;
  pendingTypingBroadcastRef: MutableRefObject<{
    conversationLocalId: string | null;
    controllerId: string | null;
    at: number;
  } | null>;
  performSubmit: (payload: ChatSubmitDispatchPayload) => Promise<boolean>;
  /** The composer belongs to the Personal Browser shown beside it. */
  personalBrowserActive: boolean;
  personalBrowserAi?: (handles: readonly string[]) => {
    block?: PersonalBrowserAiSetup;
    connected?: boolean;
  } | null;
  personalBrowserAgentControlEnabled: boolean;
  personalBrowserAgentError: string | null;
  personalBrowserAgentPhase: PersonalBrowserAgentPhase;
  personalBrowserAgentSurfaceReady: boolean;
  personalBrowserRetryAgentControl: () => void | Promise<unknown>;
  personalBrowserRuntimeOverride: SubmitConversationRuntimeOverride | null;
  personalBrowserSetAgentControlEnabled: (enabled: boolean) => void | Promise<unknown>;
  preferredBrowserPage: BrowserSessionPage | null;
  preferredRuntimeId: string | null;
  revealAiGatesForCurrentDraft: () => boolean;
  /**
   * Asks for the machine the message needs. Without `hostedMachine` that is
   * only one of the person's own: nothing of the message runs on a hosted one.
   */
  requestRuntimeRecovery: (needs: { hostedMachine: boolean }) => void | Promise<string | null>;
  resolveGroupParticipationBeforeSubmit: (
    input: ConversationGroupParticipationPreflightInput,
  ) => Promise<ConversationGroupParticipationPreflightResult>;
  routeManualMessage?: (text: string, handles: readonly string[]) => Promise<string | null>;
  resolvePromptAgentTargets: (
    prompt: string,
    options?: {
      useSticky?: boolean;
      updateSticky?: boolean;
    },
  ) => ResolvedPromptAgentSelection;
  runtimeControllerEnabled: boolean;
  runtimeReady: boolean;
  scrollToBottom: () => void;
  sendingAttachment: boolean;
  /** The composer belongs to the Shared Browser shown beside it. */
  sharedBrowserActive: boolean;
  /**
   * The live tab a browser task binds to when no real page is open (a browser
   * that just started shows only a blank tab). Only its CDP target goes into
   * the task metadata; it is never named in the message. Required, so a
   * caller that stops passing it fails to compile instead of refusing every
   * task on a blank tab again.
   */
  sharedBrowserBindingPage: BrowserSessionPage | null;
  /**
   * The tab a browser turn from the browser's own composer is sent for: the
   * chat's own tab, or a blank one opened for it (chatBrowserTab.ts), so the
   * turn never starts on a page another chat left. Null when there is none
   * and the browser cannot open one; the page on screen is used then.
   */
  resolveSharedBrowserTab?: () => Promise<BrowserSessionPageTarget | null>;
  sharedBrowserRuntimeId: string | null;
  showCredentialsGate: () => void;
  showStatus: ShowStatus;
  shouldAutoScrollRef: MutableRefObject<boolean>;
  /**
   * The chat is a skill setup (`isSkillSetupConversation`). Its composer
   * answers the setup: a reply is a chat turn even while a browser is shown,
   * and none is aimed at the browser page by its words. The browser's own
   * controls (the card's button, Let Octo continue) carry a walk on there.
   */
  skillSetupConversation?: boolean;
  submitSendIntent: (input: {
    mode: "queue" | "steer";
    request: Record<string, unknown>;
    targetAgentHandles: string[];
    expectedActiveJobId: string | null;
  }) => Promise<boolean>;
  /**
   * Why one of these agents can't take the message's attachments (agentRoute
   * attachmentRefusal), or null when each of them can.
   */
  attachmentRefusal?: (targetAgentHandles: readonly string[]) => string | null;
  targetsOverlapActiveRuns: (targetAgentHandles: string[]) => boolean;
  /**
   * Whether every one of these agents runs its turns on a turn engine such as
   * Claude Code (chatInputAiIntent messageRunsOnTurnEngines). A message to
   * them needs no AI connection and no credits, so neither gate holds it.
   * Without it, every AI message is held to both.
   */
  targetsRunOnTurnEngines?: (targetAgentHandles: string[]) => boolean;
  /**
   * Whether a message to these agents waits whole in the send queue while a
   * turn runs, rather than going out now (composerSendMode
   * messageWaitsForBusyAgents, docs/Local-Engine-Turns.md 11.22, D61).
   */
  targetsWaitForBusyAgents: (targetAgentHandles: string[]) => boolean;
}) {
  type Submission = { done?: Promise<boolean> };
  const inFlight = useRef<Submission | null>(null);
  const recoveryScope = useRef(0);
  useLayoutEffect(() => () => { recoveryScope.current += 1; }, [activeProjectId, currentUserId]);
  const showNotice = showStatus;
  const latestUserId = useRef(currentUserId);
  latestUserId.current = currentUserId;
  const [pendingSubmission, setPendingSubmission] = useState<{
    sendingIn?: string | null;
    outgoing?: { projectId: string | null; message: ChatMessage };
    /** What is said over the box while an agent works. The chat itself says that an idle chat's message is on its way. */
    intent?: "queue" | "steer" | "send";
    steer?: { submission: Submission; jobId: string; draft: string };
  } | null>(null);
  const pendingSteer = pendingSubmission?.sendingIn === activeConversationId ? pendingSubmission.steer : undefined;
  const draftText = inputValue.trim();
  const followUpJobId = pendingSteer && draftText && draftText !== pendingSteer.draft &&
    !imageFiles.length && !draftText.startsWith("/") ? pendingSteer.jobId : null;
  const submitMessageOnce = useCallback(async (
    submission: Submission, ...[override, options]: Parameters<SubmitMessageFn>
  ) => {
    const notSent = options?.onNotSent;
    // What stops a message in the queue is said beside it there, and waits for
    // its sender. One they edit is in the message box, where a notice says it.
    const hold = options?.onInviteSent ? undefined : notSent;
    const showStatus: ShowStatus = hold ? (reason) => hold({ reason }) : showNotice;
    const previous = inFlight.current;
    if (previous && (previous !== pendingSteer?.submission || !followUpJobId ||
        options?.intent !== "steer" || options.expectedActiveJobId !== followUpJobId)) return false;
    if (invitePrompt) {
      return false;
    }

    const scopeAtSend = recoveryScope.current;
    const isCurrent = () => scopeAtSend === recoveryScope.current;
    const stopAtSend = manualStopHold(activeProjectId);
    const allowWhileBusy = options?.allowWhileBusy ?? false;
    const requestedIntent = options?.intent ?? "send";
    const automatic = options?.automatic === true;
    const fromComposer = !override || options?.fromComposer;
    // Participation and runtime checks can take time before a send reaches
    // the transcript. A new chat may still have a null local ID here.
    const composerText = fromComposer && !automatic && !sendingAttachment && !inputValue.trimStart().startsWith("/");
    const composerSend = composerText && requestedIntent === "send";
    const idleComposerSend = composerSend && !isAssistantTyping;
    const draft = fromComposer ? reviewDraft : undefined;
    const review = fromComposer ? guardedReview(draft) : readPromptAgentReview(override.metadata);
    // A retry can carry the exact text of an unsent draft with different permissions.
    const retry = !fromComposer && Boolean(
      review || readReviewSourceId(override.metadata) || readRunFailureRetryOf({ metadata: override.metadata ?? null }),
    );
    const preserveComposer = retry || options?.preserveComposer;
    // A queued message, restored stash or site action is independent of the
    // current draft. A saved workspace target also wins over a now-open browser.
    const freshDraft = (!override || options?.voiceTranscript) && !automatic && !review &&
      !pendingBrowserLaunchMode && !(override?.message ?? inputValue).trimStart().startsWith("/");
    const artifact = freshDraft ? composerArtifact : null;
    // Keep saved views out of participation checks and human-only messages.
    // The target may have changed since the user stashed a draft.
    const { artifactContext, artifactAwareness, ...messageMetadata } = override?.metadata ?? options?.metadata ?? {};
    delete messageMetadata.automaticPartner;
    delete messageMetadata.pluginSetupCatalog;
    const savedWorkspace = override && (artifactContext || artifactAwareness)
      ? { artifactContext, artifactAwareness } : undefined;
    const detachedStash = options?.fromComposer && override && !override.runtimeOverride &&
      !override.browserPageTarget && !override.browserLaunchMode;
    const skipBrowser = detachedStash || retry || Boolean(savedWorkspace) ||
      (artifact != null && artifact.kind !== "browser");
    const transport = artifact?.kind === "browser" && browserSessionOpen ? composerBrowserTransport : null;
    // What waited in the queue goes out where it was written: in the chat, or in the browser it names.
    const browserAllowed = !skillSetupConversation && !skipBrowser && !hold;
    const personalBrowserActive = browserAllowed && (transport ? transport === "personal" : personalBrowserShown);
    const sharedBrowserActive = browserAllowed && (transport ? transport === "shared" : sharedBrowserShown);
    if ((override?.metadata?.agentReview && !review) || (review && !review.targetAgentId)) {
      showStatus("Choose the agent again to keep your message options.", "warning", 4500);
      return false;
    }
    if (review && (personalBrowserActive || sharedBrowserActive)) {
      showStatus("Switch back to chat to send this request.", "warning", 4000);
      return false;
    }
    // A programmatic send (an Undo chip, a retry, a site's Ask Octo) carries
    // its own text and no image: the images in the tray are for the person's
    // next message, and go with a send from the composer alone.
    const composerImages = !override || options?.fromComposer === true ? imageFiles : [];
    const {
      agentSelection: plannedSelection,
      browserLaunchMode,
      browserPageTarget,
      dispatchedMessage,
      goalCommand,
      messageRequiresAi,
      messageRequiresRuntime,
      messageToSend,
      shouldApplyBrowserPageTarget,
      shouldApplyNewBrowserLaunch,
      shouldConsumeNewBrowserLaunch,
      terminalRequest,
      trimmed,
    } = buildChatSubmitPlan({
      activeConversationMessages,
      autoTargetBrowserPage: !skillSetupConversation,
      browserTargetingEnabled: !skipBrowser && !personalBrowserActive && !automatic && !review,
      browserSessionOpen,
      hasHiddenBrowserSession,
      imageAttachmentCount: composerImages.length,
      inputValue,
      override,
      pendingBrowserLaunchMode,
      preferredBrowserPage,
      resolvePromptAgentTargets,
    });
    const restoredPersonal = personalBrowserActive && fromComposer && override && !automatic
      ? restoredPersonalBrowserHandles(override, personalBrowserRuntimeOverride?.runtimeId, plannedSelection.explicitMentionedHandles)
      : null;
    const agentSelection = restoredPersonal ? { ...plannedSelection, targetHandles: restoredPersonal } : plannedSelection;
    if (!messageToSend) {
      if (imageFiles.length > 0) {
        showStatus("Add a message to send with your image attachments.", "error", 4000);
      }
      focusInput();
      return false;
    }

    if (messageRequiresAi && !terminalRequest && artifact?.kind === "none" && artifact.blockedReason) {
      showStatus(artifact.blockedReason, "warning");
      return false;
    }

    const learnCommand = parseLearnCommand(messageToSend);
    if (learnCommand === "invalid") {
      showStatus("Use /learn to update space memory or /learn collect to show recent messages.", "warning", 5000);
      focusInput();
      return false;
    }
    if (learnCommand && agentSelection.targetHandles.length !== 1) {
      showStatus("Choose one agent for /learn.", "warning", 4500);
      focusInput();
      return false;
    }

    if (goalCommand && goalCommandStartsTurn(goalCommand)) {
      // An agent's own thread is always that agent's.
      if (agentSelection.targetHandles.length === 0 && activeConversationEntry?.threadKind !== "agent") {
        const example = goalCommand.kind === "resume" ? "/goal resume @octo" : "/goal @octo fix the header";
        showStatus(`No agent is in this chat. Name one, like ${example}.`, "warning", 6000);
        focusInput();
        return false;
      }
      if (composerImages.length > 0) {
        showStatus("A goal can't take images yet. Send them in a message of their own first.", "warning", 5000);
        focusInput();
        return false;
      }
    }
    // A command that only changes the goal leaves the tray for the next message.
    const carriedImages = goalCommand ? [] : composerImages;

    const named = agentSelection.explicitMentionedHandles;
    if (review && !supportsReview) {
      showStatus("These message options are unavailable. Reload your agents or clear the options.", "warning", 4500);
      return false;
    }
    if (review && (requestedIntent !== "send" || sendingAttachment ||
        (isAssistantTyping && targetsOverlapActiveRuns(agentSelection.targetHandles)))) {
      showStatus("Wait for this agent to finish, then send your draft.", "warning", 4000);
      return false;
    }
    if (review && (named?.length !== 1 || agentSelection.targetHandles.length !== 1 ||
        messageToSend.match(/^@([a-z0-9_-]+)(?:\s|$)/i)?.[1]?.toLowerCase() !== named[0] ||
        agentSelection.targetHandles[0] !== named[0])) {
      showStatus("Start with one agent’s @handle or clear the message options.", "warning", 4500);
      focusInput();
      return false;
    }
    const repeat = named?.length ? agentSteps(messageToSend, named).find((step) => step.repeatedTask) : null;
    if (repeat) {
      showStatus(`Send the second task for @${repeat.handle} separately. Your draft is still here.`, "warning", 4500);
      focusInput();
      return false;
    }

    const submittedEditorState = override ? override.editorState : trimmed ? inputEditorState : null;
    let baseSubmitMetadata: Record<string, unknown>;
    try {
      baseSubmitMetadata = withPersonInput(
        withUserMentionMetadata(messageMetadata, submittedEditorState),
        automatic,
      );
      if (!review && draft && named?.length === 1 && agentSelection.targetHandles.length === 1 &&
          agentSelection.targetHandles[0] === named[0]) {
        baseSubmitMetadata.reviewOfMessageId = draft.sourceMessageId;
      }
      if (review) {
        baseSubmitMetadata.agentReview = review;
        if (review.mode === "review") {
          baseSubmitMetadata.execution_mode = "plan_only";
          baseSubmitMetadata.writeIntent = false;
          baseSubmitMetadata.writeScope = { mode: "read_only" };
          baseSubmitMetadata.workspaceMode = "shared_read";
        }
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : String(error), "error", 4500);
      return false;
    }

    // A scroll away during any of the async checks wins over the Send gesture.
    const followingAtSend = shouldAutoScrollRef.current;
    const controllerId = activeConversationEntry?.controllerId ?? null;
    const stopTyping = () => {
      pendingTypingBroadcastRef.current = null;
      if (localTypingStateRef.current.isTyping) {
        localTypingStateRef.current.isTyping = false;
        localTypingStateRef.current.lastSentAt = Date.now();
        broadcastTyping(false, controllerId);
      }
    };
    const hasBrowserTask = !automatic && (personalBrowserActive || sharedBrowserActive ||
      shouldApplyBrowserPageTarget || shouldApplyNewBrowserLaunch);
    if (hasBrowserTask && messageRequiresAi) {
      const issue = privateBrowserIssue({ task: dispatchedMessage }, personalBrowserActive ? "personal" : "shared", browserPrivacy);
      if (issue) {
        showStatus(issue, "warning", 5500);
        return false;
      }
    }
    // The AI connection and credit gates hold an AI message, but not one whose
    // every agent runs on a turn engine such as Claude Code: its turns run on
    // the sender's own computer, on no AI connection of theirs and for no
    // credits (docs/Local-Engine-Turns.md 11.6).
    const messageNeedsAiAccess = messageRequiresAi &&
      !targetsRunOnTurnEngines?.(agentSelection.targetHandles);
    // Release ordinary text before participation checks or a wait for the
    // first input poll. Leave drafts that may need a gate or prompt in place,
    // but not one for teammates: it needs no AI and waits for no agent. Should
    // the check find that it is for an agent, it comes back with the gate.
    const mayBeForTeammates = draftMayBeForTeammates && !override && !!recoverDraft;
    // Picking a teammate can ask whether to invite them, to a private chat only.
    const mayAskToInvite = Boolean(baseSubmitMetadata.mentionedUserIds) && activeConversationEntry?.visibility === "private";
    const steer = requestedIntent === "steer" && !!options?.expectedActiveJobId && !!controllerId &&
      !!recoverDraft && !automatic && !sendingAttachment && !trimmed.startsWith("/");
    const composerReleased = (idleComposerSend || steer || (composerSend && mayBeForTeammates)) &&
      !override && !review && !carriedImages.length &&
      !hasBrowserTask && !mayAskToInvite && !options?.requireAgentTurn &&
      (!messageNeedsAiAccess || (credentialsReady && !outOfCredits) || mayBeForTeammates) && !!activeConversationId;
    if (previous && !composerReleased) return false;
    inFlight.current = submission;
    // What the person sends shows at the chat's end, and so does what holds it
    // back ("Connect AI"). A resend or a queued message (`input: null`) that
    // goes out by itself leaves them reading.
    if (!automatic && baseSubmitMetadata.input !== null) leaveOpenedMessage();
    const jobId = composerReleased && steer ? options.expectedActiveJobId : null;
    // The box is about to clear. Show its text in this chat in the same
    // render, before participation, recipient and runtime checks. Only the
    // normal dispatch may append to history, under this same client id.
    const previewId = idleComposerSend && composerReleased && currentUserId && !terminalRequest
      ? generateUUID() : undefined;
    const outgoing = previewId ? {
      projectId: activeProjectId,
      message: createConversationMessage("user", trimmed, currentUserId, { clientMessageId: previewId }),
    } : undefined;
    setPendingSubmission(jobId
      ? { sendingIn: activeConversationId, intent: "steer", steer: { submission, jobId, draft: trimmed } }
      : idleComposerSend ? { sendingIn: activeConversationId, outgoing }
      : composerReleased ? { sendingIn: activeConversationId, intent: "send" } : {});
    // Words that come back go to the chat they left, by its ID, wherever the
    // person is by then. Never to another account.
    const restore = () => {
      if (!composerReleased || !activeConversationId || latestUserId.current !== currentUserId) return false;
      recoverDraft?.(activeConversationId, { draft: inputValue, draftEditorState: submittedEditorState });
      return true;
    };
    // The AI gates show for the draft in the box, so the words go back first.
    // With another draft there, or the person elsewhere, a notice says it all.
    const gateShowsForDraft = (needs: string) => {
      const cameBack = composerReleased && flushSync(restore);
      const shows = revealAiGatesForCurrentDraft();
      if (!shows && cameBack) {
        showStatus(`Your message needs ${needs}, so it wasn’t sent. It’s kept as a draft.`, "warning", 6000);
      }
      return shows;
    };
    if (composerReleased) {
      stopTyping();
      clearComposerIfUnchanged(activeConversationId, messageToSend);
      focusInput();
    }
    // Take the draft now, but let the controller confirm each correction in order.
    // Keep the original job and chat even if the user switches tabs while waiting.
    if (previous && (!await previous.done || scopeAtSend !== recoveryScope.current ||
        stopAtSend !== manualStopHold(activeProjectId))) {
      restore();
      return false;
    }
    const participationPreflight = await resolveGroupParticipationBeforeSubmit({
      conversationId: activeConversationId,
      displayPrompt: messageToSend,
      dispatchPrompt: dispatchedMessage,
      metadata: baseSubmitMetadata,
      agentSelection,
      hasTerminalCommand: Boolean(terminalRequest),
      hasBrowserTask,
      humanPeerContext,
    });
    // A released draft can still go back to its own chat after the panel
    // closes. A waiting entry is already safe there and must not drain.
    const canFinishLocally = () => isCurrent() || (composerReleased === true && latestUserId.current === currentUserId);
    if (!canFinishLocally()) return false;
    const participationRecordOnly = participationPreflight.mode === "record_only";
    const participationControllerDeferred =
      participationPreflight.mode === "controller_deferred";
    const participationControllerCoverage =
      participationPreflight.mode === "controller_coverage";
    // A message for teammates that names no agent only asks the sender's own
    // whether to join in, which is free until one speaks. So it goes out with
    // no AI connection and no credits, and starts no machine for them
    // (docs/Group-Conversation-Participation.md).
    const asksWhetherToJoinIn = isSkillModeAmbientDispatchMetadata(participationPreflight.metadata);
    const participationNeutralizesLocalPreflight =
      participationRecordOnly ||
      participationControllerDeferred ||
      participationControllerCoverage ||
      (asksWhetherToJoinIn && messageNeedsAiAccess && (!credentialsReady || outOfCredits));
    const participationBypassesBusySerialization =
      participationRecordOnly || participationControllerCoverage;
    // A message for teammates never waits for an agent at work: the controller
    // shows it to everyone now, and asks the agent once it is free. One left to
    // the controller's own check goes there too, but not with images, which
    // can't be queued if it turns out to be for the agent.
    const goesOutWhileAgentsWork =
      asksWhetherToJoinIn || (participationControllerDeferred && carriedImages.length === 0);
    const effectiveMessageRequiresAi = participationNeutralizesLocalPreflight
      ? false
      : messageRequiresAi;
    const effectiveMessageNeedsAiAccess = participationNeutralizesLocalPreflight
      ? false
      : messageNeedsAiAccess;
    const effectiveMessageRequiresRuntime = participationNeutralizesLocalPreflight
      ? false
      : messageRequiresRuntime;
    // In a one-person chat the enabled roster is a choice of recipients.
    // Pin one before busy checks so queued and direct deliveries agree.
    const group = participationPreflight.metadata?.groupParticipation;
    const solo = !humanPeerContext?.hasHumanPeer && (
      (participationPreflight.mode === "unchanged" && (humanPeerContext?.resolved ||
        (!controllerId && activeConversationEntry?.visibility === "private"))) ||
      (participationPreflight.mode === "dispatch" &&
        (readGroupParticipationPreflightStatus(participationPreflight.metadata) === "single_human" ||
          (group && typeof group === "object" && "reason" in group && group.reason === "single_human_conversation")))
    );
    const singleRecipient = options?.requireSingleRecipient;
    const plainSend = solo && composerText && (requestedIntent === "send" || singleRecipient) &&
      !override && !review && !options?.partnerChoice &&
      !activeConversationEntry?.threadKind && !terminalRequest && !hasBrowserTask && !carriedImages.length &&
      !baseSubmitMetadata.replyContext && !baseSubmitMetadata.mentionedUserIds && !asksWhetherToJoinIn &&
      !named?.length && messageRequiresAi && agentSelection.activeHandles.length > 1;
    let pinnedRecipient: string | undefined;
    if (plainSend && routeManualMessage && agentSelection.targetHandles.length > 1) {
      const handle = await routeManualMessage(trimmed, agentSelection.targetHandles);
      if (!handle || !agentSelection.targetHandles.includes(handle) ||
          !isCurrent() || stopAtSend !== manualStopHold(activeProjectId)) {
        restore();
        if (isCurrent()) showStatus("The message wasn’t sent. Check the recipients and try again.", "warning", 4500);
        return false;
      }
      pinnedRecipient = handle;
    } else if (plainSend && agentSelection.targetHandles.length === 1) {
      // A sticky recipient inferred from history may not be in the local
      // mention cache when the conversation layer resolves the text again.
      pinnedRecipient = agentSelection.targetHandles[0];
    }
    if (singleRecipient && (!pinnedRecipient || !agentSelection.activeHandles.includes(pinnedRecipient) ||
        participationRecordOnly || (requestedIntent === "steer" && agentSelection.targetHandles.length !== 1))) {
      restore();
      if (isCurrent()) showStatus("Choose one @agent to send this draft.", "warning", 4500);
      return false;
    }
    const effectiveTargetAgentHandles = participationRecordOnly ? []
      : pinnedRecipient ? [pinnedRecipient] : agentSelection.targetHandles;
    // An agent that is only asked whether to join in sits out what it can't take.
    const refusedAttachments = carriedImages.length > 0 && !participationNeutralizesLocalPreflight &&
      !asksWhetherToJoinIn
      ? attachmentRefusal?.(effectiveTargetAgentHandles) ?? null
      : null;
    // Keep the user's text intact. This metadata follows the message through
    // direct sends and the queue, including its original file revision.
    const workspaceMetadata = messageRequiresAi && !participationRecordOnly &&
      !personalBrowserActive && !sharedBrowserActive && !terminalRequest && !review
      ? (freshDraft ? workspaceArtifactMetadata(artifact, composerAwareness) : savedWorkspace) : null;
    let resolvedBaseSubmitMetadata = workspaceMetadata
      ? { ...participationPreflight.metadata, ...workspaceMetadata } : participationPreflight.metadata;
    // The controller can establish a solo chat before the local member list
    // loads. Use the existing decision without delaying the first message.
    if (options?.pluginSetupCatalog && !participationNeutralizesLocalPreflight && !asksWhetherToJoinIn &&
        !workspaceMetadata && !hasBrowserTask && !terminalRequest && effectiveTargetAgentHandles.length === 1) {
      const group = participationPreflight.metadata?.groupParticipation;
      const solo = isRecord(group)
        ? readGroupParticipationPreflightStatus(participationPreflight.metadata) === "resolved" &&
          group.reason === "single_human_conversation" && group.decision === "respond"
        : !controllerId || (humanPeerContext?.resolved && !humanPeerContext.hasHumanPeer);
      if (solo) resolvedBaseSubmitMetadata = { ...resolvedBaseSubmitMetadata, pluginSetupCatalog: options.pluginSetupCatalog };
    }
    if (options?.requireAgentTurn && (participationRecordOnly || effectiveTargetAgentHandles.length === 0)) {
      return false;
    }

    const queuedRuntimeOverride = override?.runtimeOverride?.runtimeId
      ? override.runtimeOverride
      : null;
    const personalBrowserRouting = resolvePersonalBrowserSubmitRouting({
      active: (!queuedRuntimeOverride || Boolean(restoredPersonal)) && !automatic && personalBrowserActive,
      messageRequiresAi: effectiveMessageRequiresAi,
      runtimeOverride: personalBrowserRuntimeOverride,
      terminalRequest,
    });
    const sharedBrowserRouting = resolveSharedBrowserSubmitRouting({
      active:
        !queuedRuntimeOverride &&
        !automatic &&
        sharedBrowserActive &&
        browserLaunchMode !== "new_page",
      messageRequiresAi: effectiveMessageRequiresAi,
      resolvedRuntimeId: sharedBrowserRuntimeId,
      terminalRequest,
    });
    const usePersonalBrowserRuntime = personalBrowserRouting.kind === "personal";
    const useSharedBrowserRuntime = sharedBrowserRouting.kind === "shared";
    // Check the actual recipients after participation routing. The local
    // runtime can be online even when the controller would reject this AI.
    const deviceAi = personalBrowserRouting.kind !== "standard"
      ? personalBrowserAi?.(effectiveTargetAgentHandles) : null;
    if (deviceAi?.block) {
      showStatus(deviceAi.block.message, "warning", 5500, deviceAi.block.action);
      return false;
    }
    if (personalBrowserRouting.kind === "blocked") {
      const agentBlockNotice = resolvePersonalBrowserAgentBlockNotice({
        agentControlEnabled: personalBrowserAgentControlEnabled,
        agentError: personalBrowserAgentError,
        agentPhase: personalBrowserAgentPhase,
        surfaceReady: personalBrowserAgentSurfaceReady,
      });
      showStatus(
        agentBlockNotice.message,
        "warning",
        5000,
        agentBlockNotice.action === "retry"
          ? {
              actionLabel: "Retry agent control",
              onAction: () => {
                void personalBrowserRetryAgentControl();
              },
            }
          : agentBlockNotice.action === "resume"
            ? {
                actionLabel: "Resume agent control",
                onAction: () => {
                  void personalBrowserSetAgentControlEnabled(true);
                },
              }
            : undefined,
      );
      return false;
    }
    if (sharedBrowserRouting.kind === "blocked") {
      showStatus(
        "Shared Browser agent control is still connecting. Wait for the browser to be ready before sending this task.",
        "warning",
        5000,
      );
      return false;
    }
    const submitRuntimeOverride =
      queuedRuntimeOverride ??
      personalBrowserRouting.runtimeOverride ??
      sharedBrowserRouting.runtimeOverride;
    // A browser turn runs in this chat's own tab, never on a page another chat
    // left on screen; only a browser that cannot open one keeps the page on
    // screen.
    let chatBrowserTab: BrowserSessionPageTarget | null = null;
    if (useSharedBrowserRuntime && browserLaunchMode !== "new_page") {
      try {
        chatBrowserTab = await resolveSharedBrowserTab?.() ?? null;
        if (!isCurrent()) {
          restore();
          return false;
        }
      } catch (error) {
        showStatus(error instanceof Error ? error.message : String(error), "error", 5000);
        return false;
      }
    }
    const sharedBrowserPageTarget =
      chatBrowserTab ??
      browserPageTarget ??
      (sharedBrowserBindingPage ? toBrowserSessionPageTarget(sharedBrowserBindingPage) : null);
    if (useSharedBrowserRuntime && !sharedBrowserPageTarget) {
      showStatus(
        "Open a page in the browser before sending a browser task. Your message is kept.",
        "warning",
        5000,
      );
      return false;
    }
    const submitMetadata = usePersonalBrowserRuntime
      ? withPersonalBrowserRuntimeExpectations({
          ...(resolvedBaseSubmitMetadata ?? {}),
          browserTransport: "desktop-personal",
        })
      : useSharedBrowserRuntime && submitRuntimeOverride?.runtimeId
        ? buildSharedBrowserSubmitMetadata({
            baseMetadata: resolvedBaseSubmitMetadata,
            browserPageTarget:
              browserLaunchMode === "new_page" ? null : sharedBrowserPageTarget,
            runtimeId: submitRuntimeOverride.runtimeId,
            // A browser turn in this chat keeps the person's OK for the
            // sites of the cards they pressed earlier in it.
            cardSites: pressedBrowserCardSites(activeConversationMessages, currentUserId),
          })
      : resolvedBaseSubmitMetadata;
    const queuedSubmitMetadata = {
      ...(submitMetadata ?? {}),
      agentSelection: {
        active: effectiveTargetAgentHandles,
        mentions:
          agentSelection.mentionedHandles.length > 0
            ? effectiveTargetAgentHandles
            : [],
      },
    };
    const consumeBrowserComposerTarget = () => {
      if (shouldConsumeNewBrowserLaunch) {
        clearPendingBrowserLaunchMode();
      }
    };
    // Steering only delivers text. A learning command needs its own turn
    // even if the primary action was still Steer when Enter was pressed. What
    // a steer can't carry to teammates is sent to them. A goal command is
    // carried out by Studio, which saves the goal: the queue and a running
    // turn would only pass its words on.
    const effectiveIntent = goalCommand ? "send"
      : requestedIntent !== "steer" ? requestedIntent
      : participationRecordOnly || effectiveTargetAgentHandles.length === 0 ||
          (asksWhetherToJoinIn && (carriedImages.length > 0 || workspaceMetadata)) ? "send"
      : learnCommand || artifact?.kind === "browser" || workspaceMetadata ? "queue" : "steer";
    if (jobId && effectiveIntent === "send") {
      setPendingSubmission((pending) => pending && { ...pending, intent: "send" });
    }

    if (effectiveIntent === "queue" || effectiveIntent === "steer") {
      if (carriedImages.length > 0) {
        // Neither the queue nor a running reply takes images.
        showStatus("Wait for the current reply before sending images.", "warning", 4000);
        focusInput();
        return false;
      }
      if (!activeConversationEntry?.controllerId) {
        showStatus(
          "Send the first message normally before using Queue or Steer.",
          "warning",
          4500,
        );
        focusInput();
        return false;
      }
      try {
        const request = buildServerSendQueuePromptBody({
          message: dispatchedMessage,
          composerMessage: messageToSend,
          editorState: submittedEditorState,
          browserPageTarget: shouldApplyBrowserPageTarget ? browserPageTarget : null,
          browserLaunchMode: shouldApplyNewBrowserLaunch ? browserLaunchMode : null,
          targetAgentHandles: effectiveTargetAgentHandles,
          metadata: queuedSubmitMetadata,
          runtimeOverride: submitRuntimeOverride,
          intent: terminalRequest ? "terminal_command" : null,
        });
        if (inFlight.current === submission && !(jobId && effectiveIntent === "steer")) {
          setPendingSubmission({ sendingIn: activeConversationId, intent: effectiveIntent });
        }
        const accepted = await submitSendIntent({
          mode: effectiveIntent,
          request,
          targetAgentHandles: effectiveTargetAgentHandles,
          expectedActiveJobId: effectiveIntent === "steer" ? options?.expectedActiveJobId ?? null : null,
        });
        if (!accepted) {
          restore();
          return false;
        }
      } catch (error) {
        restore();
        showStatus(error instanceof Error ? error.message : String(error), "error", 4500);
        return false;
      }
      consumeBrowserComposerTarget();
      if (composerReleased) return true;
      if (activeConversationId) {
        if (effectiveIntent === "queue") {
          clearComposerAfterQueue(activeConversationId, messageToSend);
        } else {
          clearComposerIfUnchanged(activeConversationId, messageToSend);
        }
      }
      stopTyping();
      focusInput();
      return true;
    }
    if (
      usePersonalBrowserRuntime &&
      !allowWhileBusy &&
      (isAssistantTyping || sendingAttachment) &&
      (sendingAttachment || targetsOverlapActiveRuns(agentSelection.targetHandles))
    ) {
      showStatus(
        "Wait for the current reply before sending a Personal Browser task. Personal Browser tasks are not queued yet.",
        "warning",
        5000,
      );
      return false;
    }
    if (
      (usePersonalBrowserRuntime || useSharedBrowserRuntime) &&
      activeProjectId &&
      submitRuntimeOverride?.runtimeId
    ) {
      const snapshot = await fetchRuntimeStatus({
        projectId: activeProjectId,
        quietOnAbort: true,
      }).catch(() => null);
      const browserRuntimeEntry = snapshot?.runtimes.find(
        (item) => item.runtimeId === submitRuntimeOverride.runtimeId,
      );
      if (!runtimeEntryIsDispatchable(browserRuntimeEntry)) {
        showStatus(
          usePersonalBrowserRuntime
            ? "Personal Browser is still available for manual browsing, but its agent is unavailable. Retry agent control before sending this task."
            : "Shared Browser is visible, but the machine it runs on isn't ready yet. Send this task once it is.",
          "warning",
          5500,
          usePersonalBrowserRuntime && personalBrowserAgentSurfaceReady
            ? {
                actionLabel: "Retry agent control",
                onAction: () => {
                  void personalBrowserRetryAgentControl();
                },
              }
            : undefined,
        );
        return false;
      }
    }

    const pinToBottom = () => {
      if (automatic || (followingAtSend && !shouldAutoScrollRef.current)) {
        return;
      }
      shouldAutoScrollRef.current = true;
      scrollToBottom();
    };

    // The server's queue may take the message although its answer is lost. The
    // one that then waits on this device goes out under the same id.
    const waitsAs = previewId ?? generateUUID();
    const queueCurrentMessage = (editorState: string | null) => {
      enqueueChatSendQueueItem({
        id: waitsAs,
        message: messageToSend,
        editorState,
        targetAgentHandles: effectiveTargetAgentHandles,
        browserPageTarget: shouldApplyBrowserPageTarget ? browserPageTarget : null,
        browserLaunchMode: shouldApplyNewBrowserLaunch ? browserLaunchMode : null,
        metadata: queuedSubmitMetadata,
        runtimeOverride: submitRuntimeOverride,
      });
    };

    const queueMessageToServer = async (): Promise<boolean> => {
      if (!isCurrent()) return false;
      return await enqueueServerSendQueueItem({
        expectedUserId: currentUserId,
        message: dispatchedMessage,
        composerMessage: messageToSend,
        editorState: submittedEditorState,
        browserPageTarget: shouldApplyBrowserPageTarget ? browserPageTarget : null,
        browserLaunchMode: shouldApplyNewBrowserLaunch ? browserLaunchMode : null,
        targetAgentHandles: effectiveTargetAgentHandles,
        metadata: { ...queuedSubmitMetadata, clientMessageId: waitsAs },
        runtimeOverride: submitRuntimeOverride,
        intent: terminalRequest ? "terminal_command" : null,
      });
    };

    const resolveRuntimeAvailable = async () => {
      if (submitRuntimeOverride?.runtimeId) {
        return true;
      }
      let runtimeAvailable = runtimeReady;
      if (
        effectiveMessageRequiresRuntime &&
        runtimeControllerEnabled &&
        activeProjectId &&
        runtimeReady
      ) {
        const snapshot = await fetchRuntimeStatus({
          projectId: activeProjectId,
          quietOnAbort: true,
        }).catch(() => null);
        if (snapshot) {
          const targetRuntimeId = effectiveRuntimeId ?? preferredRuntimeId ?? null;
          if (targetRuntimeId) {
            const entry = snapshot.runtimes.find((item) => item.runtimeId === targetRuntimeId) ?? null;
            runtimeAvailable = runtimeEntryIsReady(entry);
          } else {
            runtimeAvailable = snapshot.runtimes.some((item) => runtimeEntryIsReady(item));
          }
        }
      }
      return runtimeAvailable;
    };

    const bypassesBusySerialization = participationBypassesBusySerialization || goalCommand !== null;
    // Whether the controller queues the turn itself when its agent is at work.
    // A goal's always waits: Resume on the goal bar, pressed while the paused
    // goal's last turn still runs, started a second one beside it.
    const expectedLaneIdle = goalCommand !== null || (!allowWhileBusy && !participationBypassesBusySerialization);
    let runtimeRecovery: ChatSubmitDispatchPayload["runtimeRecovery"];
    const preflight = await runChatSubmitPreflight({
      canFinishLocally,
      activeConversationControllerId: activeConversationEntry?.controllerId ?? null,
      activeConversationId,
      activeConversationVisibility: activeConversationEntry?.visibility ?? null,
      activeOrgId,
      activeProjectId,
      allowWhileBusy: allowWhileBusy || bypassesBusySerialization,
      appendMessages,
      attachedImageCount: carriedImages.length,
      attachmentRefusal: refusedAttachments,
      // Clearing is conditional on the composer still holding the text that was
      // queued — the same match performSubmit and the steer path make. Passing
      // the live composer value instead would always match itself and so wipe
      // whatever the user had typed when the queued message came from somewhere
      // else (a programmatic send like the conversational-undo request, whose
      // text never came from the composer).
      clearQueuedComposerDraft: () => {
        if (!composerReleased && !automatic && !preserveComposer && activeConversationId) {
          clearComposerAfterQueue(activeConversationId, messageToSend);
        }
      },
      clearSubmittedComposerDraft: () => {
        if (!composerReleased && !override && activeConversationId) {
          clearComposerIfUnchanged(activeConversationId, messageToSend);
        }
      },
      consumeBrowserComposerTarget,
      createConversationId: () => createConversation().localId,
      createOrgInvitation,
      credentialsReady: credentialsReady || deviceAi?.connected === true ||
        (personalBrowserRouting.kind === "standard" && targetsConnected?.(effectiveTargetAgentHandles) === true),
      currentUserId,
      focusInput: automatic ? () => {} : focusInput,
      handleOutOfCredits: () => {
        if (!(effectiveMessageNeedsAiAccess && outOfCredits)) {
          return false;
        }
        logAppWarn("Blocked assistant send because credits are exhausted.");
        if (notSent) {
          notSent("credits");
        } else if (!fromComposer || gateShowsForDraft("credits")) {
          openPanelTab("credits", { activate: true });
        }
        return true;
      },
      inputEditorState,
      isAssistantTyping: isAssistantTyping && !goesOutWhileAgentsWork,
      messageRequiresAi: effectiveMessageNeedsAiAccess,
      messageRequiresRuntime: effectiveMessageRequiresRuntime,
      messageToSend,
      onMaybeAutoTitleConversation,
      onPreparedEmailInvite,
      onRecordMessage,
      override,
      pinToBottom,
      queueCurrentMessage,
      queueMessageToServer,
      recoverRuntime: () => {
        // A late status check must not undo a Stop or start a workspace we left.
        if (isCurrent() && stopAtSend === manualStopHold(activeProjectId)) {
          // Turns on a turn engine such as Claude Code wait for their person's
          // own computer, and the dispatch starts nothing for them either
          // (docs/Local-Engine-Turns.md 5.3): a hosted machine would only idle
          // there. A command still runs on one.
          const requested = requestRuntimeRecovery({ hostedMachine: messageNeedsAiAccess || Boolean(terminalRequest) });
          if (requested && preferredRuntimeId && activeProjectId && currentUserId) {
            runtimeRecovery = { projectId: activeProjectId, userId: currentUserId, requested };
          }
        }
      },
      resolveRuntimeAvailable,
      runtimeControllerEnabled,
      sendingAttachment: bypassesBusySerialization ? false : sendingAttachment,
      showCredentialsGate: () => {
        options?.onNeedsAi?.();
        notSent?.(managedAiAllowanceUsedUp ? "allowance" : "ai");
        // A button's message says so itself, whatever draft is in the box.
        if (fromComposer && (!composerReleased || gateShowsForDraft("AI"))) {
          showCredentialsGate();
        }
      },
      showStatus,
      targetAgentHandles: effectiveTargetAgentHandles,
      targetsWaitForBusyAgents,
      trimmed,
    });
    if (preflight.status === "handled") {
      if (preflight.queued) {
        options?.onQueued?.();
      }
      return preflight.submitted;
    }

    if (!isCurrent()) {
      restore();
      return false;
    }
    const { editorState } = preflight;
    if (!composerReleased && !automatic && !preserveComposer) stopTyping();

    // An unchanged waiting message keeps its intended agents. A person
    // can still name someone else when editing a stash or queue entry.
    const targetAgentHandles = pinnedRecipient !== undefined || (override?.targetAgentHandles &&
      (isSentAgainByHand(submitMetadata) || agentSelection.explicitMentionedHandles.length === 0))
      ? effectiveTargetAgentHandles : undefined;
    const invitePromptRequest = await resolvePrivateConversationInvitePrompt({
      activeConversationId,
      browserLaunchMode: shouldApplyNewBrowserLaunch ? browserLaunchMode : null,
      browserPageTarget: shouldApplyBrowserPageTarget ? browserPageTarget : null,
      controllerId,
      editorState,
      imageFiles: carriedImages,
      isPrivateConversation: activeConversationEntry?.visibility === "private",
      listConversationParticipants: listConversationParticipants,
      message: messageToSend,
      expectedLaneIdle,
      clientMessageId: override?.clientMessageId,
    });
    if (!isCurrent()) {
      restore();
      return false;
    }
    if (invitePromptRequest) {
      if (review) {
        showStatus("Invite teammates separately, then send this draft to one agent.", "warning", 4500);
        return false;
      }
      if (usePersonalBrowserRuntime) {
        showStatus(
          "Personal Browser tasks cannot wait for participant confirmation. Finish the invitation first, then send the browser task again.",
          "warning",
          5500,
        );
        return false;
      }
      openInvitePrompt({
        ...invitePromptRequest,
        // A queue item has its own recovery path. Only a draft in the box
        // belongs to this send, including the spaces around the message.
        composerDraft: fromComposer && !notSent && !preserveComposer ? override?.message ?? inputValue : undefined,
        runtimeRecovery,
        onInviteSent: options?.onInviteSent,
        targetAgentHandles,
        onNotSent: notSent,
        preserveComposer,
        workspaceMetadata: workspaceMetadata ?? undefined,
      });
      // From here on: once closed, the question comes back only with Send now.
      hold?.({ reason: "It mentions someone who can’t see this chat yet." });
      consumeBrowserComposerTarget();
      return false;
    }

    // Attach after all queue, invitation and participation paths have returned.
    // The helper is eligible for this message, never an added recipient.
    const choice = options?.partnerChoice;
    const partner = choice && !override && !automatic && requestedIntent === "send" && !options.metadata &&
      !allowWhileBusy && !isAssistantTyping && !sendingAttachment && !carriedImages.length &&
      !reviewDraft && !skillSetupConversation && !workspaceMetadata && !terminalRequest &&
      !personalBrowserActive && !sharedBrowserActive && !shouldApplyBrowserPageTarget && !shouldApplyNewBrowserLaunch &&
      !baseSubmitMetadata.mentionedUserIds && messageRequiresAi && participationPreflight.mode === "unchanged" &&
      currentUserId && activeProjectId && choice.draftKey === JSON.stringify([currentUserId, activeProjectId, activeConversationId]) &&
      choice.primaryHandle === partnerPrimary(messageToSend, agentSelection)
      ? choice.request : undefined;
    const sent = await performSubmit({
      // A local queue drain manages its own copy. Keep the untrimmed
      // composer text for recovery, including sends that carry images.
      ...(fromComposer ? { recoverDraft: true } : {}),
      onNotSent: notSent,
      composerReleased,
      message: dispatchedMessage,
      composerMessage: fromComposer ? override?.message ?? inputValue : messageToSend,
      editorState,
      imageFiles: carriedImages,
      metadata: partner ? { ...submitMetadata, automaticPartner: partner } : submitMetadata,
      ...(targetAgentHandles ? { targetAgentHandles } : {}),
      runtimeOverride: submitRuntimeOverride,
      runtimeRecovery,
      expectedLaneIdle,
      clientMessageId: override?.clientMessageId ?? previewId,
      automatic,
      ...(preserveComposer ? { preserveComposer: true } : {}),
      ...(followingAtSend && !shouldAutoScrollRef.current ? { preserveReadingPosition: true } : {}),
    });
    if (!sent) {
      // An attachment upload failed, or the controller refused it because a
      // turn engine can't take it, and the draft is back in the composer: it
      // keeps the browser page or new-page launch it was aimed at.
      return false;
    }
    if (reviewerHandle && !override && !automatic && requestedIntent === "send" &&
        draft?.targetAgentId && draft.mode !== "feedback" && named?.length === 1 && named[0] === reviewerHandle &&
        effectiveTargetAgentHandles.length === 1 && effectiveTargetAgentHandles[0] === reviewerHandle) {
      rememberReviewer(currentUserId, activeProjectId, draft.targetAgentId);
    }
    consumeBrowserComposerTarget();
    return true;
  }, [
    activeConversationEntry?.controllerId,
    activeConversationEntry?.threadKind,
    activeConversationEntry?.visibility,
    activeConversationId,
    activeConversationMessages,
    reviewDraft,
    reviewerHandle,
    supportsReview,
    activeOrgId,
    activeProjectId,
    appendMessages,
    attachmentRefusal,
    broadcastTyping,
    browserSessionOpen,
    clearComposerAfterQueue,
    clearComposerIfUnchanged,
    recoverDraft,
    clearPendingBrowserLaunchMode,
    composerArtifact,
    composerAwareness,
    browserPrivacy,
    composerBrowserTransport,
    createConversation,
    createOrgInvitation,
    credentialsReady,
    targetsConnected,
    managedAiAllowanceUsedUp,
    currentUserId,
    effectiveRuntimeId,
    enqueueChatSendQueueItem,
    enqueueServerSendQueueItem,
    fetchRuntimeStatus,
    focusInput,
    followUpJobId,
    pendingSteer,
    hasHiddenBrowserSession,
    humanPeerContext,
    imageFiles,
    isAssistantTyping,
    draftMayBeForTeammates,
    inputEditorState,
    inputValue,
    invitePrompt,
    leaveOpenedMessage,
    listConversationParticipants,
    localTypingStateRef,
    onMaybeAutoTitleConversation,
    onPreparedEmailInvite,
    onRecordMessage,
    openInvitePrompt,
    openPanelTab,
    outOfCredits,
    pendingBrowserLaunchMode,
    pendingTypingBroadcastRef,
    performSubmit,
    personalBrowserShown,
    personalBrowserAi,
    personalBrowserAgentControlEnabled,
    personalBrowserAgentError,
    personalBrowserAgentPhase,
    personalBrowserAgentSurfaceReady,
    personalBrowserRetryAgentControl,
    personalBrowserRuntimeOverride,
    personalBrowserSetAgentControlEnabled,
    preferredBrowserPage,
    preferredRuntimeId,
    revealAiGatesForCurrentDraft,
    requestRuntimeRecovery,
    resolveGroupParticipationBeforeSubmit,
    resolvePromptAgentTargets,
    routeManualMessage,
    resolveSharedBrowserTab,
    runtimeControllerEnabled,
    runtimeReady,
    scrollToBottom,
    sendingAttachment,
    sharedBrowserShown,
    sharedBrowserBindingPage,
    sharedBrowserRuntimeId,
    showCredentialsGate,
    showNotice,
    shouldAutoScrollRef,
    skillSetupConversation,
    submitSendIntent,
    targetsOverlapActiveRuns,
    targetsRunOnTurnEngines,
    targetsWaitForBusyAgents,
  ]);

  const submitMessage = useCallback<SubmitMessageFn>(async (override, options) => {
    const submission: Submission = {};
    submission.done = submitMessageOnce(submission, override, options);
    try {
      return await submission.done;
    } finally {
      if (inFlight.current === submission) {
        inFlight.current = null;
        setPendingSubmission(null);
      }
    }
  }, [submitMessageOnce]);

  const handleCancelActiveTerminalCommand = useCallback(async () => {
    if (!activeConversationId) {
      showStatus("Open a conversation before cancelling terminal commands.", "warning", 3500);
      return;
    }

    const controllerId = activeConversationEntry?.controllerId ?? null;
    if (!controllerId) {
      showStatus("Run is still initializing. Try cancelling again in a moment.", "warning", 3500);
      return;
    }

    try {
      const canceledRunIds =
        (await interruptConversationRuns({
          conversationId: controllerId,
          reason: "Terminal command cancelled by user",
          accessToken: null,
        })) ?? [];

      if (canceledRunIds.length > 0) {
        showStatus("Terminal command cancelled.", "info", 2500);
        return;
      }

      showStatus("No active run was available to cancel.", "warning", 3500);
    } catch (error) {
      console.warn("[chat] failed to interrupt active run", error);
      showStatus("Unable to cancel terminal command right now.", "error", 4500);
    }
  }, [
    activeConversationEntry?.controllerId,
    activeConversationId,
    interruptConversationRuns,
    showStatus,
  ]);

  const outgoing = pendingSubmission?.sendingIn === activeConversationId ? pendingSubmission.outgoing : undefined;
  return {
    handleCancelActiveTerminalCommand,
    pendingUserMessage: outgoing && outgoing.projectId === activeProjectId && outgoing.message.authorId === currentUserId
      ? outgoing.message : null,
    submissionPending: pendingSubmission !== null,
    followUpJobId,
    sendingMessage: pendingSubmission?.sendingIn === activeConversationId && !pendingSubmission.intent,
    sendingIntent: pendingSubmission?.sendingIn === activeConversationId ? pendingSubmission.intent : undefined,
    submitMessage,
  };
}
