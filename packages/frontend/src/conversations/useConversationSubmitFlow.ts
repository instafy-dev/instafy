import { useCallback, useMemo, useRef } from "react";
import {
  controllerClient,
} from "../sdk/instafy";
import { generateUUID } from "../utils/uuid";
import { isRecord } from "../utils/isRecord";
import { LOCAL_CAPABILITY_DEFINITIONS } from "../capabilities/localCapabilityCatalog";
import { resolveSingleLocalCapabilityHandleForPrompt } from "../capabilities/localCapabilityRuntime";
import { getChatClientSessionId } from "./chatClientIdentity";
import { isChoiceAnswer, readChoiceAnswerAgentHandle } from "./choiceAnswer";
import { getOpeningUserMessage, shouldAutoTitleConversation } from "./conversationAutoTitle";
import {
  resolvePromptAgentSelection,
  startsWithAssistantMention,
} from "./assistantMentions";
import { runLocalCapabilityConversationFlow } from "./localCapabilityConversationFlow";
import { parseTerminalCommandRequest } from "./terminalCommand";
import { createConversationTaskQueue } from "./conversationTaskQueue";
import {
  buildGroupParticipationMetadata,
  buildUnavailableGroupParticipationMetadata,
  isSentAgainByHand,
  readGroupParticipationDecision,
  readGroupParticipationPreflightStatus,
  resolveGroupParticipationReplyTargets,
  shouldResolveAmbientGroupParticipation,
  withGroupParticipationPreflightMetadata,
  type ConversationGroupParticipationPreflightInput,
  type ConversationGroupParticipationPreflightResult,
} from "./groupParticipation";
import {
  buildLocalCapabilityAssistantPromptContextMetadata,
  type BuiltInAssistantHandle,
  type BuiltInAssistantPromptContextMetadata,
  getDefaultAssistantHandle,
  resolveBuiltInAssistantHandle,
  resolveLocalCapabilityAssistantHandle,
} from "../assistants/localBuiltInAssistantCatalog";
import {
  buildConversationClientMetadata,
  createConversationMessage,
  patchConversationMessageMetadata,
  resolveSubmittedImageFiles,
  uploadConversationAttachments,
} from "./conversationSubmitHelpers";
import {
  ChatAttachmentUploadError,
  describeChatAttachmentUploadError,
  isChatAttachmentUploadError,
  removeChatAttachments,
} from "../lib/chatAttachments";
import { withRuntimeExpectations } from "./conversationRuntimeExpectations";
import {
  activeGoalPromptMetadata,
  applyGoalCommand,
  createConversationGoalMetadataPatch,
  isPlainGoalResume,
  parseGoalCommand,
  resolveGoalCommandDispatch,
} from "./conversationGoals";
import type {
  SubmitConversationOptions,
  SubmitConversationRuntimeOverride,
  UseConversationSubmitFlowArgs,
} from "./conversationSubmitTypes";
import {
  recordRunsStartedByPromptSentFromThisPage,
  recordSendFailedForPromptSentFromThisPage,
  rememberPromptSentFromThisPage,
} from "./sentPromptRegistry";
import { useConversationAutoTitle } from "./useConversationAutoTitle";
import { useConversationControllerDispatch } from "./useConversationControllerDispatch";
import { parseLearnCommand } from "./learnCommand";
import { ReviewRefused } from "./agentReview";
import { TurnEngineSendRefusedError } from "./turnEngineSendRefusal";
import { withUserMentionMetadata } from "./userMentions";

export type {
  SubmitConversationOptions,
  SubmitConversationRuntimeOverride,
} from "./conversationSubmitTypes";

const {
  resolveParticipation: resolveControllerConversationParticipation,
  updateMetadata: updateControllerConversationMetadata,
} = controllerClient.conversations;

type RuntimeDispatchOverride = SubmitConversationRuntimeOverride | null;

const GLOBAL_AGENT_COLLABORATION_SKILL_PATH =
  ".agents/skills/instafy-agent-collaboration/SKILL.md";

function isDedicatedAgentThreadHandle(handle: string): boolean {
  const resolved = resolveBuiltInAssistantHandle(handle);
  return resolved === null || resolved === getDefaultAssistantHandle();
}

/**
 * Build the assistant capability context that rides along with a cloud prompt.
 *
 * Resolves target handles against the full local-capability assistant
 * registry, so capability-only feature modules contribute their catalogs
 * without requiring the public application to know their identities.
 */
export function buildAssistantCapabilityContextForTargets(
  targetHandles: readonly string[],
): BuiltInAssistantPromptContextMetadata | null {
  const resolvedHandles = targetHandles
    .map((handle) => resolveLocalCapabilityAssistantHandle(handle))
    .filter((handle): handle is BuiltInAssistantHandle => handle !== null);
  return buildLocalCapabilityAssistantPromptContextMetadata(
    resolvedHandles,
    LOCAL_CAPABILITY_DEFINITIONS,
  );
}

