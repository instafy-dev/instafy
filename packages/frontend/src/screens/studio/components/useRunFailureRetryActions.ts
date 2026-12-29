import { useCallback, useMemo, useRef, useState } from "react";
import { agentPromptSegment } from "../../../conversations/agentHandoff";
import { readPromptAgentReview, readReviewSourceId, type AgentReview } from "../../../conversations/agentReview";
import { extractAtMentionHandles } from "../../../conversations/assistantMentions";
import { carriedChoiceAnswer, isChoiceAnswer } from "../../../conversations/choiceAnswer";
import {
  automaticGoalStepGoalId,
  isAutomaticGoalStep,
  type ConversationGoal,
} from "../../../conversations/conversationGoals";
import {
  buildRunFailureRetryMetadata,
  isRunFailurePromptSharedWithOtherRuns,
  messageAgentHandle,
  promptMetadataRecords,
  promptTargetAgentHandles,
  retryInputRecovery,
  resolveRunFailurePresentation,
  runFailureRecovery,
  isRunFailureRetryQueued,
  isRunFailureRetrySuperseded,
  resolveLinkedRunPrompt,
  turnEngineTurnOwner,
  type TurnEngineTurnOwner,
} from "../../../conversations/runFailurePresentation";
import {
  claimAutoRetryForPromptSentFromThisPage,
  didSendFailForPromptSentFromThisPage,
  readRetrySentFromThisPage,
  wasRunStartedByPromptSentFromThisPage,
} from "../../../conversations/sentPromptRegistry";
import type { StatusIntent } from "../../../status/StatusProvider";
import type { RunRecord } from "../../../types";
import type { ChatMessage } from "../types";
import { readBrowserHandBackOf } from "./browserHandBack";
import { extractAgentIdentityFromMetadata, extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { readBrowserRequestOf } from "./browserRequest";
import { pluginSetupCatalog } from "./connectorOffer";
import { installedSkillRetry } from "./skillSetupProgress";
import { isLetOctoContinuePrompt } from "./useBrowserHumanInput";
import type { ChatSubmitOverride } from "./chatSubmitPlanning";
import type { RunFailureRetryContextValue } from "./RunFailureNotice";
import { useRunFailureAutoRetry } from "./useRunFailureAutoRetry";

const NO_QUEUED_SENDS: ReadonlyArray<{ metadata?: Record<string, unknown> | null }> = [];

/**
 * What Try again on a hand-back says when it cannot send the hand-back again:
 * the controller refused it (someone wrote after its browser turn, that turn
 * is over half an hour old, or it was someone else's), or this panel cannot
 * send one.
 */
const HAND_BACK_NOT_SENT_AGAIN = "Octo can't try this again from here. Ask Octo to continue instead.";

/** How a resend asks the panel's submit to behave. */
export type RunFailureResendOptions = {
  pluginSetupCatalog?: readonly string[];
  /**
   * Set on the automatic resend: the send leaves the composer, its staged
   * attachments, focus, the scroll position and browser targeting alone.
   */
  automatic?: boolean;
  /** Called when the resend was queued behind a busy agent instead of sent. */
  onQueued?: () => void;
};

/**
 * What the failed-run cards in a chat panel act on: the manual "Try again",
 * the automatic retry and its countdown, and whether a card was already
 * retried.
 *
 * A manual retry sends only the failed agent's unambiguous instruction
 * through the normal submit flow, so a busy agent routes the resend into the server send
 * queue. Every resend names the failure it retries in its metadata
 * ({@link buildRunFailureRetryMetadata}), which is what retires that card's
 * "Try again", also after a reload. A resend still waiting in a send queue
 * (`queuedSends`, whose items keep that metadata, also after a reload) counts
 * too. The local set covers the moment between an accepted resend (sent, or
 * queued behind a busy agent) and the resent message showing up in
 * `messages` or `queuedSends`. A resend the controller did not take (its
 * dispatch failed) retires nothing: its local copy keeps the link, but the
 * card keeps its "Try again".
 *
 * A failed turn of a turn engine is sent again by hand as any failure is, to
 * the same agent and so to that engine again, and never automatically
 * (docs/Local-Engine-Turns.md 11.14, useRunFailureAutoRetry).
 */
export function useRunFailureRetryActions({
  messages,
  queuedSends = NO_QUEUED_SENDS,
  conversationKey,
  currentUserId,
  includedSkillPacks,
  chatClientSessionId,
  isAssistantTyping,
  autoRetryEnabled = true,
  submit,
  resendBrowserRequest,
  showStatus,
  onConnectAi,
  onStartNewMessage,
  mentionableAgentHandles,
  resolvePromptAgentTargets,
  humanLabelByUserId,
  runs,
  goal,
}: {
  messages: ChatMessage[];
  /** Sends waiting in the local and controller send queues. */
  queuedSends?: ReadonlyArray<{ metadata?: Record<string, unknown> | null }>;
  conversationKey: string | null;
  currentUserId: string | null;
  includedSkillPacks?: readonly { name: string }[];
  chatClientSessionId: string | null;
  isAssistantTyping: boolean;
  /**
   * False where the cards cannot show a countdown, its Cancel or the
   * "Trying again automatically" state (the read-only run trace): nothing is
   * resent automatically there, and a countdown already running is dropped.
   */
  autoRetryEnabled?: boolean;
  /**
   * The panel's submit. Resolves to whether the message was sent; a message
   * queued behind a busy agent resolves `false` and calls `onQueued` first.
   */
  submit: (override: ChatSubmitOverride, options?: RunFailureResendOptions) => Promise<boolean>;
  /**
   * Sends a browser card's task again for a failed continuation of it,
   * presses Let Octo continue again for a failed turn a press started, or
   * sends a hand-back again for a failed hand-back (its claim on the browser
   * turn and Studio's words), with the given retry metadata. Resolves to
   * whether it went out. Without it, none is resent here: its shown text is
   * only a notice or the button's words. A hand-back that did not go out
   * withdraws the card's Try again, with one plain line: the controller
   * refuses it again for the same reason.
   */
  resendBrowserRequest?: (promptMessage: ChatMessage, retryMetadata: Record<string, unknown>) => Promise<boolean>;
  showStatus: (message: string, intent?: StatusIntent, durationMs?: number) => void;
  onConnectAi?: () => void;
  onStartNewMessage?: RunFailureRetryContextValue["onStartNewMessage"];
  mentionableAgentHandles?: readonly string[];
  resolvePromptAgentTargets?: (
    prompt: string, options: { updateSticky: false },
  ) => { targetHandles: string[] };
  /** The names the chat shows for people, by user id: what a turn-engine turn's teammates read. */
  humanLabelByUserId?: ReadonlyMap<string, string>;
  /**
   * The space's runs, by id: whose turn a turn-engine turn is, by the person
   * its run names, also when no person wrote its prompt (an automation's).
   */
  runs?: Readonly<Record<string, RunRecord>> | null;
  /** The chat's goal, which Try again under a failed step of it goes on with. */
  goal?: Pick<ConversationGoal, "id" | "status"> | null;
}): RunFailureRetryContextValue {
  const [pendingRetryKey, setPendingRetryKey] = useState<string | null>(null);
  const retryInFlightRef = useRef(false);
  const [retriedFailureIds, setRetriedFailureIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const markRetried = useCallback((failureMessageId: string) => {
    setRetriedFailureIds((current) =>
      current.has(failureMessageId) ? current : new Set(current).add(failureMessageId),
    );
  }, []);
  // Failures whose Try again cannot send their prompt again (a hand-back the
  // controller refused): the card offers neither Try again nor Retried.
  const [withdrawnFailureIds, setWithdrawnFailureIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const withdrawRetry = useCallback((failureMessageId: string) => {
    setWithdrawnFailureIds((current) =>
      current.has(failureMessageId) ? current : new Set(current).add(failureMessageId),
    );
  }, []);
  const isRetryWithdrawn = useCallback(
    (failureMessage: ChatMessage) => withdrawnFailureIds.has(failureMessage.id),
    [withdrawnFailureIds],
  );
  // The failed send is recorded in the registry, which React does not watch:
  // a new set makes the cards ask isRetrySuperseded again.
  const markNotRetried = useCallback((failureMessageId: string) => {
    setRetriedFailureIds((current) => {
      const next = new Set(current);
      next.delete(failureMessageId);
      return next;
    });
  }, []);

  // Nearest-message fallback is useful for layout. It cannot establish
  // ownership, or authorize replay of a teammate's intervening note.
  const linkedPrompt = useCallback((message: Pick<ChatMessage, "id" | "timestamp" | "metadata" | "promptId">) => {
    const runId = extractRunIdFromMetadata(message.metadata);
    const promptId = message.promptId ?? (runId ? runs?.[runId]?.promptId : null);
    return resolveLinkedRunPrompt(messages, { ...message, promptId }, wasRunStartedByPromptSentFromThisPage);
  }, [messages, runs]);

  /**
   * Whose turn-engine turn a message belongs to: the person its run names,
   * else the author of the prompt that started it, by
   * {@link turnEngineTurnOwner}. Null when the chat cannot tell, which every
   * card and line words for everyone else.
   */
  const turnEngineOwnerOf = useCallback(
    (message: Pick<ChatMessage, "id" | "timestamp" | "metadata" | "promptId">): TurnEngineTurnOwner | null => {
      const runId = extractRunIdFromMetadata(message.metadata);
      return turnEngineTurnOwner(
        {
          runMetadata: runId ? runs?.[runId]?.metadata ?? null : null,
          prompt: linkedPrompt(message),
        },
        { currentUserId, nameOf: (userId) => humanLabelByUserId?.get(userId) },
      );
    },
    [currentUserId, humanLabelByUserId, linkedPrompt, runs],
  );

  // The final dispatch resolves mentions again from the text. Narrow both
  // the text and the target, so neither that path nor a queued send can
  // replay another agent's step. Never guess when the parts overlap.
  const retryPlan = useCallback((failure: ChatMessage, automatic = false) => {
    const prompt = linkedPrompt(failure);
    const presentation = resolveRunFailurePresentation({ ...failure, assumeFailed: true });
    const recovery = presentation && runFailureRecovery(presentation, failure);
    const research = failure.metadata?.evidenceCheck === "answer";
    if (!prompt || !turnEngineOwnerOf(failure)?.isViewer ||
        (prompt.authorId && prompt.authorId !== currentUserId) ||
        (research ? automatic || recovery !== "draft" : recovery && recovery !== "retry")) return null;
    // Nobody wrote a goal's next step, so there are no words to send again:
    // Try again goes on with the goal, as the goal's own bar does, while the
    // chat still has that goal and it is not over.
    if (isAutomaticGoalStep(prompt)) {
      if (automatic || !goal || goal.id !== automaticGoalStepGoalId(prompt) ||
          goal.status === "completed" || goal.status === "canceled") return null;
      return { prompt, text: "/goal resume", handle: undefined, input: null, review: undefined };
    }

    const original = promptTargetAgentHandles(prompt);
    const handle = messageAgentHandle(failure) || (original.size === 1 ? [...original][0] : undefined);
    if (handle && mentionableAgentHandles && !mentionableAgentHandles.includes(handle)) return null;
    if (handle && original.size && !original.has(handle)) return null;
    const allowed = new Set([...(mentionableAgentHandles ?? extractAtMentionHandles(prompt.content)), ...original]);
    if (handle) allowed.add(handle);
    const mentions = extractAtMentionHandles(prompt.content, allowed);
    const shared = mentions.length > 1 || isRunFailurePromptSharedWithOtherRuns({
      conversationMessages: messages,
      promptMessage: prompt,
      failureMessage: failure,
    });
    let text = prompt.content;
    if (shared) {
      if (automatic || !handle) return null;
      const segment = agentPromptSegment(text, handle, allowed);
      if (!segment) return null;
      text = segment;
    } else if (!isChoiceAnswer(prompt.metadata)) {
      if (handle && mentions.length && mentions[0] !== handle) return null;
      // An untagged follow-up may now route to a different sticky agent.
      // Automatic retries must repeat the exact words to fold into the turn.
      const current = resolvePromptAgentTargets?.(text, { updateSticky: false }).targetHandles;
      if (current && (current.length > 1 || (handle && current[0] !== handle))) {
        if (automatic || !handle || mentions.length || text.trimStart().startsWith("/")) return null;
        text = `@${handle} ${text}`;
      }
    }
    const browserContinuation = !!readBrowserRequestOf(prompt) || !!readBrowserHandBackOf(prompt) ||
      isLetOctoContinuePrompt(prompt);
    // A review can only repeat as the same single targeted request. A
    // missing or ambiguous link must never turn it into a plain resend.
    const review = readPromptAgentReview(prompt.metadata);
    const failedAgent = extractAgentIdentityFromMetadata(failure.metadata);
    const retryReview = review?.targetAgentId && !automatic && !shared && !browserContinuation &&
        (!failedAgent?.id || failedAgent.id === review.targetAgentId) &&
        !isChoiceAnswer(prompt.metadata) && handle && mentions.length === 1 && mentions[0] === handle &&
        text.match(/^@([a-z0-9_-]+)(?:\s|$)/i)?.[1]?.toLowerCase() === handle
      ? review : undefined;
    const missing = retryInputRecovery(prompt, browserContinuation, !!retryReview);
    const input = missing ? {
      guidance: missing.guidance,
      draft: missing.restoreText && !review ? text : undefined,
    } : research ? {
      guidance: "Choose a helper again if you want a second opinion.",
      draft: text,
    } : null;
    if (!automatic && !input && !shared && !browserContinuation) {
      const setup = installedSkillRetry(messages, failure, text);
      if (setup) {
        if ("guidance" in setup) return { prompt, text, handle, input: setup, review: undefined };
        text = setup.command;
      }
    }
    return { prompt, text, handle: automatic ? undefined : handle, input, review: retryReview };
  }, [currentUserId, goal, linkedPrompt, mentionableAgentHandles, messages, resolvePromptAgentTargets, turnEngineOwnerOf]);
  const canRetryPrompt = useCallback((message: ChatMessage) => retryPlan(message)?.input === null, [retryPlan]);
  const retryInputOf = useCallback((message: ChatMessage) => retryPlan(message)?.input ?? null, [retryPlan]);

  /**
   * Resolves to whether the resend can still start a run: it was sent and
   * started one, or it was queued to go out later. Every resend that went
   * out (sent or queued) retires the card; one the controller did not take
   * leaves its "Try again".
   */
  const resend = useCallback(
    async (
      failureMessage: ChatMessage,
      plan: { prompt: ChatMessage; text: string; handle?: string; review?: AgentReview },
      { automatic = false }: { automatic?: boolean } = {},
    ) => {
      let queued = false;
      const { prompt: promptMessage, text: promptText, handle } = plan;
      const sourceId = readReviewSourceId(promptMessage.metadata);
      // Reuse the original resource, including its file revision or model transform.
      // The current composer and its open browser belong to a different message.
      const records = promptMetadataRecords(promptMessage.metadata);
      const { artifactContext, artifactAwareness } = records
        .find(record => record.artifactContext != null || record.artifactAwareness != null) ?? {};
      // Only repeat the original hint on the same plain request. Rebuild it
      // from today's catalog and let submit check the current conversation.
      const offered = records.find(record => Array.isArray(record.pluginSetupCatalog))?.pluginSetupCatalog;
      const catalog = Array.isArray(offered) && currentUserId && promptMessage.authorId === currentUserId &&
        promptText === promptMessage.content && promptTargetAgentHandles(promptMessage).size === 1 &&
        !plan.review && !sourceId && !isChoiceAnswer(promptMessage.metadata)
        ? pluginSetupCatalog(promptText, includedSkillPacks).filter(id => offered.includes(id)) : [];
      const submitted = await submit(
        {
          message: promptText,
          ...(handle ? { targetAgentHandles: [handle] } : {}),
          editorState: null,
          metadata: {
            ...buildRunFailureRetryMetadata(failureMessage, { automatic }),
            ...carriedChoiceAnswer(promptMessage?.metadata),
            ...(sourceId ? { reviewOfMessageId: sourceId } : {}),
            ...(artifactContext != null ? { artifactContext } : {}),
            ...(artifactAwareness != null ? { artifactAwareness } : {}),
            ...(plan.review ? { agentReview: plan.review } : {}),
          },
        },
        {
          automatic,
          ...(catalog.length ? { pluginSetupCatalog: catalog } : {}),
          onQueued: () => {
            queued = true;
          },
        },
      );
      if (queued) {
        markRetried(failureMessage.id);
        return true;
      }
      if (!submitted) {
        return false;
      }
      // Sent: the submit path recorded what became of it. Its dispatch (or
      // recording) may have failed, and group participation may have only
      // recorded it, which starts no run.
      const outcome = readRetrySentFromThisPage(failureMessage.id);
      if (outcome === "failed") {
        markNotRetried(failureMessage.id);
        return false;
      }
      markRetried(failureMessage.id);
      return outcome === "started_run";
    },
    [currentUserId, includedSkillPacks, markNotRetried, markRetried, submit],
  );

  const isRetrySuperseded = useCallback(
    (failureMessage: ChatMessage) =>
      retriedFailureIds.has(failureMessage.id) ||
      isRunFailureRetryQueued({ queuedSends, failureMessage }) ||
      isRunFailureRetrySuperseded({
        conversationMessages: messages,
        failureMessage,
        isUnsent: didSendFailForPromptSentFromThisPage,
      }),
    [messages, queuedSends, retriedFailureIds],
  );

  const requestRetry = useCallback(
    async (failureMessage: ChatMessage) => {
      // A second press before the pending state renders, or on a card whose
      // prompt was already sent or queued again, must not send it twice.
      if (retryInFlightRef.current || isRetrySuperseded(failureMessage)) {
        return;
      }
      const plan = retryPlan(failureMessage);
      if (!plan || plan.input) {
        showStatus(plan?.input?.guidance ?? "Couldn't find the original message to send again.", "warning", 4000);
        return;
      }
      const promptMessage = plan.prompt;
      // A continuation of a browser card shows a one-line notice in place of
      // the task it sent, a press of Let Octo continue the button's words in
      // place of its prompt, and a hand-back is stored with words of its own
      // in place of its claim on the browser turn: Try again sends that task
      // again, presses the button again, or sends the hand-back again. Never
      // those words, which alone would reach Octo as a chat turn with no
      // page, or as the person's request with nothing the browser turn found.
      const browserCard = readBrowserRequestOf(promptMessage) !== null;
      const handBack = readBrowserHandBackOf(promptMessage) !== null;
      const browserContinuation = browserCard || handBack || isLetOctoContinuePrompt(promptMessage);
      if (browserContinuation && !resendBrowserRequest) {
        if (handBack) {
          showStatus(HAND_BACK_NOT_SENT_AGAIN, "warning", 6000);
        } else {
          showStatus(
            browserCard ? "Open the browser from Octo's message to try again." : "Open the browser to try again.",
            "warning",
            4000,
          );
        }
        return;
      }
      // Retried by hand, so never also automatically: this uses up the
      // prompt's automatic retry for the page, which a remount or another
      // panel does not get back.
      claimAutoRetryForPromptSentFromThisPage(promptMessage);
      retryInFlightRef.current = true;
      setPendingRetryKey(failureMessage.id);
      try {
        if (browserContinuation && resendBrowserRequest) {
          const sent = await resendBrowserRequest(promptMessage, buildRunFailureRetryMetadata(failureMessage));
          if (sent) {
            if (readRetrySentFromThisPage(failureMessage.id) === "failed") markNotRetried(failureMessage.id);
            else markRetried(failureMessage.id);
          } else if (handBack) {
            // The controller said no, in its own words, which the chat does
            // not show (browserHandBackSender): pressed again, it says no again.
            showStatus(HAND_BACK_NOT_SENT_AGAIN, "warning", 6000);
            withdrawRetry(failureMessage.id);
          }
        } else {
          await resend(failureMessage, plan);
        }
      } finally {
        retryInFlightRef.current = false;
        setPendingRetryKey(null);
      }
    },
    [isRetrySuperseded, markNotRetried, markRetried, resend, resendBrowserRequest, retryPlan, showStatus, withdrawRetry],
  );

  // The automatic re-dispatch shares the resend but deliberately does NOT touch
  // pendingRetryKey; that state is the manual "Try again" in-flight signal, and
  // the auto path presents its own calm states via the hook below.
  const autoRetry = useCallback(
    ({ failureMessage }: { failureMessage: ChatMessage }) => {
      const plan = retryPlan(failureMessage, true);
      return plan && !plan.input ? resend(failureMessage, plan, { automatic: true }) : Promise.resolve(false);
    },
    [resend, retryPlan],
  );
  const { autoRetryingKey, scheduledAutoRetry, cancelScheduledAutoRetry } = useRunFailureAutoRetry({
    messages,
    conversationKey,
    currentUserId,
    chatClientSessionId,
    // Busy while the assistant is producing output or a manual resend is in
    // flight; do not stack an automatic retry on top of an active run. Off
    // entirely where the cards cannot show or cancel a countdown.
    isBusy: !autoRetryEnabled || isAssistantTyping || pendingRetryKey !== null,
    isRetrySuperseded,
    autoRetry,
  });

  return useMemo<RunFailureRetryContextValue>(
    () => ({
      pendingRetryKey,
      requestRetry,
      canRetryPrompt,
      retryInputOf,
      onStartNewMessage,
      autoRetryingKey,
      scheduledAutoRetry,
      cancelAutoRetry: cancelScheduledAutoRetry,
      isRetrySuperseded,
      isRetryWithdrawn,
      onConnectAi,
      turnEngineOwnerOf,
    }),
    [
      autoRetryingKey,
      cancelScheduledAutoRetry,
      isRetrySuperseded,
      isRetryWithdrawn,
      onConnectAi,
      onStartNewMessage,
      canRetryPrompt,
      retryInputOf,
      pendingRetryKey,
      requestRetry,
      scheduledAutoRetry,
      turnEngineOwnerOf,
    ],
  );
}