// The removed "Auto-save assistant file changes" setting stored its choice
// here. Runtimes ignore an off choice, so it is cleared on the next prompt.
const RETIRED_GIT_AUTO_SYNC_STORAGE_KEY = "instafy.git.autoSyncAfterApply";

function forgetRetiredGitAutoSyncPreference(): void {
  try {
    window.localStorage.removeItem(RETIRED_GIT_AUTO_SYNC_STORAGE_KEY);
  } catch {
    // Storage can be unavailable (private windows, blocked site data).
  }
}

export function useConversationSubmitFlow({
  conversations,
  activeConversation,
  activeProjectId,
  currentUserId,
  preferredRuntimeId,
  runtimeStatuses,
  effectiveRuntimeId,
  effectiveRuntimeSource,
  showStatus,
  createConversation,
  selectConversation,
  markConversationRead,
  setConversationDraft,
  setConversationControllerId,
  setConversationTitle,
  setConversationGoal,
  appendMessages,
  removeUnsentMessage,
  updateMessage,
  linkRunToConversation,
  beginConversationDispatch,
  endConversationDispatch,
}: UseConversationSubmitFlowArgs) {
  const chatClientSessionId = useMemo(() => getChatClientSessionId(), []);
  // Whom the person is talking to in each chat, as they said on this page:
  // empty for the chat's own agents.
  const stickyMentionedAgentByConversationRef = useRef<Map<string, string>>(new Map());
  const localCapabilityFlowQueueRef = useRef(createConversationTaskQueue());

  const {
    resolveProjectId,
    ensureConversation,
    handleCreateConversation,
    handleInputChange,
    ensureControllerConversationId,
    sendPromptToController,
    recordMessageToController,
    pendingAgentEvaluationRunIdsRef,
  } = useConversationControllerDispatch({
    conversations,
    activeConversation,
    activeProjectId,
    currentUserId,
    preferredRuntimeId,
    runtimeStatuses,
    effectiveRuntimeId,
    effectiveRuntimeSource,
    showStatus,
    createConversation,
    selectConversation,
    markConversationRead,
    setConversationDraft,
    setConversationControllerId,
    appendMessages,
    linkRunToConversation,
    beginConversationDispatch,
    endConversationDispatch,
  });

  const { maybeAutoTitleConversation, queueAutoTitleConversation } =
    useConversationAutoTitle({
      conversations,
      currentUserId,
      resolveProjectId,
      ensureControllerConversationId,
      setConversationTitle,
    });

  const resolveGroupParticipationBeforeSubmit = useCallback(
    async (
      input: ConversationGroupParticipationPreflightInput,
    ): Promise<ConversationGroupParticipationPreflightResult> => {
      const unchanged = (): ConversationGroupParticipationPreflightResult => ({
        mode: "unchanged",
        metadata: input.metadata,
      });
      if (input.hasBrowserTask) {
        return {
          mode: "unchanged",
          metadata: withGroupParticipationPreflightMetadata(
            input.metadata,
            "bypassed",
          ),
        };
      }
      const projectId = resolveProjectId();
      if (
        !projectId ||
        input.hasTerminalCommand ||
        input.displayPrompt.trimStart().startsWith("/")
      ) {
        return unchanged();
      }

      const conversation =
        conversations.find((entry) => entry.localId === input.conversationId) ??
        activeConversation ??
        ensureConversation();
      const aiOverride = startsWithAssistantMention(input.displayPrompt);
      const { replyToOcto, replyToHuman } = resolveGroupParticipationReplyTargets(
        input.metadata,
        conversation.messages,
        getDefaultAssistantHandle(),
      );
      const shouldResolve = shouldResolveAmbientGroupParticipation({
        assistantEnabled: conversation.assistantEnabled,
        usesDefaultAssistantOnly: input.agentSelection.usesDefaultAssistantOnly,
        activeHandles: input.agentSelection.activeHandles,
        targetHandles: input.agentSelection.targetHandles,
        explicitMentionedHandles: input.agentSelection.explicitMentionedHandles,
        defaultAssistantHandle: getDefaultAssistantHandle(),
        threadKind: conversation.threadKind,
        ownerAgentHandle: conversation.ownerAgent?.handle ?? null,
        hasTerminalCommand: false,
        hasBrowserTask: input.hasBrowserTask,
        hasExplicitAssistantOverride: aiOverride,
        replyToOcto,
        isAmbientTurn: !isSentAgainByHand(input.metadata),
      });
      if (!shouldResolve) {
        return unchanged();
      }

      // A resolved peer directory with no other human matches the controller's
      // single_human_conversation fast path, so skip the serialized resolver
      // round-trip. The controller's dispatch-side gate stays authoritative, so
      // a stale client view costs one server-side classification, never a
      // wrong outcome. Unresolved or errored directories keep the preflight.
      if (
        input.humanPeerContext?.resolved === true &&
        !input.humanPeerContext.hasHumanPeer
      ) {
        return {
          mode: "dispatch",
          metadata: withGroupParticipationPreflightMetadata(
            input.metadata,
            "single_human",
          ),
        };
      }

      let participationResult: Awaited<
        ReturnType<typeof resolveControllerConversationParticipation>
      > = null;
      try {
        const controllerConversationId = await ensureControllerConversationId(
          projectId,
          conversation,
        );
        participationResult = controllerConversationId
          ? await resolveControllerConversationParticipation({
              conversationId: controllerConversationId,
              expectedUserId: currentUserId,
              content: input.dispatchPrompt,
              metadata: input.metadata,
              explicitOcto: false,
              replyToOcto,
              replyToHuman,
            })
          : null;
      } catch (error) {
        console.warn(
          "Failed to resolve group participation before submit; deferring to the controller.",
          error,
        );
      }

      if (participationResult === "unsupported") {
        return {
          mode: "dispatch",
          metadata: withGroupParticipationPreflightMetadata(
            input.metadata,
            "unsupported",
          ),
        };
      }

      if (!participationResult) {
        return {
          mode: "controller_deferred",
          metadata: withGroupParticipationPreflightMetadata(
            input.metadata,
            "controller_deferred",
          ),
        };
      }

      const groupParticipation = buildGroupParticipationMetadata(participationResult);
      if (participationResult.coverage) {
        return {
          mode: "controller_coverage",
          metadata: withGroupParticipationPreflightMetadata(
            input.metadata,
            "controller_coverage",
            groupParticipation,
          ),
        };
      }
      return {
        mode:
          participationResult.decision === "silent"
            ? "record_only"
            : "dispatch",
        metadata: withGroupParticipationPreflightMetadata(
          input.metadata,
          "resolved",
          groupParticipation,
        ),
      };
    },
    [
      activeConversation,
      conversations,
      currentUserId,
      ensureControllerConversationId,
      ensureConversation,
      resolveProjectId,
    ],
  );

  const submitConversation = useCallback(
    async (
      conversationId: string | null,
      rawInput: string,
      options?: SubmitConversationOptions,
      receipt?: { accepted: boolean; errorMessage?: string },
    ) => {
      const requiredBrowserDispatch = Boolean(receipt &&
        (options?.metadata?.browserTransport === "shared" || options?.metadata?.browserTransport === "desktop-personal"));
      const dispatch = async (...args: Parameters<typeof sendPromptToController>) => {
        const result = receipt ? await sendPromptToController(
          args[0], args[1], args[2], args[3], args[4], args[5], args[6],
          {
            requireRun: true,
            assertCurrent: options?.assertDispatchCurrent,
            callerReportsErrors: options?.callerReportsDispatchErrors === true,
          },
        ) : await sendPromptToController(...args);
        if (receipt) {
          if (result.ok) {
            receipt.accepted = true;
            if (result.runIds?.length === 1) {
              options?.onRunAccepted?.(result.runIds[0], result.jobIds?.length === 1 ? result.jobIds[0] : null);
            }
          } else receipt.errorMessage = result.errorMessage;
        }
        if (result.ok) {
          // The runs this prompt started, so an automatic retry resends it
          // only for a failure of one of them (useRunFailureAutoRetry).
          recordRunsStartedByPromptSentFromThisPage({ metadata: args[2] }, [
            ...(result.runIds ?? []),
            ...(result.jobIds ?? []),
          ]);
        } else {
          // The prompt never went out: a resend of a failed run must not
          // retire that run's Try again (useRunFailureRetryActions).
          recordSendFailedForPromptSentFromThisPage({ metadata: args[2] });
        }
        return result;
      };
      const trimmed = rawInput.trim();
      const dispatchTrimmed =
        typeof options?.dispatchInput === "string" && options.dispatchInput.trim().length > 0
          ? options.dispatchInput.trim()
          : trimmed;
      if (!trimmed) {
        return;
      }
      let submittedMetadata: Record<string, unknown>;
      try {
        submittedMetadata = withUserMentionMetadata(options?.metadata, options?.editorState);
      } catch (error) {
        showStatus(error instanceof Error ? error.message : String(error), "error", 4500);
        return;
      }
      // This one-send permission belongs only to the outgoing controller
      // request, never to an optimistic message, title, retry or transcript.
      const automaticPartner = submittedMetadata.automaticPartner;
      delete submittedMetadata.automaticPartner;
      const terminalRequest = parseTerminalCommandRequest(trimmed);
      if (terminalRequest && terminalRequest.command.length === 0) {
        showStatus("Add a command after /terminal.", "error", 4000);
        return;
      }
      const projectId = resolveProjectId();
      if (!projectId) {
        showStatus("Select or create a project before chatting.", "error", 4000);
        return;
      }
      const conversation = ensureConversation();
      const requestedConversationId = conversationId ?? conversation.localId;
      // Rebound below once an attachment upload has created the conversation
      // on the controller, so the rest of this send reuses that conversation.
      let sourceConversation =
        conversations.find(
          (entry) =>
            entry.localId === requestedConversationId ||
            entry.controllerId === requestedConversationId,
        ) ?? conversation;
      const sourceConversationId = sourceConversation.localId;

      // Whom a prompt is for: the agents it names, else the one the person is
      // talking to, else the chat's own. The next prompt goes to whom this one
      // names.
      const selectPromptAgents = (answersAgentHandle: string | null) => {
        const configuredAgentHandles =
          options?.agentHandles
            ?.map((handle) => handle.trim().toLowerCase())
            .filter((handle) => handle.length > 0) ?? [];
        const stickyMentionedAgent =
          stickyMentionedAgentByConversationRef.current.get(sourceConversationId) ?? null;
        const agentSelection = resolvePromptAgentSelection({
          prompt: trimmed,
          assistantEnabled: sourceConversation.assistantEnabled,
          extraAgentHandles: sourceConversation.extraAgentHandles ?? [],
          configuredAgentHandles,
          stickyMentionedAgent,
          answersAgentHandle,
          targetAgentHandles: options?.targetAgentHandles,
        });
        const ownerAgentHandle =
          sourceConversation.threadKind === "agent"
            ? sourceConversation.ownerAgent?.handle ??
              sourceConversation.extraAgentHandles[0] ??
              null
            : null;
        if (agentSelection.nextStickyMentionedAgent !== null) {
          stickyMentionedAgentByConversationRef.current.set(
            sourceConversationId,
            agentSelection.nextStickyMentionedAgent,
          );
        }
        return {
          agentSelection,
          effectiveAgentSelection: ownerAgentHandle
            ? {
                ...agentSelection,
                activeHandles: [ownerAgentHandle],
                explicitMentionedHandles: [ownerAgentHandle],
                mentionedHandles: [ownerAgentHandle],
                targetHandles: [ownerAgentHandle],
                nextStickyMentionedAgent: ownerAgentHandle,
                usesDefaultAssistantOnly: ownerAgentHandle === getDefaultAssistantHandle(),
              }
            : agentSelection,
        };
      };

      const goalCommand = parseGoalCommand(trimmed);
      if (goalCommand) {
        const result = applyGoalCommand(
          sourceConversation.activeGoal,
          goalCommand,
          currentUserId,
        );
        if (result.changed) {
          setConversationGoal(sourceConversation.localId, result.goal, sourceConversation.activeGoal);
        }
        const goalCommandDispatch = resolveGoalCommandDispatch({
          command: goalCommand,
          goal: result.goal,
          previousGoal: sourceConversation.activeGoal,
          messages: sourceConversation.messages,
        });
        const goalCommandDispatchInput = goalCommandDispatch?.input ?? null;
        // The controller gives a prompt that names no agent to @octo, so its
        // turn says whose it is, as an ordinary message's does. The goal's
        // next steps stay with that agent.
        const goalAgents = goalCommandDispatch
          ? selectPromptAgents(
              isPlainGoalResume(trimmed) ? options?.goalAgentHandle ?? null : null,
            ).effectiveAgentSelection
          : null;
        const goalUserMetadata = {
          ...submittedMetadata,
          ...(goalAgents
            ? {
                agentSelection: {
                  active: goalAgents.activeHandles,
                  mentions: goalAgents.mentionedHandles,
                },
              }
            : {}),
          client: buildConversationClientMetadata(chatClientSessionId, currentUserId),
          clientMessageId: generateUUID(),
          command: { type: "goal" },
        };
        const userMessage = createConversationMessage(
          "user",
          trimmed,
          currentUserId,
          goalUserMetadata,
        );
        const assistantMessage = {
          ...createConversationMessage("assistant", result.message, null, {
            messageType: "goal_update",
            details: {
              status: result.goal?.status ?? null,
              objective: result.goal?.objective ?? null,
              goalId: result.goal?.id ?? null,
              changed: result.changed,
            },
          }),
          messageType: "goal_update",
        };
        rememberPromptSentFromThisPage(userMessage);
        appendMessages(sourceConversation.localId, [userMessage]);
        void (async () => {
          let goalSaved = false;
          try {
            const controllerConversationId = await ensureControllerConversationId(
              projectId,
              sourceConversation,
            );
            const saved = controllerConversationId && (!result.changed ||
              await updateControllerConversationMetadata({
                conversationId: controllerConversationId,
                metadata: createConversationGoalMetadataPatch(result.goal),
              }));
            if (!saved) {
              if (result.changed) {
                setConversationGoal(sourceConversation.localId, sourceConversation.activeGoal, result.goal);
              }
              showStatus("Couldn't save the goal. Try again.", "error", 4500);
              return;
            }
            goalSaved = true;
            const conversationWithGoal = {
              ...sourceConversation,
              controllerId: controllerConversationId,
              activeGoal: result.goal,
            };
            if (goalCommandDispatchInput) {
              await dispatch(
                sourceConversation.localId,
                goalCommandDispatchInput,
                {
                  ...goalUserMetadata,
                  goal: result.goal,
                  ...(goalCommandDispatch?.continuationTurn
                    ? {
                        goalContinuation: {
                          source: "manual_resume",
                          turn: goalCommandDispatch.continuationTurn,
                        },
                      }
                    : {}),
                  displayContent: trimmed,
                  dispatchContent: goalCommandDispatchInput,
                },
                options?.runtimeOverride,
                conversationWithGoal,
                undefined,
                options?.expectedLaneIdle ?? false,
              );
            } else {
              // No turn answers this command, so a line does, and it is
              // stored. A command that starts a turn is answered by that turn:
              // a line this page added by its own clock stood above the
              // command, which the controller dates, until a reload.
              appendMessages(sourceConversation.localId, [assistantMessage]);
              await recordMessageToController(
                sourceConversation.localId,
                trimmed,
                userMessage.metadata,
                "user",
                conversationWithGoal,
              );
              await recordMessageToController(
                sourceConversation.localId,
                result.message,
                assistantMessage.metadata,
                "assistant",
                conversationWithGoal,
              );
            }
          } catch (error) {
            if (!goalSaved && result.changed) {
              setConversationGoal(sourceConversation.localId, sourceConversation.activeGoal, result.goal);
            }
            console.warn("Failed to persist conversation goal", error);
            showStatus("Couldn't finish the goal command. Try again.", "error", 4500);
          }
        })();
        return;
      }

      // Learning needs the history the controller leases for this very chat.
      // Keep the command out of goal continuation and ambient group decisions.
      const learnCommand = parseLearnCommand(trimmed);
      // Every turn saves, so prompts no longer carry an auto-save choice;
      // the stored choice from the removed setting is dropped here.
      forgetRetiredGitAutoSyncPreference();
      const clientMessageId = options?.clientMessageId ?? generateUUID();
      let promptMetadata: Record<string, unknown> | null = {
        ...submittedMetadata,
        client: buildConversationClientMetadata(chatClientSessionId, currentUserId),
        clientMessageId,
      };
      const goalMetadata = learnCommand ? null : activeGoalPromptMetadata(sourceConversation.activeGoal);
      if (goalMetadata) {
        promptMetadata.goal = goalMetadata;
      }

      if (dispatchTrimmed !== trimmed) {
        promptMetadata = {
          ...(promptMetadata ?? {}),
          displayContent: trimmed,
          dispatchContent: dispatchTrimmed,
        };
      }

      // Runtime expectations should come from explicit commands/metadata, not
      // frontend regexes over the user's natural-language prompt.
      if (terminalRequest) {
        promptMetadata = withRuntimeExpectations(
          {
            ...(promptMetadata ?? {}),
            terminalCommand: {
              command: terminalRequest.command,
              shell: "bash",
            },
          },
          { commandExecution: true },
        );
      }
      const imageFiles = resolveSubmittedImageFiles(options?.imageFile, options?.imageFiles);
      const attachmentFiles = [
        ...imageFiles,
        ...(options?.textFiles ?? []).filter((file): file is File => file instanceof File),
      ];

      let uploadedPaths: string[] = [];
      if (attachmentFiles.length > 0) {
        // Attachments are stored in the conversation's own Storage folder, and
        // Storage refuses a folder whose conversation does not exist yet, so a
        // new chat is created on the controller first. Nothing is shown or
        // sent until every attachment is stored: a failure leaves no message
        // behind and the composer gets the draft back (useChatSubmitDispatch).
        const failSend = (failure: ChatAttachmentUploadError): never => {
          if (!options?.callerReportsAttachmentErrors) {
            showStatus(`Your message wasn't sent. ${failure.message}`, "error", 6000);
          }
          throw failure;
        };
        let attachmentConversationId: string | null = null;
        try {
          attachmentConversationId = await ensureControllerConversationId(
            projectId,
            sourceConversation,
          );
        } catch (error) {
          console.warn("Failed to create the conversation for attachments", error);
        }
        if (!attachmentConversationId) {
          return failSend(
            new ChatAttachmentUploadError("Couldn't start this chat. Try again in a moment."),
          );
        }
        sourceConversation = { ...sourceConversation, controllerId: attachmentConversationId };

        let attachments: Awaited<ReturnType<typeof uploadConversationAttachments>>;
        try {
          attachments = await uploadConversationAttachments({
            projectId,
            conversationId: attachmentConversationId,
            files: attachmentFiles,
          });
        } catch (error) {
          return failSend(
            isChatAttachmentUploadError(error)
              ? error
              : new ChatAttachmentUploadError(describeChatAttachmentUploadError(error)),
          );
        }
        uploadedPaths = attachments.map(attachment => attachment.storagePath);
        promptMetadata = {
          ...(promptMetadata ?? {}),
          attachments,
        };
      }

      const shouldAttemptAutoTitle = shouldAutoTitleConversation(sourceConversation, trimmed);
      const userMessage = createConversationMessage(
        "user",
        trimmed,
        currentUserId,
        promptMetadata,
      );
      // Only the page that sent a prompt may resend it automatically after a
      // failed run, and only for a run it started (useRunFailureAutoRetry).
      rememberPromptSentFromThisPage(userMessage);
      // One that waited on this device would come and go with each try.
      const waited = options?.onWaitingMessageNotSent;
      const showWaitedMessage = () => {
        if (waited) appendMessages(sourceConversationId, [{ ...userMessage, metadata: promptMetadata }]);
      };
      if (!waited) appendMessages(sourceConversationId, [userMessage]);
      if (attachmentFiles.length > 0) {
        options?.onAttachmentsStored?.();
      }
      // What the list will hold once this message lands; null for a chat whose
      // history lives on the controller.
      const autoTitleOpeningMessage = shouldAttemptAutoTitle
        ? getOpeningUserMessage({ ...sourceConversation, messages: [...sourceConversation.messages, userMessage] })
        : null;

      const { agentSelection, effectiveAgentSelection } = selectPromptAgents(
        readChoiceAnswerAgentHandle(submittedMetadata),
      );
      const explicitTopLevelAgentHandles =
        sourceConversation.threadKind === "agent"
          ? []
          : agentSelection.explicitMentionedHandles.filter(isDedicatedAgentThreadHandle);
      // A message never starts a thread of an agent's own by its words:
      // skills and the model ask for one with a structured action.
      const topLevelAgentCollaborationMode =
        explicitTopLevelAgentHandles.length > 0 ? "inline" : null;
      if (
        effectiveAgentSelection.activeHandles.length > 0 ||
        effectiveAgentSelection.mentionedHandles.length > 0
      ) {
        const agentSelectionMetadata = {
          active: effectiveAgentSelection.activeHandles,
          mentions: effectiveAgentSelection.mentionedHandles,
        };
        const existingAgentCollaboration =
          promptMetadata?.agentCollaboration &&
          typeof promptMetadata.agentCollaboration === "object" &&
          !Array.isArray(promptMetadata.agentCollaboration)
            ? (promptMetadata.agentCollaboration as Record<string, unknown>)
            : null;
        promptMetadata = {
          ...(promptMetadata ?? {}),
          agentSelection: agentSelectionMetadata,
          ...(topLevelAgentCollaborationMode
            ? {
                agentCollaboration: {
                  mode: topLevelAgentCollaborationMode,
                  policySkillPath: GLOBAL_AGENT_COLLABORATION_SKILL_PATH,
                  ...(existingAgentCollaboration ?? {}),
                },
              }
            : {}),
        };

        patchConversationMessageMetadata(
          updateMessage,
          sourceConversationId,
          userMessage.id,
          promptMetadata,
        );
      }

      const assistantCapabilityContext = buildAssistantCapabilityContextForTargets(
        effectiveAgentSelection.targetHandles,
      );
      if (assistantCapabilityContext) {
        promptMetadata = {
          ...(promptMetadata ?? {}),
          assistantCapabilityContext,
        };

        patchConversationMessageMetadata(
          updateMessage,
          sourceConversationId,
          userMessage.id,
          promptMetadata,
        );
      }

      // Never reclaim an upload after an ambiguous failure. If there was
      // no POST or the controller refused the turn, the sender still owns it.
      const recoverSend = (reason: "allowance" | "not-sent" | "unknown", refusal?: string) => {
        if (waited) {
          removeUnsentMessage(sourceConversationId, clientMessageId);
          waited(refusal ? { reason: refusal } : reason === "allowance" ? reason : "not-sent");
        } else if (options?.onDispatchFailed && (!uploadedPaths.length || reason !== "unknown")) {
          if (uploadedPaths.length) {
            // Images and text stayed together in the composer. Never put a
            // stale copy of the original text in the next draft after an edit.
            void removeChatAttachments(uploadedPaths);
            removeUnsentMessage(sourceConversationId, clientMessageId);
          } else {
            removeUnsentMessage(sourceConversationId, clientMessageId, {
              draft: rawInput, draftEditorState: options.editorState ?? null,
            });
          }
          options.onDispatchFailed();
        }
      };
      const recoverable = waited || options?.onDispatchFailed;
      const recordPrompt = async () => {
        let recovered = false;
        const recorded = await recordMessageToController(
          sourceConversationId, trimmed, promptMetadata, "user", sourceConversation,
          ...(recoverable ? [(refusal?: string) => {
            if (refusal && !waited) return;
            recovered = true;
            recoverSend("not-sent", refusal);
          }] as const : []),
        );
        if (recorded) return showWaitedMessage();
        recordSendFailedForPromptSentFromThisPage({ metadata: promptMetadata });
        if (waited && !recovered) recoverSend("unknown");
      };

      const aiOverride = startsWithAssistantMention(trimmed);
      const shouldRunAssistant =
        effectiveAgentSelection.targetHandles.length > 0 ||
        aiOverride ||
        Boolean(terminalRequest);
      let deferGroupParticipationToController = false;
      if (shouldRunAssistant) {
        const { replyToOcto, replyToHuman } = resolveGroupParticipationReplyTargets(
          promptMetadata,
          sourceConversation.messages,
          getDefaultAssistantHandle(),
        );
        const shouldResolveParticipation = shouldResolveAmbientGroupParticipation({
          assistantEnabled: sourceConversation.assistantEnabled,
          usesDefaultAssistantOnly: effectiveAgentSelection.usesDefaultAssistantOnly,
          activeHandles: effectiveAgentSelection.activeHandles,
          targetHandles: effectiveAgentSelection.targetHandles,
          explicitMentionedHandles: effectiveAgentSelection.explicitMentionedHandles,
          defaultAssistantHandle: getDefaultAssistantHandle(),
          threadKind: sourceConversation.threadKind,
          ownerAgentHandle: sourceConversation.ownerAgent?.handle ?? null,
          hasTerminalCommand: Boolean(terminalRequest),
          hasBrowserTask: requiredBrowserDispatch,
          hasExplicitAssistantOverride: aiOverride,
          replyToOcto,
          isAmbientTurn: !learnCommand && !isSentAgainByHand(promptMetadata),
        });

        if (shouldResolveParticipation) {
          const existingPreflightStatus = readGroupParticipationPreflightStatus(
            promptMetadata,
          );
          const existingDecision = readGroupParticipationDecision(promptMetadata);

          if (
            existingPreflightStatus === "controller_deferred" ||
            existingPreflightStatus === "controller_coverage"
          ) {
            deferGroupParticipationToController = true;
          } else if (existingPreflightStatus === "resolved") {
            if (existingDecision === "silent" || !existingDecision) {
              if (!existingDecision) {
                promptMetadata = {
                  ...(promptMetadata ?? {}),
                  groupParticipation: buildUnavailableGroupParticipationMetadata(),
                };
              }
              patchConversationMessageMetadata(
                updateMessage,
                sourceConversationId,
                userMessage.id,
                promptMetadata,
              );
              await recordPrompt();
              return;
            }
          } else if (
            existingPreflightStatus !== "unsupported" &&
            existingPreflightStatus !== "bypassed" &&
            existingPreflightStatus !== "single_human"
          ) {
            let participationResult: Awaited<
              ReturnType<typeof resolveControllerConversationParticipation>
            > = null;
            try {
              const controllerConversationId = await ensureControllerConversationId(
                projectId,
                sourceConversation,
              );
              participationResult = controllerConversationId
                ? await resolveControllerConversationParticipation({
                    conversationId: controllerConversationId,
                    expectedUserId: currentUserId,
                    content: dispatchTrimmed,
                    metadata: promptMetadata,
                    explicitOcto: false,
                    replyToOcto,
                    replyToHuman,
                  })
                : null;
            } catch (error) {
              console.warn(
                "Failed to resolve group participation; deferring to the controller.",
                error,
              );
            }

            if (participationResult === null) {
              promptMetadata = withGroupParticipationPreflightMetadata(
                promptMetadata,
                "controller_deferred",
              );
              patchConversationMessageMetadata(
                updateMessage,
                sourceConversationId,
                userMessage.id,
                promptMetadata,
              );
              deferGroupParticipationToController = true;
            } else if (participationResult !== "unsupported") {
              const hasAuthoritativeCoverage = Boolean(participationResult.coverage);
              promptMetadata = withGroupParticipationPreflightMetadata(
                promptMetadata,
                hasAuthoritativeCoverage ? "controller_coverage" : "resolved",
                buildGroupParticipationMetadata(participationResult),
              );
              patchConversationMessageMetadata(
                updateMessage,
                sourceConversationId,
                userMessage.id,
                promptMetadata,
              );

              if (hasAuthoritativeCoverage) {
                deferGroupParticipationToController = true;
              } else if (participationResult.decision === "silent") {
                await recordPrompt();
                return;
              }
            }
          }
        }

        if (shouldAttemptAutoTitle && !deferGroupParticipationToController) {
          queueAutoTitleConversation(sourceConversationId, trimmed, autoTitleOpeningMessage);
        }
      }

      const localBuiltInCapabilityHandle =
        !terminalRequest && !learnCommand && !deferGroupParticipationToController && !requiredBrowserDispatch &&
        !isChoiceAnswer(submittedMetadata)
          ? resolveSingleLocalCapabilityHandleForPrompt({
            targetHandles: effectiveAgentSelection.targetHandles,
            prompt: trimmed,
            carriesAttachments: attachmentFiles.length > 0,
            conversationMessages: sourceConversation.messages,
          })
        : null;
      if (localBuiltInCapabilityHandle) {
        showWaitedMessage();
        const localCapabilityQueueKey =
          (await ensureControllerConversationId(projectId, sourceConversation)) ?? sourceConversationId;
        const localCapabilityResult = await localCapabilityFlowQueueRef.current.enqueue(
          localCapabilityQueueKey,
          async () =>
            runLocalCapabilityConversationFlow({
              handle: localBuiltInCapabilityHandle,
              prompt: trimmed,
              projectId,
              conversationId: sourceConversationId,
              displayConversationId: sourceConversationId,
              promptMetadata,
              userMessageId: userMessage.id,
              conversationMessages: sourceConversation.messages,
              appendMessages,
              updateMessage,
              recordMessageToController: (conversationId, content, metadata, role) =>
                recordMessageToController(
                  conversationId,
                  content,
                  metadata,
                  role,
                  sourceConversation,
                ),
              onCapabilityError: (message) => {
                showStatus(message, "error", 5000);
              },
            }),
        );
        promptMetadata = localCapabilityResult.promptMetadata;
        if (localCapabilityResult.handled) {
          return;
        }
      }

      if (shouldRunAssistant) {
        const runtimeOverride: RuntimeDispatchOverride | undefined = options?.runtimeOverride ?? undefined;

        const direct = automaticPartner && options?.expectedLaneIdle && !receipt &&
          !learnCommand && !sourceConversation.threadKind && !sourceConversation.startedByOther &&
          !attachmentFiles.length && !goalMetadata && !terminalRequest && !localBuiltInCapabilityHandle &&
          dispatchTrimmed === trimmed && effectiveAgentSelection.explicitMentionedHandles.length === 1 &&
          Object.keys(submittedMetadata).length === 1 && isRecord(submittedMetadata.input) && submittedMetadata.input.kind === "person";
        const dispatched = await dispatch(
          sourceConversationId,
          dispatchTrimmed,
          direct ? { ...promptMetadata, automaticPartner } : promptMetadata,
          runtimeOverride,
          sourceConversation,
          terminalRequest ? "terminal_command" : undefined,
          options?.expectedLaneIdle ?? false,
          recoverable || options?.runtimeRecovery
            ? {
                recoverManagedAiDraft: Boolean(recoverable),
                callerReportsErrors: Boolean(waited),
                runtimeRecovery: options?.runtimeRecovery,
              }
            : undefined,
        );
        if (!dispatched.ok && submittedMetadata.agentReview) {
          const message = dispatched.errorMessage || "Couldn’t send this request. Check your connection and try again.";
          removeUnsentMessage(sourceConversationId, clientMessageId);
          // A manual retry has no composer of its own to show the refusal in.
          if (submittedMetadata.retryOfMessageId) showStatus(message, "warning", 6000);
          throw new ReviewRefused(message);
        }
        if (dispatched.turnEngineRefusal && !waited) {
          // The controller refused it before it recorded anything, because a
          // turn it would start runs on a turn engine that cannot take it
          // (docs/Local-Engine-Turns.md 11.6): the message never went out, so
          // it leaves the chat, where the engine's sentence says why, and the
          // composer gets its words back to change and send again.
          removeUnsentMessage(sourceConversationId, clientMessageId);
          throw new TurnEngineSendRefusedError(dispatched.turnEngineRefusal);
        }
        if (dispatched.ok) {
          showWaitedMessage();
        } else {
          recoverSend(
            dispatched.managedAiRefused ? "allowance" : dispatched.notSubmitted ? "not-sent" : "unknown",
            dispatched.refused || dispatched.turnEngineRefusal ? dispatched.errorMessage : undefined,
          );
        }
      } else {
        await recordPrompt();
      }
    },
    [
      appendMessages,
      chatClientSessionId,
      conversations,
      currentUserId,
      ensureConversation,
      ensureControllerConversationId,
      queueAutoTitleConversation,
      recordMessageToController,
      removeUnsentMessage,
      resolveProjectId,
      sendPromptToController,
      setConversationGoal,
      showStatus,
      updateMessage,
    ],
  );

  const handleSubmit = useCallback(async (
    conversationId: string | null,
    rawInput: string,
    options?: SubmitConversationOptions,
  ) => {
    const receipt = options?.requireDispatch ? { accepted: false, errorMessage: undefined as string | undefined } : undefined;
    options?.assertDispatchCurrent?.();
    await submitConversation(conversationId, rawInput, options, receipt);
    if (receipt && !receipt.accepted) {
      throw new Error(receipt.errorMessage ?? (options?.metadata?.browserTransport
        ? "The browser task was not dispatched. Your manual input remains on the page; try again when ready."
        : "Your request did not start or enter the queue. Try again."));
    }
  }, [submitConversation]);

  return {
    ensureConversation,
    handleCreateConversation,
    handleInputChange,
    recordMessageToController,
    maybeAutoTitleConversation,
    resolveGroupParticipationBeforeSubmit,
    handleSubmit,
    sendPromptToController,
    // Single source of truth for sticky @agent routing. UI surfaces (e.g.
    // "Chat without AI") must empty the chat's entry in this exact map, or
    // handleSubmit keeps dispatching to the stale sticky agent.
    stickyMentionedAgentByConversationRef,
    // Submitter-local marks for skill-mode ambient dispatches; presence
    // (typing / workspace-activity rows) stays hidden for these runs until a
    // visible assistant message streams.
    pendingAgentEvaluationRunIdsRef,
  };
}

export function buildConversationAgentHandles(
  assistantEnabled: boolean,
  extraAgentHandles: string[],
) {
  const handles = assistantEnabled
    ? [getDefaultAssistantHandle(), ...extraAgentHandles]
    : [...extraAgentHandles];
  return Array.from(new Set(handles));
}
