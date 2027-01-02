import { useReplyBurst } from "./useReplyBurst";
import { placeReplyDrafts, useReplyDraftMessages } from "../../../conversations/replyDrafts";
import {
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type JSX,
} from "react";
import { CubeScan, Globe, Page, WebWindow } from "iconoir-react";
import { modelFormat } from "../../../ar/modelFile";
import { ChatSpaceFileDialog } from "./ChatSpaceFileDialog";
import { ChatScanDialog } from "./ARDialog";
import { useWorkspaceStore } from "../../../store";
import { useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { Capacitor } from "@capacitor/core";
import { Button } from "../../../components/Button";
import { OctoScrollMotionScope } from "../../../components/OctoMark";
import { Spinner } from "../../../components/Spinner";
import { useBreakpoint } from "../../../hooks/useBreakpoint";
import { useStudioChatPerformance } from "../../../telemetry/useStudioChatPerformance";
import { useStudioOpeningStatus } from "../../../telemetry/useStudioPerformanceContent";
import { useConversationNotificationRead } from "../../../notifications/useConversationNotificationRead";
import {
  addFloatingSurfaceViewportChangeListener,
  clampFloatingSurfacePositionToStudioViewport,
} from "../../../utils/floatingSurfacePosition";
import { ChatGettingStartedCard } from "./ChatGettingStartedCard";
import { runtimeSkillPacks } from "./runtimeSkillPacks";
import { ConnectSheet } from "./ConnectSheet";
import { SkillsImportModal } from "./SkillsImportModal";
import type { Connector, SkillConnector } from "./connectors";
import { routeConnectorSelection } from "./connectorRouting";
import { useConnectToolsRequest } from "./connectToolRequest";
import { useStudioGuardedNavigation } from "../../../navigation/StudioDraftNavigationGuard";
import { useConnectorOffer } from "./useConnectorOffer";
import { useConnectSheetState } from "./useConnectSheetState";
import { useConnectActions } from "./useConnectActions";
import { CredentialSetupContext } from "./credentialSetup";
import { useInstalledSkillNames } from "./useInstalledSkillNames";
import { useSkillsImportFlow } from "./useSkillsImportFlow";
import { buildSkillStartMessage } from "../../../conversations/skillCommands";
import { type ChatInputHandle } from "./chat-input/ChatInput";
import { formatConversationTranscript, resolveCopyableMessageContent, type ChatCopyReader } from "./chatTranscriptCopy";
import {
  firstAgentOffTurnEngines,
  messageRunsOnTurnEngines,
  targetsHaveOwnAi,
  resolveChatInputCanRunAmbientParticipationPreflight,
  resolveChatInputHasBrowserTask,
  resolveChatInputRequiresAi,
  resolveToolSetupBlocker,
} from "./chatInputAiIntent";
import { resolveGettingStartedAiChoices } from "./gettingStartedAiChoices";
import { resolveComposerEnterAction } from "./chat-input/enterBehavior";
import {
  useConversation,
  type SubmitConversationRuntimeOverride,
} from "../../../conversations/useConversation";
import {
  resolvePromptAgentSelection,
} from "../../../conversations/assistantMentions";
import { parseInviteCommandRequest } from "../../../conversations/inviteCommand";
import { parseTerminalCommandRequest } from "../../../conversations/terminalCommand";
import { parseLearnCommand } from "../../../conversations/learnCommand";
import { resolveGroupParticipationReplyTargets } from "../../../conversations/groupParticipation";
import { agentTalkedTo, usualChatAgent } from "../../../conversations/talkingTo";
import { getChatClientSessionId } from "../../../conversations/chatClientIdentity";
import { generateUUID } from "../../../utils/uuid";
import { useSharedBrowserResume, useSharedBrowserResumeSearchReplacement } from "./useSharedBrowserResume";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { useConversationParticipants } from "../../../conversations/useConversationParticipants";
import {
  buildConversationGoalHealth,
  buildGoalUnblockHelpPrompt,
  isNonRecoverableRunErrorMessage,
  isPlainGoalResume,
  latestGoalAgentHandle,
  normalizeConversationGoalProgressSummaryForDisplay,
  parseGoalCommand,
} from "../../../conversations/conversationGoals";
import { ACTIVE_CONVERSATION_RUN_STATUSES, isRunActivelyProgressing } from "../../../conversations/runLiveness";
import {
  readRunFailureRetryOf,
  showsTurnEngineSpeakerLine,
} from "../../../conversations/runFailurePresentation";
import { registeredTurnEngines, turnEngineAgentAiOf } from "../../../features/turnEngineRegistry";
import { useStartSpaceOnThisComputer } from "../../../runtime/desktopSpaceStart";
import { usePromptSendFailureVersion } from "../../../conversations/sentPromptRegistry";
import { isUnsentMessage } from "../../../conversations/unsentWords";
import { useRuntimeMenuOptions, type RuntimeMenuOption } from "../../../runtime/useRuntimeMenu";
import {
  shouldPinChatMessagesToBottom,
  shouldUseCompactBrowserChrome,
} from "./browserSessionLayout";
import {
  resolveStaleStartingRecoveryKey,
  STALE_STARTING_RECOVERY_DELAY_MS,
} from "./staleStartingRecovery";
import type {
  ChatMessage,
} from "../types";
import type { RunRecord, RunStatus } from "../../../types";
import { useProject } from "../../../projects/useProject";
import { canOpenProjectDeviceHandoff } from "../../../projects/projectCapabilities";
import type { PreparedEmailInvite } from "../../../sharing/preparedEmailInvite";
import { useProjects } from "../../../projects/useProjects";
import { useProjectMembers } from "../../../projects/useProjectMembers";
import { useCredits } from "../../../credits/useCredits";
import { useStatus } from "../../../status/useStatus";
import { writeClipboardText } from "../../../runtime/runtimeMenuShared";
import {
  getBuiltInAssistantDisplayName,
  getDefaultAssistantHandle,
  listBuiltInAssistantMentionTokens,
} from "../../../assistants/localBuiltInAssistantCatalog";
import {
  controllerClient,
} from "../../../sdk/instafy";
import { useAuth } from "../../../providers/AuthProvider";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { useWorkspaceUi } from "../../../workspace/useWorkspace";
import { useActiveWorkspaceVersioning } from "../../../workspace/useActiveWorkspaceVersioning";
import { useCodeUpdater } from "../../../code/useCode";
import { useWorkspaceControls } from "../workspaceControls";
import { hasSupabaseConfig, supabase } from "../../../lib/supabaseClient";
import { chatAttachmentsUnavailableReason as resolveChatAttachmentsUnavailableReason } from "../../../lib/chatAttachments";
import {
  enableMessageNotifications,
  markBrowserNotificationsNudgeSeen,
  shouldOfferBrowserNotificationsNudge,
} from "../../../notifications/assistantMessageNotifications";
import { offerReplyNotifications } from "../../../notifications/offerReplyNotifications";
import {
  markNativeNotificationsNudgeSeen,
  recordGenuineAssistantResponseAndMaybeOfferNativeNotifications,
} from "../../../notifications/nativeNotificationsNudge";
import {
  createNotificationNudgeConversationObservation,
  observeNotificationNudgeAssistantResponses,
  type NotificationNudgeConversationObservation,
} from "../../../notifications/notificationNudgeEligibility";
import {
  buildSharedLocationDispatchInput,
  buildSharedLocationVisibleMessage,
  requestCurrentLocation,
  type LocationSharePrecision,
} from "../../../location/requestCurrentLocation";
import { type AgentDefaultAi, agentRunsOnInstafyAi, partnerMachineHint, resolveAgentTurnMachine } from "./agentMachine";
import {
  browserEngineNotice, personalBrowserAiConnected, personalBrowserAiTarget, restoredPersonalBrowserHandles,
} from "./personalBrowserAi";
import { usePersonalBrowserAiSetup } from "./usePersonalBrowserAiSetup";
import type { AskableAgents } from "./agentToAsk";
import { setPendingAgentProfileTarget, setPendingNewAgentProfile } from "./agentProfileDeepLink";
import { ChatBubbleRow } from "./ChatBubbleRow";
import { AssistantSpeakerIdentityLabel } from "./AssistantSpeakerIdentityPill";
import { browserTurnArrival } from "./browserTurnArrival";
import { ChatColumn } from "./ChatColumn";
import { OpeningStatusRef } from "../../../components/OpeningStatus";
import { ChatMessageContextToolbar } from "./ChatMessageContextToolbar";
import { ChatMessageHistoryControls } from "./ChatMessageHistoryControls";
import { useStudioSearchReturn } from "./StudioSearchReturnContext";
import { useOctoSilenceHint } from "./useOctoSilenceHint";
import { ChatTypingRows } from "./ChatTypingRows";
import { useChatRunStop } from "./useChatRunStop";
import {
  chatRunStopBetweenParts,
  chatRunStopEndedIds,
  chatRunStopFollowOnTargets,
  resolveChatRunStopTargets,
} from "./chatRunStopTargets";
import { runIdsEndedByStop } from "./controllerConversationNotice";
import { ChatRunStopNoticeProvider } from "./ChatRunStopNotice";
import { useChatRunStopContinuation } from "./useChatRunStopContinuation";
import { ChoiceQuestionHostContext, useChoiceQuestionHost } from "./choiceQuestionHost";
import {
  AssistantMessageEntry,
  extractChatAttachments,
  UserMessageBubble,
  ChatRuntimeActivityContext,
} from "./ChatMessageEntries";
import { RunFailureRetryProvider, useReplySignInLineGate } from "./RunFailureNotice";
import { useRunFailureRetryActions } from "./useRunFailureRetryActions";
import {
  buildTimedSyntheticChatRows,
  ChatPostTranscriptAuxiliaryRows,
  StoppedTurnRow,
  WorkspaceStartStalledRow,
} from "./ChatSystemRows";
import { useUnsavedWorkNotice } from "./useUnsavedWorkNotice";
import {
  ChatImageLightboxOverlay,
  ChatInvitePromptOverlay,
  ChatMessageMenuOverlay,
} from "./ChatPanelOverlays";
import { promptNoticeKind } from "./chatPromptNotice";
import { ConversationMessageRows } from "./ConversationMessageRows";
import { chatHistoryIn } from "./chatSiteContext";
import { MultiAgentRunsContext } from "./MultiAgentPlanEntry";
import { ViewerAgentsContext } from "./viewerAgents";
import { RunTraceRerunNotice } from "./PlanRerunNotice";
import { useConversationPreviewThreads } from "./useConversationPreviewThreads";
import { buildHumanLabelByUserId } from "./chatHumanLabels";
import {
  chatSendQueueKeys,
  type EditingQueuedChatItem,
  type QueuedChatSendItem,
  withoutQueuedItemSentAs,
} from "./chatSendQueueStorage";
import { useContinuousTyping } from "./useContinuousTyping";
import { chooseManualRecipient } from "./manualMessageRoute";
import { sendContinuousFollowUp } from "./continuousTypingDelivery";
import { resolveChatLocalCapabilityHandle } from "./chatLocalCapabilityIntent";
import { cancelAgentJob } from "../../../services/runtimeController/jobs";
import { pendingUserMessageForTranscript } from "./pendingUserMessage";
import { useChatLocalSendQueue } from "./useChatLocalSendQueue";
import {
  shouldAssistantMessagesShareVisualGroup,
} from "./assistantMessageGrouping";
import {
  countsInTypingRow,
  hasTypingRowOnlyTurn,
  isTranscriptTailActiveTurnOutcome,
  resolveJobThreadTypingCoverage,
  resolveMultiAgentTypingStatus,
  resolveSingleAgentTypingStatus,
  resolveTranscriptTailKey,
  resolveTypingIndicatorState,
  resolveTypingTurnLines,
  type TypingIndicatorPhase,
  type TypingIndicatorState,
} from "./typingIndicatorState";
import { trackTypingPeers } from "./peerTyping";
import {
  conflictForMerge,
  readWorkspaceFileStaleNotice,
  type WorkspaceFileStaleNotice,
  writeWorkspaceFileStaleNotice,
} from "./workspaceFileStaleNoticeStore";
import { buildParentConversationThreadMessage } from "./conversationThreadMessages";
import {
  collectReferencedThreadTargets,
  shouldHideStandaloneConversationThreadPreview,
} from "./agentThreadBranchRows";
import {
  COMPOSER_INLINE_COMPLETION_DEBOUNCE_MS,
  buildComposerInlineCompletionPath,
  buildComposerInlineSuggestion,
  readComposerInlineCompletionPreference,
  shouldRequestComposerInlineCompletion,
  subscribeComposerInlineCompletionPreference,
  writeComposerInlineCompletionPreference,
} from "./composerInlineCompletion";
import { shouldSuppressOuterAvatarForConversationThread } from "./conversationThreadPreviewLayout";
import { resolveComposerGhostSuggestion } from "./composerGhostSuggestion";
import { useChatBrowserSessionState } from "./useChatBrowserSessionState";
import { sharedBrowserPagesFast, useChatComposerBrowserTargeting } from "./useChatComposerBrowserTargeting";
import {
  browserTurnUnderWay,
  chatBrowserCardReady,
  chatBrowserHandoffPage,
  chatBrowserTarget,
  chatPageOnScreen,
  newChatBrowserTabId,
  useChatBrowserTab,
  useChatViewTabs,
} from "./chatBrowserTab";
import { useChatBrowserView } from "./useChatBrowserView";
import { openBrowserPause, useShowBrowserOnHumanInput, useShowBrowserOnRequest } from "./useShowBrowserOnRequest";
import { useBrowserPauseTab } from "./useBrowserPauseTab";
import { BrowserPauseRow } from "./BrowserPauseRow";
import { useChatCredentialGate } from "./useChatCredentialGate";
import { useAmbientCredentialGatePresentation } from "./useAmbientCredentialGatePresentation";
import { CredentialsConnectModal } from "./CredentialsConnectModal";
import { useConnectEngineChoices } from "./useConnectEngineChoices";
import { fileViewFromChat } from "./pagePreview";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { AgentProfileCardContent } from "./AssistantAvatarPopover";
import {
  OPEN_AGENT_PROFILE_EVENT,
  resolveOpenedAgentIdentity,
  type OpenAgentProfileDetail,
} from "./agentProfileOpen";
import { describeManagedAiNextAvailable, isManagedAiAllowanceUsedUp } from "./managedAiAllowance";
import { emitAiConfigChanged } from "./aiConfigEvents";
import { useCredentialsConnectFlow } from "./useCredentialsConnectFlow";
import { useAgentProfileCards, useChatAgentRoster } from "./useChatAgentRoster";
import { useChatConversationInviteState } from "./useChatConversationInviteState";
import { useChatOrgMembers } from "./useChatOrgMembers";
import { useChatGithubImportFlow } from "./useChatGithubImportFlow";
import { extractMessageDetails, getMessageType } from "./chatMessageMetadata";
import { IntegrationRequestEntry, SecretRequestEntry } from "./ChatCredentialRequestEntries";
import {
  type AssistantAgentIdentity,
  type AssistantAvatarMotion,
  type AssistantTypingAgent,
  extractAgentIdentityFromMetadata,
  extractRunIdFromMetadata,
  resolvePreviousAssistantHandle,
  resolveTypingAgentLanes,
  resolveViewerAgentProfile,
  shouldShowAssistantAvatarForMessage,
  shouldShowAssistantIdentityForMessage,
} from "./chatAssistantIdentity";
import { useStudioNavigationPosture } from "../useStudioNavigationPosture";
import {
  toBrowserSessionPageTarget,
  type BrowserSessionPageTarget,
} from "./browserSessionPages";
import { resolveChatComposerAffordances } from "./chatComposerAffordances";
import {
  resolveSharedBrowserSendBlocker,
  SHARED_BROWSER_SEND_BLOCKER_STATUS,
} from "./sharedBrowserSubmitRouting";
import { useChatInvitePromptHandlers } from "./useChatInvitePromptHandlers";
import { useChatComposerAttachments } from "./useChatComposerAttachments";
import { useSendPageToOcto } from "./useSendPageToOcto";
import { composerTargetsBrowser } from "./sentPageAttachment";
import { captureRuntimeBrowserSessionPage } from "../../../services/runtimeController/browserSession";
import { useChatComposerPreviewTab } from "./useChatComposerPreviewTab";
import { useChatSendQueueActions } from "./useChatSendQueueActions";
import { ChatQueuePreview } from "./ChatQueuePreview";
import { useQueuedSteering } from "./useQueuedSteering";
import { useChatSendQueuePresentation } from "./useChatSendQueuePresentation";
import { useWorkspaceStartAlerts } from "./useWorkspaceStartAlerts";
import { useStalledWorkspaceStart } from "./useStalledWorkspaceStart";
import { useStoppedTurnNotice } from "./useStoppedTurnNotice";
import { useWaitingForAnotherChat } from "./useWaitingForAnotherChat";
import { useWaitingTurnSignIns } from "./useWaitingTurnSignIns";
import {
  isServerQueuedChatSendItem,
  useChatServerSendQueue,
} from "./useChatServerSendQueue";
import { useChatMessageStashes } from "./useChatMessageStashes";
import { useChatSubmitDispatch } from "./useChatSubmitDispatch";
import { useChatSubmitFlow, type SubmitMessageFn } from "./useChatSubmitFlow";
import { useChatVoiceComposerController } from "./useChatVoiceComposerController";
import { useGoalBarCommands } from "./useGoalBarCommands";
import { usePressNeedsAi } from "./usePressNeedsAi";
import { useChatGettingStartedState } from "./useChatGettingStartedState";
import { mergeMentionableMembers, previewSessionCandidates } from "./mentionableMembers";
import { sendWorkspaceFileStaleMerge } from "./workspaceFileStaleMerge";
import { reloadStaleWorkspaceFile } from "./workspaceFileStaleReload";
import {
  resolveConversationHumanPeerContext,
  resolveGettingStartedConversationContext,
} from "./gettingStartedConversationContext";
import {
  resolveConversationRosterAgents,
  resolveConversationRosterHumans,
  type ConversationRosterAgent,
} from "./conversationRosterMembers";
import { ConversationRoster } from "./ConversationRoster";
import {
  clearChatParticipants,
  publishChatParticipants,
  type ParticipantAgent,
  type ParticipantCredentialState,
  type ParticipantEditingContext,
  type ParticipantRuntimeInfo,
} from "./chatParticipantsStore";
import { updateMyAgent } from "../../../services/runtimeController/agents";
import { formatProviderLabel } from "./CreditsUsageRates";
import { parseSubscriptionUsage } from "./subscriptionUsageFormat";
import { resolveCredentialLabel } from "../../../utils/credentialFormatting";
import { resolveRosterCredential } from "./participantCredential";
import {
  isPersonalOpenAiCredential,
  modelOptionsForProvider,
  normalizeAiModelId,
  normalizeAiProviderId,
  type AiProviderId,
} from "../../../utils/aiProviderModels";
import { useChatComposerLayoutState } from "./useChatComposerLayoutState";
import { useChatAutoScrollSync, useChatScrollController } from "./useChatScrollOrchestration";
import { useChatNewerHistoryPaging } from "./useChatNewerHistoryPaging";
import { useChatNewMessages } from "./useChatNewMessages";
import { ChatNewMessagesButton } from "./ChatNewMessagesButton";
import { useConversationOnScreen } from "./useConversationOnScreen";
import { useMessageContext } from "../../../conversations/useMessageContext";
import { useStudioNavigation } from "../../../navigation/useStudioNavigation";
import { useStudioChatReference } from "../../../navigation/StudioListNavigation";
import { isDefaultConversationTitle } from "../../../conversations/conversationAutoTitle";
import { openedMessageRowId, revealCanonicalMessageTarget } from "./messageContextPresentation";
import { ChatScrollSnapshotBoundary } from "./ChatScrollSnapshotBoundary";
import { artifactScrollVisit, chatReadingLocation, chatScrollSnapshotKey, resolveChatScrollHistoryVisit } from "./chatScrollHistory";
import {
  askAboutSelection,
  buildMessageSelectionReplyContext,
  formatSelectionReplyComposerText,
  getCurrentMessageSelection,
  getCurrentSelectedTextForMessage,
  quotedMessage,
  replyAddress,
  shouldAttachPendingReplyContext,
  shouldStageSelectionReplyDraft,
  type MessageSelectionReplyAction,
} from "./messageSelectionReply";
import {
  createMessageUndoRequestHandler,
  findUndoTarget,
  REQUEST_MESSAGE_UNDO_EVENT,
  type UndoRequestContext,
} from "./messageUndoRequest";
import {
  collapseLifecycleMessages,
  extractAgentJobId,
  runMatchesThreadJobId,
  selectChatMessageRows,
  shouldDisplayJobThreadMessage,
  synthesizeAgentJobThreadMessages,
} from "./chatMessagePresentation";
import {
  resolveAgentWaitingActivityCopy,
  resolveTurnRuntimeReady,
  resolveWorkspaceStarting,
} from "./runtimeAlertPresentation";
import { resolveTurnRuntimeLimit, runIdsWaitingOnRuntimeLimit, turnRunsOnAnotherMachine } from "./runtimeLimitWait";
import {
  formatPromptContextModeLabel,
  isCurrentUserChatMessage,
  resolveBrowserSessionAutoOpenCandidate,
  resolveTokenUsageForMessage,
} from "./chatMessageDetailHelpers";
import {
  HumanSpeakerIdentityLabel,
  resolveHumanChatIdentity,
} from "./chatHumanIdentity";
import { ChatComposerSurface } from "./ChatComposerSurface";
import { MobileChatDock } from "./MobileChatDock";
import { AgentRoutePreview, savedChangeAction } from "./AgentRoutePreview";
import { preferredReviewers } from "./reviewerPreference";
import { useComposerAgentOptions } from "./useComposerAgentOptions";
import { useAutomaticPartner, type PartnerPicker } from "./useAutomaticPartner";
import { useViewerSignIns } from "../../../conversations/aiSignIns";
import { agentRoutes, attachmentRefusal } from "./agentRoute";
import { latestHandoff, reviewRequest, selectedReplyHandoff } from "./agentHandoffDraft";
import { guardedReview } from "../../../conversations/agentReview";
import { useWorkerQuestionReply, WorkerQuestionReplyContext, WorkerQuestionReplyStrip } from "./WorkerQuestionReply";
import type { ControllerMessageStash } from "../../../services/runtimeController/messageStashes";
import {
  createConversationClientSendId,
  createConversationSendIntentAttemptKey,
  sendConversationIntent,
} from "../../../services/runtimeController/sendIntents";
import { ControllerApiError } from "../../../services/runtimeController/core";
import { acceptsDraftPick, draftArtifactContext, normalizeChatMessageStashEnvelope } from "./chatMessageStashEnvelope";
import { describeSendIntentError } from "./sendIntentErrorMessage";
import {
  messageWaitsForBusyAgents,
  requireExpectedJobForSteer,
  resolveComposerPrimaryActionMode,
  resolveExpectedSteerJobId,
  resolveSteerableComposerRuns,
  resolveSteerTargetRun,
  runTakesSteering,
} from "./composerSendMode";
import {
  resolveMessageStashRestoreBlock,
  shouldDeleteRestoredMessageStashAfterAction,
} from "./messageStashLifecycle";
import { LazyBrowserSessionModal } from "./LazyBrowserSessionModal";
import { BrowserApprovalRow } from "./BrowserApprovalRow";
import { useChatSharedBrowserApproval, useChatViewApprovalPending } from "./useChatSharedBrowserApproval";
import {
  fallbackRowContinuesTail,
  TurnBrowserApprovalContext,
  TurnBrowserApprovalStateContext,
  useTurnBrowserApprovalProvider,
} from "./turnBrowserApproval";
import type { SharedBrowserChromeProps } from "./SharedBrowserChrome";
import { resolveSharedBrowserViewerKind } from "./sharedBrowserViewer";
import { LocalBrowserSharing, LocalBrowserTabPublisher } from "./LocalBrowserSharing";
import { ConversationSurfaceLayout, ConversationSurfaceTabs, type ConversationSurface } from "../../../workspace/ConversationSurfaceLayout";
import { ConversationWorkspaceViews } from "../../../workspace/ConversationWorkspaceViews";
import { useConversationLayoutSync } from "../../../workspace/useConversationLayoutSync";
import { ConversationFileContext } from "../../../workspace/ConversationFileContext";
import { ConversationMessageContext, openConversationMessageReference, type ConversationMessageOpener } from "../../../workspace/ConversationMessageContext";
import { useConnectedChatOpener } from "./useConnectedChatOpener";
import { useConversationMessageMetadata } from "../../../conversations/ConversationMessageMetadata";
import { ConversationPreviewContext, type ConversationPreviewOpener } from "../../../workspace/ConversationPreviewContext";
import { browserViewTabDetails } from "../../../workspace/browserViewTab";
import { ArtifactMessageFilter, useArtifactMessageFilter } from "./ArtifactMessageFilter";
import { filterArtifactConversation } from "./artifactConversation";
import { artifactVersionLabel, conversationArtifacts, fileChoice, workspaceArtifactMetadata } from "./composerArtifact";
import { mapChatStatus, useMapFeatureFocus } from "./useMapFeatureFocus";
import { draftModelScope, useModelPartFocus } from "./useModelPartFocus";
import type { FileArtifactDetails } from "./FilesPanel";
import {
  type ArtifactVersion, chooseConversationArtifact, chooseConversationVersion, conversationSurfaceScope,
  closeConversationBrowser, closeConversationFile, closeConversationPreview, conversationFileLabel,
  conversationResourceId, isArtifactVersion, openConversationFile, openConversationPreview, selectConversationView,
  sitePreviewViewId, updatePreviewPageTitle, visibleSitePreviewId,
} from "../../../workspace/conversationSurfaces";
import { previewDisplayTitle } from "./previewHost/hostMessages";
import { SitePreviewPanel } from "./SitePreviewPanel";
import { FileHistoryOpenContext } from "./fileHistoryOpen";
import { getPhotoScanner, ModelConversation } from "../../../features/modelActionRegistry";
import { PreviewSessionHost, PreviewSessionInvitations } from "./PreviewSessionInvitations";
import { askOutcomesFromRuns, composerAskSender, siteAskAccess } from "./previewHost/siteAsks";
import type { SiteAskHost } from "./previewHost/useSiteAsks";
import { endOwnPresentation } from "./previewHost/followStore";
import { previewTabLocation } from "./previewHost/PreviewLocation";
import { useLocationSitesVersion } from "./previewHost/locationSites";
import type { OpenWorkspaceFileEventDetail } from "./useFilesPanelViewerState";
import { FilesPanel } from "../StudioLazyPanels";
import { composerBrowserActions } from "./composerBrowserActions";
import {
  BrowserLocationOptions,
  BrowserTransportSelector,
  PersonalBrowserSurface,
} from "./PersonalBrowserSurface";
import {
  type BrowserTransport,
  usePersonalBrowserBridge,
} from "./usePersonalBrowserBridge";
import {
  readBrowserTransportPreference,
  readBrowserSessionTransport,
  resolveBrowserTransportSelection,
  writeBrowserSessionTransport,
  writeBrowserTransportPreference,
} from "./browserTransportPreference";
import { ChatHistoryPlaceholder, ChatHistorySpacer, ChatTranscriptViewport } from "./ChatTranscriptViewport";
import { resolveChatTranscriptIdentityLayout, useOpeningSpeakerLayout } from "./chatTranscriptIdentityLayout";
import { resolveSharedBrowserControlOwner } from "./sharedBrowserControlOwner";
import { useSharedBrowserApprovalTransport } from "./useSharedBrowserApprovalTransport";
import { useChatBrowserHandoff } from "./useChatBrowserHandoff";
import { BROWSER_HUMAN_INPUT_CONTINUE_PROMPT, isLetOctoContinuePrompt } from "./useBrowserHumanInput";
import { browserHandBackRetry, browserHandBackSender, useBrowserHandBack } from "./useBrowserHandBack";
import {
  useChatBrowserRequest,
  type BrowserAutoStartOptions,
  type SharedBrowserViewError,
} from "./useChatBrowserRequest";
import {
  BrowserRequestHostContext,
  anyBrowserCardOpening,
  browserRequestContinuedKeys,
  newestBrowserRequestKey,
  pressedBrowserCardSites,
  type BrowserRequestHost,
} from "./browserRequest";
import { resolveRoutedBrowserFold } from "./routedBrowserFold";
import {
  BROWSER_AUTO_START_COPY,
  browserAutoStartHeldByDraft,
  browserAutoStartHeldByOther,
  browserAutoStartPlan,
  browserPressRuntime,
  conversationBrowserHostId,
  markBrowserAutoStartDeclined,
  type SharedBrowserPresence,
} from "./browserAutoStart";
import { useSharedBrowserHostSnapshot } from "./useSharedBrowserHostSnapshot";
import { sharedBrowserLateAttachInputs, useSharedBrowserAutoAttach } from "./useSharedBrowserAutoAttach";
import { hostedBrowserPagesActive, type HostedBrowserViewKind } from "./hostedBrowserViewState";
import { pickedMachineWithoutBrowser } from "./sharedBrowserHostAttach";
import { isSkillSetupConversation } from "./skillSetupConversation";
import { skillSetupProgress } from "./skillSetupProgress";
import { routedBrowserFollowUp, sharedBrowserAgentPageIds, sharedBrowserConversationRunIds } from "./browserHandoffRouting";
import { BROWSER_AGENT_DEFAULT_NAME } from "./browserAgentTabs";

const MeasureSpaceDialog = lazy(() => import("../../../ar/MeasureSpaceDialog"));
const { enabled: runtimeControllerEnabled } = controllerClient.core;
const {
  addParticipant: addControllerConversationParticipant,
  interruptRuns: interruptControllerConversationRuns,
  listParticipants: listControllerConversationParticipants,
} = controllerClient.conversations;
const { createInvitationStrict: createControllerOrgInvitationStrict } =
  controllerClient.organizations;
const { fetchStatus: fetchRuntimeStatus } = controllerClient.runtimes;

/** The controller this Studio talks to now, for a turn engine's note on a waiting turn. */
async function resolveTurnEngineControllerUrl(): Promise<string | null> {
  const requestContext = await controllerClient.core.resolveRequestContext(null);
  return requestContext.baseUrl.trim() || null;
}
const { requestProjectEditorInline: requestProjectEditorInlineCompletion } = controllerClient.completions;

const AI_CONNECT_WIZARD_STORAGE_PREFIX = "instafy.chat.aiConnectWizard.v1";
const DEFAULT_CHAT_INPUT_PLACEHOLDER = "Ask for something…";
const MAX_AUTO_REVEAL_HISTORY_FETCHES = 3;
const ADAPTIVE_SHARED_BROWSER_WIDTH_PX = 640;
const ASSISTANT_AVATAR_GUTTER_PLACEHOLDER = (
  <span aria-hidden="true" className="h-8 w-8 shrink-0 pointer-events-none" />
);

type ChatPanelJobThread = {
  conversationId: string;
  jobId: string;
};

function hasVisibleConversationAnchor(messages: ChatMessage[]): boolean {
  return messages.some((message) => {
    if (message.role === "user") {
      return true;
    }
    const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
    if (messageType === "agent_job_thread") {
      return false;
    }
    return message.content.trim().length > 0;
  });
}

export function ChatPanel({ jobThread }: { jobThread?: ChatPanelJobThread | null } = {}) {
  const location = useLocation();
  const { user } = useAuth();
  const currentUserId = user?.id ?? null;
  const runtimeMenu = useRuntimeMenuOptions();
  const rootRef = useRef<HTMLDivElement>(null);
  const [chatScrollbarWidth, setChatScrollbarWidth] = useState(0);
  const {
    runtime: runtimeContext,
    currentRuntime,
  } = runtimeMenu;
  const {
    preferredRuntimeId,
    effectiveRuntimeId,
    runtimeReady,
    refreshRuntimeStatuses,
    setSessionRuntimeOverride,
    waitingForPreferredRuntime,
    ensureDesktopRuntime,
    ensureHostedRuntime,
    hostedRuntimeEnsuring,
    hostedRuntimeStopAtMs,
    runtimeEnsureError,
    runtimeEnsureLimit,
    runtimeStatuses,
    runs,
    sharedBrowserHostPolicy,
  } = runtimeContext;
  const {
    projectKey: conversationsProjectKey,
    remoteConversationHistoryResolved = true,
    remoteConversationHistoryError = null,
    retryRemoteConversationHistory,
    conversations,
    appendMessages,
    replaceMessages,
    createConversation,
    setConversationDraft,
    recoverDraft,
    setNextDraft,
    setReviewDraft,
  } = useConversations();
  const {
    activeConversationId,
    messages: recentMessages,
    inputValue,
    inputEditorState,
    assistantEnabled,
    extraAgentHandles,
    agentHandles,
    onAssistantEnabledChange,
    onRemoveAgentHandle,
    isAssistantTyping,
    isAssistantDispatching,
    canReadHistory,
    hasMoreHistory: hasMoreRecentHistory,
    isHistoryLoading: isRecentHistoryLoading,
    isInitialHistoryLoading: isInitialRecentHistoryLoading,
    hasResolvedHistory: hasResolvedRecentHistory,
    latestArrivalMessages,
    initialHistoryError: recentHistoryError,
    retryInitialHistory: retryRecentHistory,
    loadOlderMessages: loadOlderRecentMessages,
    onInputChange,
    onRecordMessage,
    onMaybeAutoTitleConversation,
    onResolveGroupParticipationBeforeSubmit,
    onSubmit,
    stickyMentionedAgentByConversationRef,
  } = useConversation();
  const latestInputValueRef = useRef(inputValue);
  const recentMessageSelectionRef = useRef<{
    messageId: string;
    selectedText: string;
    capturedAt: number;
  } | null>(null);
  const [tabAutocomplete, setTabAutocomplete] = useState(() => readComposerInlineCompletionPreference());
  const [composerInlineCompletion, setComposerInlineCompletion] = useState<{
    draftKey: string; credentialId: string; prefix: string; text: string;
  } | null>(null);
  const dismissedCompletion = useRef<string | null>(null);
  const completionRequest = useRef<AbortController | null>(null);
  const dismissCompletion = useCallback(() => {
    completionRequest.current?.abort();
    setComposerInlineCompletion(null);
  }, []);
  useLayoutEffect(() => {
    latestInputValueRef.current = inputValue;
  }, [inputValue]);
  const latestInputEditorStateRef = useRef<string | null>(inputEditorState);
  useEffect(() => {
    latestInputEditorStateRef.current = inputEditorState;
  }, [inputEditorState]);
  useEffect(() => {
    if (typeof document === "undefined") {
      return undefined;
    }
    const handleSelectionChange = () => {
      const selection = getCurrentMessageSelection();
      if (!selection) {
        return;
      }
      recentMessageSelectionRef.current = {
        ...selection,
        capturedAt: Date.now(),
      };
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, []);
  const { showStatus } = useStatus();
  const {
    activeProjectId,
    activeProjectName,
    projectInitialized,
    projectAccessPending,
    projectAccessBlocked,
    projectAccessUnavailable,
    projectCapabilitiesResolved,
    effectiveProjectRole,
    canWriteProject,
    canShareProject: serverCanShareProject,
    chatAttachments,
  } = useProject();
  const chatAttachmentsUnavailableReason = resolveChatAttachmentsUnavailableReason(chatAttachments);
  const projectWriteDisabled =
    projectCapabilitiesResolved === false ||
    (projectCapabilitiesResolved === true && canWriteProject === false);
  const projectReadOnly =
    projectCapabilitiesResolved === true &&
    (effectiveProjectRole === "viewer" || canWriteProject === false);
  const latestProjectAccessRef = useRef({ projectReadOnly, projectWriteDisabled });
  latestProjectAccessRef.current = { projectReadOnly, projectWriteDisabled };
  // Written further down, once useChatOrgMembers has resolved this user's org
  // role. Only an org member reaches a useful Team settings -> Members list; a
  // project guest only reads there that they are not in the team, so a guest
  // gets copy naming someone they can actually reach instead of a button into
  // a dead end.
  const latestOrgMembershipRef = useRef(false);
  const ensureProjectWriteAccess = useCallback(() => {
    const latestAccess = latestProjectAccessRef.current;
    if (!latestAccess.projectWriteDisabled) {
      return true;
    }
    if (!latestAccess.projectReadOnly) {
      showStatus("Checking your access to this space. Try again in a moment.", "warning", 3500);
      return false;
    }
    if (!latestOrgMembershipRef.current) {
      showStatus(
        "This space is read-only for your account. Ask whoever shared it with you for edit access.",
        "warning",
        3500,
      );
      return false;
    }
    showStatus(
      "This space is read-only for your account. Ask an admin for edit access.",
      "warning",
      6000,
      {
        actionLabel: "Open team settings",
        onAction: () => {
          if (typeof window === "undefined") {
            return;
          }
          // WorkspaceTabsProvider is mounted below the providers this panel runs
          // in, so route the tab open through StudioLayout the same way
          // "instafy:open-source-control" does.
          window.dispatchEvent(new CustomEvent("instafy:open-org-members"));
        },
      },
    );
    return false;
  }, [showStatus]);
  const activeConversationControllerId = useMemo(() => {
    if (!activeConversationId) {
      return null;
    }
    return conversations.find((conversation) => conversation.localId === activeConversationId)?.controllerId ?? null;
  }, [activeConversationId, conversations]);
  const goToStudio = useStudioNavigation();
  const { resolveConversationLocalId } = useConversationMessageMetadata();
  const { rememberChat, chatReturn } = useStudioChatReference();
  const searchReturn = useStudioSearchReturn();
  const messageQueryClient = useQueryClient();
  const { tabs: workspaceTabs, keepTabOpen, openPanelTab, openConversationTab, openJobThreadTab, requestUrlPush, peekUrlNavigation } = useWorkspaceTabs();
  // The parent consumes this intent in layout. Keep it through any further
  // renders before the URL arrives, but never reposition an outgoing chat on Back.
  const [openingTab, setOpeningTab] = useState(false);
  useLayoutEffect(() => {
    setOpeningTab(peekUrlNavigation?.() === "push");
  }, [activeConversationId, location.key, peekUrlNavigation]);
  const requestedMessageId = new URLSearchParams(location.search).get("messageId")?.trim() || null;
  const messageTargetActive = Boolean(requestedMessageId && !jobThread);
  const readingLocation = chatReadingLocation(location, openingTab && !jobThread && !messageTargetActive);
  const chatScrollHistoryVisit = resolveChatScrollHistoryVisit({
    location: readingLocation, canReadHistory, userId: currentUserId, projectId: activeProjectId ?? null,
    conversationsProjectKey, conversationId: activeConversationId,
    conversationControllerId: activeConversationControllerId, jobThread,
  });
  const messageContext = useMessageContext(messageTargetActive && chatScrollHistoryVisit && activeConversationControllerId
    ? { userId: chatScrollHistoryVisit.userId, projectId: chatScrollHistoryVisit.projectId,
      conversationId: activeConversationControllerId, messageId: requestedMessageId!, visitKey: chatScrollHistoryVisit.key }
    : null, recentMessages);
  const messages = messageTargetActive ? messageContext.messages : recentMessages;
  const unsavedWorkNotice = useUnsavedWorkNotice({ userId: currentUserId, messages });
  const hasMoreHistory = messageTargetActive ? messageContext.hasOlder : hasMoreRecentHistory;
  const isHistoryLoading = messageTargetActive ? messageContext.loading : isRecentHistoryLoading;
  const isInitialHistoryLoading = messageTargetActive
    ? !chatScrollHistoryVisit || (messageContext.loading && !messages.length)
    : isInitialRecentHistoryLoading;
  const initialHistoryError = messageTargetActive ? messageContext.error : recentHistoryError;
  const displayedHistoryError = messageTargetActive && messageContext.newerError ? null : initialHistoryError;
  const retryInitialHistory = messageTargetActive ? messageContext.retry : retryRecentHistory;
  const loadOlderMessages = messageTargetActive ? messageContext.loadOlder : loadOlderRecentMessages;
  const recentMessagesRef = useRef(recentMessages);
  recentMessagesRef.current = recentMessages;
  useEffect(() => {
    if (!messageContext.accessDenied || !currentUserId || !activeConversationId || !activeConversationControllerId) return;
    messageQueryClient.removeQueries({ queryKey: ["conversation-messages", currentUserId, activeConversationControllerId], exact: true });
    messageQueryClient.removeQueries({ queryKey: ["conversation-messages-latest", currentUserId, activeConversationControllerId], exact: true });
    // What only this page has goes back in the message box once the chat
    // itself is refused too (useConversationHistoryState.ts).
    replaceMessages(activeConversationId, recentMessagesRef.current.filter(isUnsentMessage));
  }, [messageContext.accessDenied, currentUserId, activeConversationId, activeConversationControllerId, messageQueryClient, replaceMessages]);
  const returnToLatestMessages = useCallback(() => {
    if (!activeProjectId || !activeConversationId) return;
    goToStudio({ kind: "conversation", projectId: activeProjectId, conversationId: activeConversationId,
      conversationControllerId: activeConversationControllerId }, {
      replace: true, searchOriginToken: searchReturn.originToken ?? undefined, fromChatVisit: chatReturn?.fromChatVisit,
    });
  }, [activeProjectId, activeConversationId, activeConversationControllerId, goToStudio, searchReturn.originToken, chatReturn?.fromChatVisit]);
  const leaveOpenedMessage = useCallback(() => {
    if (messageTargetActive) returnToLatestMessages();
  }, [messageTargetActive, returnToLatestMessages]);
  const {
    browserSessionOpen,
    browserSessionOpenedInPage,
    browserSessionStateHydrated,
    exactBrowserRuntimeId,
    browserSessionExpandRequestToken,
    browserViewClosed,
    closeBrowserView,
    handleBrowserRuntimeIdResolved,
    handleBrowserSessionOpenChange,
    handleHiddenBrowserSessionUnavailable,
    handleToggleBrowserSession,
    hasHiddenBrowserSession,
    openBrowserSession,
    resumeBrowserSession,
    preferredBrowserRuntimeId,
    requestBrowserSessionExpand,
    resolvedBrowserRuntimeId,
  } = useChatBrowserSessionState({
    currentUserId,
    activeConversationControllerId,
    activeConversationId,
    activeProjectId: activeProjectId ?? null,
    effectiveRuntimeId,
    preferredRuntimeId: preferredRuntimeId ?? null,
    refreshRuntimeStatuses,
    setSessionRuntimeOverride,
  });
  const { conversationWorkspace, conversationSurfaces, setConversationBrowser, openConversationTab: openSurfaceConversation } = useWorkspaceTabs();
  const surfaceScope = conversationSurfaceScope(currentUserId, activeProjectId ?? null, activeConversationId);
  const multiAgentRunContext = useMemo(() => ({ runs, scopeKey: surfaceScope }), [runs, surfaceScope]);
  const { read: readSurfaces, update: updateSurfaces } = conversationSurfaces;
  const surfaces = readSurfaces(surfaceScope);
  const dirtyFilePaths = useWorkspaceStore(store => store.state.code.files
    .filter(file => file.modified !== file.generated).map(file => file.path).join("\0"));
  const dirtyFiles = useMemo(() => new Set(dirtyFilePaths.split("\0")), [dirtyFilePaths]);
  const unavailablePaths = useWorkspaceStore(store => store.state.code.files
    .filter(file => file.refreshIssue).map(file => file.path).join("\0"));
  const previewSurfaceRatio = useCallback((ratio: number) => {
    rootRef.current?.style.setProperty("--conversation-resource-ratio", String(ratio));
  }, []);
  const selectSurface = useCallback((id: string) => {
    updateSurfaces(surfaceScope, state => selectConversationView(state, id));
  }, [surfaceScope, updateSurfaces]);
  const setBrowserSubtab = selectSurface;
  const browserSubtab = surfaces.activeId;
  const [surfaceWidth, setSurfaceWidth] = useState(0);
  const hasBrowserView = browserSessionOpen || hasHiddenBrowserSession;
  // The Browser tab's close: only the view closes, never the browser or a
  // turn Octo runs in it, and Chat comes forward if Browser was in front. The
  // view bar's own tab calls this too (setConversationBrowser).
  const closeBrowserTab = useCallback(() => {
    updateSurfaces(surfaceScope, closeConversationBrowser);
    closeBrowserView();
  }, [closeBrowserView, surfaceScope, updateSurfaces]);
  // Each preview tab shows its site's 📍 while that site has the person's location.
  useLocationSitesVersion();
  const hasResources = hasBrowserView || surfaces.files.length > 0 || surfaces.previews.length > 0;
  const resourceId = conversationResourceId(surfaces, hasBrowserView);
  const activeSurfaceId = conversationWorkspace && jobThread ? "chat" : surfaces.activeId === "browser" && !hasBrowserView ? "chat" : surfaces.activeId;
  const wideSurfaces = surfaceWidth >= 1024;
  const splitSurfaces = !(conversationWorkspace && jobThread) && wideSurfaces && surfaces.split && hasResources;
  const browserVisible = hasBrowserView && resourceId === "browser" && (splitSurfaces || activeSurfaceId === "browser");
  const chatVisible = splitSurfaces || activeSurfaceId === "chat" || !hasResources;
  const [fileOpenRequest, setFileOpenRequest] = useState<{ scope: string | null; request: OpenWorkspaceFileEventDetail } | null>(null);
  const openSurfaceFile = useCallback((requested: OpenWorkspaceFileEventDetail, focus?: "chat") => {
    if (requested.projectId && requested.projectId !== activeProjectId) return;
    const path = requested.path.trim();
    if (!path) return;
    const detail = { ...requested, markdownView: fileViewFromChat(requested) };
    updateSurfaces(surfaceScope, state => {
      const next = openConversationFile(state, {
        id: `file:${path}`, path,
        line: detail.line ?? undefined, markdownView: detail.markdownView,
      });
      return focus === "chat" ? selectConversationView(next, "chat") : next;
    });
    setFileOpenRequest({ scope: surfaceScope, request: { ...detail, path, projectId: activeProjectId } });
    // Run threads share the task's files; selecting one leaves the transcript view.
    if (conversationWorkspace && jobThread && activeConversationId) openSurfaceConversation(activeConversationId);
  }, [activeProjectId, activeConversationId, conversationWorkspace, jobThread, openSurfaceConversation, surfaceScope, updateSurfaces]);
  const [fileDetails, setFileDetails] = useState<{ scope: string | null; details: FileArtifactDetails } | null>(null);
  // Model bytes live in the viewer, outside the text buffer store. Switching
  // views must not reintroduce a missing model as a nearby file or draft target.
  const [unavailableModels, setUnavailableModels] = useState<{ scope: string; paths: Set<string> }>();
  const onArtifactDetails = useCallback((details: FileArtifactDetails | null) => {
    setFileDetails(details ? { scope: surfaceScope, details } : null);
    if (!surfaceScope || !details || modelFormat(details.path) !== "glb") return;
    setUnavailableModels(previous => {
      const known = previous?.scope === surfaceScope ? previous.paths : undefined;
      if (!!known?.has(details.path) === !!details.unavailable) return previous;
      const paths = new Set(known);
      if (details.unavailable) paths.add(details.path);
      else paths.delete(details.path);
      return { scope: surfaceScope, paths };
    });
  }, [surfaceScope]);
  const unavailableFiles = useMemo(() => {
    const paths = new Set(unavailablePaths.split("\0"));
    if (unavailableModels?.scope === surfaceScope) unavailableModels.paths.forEach(path => paths.add(path));
    return paths;
  }, [surfaceScope, unavailableModels, unavailablePaths]);
  const excludedModels = useMemo(() => new Set([...dirtyFiles, ...unavailableFiles]), [dirtyFiles, unavailableFiles]);
  const selectedFile = surfaces.files.find(file => file.id === resourceId);
  const onMissingFile = useCallback((path: string) => {
    if (!selectedFile || selectedFile.path !== path || dirtyFiles.has(path)) return;
    updateSurfaces(surfaceScope, state => {
      if (conversationResourceId(state, hasBrowserView) !== selectedFile.id ||
          !state.files.includes(selectedFile)) return state;
      const next = closeConversationFile(state, selectedFile.id, hasBrowserView);
      return { ...next, activeId: "chat", split: false };
    });
  }, [selectedFile, dirtyFiles, hasBrowserView, surfaceScope, updateSurfaces]);
  const selectedPreview = surfaces.previews.find(preview => preview.id === resourceId);
  const savedScope = conversationSurfaces.savedScope?.(surfaceScope) ?? null;
  const visiblePreviewId = visibleSitePreviewId(surfaces, { resourceId, activeId: activeSurfaceId, split: splitSurfaces });
  const openSurfacePreview = useCallback((preview: { previewId: string; title: string }) => {
    updateSurfaces(surfaceScope, state => openConversationPreview(state, preview));
    // As with files: a run thread shares the task's views, so opening one leaves the transcript.
    if (conversationWorkspace && jobThread && activeConversationId) openSurfaceConversation(activeConversationId);
  }, [activeConversationId, conversationWorkspace, jobThread, openSurfaceConversation, surfaceScope, updateSurfaces]);
  const onPageTitleChange = useCallback((previewId: string, pageTitle: string | null) => {
    updateSurfaces(surfaceScope, state => updatePreviewPageTitle(state, previewId, pageTitle), { transient: true });
  }, [surfaceScope, updateSurfaces]);
  const previewOpener = useMemo<ConversationPreviewOpener>(() => ({
    openPreview: openSurfacePreview,
    visiblePreviewId,
    titleFor: id => surfaces.previews.find(item => item.previewId === id)?.title,
  }), [openSurfacePreview, visiblePreviewId, surfaces.previews]);
  const fileRequest = useMemo(() => selectedFile ? (
    fileOpenRequest?.scope === surfaceScope && fileOpenRequest.request.path === selectedFile.path ? fileOpenRequest.request : {
      path: selectedFile.path, projectId: activeProjectId, line: selectedFile.line, markdownView: selectedFile.markdownView,
    }
  ) : null, [activeProjectId, fileOpenRequest, selectedFile, surfaceScope]);
  // A referenced chat may have last shown a file or preview. Wait for the
  // destination to own its saved views, then let the user switch tabs freely.
  const referenceVisit = savedScope && chatScrollHistoryVisit ? chatReturn?.fromChatVisit : undefined;
  const openedReference = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (messageTargetActive || (referenceVisit && referenceVisit !== openedReference.current)) selectSurface("chat");
    openedReference.current = referenceVisit;
  }, [messageTargetActive, referenceVisit, location.key, selectSurface]);
  // Whether this chat's Browser view shows a prompt, kept with the chat the
  // view said it for: a chat the person goes to never reads the prompt of
  // the one they left (useChatViewApprovalPending).
  const chatViewApproval = useChatViewApprovalPending(surfaceScope);
  const sharedBrowserApprovalPending = chatViewApproval.pending;
  const [browserTransport, setBrowserTransport] = useState<BrowserTransport>("shared");
  const browserTransportScopeKey = currentUserId && activeProjectId && activeConversationId
    ? JSON.stringify([currentUserId, activeProjectId, activeConversationId]) : null;
  const [browserTransportPreferenceScope, setBrowserTransportPreferenceScope] = useState<string | null>(null);
  const browserTransportPreferenceResolved = Boolean(browserTransportScopeKey && browserTransportPreferenceScope === browserTransportScopeKey);
  const [sharedBrowserActivated, setSharedBrowserActivated] = useState(false);
  const sharedBrowserActivationScopeRef = useRef<string | null>(null);
  const generatedBrowserPanelId = useId();
  const generatedChatPanelId = useId();
  const browserPanelId = conversationWorkspace ? "conversation-workspace-browser" : generatedBrowserPanelId;
  const chatPanelId = conversationWorkspace ? "conversation-workspace-chat" : generatedChatPanelId;
  const showBrowserSubtab = useCallback(() => setBrowserSubtab("browser"), [setBrowserSubtab]);
  useShowBrowserOnRequest(browserSessionOpen, browserSessionExpandRequestToken, showBrowserSubtab);
  const handleBrowserSubtabChange = useCallback(
    (tab: string) => {
      setBrowserSubtab(tab);
      if (tab === "browser" && !browserSessionOpen) {
        handleToggleBrowserSession();
      }
    },
    [browserSessionOpen, handleToggleBrowserSession, setBrowserSubtab],
  );
  // Octo paused on the person's fields: the page where they sign in comes
  // forward, as the Browser tab would.
  const showBrowserForHumanInput = useCallback(() => handleBrowserSubtabChange("browser"), [handleBrowserSubtabChange]);
  const runRecords = useMemo(() => Object.values(runs ?? {}), [runs]);
  useShowBrowserOnHumanInput({
    identity: JSON.stringify([currentUserId, activeProjectId, activeConversationId]),
    userId: currentUserId,
    messages,
    runs: runRecords,
    show: showBrowserForHumanInput,
  });
  // The pause in Instafy's browser that still waits for this person, read
  // from the chat's latest messages (whichever part of the chat is shown):
  // after a reload, on another device or with the view closed, the chat
  // still leads back to that page (useBrowserPauseTab, below).
  const openPause = useMemo(
    () => jobThread ? null : openBrowserPause(recentMessages, runRecords, currentUserId),
    [currentUserId, jobThread, recentMessages, runRecords],
  );
  const openPauseRun = openPause ? runRecords.find((run) => run.id === openPause.runId) ?? null : null;
  useEffect(() => {
    if (conversationWorkspace && !jobThread && surfaces.activeId === "browser" && hasHiddenBrowserSession && !browserSessionOpen) {
      handleToggleBrowserSession();
    }
  }, [conversationWorkspace, jobThread, surfaces.activeId, hasHiddenBrowserSession, browserSessionOpen, handleToggleBrowserSession]);
  const handleBackToChat = useCallback(() => {
    setBrowserSubtab("chat");
  }, [setBrowserSubtab]);
  const { onOpenProjectSettings, onOpenChatNavigation, onOpenHome, hasUnreadChats } = useWorkspaceControls();
  const activeConversationEntry = useMemo(() => {
    if (!activeConversationId) {
      return null;
    }
    return conversations.find((conversation) => conversation.localId === activeConversationId) ?? null;
  }, [activeConversationId, conversations]);
  const isAtLeastSmallViewport = useBreakpoint("sm");
  const { showComposerNavigationButton, showTouchBottomDock, touchLikeInput } = useStudioNavigationPosture();
  const panelOwnsSafeArea = showTouchBottomDock && chatVisible && !splitSurfaces && Capacitor.getPlatform() === "ios";
  const compactBrowserViewport = !isAtLeastSmallViewport;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const updateSize = (width: number, height: number) => {
      if (width < 1 || height < 1) {
        return;
      }
      setSurfaceWidth(width);
    };
    const rect = root.getBoundingClientRect();
    updateSize(Math.round(rect.width), Math.round(rect.height));
    if (typeof ResizeObserver !== "function") {
      const updateFromWindow = () => {
        const next = root.getBoundingClientRect();
        updateSize(Math.round(next.width), Math.round(next.height));
      };
      window.addEventListener("resize", updateFromWindow);
      return () => window.removeEventListener("resize", updateFromWindow);
    }
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect ?? root.getBoundingClientRect();
      updateSize(Math.round(next.width), Math.round(next.height));
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [jobThread]);
  const browserWidth = splitSurfaces ? surfaceWidth * surfaces.ratio : surfaceWidth;
  const compactBrowserBar = shouldUseCompactBrowserChrome({
    containerWidth: browserWidth || null,
    compactViewport: compactBrowserViewport,
  });
  const compactSharedBrowserViewport =
    surfaceWidth > 0
      ? browserWidth < ADAPTIVE_SHARED_BROWSER_WIDTH_PX
      : compactBrowserViewport;
  const pinChatMessagesToBottom = !messageTargetActive && shouldPinChatMessagesToBottom({
    hasMoreHistory,
    smallViewport: compactBrowserViewport,
  });
  const localQueueKeys = useMemo(() => {
    if (!activeProjectId || !activeConversationId || !currentUserId) {
      return null;
    }
    return chatSendQueueKeys(activeProjectId, activeConversationId, activeConversationControllerId, currentUserId);
  }, [activeConversationControllerId, activeConversationId, activeProjectId, currentUserId]);
  const [chatSendQueue, setChatSendQueue] = useChatLocalSendQueue(localQueueKeys, recentMessages);
  const [chatSendQueueExpanded, setChatSendQueueExpanded] = useState(false);
  const queuePreviewRef = useRef<HTMLButtonElement>(null);
  const toggleSendQueue = () => setChatSendQueueExpanded(current => !current);
  const [editingQueuedItem, setEditingQueuedItem] = useState<EditingQueuedChatItem | null>(null);
  const runtimeRecoveryInFlightRef = useRef<Promise<boolean> | null>(null);
  const runtimeRecoveryCooldownUntilRef = useRef(0);
  const staleStartingRecoveryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleStartingRecoveryKeyRef = useRef<string | null>(null);
  const staleStartingRecoveryCooldownUntilRef = useRef(0);
  const autoRevealHistoryConversationRef = useRef<string | null>(null);
  const autoRevealHistoryAttemptRef = useRef(0);
  useEffect(() => {
    setEditingQueuedItem(null);
    setChatSendQueueExpanded(false);
  }, [activeConversationId, activeProjectId]);
  const {
    dispatchServerSendQueueEntryNow,
    enqueueServerSendQueueItem,
    refreshServerSendQueue,
    removeServerSendQueueEntry,
    reorderServerSendQueueEntry,
    restoreServerSendQueueItem,
    serverQueueReordering,
    serverQueueHydrated,
    serverSendQueueItems,
  } = useChatServerSendQueue({
    conversationControllerId: activeConversationEntry?.controllerId ?? null,
    runtimeControllerEnabled,
  });
  const {
    createStash: createServerMessageStash,
    mutating: messageStashMutating,
    removeStash: removeServerMessageStash,
    stashes: messageStashes,
  } = useChatMessageStashes({
    conversationControllerId: activeConversationEntry?.controllerId ?? null,
    enabled: runtimeControllerEnabled,
  });
  const [restoredMessageStash, setRestoredMessageStash] =
    useState<ControllerMessageStash | null>(null);
  const restoredComposerEnvelope = useMemo(() => restoredMessageStash
    ? normalizeChatMessageStashEnvelope(restoredMessageStash.composerEnvelope)
    : null, [restoredMessageStash]);
  const restoredMetadata = restoredComposerEnvelope?.metadata ?? null;
  const canPick = !editingQueuedItem && !surfaces.artifactVersion;
  const newChatReady = activeProjectId && conversationsProjectKey === activeProjectId && projectInitialized &&
    projectCapabilitiesResolved && !projectAccessPending && !projectAccessBlocked && !projectAccessUnavailable &&
    remoteConversationHistoryResolved && !remoteConversationHistoryError && !isInitialHistoryLoading && !initialHistoryError &&
    !messageTargetActive && !jobThread && !projectReadOnly;
  const { target: modelPart, viewer: modelPartViewer, clear: clearModelPart } = useModelPartFocus(
    activeProjectId ?? null, savedScope ?? (newChatReady ? draftModelScope(surfaceScope, activeConversationEntry) : null),
    canPick && selectedFile && surfaces.artifactId === selectedFile.id &&
      (!restoredMessageStash || acceptsDraftPick(restoredMetadata, "model", selectedFile.path)) ? selectedFile.path : null,
    dirtyFiles, !!restoredMessageStash,
  );
  const { details: mapFeature, change: onMapFeature, clear: clearMapFeature } = useMapFeatureFocus(
    activeProjectId ?? null, savedScope,
    canPick && selectedPreview && surfaces.artifactId === selectedPreview.id &&
      (!restoredMessageStash || acceptsDraftPick(restoredMetadata, "preview", selectedPreview.previewId)) ? selectedPreview.previewId : null,
    dirtyFiles,
  );
  const restoredContext = useMemo(() => draftArtifactContext(
    restoredMetadata,
    mapFeature && selectedPreview ? { previewId: selectedPreview.previewId, details: mapFeature } : undefined,
    modelPart,
    unavailableFiles,
  ), [restoredMetadata, mapFeature, selectedPreview, modelPart, unavailableFiles]);
  useEffect(() => {
    setRestoredMessageStash(null);
  }, [activeConversationEntry?.controllerId]);
  const combinedChatSendQueue = useMemo<QueuedChatSendItem[]>(
    () =>
      serverSendQueueItems.length > 0
        ? [...serverSendQueueItems, ...chatSendQueue]
        : chatSendQueue,
    [chatSendQueue, serverSendQueueItems],
  );
  const { projectList } = useProjects();
  const sourceVisit = chatScrollHistoryVisit?.key;
  const sourceTitle = activeConversationEntry?.title;
  const personalHome = projectList.find(project => project.id === activeProjectId)?.isPersonalHome;
  const sourceSpace = personalHome ? "Home" : activeProjectName;
  const followReference = useCallback<typeof goToStudio>((destination, options) => {
    if (!sourceVisit || !rememberChat || destination.kind !== "conversation") return goToStudio(destination, options);
    // A connected chat may finish validation after the user has gone Back.
    const fromChatVisit = rememberChat(sourceVisit, {
      title: sourceTitle && !isDefaultConversationTitle(sourceTitle) ? sourceTitle.trim() : null,
      space: destination.projectId === activeProjectId ? null : sourceSpace,
    });
    if (fromChatVisit) goToStudio(destination, { ...options, fromChatVisit });
  }, [activeProjectId, goToStudio, rememberChat, sourceSpace, sourceTitle, sourceVisit]);
  const openConnectedChat = useConnectedChatOpener(activeProjectId, conversationsProjectKey, activeConversationId, location.key, followReference);
  const openReferencedMessage = useCallback<ConversationMessageOpener>((reference) =>
    "connectedProjectId" in reference ? openConnectedChat(reference) : openConversationMessageReference(reference, {
      activeProjectId, conversationsProjectKey, resolveConversationLocalId,
    }, followReference),
  [activeProjectId, conversationsProjectKey, followReference, openConnectedChat, resolveConversationLocalId]);
  const { billing: creditBilling, controllerEnabled: creditsControllerEnabled } = useCredits();
  const {
    members: projectMembers,
    initialLoading: projectMemberContextLoading,
    error: projectMembersError,
  } = useProjectMembers(activeProjectId);
  const {
    participants: conversationParticipants,
    loading: conversationParticipantsLoading,
    error: conversationParticipantsError,
  } = useConversationParticipants(
    activeConversationEntry?.controllerId ?? null,
    { enabled: runtimeControllerEnabled },
  );
  const personalBrowser = usePersonalBrowserBridge({
    active:
      browserTransportPreferenceResolved &&
      browserSessionOpen &&
      browserVisible &&
      browserTransport === "personal",
    profileUserId: currentUserId,
    projectId: activeProjectId ?? null,
    conversationBindingKey: activeConversationId ?? null,
  });
  useEffect(() => {
    if (
      !personalBrowser.checked ||
      !currentUserId ||
      !activeProjectId ||
      !activeConversationId ||
      !browserSessionStateHydrated ||
      browserTransportPreferenceResolved
    ) {
      return;
    }
    const nextTransport = resolveBrowserTransportSelection({
      resume: readBrowserSessionTransport(currentUserId, activeProjectId, activeConversationId)
        ?? (exactBrowserRuntimeId ? "shared" : null),
      preference: readBrowserTransportPreference(currentUserId),
      personalAvailable: personalBrowser.available,
    });
    setBrowserTransport(nextTransport);
    setBrowserTransportPreferenceScope(browserTransportScopeKey);
    setSharedBrowserActivated(browserSessionOpen && nextTransport === "shared");
  }, [
    activeProjectId,
    activeConversationId,
    browserTransportScopeKey,
    browserTransportPreferenceResolved,
    browserSessionStateHydrated,
    exactBrowserRuntimeId,
    currentUserId,
    personalBrowser.available,
    personalBrowser.checked,
    browserSessionOpen,
  ]);
  useEffect(() => {
    if (browserTransportPreferenceResolved && browserSessionOpen && currentUserId && activeProjectId && activeConversationId) {
      writeBrowserSessionTransport(currentUserId, activeProjectId, activeConversationId, browserTransport);
    }
  }, [browserTransportPreferenceResolved, browserSessionOpen, currentUserId, activeProjectId, activeConversationId, browserTransport]);
  const handleBrowserTransportChange = useCallback((transport: BrowserTransport) => {
    setBrowserTransportPreferenceScope(browserTransportScopeKey);
    if (transport === "shared") {
      setSharedBrowserActivated(true);
    }
    setBrowserTransport(transport);
    if (currentUserId) {
      writeBrowserTransportPreference(currentUserId, transport);
    }
  }, [currentUserId, browserTransportScopeKey]);
  const revealSharedBrowserApproval = useCallback(() => {
    // Approval requests belong to the mounted Shared Browser. Reveal that
    // surface without stealing focus from Chat or overwriting the user's saved
    // Personal Browser preference; Personal remains mounted for the next switch.
    setBrowserTransportPreferenceScope(browserTransportScopeKey);
    setSharedBrowserActivated(true);
    setBrowserTransport("shared");
  }, [browserTransportScopeKey]);
  // While the pause waits, the chat keeps its Browser tab, also where this
  // device has no view saved. The press under the pause and that tab both
  // bring Instafy's browser forward, where the pause is, never this device's
  // own in its place, and send Octo nothing. The chat's own tabs pick through
  // selectChatView; the conversation's view bar picks Browser through the
  // chat's views (browserPicked).
  const {
    offersTab: pauseOffersBrowserTab,
    open: openBrowserForPause,
    select: selectChatView,
  } = useBrowserPauseTab({
    pause: openPause,
    hasView: hasBrowserView,
    viewStateHydrated: browserSessionStateHydrated,
    viewClosed: browserViewClosed,
    browserPicked: conversationWorkspace && !jobThread && surfaces.activeId === "browser" && !browserSessionOpen,
    revealInstafyBrowser: revealSharedBrowserApproval,
    selectView: handleBrowserSubtabChange,
  });
  const browserTabShown = hasBrowserView || pauseOffersBrowserTab;
  const resumeSharedBrowser = useCallback((runtimeId: string) => {
    revealSharedBrowserApproval();
    resumeBrowserSession(runtimeId);
  }, [resumeBrowserSession, revealSharedBrowserApproval]);
  const replaceSharedBrowserResumeSearch = useSharedBrowserResumeSearchReplacement();
  const { runtimeId: requestedSharedBrowserRuntimeId, acknowledgeRuntimeResolved } = useSharedBrowserResume({
    search: location.search,
    projectId: activeProjectId ?? null,
    userId: currentUserId,
    ready: browserTransportPreferenceResolved && browserSessionStateHydrated &&
      conversationsProjectKey === activeProjectId && Boolean(activeConversationId),
    onResume: resumeSharedBrowser,
    onReplaceSearch: replaceSharedBrowserResumeSearch,
  });
  const handleSharedBrowserRuntimeResolved = useCallback((runtimeId: string | null) => {
    acknowledgeRuntimeResolved(runtimeId);
    handleBrowserRuntimeIdResolved(runtimeId);
  }, [acknowledgeRuntimeResolved, handleBrowserRuntimeIdResolved]);
  useSharedBrowserApprovalTransport({
    pending: sharedBrowserApprovalPending,
    transport: browserTransport,
    revealSharedBrowser: revealSharedBrowserApproval,
  });
  useEffect(() => {
    if (!browserTransportPreferenceResolved) {
      setSharedBrowserActivated(false);
      return;
    }
    const scope = browserSessionOpen
      ? `${currentUserId ?? "anonymous"}:${activeProjectId ?? "none"}`
      : null;
    if (sharedBrowserActivationScopeRef.current === scope) {
      return;
    }
    sharedBrowserActivationScopeRef.current = scope;
    setSharedBrowserActivated(Boolean(scope && browserTransport === "shared"));
  }, [
    activeProjectId,
    browserSessionOpen,
    browserTransport,
    browserTransportPreferenceResolved,
    currentUserId,
  ]);
  const outOfCredits = useMemo(() => {
    if (!creditsControllerEnabled) {
      return false;
    }
    if (creditBilling.creditLimit <= 0) {
      return false;
    }
    return creditBilling.creditBalance <= 0;
  }, [creditBilling.creditBalance, creditBilling.creditLimit, creditsControllerEnabled]);
  const chatClientSessionId = useMemo(() => getChatClientSessionId(), []);
  const aiConnectWizardStorageKey = useMemo(() => {
    if (!currentUserId || !activeProjectId) {
      return null;
    }
    return `${AI_CONNECT_WIZARD_STORAGE_PREFIX}:${currentUserId}:${activeProjectId}`;
  }, [activeProjectId, currentUserId]);
  const typingRealtimeEnabled =
    runtimeControllerEnabled &&
    hasSupabaseConfig &&
    typeof (supabase as unknown as { channel?: unknown }).channel === "function";
  const typingChannelRef = useRef<RealtimeChannel | null>(null);
  const typingChannelControllerIdRef = useRef<string | null>(null);
  const typingChannelSubscribedRef = useRef(false);
  const pendingTypingBroadcastRef = useRef<{
    conversationLocalId: string;
    controllerId: string | null;
    at: number;
  } | null>(null);
  const localTypingStateRef = useRef<{ isTyping: boolean; lastSentAt: number }>({
    isTyping: false,
    lastSentAt: 0,
  });
  const [typingPeerIds, setTypingPeerIds] = useState<string[]>([]);
  const activeOrgId = useMemo(() => {
    if (!activeProjectId) {
      return null;
    }
    const project = projectList.find((entry) => entry.id === activeProjectId) ?? null;
    return project?.orgId ?? null;
  }, [activeProjectId, projectList]);
  const {
    canShareProject,
    currentUserRole: orgMembersCurrentUserRole,
    error: orgMembersError,
    loading: orgMembersLoading,
    members: orgMembers,
  } = useChatOrgMembers({
    activeOrgId,
    currentUserId,
    enabled: runtimeControllerEnabled,
  });
  // A resolved org role is the gate SettingsPanel itself uses (`isOrgMember`)
  // to decide whether Team settings renders the member list or the guest
  // notice. Read above by ensureProjectWriteAccess, which is declared before
  // this hook runs.
  latestOrgMembershipRef.current = Boolean(orgMembersCurrentUserRole);
  const effectiveCanShareProject =
    projectCapabilitiesResolved === true
      ? serverCanShareProject === true
      : projectCapabilitiesResolved === false
        ? false
        : canShareProject;
  const mentionableUsers = useMemo(
    () => mergeMentionableMembers({ orgMembers, projectMembers, participants: conversationParticipants, currentUserId }),
    [conversationParticipants, currentUserId, orgMembers, projectMembers],
  );
  const isPrivateChat = activeConversationEntry?.visibility === "private";
  const sessionCandidates = useMemo(() => previewSessionCandidates(
    mentionableUsers, conversationParticipants, activeConversationEntry?.visibility,
    Boolean(currentUserId && activeConversationEntry?.controllerId && projectCapabilitiesResolved && canWriteProject
      && !projectMemberContextLoading && !orgMembersLoading && (!isPrivateChat || (!conversationParticipantsLoading && !conversationParticipantsError))),
  ), [mentionableUsers, conversationParticipants, activeConversationEntry, currentUserId, projectCapabilitiesResolved, canWriteProject,
    isPrivateChat, projectMemberContextLoading, orgMembersLoading, conversationParticipantsLoading, conversationParticipantsError]);

  // A partial directory can still support explicit selection, never a promise
  // to include everyone in the private chat.
  const completePrivateAudience = isPrivateChat && !projectMembersError && !orgMembersError &&
    conversationParticipants.every(person => person.userId === currentUserId ||
      sessionCandidates.some(candidate => candidate.userId === person.userId));

  const chatInputRef = useRef<ChatInputHandle | null>(null);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [preparedEmailInviteFromCommand, setPreparedEmailInviteFromCommand] =
    useState<PreparedEmailInvite | null>(null);
  const handlePreparedEmailInvite = useCallback((invite: PreparedEmailInvite) => {
    setPreparedEmailInviteFromCommand(invite);
    setAddMenuOpen(true);
  }, []);
  const handlePreparedEmailInviteConsumed = useCallback(() => {
    setPreparedEmailInviteFromCommand(null);
  }, []);
  const guardNavigation = useStudioGuardedNavigation();
  const hasComposerViewNavigation = showComposerNavigationButton && (hasResources || pauseOffersBrowserTab || (conversationWorkspace && workspaceTabs.some(tab => tab.workspaceOwner?.conversationId === activeConversationId)));
  const previewTabs = touchLikeInput && !splitSurfaces && visiblePreviewId
    ? (hasComposerViewNavigation ? "composer" : "header")
    : undefined;
  const { keepComposerTabOpen, keepComposerTabOpenForEdit } = useChatComposerPreviewTab({
    conversationId: activeConversationId,
    inputValue,
    inputEditorState,
    tabs: workspaceTabs,
    keepTabOpen,
  });
  const { pendingConversationInviteId, clearConversationInvite } = useWorkspaceUi();
  const [outOfCreditsAnchorTimestamp, setOutOfCreditsAnchorTimestamp] = useState<number | null>(null);

  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const [messageMenu, setMessageMenu] = useState<MessageMenuState | null>(null);
  const [workspaceGitSyncConflict, setWorkspaceGitSyncConflict] = useState<{
    projectId: string | null;
    error: string | null;
    detectedAt: number;
  } | null>(null);
  const resolveVisibleWorkspaceFileStaleNotice = useCallback(
    (notice: WorkspaceFileStaleNotice | null) => {
      if (!notice) {
        return null;
      }
      const noticeProjectId =
        typeof notice.projectId === "string" && notice.projectId.trim().length > 0
          ? notice.projectId.trim()
          : null;
      if (noticeProjectId && activeProjectId && noticeProjectId !== activeProjectId) {
        return null;
      }
      return notice;
    },
    [activeProjectId],
  );
  const [workspaceFileStaleNotice, setWorkspaceFileStaleNotice] = useState<WorkspaceFileStaleNotice | null>(() =>
    resolveVisibleWorkspaceFileStaleNotice(readWorkspaceFileStaleNotice()),
  );
  const [workspaceFileStaleBusy, setWorkspaceFileStaleBusy] = useState<null | "merge" | "reload">(null);
  const [workspaceFileStaleError, setWorkspaceFileStaleError] = useState<string | null>(null);
  // Reload latest reads the way the Files panel does and writes its buffer.
  const updateWorkspace = useCodeUpdater();
  const { mode: filesVersioningMode, originId: filesVersioningOriginId } = useActiveWorkspaceVersioning();
  // Keep a local capture through an access refresh. Never redirect a save
  // to a different origin, chat, user or space.
  const [scanScope, setScanScope] = useState<{ chat: string; origin: string; mode: "stateless" | "desktop" } | null>(null);
  const [fileScope, setFileScope] = useState<{ draft: string; origin: string } | null>(null);
  const [measureScope, setMeasureScope] = useState<string | null>(null);
  const spaceWritable = !projectWriteDisabled && !projectAccessBlocked && !projectAccessUnavailable && !projectAccessPending;
  const scanTarget = getPhotoScanner() && surfaceScope && activeProjectId && filesVersioningOriginId && spaceWritable &&
    (filesVersioningMode === "stateless" || filesVersioningMode === "desktop")
    ? { chat: surfaceScope, origin: filesVersioningOriginId, mode: filesVersioningMode } as const : null;
  useEffect(() => {
    if (scanScope && scanScope.chat !== surfaceScope) setScanScope(null);
  }, [scanScope, surfaceScope]);
  const [imageLightbox, setImageLightbox] = useState<ImageLightboxState | null>(null);
  const [attachmentOperationPending, setSendingAttachment] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const custom = event as CustomEvent<{
        projectId?: string | null;
        ok?: boolean;
        conflict?: boolean;
        error?: string | null;
      }>;
      const projectIdFromEvent =
        custom.detail && typeof custom.detail.projectId === "string" ? custom.detail.projectId : null;
      if (projectIdFromEvent && activeProjectId && projectIdFromEvent !== activeProjectId) {
        return;
      }

      if (custom.detail?.ok === true) {
        setWorkspaceGitSyncConflict(null);
        return;
      }

      if (custom.detail?.conflict === true) {
        const error =
          typeof custom.detail?.error === "string" && custom.detail.error.trim().length > 0
            ? custom.detail.error.trim()
            : null;
        setWorkspaceGitSyncConflict({
          projectId: projectIdFromEvent ?? activeProjectId ?? null,
          error,
          detectedAt: Date.now(),
        });
        return;
      }

      if (custom.detail?.ok === false) {
        setWorkspaceGitSyncConflict(null);
      }
    };
    window.addEventListener("instafy:workspace-git-sync-result", handler as EventListener);
    return () => {
      window.removeEventListener("instafy:workspace-git-sync-result", handler as EventListener);
    };
  }, [activeProjectId]);

  useEffect(() => {
    setWorkspaceFileStaleNotice(resolveVisibleWorkspaceFileStaleNotice(readWorkspaceFileStaleNotice()));
  }, [resolveVisibleWorkspaceFileStaleNotice]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const custom = event as CustomEvent<{
        projectId?: string | null;
        path?: string | null;
        label?: string | null;
        baseText?: string | null;
        localText?: string | null;
        detectedAt?: number | null;
        variant?: string | null;
        originId?: string | null;
      }>;
      const detail = custom.detail ?? null;
      if (!detail || typeof detail.path !== "string" || detail.path.trim().length === 0) {
        return;
      }

      const projectIdFromEvent =
        typeof detail.projectId === "string" && detail.projectId.trim().length > 0
          ? detail.projectId.trim()
          : null;
      if (projectIdFromEvent && activeProjectId && projectIdFromEvent !== activeProjectId) {
        return;
      }

      const path = detail.path.trim();
      const label =
        typeof detail.label === "string" && detail.label.trim().length > 0
          ? detail.label.trim()
          : path.split("/").pop() ?? path;
      const baseText = typeof detail.baseText === "string" ? detail.baseText : "";
      const localText = typeof detail.localText === "string" ? detail.localText : "";
      const detectedAt =
        typeof detail.detectedAt === "number" && Number.isFinite(detail.detectedAt)
          ? detail.detectedAt
          : Date.now();

      setWorkspaceFileStaleError(null);
      setWorkspaceFileStaleNotice({
        projectId: projectIdFromEvent ?? activeProjectId ?? null,
        path,
        label,
        baseText,
        localText,
        detectedAt,
        ...(detail.variant === "desktop" ? { variant: "desktop" as const } : {}),
        ...(typeof detail.originId === "string" && detail.originId ? { originId: detail.originId } : {}),
      });
    };
    window.addEventListener("instafy:workspace-file-stale", handler as EventListener);
    return () => {
      window.removeEventListener("instafy:workspace-file-stale", handler as EventListener);
    };
  }, [activeProjectId]);

  const resolveWorkspaceGitSyncConflict = useCallback(() => {
    const conversationId =
      activeConversationId ?? createConversation({ title: "Resolve conflicts", select: true }).localId;

    const prompt = [
      "We hit a version history conflict while saving changes.",
      "",
      "Please resolve it and get the project back to a clean state.",
      "",
      "Guidelines:",
      "- Prefer automatic merges for text files.",
      "- If a conflict involves a binary-like file (images, large blobs), ask me which version to keep.",
      "- Keep your explanation non-technical; summarize what changed and only ask when needed.",
      "",
      "Follow the git-canonical conflict playbook:",
      "- `packages/runtime-agent/assets/instafy/.agents/skills/instafy-git-canonical-conflicts/SKILL.md`",
      activeProjectId ? "" : null,
      activeProjectId ? "Project:" : null,
      activeProjectId ? `- ${activeProjectId}` : null,
      workspaceGitSyncConflict?.error ? "" : null,
      workspaceGitSyncConflict?.error ? "Error:" : null,
      workspaceGitSyncConflict?.error ? workspaceGitSyncConflict.error : null,
    ]
      .filter((line): line is string => typeof line === "string")
      .join("\n");

    setConversationDraft(conversationId, prompt);
    requestUrlPush();
    openConversationTab(conversationId);
  }, [
    activeConversationId,
    activeProjectId,
    createConversation,
    openConversationTab,
    requestUrlPush,
    setConversationDraft,
    workspaceGitSyncConflict?.error,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleDismiss = () => {
      setWorkspaceGitSyncConflict(null);
    };
    const handleResolve = () => {
      resolveWorkspaceGitSyncConflict();
    };

    window.addEventListener("instafy:workspace-git-conflict-dismiss", handleDismiss);
    window.addEventListener("instafy:workspace-git-conflict-resolve", handleResolve);
    return () => {
      window.removeEventListener("instafy:workspace-git-conflict-dismiss", handleDismiss);
      window.removeEventListener("instafy:workspace-git-conflict-resolve", handleResolve);
    };
  }, [resolveWorkspaceGitSyncConflict]);

  const workspaceGitSyncConflictDetails = useMemo(() => {
    if (!workspaceGitSyncConflict) {
      return null;
    }
    const errorSuffix = workspaceGitSyncConflict.error ? " Check the details and resolve the conflict." : "";
    return {
      testId: "workspace-git-conflict-card",
      icon: "terminal",
      overline: "Version history",
      title: "Merge conflict detected",
      description:
        "Two sets of changes touched the same files while saving a version." + errorSuffix,
      context: workspaceGitSyncConflict.error ? workspaceGitSyncConflict.error : null,
      actions: [
        {
          id: "resolve",
          label: "Resolve with Assistant",
          variant: "primary",
          event: "instafy:workspace-git-conflict-resolve",
          testId: "workspace-git-conflict-resolve",
        },
        {
          id: "dismiss",
          label: "Dismiss",
          variant: "ghost",
          event: "instafy:workspace-git-conflict-dismiss",
          testId: "workspace-git-conflict-dismiss",
        },
      ],
    } satisfies Record<string, unknown>;
  }, [workspaceGitSyncConflict]);

  const handleWorkspaceFileStaleDismiss = useCallback(() => {
    setWorkspaceFileStaleBusy(null);
    setWorkspaceFileStaleError(null);
    setWorkspaceFileStaleNotice(null);
    writeWorkspaceFileStaleNotice(null);
  }, []);

  // Retire an old conflict only when the file becomes unavailable. On
  // recovery the new conflict can arrive just before the store catches up.
  const previouslyUnavailable = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const previous = previouslyUnavailable.current;
    previouslyUnavailable.current = unavailableFiles;
    const path = workspaceFileStaleNotice?.path;
    if (path && unavailableFiles.has(path) && !previous.has(path)) handleWorkspaceFileStaleDismiss();
  }, [handleWorkspaceFileStaleDismiss, unavailableFiles, workspaceFileStaleNotice]);

  const handleWorkspaceFileStaleReload = useCallback(async () => {
    const notice = workspaceFileStaleNotice;
    if (!notice || typeof window === "undefined") {
      return;
    }
    setWorkspaceFileStaleBusy("reload");
    setWorkspaceFileStaleError(null);
    const result = await reloadStaleWorkspaceFile({
      notice,
      projectId: notice.projectId ?? activeProjectId ?? null,
      versioning: { mode: filesVersioningMode, originId: filesVersioningOriginId },
      runtimeId: effectiveRuntimeId ?? null,
      updateWorkspace,
    });
    setWorkspaceFileStaleBusy(null);
    if (result.status === "reloaded") {
      handleWorkspaceFileStaleDismiss();
    } else if (result.status === "failed") {
      setWorkspaceFileStaleError(result.error);
    }
  }, [
    activeProjectId,
    effectiveRuntimeId,
    filesVersioningMode,
    filesVersioningOriginId,
    handleWorkspaceFileStaleDismiss,
    updateWorkspace,
    workspaceFileStaleNotice,
  ]);

  const handleWorkspaceFileStaleMerge = useCallback(async () => {
    if (!ensureProjectWriteAccess()) {
      return;
    }
    const notice = workspaceFileStaleNotice;
    if (!notice) {
      return;
    }
    const conversationId = activeConversationId ?? createConversation({ title: "Merge changes", select: true }).localId;
    const projectId = notice.projectId ?? activeProjectId ?? null;
    if (!projectId) {
      setWorkspaceFileStaleError("Pick a space before merging changes.");
      return;
    }

    setWorkspaceFileStaleBusy("merge");
    setWorkspaceFileStaleError(null);

    try {
      const preservedDraft = latestInputValueRef.current;
      const preservedEditorState = latestInputEditorStateRef.current;

      if (!ensureProjectWriteAccess()) {
        return;
      }
      // Capture any edits since the warning only when the user requests a merge.
      const current = useWorkspaceStore.getState();
      const file = current.state.code.files.find((entry) => entry.path === notice.path);
      const merge = conflictForMerge(notice, current.activeProjectId, filesVersioningOriginId, file);
      if (!merge) {
        setWorkspaceFileStaleError("This draft has changed or is unavailable. Reopen the file to check your edits.");
        return;
      }
      await sendWorkspaceFileStaleMerge({
        notice: merge,
        chatAttachments,
        submit: (prompt, options) => onSubmit(conversationId, prompt, options),
      });

      if (preservedDraft.trim().length > 0) {
        onInputChange(activeConversationId ?? conversationId, preservedDraft, preservedEditorState);
      }

      handleWorkspaceFileStaleDismiss();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to start merge.";
      setWorkspaceFileStaleError(message);
    } finally {
      setWorkspaceFileStaleBusy(null);
    }
  }, [
    activeConversationId,
    activeProjectId,
    chatAttachments,
    createConversation,
    ensureProjectWriteAccess,
    handleWorkspaceFileStaleDismiss,
    filesVersioningOriginId,
    onInputChange,
    onSubmit,
    workspaceFileStaleNotice,
  ]);

  const anyAgentsEnabled = assistantEnabled || extraAgentHandles.length > 0;
  const conversationHumanPeerContext = useMemo(
    () =>
      resolveConversationHumanPeerContext({
        conversationVisibility: activeConversationEntry?.visibility ?? null,
        controllerConversationId: activeConversationEntry?.controllerId ?? null,
        currentUserId,
        orgMemberError: orgMembersError,
        orgMemberLoading: orgMembersLoading,
        orgMembers,
        participantError: conversationParticipantsError,
        participantLoading: conversationParticipantsLoading,
        participants: conversationParticipants,
        projectMemberError: projectMembersError,
        projectMemberLoading: projectMemberContextLoading,
        projectMembers,
        runtimeControllerEnabled,
      }),
    [
      activeConversationEntry?.controllerId,
      activeConversationEntry?.visibility,
      conversationParticipants,
      conversationParticipantsError,
      conversationParticipantsLoading,
      currentUserId,
      orgMembers,
      orgMembersError,
      orgMembersLoading,
      projectMemberContextLoading,
      projectMembers,
      projectMembersError,
    ],
  );
  // Skill-mode group silence affordances: the quiet "listening" chip and the
  // one-time decline hint only apply when other humans can see the
  // conversation and the default assistant is enabled for the sender.
  const groupListeningActive =
    assistantEnabled &&
    conversationHumanPeerContext.resolved &&
    conversationHumanPeerContext.hasHumanPeer;
  const octoSilenceHint = useOctoSilenceHint({
    runs,
    conversationControllerId: activeConversationEntry?.controllerId ?? null,
    eligible: groupListeningActive && !jobThread,
  });
  const gettingStartedConversationContext = useMemo(
    () =>
      resolveGettingStartedConversationContext({
        anyAgentsEnabled,
        conversationVisibility: activeConversationEntry?.visibility ?? null,
        controllerConversationId: activeConversationEntry?.controllerId ?? null,
        currentUserId,
        orgMemberError: orgMembersError,
        orgMemberLoading: orgMembersLoading,
        orgMembers,
        participantError: conversationParticipantsError,
        participantLoading: conversationParticipantsLoading,
        participants: conversationParticipants,
        projectMemberError: projectMembersError,
        projectMemberLoading: projectMemberContextLoading,
        projectMembers,
        runtimeControllerEnabled,
      }),
    [
      activeConversationEntry?.controllerId,
      activeConversationEntry?.visibility,
      anyAgentsEnabled,
      conversationParticipants,
      conversationParticipantsError,
      conversationParticipantsLoading,
      currentUserId,
      orgMembersError,
      orgMembers,
      orgMembersLoading,
      projectMemberContextLoading,
      projectMembers,
      projectMembersError,
    ],
  );
  const composerDraftKey = JSON.stringify([currentUserId, activeProjectId, activeConversationId]);
  // Keep the remaining hint stable if the person types through it. Never
  // attach an old completion to a changed prefix or a different chat.
  const composerInlineSuggestion = useMemo(
    () => tabAutocomplete && composerInlineCompletion?.draftKey === composerDraftKey &&
        inputValue.startsWith(composerInlineCompletion.prefix)
      ? buildComposerInlineSuggestion(composerInlineCompletion.prefix, composerInlineCompletion.text)
      : null,
    [tabAutocomplete, composerDraftKey, composerInlineCompletion, inputValue],
  );
  // The composer's own completion only: a reply's offered replies are never
  // shown, so none of them is ghost text or what Enter sends from an empty
  // composer.
  const composerGhostSuggestion = useMemo(
    () =>
      resolveComposerGhostSuggestion(
        inputValue,
        composerInlineSuggestion ? [composerInlineSuggestion] : [],
      ),
    [composerInlineSuggestion, inputValue],
  );
  const chatInputPlaceholder = useMemo(() => {
    if (anyAgentsEnabled) {
      return DEFAULT_CHAT_INPUT_PLACEHOLDER;
    }
    const mentions = listBuiltInAssistantMentionTokens();
    if (mentions.length === 0) {
      return "Message teammates…";
    }
    if (mentions.length === 1) {
      const mention = mentions[0];
      const displayName = getBuiltInAssistantDisplayName(mention) ?? mention;
      return `Message teammates… (type ${mention} to ask ${displayName})`;
    }
    return `Message teammates… (type ${mentions.slice(0, 2).join(" or ")} to route a built-in assistant)`;
  }, [anyAgentsEnabled]);
  const openAiManager = useCallback(() => {
    requestUrlPush();
    openPanelTab("ai", { activate: true });
  }, [openPanelTab, requestUrlPush]);

  const openNewAgent = useCallback(() => {
    keepComposerTabOpen();
    setPendingNewAgentProfile(activeConversationId);
    openAiManager();
  }, [activeConversationId, keepComposerTabOpen, openAiManager]);

  const openAgentProfileSettings = useCallback(
    (handle: string, agentId?: string) => {
      keepComposerTabOpen();
      setPendingAgentProfileTarget(handle, agentId);
      openAiManager();
    },
    [keepComposerTabOpen, openAiManager],
  );

  const {
    agentByHandle,
    availableAgents,
    layoutOctoId,
    rosterLookup,
    mentionableAgentHandles,
    primaryAgentHandleForPopover,
    refreshAvailableAgents,
    runAgentHandleByRunId,
    runAgentIdentityByRunId,
  } = useChatAgentRoster({
    activeConversationId,
    activeProjectId,
    agentHandles,
    assistantEnabled,
    currentUserId,
    extraAgentHandles,
    onRemoveAgentHandle,
    runs,
    setChatSendQueue,
    showStatus,
    stickyMentionedAgentByConversationRef,
  });
  // Handles belong to an owner, so a row's agent is the viewer's own only by
  // its exact id; the chat draws those from their current profile.
  const availableAgentById = useMemo(
    () => new Map(availableAgents.map((agent) => [agent.id, agent])),
    [availableAgents],
  );
  const goalAgentHandle = useMemo(
    () => latestGoalAgentHandle(activeConversationEntry?.activeGoal, Object.values(runs ?? {})),
    [activeConversationEntry?.activeGoal, runs],
  );
  // Whom the chat says the person talks to, while they haven't on this page.
  // With teammates there, a message that names nobody is for everyone again.
  const talkedTo = useMemo(
    () => activeConversationEntry && conversationHumanPeerContext.resolved && !conversationHumanPeerContext.hasHumanPeer
      ? agentTalkedTo({ ...activeConversationEntry, messages: recentMessages }, runs, currentUserId)
      : null,
    [activeConversationEntry, conversationHumanPeerContext, currentUserId, recentMessages, runs],
  );
  const resolvePromptAgentTargets = useCallback(
    (
      prompt: string,
      options?: {
        useSticky?: boolean;
        updateSticky?: boolean;
        answersAgentHandle?: string | null;
      },
    ) => {
      const conversationKey = activeConversationId ?? "";
      const stickyMentionedAgent =
        options?.useSticky !== false && conversationKey
          ? (stickyMentionedAgentByConversationRef.current.get(conversationKey) ?? talkedTo)
          : null;
      const selection = resolvePromptAgentSelection({
        prompt,
        assistantEnabled,
        extraAgentHandles,
        configuredAgentHandles: mentionableAgentHandles,
        stickyMentionedAgent,
        answersAgentHandle: options?.answersAgentHandle ?? (isPlainGoalResume(prompt) ? goalAgentHandle : null),
      });
      if (options?.updateSticky && conversationKey && selection.nextStickyMentionedAgent !== null) {
        stickyMentionedAgentByConversationRef.current.set(conversationKey, selection.nextStickyMentionedAgent);
      }
      return selection;
    },
    [
      activeConversationId,
      assistantEnabled,
      extraAgentHandles,
      goalAgentHandle,
      mentionableAgentHandles,
      stickyMentionedAgentByConversationRef,
      talkedTo,
    ],
  );

  const isChatInputFocused = useCallback(() => {
    if (typeof document === "undefined") {
      return false;
    }
    const element = document.getElementById("studio-chat-input");
    if (!element) {
      return false;
    }
    const active = document.activeElement;
    return active === element || (active instanceof HTMLElement && element.contains(active));
  }, []);

  const focusInput = useCallback(
    (options?: { force?: boolean }) => {
      if (Capacitor.isNativePlatform() && !options?.force && !isChatInputFocused()) {
        return;
      }
      chatInputRef.current?.focus();
    },
    [isChatInputFocused],
  );
  const clearInputEditor = useCallback(() => {
    chatInputRef.current?.clear();
  }, []);
  // Surfaces outside the chat tree (the agent profile card, panels) hand
  // keyboard focus to the composer after navigating here; without this the
  // popover's focus restore lands on <body> once its trigger unmounts.
  useEffect(() => {
    const handler = (event: Event) => {
      const target = (event as CustomEvent<string | null>).detail;
      if (target == null || target === activeConversationId) focusInput({ force: true });
    };
    window.addEventListener("instafy:focus-composer", handler);
    return () => window.removeEventListener("instafy:focus-composer", handler);
  }, [activeConversationId, focusInput]);
  // Carry the observed ID across the mobile/mention entrypoint; handles alone
  // cannot identify another user's bot. An open card belongs to this account/space.
  const [agentProfileTarget, setAgentProfileTarget] = useState<{
    identity: OpenAgentProfileDetail; projectId: string | null; userId: string | null;
  } | null>(null);
  const agentProfileModal = agentProfileTarget && agentProfileTarget.projectId === activeProjectId &&
    agentProfileTarget.userId === currentUserId ? agentProfileTarget.identity : null;
  const agentProfileCardIdentity = useMemo(
    () => agentProfileModal ? resolveOpenedAgentIdentity(agentProfileModal, agentByHandle) : null,
    [agentByHandle, agentProfileModal],
  );
  useEffect(() => {
    setAgentProfileTarget(null);
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<OpenAgentProfileDetail>).detail;
      const handle = detail?.handle;
      if (typeof handle === "string" && handle) {
        setAgentProfileTarget({ identity: detail, projectId: activeProjectId, userId: currentUserId });
      }
    };
    window.addEventListener(OPEN_AGENT_PROFILE_EVENT, handler);
    return () => window.removeEventListener(OPEN_AGENT_PROFILE_EVENT, handler);
  }, [activeProjectId, currentUserId]);
  // This identity belongs to one mounted Shared Browser surface. Keeping it in
  // memory avoids duplicate tabs or side-by-side surfaces replacing each other,
  // while remaining stable across transport and network reconnects.
  const sharedBrowserSurfaceSessionId = useMemo(() => generateUUID(), []);
  // What the open browser view shows (off, opening, live, failed, blocked),
  // or null while it is closed. Its pages are read only while it is opening
  // or live; a closed (hidden) one keeps its own rules.
  const [sharedBrowserViewKind, setSharedBrowserViewKind] = useState<HostedBrowserViewKind | null>(null);
  const sharedBrowserPagesActive = hostedBrowserPagesActive(sharedBrowserViewKind);
  // Who else is in the browser view (from the view's collaboration socket).
  // Its page list and the automatic-open decision below both read it.
  const [sharedBrowserPresence, setSharedBrowserPresence] = useState<SharedBrowserPresence | null>(null);
  // A card is opening Instafy's browser by itself (useChatBrowserRequest): its
  // tabs are read at the fast pace meanwhile, so the card's turn goes out as
  // soon as the browser lists one, with the person in Chat too.
  const [browserCardOpening, setBrowserCardOpening] = useState(false);
  // Work is running in the space. The browser view polls fast only then, and
  // Clear data's confirmation says that clearing restarts the machine.
  const spaceRunActive = useMemo(() => {
    const now = Date.now();
    return Object.values(runs ?? {}).some((run) =>
      (!run.projectId || run.projectId === (activeProjectId ?? null)) &&
      isRunActivelyProgressing(run, now));
  }, [activeProjectId, runs]);
  const {
    clearPendingBrowserLaunchMode,
    handleClearPendingNewBrowserSession,
    handleOpenBrowserFromLauncher,
    handlePrepareNewBrowserSession,
    handleSelectBrowserSessionPage,
    pendingBrowserLaunchMode,
    sharedBrowserCapabilities,
    sharedBrowserCapabilitiesResolved,
    sharedBrowserCapabilitiesUnsupported,
    sharedBrowserChromePages,
    sharedBrowserChromeResolved,
    sharedBrowserChromeReadAtMs,
    refreshSharedBrowserPages,
    sharedBrowserHostNotReadySinceMs,
    sharedBrowserCommandPending,
    sharedBrowserCommandError,
    clearSharedBrowserCommandError,
    navigateSharedBrowserPage,
    goBackInSharedBrowser,
    goForwardInSharedBrowser,
    reloadSharedBrowserPage,
    keepSharedBrowserPage,
    openSharedBrowserPage,
    sharedBrowserCanOpenPage,
    focusSharedBrowserPageQuietly,
    setPendingBrowserLaunchMode,
  } = useChatComposerBrowserTargeting({
    activeConversationId,
    activeProjectId,
    browserSessionOpen,
    browserSessionId: sharedBrowserSurfaceSessionId,
    sharedBrowserActivated,
    browserTransport,
    focusInput,
    hasHiddenBrowserSession,
    onHiddenBrowserSessionUnavailable: handleHiddenBrowserSessionUnavailable,
    openBrowserSession,
    preferredBrowserRuntimeId,
    requestBrowserSessionExpand,
    resolvedBrowserRuntimeId,
    showStatus,
    sharedBrowserPagesActive,
    sharedBrowserPagesPollFast: sharedBrowserPagesFast({
      runActive: spaceRunActive,
      cardOpening: browserCardOpening,
      presence: sharedBrowserPresence,
    }),
    sharedBrowserSurfaceVisible: browserVisible,
    // The person's own message sent straight to the browser opens with this
    // tab hidden too (useChatBrowserRequest), and its turn waits on the tabs.
    sharedBrowserPagesPollWhileHidden: browserCardOpening,
  });
  // This chat's own tab in Instafy's browser (chatBrowserTab.ts): its browser
  // turns go there, never to a page another chat left on screen.
  const projectRuns = runRecords;
  // A chat with nothing sent yet has no id: its tab is kept under its local
  // one until then, so its Browser view shows a tab of its own too.
  const newChatBrowserId = activeConversationId ? newChatBrowserTabId(activeConversationId) : null;
  const chatBrowserScopeId = activeConversationControllerId ?? newChatBrowserId;
  const chatBrowserTab = useChatBrowserTab({
    scope: {
      userId: currentUserId,
      projectId: activeProjectId ?? null,
      conversationId: chatBrowserScopeId,
      runtimeId: resolvedBrowserRuntimeId,
    },
    runs: projectRuns,
    pages: sharedBrowserChromePages,
    canOpenPage: sharedBrowserCanOpenPage,
    openPage: openSharedBrowserPage,
    newChatId: newChatBrowserId,
  });
  const chooseChatBrowserTab = chatBrowserTab.choose;
  const resolveChatBrowserTab = chatBrowserTab.resolveForTurn;
  // A message aimed at the browser goes to this chat's own tab, and the
  // Browser tab is named after it: never the tab another chat left in front.
  const chatBrowserMessageTarget = useMemo(
    () => browserTransport === "shared"
      ? chatBrowserTarget({
        tab: chatBrowserTab.tab,
        pages: sharedBrowserChromePages,
        resolved: sharedBrowserChromeResolved,
        canOpenPage: sharedBrowserCanOpenPage,
      })
      : null,
    [browserTransport, chatBrowserTab.tab, sharedBrowserCanOpenPage, sharedBrowserChromePages, sharedBrowserChromeResolved],
  );
  const preferredBrowserPage = chatBrowserMessageTarget?.page ?? null;
  const sharedBrowserBindingPage = chatBrowserMessageTarget?.bindingPage ?? null;
  // The chat's Browser view shows the chat's own tab (nextChatBrowserViewStep).
  const sharedBrowserPresenceKnown = sharedBrowserPresence?.status === "known";
  const sharedBrowserRemoteController = sharedBrowserPresence?.remoteController === true;
  // Only the person who holds the browser's control may bring a tab to the
  // front: until they do (nobody holds it, as after Release), the view waits,
  // and brings the chat's tab forward once they take control.
  const sharedBrowserSelfControls = sharedBrowserPresence?.selfControls !== false;
  const chatBrowserTurnUnderWay = browserTurnUnderWay(
    projectRuns, { conversationId: activeConversationControllerId, runtimeId: resolvedBrowserRuntimeId }, "chat");
  const anyBrowserTurnUnderWay = browserTurnUnderWay(
    projectRuns, { conversationId: activeConversationControllerId, runtimeId: resolvedBrowserRuntimeId }, "any");
  // The tabs this chat's Browser view shows (BrowserSessionModal): the chat's
  // own tab and the tabs Octo opened in the chat's turns, while the browser
  // lists them as Octo's: during the turn, and after it until the list names
  // the one Octo read in last as the chat's page. Never another chat's page:
  // any other tab in front leaves a blank stage. Null for an older browser
  // that cannot give a chat a tab of its own: its view shows the tab in
  // front, as before.
  const chatView = useChatViewTabs({
    chatKey: JSON.stringify([currentUserId, activeProjectId ?? null, chatBrowserScopeId, resolvedBrowserRuntimeId]),
    enabled: browserTransport === "shared" && sharedBrowserCanOpenPage !== false,
    chatTab: chatBrowserTab.tab,
    pages: sharedBrowserChromePages,
    chatTurnUnderWay: chatBrowserTurnUnderWay,
  });
  const chatViewPageIds = chatView.pageIds;
  const chatViewStepTabId = chatView.stepTab?.id ?? null;
  const chatViewStepTabActive = chatView.stepTab?.isActive === true;
  const anotherChatBrowserTurn = anyBrowserTurnUnderWay && !chatBrowserTurnUnderWay;
  const chatTabOpening = useChatBrowserView({
    scopeKey: JSON.stringify([currentUserId, activeProjectId ?? null, chatBrowserScopeId, resolvedBrowserRuntimeId]),
    onScreen: browserVisible && browserTransport === "shared",
    free: sharedBrowserPresenceKnown && !sharedBrowserRemoteController && sharedBrowserSelfControls,
    chatId: chatBrowserScopeId,
    tabId: chatViewStepTabId,
    tabActive: chatViewStepTabActive,
    canOpenTab: canWriteProject && sharedBrowserChromeResolved && sharedBrowserCanOpenPage !== null,
    chatTurnUnderWay: chatBrowserTurnUnderWay,
    anyTurnUnderWay: anyBrowserTurnUnderWay,
    resolveTab: resolveChatBrowserTab,
    focusTab: focusSharedBrowserPageQuietly,
  });
  const browserModeActive = browserSessionOpen && browserVisible;
  // A skill setup's composer answers the setup: its replies stay chat turns
  // while the browser is shown, and a walk there goes on only through the
  // browser's own controls (the card's button, Let Octo continue).
  const skillSetupConversation = useMemo(
    () => isSkillSetupConversation({
      messages: recentMessages,
      olderMessagesUnloaded: hasMoreRecentHistory,
      title: activeConversationEntry?.title,
    }),
    [activeConversationEntry?.title, hasMoreRecentHistory, recentMessages],
  );
  const browserRequestIdentity = JSON.stringify([currentUserId, activeProjectId, activeConversationId]);
  const sharedBrowserViewerKind = useMemo(
    () =>
      resolveSharedBrowserViewerKind(
        sharedBrowserCapabilities,
        sharedBrowserCapabilitiesUnsupported,
        compactSharedBrowserViewport,
      ),
    [
      compactSharedBrowserViewport,
      sharedBrowserCapabilities,
      sharedBrowserCapabilitiesUnsupported,
    ],
  );
  const sharedBrowserChrome = useMemo<SharedBrowserChromeProps | null>(() => {
    const controls = sharedBrowserCapabilities?.controls;
    if (
      !sharedBrowserCapabilities?.viewportOnly ||
      !controls
    ) {
      return null;
    }
    return {
      pages: sharedBrowserChromePages,
      resolved: sharedBrowserCapabilitiesResolved && sharedBrowserChromeResolved,
      pendingAction: sharedBrowserCommandPending,
      error: sharedBrowserCommandError,
      controls,
      compact: compactBrowserBar,
      onNavigate: (pageId, url) => {
        // The person sends this tab somewhere: it is this chat's tab now,
        // once the browser took the address.
        void navigateSharedBrowserPage(pageId, url).then((sent) => {
          if (sent) chooseChatBrowserTab(pageId);
        });
      },
      onBack: (pageId) => {
        void goBackInSharedBrowser(pageId);
      },
      onForward: (pageId) => {
        void goForwardInSharedBrowser(pageId);
      },
      onReload: (pageId) => {
        void reloadSharedBrowserPage(pageId);
      },
      onFocusPage: (pageId) => {
        // The person picks this tab: this chat's next browser turn uses it,
        // once it is the tab on screen.
        void handleSelectBrowserSessionPage(pageId).then((focused) => {
          if (focused) chooseChatBrowserTab(pageId);
        });
      },
      onClearError: clearSharedBrowserCommandError,
    };
  }, [
    chooseChatBrowserTab,
    clearSharedBrowserCommandError,
    compactBrowserBar,
    goBackInSharedBrowser,
    goForwardInSharedBrowser,
    handleSelectBrowserSessionPage,
    navigateSharedBrowserPage,
    reloadSharedBrowserPage,
    sharedBrowserCapabilities,
    sharedBrowserCapabilitiesResolved,
    sharedBrowserChromePages,
    sharedBrowserChromeResolved,
    sharedBrowserCommandError,
    sharedBrowserCommandPending,
  ]);
  const handleInsertSlashCommand = useCallback(
    (command: string) => {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        return;
      }
      const currentDraft = inputValue.trim();
      const nextValue =
        currentDraft && !currentDraft.startsWith("/")
          ? `${trimmedCommand} ${currentDraft}`
          : `${trimmedCommand} `;
      latestInputValueRef.current = nextValue;
      chatInputRef.current?.focusAfterValueSync();
      onInputChange(activeConversationId, nextValue, null);
    },
    [activeConversationId, inputValue, onInputChange],
  );
  const {
    inviteParticipantBusyUserId,
    inviteParticipantIdSet,
    inviteParticipantsLoading,
    handleInviteTeammate,
  } = useChatConversationInviteState({
    activeConversation: activeConversationEntry,
    activeConversationId,
    addMenuOpen,
    clearConversationInvite,
    pendingConversationInviteId,
    setAddMenuOpen,
    showStatus,
  });

  const {
    attachSentPage,
    handleComposerDragOver,
    handleComposerDrop,
    handleComposerPaste,
    handleImageInputChange,
    hasSendingAttachments,
    imageAttachments,
    imageInputRef,
    markImageAttachmentsSending,
    openImagePicker,
    pendingReplyContextRef,
    removeImageAttachment,
    removeSentImageAttachments,
  } = useChatComposerAttachments({
    draftKey: composerDraftKey,
    onAttachmentsAdded: keepComposerTabOpen,
    isInputLocked: () => onboardingInputLocked,
    showStatus,
    unavailableReason: chatAttachmentsUnavailableReason,
  });
  // A panel round trip remounts ChatPanel while the original upload can still
  // finish. Its retained files must keep every send path disabled until then.
  const sendingAttachment = attachmentOperationPending || hasSendingAttachments;
  // Send page to Octo: a press in either browser reads its page once and
  // stages it here, like a paste. Only people who can add attachments see it.
  const { send: sendPageToOcto, pendingViewer: sendPagePendingViewer } = useSendPageToOcto({
    attachSentPage,
    showStatus,
    unavailableReason: chatAttachmentsUnavailableReason,
    identityKey: composerDraftKey,
  });
  const canSendPages = canWriteProject === true && Boolean(activeProjectId);
  const readPersonalPage = personalBrowser.readPage;
  const sendPersonalPage = useCallback(() => {
    void sendPageToOcto("personal", readPersonalPage);
  }, [readPersonalPage, sendPageToOcto]);
  const sendSharedPage = useCallback((pageId: string) => {
    const projectId = activeProjectId;
    if (!projectId) return;
    void sendPageToOcto("shared", () => captureRuntimeBrowserSessionPage({
      projectId,
      browserSessionId: sharedBrowserSurfaceSessionId,
      pageId,
      preferRuntimeId: resolvedBrowserRuntimeId,
    }));
  }, [activeProjectId, resolvedBrowserRuntimeId, sendPageToOcto, sharedBrowserSurfaceSessionId]);
  const sharedBrowserChromeWithSend = useMemo<SharedBrowserChromeProps | null>(
    () => sharedBrowserChrome && canSendPages
      ? { ...sharedBrowserChrome, onSendPage: sendSharedPage, sendPagePending: sendPagePendingViewer === "shared" }
      : sharedBrowserChrome,
    [canSendPages, sendPagePendingViewer, sendSharedPage, sharedBrowserChrome],
  );
  // A message that carries a sent page goes to Octo in chat, where it can
  // read the page and keep building, never to a browser-only turn that
  // cannot open attachments.
  const sentPageStaged = imageAttachments.some((attachment) => Boolean(attachment.page));
  // The split-view composer belongs to Chat. A visible resource must not
  // silently restrict every workspace task to browser tools.
  const browserComposerShown = composerTargetsBrowser({
    browserModeActive,
    splitSurfaces,
    skillSetupConversation,
    sentPageStaged,
  });

  const openImageLightbox = useCallback((src: string, alt: string) => {
    setImageLightbox({ src, alt });
  }, []);
  // History can be read even when the editor is offline or the composer
  // has no target. Only a change of open resource should move the filter.
  const filterChoice = useMemo(() => selectedFile
    ? fileChoice(selectedFile.path, conversationFileLabel(selectedFile, surfaces.files))
    : selectedPreview ? {
      id: selectedPreview.id, label: previewDisplayTitle(selectedPreview),
      target: { kind: "preview" as const, previewId: selectedPreview.previewId },
    } : undefined, [selectedFile, surfaces.files, selectedPreview]);
  const messageFilter = useArtifactMessageFilter(
    !jobThread && !messageTargetActive && !openPause && !sharedBrowserApprovalPending
      ? surfaceScope : null, filterChoice,
  );
  const filterId = messageFilter.active?.id ?? null;
  // AI participants active in this conversation (default assistant when
  // enabled plus any added agents).
  const conversationRosterAgents = useMemo<ConversationRosterAgent[]>(
    () => resolveConversationRosterAgents({ agentHandles, agentByHandle }),
    [agentByHandle, agentHandles],
  );

  // The chat's turns that have not ended, newest first.
  const openConversationRuns = useMemo<RunRecord[]>(() => {
    const controllerId = activeConversationEntry?.controllerId ?? null;
    if (!controllerId) {
      return [];
    }

    const byId = new Map<string, RunRecord>();
    const pendingRunIds = activeConversationEntry?.pendingRunIds ?? [];
    const hasNonRecoverableErrorForRun = (runId: string) =>
      messages.some((message) => isNonRecoverableRunErrorMessage(message, runId));
    for (const runId of pendingRunIds) {
      const run = runs?.[runId];
      if (
        !run ||
        run.conversationId !== controllerId ||
        !ACTIVE_CONVERSATION_RUN_STATUSES.has(run.status) ||
        hasNonRecoverableErrorForRun(run.id)
      ) {
        continue;
      }
      byId.set(run.id, run);
    }

    for (const run of Object.values(runs ?? {})) {
      if (
        run.conversationId !== controllerId ||
        !ACTIVE_CONVERSATION_RUN_STATUSES.has(run.status) ||
        hasNonRecoverableErrorForRun(run.id)
      ) {
        continue;
      }
      byId.set(run.id, run);
    }

    const candidates = Array.from(byId.values());
    if (candidates.length === 0) {
      return [];
    }

    candidates.sort((left, right) => resolveRunSortTimestamp(right) - resolveRunSortTimestamp(left));
    return candidates;
  }, [activeConversationEntry?.controllerId, activeConversationEntry?.pendingRunIds, messages, runs]);
  // Those the typing row speaks for. It goes on counting a turn that waits for
  // an earlier one, or for its person's computer, however long that takes: that
  // turn has no row of its own to say so (docs/Local-Engine-Turns.md 5.3, 11.22).
  const typingRowRuns = useMemo(
    () => openConversationRuns.filter((run) => countsInTypingRow(run, { messages, runs })),
    [messages, openConversationRuns, runs],
  );
  // Those everything else counts as live. Such a turn leaves them after five
  // minutes, as any queued one does and as isAssistantTyping lets go of it: it
  // can wait for days, as while a person's computer is off, and must not hold
  // up the chat for everyone in it (11.7).
  const activeConversationRuns = useMemo(
    () => openConversationRuns.filter((run) => isRunActivelyProgressing(run)),
    [openConversationRuns],
  );
  const resolvedIdentityLayout = useMemo(() => resolveChatTranscriptIdentityLayout({
    currentUserId,
    chatClientSessionId,
    humanPeerContext: conversationHumanPeerContext,
    // The rail's AIs, so a reply stamped with the viewer's own Octo id is that Octo.
    rosterAgents: conversationRosterAgents,
    layoutOctoId,
    rosterUnresolved: Boolean(rosterLookup),
    // The newest page decides. Older pages fill with hidden progress rows, and
    // one that loads with another author switches the layout then (see the
    // resolver), so neither more pages on the server nor an older page on its
    // way takes part. A targeted search window or a job thread is not this
    // chat's own transcript. Never fetch extra history for cosmetic layout.
    historyLoaded: Boolean(activeConversationEntry) &&
      activeConversationEntry?.visibility != null &&
      hasResolvedRecentHistory && !recentHistoryError &&
      !messageTargetActive && !jobThread,
    messages: recentMessages,
    runAgentIdentityByRunId,
    // The typing row draws the agents of these.
    runMetadata: typingRowRuns.map(run => run.metadata),
  }), [
    activeConversationEntry,
    chatClientSessionId,
    conversationHumanPeerContext,
    conversationRosterAgents,
    currentUserId,
    hasResolvedRecentHistory,
    jobThread,
    layoutOctoId,
    rosterLookup,
    messageTargetActive,
    recentHistoryError,
    recentMessages,
    runAgentIdentityByRunId,
    typingRowRuns,
  ]);
  // A transport gap is not evidence that the controller stopped a healthy turn.
  const activeReplyRunIds = useMemo(() => new Set(Object.values(runs ?? {})
    .filter((run) => run.conversationId === activeConversationEntry?.controllerId &&
      ["queued", "in_progress", "awaiting_approval"].includes(run.status))
    .map((run) => run.id)), [runs, activeConversationEntry?.controllerId]);
  // Initial history is pending only while there are no local or saved rows.
  const waitingForSavedHistory = !messageTargetActive && Boolean(isInitialRecentHistoryLoading || recentHistoryError);
  const replyDrafts = useReplyDraftMessages(
    activeConversationEntry?.controllerId ?? null, messages, activeReplyRunIds, waitingForSavedHistory,
  );
  const directoryLoading = conversationHumanPeerContext.resolved
    ? rosterLookup === "waiting"
    : conversationParticipantsLoading || (activeConversationEntry?.visibility === "public" &&
      (orgMembersLoading || projectMemberContextLoading));
  const openingLayout = useOpeningSpeakerLayout(
    !jobThread && !messageTargetActive && hasResolvedRecentHistory && recentMessages.length
      ? activeConversationEntry?.controllerId ?? null : null,
    resolvedIdentityLayout,
    directoryLoading && !activeConversationEntry?.messages.length && !replyDrafts.messages.length &&
      !isAssistantTyping && !isAssistantDispatching && !activeConversationRuns.length,
  );
  const chatTranscriptIdentityLayout = openingLayout ?? "participants";
  const loadingTranscript = isInitialHistoryLoading || !openingLayout;
  const chatScrollMutationIdentity = JSON.stringify([
    readingLocation.key, currentUserId, activeProjectId, conversationsProjectKey,
    activeConversationId, jobThread?.jobId ?? null, browserSubtab, filterId,
  ]);
  const {
    autoScrollSuspendedRef,
    autoScrollPendingRef,
    arrivalHistoryRef,
    restoringPosition,
    skipPositionRestore,
    handleScrollContentRef,
    highlightedMessageId,
    isHistoryReadingReady,
    lastComposerScrollTopRef,
    lastScrollHeightRef,
    pinnedScrollTopRef,
    recordScrollPosition,
    aboveLatest,
    anchorSnapshotKey,
    scrollSnapshotKey,
    requestOlderMessages,
    scrollContainerRef,
    scrollToBottom,
    setAutoScrollSuspended,
    shouldAutoScrollRef,
    showHistoryLoadButton,
  } = useChatScrollController({
    activeConversationId,
    activeConversationControllerId,
    historyVisit: artifactScrollVisit(chatScrollHistoryVisit, filterId),
    pendingTab: openingTab && !chatScrollHistoryVisit && !jobThread && !messageTargetActive && currentUserId && activeProjectId &&
      conversationsProjectKey === activeProjectId && activeConversationId
      ? { userId: currentUserId, projectId: activeProjectId, conversationId: activeConversationId, artifactId: filterId ?? undefined }
      : undefined,
    hasMoreHistory: hasMoreHistory && Boolean(openingLayout),
    isHistoryLoading,
    isInitialHistoryLoading: loadingTranscript,
    loadOlderMessages,
    messages,
  });

  useChatNewerHistoryPaging({
    visitKey: scrollSnapshotKey,
    routeKey: location.key,
    enabled: messageTargetActive && chatVisible,
    hasNewer: messageContext.hasNewer,
    loading: messageContext.loading,
    error: messageContext.error,
    scrollContainerRef,
    isReadingReady: isHistoryReadingReady,
    loadNewer: messageContext.loadNewer,
    onReachLatest: returnToLatestMessages,
  });

  const visibleConflict = workspaceFileStaleNotice && !unavailableFiles.has(workspaceFileStaleNotice.path)
    ? workspaceFileStaleNotice : null;
  const reviewFileConflict = useCallback(() => {
    selectSurface("chat");
    requestAnimationFrame(() => {
      const title = scrollContainerRef.current?.querySelector<HTMLElement>("[data-file-conflict]");
      title?.focus({ preventScroll: true });
      title?.scrollIntoView({ block: "center" });
    });
  }, [scrollContainerRef, selectSurface]);

  useReplyBurst(
    chatVisible && !messageTargetActive && !filterId && !jobThread ? scrollSnapshotKey : null,
    replyDrafts.messages, messages, scrollContainerRef, shouldAutoScrollRef,
  );
  const hasReplyDraft = replyDrafts.messages.length > 0;
  const { hasNewMessages, replyInProgress, jumpToLatest: jumpToNewMessages } = useChatNewMessages({
    visitKey: chatScrollSnapshotKey(chatScrollHistoryVisit),
    routeKey: readingLocation.key,
    currentUserId,
    // Keep tracking arrivals for All messages. A jump within a filtered
    // transcript could miss the new message entirely.
    enabled: Boolean(chatScrollHistoryVisit) && chatVisible && !jobThread && !filterId,
    hasResolvedHistory: hasResolvedRecentHistory,
    arrivalMessages: latestArrivalMessages,
    arrivalHistoryRef,
    hasReplyDraft,
    composerOverlayRef,
    messageTargetActive: messageTargetActive || Boolean(filterId),
    scrollContainerRef,
    shouldAutoScrollRef,
    pinnedScrollTopRef,
    isReadingReady: isHistoryReadingReady,
    onJumpToLatest: () => {
      if (messageTargetActive) returnToLatestMessages();
      else {
        shouldAutoScrollRef.current = true;
        scrollToBottom({ behavior: "auto" });
      }
    },
  });

  useConversationNotificationRead({
    currentUserId,
    conversationId: activeConversationControllerId,
    rootRef: scrollContainerRef,
    enabled: chatVisible && !jobThread,
    // A reply that lands while this chat is open, in Chat or in its Browser
    // view, is read: Home and the badges never flag the chat the person is in.
    arrivals: hasResolvedRecentHistory && !jobThread ? latestArrivalMessages : null,
    // While filtering, only visible rows can acknowledge a notification.
    open: (chatVisible || browserVisible) && !jobThread && !filterId,
  });
  // A message permalink shows a transcript slice without the live group cards.
  const previewSessionsEnabled = runtimeControllerEnabled && !filterId && !messageTargetActive;
  useConversationOnScreen(filterId ? null : activeConversationControllerId, { chatVisible, browserVisible, jobThread: Boolean(jobThread), previewSessionsEnabled });

  const activeConversation = useMemo(
    () => conversations.find((conversation) => conversation.localId === activeConversationId) ?? null,
    [conversations, activeConversationId]
  );

  const broadcastTyping = useCallback(
    (typing: boolean, controllerId: string | null) => {
      const channel = typingChannelRef.current;
      if (!channel || !chatClientSessionId) {
        return;
      }
      if (!controllerId) {
        return;
      }
      if (!typingChannelSubscribedRef.current) {
        return;
      }
      if (typingChannelControllerIdRef.current !== controllerId) {
        return;
      }
      channel
        .send({
          type: "broadcast",
          event: "typing",
          payload: { userId: currentUserId, sessionId: chatClientSessionId, typing }
        })
        .catch(() => {});
    },
    [chatClientSessionId, currentUserId]
  );

  const handleChatInputChange = useCallback(
    (nextValue: string, nextEditorState: string) => {
      keepComposerTabOpenForEdit(nextValue, nextEditorState);
      const review = activeConversation?.reviewDraft;
      if (review && activeConversationId) {
        const recipient = nextValue.match(/^@([a-z0-9_-]+)\s/i)?.[1]?.toLowerCase();
        if (!recipient && !guardedReview(review)) {
          setReviewDraft(activeConversationId, undefined);
        } else if (recipient && !latestInputValueRef.current.toLowerCase().startsWith(`@${recipient} `)) {
          const agent = availableAgents.find((candidate) => candidate.handle === recipient);
          if (agent) setReviewDraft(activeConversationId, { ...review, targetAgentId: agent.id });
        }
      }
      if (pendingReplyContextRef.current && !shouldAttachPendingReplyContext(pendingReplyContextRef.current, nextValue)) {
        pendingReplyContextRef.current = null;
      }
      if (!nextValue.trim()) {
        // A send clears the ref before it clears the editor, and can still
        // fail and restore the draft. Only detach on a person's own clear.
        if (latestInputValueRef.current.trim()) setRestoredMessageStash(null);
      }
      latestInputValueRef.current = nextValue;
      onInputChange(activeConversationId, nextValue, nextEditorState);

      const isTypingNow = nextValue.trim().length > 0;
      const localState = localTypingStateRef.current;
      const now = Date.now();

      if (!isTypingNow) {
        pendingTypingBroadcastRef.current = null;
      }

      if (!typingRealtimeEnabled || !chatClientSessionId) {
        localState.isTyping = isTypingNow;
        return;
      }

      const controllerId = activeConversation?.controllerId ?? null;
      if (!controllerId) {
        localState.isTyping = isTypingNow;
        if (isTypingNow && activeConversationId) {
          pendingTypingBroadcastRef.current = {
            conversationLocalId: activeConversationId,
            controllerId: null,
            at: now,
          };
        }
        return;
      }

      if (
        !typingChannelRef.current ||
        !typingChannelSubscribedRef.current ||
        typingChannelControllerIdRef.current !== controllerId
      ) {
        localState.isTyping = isTypingNow;
        if (isTypingNow && activeConversationId) {
          pendingTypingBroadcastRef.current = { conversationLocalId: activeConversationId, controllerId, at: now };
        }
        return;
      }

      if (!isTypingNow && localState.isTyping) {
        localState.isTyping = false;
        localState.lastSentAt = now;
        broadcastTyping(false, controllerId);
        return;
      }

      if (isTypingNow) {
        const shouldSend = !localState.isTyping || now - localState.lastSentAt > 1200;
        if (shouldSend) {
          localState.isTyping = true;
          localState.lastSentAt = now;
          pendingTypingBroadcastRef.current = null;
          broadcastTyping(true, controllerId);
        }
      }
    },
    [
      activeConversation?.controllerId,
      activeConversation?.reviewDraft,
      activeConversationId,
      availableAgents,
      setReviewDraft,
      broadcastTyping,
      chatClientSessionId,
      keepComposerTabOpenForEdit,
      onInputChange,
      pendingReplyContextRef,
      typingRealtimeEnabled,
    ]
  );

  const activeGoalHealth = useMemo(
    () =>
      buildConversationGoalHealth({
        goal: activeConversationEntry?.activeGoal ?? null,
        messages,
      }),
    [activeConversationEntry?.activeGoal, messages],
  );
  const [goalDetailsCollapseToken, setGoalDetailsCollapseToken] = useState(0);

  const reviewInProgress = useCallback(() => {
    if (!guardedReview(activeConversation?.reviewDraft)) return false;
    showStatus("Finish or clear your draft first.", "warning", 3500);
    return true;
  }, [activeConversation?.reviewDraft, showStatus]);

  const workerQuestionReply = useWorkerQuestionReply({
    scope: `${activeProjectId ?? ""}:${activeConversationId ?? ""}`,
    readDraft: () => latestInputValueRef.current ?? "",
    writeDraft: text => {
      latestInputValueRef.current = text;
      onInputChange(activeConversationId, text, null);
    },
    focusComposer: () => {
      chatInputRef.current?.focus();
      chatInputRef.current?.focusAfterValueSync();
    },
    hasAttachments: imageAttachments.length > 0,
    canSelect: () => {
      if (reviewInProgress()) return false;
      if (editingQueuedItem || queueEditPending) {
        showStatus("Finish or cancel the queued message edit before replying to a worker.", "warning");
        return false;
      }
      // A worker reply has its own recipient. Keep a restored stash saved and
      // discard only the ordinary composer's implicit routing metadata.
      setRestoredMessageStash(null);
      pendingReplyContextRef.current = null;
      return true;
    },
  });
  const continuousRef = useRef<ReturnType<typeof useContinuousTyping> | null>(null);
  const applyTabAutocomplete = useCallback((enabled: boolean) => {
    dismissedCompletion.current = null;
    dismissCompletion();
    if (!enabled) continuousRef.current?.dismissPrediction();
    setTabAutocomplete(enabled);
  }, [dismissCompletion]);
  useEffect(() => subscribeComposerInlineCompletionPreference(applyTabAutocomplete), [applyTabAutocomplete]);
  const currentContinuousScope = useRef<string | null>(null);
  const submitMessageRef = useRef<SubmitMessageFn>(async () => false);
  const offerConnectorRef = useRef<ReturnType<typeof useConnectorOffer>["offer"]>(() => false);
  const partnerPickerRef = useRef<PartnerPicker>(undefined);
  const queuedEditSubmitRef = useRef<(override?: Parameters<SubmitMessageFn>[0]) => Promise<boolean> | null>(() => null);
  const composerPrimaryActionRef = useRef<{
    mode: "send" | "steer";
    expectedActiveJobId: string | null;
  }>({ mode: "send", expectedActiveJobId: null });
  const sendIntentAttemptRef = useRef<{ key: string; clientSendId: string } | null>(null);
  const pinAiOnboardingToBottom = useCallback(() => {
    shouldAutoScrollRef.current = true;
    scrollToBottom();
  }, [scrollToBottom, shouldAutoScrollRef]);
  const { pressNeedsAi, watchSend } = usePressNeedsAi(activeConversationId, pinAiOnboardingToBottom);
  const invokeSubmitMessage = useCallback<SubmitMessageFn>(async (override, sendOptions) => {
    const manualTargets = !override && continuousRef.current?.control.enabled
      ? resolvePromptAgentTargets(latestInputValueRef.current ?? "", { updateSticky: false }).targetHandles : undefined;
    if (!ensureProjectWriteAccess()) return false;
    const manual = continuousRef.current?.beforeManualSubmit(!override, manualTargets);
    if (manual === false) return false;
    const options = watchSend(sendOptions, Boolean(override));
    const queuedEditSubmission = queuedEditSubmitRef.current(override);
    if (queuedEditSubmission) {
      return await queuedEditSubmission;
    }
    const restoredStash = override ? null : restoredMessageStash;
    if (restoredStash && restoredContext.blocked) {
      showStatus("The draft’s file is unavailable. Retry in the viewer or remove the file reference.", "warning");
      return false;
    }
    const restoredEnvelope = restoredStash
      ? normalizeChatMessageStashEnvelope(restoredStash.composerEnvelope)
      : null;
    const baseOverride =
      override ??
      (restoredStash && restoredEnvelope
        ? {
            message: latestInputValueRef.current ?? restoredStash.text,
            editorState: latestInputEditorStateRef.current,
            targetAgentHandles: restoredEnvelope.targetAgentHandles,
            browserPageTarget: restoredEnvelope.browserPageTarget,
            browserLaunchMode: restoredEnvelope.browserLaunchMode,
            metadata: restoredContext.metadata,
            runtimeOverride: restoredEnvelope.runtimeOverride,
          }
        : undefined);
    const overrideHasMetadata = Boolean(
      baseOverride && Object.prototype.hasOwnProperty.call(baseOverride, "metadata"),
    );
    const optionsHasMetadata = Boolean(
      options && Object.prototype.hasOwnProperty.call(options, "metadata"),
    );
    const explicitMetadata = overrideHasMetadata
      ? (baseOverride?.metadata ?? null)
      : optionsHasMetadata
        ? (options?.metadata ?? null)
        : undefined;
    const pendingReplyContext = pendingReplyContextRef.current;
    const candidateMessage = baseOverride?.message ?? latestInputValueRef.current ?? "";
    // An automatic send (a failed run's retry) is not composer work: it neither
    // pins the conversation tab nor uses up the reply context the person set
    // for their draft.
    const automatic = options?.automatic === true;
    if (!automatic && (candidateMessage.length > 0 || imageAttachments.length > 0)) {
      keepComposerTabOpen();
    }
    const metadata =
      explicitMetadata !== undefined
        ? explicitMetadata
        : shouldAttachPendingReplyContext(pendingReplyContext, candidateMessage)
          ? { replyContext: pendingReplyContext }
          : undefined;
    const nextOverride =
      baseOverride && metadata !== undefined
        ? {
            ...baseOverride,
            metadata,
          }
        : baseOverride;
    // One that waits behind a busy agent resolves false too, but its words are in the queue.
    let queued = false;
    const nextOptions = {
      ...options,
      ...(manual === "routeOne" ? { requireSingleRecipient: true } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      onQueued: () => { queued = true; options?.onQueued?.(); },
    };
    // Only the explicit Send action can spend this choice. Keep it out of
    // programmatic requests, drafts and restored or edited queue entries.
    const picker = !nextOverride && !metadata && options?.intent === "send" && !automatic
      ? partnerPickerRef.current : undefined;
    // The Send button and desktop Enter both carry an explicit send intent.
    // Send only comes back through the ordinary path without that intent.
    if (!nextOverride && !metadata && options?.intent === "send" && !automatic && !picker?.choice) {
      const offer = offerConnectorRef.current(candidateMessage);
      if (offer === true) return false;
      if (offer) nextOptions.pluginSetupCatalog = offer.pluginSetupCatalog;
    }
    const submitted = await submitMessageRef.current(
      nextOverride,
      // A restored stash is the composer's own draft, sent as an override to
      // keep the recipients it was stashed with: the tray's images go with it.
      restoredStash && restoredEnvelope ? { ...nextOptions, fromComposer: true }
        : picker?.choice ? { ...nextOptions, partnerChoice: picker.choice } : nextOptions,
    );
    if (submitted && picker?.choice && picker.choice === partnerPickerRef.current?.choice) picker.choose("");
    if ((submitted || queued) && !automatic && !readRunFailureRetryOf({ metadata: explicitMetadata ?? null }) &&
        pendingReplyContextRef.current === pendingReplyContext) {
      pendingReplyContextRef.current = null;
    }
    if (
      !submitted &&
      !queued &&
      !automatic &&
      pendingReplyContext &&
      pendingReplyContextRef.current === null &&
      shouldAttachPendingReplyContext(pendingReplyContext, candidateMessage)
    ) {
      // Clearing the composer for the send dropped the reply context; a send
      // that failed put the quoted draft back, here or in a chat left since,
      // so it answers the same message.
      pendingReplyContextRef.current = pendingReplyContext;
    }
    if (
      restoredStash &&
      shouldDeleteRestoredMessageStashAfterAction({
        submitted,
        action: options?.intent ?? "send",
      })
    ) {
      // The next message has its own context even if cleanup fails or stalls.
      setRestoredMessageStash(current => current === restoredStash ? null : current);
      try {
        await removeServerMessageStash(restoredStash.id);
      } catch (error) {
        console.warn("[chat] sent restored stash but could not delete it:", error);
      }
    }
    return submitted;
  }, [ensureProjectWriteAccess, imageAttachments.length, keepComposerTabOpen, pendingReplyContextRef, removeServerMessageStash, resolvePromptAgentTargets, restoredMessageStash, restoredContext, showStatus, watchSend]);

  // Conversational undo (#165): the Undo chip on an agent message dispatches a
  // window event; this panel owns the composer, so it turns the request into a
  // normal user message (with the target-message reference in metadata) and
  // sends it. The handler serializes rapid requests, and the standard submit
  // preflight queues the message when the assistant is busy; the intent is
  // never dropped and never double-sent.
  const undoRequestContextRef = useRef<(messageId: string) => UndoRequestContext>(null!);
  useEffect(() => {
    const handler = createMessageUndoRequestHandler(
      async ({ message, metadata }) => invokeSubmitMessage({ message, editorState: null, metadata }),
      (messageId) => undoRequestContextRef.current(messageId),
    );
    window.addEventListener(REQUEST_MESSAGE_UNDO_EVENT, handler);
    return () => window.removeEventListener(REQUEST_MESSAGE_UNDO_EVENT, handler);
  }, [invokeSubmitMessage]);

  // Ask Octo from a site in a preview pane (docs/Bound-Sites.md §2a): the click is the person's own message in this
  // conversation, through the same send path and access checks as typing it. Someone who may not send messages here
  // (or whose credits are used up) sees the site's ask disabled with this reason; someone signed out sees none.
  const siteAskCaps = siteAskAccess({
    userId: currentUserId,
    capabilitiesResolved: projectCapabilitiesResolved,
    writeDisabled: projectWriteDisabled,
    outOfCredits,
  });
  const sendSiteAsk = useMemo(() => composerAskSender(invokeSubmitMessage), [invokeSubmitMessage]);
  const siteAskOutcomes = useMemo(
    () => askOutcomesFromRuns(Object.values(runs ?? {}), activeConversationEntry?.controllerId ?? null),
    [activeConversationEntry?.controllerId, runs],
  );
  const siteAskHost = useMemo<SiteAskHost | null>(() => siteAskCaps === null ? null : ({
    canAsk: siteAskCaps,
    userId: currentUserId,
    send: sendSiteAsk,
    outcomes: siteAskOutcomes,
  }), [currentUserId, sendSiteAsk, siteAskCaps, siteAskOutcomes]);

  const invokeComposerPrimaryAction = useCallback<SubmitMessageFn>(
    async (override, options) => {
      if (workerQuestionReply.active) {
        if (!ensureProjectWriteAccess()) return false;
        return workerQuestionReply.submit(override?.message ?? latestInputValueRef.current ?? "", options?.intent);
      }
      const primaryAction = composerPrimaryActionRef.current;
      return await invokeSubmitMessage(override, {
        ...options,
        intent: primaryAction.mode,
        expectedActiveJobId: primaryAction.expectedActiveJobId,
      });
    },
    [ensureProjectWriteAccess, invokeSubmitMessage, workerQuestionReply],
  );

  const handleHelpUnblockGoal = useCallback(() => {
    const goal = activeConversationEntry?.activeGoal ?? null;
    if (!goal) {
      return;
    }
    setGoalDetailsCollapseToken((current) => current + 1);
    const blocker =
      normalizeConversationGoalProgressSummaryForDisplay(activeGoalHealth?.detail) ||
      normalizeConversationGoalProgressSummaryForDisplay(goal.progressSummary) ||
      "No blocker details were reported.";
    const prompt = buildGoalUnblockHelpPrompt({ goal, blocker });

    void invokeSubmitMessage({
      message: prompt,
      editorState: null,
    });
  }, [activeConversationEntry?.activeGoal, activeGoalHealth?.detail, invokeSubmitMessage]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await invokeComposerPrimaryAction();
  };

  const normalizedJobThread = useMemo((): ChatPanelJobThread | null => {
    const conversationId = jobThread?.conversationId?.trim() ?? "";
    const jobId = jobThread?.jobId?.trim() ?? "";
    if (!conversationId || !jobId) {
      return null;
    }
    return { conversationId, jobId };
  }, [jobThread?.conversationId, jobThread?.jobId]);

  // Try again for a failed browser run sends the card's task again, or
  // presses Let Octo continue again, through the browser handoff (set once
  // useChatBrowserRequest below has run).
  const browserRequestRetryRef = useRef<
    ((promptMessage: ChatMessage, retryMetadata: Record<string, unknown>) => Promise<boolean>) | null
  >(null);
  const resendBrowserRequest = useCallback(
    (promptMessage: ChatMessage, retryMetadata: Record<string, unknown>) =>
      browserRequestRetryRef.current?.(promptMessage, retryMetadata) ?? Promise.resolve(false),
    [],
  );
  const humanLabelByUserId = useMemo(() => {
    return buildHumanLabelByUserId({
      directoryMembers: mentionableUsers,
      conversationParticipants,
    });
  }, [conversationParticipants, mentionableUsers]);
  const includedSkillPacks = useMemo(() => runtimeSkillPacks(runtimeStatuses ?? [], effectiveRuntimeId ?? null),
    [runtimeStatuses, effectiveRuntimeId]);
  const failureRetryActions = useRunFailureRetryActions({
    messages,
    includedSkillPacks,
    mentionableAgentHandles,
    resolvePromptAgentTargets,
    onStartNewMessage: (handle, originalText) => {
      if (!ensureProjectWriteAccess()) return;
      if (workerQuestionReply.active || editingQueuedItem || queueEditPending || restoredMessageStash ||
        pendingReplyContextRef.current || imageAttachments.length || latestInputValueRef.current?.trim()) {
        showStatus("Finish or stash your draft before starting another message.", "warning", 3500);
      } else if (originalText || (handle && mentionableAgentHandles.includes(handle))) {
        const draft = originalText || `@${handle} `;
        latestInputValueRef.current = draft;
        latestInputEditorStateRef.current = null;
        onInputChange(activeConversationId, draft, null);
      }
      focusInput();
      chatInputRef.current?.focusAfterValueSync();
    },
    queuedSends: combinedChatSendQueue,
    conversationKey: activeConversationId,
    currentUserId,
    chatClientSessionId,
    isAssistantTyping,
    // The read-only run trace (rendered below whenever normalizedJobThread is
    // set) has no RunFailureRetryProvider, so its cards cannot show a
    // countdown or its Cancel: never resend automatically from it.
    autoRetryEnabled: normalizedJobThread === null,
    submit: invokeSubmitMessage,
    resendBrowserRequest,
    showStatus,
    onConnectAi: openAiManager,
    // A failed turn of a turn engine reads its person's name to teammates,
    // by its run or its prompt.
    humanLabelByUserId,
    runs,
    goal: activeConversationEntry?.activeGoal ?? null,
  });
  const scheduleSubmitMessage = () => {
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(() => {
        void invokeSubmitMessage();
      }, 0);
      return;
    }
    void invokeSubmitMessage();
  };
  const {
    handleChatVoiceTap,
    handleSendButtonPress,
    handleStartVoiceInputHold,
    handleStopVoiceInputHold,
    providerTriggerNoticeProps,
    recordingIndicatorLabel,
    showVoicePrimaryAction,
    showVoiceSecondaryAction,
    showVoiceStatus,
    voiceActionActive,
    voiceDebugState,
    voiceHoldActive,
    voiceInputListening,
    voiceInputStarting,
    voiceInputTranscribing,
    voiceStatusMessage,
  } = useChatVoiceComposerController({
    activeConversationId,
    activeProjectId,
    chatInputRef,
    imageAttachmentCount: imageAttachments.length,
    inputValue,
    invokeSubmitMessage: invokeComposerPrimaryAction,
    manualSubmitOnly: Boolean(workerQuestionReply.active),
    isAssistantTyping,
    latestInputValueRef,
    messages,
    onInputChange,
    sendingAttachment,
    showStatus,
    touchLikeInput,
  });

  const handleInputKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      dismissedCompletion.current = inputValue;
      dismissCompletion();
      continuousRef.current?.dismissPrediction();
      continuousRef.current?.hold();
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      continuousRef.current?.onTyping();
    }
    const findVisibleComposerElement = (selectors: string[]) => {
      if (typeof document === "undefined") {
        return null;
      }
      for (const selector of selectors) {
        const candidates = document.querySelectorAll<HTMLElement>(selector);
        for (const candidate of candidates) {
          const style = window.getComputedStyle(candidate);
          if (
            candidate.getClientRects().length > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden"
          ) {
            return candidate;
          }
        }
      }
      return null;
    };
    const activeComposerMenu =
      findVisibleComposerElement(['[data-testid="assistant-mention-menu"]']) ??
      findVisibleComposerElement(['[data-testid="chat-slash-command-menu"]']);
    const acceptOpenComposerMenuSelection = () => {
      if (!activeComposerMenu) {
        return false;
      }
      const highlightedOption =
        activeComposerMenu.querySelector<HTMLElement>(
          '[data-testid="assistant-mention-option"][data-highlighted="true"]'
        ) ??
        activeComposerMenu.querySelector<HTMLElement>(
          '[data-testid="chat-slash-command-option"][data-highlighted="true"]'
        ) ??
        activeComposerMenu.querySelector<HTMLElement>('[data-testid="assistant-mention-option"]') ??
        activeComposerMenu.querySelector<HTMLElement>('[data-testid="chat-slash-command-option"]');
      if (!highlightedOption) {
        return false;
      }
      highlightedOption.click();
      return true;
    };
    const hasOpenComposerMenu = Boolean(activeComposerMenu);
    if (
      event.key === "Tab" &&
      !event.nativeEvent.isComposing &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      hasOpenComposerMenu
    ) {
      if (acceptOpenComposerMenuSelection()) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation?.();
        return;
      }
    }
    if (
      event.key === "Tab" &&
      !event.nativeEvent.isComposing &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !hasOpenComposerMenu &&
      !onboardingInputLocked &&
      !sendingAttachment
    ) {
      const remainder = visibleCompletion;
      const input = chatInputRef.current;
      if (remainder && input?.canAcceptGhostSuggestion?.() &&
          event.currentTarget.textContent === inputValue && input.canSendPrefix(inputValue)) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation?.();
        dismissCompletion();
        continuousRef.current?.onTyping();
        input.acceptGhostSuggestion(remainder);
        return;
      }
    }
    const enterAction = resolveComposerEnterAction({
      key: event.key,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      isComposing: event.nativeEvent.isComposing,
      hasOpenMenu: hasOpenComposerMenu,
      hasActiveMatchingAgent: composerPrimaryActionRef.current.mode === "steer",
      touchLikeInput,
    });
    if (enterAction === "menu") {
      if (acceptOpenComposerMenuSelection()) {
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation?.();
      }
      return;
    }
    if (
      enterAction === "ignore" ||
      enterAction === "newline"
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation?.();
    if (workerQuestionReply.active) {
      if (enterAction === "stash") void workerQuestionReply.submit(latestInputValueRef.current ?? "", "stash");
      else void invokeComposerPrimaryAction(undefined, { intent: enterAction });
      return;
    }
    if (editingQueuedItem && !editingQueuedItem.restoreOnly) {
      void invokeSubmitMessage(undefined, { intent: "queue" });
      return;
    }
    if (enterAction === "stash") {
      void handleStashDraft();
      return;
    }
    if (
      (enterAction === "send" || enterAction === "steer") &&
      parseInviteCommandRequest(inputValue.trim())
    ) {
      scheduleSubmitMessage();
      return;
    }
    void invokeSubmitMessage(undefined, {
      intent: enterAction,
      expectedActiveJobId:
        enterAction === "steer"
          ? composerPrimaryActionRef.current.expectedActiveJobId
          : null,
    });
  };

  useEffect(() => {
    setTypingPeerIds((ids) => ids.length ? [] : ids);
    if (!typingRealtimeEnabled || !activeConversation?.controllerId) {
      typingChannelRef.current = null;
      typingChannelControllerIdRef.current = null;
      typingChannelSubscribedRef.current = false;
      return;
    }

    const controllerId = activeConversation.controllerId;
    const peers = trackTypingPeers(setTypingPeerIds);
    localTypingStateRef.current = { isTyping: false, lastSentAt: 0 };
    const channelName = `conversation:${controllerId}:typing`;
    const channel = supabase.channel(channelName);
    typingChannelRef.current = channel;
    typingChannelControllerIdRef.current = controllerId;
    typingChannelSubscribedRef.current = false;

    const PENDING_TTL_MS = 5000;

    const flushPendingTypingBroadcast = () => {
      const pending = pendingTypingBroadcastRef.current;
      if (!pending) {
        return;
      }
      if (pending.conversationLocalId !== activeConversationId) {
        return;
      }
      if (pending.controllerId && pending.controllerId !== controllerId) {
        return;
      }
      if (Date.now() - pending.at > PENDING_TTL_MS) {
        pendingTypingBroadcastRef.current = null;
        return;
      }
      pendingTypingBroadcastRef.current = null;
      localTypingStateRef.current = { isTyping: true, lastSentAt: Date.now() };
      broadcastTyping(true, controllerId);
    };

    channel.on("broadcast", { event: "typing" }, (event) => {
      const payloadRaw = (event as { payload?: unknown }).payload;
      if (!payloadRaw || typeof payloadRaw !== "object") {
        return;
      }
      const payload = payloadRaw as Record<string, unknown>;
      const userIdRaw = payload.userId;
      const userId = typeof userIdRaw === "string" ? userIdRaw.trim() : "";
      const sessionIdRaw = payload.sessionId;
      const sessionId = typeof sessionIdRaw === "string" ? sessionIdRaw.trim() : "";

      if (userId && currentUserId && userId === currentUserId) {
        return;
      }

      if (sessionId && sessionId === chatClientSessionId) {
        return;
      }

      const senderKey = userId || sessionId;
      if (!senderKey) {
        return;
      }
      peers.update(senderKey, payload.typing !== false);
    });

    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        typingChannelSubscribedRef.current = true;
        flushPendingTypingBroadcast();
        return;
      }
      if (status === "TIMED_OUT" || status === "CHANNEL_ERROR") {
        // eslint-disable-next-line no-console
        console.warn(`[chat] typing channel ${channelName} ${status.toLowerCase()}`);
      }
    });

    return () => {
      typingChannelRef.current = null;
      typingChannelControllerIdRef.current = null;
      typingChannelSubscribedRef.current = false;
      peers.dispose();
      channel.unsubscribe().catch(() => {});
    };
  }, [
    activeConversation?.controllerId,
    activeConversationId,
    broadcastTyping,
    chatClientSessionId,
    currentUserId,
    typingRealtimeEnabled,
  ]);

  const conversationRosterHumans = useMemo(
    () =>
      resolveConversationRosterHumans({
        conversationVisibility: activeConversationEntry?.visibility ?? null,
        currentUserId,
        humanLabelByUserId,
        humanPeerContext: conversationHumanPeerContext,
        orgMembers,
        participants: conversationParticipants,
        projectMembers,
      }),
    [
      activeConversationEntry?.visibility,
      conversationHumanPeerContext,
      conversationParticipants,
      currentUserId,
      humanLabelByUserId,
      orgMembers,
      projectMembers,
    ],
  );
  const peerTypingLabel = useMemo(() => {
    if (typingPeerIds.length === 0) {
      return null;
    }

    const names = typingPeerIds
      .map((peerId) => humanLabelByUserId.get(peerId) ?? "Teammate")
      .filter((name) => name.trim().length > 0);
    names.sort((a, b) => a.localeCompare(b));

    if (names.length === 1) {
      return `${names[0]} is typing…`;
    }
    if (names.length === 2) {
      return `${names[0]} and ${names[1]} are typing…`;
    }
    return `${names[0]} and ${names.length - 1} others are typing…`;
  }, [humanLabelByUserId, typingPeerIds]);

  const firstPlanMessageId = useMemo(() => {
    for (const message of messages) {
      const type = getMessageType(message);
      if (type && type.toLowerCase() === "todo_list") {
        return message.id;
      }
    }
    return null;
  }, [messages]);

  const collapsedConversationMessages = useMemo(() => collapseLifecycleMessages(messages), [messages]);
  const previewThreads = useConversationPreviewThreads(conversations, activeConversation?.controllerId ?? null, runs);
  // What reads whether a prompt went out is worked out again when a send
  // fails, not only when a message arrives: a failure may add none (its error
  // repeats the chat's last one), and a browser card whose continuation did
  // not go out comes back with its button (routedBrowserFold.ts).
  const promptSendFailures = usePromptSendFailureVersion();

  const { visible: collapsedVisible, computerLabels } = useMemo(
    () => selectChatMessageRows(collapsedConversationMessages, currentUserId),
    [collapsedConversationMessages, currentUserId],
  );
  const groupedMessages = useMemo(() => {
    void promptSendFailures;
    const jobThreads = synthesizeAgentJobThreadMessages(collapsedConversationMessages, collapsedVisible, isAssistantTyping);

    const parentControllerId = activeConversation?.controllerId ?? null;
    if (!parentControllerId) {
      return jobThreads;
    }

    const threads = previewThreads;

    if (threads.length === 0) {
      return jobThreads;
    }

    const referencedThreadTargets = collectReferencedThreadTargets(jobThreads);
    const threadMessages: ChatMessage[] = [];
    threads.forEach((thread) => {
      const preview = buildParentConversationThreadMessage({
        thread,
        parentMessages: messages,
        collapsedThreadMessages: collapseLifecycleMessages(thread.messages),
      });
      if (
        shouldHideStandaloneConversationThreadPreview({
          thread,
          preview,
          referencedThreadTargets,
        })
      ) {
        return;
      }
      threadMessages.push(preview);
    });

    return [...jobThreads, ...threadMessages];
  }, [activeConversation?.controllerId, collapsedConversationMessages, collapsedVisible, isAssistantTyping, previewThreads, messages, promptSendFailures]);
  const openedMessageId = messageTargetActive ? requestedMessageId : null;
  const displayedMessages = useMemo(() => revealCanonicalMessageTarget(
    groupedMessages, messages, openedMessageId,
  ), [groupedMessages, messages, openedMessageId]);
  const openedRowId = useMemo(() => openedMessageRowId(displayedMessages, openedMessageId), [displayedMessages, openedMessageId]);

  useEffect(() => {
    if (autoRevealHistoryConversationRef.current !== activeConversationId) {
      autoRevealHistoryConversationRef.current = activeConversationId;
      autoRevealHistoryAttemptRef.current = 0;
    }
    if (!activeConversationId || !hasMoreHistory || isHistoryLoading) {
      return;
    }
    if (hasVisibleConversationAnchor(displayedMessages)) {
      return;
    }
    if (autoRevealHistoryAttemptRef.current >= MAX_AUTO_REVEAL_HISTORY_FETCHES) {
      return;
    }

    autoRevealHistoryAttemptRef.current += 1;
    void requestOlderMessages();
  }, [
    activeConversationId,
    displayedMessages,
    hasMoreHistory,
    isHistoryLoading,
    requestOlderMessages,
  ]);

  const browserSessionAutoOpenedMessageIdsRef = useRef<Set<string>>(new Set());
  const browserSessionAutoOpenConversationKeyRef = useRef<string>("");
  const browserSessionAutoOpenActivatedAtRef = useRef<number>(0);
  useEffect(() => {
    const conversationKey = activeConversationId ?? "__none__";
    if (browserSessionAutoOpenConversationKeyRef.current !== conversationKey) {
      browserSessionAutoOpenConversationKeyRef.current = conversationKey;
      browserSessionAutoOpenedMessageIdsRef.current = new Set();
      browserSessionAutoOpenActivatedAtRef.current = Date.now();
    }

    const candidates = messages
      .map((message) => {
        const candidate = resolveBrowserSessionAutoOpenCandidate(message);
        if (!candidate) {
          return null;
        }
        return {
          id: message.id,
          runtimeId: candidate.runtimeId,
          timestamp: message.timestamp,
        };
      })
      .filter((value): value is { id: string; runtimeId: string | null; timestamp: number } => value !== null);
    if (candidates.length === 0) {
      return;
    }

    const seenIds = browserSessionAutoOpenedMessageIdsRef.current;
    const unseen = candidates.filter((candidate) => !seenIds.has(candidate.id));
    if (unseen.length === 0) {
      return;
    }
    candidates.forEach((candidate) => seenIds.add(candidate.id));

    const newest = unseen[unseen.length - 1];
    const activatedAt = browserSessionAutoOpenActivatedAtRef.current;
    const candidateTimestamp = Number.isFinite(newest.timestamp) ? newest.timestamp : 0;
    // Only auto-open for real-time command executions; historical messages (or malformed timestamps)
    // should not spawn the browser session surface on conversation switch.
    if (candidateTimestamp <= 0 || candidateTimestamp < activatedAt - 1_000) {
      return;
    }

    openBrowserSession(newest.runtimeId);
  }, [activeConversationId, messages, openBrowserSession]);
  // A browser turn of this chat on its way: the Browser view says where Octo
  // is going over the blank tab it starts on.
  const browserArrival = useMemo(
    () => browserTurnArrival(activeConversationRuns, messages),
    [activeConversationRuns, messages],
  );
  const activeConversationRun = activeConversationRuns[0] ?? null;
  // Each draft grows in its turn's row, where its reply lands: one Octo row.
  const transcriptMessages = useMemo(
    () => placeReplyDrafts(displayedMessages, replyDrafts.messages),
    [displayedMessages, replyDrafts.messages],
  );
  const showOutOfCreditsNotice = outOfCredits && activeConversationRuns.length === 0;
  // Keep the complete active-handle set for existing busy/queue overlap
  // behavior. Steer discovery applies the narrower silent-evaluation guard
  // below without changing dispatch concurrency semantics.
  const activeConversationRunAgentHandles = useMemo(() => {
    const handles = new Set<string>();
    for (const run of activeConversationRuns) {
      const metadata = run.metadata && isRecord(run.metadata) ? run.metadata : null;
      const identity = extractAgentIdentityFromMetadata(metadata);
      if (identity) {
        handles.add(identity.handle);
      }
    }
    return handles;
  }, [activeConversationRuns]);
  const steerableActiveConversationRuns = useMemo(
    () => resolveSteerableComposerRuns(activeConversationRuns, messages),
    [activeConversationRuns, messages],
  );
  // A Claude Code turn takes no steer (runTakesSteering): while one runs, a
  // message to its agent is sent or queued, never offered as a Steer that is
  // only refused. Stop still reaches it (chatRunStopTargets).
  const steeringActiveConversationRuns = useMemo(
    () => steerableActiveConversationRuns.filter(runTakesSteering),
    [steerableActiveConversationRuns],
  );
  const unsteerableConversationRunActive =
    steeringActiveConversationRuns.length < steerableActiveConversationRuns.length;
  const steerableActiveConversationRunAgentHandles = useMemo(() => {
    const handles = new Set<string>();
    for (const run of steeringActiveConversationRuns) {
      const metadata = run.metadata && isRecord(run.metadata) ? run.metadata : null;
      const identity = extractAgentIdentityFromMetadata(metadata);
      if (identity) {
        handles.add(identity.handle);
      }
    }
    return handles;
  }, [steeringActiveConversationRuns]);
  // The sticky recipient also changes on send, without a change of roster.
  const stickyRecipient = stickyMentionedAgentByConversationRef.current.get(activeConversationId ?? "") ?? talkedTo;
  const composerSelection = useMemo(() => resolvePromptAgentTargets(inputValue, {
    useSticky: Boolean(stickyRecipient),
  }), [inputValue, resolvePromptAgentTargets, stickyRecipient]);
  const composerTargetAgentHandles = composerSelection.targetHandles;
  // The page a message goes to, this chat's own tab, as the pane's own tab
  // picker names it.
  const browserActivePageTitle = preferredBrowserPage
    ? preferredBrowserPage.title?.trim() || preferredBrowserPage.label.trim() || preferredBrowserPage.host
    : null;
  // Follow the resource the person chose, including when they return to Chat
  // on a phone. An idle split browser keeps its existing opt-in behavior.
  // A setup may keep a private browser walkthrough open. Keep it out of
  // the picker and awareness without disabling workspace tabs for the chat.
  const artifacts = useMemo(() => conversationArtifacts(
    surfaces,
    browserSessionOpen && !skillSetupConversation && !sentPageStaged ? { label: browserActivePageTitle || "Browser", active: browserComposerShown } : null,
    fileDetails?.scope === surfaceScope ? fileDetails.details : null,
    mapFeature && selectedPreview ? { previewId: selectedPreview.previewId, details: mapFeature } : undefined,
    modelPart,
    unavailableFiles,
  ), [surfaces, unavailableFiles, browserSessionOpen, skillSetupConversation, sentPageStaged, browserActivePageTitle, browserComposerShown, fileDetails, surfaceScope, mapFeature, selectedPreview, modelPart]);
  const ordinaryDraft = Boolean(!normalizedJobThread && !pendingBrowserLaunchMode &&
    !editingQueuedItem && !restoredMessageStash && !workerQuestionReply.active && !guardedReview(activeConversation?.reviewDraft) &&
    !inputValue.trimStart().startsWith("/"));
  const artifactDraft = ordinaryDraft && Boolean(surfaceScope);
  const canUseChatArtifact = artifactDraft && !projectWriteDisabled;
  const showArtifactPicker = canUseChatArtifact && (artifacts.choices.length > 0 || !!artifacts.selected);
  const restoredArtifact = !editingQueuedItem && restoredContext.metadata?.artifactContext;
  const restoredLabel = isArtifactVersion(restoredArtifact) ? artifactVersionLabel(restoredArtifact)
    : !editingQueuedItem && restoredContext.label;
  const composerArtifact = canUseChatArtifact && surfaces.artifactId !== undefined ? artifacts.target : null;
  const blockedArtifact = composerArtifact?.kind === "none" ? composerArtifact.blockedReason : undefined;
  const mapStatus = composerArtifact?.kind === "preview" && "mapSelection" in composerArtifact && composerArtifact.mapSelection
    ? mapChatStatus(composerArtifact.previewId, mapFeature)
    : restoredMessageStash && !editingQueuedItem && selectedPreview && acceptsDraftPick(restoredMetadata, "preview", selectedPreview.previewId)
      ? mapChatStatus(selectedPreview.previewId, mapFeature) : undefined;
  const composerAwareness = showArtifactPicker ? artifacts.awareness : null;
  const browserComposerActive = composerArtifact ? composerArtifact.kind === "browser" : browserComposerShown;
  const chooseArtifact = useCallback((id: string | null) => {
    clearMapFeature();
    clearModelPart();
    updateSurfaces(surfaceScope, state => chooseConversationArtifact(state, id));
  }, [clearMapFeature, clearModelPart, surfaceScope, updateSurfaces]);
  // Only an open view in this conversation may hand off a saved version.
  // The dialog supplies two identifiers. Leave the draft and live editor alone.
  const canChooseVersion = showArtifactPicker && artifacts.choices.some(choice => choice.id === resourceId);
  const pendingVersionFocus = useRef<string | null>(null);
  const chooseVersion = useCallback((id: string, version: ArtifactVersion) => {
    pendingVersionFocus.current = surfaceScope;
    updateSurfaces(surfaceScope, state =>
      conversationResourceId(state, hasBrowserView) === id ? chooseConversationVersion(state, id, version) : state);
  }, [hasBrowserView, surfaceScope, updateSurfaces]);
  const chooseFileVersion = useCallback((path: string, version: ArtifactVersion) => {
    chooseVersion(`file:${path}`, version);
  }, [chooseVersion]);
  const choosePreviewVersion = useCallback((previewId: string, version: ArtifactVersion) => {
    chooseVersion(sitePreviewViewId(previewId), version);
  }, [chooseVersion]);

  const candidateComposerPrimaryActionMode = resolveComposerPrimaryActionMode({
    // Queue-dispatched and cross-device runs can become active without going
    // through this tab's optimistic typing state. The reconciled controller
    // run set is already conversation-scoped, terminal-filtered, and bounded
    // by the active-run freshness policy, so it is the authoritative fallback
    // for exposing Steer in those cases.
    isAssistantActive:
      steeringActiveConversationRuns.length > 0 || (isAssistantTyping && !unsteerableConversationRunActive),
    targetAgentHandles: composerTargetAgentHandles,
    activeAgentHandles: steerableActiveConversationRunAgentHandles,
  });
  const composerHasActiveMatchingAgent = candidateComposerPrimaryActionMode === "steer";
  const expectedSteerRun = useMemo(
    () =>
      composerHasActiveMatchingAgent
        ? resolveSteerTargetRun({
            steeringRuns: steeringActiveConversationRuns,
            targetAgentHandles: composerTargetAgentHandles,
            steerableAgentHandles: steerableActiveConversationRunAgentHandles,
            runs,
          })
        : null,
    [
      composerHasActiveMatchingAgent,
      composerTargetAgentHandles,
      runs,
      steerableActiveConversationRunAgentHandles,
      steeringActiveConversationRuns,
    ],
  );
  const expectedActiveJobId = resolveExpectedSteerJobId(expectedSteerRun, messages);
  // True steering is an exact-job CAS. If older run metadata cannot identify
  // that job unambiguously, fall back to ordinary Send/Queue behavior rather
  // than risk steering a replacement run on the same agent lane.
  // Steering only delivers text to the running job. An attached resource
  // needs a separate turn so its identity travels with the message.
  // A goal command is carried out by the send itself, not by the running job.
  const composerPrimaryActionMode = workerQuestionReply.active || guardedReview(activeConversation?.reviewDraft) ||
    composerArtifact?.kind === "browser" || composerAwareness || parseLearnCommand(inputValue) || parseGoalCommand(inputValue)
    ? "send" : requireExpectedJobForSteer(candidateComposerPrimaryActionMode, expectedActiveJobId);
  composerPrimaryActionRef.current = {
    mode: composerPrimaryActionMode,
    expectedActiveJobId,
  };

  // Dispatch reserves the agent's place while the controller accepts the
  // message. The send queue, Stop and stale-start checks wait for the run.
  const assistantTurnPending = isAssistantTyping || Boolean(isAssistantDispatching);
  // The typing row also shows for a turn only it still counts.
  const typingRowOnlyTurn = hasTypingRowOnlyTurn(typingRowRuns, activeConversationRuns);
  const typingRowPending = assistantTurnPending || typingRowOnlyTurn;
  const typingIndicatorFallback = useMemo<{ phase: TypingIndicatorPhase; label: string | null } | null>(() => {
    if (!assistantTurnPending) {
      return null;
    }
    if (hostedRuntimeEnsuring) {
      return { phase: "waiting", label: null };
    }

    if (!activeConversationRun) {
      return { phase: "waiting", label: null };
    }

    if (activeConversationRun.status === "queued") {
      return { phase: "waiting", label: null };
    }

    if (activeConversationRun.status === "awaiting_approval") {
      return { phase: "waiting", label: "Waiting for approval to continue…" };
    }

    if (activeConversationRun.status === "in_progress") {
      return { phase: "thinking", label: "Thinking…" };
    }

    return null;
  }, [activeConversationRun, assistantTurnPending, hostedRuntimeEnsuring]);

  const typingIndicatorState = useMemo(() => {
    if (!assistantTurnPending) {
      return null;
    }
    return resolveTypingIndicatorState(messages, typingIndicatorFallback, activeConversationRun);
  }, [activeConversationRun, assistantTurnPending, messages, typingIndicatorFallback]);
  const typingAgentIdentity = useMemo<AssistantAgentIdentity | null>(() => {
    const activeRunMetadata =
      activeConversationRun?.metadata && isRecord(activeConversationRun.metadata)
        ? (activeConversationRun.metadata as Record<string, unknown>)
        : null;
    const activeRunIdentity = extractAgentIdentityFromMetadata(activeRunMetadata);
    if (activeRunIdentity) {
      return activeRunIdentity;
    }
    for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
      const message = messages[cursor];
      if (message.role !== "assistant") {
        continue;
      }
      const messageType = (getMessageType(message) ?? "").trim().toLowerCase();
      if (messageType === "agent_job_thread") {
        continue;
      }
      const metadata =
        message.metadata && isRecord(message.metadata) ? (message.metadata as Record<string, unknown>) : null;
      const metadataIdentity = extractAgentIdentityFromMetadata(metadata);
      if (metadataIdentity) {
        return metadataIdentity;
      }
      const runId = extractRunIdFromMetadata(metadata);
      if (runId) {
        const runIdentity = runAgentIdentityByRunId.get(runId);
        if (runIdentity) {
          return runIdentity;
        }
      }
    }
    return null;
  }, [activeConversationRun?.metadata, messages, runAgentIdentityByRunId]);
  const typingAgentHandle =
    typingAgentIdentity?.handle ?? primaryAgentHandleForPopover ?? getDefaultAssistantHandle();
  // The run's own agent, as stamped: the viewer's saved agent only by its id.
  const typingAgentProfile = resolveViewerAgentProfile(
    typingAgentIdentity,
    typingAgentHandle,
    availableAgentById,
    agentByHandle,
  );
  const typingAgentId = typingAgentIdentity?.id;
  const typingAgentAvatarSeed =
    typeof typingAgentProfile?.avatarSeed === "string" && typingAgentProfile.avatarSeed.trim().length > 0
      ? typingAgentProfile.avatarSeed
      : typingAgentIdentity?.avatarSeed ?? typingAgentHandle;
  const typingAgentDisplayName =
    getBuiltInAssistantDisplayName(typingAgentHandle) ??
    (typingAgentProfile?.displayName?.trim()
      ? typingAgentProfile.displayName.trim()
      : `@${typingAgentHandle}`);
  const sharedBrowserControlOwner = resolveSharedBrowserControlOwner({
    activeRuns: activeConversationRuns,
    browserPageId: preferredBrowserPage?.id ?? null,
    browserRuntimeId: resolvedBrowserRuntimeId,
  });
  // The tabs this conversation's browser runs are bound to. With the tabs the
  // agent opened, they carry its name in the tab picker and fill the Reading
  // row, while it has control.
  const sharedBrowserAgentPages = useMemo(
    () => sharedBrowserAgentPageIds(activeConversationRuns, resolvedBrowserRuntimeId),
    [activeConversationRuns, resolvedBrowserRuntimeId],
  );
  const sharedBrowserChromeForView = useMemo<SharedBrowserChromeProps | null>(
    () => sharedBrowserChromeWithSend
      ? { ...sharedBrowserChromeWithSend, agentPageIds: sharedBrowserAgentPages }
      : null,
    [sharedBrowserAgentPages, sharedBrowserChromeWithSend],
  );
  // The Browser view tab says when the agent is using the browser: one of
  // this conversation's runs holds a tab of it (Shared), or drives this
  // device's browser (Personal).
  const browserAgentActive = browserTransport === "shared"
    ? sharedBrowserAgentPages.length > 0
    : activeConversationRuns.some((run) =>
      run.metadata?.browserTransport === "desktop-personal" &&
      (run.status === "in_progress" || run.status === "queued"));
  const browserAgentName =
    sharedBrowserControlOwner.kind === "agent" ? sharedBrowserControlOwner.displayName : BROWSER_AGENT_DEFAULT_NAME;
  // The prompts of this conversation's running Instafy's browser job, for the
  // person who started it, whatever the browser view is doing.
  const chatBrowserApproval = useChatSharedBrowserApproval({
    enabled: runtimeControllerEnabled && canWriteProject && !jobThread,
    projectId: activeProjectId ?? null,
    userId: currentUserId,
    runs: activeConversationRuns,
    browserSessionId: sharedBrowserSurfaceSessionId,
  });
  const chatBrowserApprovalTarget = chatBrowserApproval.target;
  const chatBrowserApprovalAsking = chatBrowserApproval.approval.pending !== null;
  const browserRunApproval = useMemo(
    () => chatBrowserApprovalTarget
      ? { runtimeId: chatBrowserApprovalTarget.runtimeId, approval: chatBrowserApproval.approval }
      : null,
    [chatBrowserApproval.approval, chatBrowserApprovalTarget],
  );
  const browserApprovalAttention = sharedBrowserApprovalPending || chatBrowserApprovalAsking;
  useEffect(() => {
    if (conversationWorkspace) {
      setConversationBrowser(surfaceScope, {
        available: hasBrowserView,
        // No view yet, but a pause waits in Instafy's browser: selecting the
        // tab opens that browser (useBrowserPauseTab).
        offered: pauseOffersBrowserTab,
        attention: browserApprovalAttention,
        pageTitle: browserActivePageTitle,
        agentName: browserAgentActive ? browserAgentName : null,
        close: closeBrowserTab,
      });
    }
  }, [
    browserActivePageTitle,
    browserAgentActive,
    browserAgentName,
    browserApprovalAttention,
    closeBrowserTab,
    conversationWorkspace,
    hasBrowserView,
    pauseOffersBrowserTab,
    setConversationBrowser,
    surfaceScope,
  ]);
  const chatBrowserApprovalAgentName = (() => {
    const handle = chatBrowserApprovalTarget
      ? extractAgentIdentityFromMetadata(chatBrowserApprovalTarget.runMetadata)?.handle ?? null
      : null;
    if (!handle) return typingAgentDisplayName;
    const profile = agentByHandle.get(handle) ?? null;
    return getBuiltInAssistantDisplayName(handle) ??
      (profile?.displayName?.trim() ? profile.displayName.trim() : `@${handle}`);
  })();
  // The run's turn shows its prompt under its activity line; the chat shows
  // it at the end of the transcript only when no turn on screen claims it.
  const turnBrowserApproval = useTurnBrowserApprovalProvider({
    target: chatBrowserApprovalTarget,
    approval: chatBrowserApproval.approval,
    agentName: chatBrowserApprovalAgentName,
  });
  const recordBrowserApprovalSettled = turnBrowserApproval.value.recordSettled;
  const typingLanes = useMemo(
    () => resolveTypingAgentLanes(typingRowRuns, availableAgentById),
    [typingRowRuns, availableAgentById],
  );
  const typingAgents = useMemo<AssistantTypingAgent[]>(() => {
    if (typingLanes.agents.length > 0) {
      return typingLanes.agents;
    }
    return [{
      key: typingAgentHandle,
      handle: typingAgentHandle,
      avatarSeed: typingAgentAvatarSeed,
      ...(typingAgentId ? { id: typingAgentId } : {}),
      displayName: typingAgentDisplayName,
      isThinking: false,
    }];
  }, [typingAgentAvatarSeed, typingAgentDisplayName, typingAgentHandle, typingAgentId, typingLanes]);
  const hasMultipleTypingAgents = typingAgents.length > 1;
  // With one agent the row goes by its newest turn. One that only the row still
  // counts is queued, and its agent and state are the row's alone: a browser
  // card goes to typingAgentHandle, and the check of a start that takes too long
  // reads typingIndicatorState.
  const typingRowRun = typingRowRuns[0] ?? null;
  const typingRowState: TypingIndicatorState | null =
    typingRowRun === activeConversationRun ? typingIndicatorState : { phase: "waiting", label: null };
  const typingRowAgent = typingLanes.agentByRunId.get(typingRowRun?.id ?? "") ?? {
    id: typingAgentId,
    handle: typingAgentHandle,
    avatarSeed: typingAgentAvatarSeed,
    displayName: typingAgentDisplayName,
  };
  // What the row says of the turn goes by the turn's machine. With the viewer's
  // own computer up, a turn on Instafy AI still waits for a hosted machine, and
  // while the picked machine is off, another one that is up can have the turn.
  const turnRuntimeReady = resolveTurnRuntimeReady({
    runtimeReady:
      runtimeReady ||
      turnRunsOnAnotherMachine({
        activeRuns: activeConversationRuns,
        messages,
        runtimeStatuses,
        viewerUserId: currentUserId,
      }),
    activeRuns: activeConversationRuns,
    runtimeStatuses,
  });
  const startupAlerts = useWorkspaceStartAlerts(displayedMessages, activeConversationRuns, replyDrafts.messages, turnRuntimeReady);
  const workspaceStarting = resolveWorkspaceStarting({
    hostedRuntimeEnsuring,
    runtimeReady: turnRuntimeReady,
    activeRunStatus: activeConversationRun?.status ?? null,
    turnPending: assistantTurnPending,
  });
  // When the live start began. Persisted runtime alerts older than this edge
  // are history; the alert this same start just produced is not.
  const [workspaceStartingSince, setWorkspaceStartingSince] = useState<number | null>(null);
  useEffect(() => {
    setWorkspaceStartingSince((previous) => {
      if (!workspaceStarting) {
        return null;
      }
      return previous ?? Date.now();
    });
  }, [workspaceStarting]);
  // The chat's messages the team's runtime limit holds back, as the controller
  // recorded it. This page's own request for a machine (runtimeEnsureLimit)
  // misses the ones the controller made, as it does while the viewer's own
  // computer is up. The ids go through a string so that the chat's rows are
  // drawn again only when one of them changes.
  const runtimeLimitRunKey = useMemo(
    () =>
      runIdsWaitingOnRuntimeLimit({
        runs,
        conversationId: activeConversationEntry?.controllerId ?? null,
        messages,
        runtimeStatuses,
      }).join(" "),
    [activeConversationEntry?.controllerId, messages, runs, runtimeStatuses],
  );
  const runtimeLimitRunIds = useMemo(
    () => new Set(runtimeLimitRunKey ? runtimeLimitRunKey.split(" ") : []),
    [runtimeLimitRunKey],
  );
  // For every turn the typing row words, also one that waits for an earlier turn.
  const waitingTurnSignIns = useWaitingTurnSignIns({ activeRuns: typingRowRuns, runs, currentUserId });
  const chatRuntimeActivityValue = useMemo(
    () => ({
      workspaceStarting: workspaceStarting && !startupAlerts.suppressTyping,
      workspaceStartingSince,
      progressByRun: replyDrafts.progressByRun,
      runtimeLimitRunIds,
      waitingTurnSignIns,
    }),
    [replyDrafts.progressByRun, runtimeLimitRunIds, startupAlerts.suppressTyping, waitingTurnSignIns,
      workspaceStarting, workspaceStartingSince],
  );
  // After five minutes a stalled workspace start offers Try again.
  const workspaceStartStall = useStalledWorkspaceStart({
    runtimeStatuses,
    runtimeReady,
    localRuntime: currentRuntime?.isLikelyLocal === true,
    conversationId: activeConversationEntry?.controllerId ?? null,
    runs,
    messages,
    runtimeLimitReached: Boolean(runtimeEnsureLimit?.limitReached),
    outOfCredits,
    hostedRuntimeStopAtMs,
    ensureHostedRuntime: projectWriteDisabled ? null : ensureHostedRuntime,
    showStatus,
  });
  // A turn the person's Machines > Stop cut off says so in place of the
  // typing status, which would otherwise read as still working.
  const stoppedTurnNotice = useStoppedTurnNotice({
    projectId: activeProjectId ?? null,
    runtimeReady: turnRuntimeReady,
    requestingMachine: hostedRuntimeEnsuring || Boolean(runtimeEnsureLimit?.limitReached),
    activeRuns: activeConversationRuns,
    messages,
    agentDisplayName: hasMultipleTypingAgents ? null : typingAgentDisplayName,
  });
  // A turn that waits for an earlier one says so (docs/Local-Engine-Turns.md
  // 11.22), and a turn a turn engine runs words its own wait for a computer and
  // its start (5.7, 11.14), as its run or, until the page has that run, its
  // prompt says, for whoever views it: it waits for, and starts on, its
  // person's computer, not a teammate's. With several agents, the row says it
  // of the queued turns, which have no row of their own to say it in.
  const typingTurnLines = useMemo(
    () =>
      typingRowPending
        ? resolveTypingTurnLines({
            activeRuns: typingRowRuns,
            conversationMessages: messages,
            runs,
            runtimes: runtimeStatuses,
            severalAgents: hasMultipleTypingAgents,
            viewer: { currentUserId, nameOf: (userId) => humanLabelByUserId.get(userId), signIns: waitingTurnSignIns },
          })
        : [],
    [
      currentUserId,
      hasMultipleTypingAgents,
      humanLabelByUserId,
      messages,
      runs,
      runtimeStatuses,
      typingRowPending,
      typingRowRuns,
      waitingTurnSignIns,
    ],
  );
  // Under that line, while the turn waits for a computer and is the viewer's
  // own: what makes it run, as its engine words it, such as starting this
  // space here (11.14).
  const waitingTurn = typingTurnLines.find((turn) => turn.waitingEngine?.owner?.isViewer) ?? null;
  const WaitingTurnNote = waitingTurn
    ? registeredTurnEngines().find((engine) => engine.id === waitingTurn.waitingEngine?.engineId)?.WaitingNote ?? null
    : null;
  const spaceStartOnThisComputer = useStartSpaceOnThisComputer(activeProjectId);
  const typingStatusNote =
    WaitingTurnNote && activeProjectId ? (
      <WaitingTurnNote
        projectId={activeProjectId}
        runtimes={runtimeStatuses}
        startOnThisComputer={spaceStartOnThisComputer.start}
        starting={spaceStartOnThisComputer.starting}
        resolveControllerUrl={resolveTurnEngineControllerUrl}
        runMetadata={waitingTurn?.run?.metadata ?? null}
      />
    ) : null;
  // A turn queued for a few seconds while another chat's turn is at work says
  // that it waits for it.
  const waitingForAnotherChat = useWaitingForAnotherChat(typingRowRun, runs);
  const waitingActivityCopy = resolveAgentWaitingActivityCopy({
    displayNames: hasMultipleTypingAgents
      ? typingAgents.map((agent) => agent.displayName)
      : [typingRowAgent.displayName],
    workspaceStarting,
    queued: typingRowRun?.status === "queued",
    runtimeLimit: resolveTurnRuntimeLimit({
      turnRuntimeReady,
      ensureLimit: runtimeEnsureLimit,
      activeRuns: typingRowRuns,
      waitingRunIds: runtimeLimitRunIds,
    }),
    turnEngineStartingLine: hasMultipleTypingAgents ? null : typingTurnLines[0]?.line ?? null,
    waitingForAnotherChat,
  });
  const setupLabel = useMemo(
    () => assistantTurnPending && !hasMultipleTypingAgents ? skillSetupProgress(recentMessages) : null,
    [assistantTurnPending, hasMultipleTypingAgents, recentMessages],
  );
  // A turn's own line takes over from the typing row at its first step.
  const singleTypingStatus = resolveSingleAgentTypingStatus({
    state: typingRowState,
    runStatus: typingRowRun?.status ?? null,
    agentName: typingRowAgent.displayName,
    waiting: waitingActivityCopy,
    progressLabel: setupLabel ?? (typingRowRun && computerLabels.get(typingRowRun.id)),
  });
  const typingLaneName = (run: RunRecord | null) =>
    typingLanes.agentByRunId.get(run?.id ?? "")?.displayName ?? "Agent";
  const multiTypingStatus = resolveMultiAgentTypingStatus(
    typingRowRuns.map((run) => ({ status: run.status, displayName: typingLaneName(run) })),
    {
      waits: typingTurnLines.map(({ run, line, turns }) => ({ displayName: typingLaneName(run), line, turns })),
      starting: workspaceStarting ? waitingActivityCopy : null,
    },
  );
  const typingStatusLabel = hasMultipleTypingAgents ? multiTypingStatus.label : singleTypingStatus.label;
  // Every typing label is one truncated line except the runtime-busy notice,
  // which carries an instruction and is meant to wrap. With several agents,
  // what another turn waits for can follow it.
  const typingStatusIsRuntimeBusyNotice =
    waitingActivityCopy.isRuntimeBusyNotice === true && typingStatusLabel.startsWith(waitingActivityCopy.label);
  const typingStatusAriaLabel = hasMultipleTypingAgents ? multiTypingStatus.ariaLabel : singleTypingStatus.ariaLabel;
  const staleStartingRecoveryKey = useMemo(
    () =>
      resolveStaleStartingRecoveryKey({
        isAssistantTyping,
        typingPhase: typingIndicatorState?.phase ?? null,
        runtimeControllerEnabled,
        // The machine the chat uses, not the turn's: with the viewer's own
        // computer up the controller starts the hosted machine itself, and a
        // page that missed the event that says so reads the list again here.
        runtimeReady,
        waitingForPreferredRuntime,
        hostedRuntimeEnsuring,
        runtimeEnsureError,
        activeConversationId,
        activeConversationControllerId,
        pendingRunIds: activeConversationEntry?.pendingRunIds ?? [],
      }),
    [
      activeConversationControllerId,
      activeConversationEntry?.pendingRunIds,
      activeConversationId,
      hostedRuntimeEnsuring,
      isAssistantTyping,
      runtimeEnsureError,
      runtimeReady,
      typingIndicatorState?.phase,
      waitingForPreferredRuntime,
    ],
  );
  useEffect(() => {
    if (!staleStartingRecoveryKey) {
      if (staleStartingRecoveryTimeoutRef.current) {
        clearTimeout(staleStartingRecoveryTimeoutRef.current);
        staleStartingRecoveryTimeoutRef.current = null;
      }
      staleStartingRecoveryKeyRef.current = null;
      return;
    }
    if (staleStartingRecoveryKeyRef.current === staleStartingRecoveryKey) {
      return;
    }

    if (staleStartingRecoveryTimeoutRef.current) {
      clearTimeout(staleStartingRecoveryTimeoutRef.current);
      staleStartingRecoveryTimeoutRef.current = null;
    }
    staleStartingRecoveryKeyRef.current = staleStartingRecoveryKey;
    staleStartingRecoveryTimeoutRef.current = setTimeout(() => {
      staleStartingRecoveryTimeoutRef.current = null;
      const now = Date.now();
      if (now >= staleStartingRecoveryCooldownUntilRef.current) {
        staleStartingRecoveryCooldownUntilRef.current = now + 20_000;
        showStatus("Octo is still starting. Checking machine status…", "info", 3500);
      }
      void refreshRuntimeStatuses();
    }, STALE_STARTING_RECOVERY_DELAY_MS);
  }, [refreshRuntimeStatuses, showStatus, staleStartingRecoveryKey]);
  useEffect(
    () => () => {
      if (staleStartingRecoveryTimeoutRef.current) {
        clearTimeout(staleStartingRecoveryTimeoutRef.current);
        staleStartingRecoveryTimeoutRef.current = null;
      }
    },
    [],
  );
  const jobThreadTypingCoverage = useMemo(
    () =>
      isAssistantTyping || typingRowOnlyTurn
        ? resolveJobThreadTypingCoverage(
            displayedMessages[displayedMessages.length - 1],
            typingRowRuns,
            messages,
          )
        : "none",
    [displayedMessages, isAssistantTyping, messages, typingRowOnlyTurn, typingRowRuns],
  );
  const isAssistantTypingCoveredByJobThreadPreview = jobThreadTypingCoverage !== "none";
  const transcriptTailEndsActiveTurn = useMemo(
    () =>
      isAssistantTyping &&
      isTranscriptTailActiveTurnOutcome(
        displayedMessages[displayedMessages.length - 1],
        activeConversationRuns,
        messages,
      ),
    [activeConversationRuns, displayedMessages, isAssistantTyping, messages],
  );
  const pendingReplyJobId = isAssistantTyping && !transcriptTailEndsActiveTurn && !messageTargetActive &&
    !filterId && activeConversationRuns.length === 1 && activeConversationRun
    ? extractAgentJobId(activeConversationRun) : null;
  const transcriptTailKey = useMemo(
    () => resolveTranscriptTailKey(displayedMessages[displayedMessages.length - 1]),
    [displayedMessages],
  );
  const activeAssistantAvatarMotion = useMemo<{
    messageId: string;
    motion: AssistantAvatarMotion;
  } | null>(() => {
    if (jobThreadTypingCoverage !== "live" || typingIndicatorState?.phase !== "thinking") {
      return null;
    }

    const latestDisplayedMessage = displayedMessages[displayedMessages.length - 1];
    if (!latestDisplayedMessage) {
      return null;
    }
    const jobId = extractAgentJobId(latestDisplayedMessage);
    const matchingRun =
      jobId && !jobId.startsWith("thread:")
        ? activeConversationRuns.find((run) => runMatchesThreadJobId(run, jobId)) ?? null
        : activeConversationRun;
    if (matchingRun?.status !== "in_progress") {
      return null;
    }

    return { messageId: latestDisplayedMessage.id, motion: "thinking" };
  }, [
    activeConversationRun,
    activeConversationRuns,
    displayedMessages,
    jobThreadTypingCoverage,
    typingIndicatorState?.phase,
  ]);
  const [isThinkingLabelExpanded, setIsThinkingLabelExpanded] = useState(false);

  useEffect(() => {
    setIsThinkingLabelExpanded(false);
  }, [typingIndicatorState?.label, isAssistantTyping]);

  const conversationLabel = activeConversation?.title ? `Conversation: ${activeConversation.title}` : "Conversation";

  const selectedMessage = useMemo(() => {
    if (!messageMenu || messageMenu.kind !== "message" || !messageMenu.messageId) {
      return null;
    }
    return (
      messages.find((message) => message.id === messageMenu.messageId) ??
      displayedMessages.find((message) => message.id === messageMenu.messageId) ??
      null
    );
  }, [displayedMessages, messageMenu, messages]);

  const selectedMessageTokenUsage = useMemo(() => {
    if (!messageMenu || messageMenu.kind !== "message" || !messageMenu.messageId) {
      return null;
    }
    return resolveTokenUsageForMessage(messages, messageMenu.messageId);
  }, [messageMenu, messages]);

  // "Open steps in a tab" (every step of the turn, with each command's output)
  // is a secondary action, so it lives in the message context menu
  // (right-click / press-and-hold) rather than a persistent button.
  const openSelectedMessageThread = useMemo(() => {
    if (!selectedMessage) {
      return null;
    }
    const messageType = (getMessageType(selectedMessage) ?? "").trim().toLowerCase();
    if (messageType !== "agent_job_thread") {
      return null;
    }
    const metadata =
      selectedMessage.metadata && isRecord(selectedMessage.metadata)
        ? (selectedMessage.metadata as Record<string, unknown>)
        : null;
    const threadLocalId =
      typeof metadata?.threadLocalId === "string" ? metadata.threadLocalId.trim() : "";
    const jobId = extractAgentJobId(selectedMessage);
    if (!threadLocalId && (!jobId || !activeConversationId)) {
      return null;
    }
    return () => {
      requestUrlPush();
      if (threadLocalId) {
        openConversationTab(threadLocalId);
      } else if (jobId && activeConversationId) {
        openJobThreadTab({ conversationId: activeConversationId, jobId });
      }
    };
  }, [
    activeConversationId,
    openConversationTab,
    openJobThreadTab,
    requestUrlPush,
    selectedMessage,
  ]);

  const closeMessageMenu = useCallback(() => {
    setMessageMenu(null);
  }, []);

  useEffect(() => {
    if (!messageMenu) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMessageMenu();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    const removeViewportChangeListener =
      addFloatingSurfaceViewportChangeListener(closeMessageMenu);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      removeViewportChangeListener();
    };
  }, [closeMessageMenu, messageMenu]);

  const openMessageMenuAt = useCallback((messageId: string, clientX: number, clientY: number) => {
    const { x, y, maxHeight } = clampMessageMenuPosition(clientX, clientY);
    const liveSelectedText = getCurrentSelectedTextForMessage(messageId);
    const recentSelection = recentMessageSelectionRef.current;
    const recentSelectedText =
      recentSelection &&
      recentSelection.messageId === messageId &&
      Date.now() - recentSelection.capturedAt < 10_000
        ? recentSelection.selectedText
        : null;
    setMessageMenu({
      kind: "message",
      messageId,
      selectedText: liveSelectedText ?? recentSelectedText,
      x,
      y,
      maxHeight,
      view: "actions",
    });
  }, []);

  const openConversationMenuAt = useCallback((clientX: number, clientY: number) => {
    const { x, y, maxHeight } = clampMessageMenuPosition(clientX, clientY);
    setMessageMenu({
      kind: "conversation",
      messageId: null,
      selectedText: null,
      x,
      y,
      maxHeight,
      view: "actions",
    });
  }, []);

  const handleMessageContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>, messageId: string) => {
      event.preventDefault();
      event.stopPropagation();
      openMessageMenuAt(messageId, event.clientX, event.clientY);
    },
    [openMessageMenuAt]
  );

  const handleConversationContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.defaultPrevented) {
        return;
      }
      const target = event.target;
      if (target instanceof Element) {
        if (
          target.closest("button, a, input, textarea, select, [role='button'], [role='menuitem'], [contenteditable='true']")
        ) {
          return;
        }
      }
      event.preventDefault();
      openConversationMenuAt(event.clientX, event.clientY);
    },
    [openConversationMenuAt],
  );

  const handleMessageActionsRequest = useCallback(
    (messageId: string, anchorRect: DOMRect | null) => {
      if (!anchorRect) {
        return;
      }
      const prefersLeftAlign =
        typeof window === "undefined" ||
        anchorRect.left + MESSAGE_MENU_WIDTH + MESSAGE_MENU_PADDING <= window.innerWidth;
      const preferredX = prefersLeftAlign ? anchorRect.left : anchorRect.right - MESSAGE_MENU_WIDTH;
      openMessageMenuAt(messageId, preferredX, anchorRect.bottom + 6);
    },
    [openMessageMenuAt]
  );

  const handleMessageActionsAtPoint = useCallback(
    (messageId: string, clientX: number, clientY: number) => {
      openMessageMenuAt(messageId, clientX, clientY);
    },
    [openMessageMenuAt],
  );

  // A copy words a failed turn of someone's own AI as this viewer's row does.
  const copyReader = useMemo<ChatCopyReader>(() => ({
    turnEngineOwnerOf: failureRetryActions.turnEngineOwnerOf,
    runtimeStatuses,
  }), [failureRetryActions.turnEngineOwnerOf, runtimeStatuses]);

  const handleCopySelectedMessage = useCallback(async () => {
    if (!selectedMessage) {
      return;
    }
    const content = resolveCopyableMessageContent(selectedMessage, copyReader);
    if (!content) {
      showStatus("No message content to copy.", "warning", 3000);
      closeMessageMenu();
      return;
    }
    try {
      await writeClipboardText(content);
      showStatus("Copied message.", "success", 2000, { presentation: "confirmation" });
      closeMessageMenu();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to copy message: ${message}`, "error", 4000);
    }
  }, [closeMessageMenu, copyReader, selectedMessage, showStatus]);

  const handleCopyConversation = useCallback(async () => {
    const transcript = formatConversationTranscript(displayedMessages, copyReader);

    if (!transcript) {
      showStatus("No conversation messages to copy.", "warning", 3000);
      closeMessageMenu();
      return;
    }

    try {
      await writeClipboardText(transcript);
      showStatus("Copied conversation.", "success", 2000, { presentation: "confirmation" });
      closeMessageMenu();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to copy conversation: ${message}`, "error", 4000);
    }
  }, [closeMessageMenu, copyReader, displayedMessages, showStatus]);

  const handleCopyTokenUsage = useCallback(async () => {
    if (!selectedMessageTokenUsage) {
      return;
    }
    const contextSummary = selectedMessageTokenUsage.context
      ? `\nContext: ${formatPromptContextModeLabel(selectedMessageTokenUsage.context)}${
          selectedMessageTokenUsage.context.estimatedPromptTokens !== null
            ? `, prompt est: ${Math.round(selectedMessageTokenUsage.context.estimatedPromptTokens)}`
            : ""
        }${
          selectedMessageTokenUsage.context.estimatedPromptUsagePercent !== null
            ? `, window: ${selectedMessageTokenUsage.context.estimatedPromptUsagePercent}%`
            : ""
        }`
      : "";
    const modelSummary = selectedMessageTokenUsage.model ? ` Model: ${selectedMessageTokenUsage.model}.` : "";
    const summary = `Message stats.${modelSummary} Input: ${selectedMessageTokenUsage.inputTokens}, cached: ${selectedMessageTokenUsage.cachedInputTokens}, output: ${selectedMessageTokenUsage.outputTokens}${contextSummary}`;
    try {
      await writeClipboardText(summary);
      showStatus("Copied message stats.", "success", 2000, { presentation: "confirmation" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Unable to copy message stats: ${message}`, "error", 4000);
    }
  }, [selectedMessageTokenUsage, showStatus]);

  const askableAgents = useCallback((): AskableAgents => ({
    currentAgents: resolvePromptAgentTargets("", { updateSticky: false }).targetHandles,
    nameableAgents: mentionableAgentHandles,
    hasTeammates: !conversationHumanPeerContext.resolved || conversationHumanPeerContext.hasHumanPeer,
  }), [conversationHumanPeerContext, mentionableAgentHandles, resolvePromptAgentTargets]);
  const handleSelectionReplyAction = useCallback(
    (action: MessageSelectionReplyAction) => {
      if (workerQuestionReply.busy) return;
      if (!selectedMessage || !messageMenu?.selectedText) {
        showStatus("Select text in a message first.", "warning", 2500);
        closeMessageMenu();
        return;
      }
      const context = buildMessageSelectionReplyContext({
        action,
        conversationId: activeConversationControllerId ?? activeConversationId,
        message: selectedMessage,
        selectedText: messageMenu.selectedText,
      });
      if (!context) {
        showStatus("Select text in a message first.", "warning", 2500);
        closeMessageMenu();
        return;
      }

      const quoted = quotedMessage(selectedMessage, messageMenu.selectedText);
      const instruction = action === "reply" ? null : askAboutSelection({ action, quoted, ...askableAgents() });
      const nextValue = formatSelectionReplyComposerText({ context, instruction });
      closeMessageMenu();

      if (shouldStageSelectionReplyDraft(action)) {
        if (reviewInProgress()) return;
        if (workerQuestionReply.active || editingQueuedItem || restoredMessageStash) {
          showStatus("Finish or cancel your current draft first.", "warning", 3500);
          return;
        }
        pendingReplyContextRef.current = context;
        chatInputRef.current?.prependQuote(nextValue + replyAddress({
          quoted,
          draftNamesAgent: resolvePromptAgentTargets(latestInputValueRef.current).explicitMentionedHandles.length > 0,
          ...askableAgents(),
        }));
        focusInput({ force: true });
        return;
      }

      workerQuestionReply.cancel();
      pendingReplyContextRef.current = null;
      void invokeSubmitMessage({
        message: nextValue,
        editorState: null,
        metadata: { replyContext: context },
      });
    },
    [
      activeConversationControllerId,
      activeConversationId,
      askableAgents,
      closeMessageMenu,
      focusInput,
      invokeSubmitMessage,
      messageMenu?.selectedText,
      pendingReplyContextRef,
      resolvePromptAgentTargets,
      reviewInProgress,
      editingQueuedItem,
      restoredMessageStash,
      workerQuestionReply,
      selectedMessage,
      showStatus,
    ],
  );

  const { host: choiceQuestionHost, answerNeedsAi } = useChoiceQuestionHost({
    messages,
    canAnswer: !projectWriteDisabled && !(messageTargetActive && messageContext.hasNewer),
    queuedSends: combinedChatSendQueue,
    submitMessage: invokeSubmitMessage,
    // The app sends a press, but it is the person's own message: the chat
    // stays open and follows it as it does one they type. A chat opened at a
    // found message goes to its newest ones, which are the ones that grow.
    onAnswer: () => {
      keepComposerTabOpen();
      leaveOpenedMessage();
      shouldAutoScrollRef.current = true;
      scrollToBottom();
    },
    focusComposer: focusInput,
  });

  const inputRequiresAi = useMemo(() => {
    return resolveChatInputRequiresAi({
      activeConversationMessages: messages,
      inputValue,
      hasImageAttachments: imageAttachments.length > 0,
      resolvePromptAgentTargets,
    });
  }, [
    imageAttachments.length,
    inputValue,
    messages,
    resolvePromptAgentTargets,
  ]);
  // A message whose every agent runs on a turn engine (Claude Code) runs on
  // the person's own computer, on no AI connection of theirs and for no
  // credits (docs/Local-Engine-Turns.md 11.6), so the AI connection and
  // credit gates let it through. It is an AI turn all the same: the browser's
  // send blocker still reads inputRequiresAi.
  const targetsRunOnTurnEngines = useCallback(
    (targetAgentHandles: readonly string[]) =>
      messageRunsOnTurnEngines({ targetAgentHandles, agentByHandle }),
    [agentByHandle],
  );
  const inputNeedsAiAccess = inputRequiresAi && !targetsRunOnTurnEngines(composerTargetAgentHandles);

  const inputReplyToOcto = useMemo(() => {
    const pendingReplyContext = pendingReplyContextRef.current;
    if (!shouldAttachPendingReplyContext(pendingReplyContext, inputValue)) {
      return false;
    }
    return resolveGroupParticipationReplyTargets(
      { replyContext: pendingReplyContext },
      messages,
      getDefaultAssistantHandle(),
    ).replyToOcto;
    // inputValue changes when a selection reply is staged, making the ref-backed
    // reply context observable to this synchronous composer affordance.
  }, [inputValue, messages, pendingReplyContextRef]);

  const inputCanRunAmbientParticipationPreflight = useMemo(
    () =>
      resolveChatInputCanRunAmbientParticipationPreflight({
        inputValue,
        hasImageAttachments: imageAttachments.length > 0,
        activeConversationControllerId,
        conversationHasHumanPeer:
          conversationHumanPeerContext.resolved &&
          conversationHumanPeerContext.hasHumanPeer,
        assistantEnabled,
        threadKind: activeConversationEntry?.threadKind ?? null,
        ownerAgentHandle: activeConversationEntry?.ownerAgent?.handle ?? null,
        hasBrowserTask: resolveChatInputHasBrowserTask({
          inputValue,
          personalBrowserActive:
            browserTransport === "personal" && browserComposerActive,
          sharedBrowserModeActive:
            browserTransport === "shared" && browserComposerActive,
          pendingNewBrowser: pendingBrowserLaunchMode === "new_page",
          sharedBrowserPageTargetAvailable:
            !skillSetupConversation && (!composerArtifact || composerArtifact.kind === "browser") &&
            browserTransport === "shared" &&
            (browserSessionOpen || hasHiddenBrowserSession) &&
            Boolean(preferredBrowserPage),
        }),
        replyToOcto: inputReplyToOcto,
        defaultAssistantHandle: getDefaultAssistantHandle(),
        resolvePromptAgentTargets,
      }),
    [
      activeConversationControllerId,
      activeConversationEntry?.ownerAgent?.handle,
      activeConversationEntry?.threadKind,
      assistantEnabled,
      browserComposerActive,
      composerArtifact,
      browserSessionOpen,
      browserTransport,
      conversationHumanPeerContext.hasHumanPeer,
      conversationHumanPeerContext.resolved,
      hasHiddenBrowserSession,
      imageAttachments.length,
      inputReplyToOcto,
      inputValue,
      pendingBrowserLaunchMode,
      preferredBrowserPage,
      resolvePromptAgentTargets,
      skillSetupConversation,
    ],
  );

  const onGithubImportSuccessRef = useRef<() => void>(() => {});

  const {
    activeAiCredentials,
    aiOnboardingMode,
    aiOnboardingOpen,
    availableCredentials,
    closeAiOnboarding,
    credentialGateDetail,
    spaceAiNotice,
    offerFirstChatGptDefault,
    credentialInventoryStatus,
    credentialGateState: accountGate,
    credentialGateStateForBubble: accountGateForBubble,
    credentialRequirements,
    credentialsBusy,
    credentialsReady,
    heldMessageRetry: accountRetry,
    managedAiAllowanceUsedUp,
    defaultAiCredential,
    handleSetDefaultCredentialFromChat,
    openAiOnboarding,
    refreshCredentialGate,
    refreshCredentialRequirements,
    refreshCredentials,
  } = useChatCredentialGate({
    activeProjectId,
    aiConnectWizardStorageKey,
    currentUserId,
    hasUser: Boolean(user),
    // A press that found no AI leaves the message box as it is, and the person
    // still has to read why nothing was sent.
    inputRequiresAi: inputNeedsAiAccess || answerNeedsAi || pressNeedsAi,
    pinAiOnboardingToBottom,
    refreshAvailableAgents,
    runtimeControllerEnabled,
    showStatus,
  });
  // What decides the AI of an agent with none of its own (agentRunsOnInstafyAi).
  const agentDefaultAi = useMemo<AgentDefaultAi>(
    () => ({
      hasDefaultCredential: credentialRequirements.hasDefaultCredential || Boolean(defaultAiCredential),
      managedAi: credentialRequirements.managedAi,
    }),
    [credentialRequirements.hasDefaultCredential, credentialRequirements.managedAi, defaultAiCredential],
  );
  const deviceAiFor = useCallback(
    (handles: readonly string[]) =>
      personalBrowserAiTarget(handles, agentByHandle, agentDefaultAi, credentialRequirements.requiresUserCredentials),
    [agentByHandle, agentDefaultAi, credentialRequirements.requiresUserCredentials],
  );
  const deviceHandles = restoredComposerEnvelope
    ? restoredPersonalBrowserHandles(restoredComposerEnvelope, personalBrowser.runtimeOverride?.runtimeId, composerSelection.explicitMentionedHandles)
    : composerTargetAgentHandles;
  const deviceTarget = browserTransport === "personal" && browserSessionOpen && deviceHandles
    ? deviceAiFor(deviceHandles) : null;
  // The account can lack a default even when every recipient of this browser
  // draft has a connection. Other views, answers and button presses keep
  // their own gates. Submit checks the final recipients independently.
  const browserDraft = browserComposerActive && !editingQueuedItem && !workerQuestionReply.active ? deviceTarget : null;
  const connectedBrowserDraft = browserDraft?.kind === "personal" && deviceHandles !== null &&
    personalBrowserAiConnected(deviceHandles, agentByHandle, activeAiCredentials);
  const targetsConnected = useCallback((handles: readonly string[]) =>
    spaceAiNotice !== null && targetsHaveOwnAi(handles, agentByHandle, activeAiCredentials),
  [spaceAiNotice, agentByHandle, activeAiCredentials]);
  const heldMessageRetry = useCallback((handles: readonly string[]) =>
    accountRetry.canUseAgentConnection && targetsConnected(handles) ? { waitReason: null } : accountRetry,
  [accountRetry, targetsConnected]);
  const connectedDraft = browserDraft ? connectedBrowserDraft : targetsConnected(composerTargetAgentHandles);
  const draftCredentialsReady = credentialsReady || connectedDraft;
  // Keep the draft editable during device setup so the person can @mention
  // someone else. The account-wide default picker would lock a new chat.
  const deviceSetup = browserDraft?.kind === "managed" || browserDraft?.kind === "missing" || browserDraft?.kind === "engine";
  const hideDraftGate = (connectedDraft || deviceSetup) && !answerNeedsAi && !pressNeedsAi;
  const credentialGateState = hideDraftGate ? null : accountGate;
  const credentialGateStateForBubble = hideDraftGate ? null : accountGateForBubble;
  const composingForAgents = Boolean(inputValue.trim() && (composerSelection.mentionedHandles.length || composerSelection.targetHandles.length > 1));
  const routeSignIns = useViewerSignIns(composingForAgents ? "all" : "off");
  // An image in a message for teammates that names no agent is for them: the
  // sender's own agent joins in only if it can take it.
  const attachmentsForAgents = imageAttachments.length > 0 && !inputCanRunAmbientParticipationPreflight;
  const routes = useMemo(() => agentRoutes(
    availableAgents, availableCredentials, defaultAiCredential, agentDefaultAi, Date.now(),
    { hasAttachments: attachmentsForAgents, signIns: routeSignIns },
  ), [availableAgents, availableCredentials, defaultAiCredential, agentDefaultAi, attachmentsForAgents, routeSignIns]);
  const refusalOfAttachments = useCallback((handles: readonly string[]) => attachmentRefusal(routes, handles), [routes]);
  undoRequestContextRef.current = (messageId) => ({
    ...findUndoTarget(messages, messageId),
    ...askableAgents(),
    agentId: (handle) => agentByHandle.get(handle)?.id,
    readsOnlyTheWords: (handle) => routes.get(handle)?.engine === true,
  });
  const mentionProfiles = useMemo(() => availableAgents.map((agent) => {
    const route = routes.get(agent.handle);
    return { ...agent, providerLabel: route?.backup ? `${route.provider} (backup)` : route?.provider };
  }), [availableAgents, routes]);
  // An agent's dedicated thread always routes to that agent. Cross-agent
  // handoffs belong in the containing conversation.
  const supportsReview = availableAgents.some((agent) => agent.supportsAgentReview);
  const sourceId = activeConversation?.reviewDraft?.sourceMessageId;
  const handoff = useMemo(() => activeConversation?.threadKind === "agent" ? null
    : latestHandoff(recentMessages, availableAgentById, currentUserId, sourceId),
  [recentMessages, availableAgentById, currentUserId, activeConversation?.threadKind, sourceId]);
  const selectedHandoff = useMemo(() => selectedMessage && activeConversation?.threadKind !== "agent"
    ? selectedReplyHandoff(selectedMessage, recentMessages, availableAgentById, currentUserId) : null,
  [selectedMessage, recentMessages, availableAgentById, currentUserId, activeConversation?.threadKind]);
  const selectedReview = selectedHandoff ? savedChangeAction(
    routes, selectedHandoff, preferredReviewers(currentUserId, activeProjectId, availableAgentById),
  ) : null;
  const reviewTarget = handoff?.revision && !handoff.partial && handoff.id === sourceId
    ? availableAgentById.get(activeConversation?.reviewDraft?.targetAgentId ?? "") : undefined;
  // Re-read the controller's owner-only hint after a failure or a reset. No
  // polling or per-keystroke requests, and no account data in a sent message.
  const latestFailureId = recentMessages.findLast((message) => getMessageType(message) === "error")?.id;
  useEffect(() => {
    if (!composingForAgents) return;
    // Another device may have hit a limit while the chat was idle.
    const refresh = () => { void refreshAvailableAgents({ silent: true, ifStale: true }); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [composingForAgents, activeConversationId, refreshAvailableAgents]);
  useEffect(() => {
    if (latestFailureId) void refreshAvailableAgents({ silent: true });
  }, [latestFailureId, refreshAvailableAgents]);
  useEffect(() => {
    const reset = Math.min(...Array.from(routes.values(), (route) => route.resetsAt ?? Infinity));
    if (!Number.isFinite(reset)) return;
    const timer = window.setTimeout(
      () => void refreshAvailableAgents({ silent: true }),
      Math.min(2_147_483_647, Math.max(1000, reset - Date.now() + 500)),
    );
    return () => window.clearTimeout(timer);
  }, [routes, refreshAvailableAgents]);
  const { renderAssistantAvatar, resolveAgentProfileCardProps } = useAgentProfileCards({
    activeProjectId,
    agentByHandle,
    availableAgents,
    defaultAi: agentDefaultAi,
    machines: runtimeMenu,
    onOpenAgentProfileSettings: openAgentProfileSettings,
    primaryAgentHandleForPopover,
    runAgentIdentityByRunId,
  });
  const {
    deferAiGatesForAmbientParticipation,
    credentialGateState: presentedCredentialGateState,
    credentialGateStateForBubble: presentedCredentialGateStateForBubble,
    revealAiGatesForCurrentDraft,
    showCredentialsGate: showChatCredentialsGate,
  } = useAmbientCredentialGatePresentation({
    activeConversationId,
    credentialGateState,
    credentialGateStateForBubble,
    inputCanRunAmbientParticipationPreflight,
    inputValue,
    pinCredentialGateToBottom: pinAiOnboardingToBottom,
    pressNeedsAi: answerNeedsAi || pressNeedsAi,
  });
  const draftShowsAiGate = inputNeedsAiAccess && !deferAiGatesForAmbientParticipation;
  const {
    openConnectModal: openGettingStartedConnectModal,
    openConnectModalForDevice,
    openConnectModalToReplace,
    connectModalProps: gettingStartedConnectModalProps,
  } = useCredentialsConnectFlow({
    userPresent: Boolean(user),
    loadCredentials: refreshCredentials,
    notifyAiConfigChanged: emitAiConfigChanged,
    showStatus,
    onOpenAiManager: openAiManager,
    offerFirstChatGptDefault,
    // Connecting from chat chooses personal AI unless a personal default is already set.
    newConnectionDefault: () => !credentialRequirements.hasDefaultCredential && !defaultAiCredential,
  });
  const { canManageAiConnections, connectModalOpen } = gettingStartedConnectModalProps;
  const runFailureRetryContextValue = useMemo(() => ({
    ...failureRetryActions,
    loginEditor: { agentsById: availableAgentById, open: openAgentProfileSettings },
    signInRecovery: surfaceScope && canManageAiConnections && !connectModalOpen
      ? { scope: surfaceScope, test: controllerClient.credentials.test, replace: openConnectModalToReplace }
      : undefined,
  }), [failureRetryActions, availableAgentById, openAgentProfileSettings, surfaceScope,
    canManageAiConnections, connectModalOpen, openConnectModalToReplace]);
  const { aiSetup, aiDialog } = usePersonalBrowserAiSetup({
    target: deviceTarget,
    credentials: activeAiCredentials,
    inventory: credentialInventoryStatus,
    pending: rosterLookup === "waiting" || credentialRequirements.requiresUserCredentials === null,
    failed: rosterLookup === "failed" || Boolean(credentialRequirements.error),
    onConnect: openConnectModalForDevice,
    onRetry: () => {
      refreshCredentialGate();
      void refreshAvailableAgents();
    },
    onAssign: async (agentId, credentialId) => {
      const result = await updateMyAgent(agentId, { credentialId });
      if (!result.success) return false;
      emitAiConfigChanged("agent_connection_changed");
      showStatus("AI connected. Your default AI is unchanged.", "success", 3500);
      return true;
    },
  });
  const personalBrowserAi = useCallback((handles: readonly string[]) => {
    const target = deviceAiFor(handles);
    if (!target) return null;
    if (target.kind === "personal") {
      return { connected: personalBrowserAiConnected(handles, agentByHandle, activeAiCredentials) };
    }
    if (target.kind === "engine") return { block: browserEngineNotice(target.name) };
    if (deviceTarget?.handle === target.handle && aiSetup) return { block: aiSetup };
    // A card or restored draft can address someone else. Never let a button
    // for the current draft change that other agent's settings.
    if (target.kind === "managed" || target.kind === "missing") {
      return { block: {
        message: `Choose a personal AI connection for ${target.name} to use this device.`,
        action: { actionLabel: "Your AI", onAction: openAiManager },
      } };
    }
    return null;
  }, [deviceAiFor, agentByHandle, activeAiCredentials, deviceTarget?.handle, aiSetup, openAiManager]);
  const {
    beginGithubDeviceAuth,
    cancelGithubDeviceAuthSession,
    clearGithubImportUi,
    githubDeviceAuthError,
    githubDeviceAuthSession,
    githubImportBusy,
    githubImportElapsedSeconds,
    githubImportError,
    githubRepoDraft,
    githubRefDraft,
    handleGithubRepoDraftChange,
    handleGithubRefDraftChange,
    handleImportGithub,
  } = useChatGithubImportFlow({
    activeConversationId,
    activeProjectId,
    appendMessages,
    onImportSuccess: () => {
      onGithubImportSuccessRef.current();
    },
    onRecordMessage,
    showStatus,
  });
  const {
    beginGithubImport,
    clearGettingStartedManagedAiSelection,
    dismissGettingStarted,
    gettingStartedCollapsed,
    gettingStartedManagedAiSelected,
    gettingStartedMode,
    handleGettingStartedModeChange,
    onboardingInputLocked,
    selectGettingStartedManagedAi,
    shouldShowGettingStarted,
  } = useChatGettingStartedState({
    activeConversationId,
    activeProjectId,
    aiOnboardingOpen,
    anyAgentsEnabled,
    clearGithubImportUi,
    conversations,
    conversationsProjectKey,
    credentialGateState: presentedCredentialGateState,
    credentialsReady: draftCredentialsReady,
    currentUserId,
    displayedMessageCount: displayedMessages.length,
    githubImportBusy,
    gettingStartedContextRelevant: gettingStartedConversationContext.relevant,
    gettingStartedContextResolved: gettingStartedConversationContext.resolved,
    hasMoreHistory,
    inputValue,
    isHistoryLoading,
    remoteHistoryPresenceResolved:
      remoteConversationHistoryResolved && !isInitialHistoryLoading && !initialHistoryError,
    runtimeControllerEnabled,
  });
  // Connect: one sheet (browse and confirm stages) shared by the composer
  // sub-view, the getting-started card and the custom skill import modal.
  // Every send lands in the current conversation as a new turn; nothing here
  // creates a conversation or switches tabs.
  const connectSheet = useConnectSheetState();
  const connectSheetOpen = connectSheet.state !== null;
  const installedSkills = useInstalledSkillNames({
    runtimePacks: connectSheetOpen ? includedSkillPacks : undefined,
    projectId: activeProjectId,
    runtimeId: effectiveRuntimeId ?? null,
    versioning: { mode: filesVersioningMode, originId: filesVersioningOriginId },
  });
  const { modalProps: skillImportModal, handleOpenAddSkillModal: openAddSkillModal, queueSkillImportTask } = useSkillsImportFlow({
    activeConversationId,
    assistantEnabled,
    onSubmit,
    showStatus,
  });
  const { openBrowse: openConnectBrowse, openConfirm: openConnectConfirm, back: backConnectSheet, close: closeConnectSheet } = connectSheet;
  useConnectToolsRequest({ projectId: activeProjectId ?? null, conversationId: activeConversationId }, openConnectBrowse);
  const handleSelectConnector = useCallback(
    (connector: Connector) => {
      routeConnectorSelection(connector, {
        openConfirm: openConnectConfirm,
        leaveSheet: closeConnectSheet,
        openImportModal: openAddSkillModal,
        beginGithubImport,
      });
    },
    [beginGithubImport, closeConnectSheet, openAddSkillModal, openConnectConfirm],
  );
  const connectActions = useConnectActions({
    page: connectSheet.state,
    installedSkills,
    queueSkillImportTask,
    close: closeConnectSheet,
  });
  // "Set up again" prefills the composer, but focusing it from inside the
  // sheet's press is undone by the dialog's focus containment and then by its
  // restore-focus frame once the sheet unmounts. Hand the composer focus only
  // after the sheet is gone, two frames later so it runs after that restore.
  const pendingComposerFocusRef = useRef(false);
  const handleConnectSetUpAgain = useCallback(
    (connector: SkillConnector) => {
      if (reviewInProgress()) return;
      onInputChange(activeConversationId, `${buildSkillStartMessage(connector.skillName)} `, null);
      pendingComposerFocusRef.current = true;
      closeConnectSheet();
    },
    [activeConversationId, closeConnectSheet, onInputChange, reviewInProgress],
  );
  useEffect(() => {
    // History and the setup sheet both restore focus to the old trigger on
    // dismissal. Let that finish, then place the cursor in this chat's draft.
    const fromHistory = pendingVersionFocus.current !== null && pendingVersionFocus.current === surfaceScope &&
      !!surfaces.artifactVersion;
    pendingVersionFocus.current = null;
    if ((!pendingComposerFocusRef.current && !fromHistory) || connectSheetOpen) return;
    pendingComposerFocusRef.current = false;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => focusInput({ force: true }));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [connectSheetOpen, focusInput, surfaceScope, surfaces.artifactVersion]);
  // The agents a message without a mention reaches here, whatever the draft
  // says. A line that a button sends has none, such as a tool's setup.
  const plainMessageHandles = useMemo(
    () => resolvePromptAgentTargets("", { useSticky: Boolean(stickyRecipient) }).targetHandles,
    [resolvePromptAgentTargets, stickyRecipient],
  );
  const plainMessageOnTurnEngine = targetsRunOnTurnEngines(plainMessageHandles);
  const toolSetupBlocker = resolveToolSetupBlocker({ targetAgentHandles: plainMessageHandles, agentByHandle });
  const {
    managedAiOffer: gettingStartedManagedAiOffer,
    selectedAi: gettingStartedSelectedAi,
    canChangeAiChoice: canChangeGettingStartedAiChoice,
    personalAiConnectionState: gettingStartedPersonalAiConnectionState,
    viewState: gettingStartedAiViewState,
  } = resolveGettingStartedAiChoices({
    runtimeControllerEnabled,
    hasUser: Boolean(user),
    requirementsResolved: credentialRequirements.requiresUserCredentials !== null,
    hasDefaultCredential: credentialRequirements.hasDefaultCredential,
    credentialInventoryStatus: targetsConnected(plainMessageHandles) ? "ready" : credentialInventoryStatus,
    managedAi: credentialRequirements.managedAi,
    managedAiSelected: gettingStartedManagedAiSelected,
    agentsOnTurnEngine: plainMessageOnTurnEngine,
    agentsUnresolved: rosterLookup === "waiting",
  });
  const connectEngineChoices = useConnectEngineChoices({
    asksForAi: gettingStartedAiViewState === "choice" || Boolean(credentialGateState) ||
      gettingStartedConnectModalProps.connectModalOpen,
    agent: firstAgentOffTurnEngines({
      targetAgentHandles: credentialGateState ? composerTargetAgentHandles : plainMessageHandles, agentByHandle,
    }),
    projectId: activeProjectId,
    fetchRuntimeStatus,
    resolveControllerUrl: resolveTurnEngineControllerUrl,
    showStatus,
  });
  const handleStartWithManagedAi = useCallback(() => {
    // Focus moves to the workspace step (the card handles it), not the composer,
    // which would open the mobile keyboard over the next decision.
    selectGettingStartedManagedAi();
  }, [selectGettingStartedManagedAi]);
  const handleConnectOwnAi = useCallback(() => {
    if (gettingStartedPersonalAiConnectionState === "needs_default") {
      openAiOnboarding({ mode: "personal_only" });
      return;
    }
    openGettingStartedConnectModal();
  }, [gettingStartedPersonalAiConnectionState, openAiOnboarding, openGettingStartedConnectModal]);
  // The gate's "Connect AI": the same Add AI connection modal the card opens.
  // Nothing is stashed or armed. The modal never clears the composer, so the
  // draft simply stays where it is ("Your message is kept") and goes out on
  // the user's own press once AI is connected; arming an auto-submit here
  // would fire a stale draft later, since closing the modal without connecting
  // leaves nothing to clear it. The composer is refocused when credentials
  // become ready, or its agents run on a turn engine chosen there, because the
  // gate bubble (the modal's focus-restore target) unmounts at that moment and
  // focus would otherwise land on <body>.
  const connectFromGateRef = useRef(false);
  const handleConnectAiFromGate = useCallback(() => {
    connectFromGateRef.current = true;
    openGettingStartedConnectModal();
  }, [openGettingStartedConnectModal]);
  useEffect(() => {
    connectFromGateRef.current = false;
  }, [activeConversationId]);
  const gateSettled = credentialsReady || targetsRunOnTurnEngines(composerTargetAgentHandles);
  useEffect(() => {
    if (!gateSettled || !connectFromGateRef.current) {
      return;
    }
    connectFromGateRef.current = false;
    focusInput({ force: true });
  }, [gateSettled, focusInput]);
  // "Change AI" on the card: the managed choice resets to the AI step; a saved
  // credential is changed in the AI panel, where the connections live. An
  // agent on a turn engine uses none of those: its own settings choose its AI.
  const handleChangeAiChoice = useCallback(() => {
    if (plainMessageOnTurnEngine) {
      openAgentProfileSettings(plainMessageHandles[0]);
      return;
    }
    if (gettingStartedSelectedAi === "connected") {
      openAiManager();
      return;
    }
    clearGettingStartedManagedAiSelection();
  }, [
    clearGettingStartedManagedAiSelection,
    gettingStartedSelectedAi,
    openAgentProfileSettings,
    openAiManager,
    plainMessageHandles,
    plainMessageOnTurnEngine,
  ]);
  const gettingStartedConnectedAiLabel = useMemo(() => {
    const engine = plainMessageOnTurnEngine
      ? turnEngineAgentAiOf(agentByHandle.get(plainMessageHandles[0])?.provider)
      : null;
    if (engine) {
      return engine.agentAi.label;
    }
    return defaultAiCredential ? resolveCredentialLabel(defaultAiCredential) : null;
  }, [agentByHandle, defaultAiCredential, plainMessageHandles, plainMessageOnTurnEngine]);
  // Alone in a space, "turn the assistant off" has nobody to chat with. The
  // mentionable set is the source of truth: org and project members merged,
  // minus the viewer, so an org-shared space counts its teammates too.
  const spaceHasTeammates = mentionableUsers.length > 0;

  const clearAcceptedDraft = useCallback((id: string, draft: string, draftEditorState: string | null) => {
    setConversationDraft(id, "", null, { draft, draftEditorState });
  }, [setConversationDraft]);
  const { clearComposerAfterQueue, clearComposerIfUnchanged, performSubmit, reviewRefusal } = useChatSubmitDispatch({
    activeConversationId,
    composerDraftKey,
    reviewDraft: activeConversation?.reviewDraft,
    inputValue,
    clearInputEditor,
    clearDraft: (id, draft) => setConversationDraft(id, "", null, { draft }),
    recoverDraft,
    clearAcceptedImageDraft: clearAcceptedDraft,
    markImageAttachmentsSending,
    removeSentImageAttachments,
    focusInput,
    isChatInputFocused,
    latestInputValueRef,
    mentionableAgentHandles,
    goalAgentHandle,
    onInputChange,
    onSubmit,
    scrollToBottom,
    setSendingAttachment,
    shouldAutoScrollRef,
  });
  const {
    handleInvitePromptClose,
    handleInvitePromptInviteAndSend,
    handleInvitePromptSendWithout,
    invitePrompt,
    invitePromptBusy,
    openInvitePrompt,
  } = useChatInvitePromptHandlers({
    addConversationParticipant: addControllerConversationParticipant,
    setConversationDraft,
    performSubmit,
    onWaitingMessageSent: (sentAs) => setChatSendQueue((items) => withoutQueuedItemSentAs(sentAs, items)),
    showStatus,
  });

  // The invite prompt dismisses on backdrop tap; Escape must work too.
  useEffect(() => {
    if (!invitePrompt || invitePromptBusy) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        handleInvitePromptClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleInvitePromptClose, invitePrompt, invitePromptBusy]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handler = (
      event: Event,
    ) => {
      const customEvent = event as CustomEvent<{
        messageId?: string;
        args?: unknown[];
        input?: string | null;
        completion?: Promise<unknown> | null;
      }>;
      const requestedPrecision = (() => {
        const raw = customEvent.detail?.args?.[0];
        if (typeof raw !== "string") {
          return "approximate" as LocationSharePrecision;
        }
        return raw.trim().toLowerCase() === "precise" ? "precise" : "approximate";
      })();

      customEvent.detail.completion = (async () => {
        const location = await requestCurrentLocation(requestedPrecision).catch((error) => {
          const message = error instanceof Error ? error.message : "Unable to access your location right now.";
          showStatus(message, "error", 4500);
          throw error;
        });

        const visibleMessage = buildSharedLocationVisibleMessage(requestedPrecision);
        const dispatchMessage = buildSharedLocationDispatchInput(location);
        if (!ensureProjectWriteAccess()) {
          return;
        }
        await performSubmit({
          message: dispatchMessage,
          composerMessage: visibleMessage,
          editorState: null,
          imageFiles: [],
        });
      })();
    };

    window.addEventListener("instafy:request-location", handler as EventListener);
    return () => {
      window.removeEventListener("instafy:request-location", handler as EventListener);
    };
  }, [ensureProjectWriteAccess, performSubmit, showStatus]);

  const enqueueChatSendQueueItem = useCallback(
    (payload: {
      id: string;
      message: string;
      editorState: string | null;
      targetAgentHandles: string[];
      browserPageTarget: BrowserSessionPageTarget | null;
      browserLaunchMode: "new_page" | null;
      metadata?: Record<string, unknown> | null;
      runtimeOverride?: SubmitConversationRuntimeOverride | null;
    }) => {
      if (!activeConversationId) {
        return;
      }
      const nextItem: QueuedChatSendItem = {
        id: payload.id,
        message: payload.message,
        editorState: payload.editorState,
        createdAt: Date.now(),
        targetAgentHandles: payload.targetAgentHandles,
        browserPageTarget: payload.browserPageTarget,
        browserLaunchMode: payload.browserLaunchMode,
        metadata: payload.metadata ?? null,
        ...(payload.runtimeOverride
          ? { runtimeOverride: payload.runtimeOverride }
          : {}),
      };
      setChatSendQueue((previous) => [...previous, nextItem]);
      setChatSendQueueExpanded(false);
    },
    [activeConversationId, setChatSendQueue],
  );

  // A queue receipt can arrive before the first queue refresh. A correction
  // following it must never steer (or offer to stop) the preceding job.
  const queuedBehind = useRef(new Map<string, { runId: string; clientMessageId: string }>());
  const acceptedQueue = useRef(new Map<string, string>());
  const resolveAutoQueueEntry = useCallback((clientMessageId: string | undefined, runId: string | null) => {
    if (!clientMessageId) return;
    const handle = acceptedQueue.current.get(clientMessageId);
    if (!handle) return;
    acceptedQueue.current.delete(clientMessageId);
    const last = queuedBehind.current.get(handle);
    if (last?.clientMessageId === clientMessageId) queuedBehind.current.delete(handle);
    continuousRef.current?.resolveQueuedMessage(clientMessageId, runId);
  }, []);

  const removeChatSendQueueItem = useCallback(
    (id: string) => {
      const item = serverSendQueueItems.find(item => item.id === id);
      if (item) {
        void removeServerSendQueueEntry(id).then(removed => {
          if (removed) resolveAutoQueueEntry(item.clientMessageId, null);
        });
        return;
      }
      setChatSendQueue((previous) => previous.filter((item) => item.id !== id));
    },
    [removeServerSendQueueEntry, resolveAutoQueueEntry, serverSendQueueItems, setChatSendQueue],
  );

  const reorderChatSendQueueItem = useCallback(
    (id: string, targetIndex: number) => {
      const currentIndex = combinedChatSendQueue.findIndex((item) => item.id === id);
      const boundedTargetIndex = Math.max(
        0,
        Math.min(targetIndex, combinedChatSendQueue.length - 1),
      );
      if (currentIndex < 0 || currentIndex === boundedTargetIndex) {
        return;
      }
      const desiredOrder = [...combinedChatSendQueue];
      const [movingItem] = desiredOrder.splice(currentIndex, 1);
      if (!movingItem) {
        return;
      }
      desiredOrder.splice(boundedTargetIndex, 0, movingItem);

      if (isServerQueuedChatSendItem(movingItem)) {
        const desiredServerOrder = desiredOrder.filter(isServerQueuedChatSendItem);
        const serverIndex = desiredServerOrder.findIndex((item) => item.id === id);
        const beforeEntryId = desiredServerOrder[serverIndex + 1]?.id ?? null;
        void reorderServerSendQueueEntry(id, beforeEntryId).then((reordered) => {
          if (!reordered) {
            showStatus("Couldn’t reorder the queue. The saved order was restored.", "warning");
          }
        });
        return;
      }

      setChatSendQueue(
        desiredOrder.filter((item) => !isServerQueuedChatSendItem(item)),
      );
    },
    [combinedChatSendQueue, reorderServerSendQueueEntry, setChatSendQueue, showStatus],
  );

  const targetsOverlapActiveRuns = useCallback(
    (targetAgentHandles: string[]) => {
      if (!isAssistantTyping) {
        return false;
      }
      if (activeConversationRunAgentHandles.size === 0) {
        return true;
      }
      if (targetAgentHandles.length === 0) {
        return true;
      }
      for (const handle of targetAgentHandles) {
        if (activeConversationRunAgentHandles.has(handle)) {
          return true;
        }
      }
      return false;
    },
    [activeConversationRunAgentHandles, isAssistantTyping],
  );

  // The agents a message still queued names: a new message to one of them
  // waits behind it rather than going ahead (messageWaitsForBusyAgents). A
  // failed entry holds no agent.
  const queuedAgentHandles = useMemo(() => {
    const handles = new Set<string>();
    for (const item of combinedChatSendQueue) {
      if (isServerQueuedChatSendItem(item) && item.status !== "queued") {
        continue;
      }
      const targets =
        item.targetAgentHandles.length > 0
          ? item.targetAgentHandles
          : resolvePromptAgentTargets(item.message, { useSticky: false }).targetHandles;
      for (const handle of targets) {
        handles.add(handle);
      }
    }
    return handles;
  }, [combinedChatSendQueue, resolvePromptAgentTargets]);

  const targetsWaitForBusyAgents = useCallback(
    (targetAgentHandles: string[]) =>
      messageWaitsForBusyAgents({
        isAssistantActive: isAssistantTyping,
        targetAgentHandles,
        activeAgentHandles: activeConversationRunAgentHandles,
        queuedAgentHandles,
      }),
    [activeConversationRunAgentHandles, isAssistantTyping, queuedAgentHandles],
  );

  const submitSendIntent = useCallback(
    async ({
      mode,
      request,
      targetAgentHandles,
      expectedActiveJobId,
    }: {
      mode: "queue" | "steer";
      request: Record<string, unknown>;
      targetAgentHandles: string[];
      expectedActiveJobId: string | null;
    }): Promise<boolean> => {
      const conversationId = activeConversationEntry?.controllerId ?? null;
      if (!conversationId) {
        return false;
      }
      const attemptKey = createConversationSendIntentAttemptKey({
        conversationId,
        mode,
        request,
        expectedActiveJobId,
        targetAgentHandles,
      });
      const clientSendId =
        sendIntentAttemptRef.current?.key === attemptKey
          ? sendIntentAttemptRef.current.clientSendId
          : createConversationClientSendId();
      if (!clientSendId) {
        showStatus("This browser couldn’t create a secure message ID. Your message wasn’t sent.", "warning", 5500);
        return false;
      }
      sendIntentAttemptRef.current = { key: attemptKey, clientSendId };
      try {
        const result = await sendConversationIntent({
          expectedUserId: currentUserId,
          conversationId,
          clientSendId,
          mode,
          request,
          expectedActiveJobId,
          targetAgentHandles,
        });
        if (!result) {
          showStatus("Unable to reach the message controller right now.", "warning", 4500);
          return false;
        }
        if (sendIntentAttemptRef.current?.key === attemptKey) {
          sendIntentAttemptRef.current = null;
        }
        if (mode === "queue") void refreshServerSendQueue();
        // A retry can return the original command's terminal state with HTTP 200.
        if (["rejected", "failed", "canceled"].includes(result.state)) {
          showStatus(mode === "steer" ? "This message didn’t reach the reply." : "This queued message wasn’t sent.", "warning", 5500);
          return false;
        }
        if (result.state === "queued") showStatus("Message queued.", "success", 2500, { presentation: "confirmation" });
        return true;
      } catch (error) {
        if (error instanceof ControllerApiError && error.status < 500 && error.status !== 408) {
          if (sendIntentAttemptRef.current?.key === attemptKey) {
            sendIntentAttemptRef.current = null;
          }
          showStatus(describeSendIntentError(error.code, error.message), "warning", 5500);
          return false;
        }
        // The controller may have saved it. An unchanged retry keeps its clientSendId.
        showStatus("Couldn’t confirm delivery. Check the chat and queue before sending again.", "warning", 7000);
        return false;
      }
    },
    [activeConversationEntry?.controllerId, currentUserId, refreshServerSendQueue, showStatus],
  );

  const requestRuntimeRecovery = useCallback(({ hostedMachine }: { hostedMachine: boolean }) => {
    if (!runtimeControllerEnabled || (!hostedMachine && !currentRuntime?.isLikelyLocal)) {
      return;
    }
    const now = Date.now();
    if (runtimeRecoveryInFlightRef.current) {
      return;
    }
    if (now < runtimeRecoveryCooldownUntilRef.current) {
      return;
    }
    runtimeRecoveryCooldownUntilRef.current = now + 20_000;
    let settle!: (id: string | null) => void;
    const requested = new Promise<string | null>(resolve => { settle = resolve; });
    runtimeRecoveryInFlightRef.current = (async () => {
      try {
        if (currentRuntime?.isLikelyLocal) {
          settle(null);
          return await ensureDesktopRuntime();
        }
        return await ensureHostedRuntime({ onStartSettled: settle });
      } catch {
        return false;
      } finally {
        // A skipped or unnamed start gives dispatch no machine to reuse.
        settle(null);
        runtimeRecoveryInFlightRef.current = null;
      }
    })();
    return requested;
  }, [currentRuntime?.isLikelyLocal, ensureDesktopRuntime, ensureHostedRuntime]);

  // Manual Send and Auto use the same enabled roster and invalidate a
  // pending choice when the chat, account, agent identities or roles change.
  const roster = useMemo(() => agentHandles.map(handle => {
    const profile = agentByHandle.get(handle);
    return {
      handle, id: profile?.id, displayName: profile?.displayName, description: profile?.description,
      bio: profile?.bio, runtimeId: profile?.runtimeId,
      isDefault: assistantEnabled && handle === getDefaultAssistantHandle(),
    };
  }), [agentByHandle, agentHandles, assistantEnabled]);
  const continuousScope = JSON.stringify([composerDraftKey, activeConversationEntry?.unavailableControllerId,
    roster, defaultAiCredential?.id, conversationHumanPeerContext.hasHumanPeer]);
  // Use the loaded transcript. The conversation list can be empty after a reload.
  const usual = useMemo(() => agentHandles.length > 1
    ? usualChatAgent(recentMessages, currentUserId, agentHandles) : null,
  [agentHandles, currentUserId, recentMessages]);
  // A receipt for an earlier part of the same draft can change the counts.
  // Keep the general recipient stable until the draft clears or the roster changes.
  const draftPreference = useRef<{ scope: string; handle: string | null } | null>(null);
  const preferred = inputValue && draftPreference.current?.scope === continuousScope
    ? draftPreference.current.handle : usual;
  useLayoutEffect(() => {
    draftPreference.current = inputValue ? { scope: continuousScope, handle: preferred } : null;
  }, [continuousScope, inputValue, preferred]);
  const composerAgents = useMemo(() => preferred
    ? roster.map(agent => ({ ...agent, isDefault: agent.handle === preferred }))
    : roster, [preferred, roster]);
  const routeManualMessage = useCallback(async (text: string, handles: readonly string[]) => {
    if (currentContinuousScope.current !== continuousScope || handles.length !== composerAgents.length ||
        !composerAgents.every(agent => handles.includes(agent.handle))) return null;
    const credentialId = credentialsReady && !outOfCredits && !composerAgents.some(a => targetsRunOnTurnEngines([a.handle]))
      ? defaultAiCredential?.id ?? null : null;
    const handle = await chooseManualRecipient(text, composerAgents, activeProjectId, credentialId,
      controllerClient.completions.requestComposerDecision);
    return currentContinuousScope.current === continuousScope ? handle : null;
  }, [activeProjectId, composerAgents, continuousScope, credentialsReady, defaultAiCredential?.id,
    outOfCredits, targetsRunOnTurnEngines]);

  const browserPrivacy = !isPrivateChat || !conversationHumanPeerContext.resolved || conversationHumanPeerContext.hasHumanPeer
    ? "group" : personalBrowser.status?.sharing ? "sharing" : "private";
  const { submissionPending, followUpJobId, pendingUserMessage, sendingMessage, sendingIntent, submitMessage } = useChatSubmitFlow({
    routeManualMessage,
    composerArtifact,
    composerAwareness,
    browserPrivacy,
    composerBrowserTransport: composerArtifact?.kind === "browser" ? browserTransport : null,
    reviewDraft: activeConversation?.reviewDraft,
    reviewerHandle: reviewTarget?.handle !== handoff?.handle ? reviewTarget?.handle : undefined,
    supportsReview,
    activeConversationEntry,
    activeConversationId,
    activeConversationMessages: Array.isArray(activeConversation?.messages) ? activeConversation.messages : [],
    activeOrgId,
    activeProjectId,
    appendMessages,
    broadcastTyping,
    browserSessionOpen,
    clearComposerAfterQueue,
    clearComposerIfUnchanged,
    recoverDraft,
    clearPendingBrowserLaunchMode,
    createConversation,
    createOrgInvitation: createControllerOrgInvitationStrict,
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
    humanPeerContext: conversationHumanPeerContext,
    imageFiles: imageAttachments.map((attachment) => attachment.file),
    isAssistantTyping,
    draftMayBeForTeammates: deferAiGatesForAmbientParticipation,
    inputEditorState,
    inputValue,
    interruptConversationRuns: interruptControllerConversationRuns,
    invitePrompt,
    leaveOpenedMessage,
    listConversationParticipants: listControllerConversationParticipants,
    localTypingStateRef,
    onMaybeAutoTitleConversation,
    onPreparedEmailInvite: handlePreparedEmailInvite,
    onRecordMessage,
    resolveGroupParticipationBeforeSubmit: onResolveGroupParticipationBeforeSubmit,
    openInvitePrompt,
    openPanelTab,
    outOfCredits,
    pendingBrowserLaunchMode,
    pendingTypingBroadcastRef,
    performSubmit,
    personalBrowserActive:
      browserTransport === "personal" &&
      browserComposerShown,
    personalBrowserAi,
    personalBrowserAgentControlEnabled: personalBrowser.status?.agentControlEnabled ?? false,
    personalBrowserAgentError: personalBrowser.agentError,
    personalBrowserAgentPhase: personalBrowser.agentPhase,
    personalBrowserAgentSurfaceReady: personalBrowser.status?.state === "ready",
    personalBrowserRetryAgentControl: personalBrowser.retryAgentControl,
    personalBrowserRuntimeOverride: personalBrowser.runtimeOverride,
    personalBrowserSetAgentControlEnabled: personalBrowser.setAgentControlEnabled,
    preferredBrowserPage,
    preferredRuntimeId,
    revealAiGatesForCurrentDraft,
    requestRuntimeRecovery,
    resolvePromptAgentTargets,
    runtimeControllerEnabled,
    runtimeReady,
    scrollToBottom,
    sendingAttachment,
    sharedBrowserActive:
      browserTransport === "shared" && browserComposerShown,
    sharedBrowserBindingPage,
    resolveSharedBrowserTab: resolveChatBrowserTab,
    sharedBrowserRuntimeId: resolvedBrowserRuntimeId,
    showCredentialsGate: showChatCredentialsGate,
    showStatus,
    shouldAutoScrollRef,
    skillSetupConversation,
    submitSendIntent,
    attachmentRefusal: refusalOfAttachments,
    targetsOverlapActiveRuns,
    targetsRunOnTurnEngines,
    targetsWaitForBusyAgents,
  });
  submitMessageRef.current = submitMessage;
  const goalBar = useGoalBarCommands({
    conversationId: activeConversationId, submissionPending, submitMessage: invokeSubmitMessage,
  });
  // Keep the local measurement across a permission refresh. Dictation replaces
  // the current draft from a snapshot, so wait for its final transcript too.
  const canAppendDraft = ordinaryDraft && !sendingAttachment && !submissionPending &&
    !voiceInputStarting && !voiceInputListening && !voiceInputTranscribing && !voiceHoldActive;
  const measurementDraft = Boolean(surfaceScope) && canAppendDraft;
  const canMeasure = measurementDraft && spaceWritable;
  // A brand new draft may not have a conversation ID yet. Bind the file
  // picker to the draft, and only offer it for a normal hosted chat.
  const fileDraft = currentUserId && activeProjectId && canAppendDraft && !activeConversation?.reviewDraft;
  const fileOrigin = fileDraft && spaceWritable && filesVersioningMode === "stateless" ? filesVersioningOriginId : null;
  useEffect(() => {
    if (fileScope && fileScope.draft !== composerDraftKey) setFileScope(null);
  }, [fileScope, composerDraftKey]);
  useEffect(() => {
    if (measureScope && (measureScope !== surfaceScope || !measurementDraft)) setMeasureScope(null);
  }, [measureScope, surfaceScope, measurementDraft]);
  // Dispatch is scoped to the current chat, including a chat that acquired
  // its first ID during submission. The attachment tray owns upload feedback.
  // A turn that only the typing row still counts says nothing of this message:
  // its line stays, and the send shows under it.
  const showingSend = (sendingMessage || isAssistantDispatching) && !isAssistantTyping &&
    !typingRowRuns.some((run) => activeConversationRuns.includes(run));
  const uploadingImages = imageAttachments.some((attachment) => attachment.sending);
  const sendingFirstMessage = showingSend && !messageTargetActive && messages.length === 0 &&
    !activeConversationEntry?.hasRemoteMessages;

  const outgoingMessage = useMemo(() =>
    messageTargetActive || jobThread || messageFilter.active ? null
      : pendingUserMessageForTranscript(pendingUserMessage, messages, combinedChatSendQueue),
  [messageTargetActive, jobThread, messageFilter.active, pendingUserMessage, messages, combinedChatSendQueue]);
  // Only the rendered rows are filtered. Grouping, safety checks, replies,
  // full transcript copy and the metadata sent with a turn use the whole chat.
  const filterTarget = messageFilter.active?.target;
  const visibleTranscriptMessages = useMemo(() => {
    const rows = filterTarget
      ? filterArtifactConversation(transcriptMessages, filterTarget, choiceQuestionHost.states) : transcriptMessages;
    const visible = startupAlerts.hidden.size ? rows.filter((row) => !startupAlerts.hidden.has(row.id)) : rows;
    return outgoingMessage ? [...visible, outgoingMessage] : visible;
  }, [transcriptMessages, filterTarget, choiceQuestionHost.states, startupAlerts.hidden, outgoingMessage]);

  // The page Take over and Let Octo continue act on: the tab the chat's view
  // shows, else the chat's own tab. Never another chat's page in front, nor
  // the browser's first tab when it names none in front.
  const browserHandoffPage = sharedBrowserChrome
    ? chatBrowserHandoffPage({ pages: sharedBrowserChrome.pages, chatPageIds: chatViewPageIds, chatTab: chatBrowserTab.tab })
    : null;
  const browserHumanInputRunIds = useMemo(() => sharedBrowserConversationRunIds(Object.values(runs ?? {}), {
    projectId: activeProjectId ?? null,
    conversationId: activeConversationEntry?.controllerId ?? null,
    runtimeId: resolvedBrowserRuntimeId,
    pageId: browserHandoffPage?.id ?? null,
  }), [runs, activeProjectId, activeConversationEntry?.controllerId, resolvedBrowserRuntimeId, browserHandoffPage?.id]);
  // The runs a person's Stop ended, as the chat's rows show them: a pause one
  // of them asked for is over, and Continue under its row is the way on.
  // The chat's latest messages hold it, whichever part of the chat is shown.
  const browserHumanInputStoppedRunIds = useMemo(() => runIdsEndedByStop(recentMessages), [recentMessages]);
  // The sites of the cards the person pressed in this chat: their OK for
  // each one in the chat's later browser turns. Only a press that went out
  // counts.
  const activeConversationMessageList = activeConversation?.messages;
  const pressedCardSites = useMemo(() => {
    void promptSendFailures;
    return pressedBrowserCardSites(
      Array.isArray(activeConversationMessageList) ? activeConversationMessageList : [],
      currentUserId,
    );
  }, [activeConversationMessageList, currentUserId, promptSendFailures]);
  const browserHandoff = useChatBrowserHandoff({
    userId: currentUserId,
    projectId: activeProjectId ?? null,
    conversationId: activeConversationId,
    transport: browserTransport,
    open: browserSessionOpen,
    canWrite: canWriteProject,
    runtimeId: resolvedBrowserRuntimeId,
    page: browserHandoffPage,
    runs: activeConversationRuns,
    browserCardSites: pressedCardSites,
    personal: personalBrowser,
    agentHandle: typingAgentHandle,
    onSubmit,
    keepAgentTab: keepSharedBrowserPage,
  });
  // Octo opens the browser in the desktop app, or Instafy's browser on the
  // conversation's own machine in a covered space, by itself for its
  // request_browser cards (useChatBrowserRequest and browserAutoStartPlan say
  // when); any other hosted browser waits for a press. These are what that
  // decision reads, together with sharedBrowserPresence above.
  // Turns in the browser on this device run on this device's runtime, which
  // Instafy AI does not reach.
  // A browser card continues with the agent that asked, even if the draft
  // currently mentions another agent.
  const cardAi = deviceAiFor([typingAgentHandle]);
  const personalTurnsAllowed = cardAi?.kind === "personal" ||
    (cardAi?.kind === "unknown" && (agentDefaultAi.hasDefaultCredential || !agentDefaultAi.managedAi?.enabled));
  const browserRunActive = useMemo(() => {
    const now = Date.now();
    return Object.values(runs ?? {}).some((run) =>
      (!run.projectId || run.projectId === (activeProjectId ?? null)) &&
      isRunActivelyProgressing(run, now) &&
      (run.metadata?.browserTransport === "shared" || run.metadata?.browserTransport === "desktop-personal"));
  }, [activeProjectId, runs]);
  // A press that opens Instafy's browser while the space's machine is not
  // running starts it through the generic hosted ensure.
  const pickWithoutBrowser = pickedMachineWithoutBrowser(runtimeStatuses ?? []);
  const ensureSpaceMachineForBrowser = useCallback(
    (): Promise<boolean> => ensureHostedRuntime({ insteadOf: pickWithoutBrowser }),
    [ensureHostedRuntime, pickWithoutBrowser],
  );
  const activeConversationRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of activeConversationRuns) {
      ids.add(run.id);
      const jobId = run.metadata?.jobId;
      if (typeof jobId === "string" && jobId) ids.add(jobId);
    }
    return ids;
  }, [activeConversationRuns]);
  // Only a draft holds a card: in a narrow pane, or with side-by-side view
  // off, the browser takes the view by itself as a press does.
  const browserAutoStartBlocked = browserAutoStartHeldByDraft({ draft: inputValue });
  const browserHeldByOther = browserAutoStartHeldByOther({
    browserRunActive,
    remoteController: sharedBrowserPresence?.remoteController === true,
    humanInputRequest: Boolean(personalBrowser.status?.humanInputRequest),
    pendingHandoff: personalBrowser.pendingHandoff !== null,
  });
  const personalOwnAi = cardAi?.kind === "personal";
  const runtimeStatusKey = (runtimeStatuses ?? [])
    .map((entry) => `${entry.runtimeId}:${entry.status}:${entry.displayName ?? ""}:${entry.origin?.originId ?? ""}:${entry.sharedBrowserHost?.mode ?? ""}`)
    .join("|");
  const browserAutoStartAllowed = !jobThread && canWriteProject;
  // Instafy's browser on this conversation's own machine, in a space the
  // controller covers: Studio reads it to decide whether it may open it by
  // itself, and reads it again while a card waits on it.
  const conversationBrowserHostRuntimeId = conversationBrowserHostId({
    sharedBrowserHostPolicy: sharedBrowserHostPolicy ?? null,
    conversationRuntimeId: effectiveRuntimeId ?? null,
    runtimes: runtimeStatuses ?? null,
  });
  const [browserAutoWaiting, setBrowserAutoWaiting] = useState(false);
  // A press asks the open browser view to attach to its machine again by
  // bumping this, and the view reports the error it shows so the card can say
  // why it did not open instead of waiting out its deadline.
  const [sharedBrowserAttachRequestToken, setSharedBrowserAttachRequestToken] = useState(0);
  const [sharedBrowserViewError, setSharedBrowserViewError] = useState<SharedBrowserViewError | null>(null);
  const handleSharedBrowserConnectionErrorChange = useCallback((message: string | null) => {
    setSharedBrowserViewError((current) => {
      if (!message) return null;
      return current?.message === message ? current : { message, atMs: Date.now() };
    });
  }, []);
  const requestSharedBrowserReattach = useCallback(() => {
    setSharedBrowserAttachRequestToken((current) => current + 1);
  }, []);
  // An open Studio made by itself never starts the space's machine; that
  // lasts until the browser closes or the person presses a card.
  const [browserAttachOnly, setBrowserAttachOnly] = useState(false);
  useEffect(() => {
    if (!browserSessionOpen) setBrowserAttachOnly(false);
  }, [browserSessionOpen]);
  // Instafy's browser on the conversation's machine is open here but off:
  // a reading taken once it went off, and then the same ten-second reading,
  // notices an agent or another viewer starting it, and the view attaches
  // without a press (hands-free).
  const sharedBrowserViewOff =
    browserSessionOpen &&
    browserTransport === "shared" &&
    sharedBrowserViewKind === "off" &&
    conversationBrowserHostRuntimeId !== null &&
    (resolvedBrowserRuntimeId ?? conversationBrowserHostRuntimeId) === conversationBrowserHostRuntimeId;
  const sharedBrowserHost = useSharedBrowserHostSnapshot({
    projectId: activeProjectId ?? null,
    runtimeId: conversationBrowserHostRuntimeId,
    browserSessionId: sharedBrowserSurfaceSessionId,
    enabled: (browserAutoStartAllowed || sharedBrowserViewOff) && conversationBrowserHostRuntimeId !== null,
    poll: browserAutoWaiting || sharedBrowserViewOff,
    pollWhileHidden: browserCardOpening,
  });
  // Studio asks the view to attach again by itself (see autoAttachToken),
  // also once when the machine a press gave up on comes up a little later.
  const {
    autoAttachToken: sharedBrowserAutoAttachToken,
    requestAutoAttach: requestSharedBrowserAutoAttach,
  } = useSharedBrowserAutoAttach({
    open: browserSessionOpen,
    off: sharedBrowserViewOff,
    host: sharedBrowserHost,
    ...sharedBrowserLateAttachInputs({
      transport: browserTransport,
      kind: sharedBrowserViewKind,
      error: sharedBrowserViewError,
      hostRuntimeId: conversationBrowserHostRuntimeId,
    }),
  });
  const sharedBrowserHostKey = sharedBrowserHost.snapshot
    ? [
      sharedBrowserHost.snapshot.state,
      sharedBrowserHost.snapshot.generation ?? "",
      sharedBrowserHost.snapshot.startedByYou,
      sharedBrowserHost.snapshot.othersPresent,
      sharedBrowserHost.snapshot.controlledByOther,
      sharedBrowserHost.snapshot.agentRunActive,
      sharedBrowserHost.snapshot.agentRunStartedByYou,
    ].join(":")
    : "none";
  const browserAutoStart: BrowserAutoStartOptions | null = !browserAutoStartAllowed ? null : {
    currentUserId,
    chatClientSessionId,
    activeRunIds: activeConversationRunIds,
    // A draft the person is typing leaves the card to them, and the card says so.
    blocked: browserAutoStartBlocked ? { reason: BROWSER_AUTO_START_COPY.draftHeld } : null,
    heldByOther: browserHeldByOther,
    plan: (_request, transport) => browserAutoStartPlan({
      transport,
      personalAvailable: personalBrowser.available,
      personalOwnAi,
      projectId: activeProjectId ?? null,
      runtimes: runtimeStatuses ?? null,
      sharedBrowserHostPolicy: sharedBrowserHostPolicy ?? null,
      conversationRuntimeId: effectiveRuntimeId ?? null,
      host: sharedBrowserHost.snapshot,
      hostReadAtMs: sharedBrowserHost.receivedAtMs,
      nowMs: Date.now(),
    }),
    refreshHost: sharedBrowserHost.refresh,
    // The roster connects only while the Browser view is on screen.
    presence: browserVisible && browserTransport === "shared" ? sharedBrowserPresence : null,
    revision: JSON.stringify([
      browserAutoStartBlocked,
      browserHeldByOther,
      runtimeStatusKey,
      personalBrowser.available,
      personalOwnAi,
      sharedBrowserHostPolicy ?? null,
      effectiveRuntimeId ?? null,
      sharedBrowserHostKey,
      sharedBrowserHost.receivedAtMs,
      // A failed reading also decides a waiting card again, which stops
      // reading once the card is too old to open by itself.
      sharedBrowserHost.failedAtMs,
    ]),
  };
  // The person's browser turn a message Octo sent straight to the browser
  // goes on from, while Instafy's browser is open in this chat: its card's
  // turn goes on there by itself, in that turn's tab, naming the run so the
  // sites the person allowed in it keep their OK (useChatBrowserRequest).
  const resolveRoutedBrowserFollowUp = useCallback((routedJobId: string) => routedBrowserFollowUp(runRecords, {
    open: browserTransport === "shared" && browserSessionOpen,
    conversationId: activeConversationEntry?.controllerId ?? null,
    runtimeId: resolvedBrowserRuntimeId,
    userId: currentUserId,
    pages: sharedBrowserChromePages,
    takenByAnotherChat: chatBrowserTab.takenByAnotherChat,
  }, routedJobId), [
    activeConversationEntry?.controllerId,
    browserSessionOpen,
    browserTransport,
    chatBrowserTab.takenByAnotherChat,
    currentUserId,
    resolvedBrowserRuntimeId,
    runRecords,
    sharedBrowserChromePages,
  ]);
  const browserRequestState = useChatBrowserRequest({
    identity: browserRequestIdentity,
    messages,
    canWrite: canWriteProject,
    ready: browserTransportPreferenceResolved && browserSessionStateHydrated,
    transport: browserTransport,
    open: browserSessionOpen,
    busy: isAssistantTyping,
    personalAvailable: personalBrowser.available,
    browserPrivacy,
    personalTurnsAllowed,
    macComputerUse: personalBrowser.status?.macComputerUse,
    personalReady: personalBrowser.status?.state === "ready",
    // A card's turn finds a tab: the chat's own, or a blank one it gets as it
    // is sent (resolveForTurn), with the person in Chat too. A chat with no tab
    // yet has no page on screen (browserHandoffPage) until its view shows.
    sharedReady: chatBrowserCardReady({ runtimeId: resolvedBrowserRuntimeId, target: chatBrowserMessageTarget }),
    sharedRuntimeId: resolvedBrowserRuntimeId,
    sharedUnavailable: sharedBrowserCapabilitiesUnsupported,
    sharedHost: {
      runtimeId: conversationBrowserHostRuntimeId,
      refresh: sharedBrowserHost.refresh,
      reattach: requestSharedBrowserReattach,
      heldByOther: browserHeldByOther,
    },
    sharedError: browserSessionOpen && browserTransport === "shared" ? sharedBrowserViewError : null,
    sharedNotReadySinceMs: sharedBrowserHostNotReadySinceMs,
    // A card that opens by itself with this tab hidden takes the chat's tab
    // only from the tabs as read after it began (useChatBrowserRequest).
    sharedTabsReadAtMs: sharedBrowserChromeReadAtMs,
    refreshSharedTabs: refreshSharedBrowserPages,
    agentName: typingAgentDisplayName.replace(/^@/, ""),
    agentHandle: typingAgentHandle,
    activate: (transport, plan) => {
      // A turn that goes on in the browser open in this chat opens nothing,
      // and the person stays where they are.
      if (plan?.kind === "continue") return;
      if (plan?.kind === "attach") {
        // Studio opens Instafy's browser on the conversation's own machine
        // by itself: exactly that machine, and never starting it. A view that
        // is open but off or did not open attaches again by itself too. Only
        // a press switches to the Browser view: this stays in Chat, with the
        // reading line and the Browser tab's dot.
        setBrowserTransport("shared");
        setSharedBrowserActivated(true);
        setBrowserAttachOnly(true);
        resumeBrowserSession(plan.runtimeId, { show: false });
        if (browserSessionOpen) requestSharedBrowserAutoAttach();
        return;
      }
      // A press is the person's own: the browser may start the machine.
      setBrowserAttachOnly(false);
      // This request selects a session, not a new device-wide preference.
      setBrowserTransport(transport);
      if (transport === "shared") setSharedBrowserActivated(true);
      // A press opens this conversation's own machine by name, so it never
      // asks which machine (browserPressRuntime).
      const press = browserPressRuntime({
        transport,
        hostRuntimeId: conversationBrowserHostRuntimeId,
        exactRuntimeId: exactBrowserRuntimeId,
        resolvedRuntimeId: resolvedBrowserRuntimeId,
      });
      if ("resume" in press) resumeBrowserSession(press.resume);
      else openBrowserSession(press.open);
      setBrowserSubtab("browser");
    },
    // A card's turn in Instafy's browser runs in this chat's own tab: the
    // one its last browser turn used, or a blank one opened for it now. A
    // message Octo sent straight to the browser that goes on from the
    // person's own browser turn goes on in that turn's tab (`extras.tab`).
    continueTask: (transport, message, extras) => {
      if (transport === "personal") return browserHandoff.startPersonal(message, extras);
      const followUpTab = extras.tab;
      return browserHandoff.continueShared(message, extras, followUpTab ? async () => followUpTab : resolveChatBrowserTab);
    },
    followUp: resolveRoutedBrowserFollowUp,
    onError: (message) => showStatus(message, "error", 6000),
    auto: browserAutoStart,
  });
  // A hand-back goes to the building lane as an ordinary turn, which the chat
  // draws in the browser turn's row (useBrowserHandBack, routedBrowserFold.ts).
  const sendBrowserHandBack = browserHandBackSender({
    submit: onSubmit,
    conversationId: activeConversationId,
    agentHandle: typingAgentHandle,
  });
  // Try again on a turn a press of Let Octo continue started presses it
  // again, in this chat's browser; on a card's turn it sends the card's task
  // again; on a hand-back's turn it sends the hand-back again.
  browserRequestRetryRef.current = async (promptMessage, retryMetadata) => {
    const handBack = browserHandBackRetry(promptMessage, retryMetadata);
    if (handBack) {
      return sendBrowserHandBack(handBack.message, handBack.extras);
    }
    if (!isLetOctoContinuePrompt(promptMessage)) {
      return browserRequestState.retryContinuation(promptMessage, retryMetadata);
    }
    try {
      if (await browserHandoff.retryContinue(BROWSER_HUMAN_INPUT_CONTINUE_PROMPT, retryMetadata)) return true;
      showStatus("Open the browser to try again.", "warning", 4000);
    } catch (error) {
      showStatus(error instanceof Error && error.message ? error.message : "Unable to continue.", "error", 6000);
    }
    return false;
  };
  // Once a browser turn that continued Octo's card finishes, one turn goes
  // back to the building lane with what it found (useBrowserHandBack).
  const runStatusesById = useMemo(() => {
    const statuses = new Map<string, RunStatus>();
    for (const run of Object.values(runs ?? {})) {
      statuses.set(run.id, run.status);
      const jobId = run.metadata?.jobId;
      if (typeof jobId === "string" && jobId) statuses.set(jobId, run.status);
    }
    return statuses;
  }, [runs]);
  const browserHandBack = useBrowserHandBack({
    identity: browserRequestIdentity,
    messages,
    canWrite: browserAutoStartAllowed,
    busy: isAssistantTyping,
    activeRunIds: activeConversationRunIds,
    runStatuses: runStatusesById,
    held: browserAutoStartBlocked ||
      Boolean(personalBrowser.status?.humanInputRequest) ||
      personalBrowser.pendingHandoff !== null,
    agentName: typingAgentDisplayName.replace(/^@/, ""),
    send: sendBrowserHandBack,
  });
  const { personalGuide } = browserRequestState;
  const visibleGuide = useRef<string | null>(null);
  visibleGuide.current = browserVisible && browserTransport === "personal" && personalGuide?.firstStep
    ? personalGuide.jobId : null;
  const privateEntry = browserTransport === "personal" && browserVisible &&
    personalBrowser.status?.privateEntry === true && personalBrowser.status.ownerId === personalBrowser.ownerId;
  const browserRequestAutoWaiting = browserRequestState.autoWaiting;
  useEffect(() => {
    setBrowserAutoWaiting(browserRequestAutoWaiting);
  }, [browserRequestAutoWaiting]);
  const browserCardOpeningNow = useMemo(
    () => anyBrowserCardOpening(browserRequestState.cardStates),
    [browserRequestState.cardStates],
  );
  useEffect(() => {
    setBrowserCardOpening(browserCardOpeningNow);
  }, [browserCardOpeningNow]);
  // A continuation whose dispatch failed continues no card.
  const browserRequestContinued = useMemo(() => {
    void promptSendFailures;
    return browserRequestContinuedKeys(messages);
  }, [messages, promptSendFailures]);
  const newestBrowserRequest = useMemo(() => newestBrowserRequestKey(messages), [messages]);
  // Cards for a message Octo sent straight to the browser that Studio opened
  // by itself and that still stand in for their turn (routedBrowserFold.ts),
  // and those of them that stand for the building turn it was handed to.
  const routedBrowserCards = useMemo(() => {
    void promptSendFailures;
    const fold = resolveRoutedBrowserFold(messages, isAssistantTyping);
    return { waiting: fold.waitingCardKeys, handedOver: fold.handedOverCardKeys };
  }, [isAssistantTyping, messages, promptSendFailures]);
  const routedBrowserWaiting = routedBrowserCards.waiting;
  const { cancelPendingGuide } = browserRequestState;
  const browserRequestHost = useMemo<BrowserRequestHost>(() => ({
    cancelPendingGuide,
    transport: browserTransport,
    personalAvailable: personalBrowser.available,
    browserPrivacy,
    sharedUnavailable: sharedBrowserCapabilitiesUnsupported,
    personalTurnsAllowed,
    macComputerUse: personalBrowser.status?.macComputerUse,
    cardStates: browserRequestState.cardStates,
    continuedKeys: browserRequestContinued,
    routedWaitingKeys: routedBrowserWaiting,
    routedHandedOverKeys: routedBrowserCards.handedOver,
    newestCardKey: newestBrowserRequest,
  }), [
    browserRequestContinued,
    cancelPendingGuide,
    routedBrowserCards.handedOver,
    routedBrowserWaiting,
    newestBrowserRequest,
    browserRequestState.cardStates,
    browserTransport,
    personalBrowser.available,
    personalTurnsAllowed,
    personalBrowser.status?.macComputerUse,
    browserPrivacy,
    sharedBrowserCapabilitiesUnsupported,
  ]);
  // The person closed, paused or stopped the browser here: Octo does not open
  // it again by itself in this conversation.
  const declineBrowserAutoStart = useCallback(() => {
    markBrowserAutoStartDeclined(browserRequestIdentity);
    cancelPendingGuide();
  }, [browserRequestIdentity, cancelPendingGuide]);
  const browserOpenTrackRef = useRef<{ identity: string; open: boolean } | null>(null);
  useEffect(() => {
    if (!browserSessionStateHydrated) return;
    const previous = browserOpenTrackRef.current;
    browserOpenTrackRef.current = { identity: browserRequestIdentity, open: browserSessionOpen };
    if (previous && previous.identity === browserRequestIdentity && previous.open && !browserSessionOpen) {
      declineBrowserAutoStart();
    }
  }, [browserRequestIdentity, browserSessionOpen, browserSessionStateHydrated, declineBrowserAutoStart]);
  // Nor while the person keeps its view closed: closed from the view bar with
  // this chat off screen, or before a reload.
  useEffect(() => {
    if (browserSessionStateHydrated && browserViewClosed) declineBrowserAutoStart();
  }, [browserRequestIdentity, browserSessionStateHydrated, browserViewClosed, declineBrowserAutoStart]);
  const browserRunStatusRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const controllerId = activeConversationEntry?.controllerId ?? null;
    const seen = browserRunStatusRef.current;
    for (const run of Object.values(runs ?? {})) {
      if (!controllerId || run.conversationId !== controllerId) continue;
      if (run.metadata?.browserTransport !== "shared" && run.metadata?.browserTransport !== "desktop-personal") continue;
      const previous = seen.get(run.id);
      seen.set(run.id, run.status);
      if (previous && previous !== "canceled" && run.status === "canceled") {
        declineBrowserAutoStart();
      }
    }
  }, [activeConversationEntry?.controllerId, declineBrowserAutoStart, runs]);
  const takeOverSharedBrowser = useCallback(async (options?: { agentHoldsBrowser?: boolean }) => {
    declineBrowserAutoStart();
    // The tab the person takes over is this chat's from then on, when it is
    // one the chat's view shows: its Browser view goes on showing it once
    // Octo's turn has ended. Take over pressed over a blank stage (another
    // chat's page still in front as the turn starts) leaves the chat its own
    // tab, and that page the other chat's.
    const taken = chatPageOnScreen(sharedBrowserChromePages, chatViewPageIds);
    const tookOver = await browserHandoff.takeOverShared(options);
    if (tookOver && taken) chooseChatBrowserTab(taken.id);
    return tookOver;
  }, [browserHandoff, chatViewPageIds, chooseChatBrowserTab, declineBrowserAutoStart, sharedBrowserChromePages]);

  const handleStashDraft = useCallback(async (): Promise<boolean> => {
    if (blockedArtifact) {
      showStatus(blockedArtifact, "warning");
      return false;
    }
    if (guardedReview(activeConversation?.reviewDraft)) {
      showStatus("Clear the message options before stashing this draft.", "warning", 4500);
      return false;
    }
    if (!ensureProjectWriteAccess()) {
      return false;
    }
    if (imageAttachments.length > 0) {
      showStatus(
        "Stash currently supports text only. Remove image attachments first.",
        "warning",
        4500,
      );
      focusInput();
      return false;
    }
    const conversationId = activeConversationEntry?.controllerId ?? null;
    if (!conversationId || !activeConversationId) {
      showStatus(
        "Send the first message normally before stashing drafts in this conversation.",
        "warning",
        4500,
      );
      return false;
    }
    const text = latestInputValueRef.current ?? "";
    if (!text.trim()) {
      showStatus("Write something before stashing this draft.", "warning", 3000);
      focusInput();
      return false;
    }

    keepComposerTabOpen();
    const restoredEnvelope = restoredMessageStash
      ? normalizeChatMessageStashEnvelope(restoredMessageStash.composerEnvelope)
      : null;
    const pendingReplyContext = pendingReplyContextRef.current;
    const reply = shouldAttachPendingReplyContext(pendingReplyContext, text) ? { replyContext: pendingReplyContext } : null;
    const workspaceMetadata = workspaceArtifactMetadata(composerArtifact, composerAwareness);
    const metadata = restoredEnvelope ? restoredEnvelope.metadata
      : workspaceMetadata ? { ...reply, ...workspaceMetadata } : reply;
    const targetAgentHandles = restoredEnvelope?.targetAgentHandles ??
      resolvePromptAgentTargets(text, {
        useSticky: true,
        updateSticky: false,
      }).targetHandles;
    const browserPageTarget = restoredEnvelope ? restoredEnvelope.browserPageTarget
      : preferredBrowserPage && !workspaceMetadata && composerArtifact?.kind !== "none"
        ? toBrowserSessionPageTarget(preferredBrowserPage) : null;
    const browserLaunchMode = restoredEnvelope ? restoredEnvelope.browserLaunchMode : pendingBrowserLaunchMode;
    const runtimeOverride = restoredEnvelope ? restoredEnvelope.runtimeOverride :
      (browserComposerActive && browserTransport === "personal" && personalBrowser.runtimeOverride?.runtimeId
        ? personalBrowser.runtimeOverride
        : browserTransport === "shared" && browserComposerActive && resolvedBrowserRuntimeId
          ? {
              runtimeId: resolvedBrowserRuntimeId,
              runtimeDisplayName: null,
              preferRuntime: true,
            }
          : null);

    if (continuousRef.current?.beforeManualSubmit(false) === false) return false;
    const scope = currentContinuousScope.current;
    const editorState = latestInputEditorStateRef.current;
    try {
      const stash = await createServerMessageStash({
        text,
        editorState,
        composerEnvelope: {
          targetAgentHandles,
          browserPageTarget,
          browserLaunchMode,
          metadata: draftArtifactContext(metadata).metadata,
          runtimeOverride,
        },
      });
      if (!stash) {
        showStatus("Unable to stash this draft right now.", "warning", 4000);
        return false;
      }
      // A slow private save must not erase a later edit or another chat's draft.
      if (currentContinuousScope.current !== scope || latestInputValueRef.current !== text ||
          latestInputEditorStateRef.current !== editorState) return true;
      latestInputValueRef.current = "";
      latestInputEditorStateRef.current = null;
      onInputChange(activeConversationId, "", null);
      clearInputEditor?.();
      pendingReplyContextRef.current = null;
      setPendingBrowserLaunchMode(null);
      setRestoredMessageStash(null);
      showStatus("Draft stashed privately.", "success", 2500);
      focusInput();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to stash this draft.";
      showStatus(message, "error", 4500);
      return false;
    }
  }, [
    activeConversationEntry?.controllerId,
    activeConversationId,
    activeConversation?.reviewDraft,
    blockedArtifact,
    browserComposerActive,
    composerArtifact,
    composerAwareness,
    browserTransport,
    clearInputEditor,
    createServerMessageStash,
    ensureProjectWriteAccess,
    focusInput,
    imageAttachments.length,
    keepComposerTabOpen,
    onInputChange,
    pendingBrowserLaunchMode,
    pendingReplyContextRef,
    personalBrowser.runtimeOverride,
    preferredBrowserPage,
    resolvePromptAgentTargets,
    resolvedBrowserRuntimeId,
    restoredMessageStash,
    setPendingBrowserLaunchMode,
    showStatus,
  ]);

  const handleRestoreMessageStash = useCallback(
    (stash: ControllerMessageStash) => {
      const restoreBlock = resolveMessageStashRestoreBlock({
        composerText: latestInputValueRef.current ?? "",
        attachmentCount: imageAttachments.length,
      });
      if (restoreBlock === "attachments") {
        showStatus(
          "Remove image attachments before restoring a stashed draft.",
          "warning",
          4000,
        );
        return;
      }
      if (restoreBlock === "composer_text") {
        showStatus(
          "Stash or clear the current draft before restoring another one.",
          "warning",
          4500,
        );
        focusInput();
        return;
      }
      if (!activeConversationId) {
        return;
      }
      const envelope = normalizeChatMessageStashEnvelope(stash.composerEnvelope);
      const editorState =
        typeof stash.editorState === "string"
          ? stash.editorState
          : stash.editorState
            ? JSON.stringify(stash.editorState)
            : null;
      latestInputValueRef.current = stash.text;
      latestInputEditorStateRef.current = editorState;
      onInputChange(activeConversationId, stash.text, editorState);
      setPendingBrowserLaunchMode(envelope.browserLaunchMode);
      if (draftArtifactContext(envelope.metadata).label) {
        clearMapFeature();
        clearModelPart();
      }
      setRestoredMessageStash(stash);
      // Focusing the still-empty Lexical editor here emits a clear before
      // the restored text arrives and detaches the draft's targeting.
      chatInputRef.current?.focusAfterValueSync();
      showStatus("Draft restored. It stays stashed until you send or delete it.", "info", 3500);
    },
    [
      activeConversationId,
      clearMapFeature,
      clearModelPart,
      focusInput,
      imageAttachments.length,
      onInputChange,
      setPendingBrowserLaunchMode,
      showStatus,
    ],
  );

  const handleDeleteMessageStash = useCallback(
    async (stashId: string) => {
      try {
        const removed = await removeServerMessageStash(stashId);
        if (!removed) {
          showStatus("Unable to delete this stashed draft.", "warning", 3500);
          return;
        }
        setRestoredMessageStash((current) => current?.id === stashId ? null : current);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to delete this stashed draft.";
        showStatus(message, "error", 4000);
      }
    },
    [removeServerMessageStash, showStatus],
  );

  const queueInTranscript = chatVisible && !messageTargetActive && !filterId && !jobThread && !editingQueuedItem;
  const {
    chatSendQueueDisplay,
    queuePreviewItems,
    collapsedQueuedMessageSummary,
    queuedSummaryItems,
    queuedTargetHandlesByItemId,
    queueStatusLabel,
    resolveQueuedItemTargets,
    totalQueuedCount,
  } = useChatSendQueuePresentation({
    recentMessages,
    heldMessageRetry,
    activeConversationControllerId: activeConversationEntry?.controllerId ?? null,
    activeConversationRun,
    chatSendQueue: combinedChatSendQueue,
    aiMissing: credentialRequirements.requiresUserCredentials === true && !credentialRequirements.error &&
      (credentialInventoryStatus === "missing" || credentialInventoryStatus === "needs_default"),
    currentRuntime,
    hostedRuntimeEnsuring,
    isAssistantTyping,
    outOfCredits,
    resolvePromptAgentTargets,
    runtimeControllerEnabled,
    runtimeEnsureError,
    runtimeReady,
    sendingAttachment,
    waitingForPreferredRuntime,
  });

  // Mirror the roster, run state, and queue depth for surfaces outside the
  // chat surface (the participants drawer is a StudioLayout sibling, so props
  // cannot reach it). ChatPanel stays the single writer.
  const participantsSnapshotConversationId = activeConversationEntry?.controllerId ?? null;
  // Enrich each roster agent with the model, provider, and credential it draws
  // from, resolving pinned-vs-default and stale credentials the same way the
  // Runtime & AI panel does, so the drawer can show it without re-deriving.
  const participantAgents = useMemo<ParticipantAgent[]>(() => {
    const credentialsById = new Map(
      availableCredentials.map((credential) => [credential.id, credential]),
    );
    // The provider the workspace default credential routes to. A built-in
    // agent stores provider "assistant" / no model, so its effective provider
    // and model come from the default credential, not the profile.
    const defaultCredentialProviderId: AiProviderId = (() => {
      if (!defaultAiCredential || defaultAiCredential.kind === "codex_auth_json") {
        return "openai";
      }
      const metadata = defaultAiCredential.metadata as Record<string, unknown> | null | undefined;
      return normalizeAiProviderId(typeof metadata?.provider === "string" ? metadata.provider : "");
    })();
    // Static machine size ("2 vCPU · 4 GB") from a runtime option's capacity.
    const formatRuntimeCapacity = (
      resources: RuntimeMenuOption["resources"],
    ): string | null => {
      if (!resources) return null;
      const parts: string[] = [];
      const cores = resources.cpuLimitCores;
      if (typeof cores === "number" && cores > 0) {
        parts.push(`${Number.isInteger(cores) ? cores : cores.toFixed(1)} vCPU`);
      }
      const mem = resources.memoryLimitBytes;
      if (typeof mem === "number" && mem > 0) {
        const gb = mem / 1024 ** 3;
        parts.push(`${gb >= 1 ? Math.round(gb) : gb.toFixed(1)} GB`);
      }
      return parts.length > 0 ? parts.join(" · ") : null;
    };
    // Resolve the machine an agent runs in (resolveAgentTurnMachine, which
    // the agent's card goes by too). `native` = a local self-hosted machine,
    // `dedicated` = a pinned cloud box, `shared` = the default. The id is the
    // grouping key that clusters agents by machine.
    const resolveRuntime = (runtimeId: string | null, onInstafyAi: boolean): ParticipantRuntimeInfo | null => {
      const { machine: option, pinned } = resolveAgentTurnMachine(runtimeId, onInstafyAi, runtimeMenu);
      if (!option) return null;
      const kind: ParticipantRuntimeInfo["kind"] = option.isLikelyLocal
        ? "native"
        : pinned
          ? "dedicated"
          : "shared";
      return {
        id: option.id ?? "shared-runtime",
        label: option.label,
        kind,
        status: String(option.state ?? "unknown"),
        resourcesSummary: formatRuntimeCapacity(option.resources),
      };
    };
    return conversationRosterAgents.map((rosterAgent) => {
      const profile = rosterAgent.agentId
        ? availableAgents.find((candidate) => candidate.id === rosterAgent.agentId) ?? null
        : null;
      // An agent whose AI is a turn engine (docs/Local-Engine-Turns.md 11.3)
      // has no model, effort or credential here: its owner's own engine runs
      // its turns, on their computer, not on this space's machine.
      const engineAi = profile ? turnEngineAgentAiOf(profile.provider) : null;
      if (engineAi) {
        return {
          ...rosterAgent,
          agentId: rosterAgent.agentId ?? null,
          canEditProfile: true,
          providerId: engineAi.engineId,
          model: null,
          modelLabel: null,
          reasoningEffort: null,
          runtime: null,
          providerLabel: engineAi.agentAi.label,
          aiLabel: engineAi.agentAi.label,
          credentialId: null,
          credentialLabel: null,
          credentialKind: null,
          credentialState: "default" as const,
          subscriptionUsage: null,
        };
      }
      const providerRaw = (profile?.provider ?? "").trim().toLowerCase();
      const providerId: AiProviderId =
        !providerRaw || providerRaw === "assistant"
          ? defaultCredentialProviderId
          : normalizeAiProviderId(providerRaw);
      // The provider's first option is a fallback for older controllers
      // that omit the effective model on the chosen connection.
      const resolution = profile
        ? resolveRosterCredential({
            pinnedCredentialId: profile.credentialId,
            pinnedModel: normalizeAiModelId(providerId, profile.model) ?? null,
            providerDefaultModel: modelOptionsForProvider(providerId)[0]?.id ?? null,
            credentialsById,
            defaultCredential: defaultAiCredential ?? null,
            managedAi: credentialRequirements.managedAi,
          })
        : null;
      const model = resolution?.model ?? null;
      const credentialState: ParticipantCredentialState = resolution?.credentialState ?? "none";
      const credentialLabel = resolution?.labelCredential
        ? resolveCredentialLabel(resolution.labelCredential)
        : resolution?.managedLabel ?? null;
      const effectiveCredential = resolution?.credential ?? null;
      // Read `subscriptionUsage` defensively: it's a recent addition to the
      // controller payload, so tolerate its absence rather than hard-depend on
      // the field being present in the credential type.
      const subscriptionUsage = parseSubscriptionUsage(
        (effectiveCredential as { subscriptionUsage?: unknown } | null)?.subscriptionUsage,
      );
      return {
        ...rosterAgent,
        agentId: rosterAgent.agentId ?? null,
        canEditProfile: Boolean(profile),
        providerId,
        model,
        modelLabel: resolution?.modelLabel ?? null,
        personalOpenAi: credentialState === "pinned" && isPersonalOpenAiCredential(effectiveCredential),
        reasoningEffort: profile?.reasoningEffort ?? null,
        runtime: profile
          ? resolveRuntime(profile.runtimeId ?? null, agentRunsOnInstafyAi(profile, agentDefaultAi) === true)
          : null,
        providerLabel: profile ? formatProviderLabel(providerId) : null,
        credentialId: effectiveCredential?.id ?? null,
        credentialLabel,
        credentialKind: effectiveCredential?.kind ?? null,
        credentialState,
        subscriptionUsage,
      };
    });
  }, [
    agentDefaultAi,
    availableAgents,
    availableCredentials,
    conversationRosterAgents,
    credentialRequirements.managedAi,
    defaultAiCredential,
    runtimeMenu,
  ]);
  // Amber dot on the roster facepile when any agent's credential needs
  // attention, visible without opening the drawer.
  const participantAgentsHaveCredentialWarning = participantAgents.some(
    (agent) =>
      agent.credentialState === "missing" ||
      agent.credentialState === "revoked" ||
      agent.credentialState === "none",
  );
  // Editing capability handed to the drawer so its agent rows are two-way.
  // ChatPanel owns the update + refresh; the drawer just calls saveAgent.
  const participantsEditing = useMemo<ParticipantEditingContext>(
    () => ({
      credentials: availableCredentials.map((credential) => ({
        id: credential.id,
        label: resolveCredentialLabel(credential),
        kind: credential.kind,
        revoked: Boolean(credential.revokedAt),
      })),
      saveAgent: async (agentId, patch) => {
        const result = await updateMyAgent(agentId, patch);
        if (result.success) {
          // Same refresh the chip's edits use, so the drawer's displayed
          // values reflect the saved change on the next published snapshot.
          void refreshCredentials();
          void refreshAvailableAgents({ silent: true });
        }
        return result.success;
      },
      onManageAgents: openAiManager,
    }),
    [availableCredentials, openAiManager, refreshAvailableAgents, refreshCredentials],
  );
  // The conversation's assistant switch, published for the participants panel:
  // same semantics as the composer chip's toggle: enabling with no AI connected
  // routes through onboarding first, unless @octo needs none; disabling also
  // clears invited agents.
  const participantsAssistant = useMemo(() => {
    const conversationId = activeConversationId;
    if (!conversationId) return null;
    const aiSetupState =
      activeAiCredentials.length === 0
        ? "missing"
        : !defaultAiCredential && !targetsConnected([getDefaultAssistantHandle()])
          ? "needs_default"
          : "ready";
    // Enabling turns on @octo. While its own AI is a turn engine (Claude Code)
    // it replies on the person's computer, on no AI connection of theirs
    // (docs/Local-Engine-Turns.md 11.6), so there is nothing to connect first.
    const aiControlsReady =
      credentialsReady || aiSetupState === "ready" || targetsRunOnTurnEngines([getDefaultAssistantHandle()]);
    const enabled = assistantEnabled || extraAgentHandles.length > 0;
    return {
      enabled,
      hint: aiControlsReady
        ? null
        : aiSetupState === "needs_default"
          ? "Pick a default AI to resume replies."
          : "Connect AI first.",
      onToggle: (nextEnabled: boolean) => {
        if (nextEnabled) {
          if (enabled) return;
          if (!aiControlsReady) {
            openAiOnboarding();
            return;
          }
          onAssistantEnabledChange(conversationId, true);
          return;
        }
        if (!enabled) return;
        for (const handle of extraAgentHandles) {
          onRemoveAgentHandle(conversationId, handle);
        }
        onAssistantEnabledChange(conversationId, false);
      },
    };
  }, [
    activeAiCredentials.length,
    activeConversationId,
    assistantEnabled,
    credentialsReady,
    defaultAiCredential,
    extraAgentHandles,
    onAssistantEnabledChange,
    onRemoveAgentHandle,
    openAiOnboarding,
    targetsConnected,
    targetsRunOnTurnEngines,
  ]);
  useEffect(() => {
    publishChatParticipants({
      conversationId: participantsSnapshotConversationId,
      humans: conversationRosterHumans,
      agents: participantAgents,
      runningAgentHandles: Array.from(activeConversationRunAgentHandles),
      totalQueuedCount,
      editing: participantsEditing,
      assistant: participantsAssistant,
    });
    return () => clearChatParticipants(participantsSnapshotConversationId);
  }, [
    activeConversationRunAgentHandles,
    conversationRosterHumans,
    participantAgents,
    participantsAssistant,
    participantsEditing,
    participantsSnapshotConversationId,
    totalQueuedCount,
  ]);

  const {
    queueEditPending,
    editingRetry,
    handleCancelQueuedEdit,
    handleEditQueuedMessage,
    handleRequeueEditedMessage,
    handleQueuedEditComposerSubmit,
    handleSendEditedMessageNow,
    handleSendQueuedMessageNow,
  } = useChatSendQueueActions({
    heldMessageRetry,
    clearAcceptedDraft,
    credentialsReady,
    outOfCredits,
    submissionPending,
    refreshCredentialRequirements,
    activeProjectId,
    activeConversationControllerId: activeConversationEntry?.controllerId ?? null,
    activeConversationId,
    chatHistoryLoading: isInitialRecentHistoryLoading,
    chatSendQueue,
    dispatchServerSendQueueEntryNow,
    editingQueuedItem,
    restoreServerSendQueueItem,
    focusInput,
    hostedRuntimeEnsuring,
    imageAttachmentCount: imageAttachments.length,
    inputEditorState,
    inputValue,
    interruptConversationRuns: interruptControllerConversationRuns,
    invitePromptOpen: Boolean(invitePrompt),
    isAssistantTyping,
    latestInputValueRef,
    onInputChange,
    queuedTargetHandlesByItemId,
    recoverDraft,
    refreshServerSendQueue,
    removeServerSendQueueEntry,
    resolvePromptAgentTargets,
    resolveQueuedItemTargets,
    runtimeReady,
    sendingAttachment,
    serverQueueHydrated,
    serverSendQueueItems,
    setChatSendQueue,
    setChatSendQueueExpanded,
    setEditingQueuedItem,
    setPendingBrowserLaunchMode,
    showStatus,
    submitMessage,
    targetsOverlapActiveRuns,
    waitingForPreferredRuntime,
  });
  queuedEditSubmitRef.current = handleQueuedEditComposerSubmit;

  const agentOptionsDisabled = Boolean(workerQuestionReply.active || editingQueuedItem || queueEditPending ||
    restoredMessageStash || projectWriteDisabled || normalizedJobThread || browserComposerActive ||
    onboardingInputLocked || composerPrimaryActionMode === "steer");
  const plainDraftDisabled = Boolean(agentOptionsDisabled || !currentUserId || !activeProjectId || !runtimeControllerEnabled ||
      activeConversation?.reviewDraft || activeConversation?.nextDraft || activeConversationEntry?.activeGoal?.status === "active" ||
      activeConversationEntry?.threadKind || activeConversationEntry?.startedByOther ||
      assistantTurnPending || sendingAttachment || imageAttachments.length || pendingReplyContextRef.current ||
      inputEditorState?.includes('"user-mention"') || skillSetupConversation || pendingBrowserLaunchMode ||
      workspaceArtifactMetadata(composerArtifact, composerAwareness));
  const continuousReceipt = useRef<{ handle: string; runId: string; jobId: string } | null>(null);
  // Use only enabled identities, never the wider mention/autocomplete catalog.
  const continuousRuns = activeConversationRuns.map(run => {
    const metadata = isRecord(run.metadata) ? run.metadata : null;
    const agent = metadata && isRecord(metadata.agent) ? metadata.agent : null;
    return {
      run, handle: extractAgentIdentityFromMetadata(metadata)?.handle,
      clientMessageId: typeof metadata?.clientMessageId === "string" ? metadata.clientMessageId : null,
      id: typeof agent?.id === "string" ? agent.id : null,
    };
  });
  const continuousTargets = composerAgents.map(profile => {
    const { handle, id } = profile;
    const matching = continuousRuns.filter(entry => entry.handle === handle);
    const current = matching[0];
    const disabledReason = matching.length > 1 || (id && current && current.id !== id)
      ? "Waiting for a single matching turn."
      : current?.run.status === "awaiting_approval" ? "Review the agent’s request first."
      : targetsRunOnTurnEngines([handle]) ? "Use a regular agent for continuous typing." : null;
    const receipt = continuousReceipt.current;
    const stop = receipt && receipt.handle === handle && receipt.runId === current?.run.id &&
      matching.length === 1 && (!id || id === current.id)
      ? async () => {
          if (continuousReceipt.current !== receipt || !ensureProjectWriteAccess()) return;
          continuousReceipt.current = null;
          const result = await cancelAgentJob(receipt.jobId, "Stopped from the composer").catch(() => null);
          if (!result?.canceledJobIds.includes(receipt.jobId))
            showStatus("Couldn't confirm the stop. Check the chat.", "warning", 4000);
        }
      : undefined;
    return {
      ...profile,
      runId: current?.run.id ?? null, queued: current?.run.status === "queued",
      clientMessageId: current?.clientMessageId,
      acknowledgedTurn: !!current?.clientMessageId && acceptedQueue.current.get(current.clientMessageId) === handle,
      backlog: queuedAgentHandles.has(handle) || (current && queuedBehind.current.get(handle)?.runId === current.run.id),
      disabledReason, stop,
      jobId: current && steeringActiveConversationRuns.includes(current.run)
        ? resolveExpectedSteerJobId(current.run, messages) : null,
    };
  });
  const { withSteering, steering: steeringQueuedMessage } = useQueuedSteering({
    userId: currentUserId ?? null,
    conversationId: activeConversationControllerId,
    items: serverSendQueueItems,
    targets: continuousTargets,
    disabled: !serverQueueHydrated || projectWriteDisabled || queueEditPending || serverQueueReordering ||
      sendingAttachment || !!workerQuestionReply.active || !!editingQueuedItem || !!normalizedJobThread,
    canWrite: ensureProjectWriteAccess,
    refresh: () => {
      void refreshServerSendQueue();
      void messageQueryClient.refetchQueries({
        queryKey: ["conversation-messages-latest", currentUserId, activeConversationControllerId], exact: true, type: "active",
      });
    },
    onApplied: (item, _handle, runId) => resolveAutoQueueEntry(item.clientMessageId, runId),
    warn: message => showStatus(message, "warning", 5000),
  });
  const manualComposerContext = Boolean(workerQuestionReply.active || queueEditPending || restoredMessageStash || normalizedJobThread ||
    activeConversation?.reviewDraft || activeConversation?.nextDraft || activeConversationEntry?.activeGoal?.status === "active" ||
    activeConversationEntry?.startedByOther || skillSetupConversation || workspaceArtifactMetadata(composerArtifact, composerAwareness) ||
    browserSessionOpen || hasHiddenBrowserSession || pendingBrowserLaunchMode || browserModeActive ||
    voiceActionActive || voiceInputListening || voiceInputStarting || voiceInputTranscribing || voiceHoldActive ||
    imageAttachments.length || invitePrompt || editingQueuedItem || shouldAttachPendingReplyContext(pendingReplyContextRef.current, inputValue));
  const continuousDisabledReason = (() => {
    if (!runtimeControllerEnabled || !activeProjectId || !currentUserId || !activeConversationEntry ||
        activeProjectId !== conversationsProjectKey || !spaceWritable || isInitialHistoryLoading ||
        activeConversationEntry.lifecycleStatus !== "active") return "Waiting for a writable chat.";
    if (activeConversationEntry.unavailableControllerId || !serverQueueHydrated) return "Waiting for the chat to sync.";
    if (!credentialsReady || !defaultAiCredential) return "Choose a personal AI connection to use continuous typing.";
    if (outOfCredits || onboardingInputLocked) return "Finish AI setup and check your credits.";
    if (!continuousTargets.length || activeConversationEntry.threadKind || activeConversationEntry.parentConversationId)
      return "Choose an agent in a top-level chat.";
    if (continuousTargets.some(t => !t.id && t.handle !== getDefaultAssistantHandle()))
      return "Waiting for agent profiles…";
    if (activeConversationControllerId) {
      if (!conversationHumanPeerContext.resolved) return "Checking chat participants…";
      if (conversationHumanPeerContext.hasHumanPeer) return "Use a chat without other people.";
    } else {
      // A new local chat has no participant directory until the first send.
      if (activeConversationEntry.hasRemoteMessages) return "Waiting for the chat to sync.";
      if (activeConversationEntry.visibility === "public") {
        if (projectMemberContextLoading || projectMembersError || orgMembersLoading || orgMembersError)
          return "Checking space members…";
        if ([...projectMembers, ...orgMembers].some(member => member.userId !== currentUserId))
          return "Use a private chat without other people.";
      }
    }
    if (manualComposerContext) return "Continuous typing is for plain text chat.";
    if (sendingAttachment || submissionPending || (totalQueuedCount && !queuedAgentHandles.size))
      return "Waiting for prior messages…";
    if ((isAssistantTyping && !activeConversationRun) ||
        continuousRuns.some(entry => !entry.handle || !agentHandles.includes(entry.handle)))
      return "Waiting for the agent to start…";
    return null;
  })();
  useLayoutEffect(() => {
    acceptedQueue.current.clear();
    queuedBehind.current.clear();
    continuousReceipt.current = null;
  }, [continuousScope]);
  const completionEligible = !!defaultAiCredential?.id && shouldRequestComposerInlineCompletion({
    projectId: activeProjectId?.trim() ?? null,
    inputValue,
    anyAgentsEnabled,
    credentialsReady,
    hasImageAttachments: imageAttachments.length > 0,
    onboardingInputLocked,
    sendingAttachment,
    inlineCompletionEnabled: tabAutocomplete && !workerQuestionReply.active && !projectWriteDisabled,
  });
  const continuous = useContinuousTyping({
    scope: continuousScope,
    manualContext: manualComposerContext,
    predict: completionEligible && !continuousDisabledReason,
    projectId: activeProjectId ?? null,
    credentialId: defaultAiCredential?.id ?? null,
    controllerId: activeConversationControllerId,
    targets: continuousTargets,
    disabledReason: continuousDisabledReason,
    value: inputValue,
    editorState: inputEditorState,
    editor: chatInputRef,
    submit: async (prefix, handle, signal) => {
      const target = continuousTargets.find(t => t.handle === handle);
      if (!ensureProjectWriteAccess() || !activeConversationId || !target || target.runId || target.disabledReason ||
          resolveChatLocalCapabilityHandle({ activeConversationMessages: messages, carriesAttachments: false,
            prompt: prefix, targetHandles: [handle] })) return false;
      let receipt: { runId: string } | null = null;
      await onSubmit(activeConversationId, prefix, {
        agentHandles: mentionableAgentHandles,
        targetAgentHandles: [handle],
        requireDispatch: true,
        expectedLaneIdle: true,
        assertDispatchCurrent: () => {
          signal.throwIfAborted();
          if (currentContinuousScope.current !== continuousScope || !ensureProjectWriteAccess()) throw new Error("Chat changed.");
        },
        // The composer retains the original draft until a receipt. Use the
        // existing deferred transcript path so a refusal adds no duplicate.
        onWaitingMessageNotSent: () => {},
        onRunAccepted: (runId, jobId) => {
          receipt = { runId };
          continuousReceipt.current = jobId ? { handle, runId, jobId } : null;
        },
      });
      if (shouldAutoScrollRef.current) scrollToBottom();
      return receipt ?? true;
    },
    followUp: async request => {
      const target = continuousTargets.find(t => t.handle === request.targetAgentHandle);
      if (!currentUserId || !target || target.runId !== request.expectedRunId || target.disabledReason ||
          !ensureProjectWriteAccess()) return "unavailable";
      const status = await sendContinuousFollowUp(request, {
        userId: currentUserId,
        jobId: target.jobId,
        refreshQueue: () => { void refreshServerSendQueue(); },
        refreshMessages: () => {
          void messageQueryClient.refetchQueries({
            queryKey: ["conversation-messages-latest", currentUserId, request.conversationId], exact: true, type: "active",
          });
        },
      });
      if (status === "accepted" && request.mode === "queue" && !request.signal.aborted) {
        continuousReceipt.current = null;
        // The controller preserves the queued message's client ID on dispatch.
        // Match that receipt, never just the handle of a newly appearing turn.
        const receipts = acceptedQueue.current;
        receipts.set(request.clientMessageId, target.handle);
        if (receipts.size > 64) receipts.delete(receipts.keys().next().value!);
        if (target.runId) queuedBehind.current.set(target.handle, { runId: target.runId, clientMessageId: request.clientMessageId });
      }
      return status;
    },
  });
  useLayoutEffect(() => {
    continuousRef.current = continuous;
    currentContinuousScope.current = continuousScope;
    return () => { currentContinuousScope.current = null; };
  });

  // Auto receives the exact insertion from the decision that checked this
  // draft. Only manual mode uses the independent editor completion endpoint.
  const prediction = continuous.prediction;
  const autoCompletion = !continuousDisabledReason && prediction?.value === inputValue
    ? prediction.remainder : null;
  const manualCompletion = composerInlineCompletion?.credentialId === defaultAiCredential?.id
    ? composerGhostSuggestion?.remainder ?? null : null;
  const visibleCompletion = completionEligible ? (continuous.control.enabled ? autoCompletion : manualCompletion) : null;

  const mobileChatDock = showTouchBottomDock && chatVisible && onOpenHome && onOpenChatNavigation ? (
    <MobileChatDock onOpenHome={onOpenHome} onOpenChatNavigation={onOpenChatNavigation}
      hasUnreadChats={Boolean(hasUnreadChats)} active={personalHome ? "home" : undefined} />
  ) : null;
  const {
    browserModalBottomInset,
    chatScrollPaddingBottom,
    composerAutoHidden,
    chatDockMode,
    composerOverlayHeight,
    handleScroll,
    nativeKeyboardOpen,
    syncComposerOverlap,
  } = useChatComposerLayoutState({
    activeConversationId,
    autoScrollPendingRef,
    browserModeActive,
    browserSessionOpen,
    chatSendQueueExpanded,
    compactBrowserViewport: showComposerNavigationButton && chatVisible,
    hasChatDock: mobileChatDock !== null,
    composerGhostSuggestionRemainder: visibleCompletion,
    composerOverlayRef,
    editingQueuedItemActive: Boolean(editingQueuedItem),
    hasMoreHistory,
    imageAttachmentCount: imageAttachments.length,
    inputValue,
    isChatInputFocused,
    isHistoryLoading,
    olderHistoryFailed: Boolean(displayedHistoryError),
    openedWindowKey: messageTargetActive ? scrollSnapshotKey : null,
    newerHistoryLoading: messageContext.loadingNewer,
    newerHistoryFailed: Boolean(messageContext.newerError),
    lastComposerScrollTopRef,
    lastScrollHeightRef,
    pinnedScrollTopRef,
    queuedSummaryItemCount: queuedSummaryItems.length,
    requestOlderMessages,
    rootRef,
    scrollContainerRef,
    sendingAttachment,
    shouldAutoScrollRef,
    totalQueuedCount,
    touchLikeInput,
    voiceHoldActive,
    voiceInputListening,
  });

  // A cleared desktop draft can shrink without changing the controls.
  // Include its new height in the pin that reveals the sent message.
  useLayoutEffect(() => {
    if (showingSend) syncComposerOverlap();
  }, [showingSend, syncComposerOverlap, transcriptTailKey]);

  const gettingStartedTopAnchoredRef = useRef(false);
  const gettingStartedTopAnchorActive =
    shouldShowGettingStarted && !gettingStartedCollapsed && (compactBrowserViewport || touchLikeInput);
  useLayoutEffect(() => {
    setAutoScrollSuspended(gettingStartedTopAnchorActive);
    const node = scrollContainerRef.current;
    if (!node) {
      gettingStartedTopAnchoredRef.current = gettingStartedTopAnchorActive;
      return;
    }

    if (gettingStartedTopAnchorActive) {
      shouldAutoScrollRef.current = false;
      node.scrollTop = 0;
      lastScrollHeightRef.current = node.scrollHeight;
      gettingStartedTopAnchoredRef.current = true;
      return;
    }

    if (!gettingStartedTopAnchoredRef.current) {
      return;
    }
    gettingStartedTopAnchoredRef.current = false;
    shouldAutoScrollRef.current = true;
    scrollToBottom({ behavior: "auto" });
  }, [
    activeConversationId,
    compactBrowserViewport,
    gettingStartedTopAnchorActive,
    gettingStartedMode,
    lastScrollHeightRef,
    scrollContainerRef,
    scrollToBottom,
    setAutoScrollSuspended,
    shouldAutoScrollRef,
  ]);

  useChatAutoScrollSync({
    followLatest: !messageTargetActive,
    aiOnboardingOpen,
    autoScrollSuspendedRef,
    autoScrollPendingRef,
    composerAutoHidden,
    composerOverlayHeight,
    composerScrollPaddingBottom: chatScrollPaddingBottom,
    credentialGateStateForBubble: presentedCredentialGateStateForBubble,
    displayedMessages: visibleTranscriptMessages,
    isAssistantTyping,
    lastScrollHeightRef,
    peerTypingLabel,
    scrollContainerRef,
    scrollToBottom,
    shouldAutoScrollRef,
  });

  const partnerPicker = useAutomaticPartner({
    draftKey: composerDraftKey, draft: inputValue, selection: composerSelection, agents: availableAgents, routes,
    disabled: plainDraftDisabled || continuous.control.enabled,
  });
  partnerPickerRef.current = partnerPicker;
  const singleRecipient = plainMessageHandles.length === 1 && composerTargetAgentHandles.length === 1 &&
    composerTargetAgentHandles[0] === plainMessageHandles[0] && !conversationHumanPeerContext.hasHumanPeer;
  // A sticky mention can name someone outside this chat. A setup command
  // has no mention and must never fall back to another agent.
  const setupAgent = !continuous.control.enabled && singleRecipient && agentHandles.includes(plainMessageHandles[0]) &&
    spaceWritable && assistantEnabled && !plainMessageOnTurnEngine && !toolSetupBlocker ? plainMessageHandles[0] : null;
  const credentialSetupHost = useMemo(() => ({
    projectId: activeProjectId, userId: currentUserId, check: installedSkills.check,
    offer: {
      agent: setupAgent, states: installedSkills.states, loading: installedSkills.loading, refresh: installedSkills.refresh,
      included: includedSkillPacks,
    },
  }), [activeProjectId, currentUserId, setupAgent, installedSkills.check, installedSkills.states,
    installedSkills.loading, installedSkills.refresh, includedSkillPacks]);
  const draftConnector = useConnectorOffer({
    draft: setupAgent ? { draftKey: composerDraftKey, text: inputValue.trim(), recipient: setupAgent } : null,
    disabled: plainDraftDisabled || !!partnerPicker?.choice || !credentialsReady || outOfCredits || submissionPending,
    checkingPeers: !!activeConversationEntry?.controllerId && !conversationHumanPeerContext.resolved,
    sheet: connectSheet, installed: installedSkills, queue: queueSkillImportTask,
    included: credentialSetupHost.offer.included,
    clearDraft: () => {
      if (activeConversationId) clearComposerIfUnchanged(activeConversationId, inputValue);
    },
    sendOnly: () => { void invokeSubmitMessage(); },
  });
  offerConnectorRef.current = draftConnector.offer;
  const agentMenu = useComposerAgentOptions(composerDraftKey, routes, activeConversation?.reviewDraft,
    agentOptionsDisabled, partnerPicker?.choice?.request.partnerHandle);
  const machineHint = agentMenu.target && partnerPicker && !partnerPicker.setup
    ? partnerMachineHint(runtimeStatuses ?? [], spaceStartOnThisComputer.available) : undefined;

  useEffect(() => {
    setOutOfCreditsAnchorTimestamp(null);
  }, [activeConversationId]);

  useEffect(() => {
    if (!showOutOfCreditsNotice) {
      setOutOfCreditsAnchorTimestamp(null);
      return;
    }
    if (outOfCreditsAnchorTimestamp !== null) {
      return;
    }
    const latestTimestamp = displayedMessages.reduce((maxTimestamp, message) => {
      return Math.max(maxTimestamp, message.timestamp);
    }, 0);
    setOutOfCreditsAnchorTimestamp(Math.max(Date.now(), latestTimestamp + 1));
  }, [displayedMessages, showOutOfCreditsNotice, outOfCreditsAnchorTimestamp]);

  const notificationNudgeObservationsRef = useRef<
    Map<string, NotificationNudgeConversationObservation>
  >(new Map());
  useEffect(() => {
    if (!activeConversationId) {
      return;
    }

    const conversationObservationKey = `${conversationsProjectKey}:${activeConversationId}`;
    const existingObservation = notificationNudgeObservationsRef.current.get(conversationObservationKey);
    const observation =
      existingObservation ?? createNotificationNudgeConversationObservation();
    const result = observeNotificationNudgeAssistantResponses({
      observation,
      messages,
      historyReady: remoteConversationHistoryResolved && !isInitialHistoryLoading && !initialHistoryError,
      assistantRoutingEnabled: anyAgentsEnabled,
    });
    notificationNudgeObservationsRef.current.set(conversationObservationKey, result.observation);

    if (!result.freshAssistantResponse || aiOnboardingOpen || credentialGateState) return;

    const native = Capacitor.isNativePlatform();
    const eligible = native
      ? recordGenuineAssistantResponseAndMaybeOfferNativeNotifications()
      : shouldOfferBrowserNotificationsNudge();
    if (eligible) {
      offerReplyNotifications(
        showStatus,
        enableMessageNotifications,
        native ? markNativeNotificationsNudgeSeen : markBrowserNotificationsNudgeSeen,
      );
    }
  }, [
    activeConversationId,
    aiOnboardingOpen,
    anyAgentsEnabled,
    conversationsProjectKey,
    credentialGateState,
    initialHistoryError,
    isInitialHistoryLoading,
    messages,
    remoteConversationHistoryResolved,
    showStatus,
  ]);

  const handleAcceptGhostSuggestion = useCallback(() => {
    if (!visibleCompletion || !chatInputRef.current?.canAcceptGhostSuggestion?.()) return;
    dismissCompletion();
    continuousRef.current?.onTyping();
    chatInputRef.current.acceptGhostSuggestion(visibleCompletion);
    shouldAutoScrollRef.current = true;
    scrollToBottom();
  }, [visibleCompletion, dismissCompletion, scrollToBottom, shouldAutoScrollRef]);

  useEffect(() => {
    const projectId = activeProjectId?.trim() ?? null;
    const credentialId = defaultAiCredential?.id;
    if (dismissedCompletion.current !== inputValue) dismissedCompletion.current = null;
    if (continuous.control.enabled || !completionEligible || !credentialId || !projectId) {
      setComposerInlineCompletion(null);
      return;
    }
    if (visibleCompletion || dismissedCompletion.current === inputValue) return;

    const normalizedInput = inputValue.replace(/\r/g, "");
    const abortController = new AbortController();
    completionRequest.current = abortController;
    setComposerInlineCompletion(null);

    const timeoutHandle = globalThis.setTimeout(() => {
      void (async () => {
        const current = () => !abortController.signal.aborted && !continuousRef.current?.control.enabled && !document.hidden &&
          latestInputValueRef.current === normalizedInput && chatInputRef.current?.canSendPrefix(normalizedInput);
        if (!current()) return;
        const result = await requestProjectEditorInlineCompletion({
          projectId,
          path: buildComposerInlineCompletionPath(activeConversationId),
          prefix: normalizedInput,
          suffix: "",
          language: "markdown",
          credentialId,
          signal: abortController.signal,
        });

        if (current() && result.success && result.completion) {
          setComposerInlineCompletion({ draftKey: composerDraftKey, credentialId, prefix: normalizedInput, text: result.completion });
        }
      })();
    }, COMPOSER_INLINE_COMPLETION_DEBOUNCE_MS);

    return () => {
      globalThis.clearTimeout(timeoutHandle);
      abortController.abort();
    };
  }, [
    activeConversationId,
    activeProjectId,
    completionEligible,
    composerDraftKey,
    continuous.control.enabled,
    defaultAiCredential?.id,
    inputValue,
    visibleCompletion,
  ]);
  onGithubImportSuccessRef.current = dismissGettingStarted;

  // Cancellation authority comes from controller job state, not a preview's
  // animation, activity timeout, command history, or lingering typing snapshot.
  const stopConversationId = activeConversationEntry?.controllerId ?? null;
  const stopConversationRuns = useMemo(
    () => Object.values(runs ?? {}).filter((run) => run.conversationId === stopConversationId),
    [runs, stopConversationId],
  );
  const stopTargets = useMemo(() => resolveChatRunStopTargets(
    stopConversationRuns,
    messages,
    { getAgentDisplayName: (handle) => agentByHandle.get(handle)?.displayName },
  ), [agentByHandle, messages, stopConversationRuns]);
  // The chat's turns someone stopped: their rows read "Stopped", from their
  // run's record or the chat's notice, whichever comes first. None of them
  // keeps Stop, as a turn or as a part of a message on its way.
  const stoppedTurns = useMemo(
    () => chatRunStopEndedIds(stopConversationRuns, messages),
    [messages, stopConversationRuns],
  );
  // Who may stop: a writer of the space, in the chat itself. Never in a job
  // thread's tab, which is not the chat.
  const canStopRuns = projectCapabilitiesResolved === true && canWriteProject === true
    && !projectAccessPending && Boolean(currentUserId) && !jobThread;
  // The newest message is between two of its parts, and the next goes on by
  // itself: Studio is opening a browser card or its turn has not started, a
  // browser turn's hand-back to the building turn is due or on its way, or
  // Instafy is trying a failed turn again. Stop stays through it.
  const stopBetweenParts = chatRunStopBetweenParts({
    browserCardOpening: browserCardOpeningNow,
    handBackDue: browserHandBack.due,
    newestRow: displayedMessages[displayedMessages.length - 1],
    routedWaitingKeys: routedBrowserWaiting,
    stopped: stoppedTurns,
  });
  const stopFollowOnTargets = useMemo(() => chatRunStopFollowOnTargets(stopTargets, messages), [messages, stopTargets]);
  const runStop = useChatRunStop({
    conversationId: stopConversationId,
    targets: stopTargets,
    between: stopBetweenParts,
    followOnTargets: stopFollowOnTargets,
    stopped: stoppedTurns,
    canStop: canStopRuns,
    viewerUserId: currentUserId,
    // Stop is in the composer, which every view of the chat keeps (Chat, its
    // Browser view, a page or a file in front): no view decides whether it
    // is offered. The Browser view keeps Escape for the browser.
    escapeStops: !browserVisible,
    escapeBlocked: Boolean(messageMenu || imageLightbox || invitePrompt || connectSheetOpen || fileScope
      || addMenuOpen || skillImportModal.isOpen || agentProfileModal),
  });
  const runStopNoticeContext = useChatRunStopContinuation({
    conversationId: stopConversationId,
    viewerUserId: currentUserId,
    humanLabelByUserId,
    canWrite: canStopRuns,
    busy: stopTargets.length > 0 || activeConversationRuns.length > 0,
    messages,
    hasNewer: messageTargetActive && messageContext.hasNewer,
    queuedSends: combinedChatSendQueue,
    submitMessage,
    // A build stopped after its browser turn finished starts again as Try
    // again sends a hand-back again.
    resendHandBack: resendBrowserRequest,
  });

  // A send from the browser's own composer that the submit flow would refuse
  // (no browser runtime yet, or no tab the chat has or can get) disables Send
  // and says why instead of "Enter sends the message." A restored stash
  // carries its own runtime and page, so it is left to the submit flow.
  const sharedBrowserSendBlocker = useMemo(
    () =>
      resolveSharedBrowserSendBlocker({
        active:
          browserTransport === "shared" &&
          browserComposerActive &&
          pendingBrowserLaunchMode !== "new_page" &&
          !restoredMessageStash,
        messageRequiresAi: inputRequiresAi && !deferAiGatesForAmbientParticipation,
        pageAvailable: chatBrowserMessageTarget?.tabAvailable === true,
        resolvedRuntimeId: resolvedBrowserRuntimeId,
        terminalRequest: parseTerminalCommandRequest(inputValue),
      }),
    [
      browserComposerActive,
      browserTransport,
      chatBrowserMessageTarget,
      deferAiGatesForAmbientParticipation,
      inputRequiresAi,
      inputValue,
      pendingBrowserLaunchMode,
      resolvedBrowserRuntimeId,
      restoredMessageStash,
    ],
  );
  const {
    composerActionIconClass,
    queueCanSendNow,
    sendButtonDisabled,
    sendButtonVariant,
    showMobileGhostSuggestionAcceptButton,
  } = resolveChatComposerAffordances({
    composerGhostSuggestionRemainder: visibleCompletion,
    credentialsReady: draftCredentialsReady,
    activeConversationControllerId: activeConversationEntry?.controllerId ?? null,
    imageAttachmentCount: imageAttachments.length,
    deferAiGatesForAmbientParticipation,
    inputRequiresAi: inputNeedsAiAccess,
    inputValue,
    onboardingInputLocked,
    outOfCredits,
    runtimeControllerEnabled,
    queueStatusLabel,
    sendingAttachment,
    sharedBrowserSendBlocked: sharedBrowserSendBlocker !== null,
    submissionPending: submissionPending && !(composerPrimaryActionMode === "steer" &&
      followUpJobId && followUpJobId === expectedActiveJobId),
    totalQueuedCount,
    voiceHoldActive,
    voiceInputListening,
    voiceInputStarting,
    voiceInputTranscribing,
  });

  // Managed AI is available and send is already unblocked (credentialsReady is
  // true), so the connect prompt's "Use Instafy AI" button just dismisses
  // the prompt and sends whatever the user already typed: the draft is still
  // in the composer (openAiOnboarding never clears it).
  const handleUseManagedAi = useCallback(() => {
    closeAiOnboarding();
    if (sendingAttachment || onboardingInputLocked) {
      return;
    }
    if (inputValue.trim().length === 0) {
      return;
    }
    void submitMessage(undefined, { allowWhileBusy: true });
  }, [closeAiOnboarding, inputValue, onboardingInputLocked, sendingAttachment, submitMessage]);

  // The gate bubble's "just chatting with teammates?" escape: turn the assistant
  // off for this conversation so plain p2p messages send with no AI connected.
  // Mirrors the OctoAgentChip disable path: clear extra agent handles too, or a
  // lingering AI handle keeps inputRequiresAi true and the gate never clears.
  const handleChatWithoutAi = useCallback(() => {
    if (!activeConversationId) {
      return;
    }
    for (const handle of extraAgentHandles) {
      onRemoveAgentHandle(activeConversationId, handle);
    }
    // Also drop any sticky mentioned agent for this conversation; otherwise it
    // keeps inputRequiresAi true and the gate would never self-dismiss. This is
    // the submit flow's own map, so emptying it also stops handleSubmit from
    // dispatching follow-ups to the stale sticky agent.
    stickyMentionedAgentByConversationRef.current.set(activeConversationId, "");
    onAssistantEnabledChange(activeConversationId, false);
  }, [
    activeConversationId,
    extraAgentHandles,
    onAssistantEnabledChange,
    onRemoveAgentHandle,
    stickyMentionedAgentByConversationRef,
  ]);

  const jobThreadMessages = useMemo((): ChatMessage[] => {
    if (!normalizedJobThread) {
      return [];
    }
    if (activeConversationId !== normalizedJobThread.conversationId) {
      return [];
    }

    const jobMessages = messages.filter((message) => extractAgentJobId(message) === normalizedJobThread.jobId);
    if (jobMessages.length === 0) {
      return [];
    }

    const visibleJobMessages = collapseLifecycleMessages(jobMessages.filter((message) => shouldDisplayJobThreadMessage(message)));
    if (visibleJobMessages.length === 0) {
      return [];
    }

    const firstJobIndex = messages.findIndex((message) => extractAgentJobId(message) === normalizedJobThread.jobId);
    if (firstJobIndex > 0) {
      for (let cursor = firstJobIndex - 1; cursor >= 0; cursor -= 1) {
        if (messages[cursor].role === "user") {
          return [messages[cursor], ...visibleJobMessages];
        }
      }
    }

    return visibleJobMessages;
  }, [activeConversationId, messages, normalizedJobThread]);
  // Which of the trace's replies name, for the viewer alone, the sign-in they
  // ran on (docs/Local-Engine-Turns.md 11.20).
  const showsSignInLineInTrace = useReplySignInLineGate(jobThreadMessages);

  // A plan job the controller ran again (a continued turn, a rate-limit
  // retry) ends with a quiet line to the run that stands for it.
  const jobThreadRerunSources = useMemo(
    () => (normalizedJobThread ? [...Object.values(runs), ...messages] : []),
    [messages, normalizedJobThread, runs],
  );
  const openJobThreadRerun = useCallback((jobId: string) => {
    if (!normalizedJobThread) return;
    requestUrlPush();
    openJobThreadTab({ conversationId: normalizedJobThread.conversationId, jobId });
  }, [normalizedJobThread, openJobThreadTab, requestUrlPush]);

  const showPositionRecovery = restoringPosition && !jobThread && !messageTargetActive && !filterId &&
    !displayedHistoryError && !remoteConversationHistoryError && !showingSend && !replyDrafts.messages.length;
  const performanceDestination = {
    projectId: activeProjectId,
    organizationId: activeOrgId,
    conversationId: normalizedJobThread?.conversationId ?? activeConversationId,
  };
  const openingChat = loadingTranscript || showPositionRecovery;
  const openingStatus = useStudioOpeningStatus(performanceDestination, conversationsProjectKey === activeProjectId && openingChat);
  const beginHistoryRetry = useStudioChatPerformance({
    ...performanceDestination,
    selectedConversationId: activeConversationId,
    messageCount: normalizedJobThread ? jobThreadMessages.length : messages.length,
    projectInitialized,
    projectAccessPending: projectAccessPending || !canReadHistory,
    conversationListResolved: remoteConversationHistoryResolved,
    initialHistoryLoading: openingChat,
    error: Boolean(initialHistoryError || remoteConversationHistoryError),
    enabled: conversationsProjectKey === activeProjectId,
  });

  const handleContinueFromJobThread = useCallback(() => {
    if (!normalizedJobThread) {
      return;
    }
    // Use the same surface/tab transition as the Chat tab. A partial URL
    // edit leaves chatView pointing at this trace and route hydration wins.
    requestUrlPush();
    const scope = conversationSurfaceScope(currentUserId, activeProjectId ?? null, normalizedJobThread.conversationId);
    updateSurfaces(scope, state => selectConversationView(state, "chat"));
    openConversationTab(normalizedJobThread.conversationId);
  }, [activeProjectId, currentUserId, normalizedJobThread, openConversationTab, requestUrlPush, updateSurfaces]);

  const [protectedViewer, setProtectedViewer] = useState(false);
  const [previewHistoryOpen, setPreviewHistoryOpen] = useState(false);
  const { notice: layoutNotice, ready: layoutReady } = useConversationLayoutSync({
    owner: conversationSurfaces, scope: surfaceScope, userId: currentUserId,
    projectId: activeProjectId ?? null, conversationId: activeConversationControllerId,
    enabled: Boolean(conversationWorkspace && !jobThread && !messageTargetActive &&
      activeProjectId && conversationsProjectKey === activeProjectId && projectInitialized &&
      !projectAccessPending && !projectAccessBlocked && !projectAccessUnavailable && projectCapabilitiesResolved &&
      remoteConversationHistoryResolved && !remoteConversationHistoryError && !isInitialHistoryLoading &&
      !initialHistoryError && activeConversation?.lifecycleStatus === "active" && !activeConversation.remoteSummaryPending),
    protectedView: Boolean(scanScope || fileScope || protectedViewer || previewHistoryOpen || mapFeature || modelPart || dirtyFilePaths || surfaces.artifactPicked || hasBrowserView ||
      browserApprovalAttention || pendingBrowserLaunchMode || workerQuestionReply.active || editingQueuedItem ||
      queueEditPending || restoredMessageStash || inputValue || imageAttachments.length || activeConversation?.draft ||
      activeConversation?.nextDraft || activeConversation?.reviewDraft),
  });

  if (normalizedJobThread) {
    const isLoadingConversation = activeConversationId !== normalizedJobThread.conversationId;
    const fallbackContent = isLoadingConversation ? "Loading run…" : "Waiting for updates…";
    const threadRows =
      jobThreadMessages.length > 0
        ? jobThreadMessages
        : [
            {
              id: `job-thread-empty:${normalizedJobThread.jobId}`,
              role: "assistant" as const,
              content: fallbackContent,
              timestamp: Date.now(),
            },
          ];

        return (
          <MultiAgentRunsContext.Provider value={multiAgentRunContext}>
          <ViewerAgentsContext.Provider value={availableAgentById}>
          <ChatScrollSnapshotBoundary identity={chatScrollMutationIdentity} messages={messages} capture={recordScrollPosition}>
          <div ref={rootRef} className="flex h-full min-h-0 flex-col overflow-hidden">
            <ChatTranscriptViewport
              ariaLabel={conversationLabel}
              onScroll={handleScroll}
              onContextMenu={handleConversationContextMenu}
              scrollContainerRef={scrollContainerRef}
              onScrollbarWidthChange={setChatScrollbarWidth}
        >
          <div ref={handleScrollContentRef}>
            <ChatColumn className="space-y-2.5">
              {threadRows.map((message, messageIndex) => {
              const normalizedCurrentUserId = typeof currentUserId === "string" ? currentUserId.trim() : "";
              const humanIdentity =
                message.role === "user" ? resolveHumanChatIdentity(message, humanLabelByUserId) : null;
              const messageMetadata =
                message.metadata && isRecord(message.metadata)
                  ? (message.metadata as Record<string, unknown>)
                  : null;
              const messageAgentIdentityFromMetadata = extractAgentIdentityFromMetadata(messageMetadata);
              const messageRunId = extractRunIdFromMetadata(messageMetadata);
              const messageAgentIdentityFromRun =
                messageRunId ? runAgentIdentityByRunId.get(messageRunId) ?? null : null;
              const messageAgentIdentity = messageAgentIdentityFromMetadata ?? messageAgentIdentityFromRun;
              const previousAssistantHandle = resolvePreviousAssistantHandle(
                threadRows,
                messageIndex,
                runAgentHandleByRunId,
              );
              const isOwnUserMessage = isCurrentUserChatMessage(
                message,
                normalizedCurrentUserId,
                chatClientSessionId,
              );
              const isLeftAligned =
                message.role === "assistant" || (message.role === "user" && !isOwnUserMessage);
              const showAssistantAvatar =
                message.role === "assistant" &&
                shouldShowAssistantAvatarForMessage(message, runAgentHandleByRunId);
              const showAssistantIdentityAvatar =
                message.role === "assistant" &&
                shouldShowAssistantIdentityForMessage(message, previousAssistantHandle, runAgentHandleByRunId);
              const trimmedContent = message.content.trim();
              const hasImageAttachments = extractChatAttachments(message).length > 0;
              const hasFileChanges = Array.isArray(message.files) && message.files.length > 0;
              const groupIdentity =
                message.role === "assistant"
                  ? `assistant:${(messageAgentIdentity?.handle ?? "").trim() || "assistant"}`
                  : isOwnUserMessage
                    ? "user:self"
                    : humanIdentity?.groupIdentity ?? "user:teammate";
              const groupKey = `${isLeftAligned ? "left" : "right"}:${groupIdentity}`;
              const previousMessage = threadRows[messageIndex - 1] ?? null;
              const previousIsOwnUserMessage = previousMessage
                ? isCurrentUserChatMessage(previousMessage, normalizedCurrentUserId, chatClientSessionId)
                : false;
              const previousHumanIdentity =
                previousMessage?.role === "user" ? resolveHumanChatIdentity(previousMessage, humanLabelByUserId) : null;
              const previousIsSameOwnUserGroup =
                message.role === "user" &&
                isOwnUserMessage &&
                previousMessage !== null &&
                previousMessage.role === "user" &&
                previousIsOwnUserMessage &&
                shouldAssistantMessagesShareVisualGroup(
                  getMessageType(previousMessage),
                  getMessageType(message),
                );
              const previousIsSameLeftHumanGroup =
                message.role === "user" &&
                !isOwnUserMessage &&
                previousMessage !== null &&
                previousMessage.role === "user" &&
                !previousIsOwnUserMessage &&
                previousHumanIdentity?.groupIdentity === humanIdentity?.groupIdentity &&
                shouldAssistantMessagesShareVisualGroup(
                  getMessageType(previousMessage),
                  getMessageType(message),
                );
              const isGroupHead = !(previousIsSameOwnUserGroup || previousIsSameLeftHumanGroup);
              let isGroupTail = true;
              const nextMessage = threadRows[messageIndex + 1] ?? null;
              if (nextMessage) {
                const nextIsOwnUserMessage = isCurrentUserChatMessage(
                  nextMessage,
                  normalizedCurrentUserId,
                  chatClientSessionId,
                );
                const nextHumanIdentity =
                  nextMessage.role === "user" ? resolveHumanChatIdentity(nextMessage, humanLabelByUserId) : null;
                const nextIsLeftAligned =
                  nextMessage.role === "assistant" || (nextMessage.role === "user" && !nextIsOwnUserMessage);
                const nextMessageMetadata =
                  nextMessage.metadata && isRecord(nextMessage.metadata)
                    ? (nextMessage.metadata as Record<string, unknown>)
                    : null;
                const nextAgentIdentityFromMetadata = extractAgentIdentityFromMetadata(nextMessageMetadata);
                const nextRunId = extractRunIdFromMetadata(nextMessageMetadata);
                const nextAgentIdentityFromRun = nextRunId ? runAgentIdentityByRunId.get(nextRunId) ?? null : null;
                const nextAgentIdentity = nextAgentIdentityFromMetadata ?? nextAgentIdentityFromRun;
                const nextGroupIdentity =
                  nextMessage.role === "assistant"
                    ? `assistant:${(nextAgentIdentity?.handle ?? "").trim() || "assistant"}`
                    : nextIsOwnUserMessage
                      ? "user:self"
                      : nextHumanIdentity?.groupIdentity ?? "user:teammate";
                const nextGroupKey = `${nextIsLeftAligned ? "left" : "right"}:${nextGroupIdentity}`;
                if (
                  nextGroupKey === groupKey &&
                  shouldAssistantMessagesShareVisualGroup(
                    getMessageType(message),
                    getMessageType(nextMessage),
                  )
                ) {
                  isGroupTail = false;
                }
              }

              const normalizedMessageType = (getMessageType(message) ?? "").trim().toLowerCase();
              const isAgentJobThreadMessage = normalizedMessageType === "agent_job_thread";
              const suppressOuterAssistantAvatar =
                message.role === "assistant" &&
                (isAgentJobThreadMessage || shouldSuppressOuterAvatarForConversationThread(message));
              const showNotch = isGroupTail && (trimmedContent.length > 0 || hasFileChanges || hasImageAttachments);
              const hasOwnUserStartBoundaryRisk =
                trimmedContent.length >= 96 ||
                trimmedContent.includes("\n") ||
                hasFileChanges ||
                hasImageAttachments;
              const showStartNotch =
                message.role === "user" &&
                isOwnUserMessage &&
                !isLeftAligned &&
                isGroupHead &&
                hasOwnUserStartBoundaryRisk;
              const bubble =
                message.role === "user" ? (
                  <UserMessageBubble
                    message={message}
                    projectId={activeProjectId}
                    runtimeId={effectiveRuntimeId ?? preferredRuntimeId ?? null}
                    align={isLeftAligned ? "left" : "right"}
                    showNotch={showNotch}
                    showStartNotch={showStartNotch}
                    onOpenImage={openImageLightbox}
                    mentionableAgentHandles={mentionableAgentHandles}
                  />
                ) : (
                  <AssistantMessageEntry
                    message={message}
                    conversationMessages={displayedMessages}
                    projectId={activeProjectId}
                    showNotch={showNotch}
                    showAgentIdentityAvatar={showAssistantIdentityAvatar}
                    defaultPlanExpanded={false}
                    onRequestActions={handleMessageActionsRequest}
                    onRequestActionsAtPoint={handleMessageActionsAtPoint}
                    conversationLocalId={activeConversationId ?? null}
                    conversationControllerId={activeConversationEntry?.controllerId ?? null}
                    mentionableAgentHandles={mentionableAgentHandles}
                    onMessageContextMenu={handleMessageContextMenu}
                    renderContext="runTrace"
                  />
                );
              const avatar =
                message.role === "assistant"
                  ? suppressOuterAssistantAvatar
                    ? ASSISTANT_AVATAR_GUTTER_PLACEHOLDER
                    : showAssistantAvatar
                      ? renderAssistantAvatar(messageMetadata, messageAgentIdentity)
                      : ASSISTANT_AVATAR_GUTTER_PLACEHOLDER
                  : null;
              const humanSpeakerIdentity =
                message.role === "user" && !isOwnUserMessage && isGroupHead && humanIdentity &&
                !promptNoticeKind(message) ? (
                  <HumanSpeakerIdentityLabel
                    projectId={activeProjectId}
                    avatarSeed={humanIdentity.avatarSeed}
                    label={humanIdentity.label}
                    timestamp={message.timestamp}
                  />
                ) : null;
              const showsAssistantHeader = message.role === "assistant" && !suppressOuterAssistantAvatar;
              // The trace shows an assistant's header only where its gutter
              // face is gone. A turn engine's reply keeps it everywhere, for
              // the line under it that says whose own engine ran the turn
              // (docs/Local-Engine-Turns.md 5.7), and so does a reply that
              // names the viewer's own sign-in it ran on (11.20); its face
              // stays in the gutter.
              const assistantHeaderEverywhere =
                showsAssistantHeader &&
                (showsTurnEngineSpeakerLine(messageMetadata) || showsSignInLineInTrace(messageMetadata));
              const assistantSpeakerIdentity = showsAssistantHeader ? (
                <AssistantSpeakerIdentityLabel
                  handle={messageAgentIdentity?.handle ?? getDefaultAssistantHandle()}
                  agentIdentity={messageAgentIdentity}
                  metadata={messageMetadata}
                  timestamp={message.timestamp}
                  avatarVisibility={assistantHeaderEverywhere ? "narrow" : "always"}
                />
              ) : null;

                return (
                  <ChatBubbleRow
                    key={message.id}
                    align={isLeftAligned ? "left" : "right"}
                    avatar={avatar}
                    speakerIdentity={assistantHeaderEverywhere ? assistantSpeakerIdentity : humanSpeakerIdentity}
                    narrowSpeakerIdentity={assistantHeaderEverywhere ? null : assistantSpeakerIdentity}
                    onContextMenu={
                      message.role === "assistant"
                        ? (event) => handleMessageContextMenu(event, message.id)
                        : undefined
                    }
                  >
                    {bubble}
                  </ChatBubbleRow>
                );
              })}
              <RunTraceRerunNotice jobId={normalizedJobThread.jobId} sources={jobThreadRerunSources} onOpen={openJobThreadRerun} />
            </ChatColumn>
          </div>
        </ChatTranscriptViewport>
        <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/75 px-3 py-2.5 text-xs text-slate-500 dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-panel-soft)] dark:text-slate-400 sm:px-4">
          <div className="min-w-0">
            <div className="font-medium text-slate-700 dark:text-slate-200">Read-only run trace</div>
            <div className="truncate">Continue in the parent conversation to send messages.</div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            radius="full"
            onPress={handleContinueFromJobThread}
          >
            Continue in chat
          </Button>
        </div>
      </div>
      </ChatScrollSnapshotBoundary>
      </ViewerAgentsContext.Provider>
      </MultiAgentRunsContext.Provider>
    );
  }

  const browserLocation = {
    checked: personalBrowser.checked,
    mode: browserTransport,
    onModeChange: handleBrowserTransportChange,
    personalAvailable: personalBrowser.available,
  };
  // Where the browser runs is a setting: each browser's Options menu has it.
  const browserLocationOptions = <BrowserLocationOptions {...browserLocation} />;

  const sitePreviewPanelId = conversationWorkspace ? "conversation-workspace-preview" : `${chatPanelId}-preview`;
  const resourceTabs: ConversationSurface[] = [
    ...(browserTabShown ? [{
      id: "browser", label: "Browser", panelId: browserPanelId, icon: <Globe className="h-3.5 w-3.5" />,
      ...browserViewTabDetails({ pageTitle: browserActivePageTitle, agentName: browserAgentActive ? browserAgentName : null }),
      attention: browserApprovalAttention ? <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800 dark:bg-amber-400/15 dark:text-amber-200" data-testid="shared-browser-approval-attention">Approve</span> : undefined,
      onClose: closeBrowserTab,
    }] : []),
    ...surfaces.files.map(file => ({
      id: file.id, label: conversationFileLabel(file, surfaces.files), title: file.path,
      panelId: conversationWorkspace ? "conversation-workspace-file" : `${chatPanelId}-file`,
      icon: modelFormat(file.path) ? <CubeScan className="h-3.5 w-3.5" /> : <Page className="h-3.5 w-3.5" />,
      dirty: dirtyFiles.has(file.path),
      onClose: () => updateSurfaces(surfaceScope, state => closeConversationFile(state, file.id, hasBrowserView)),
    })),
    ...surfaces.previews.map(preview => ({
      id: preview.id, label: previewDisplayTitle(preview), title: previewDisplayTitle(preview),
      panelId: sitePreviewPanelId, icon: <WebWindow className="h-3.5 w-3.5" />,
      ...previewTabLocation(preview.previewId, preview.title),
      // Closing the tab ends a presentation this page runs for the site (switching views does not).
      onClose: () => { endOwnPresentation(preview.previewId); updateSurfaces(surfaceScope, state => closeConversationPreview(state, preview.id, hasBrowserView)); },
    })),
  ];
  const chatSurface = (
      <div
        id={chatPanelId}
        aria-label="Chat"
        tabIndex={-1}
        role={hasResources ? "tabpanel" : undefined}
        hidden={!chatVisible}
        className={chatVisible ? "flex h-full min-h-0 flex-col" : "hidden"}
      >
      <ChatMessageContextToolbar showChatReturn={!conversationWorkspace || showComposerNavigationButton} />
      {activeProjectId && currentUserId ? (
        <LocalBrowserSharing
          key={`${activeProjectId}:${currentUserId}`}
          projectId={activeProjectId}
          userId={currentUserId}
          active={chatVisible}
        />
      ) : null}
      <ArtifactMessageFilter {...messageFilter} />
      <ChatScrollSnapshotBoundary identity={chatScrollMutationIdentity} messages={messages}
        capture={leaving => recordScrollPosition(leaving, pendingReplyJobId)}>
      <OpeningStatusRef.Provider value={openingStatus}>
      <ChatTranscriptViewport
        ariaLabel={conversationLabel}
        onSwipeBack={chatVisible && !messageMenu && !imageLightbox ? chatReturn?.onPress : undefined}
        visitKey={location.key}
        onSkipPositionRestore={showPositionRecovery ? skipPositionRestore : undefined}
        identityLayout={chatTranscriptIdentityLayout}
        onScrollbarWidthChange={setChatScrollbarWidth}
        onScroll={handleScroll}
        onContextMenu={handleConversationContextMenu}
        scrollContainerRef={scrollContainerRef}
        scrollPaddingBottom={chatScrollPaddingBottom}
        header={
      // A turn's own header names who wrote it, so nothing sticks over the
      // transcript to say it again. The roster rides above it where a chat
      // shows one.
      !conversationWorkspace || jobThread ? (
      <div className="chat-reading-inset pt-2" data-testid="chat-conversation-roster-row">
        {/* Constrain to the shared 56rem chat column so the roster's right
            edge lands on the message column, not the panel edge. */}
        <ChatColumn className="pointer-events-none flex items-center justify-end gap-2 [&>:last-child]:pointer-events-auto">
          <ConversationRoster
            agents={conversationRosterAgents}
            humans={conversationRosterHumans}
            hasCredentialWarning={participantAgentsHaveCredentialWarning}
          />
        </ChatColumn>
      </div>
      ) : undefined
        }
      >
        <OctoScrollMotionScope
          sourceRef={scrollContainerRef}
          resetKey={activeConversationId ?? "no-conversation"}
        >
          <div ref={handleScrollContentRef} className="flex min-h-full flex-col gap-2.5">
          {pinChatMessagesToBottom && !gettingStartedTopAnchorActive ? (
            <ChatHistorySpacer loadingEarlier={hasMoreHistory && isHistoryLoading && !showHistoryLoadButton &&
              !openingChat && !filterId && !displayedHistoryError && !remoteConversationHistoryError} />
          ) : null}
          {/* Sits after the bottom-anchoring spacer so it rides directly above
              the oldest rendered message. Placed before it, an underfilled
              thread reads as [button][empty void][messages] and looks like it
              is asking for a click that the visible room says is unnecessary. */}
          {showHistoryLoadButton ? (
            <div className="flex justify-center">
              <Button
                onPress={requestOlderMessages}
                isDisabled={isHistoryLoading}
                variant="outline"
                size="xs"
                radius="full"
                data-testid="chat-history-load-button"
              >
                {isHistoryLoading ? (
                  <>
                    <Spinner aria-hidden="true" data-testid="chat-history-loading" tone="slate" size="sm" />
                    Loading messages…
                  </>
                ) : (
                  "Load older messages"
                )}
              </Button>
            </div>
          ) : null}
          <ChatColumn className="space-y-2.5">
            {shouldShowGettingStarted && !sendingFirstMessage && !(gettingStartedCollapsed && gettingStartedMode === "root" && inputValue.includes("@")) ? (
              <ChatBubbleRow align="left" avatar={renderAssistantAvatar(null)} collapseAvatarOnNarrow>
                <ChatGettingStartedCard
                  key={`${activeProjectId ?? "no-project"}:${activeConversationId ?? "no-conversation"}`}
                  mode={gettingStartedMode}
                  collapsed={gettingStartedCollapsed}
                  onSelectMode={handleGettingStartedModeChange}
                  onSelectConnector={handleSelectConnector}
                  onBrowseConnectors={openConnectBrowse}
                  installedSkillNames={installedSkills.names}
                  showConnectTools={!projectWriteDisabled && !toolSetupBlocker}
                  managedAiOffer={gettingStartedManagedAiOffer}
                  spaceAiNotice={spaceAiNotice}
                  selectedAi={gettingStartedSelectedAi}
                  connectedAiLabel={gettingStartedConnectedAiLabel}
                  aiViewState={gettingStartedAiViewState}
                  canChangeAiChoice={canChangeGettingStartedAiChoice}
                  personalAiConnectionState={gettingStartedPersonalAiConnectionState}
                  desktopCodexLoginFound={
                    gettingStartedConnectModalProps.desktopCodexAuthJsonStatus?.exists === true
                  }
                  offeredEngines={connectEngineChoices?.engines}
                  onStartWithManagedAi={handleStartWithManagedAi}
                  onConnectOwnAi={handleConnectOwnAi}
                  onChangeAiChoice={handleChangeAiChoice}
                  githubRepoDraft={githubRepoDraft}
                  githubRefDraft={githubRefDraft}
                  githubImportBusy={githubImportBusy}
                  githubImportElapsedSeconds={githubImportElapsedSeconds}
                  githubImportError={githubImportError}
                  githubDeviceAuthSession={githubDeviceAuthSession}
                  githubDeviceAuthError={githubDeviceAuthError}
                  onGithubRepoDraftChange={handleGithubRepoDraftChange}
                  onGithubRefDraftChange={handleGithubRefDraftChange}
                  onBeginGithubDeviceAuth={() => void beginGithubDeviceAuth()}
                  onCancelGithubDeviceAuth={() => void cancelGithubDeviceAuthSession()}
                  onImportGithub={() => void handleImportGithub()}
                />
              </ChatBubbleRow>
            ) : null}
            {(messageTargetActive || !shouldShowGettingStarted) && !sendingFirstMessage && loadingTranscript && !initialHistoryError && !remoteConversationHistoryError ? (
              <ChatHistoryPlaceholder targeted={messageTargetActive} />
            ) : null}
            {displayedHistoryError || remoteConversationHistoryError ? (
              <div className="flex justify-center px-2 py-1" role="alert" data-testid="chat-history-error">
                <div className="flex flex-wrap items-center justify-center gap-3 text-sm text-slate-600 dark:text-slate-300">
                  <span>{displayedHistoryError ?? remoteConversationHistoryError}</span>
                  <Button
                    onPress={() => {
                      beginHistoryRetry();
                      if (displayedHistoryError) void retryInitialHistory();
                      else retryRemoteConversationHistory();
                    }}
                    variant="outline"
                    size="xs"
                    radius="full"
                    data-testid="chat-history-retry"
                  >
                    Retry
                  </Button>
                </div>
              </div>
            ) : null}
            {messageFilter.active && !visibleTranscriptMessages.length && !loadingTranscript &&
              !displayedHistoryError && !remoteConversationHistoryError && (
              <p role="status" className="px-3 py-4 text-center text-sm text-slate-500 [overflow-wrap:anywhere] dark:text-slate-400">
                {isHistoryLoading ? "Looking for related messages…" :
                  hasMoreHistory ? "No related messages in the loaded history." :
                    `No messages linked to ${messageFilter.active.label} yet.`}
              </p>
            )}
            {(() => {
              if (!openingLayout) return null;
              const rows: JSX.Element[] = [];
              const timedSyntheticRows = buildTimedSyntheticChatRows({
                outOfCredits: showOutOfCreditsNotice,
                outOfCreditsAnchorTimestamp,
                creditLimit: creditBilling.creditLimit,
                onOpenCredits: () => openPanelTab("credits", { activate: true }),
              });

              rows.push(
                <ConversationMessageRows
                  identityLayout={chatTranscriptIdentityLayout}
                  scrollSnapshotKey={anchorSnapshotKey}
                  targetedMessageId={openedRowId}
                  highlightedMessageId={highlightedMessageId}
                  key="conversation-message-rows"
                  messages={visibleTranscriptMessages}
                  draftSource={hasReplyDraft ? displayedMessages : null}
                  allConversationMessages={collapsedConversationMessages}
                  historyReady={messageTargetActive || Boolean(jobThread) || chatHistoryIn({
                    newestPage: hasResolvedRecentHistory,
                    // Older pages load by themselves while the window isn't
                    // full; the button is offered once they won't.
                    olderPageOnItsWay: hasMoreRecentHistory && !showHistoryLoadButton,
                  })}
                  timedSyntheticRows={timedSyntheticRows.length ? timedSyntheticRows : undefined}
                  currentUserId={currentUserId}
                  chatClientSessionId={chatClientSessionId}
                  projectId={activeProjectId}
                  runtimeId={effectiveRuntimeId ?? preferredRuntimeId ?? null}
                  conversationLocalId={activeConversationId ?? null}
                  conversationControllerId={activeConversationEntry?.controllerId ?? null}
                  firstPlanMessageId={firstPlanMessageId}
                  mentionableAgentHandles={mentionableAgentHandles}
                  humanLabelByUserId={humanLabelByUserId}
                  runAgentIdentityByRunId={runAgentIdentityByRunId}
                  runAgentHandleByRunId={runAgentHandleByRunId}
                  activeAssistantAvatarMotion={activeAssistantAvatarMotion}
                  renderAssistantAvatar={renderAssistantAvatar}
                  assistantAvatarPlaceholder={ASSISTANT_AVATAR_GUTTER_PLACEHOLDER}
                  onOpenImage={openImageLightbox}
                  onRequestActions={handleMessageActionsRequest}
                  onRequestActionsAtPoint={handleMessageActionsAtPoint}
                  onMessageContextMenu={handleMessageContextMenu}
                />,
              );

              return rows;
            })()}
            <ChatMessageHistoryControls
              messageTargetActive={messageTargetActive}
              loadingNewer={messageContext.loadingNewer}
              newerError={messageContext.newerError}
              canReturnToLatest={Boolean(chatScrollHistoryVisit)}
              onLoadNewer={() => void messageContext.loadNewer()}
              onReturnToLatest={returnToLatestMessages}
              hideLatest
            />
            <ChatPostTranscriptAuxiliaryRows
              jobThreadPresent={Boolean(jobThread)}
              workspaceFileStaleNotice={visibleConflict}
              workspaceFileStaleBusy={workspaceFileStaleBusy}
              workspaceFileStaleError={workspaceFileStaleError}
              onWorkspaceFileStaleMerge={() => void handleWorkspaceFileStaleMerge()}
              onWorkspaceFileStaleReload={handleWorkspaceFileStaleReload}
              onWorkspaceFileStaleDismiss={handleWorkspaceFileStaleDismiss}
              unsavedWorkNotice={unsavedWorkNotice}
              workspaceGitSyncConflictDetails={workspaceGitSyncConflictDetails}
              workspaceGitSyncConflictDetectedAt={workspaceGitSyncConflict?.detectedAt ?? null}
              credentialGateStateForBubble={presentedCredentialGateStateForBubble}
              credentialGateFor={answerNeedsAi ? "answer" : pressNeedsAi && !draftShowsAiGate ? "press" : "message"}
              aiOnboardingOpen={aiOnboardingOpen}
              credentialGateDetail={credentialGateDetail}
              credentialsBusy={credentialsBusy}
              activeAiCredentials={activeAiCredentials}
              defaultCredentialId={defaultAiCredential?.id ?? null}
              managedAi={aiOnboardingMode === "personal_only" ? null : credentialRequirements.managedAi}
              onSetDefaultCredential={(credentialId) => void handleSetDefaultCredentialFromChat(credentialId)}
              onUseManagedAi={handleUseManagedAi}
              onChatWithoutAi={handleChatWithoutAi}
              onConnectAi={handleConnectAiFromGate}
              hasTeammates={spaceHasTeammates}
              onCloseAiOnboarding={closeAiOnboarding}
              onRetryCredentials={refreshCredentialGate}
              renderAssistantAvatar={renderAssistantAvatar}
            />
            <ChatTypingRows
              composerPadding={chatScrollPaddingBottom}
              identityLayout={chatTranscriptIdentityLayout}
              peerTypingLabel={peerTypingLabel}
              sendingMessage={showingSend && !uploadingImages &&
                (typingRowOnlyTurn || !typingStatusIsRuntimeBusyNotice && typingTurnLines.length === 0)}
              keepStatusWhileSending={typingRowOnlyTurn}
              isAssistantTyping={typingRowPending}
              isAssistantTypingCoveredByJobThreadPreview={isAssistantTypingCoveredByJobThreadPreview}
              typingAgents={typingAgents}
              hasMultipleTypingAgents={hasMultipleTypingAgents}
              typingAgentHandle={typingRowAgent.handle}
              typingAgentAvatarSeed={typingRowAgent.avatarSeed}
              typingAgentId={typingRowAgent.id}
              typingIndicatorState={hasMultipleTypingAgents
                ? { phase: multiTypingStatus.phase, label: null }
                : typingRowState}
              typingStatusLabel={typingStatusLabel}
              progressNote={typingRowRun?.status === "in_progress" && !hasMultipleTypingAgents
                ? replyDrafts.progressByRun?.get(typingRowRun.id)
                : undefined}
              typingStatusAriaLabel={typingStatusAriaLabel}
              suppressAssistantStatus={
                !typingRowOnlyTurn && showOutOfCreditsNotice || workspaceStartStall.showNotice || stoppedTurnNotice !== null ||
                waitingForSavedHistory || replyDrafts.draftingRunActive || startupAlerts.suppressTyping ||
                chatBrowserApprovalAsking || (showingSend && uploadingImages && !typingRowOnlyTurn)
              }
              isThinkingLabelExpanded={isThinkingLabelExpanded}
              onToggleThinkingLabel={() => setIsThinkingLabelExpanded((current) => !current)}
              latestDisplayedMessageId={outgoingMessage?.id ?? transcriptTailKey}
              latestDisplayedMessageEndsActiveTurn={transcriptTailEndsActiveTurn}
              typingStatusWraps={typingStatusIsRuntimeBusyNotice}
              typingStatusNote={typingStatusNote}
              renderAssistantAvatar={renderAssistantAvatar}
            />
            {chatBrowserApprovalTarget && turnBrowserApproval.showFallback ? (
              <BrowserApprovalRow
                key={chatBrowserApprovalTarget.runId}
                agentDisplayName={chatBrowserApprovalAgentName}
                approval={chatBrowserApproval.approval}
                onSettled={(settled) => recordBrowserApprovalSettled(chatBrowserApprovalTarget.runId, settled)}
                frame={(row) => (
                  <ChatBubbleRow
                    align="left"
                    // An avatar only when the row above is not the same run's.
                    avatar={fallbackRowContinuesTail(
                      displayedMessages[displayedMessages.length - 1],
                      runs?.[chatBrowserApprovalTarget.runId] ??
                        activeConversationRuns.find((run) => run.id === chatBrowserApprovalTarget.runId),
                    )
                      ? ASSISTANT_AVATAR_GUTTER_PLACEHOLDER
                      : renderAssistantAvatar(chatBrowserApprovalTarget.runMetadata)}
                    testId="browser-approval-fallback"
                  >
                    {row}
                  </ChatBubbleRow>
                )}
              />
            ) : null}
            {/* At the chat's own end, never under an earlier part of it shown around a message. */}
            {openPause && !messageTargetActive ? (
              <BrowserPauseRow
                pause={openPause}
                // Instafy's browser on screen, not this device's own in its place.
                browserVisible={browserVisible && browserTransport === "shared"}
                onOpen={openBrowserForPause}
                // An avatar only when the row above is not the paused run's.
                avatar={fallbackRowContinuesTail(displayedMessages[displayedMessages.length - 1], openPauseRun)
                  ? ASSISTANT_AVATAR_GUTTER_PLACEHOLDER
                  : renderAssistantAvatar(openPauseRun?.metadata ?? null)}
              />
            ) : null}
            {stoppedTurnNotice ? <StoppedTurnRow text={stoppedTurnNotice} /> : null}
            {workspaceStartStall.showNotice ? (
              <WorkspaceStartStalledRow
                agentDisplayName={hasMultipleTypingAgents ? null : typingRowAgent.displayName}
                onRetry={workspaceStartStall.retry}
                retryPending={workspaceStartStall.retryPending}
              />
            ) : null}
            <PreviewSessionInvitations />
            {queueInTranscript && queuePreviewItems.length > 0 ? (
              <div data-testid="chat-send-queue">
                <ChatQueuePreview
                  items={queuePreviewItems.map(withSteering)}
                  expanded={chatSendQueueExpanded}
                  onToggleExpanded={toggleSendQueue}
                  triggerRef={queuePreviewRef}
                />
              </div>
            ) : null}
          </ChatColumn>
          </div>
        </OctoScrollMotionScope>
      </ChatTranscriptViewport>
      </OpeningStatusRef.Provider>
      </ChatScrollSnapshotBoundary>
      </div>
  );
  const resourceContent = <>
      {browserSessionOpen || hasHiddenBrowserSession ? (
        <div
          id={browserPanelId}
          aria-label="Browser"
          role="tabpanel"
          hidden={!browserVisible}
          className={browserVisible ? "flex h-full min-h-0 flex-col" : "hidden"}
          style={
            !splitSurfaces && browserModalBottomInset
              ? { height: `calc(100% - ${browserModalBottomInset})` }
              : undefined
          }
        >
          {browserSessionOpen ? (
            <>
              {browserTransport === "shared" && !sharedBrowserActivated ? (
                <div
                  aria-busy={!personalBrowser.checked}
                  className="flex items-center border-b border-slate-200 bg-white px-2 py-0.5 dark:border-slate-800 dark:bg-slate-950 sm:px-3"
                  data-browser-session-safe-zone="true"
                >
                  <BrowserTransportSelector {...browserLocation} compact={compactBrowserBar} />
                </div>
              ) : null}
              <PersonalBrowserSurface
                aiSetup={aiSetup}
                credentialGuide={personalGuide && activeProjectId ? {
                  url: personalGuide.url,
                  firstStep: personalGuide.firstStep,
                  form: personalGuide.requests.map(message => {
                    const entryId = personalBrowser.status?.privateEntryId;
                    const ownerId = personalBrowser.ownerId;
                    const agent = personalGuide.agent;
                    const target = entryId && ownerId && agent && personalGuide.requests.length === 1
                      ? { entryId, ownerId, agent, url: personalGuide.url } : true;
                    const Entry = getMessageType(message) === "secret_request" ? SecretRequestEntry : IntegrationRequestEntry;
                    return <Entry key={entryId ? entryId + message.id : message.id} message={message} projectId={activeProjectId} privateEntry={target}
                      details={extractMessageDetails(message.metadata)} />;
                  }),
                } : null}
                onFinishPrivateEntry={handleBackToChat}
                active={browserTransport === "personal" && browserVisible}
                agentWorking={activeConversationRuns.some((run) =>
                  run.metadata?.browserTransport === "desktop-personal" &&
                  (run.status === "in_progress" || run.status === "queued"))}
                compactChrome={compactBrowserBar}
                historyUserId={currentUserId}
                model={personalBrowser}
                sharingControls={activeProjectId && currentUserId ? (
                  <LocalBrowserTabPublisher
                    key={`${activeProjectId}:${currentUserId}`}
                    projectId={activeProjectId}
                    userId={currentUserId}
                    ownerId={personalBrowser.ownerId}
                    takeoverRequestId={personalBrowser.status?.ownerId === personalBrowser.ownerId && personalBrowser.status?.tabControlActive ? personalBrowser.status.takeoverRequestId : undefined}
                    canShare={browserTransport === "personal" && personalBrowser.status?.state === "ready" && typeof window.instafyDesktop?.browserTabShareStart === "function"}
                  />
                ) : null}
                humanInputIdentityKey={browserHandoff.identityKey}
                onContinueAfterHumanInput={(message, mode, afterSignIn) => afterSignIn
                  ? browserHandoff.continuePersonal(message, mode, {
                    display: "Sign-in detected. Continuing setup.",
                    guide: { afterSignIn },
                    assertGuideCurrent: () => {
                      if (!personalGuide || visibleGuide.current !== personalGuide.jobId || document.hidden) {
                        throw new Error("Setup changed. Return to this chat to continue.");
                      }
                    },
                  })
                  : browserHandoff.continuePersonalRun(message, mode)}
                onPauseAgentControl={declineBrowserAutoStart}
                onSendPage={canSendPages ? sendPersonalPage : undefined}
                sendPagePending={sendPagePendingViewer === "personal"}
                locationOptions={browserTransport === "personal" ? browserLocationOptions : null}
              />
              {sharedBrowserActivated ? (
                <div className={browserTransport === "shared" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
                  <LazyBrowserSessionModal
                    isOpen={browserSessionOpen}
                    onOpenChange={handleBrowserSessionOpenChange}
                    projectId={activeProjectId ?? null}
                    browserSessionId={sharedBrowserSurfaceSessionId}
                    preferRuntimeId={preferredBrowserRuntimeId}
                    resumeRuntimeId={requestedSharedBrowserRuntimeId ?? exactBrowserRuntimeId}
                    expandRequestToken={browserSessionExpandRequestToken}
                    attachRequestToken={sharedBrowserAttachRequestToken}
                    autoAttachToken={sharedBrowserAutoAttachToken}
                    onConnectionErrorChange={handleSharedBrowserConnectionErrorChange}
                    onSameSpaceLimit={browserRequestState.onSameSpaceLimit}
                    onViewStateChange={setSharedBrowserViewKind}
                    presentation="docked"
                    fillContainer
                    onBackToChat={handleBackToChat}
                    onApprovalPendingChange={chatViewApproval.onApprovalPendingChange}
                    locationOptions={browserTransport === "shared" ? browserLocationOptions : null}
                    transportActive={
                      browserTransport === "shared" && browserVisible
                    }
                    canControlBrowser={canWriteProject}
                    canClearBrowserData={canWriteProject}
                    controlOwner={sharedBrowserControlOwner}
                    currentUserId={currentUserId}
                    humanInputIdentityKey={browserHandoff.identityKey}
                    humanInputRunIds={browserHumanInputRunIds}
                    humanInputStoppedRunIds={browserHumanInputStoppedRunIds}
                    pausedPageId={openPause?.pageId ?? null}
                    onTakeOverAgent={browserHandoff.sharedJobWhileAgentHolds ? takeOverSharedBrowser : null}
                    onContinueAfterHumanInput={browserHandoff.continueSharedRun}
                    onPresenceChange={setSharedBrowserPresence}
                    sharedBrowserChrome={sharedBrowserChromeForView}
                    sharedBrowserViewerKind={sharedBrowserViewerKind}
                    sharedBrowserCapabilitiesResolved={sharedBrowserCapabilitiesResolved}
                    sharedBrowserCapabilitiesAvailable={Boolean(sharedBrowserCapabilities)}
                    sharedBrowserCapabilitiesUnsupported={sharedBrowserCapabilitiesUnsupported}
                    sharedBrowserAvailableViewerKinds={
                      sharedBrowserCapabilities?.viewerKinds
                    }
                    sharedBrowserRfbCapabilities={sharedBrowserCapabilities?.rfb ?? null}
                    sharedBrowserWebRtcCapabilities={
                      sharedBrowserCapabilities?.webrtc ?? null
                    }
                    onRuntimeIdResolved={handleSharedBrowserRuntimeResolved}
                    onStatus={showStatus}
                    ensureSpaceMachine={canWriteProject ? ensureSpaceMachineForBrowser : null}
                    openedByPerson={browserSessionOpenedInPage}
                    attachOnly={browserAttachOnly}
                    conversationRuntimeId={effectiveRuntimeId ?? null}
                    spaceBusy={spaceRunActive}
                    runApproval={browserRunApproval}
                    conversationId={activeConversationId ?? null}
                    chatPageIds={chatViewPageIds}
                    chatTabOpening={chatTabOpening}
                    anotherChatTurn={anotherChatBrowserTurn}
                    agentArrival={browserArrival}
                    spaceHasTeammates={spaceHasTeammates}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    {surfaces.files.length > 0 ? (
      <div id={conversationWorkspace ? "conversation-workspace-file" : `${chatPanelId}-file`} role="tabpanel" aria-label={selectedFile?.path ?? "File"}
        data-model-pane={(touchLikeInput && !chatVisible && selectedFile && modelFormat(selectedFile.path) === "glb") || undefined}
        hidden={!selectedFile} className={selectedFile ? "h-full min-h-0" : "hidden"} style={!splitSurfaces ? { paddingBottom: composerOverlayHeight } : undefined}>
        <ModelConversation.Provider value={selectedFile ? activeConversationControllerId : null}>
          <FilesPanel key={surfaceScope} onArtifactDetails={onArtifactDetails} onViewProtectionChange={setProtectedViewer}
            modelTabs={layoutReady && activeConversationControllerId && !previewHistoryOpen ? {
              conversationId: activeConversationControllerId, files: surfaces.files,
              dirtyFiles: excludedModels,
            } : undefined}
            conflictNotice={jobThread ? null : visibleConflict}
            onReviewConflict={chatVisible || jobThread ? undefined : reviewFileConflict}
            modelPartViewer={modelPartViewer}
            onMissingFile={onMissingFile}
            onUseVersion={canChooseVersion && selectedFile ? chooseFileVersion : undefined}
            previewOwnerId={`conversation:${surfaceScope}`} showExplorer={false} mobileView="viewer" embeddedOpenRequest={fileRequest} />
        </ModelConversation.Provider>
      </div>
    ) : null}
    {surfaces.previews.length > 0 && activeProjectId ? (
      <FileHistoryOpenContext.Provider value={setPreviewHistoryOpen}>
        <SitePreviewPanel id={sitePreviewPanelId} label={selectedPreview?.title ?? "Preview"} projectId={activeProjectId} scope={surfaceScope}
          savedScope={savedScope} onMapFeature={onMapFeature} mapStatus={mapStatus}
          spaceName={projectList.find(entry => entry.id === activeProjectId)?.name ?? null}
          previews={surfaces.previews} visiblePreviewId={visiblePreviewId} style={!splitSurfaces && !previewTabs ? { paddingBottom: composerOverlayHeight } : undefined}
          onUseVersion={canChooseVersion && selectedPreview ? choosePreviewVersion : undefined}
          onPageTitleChange={onPageTitleChange} asks={siteAskHost} />
      </FileHistoryOpenContext.Provider>
    ) : null}
  </>;

  return (
    <MultiAgentRunsContext.Provider value={multiAgentRunContext}>
    <ViewerAgentsContext.Provider value={availableAgentById}>
    <WorkerQuestionReplyContext.Provider value={normalizedJobThread ? null : workerQuestionReply.host}>
    <ChatRunStopNoticeProvider value={{
      ...runStopNoticeContext, stoppedReplies: replyDrafts.stoppedReplies, projectId: activeProjectId,
      namesSpeakers: chatTranscriptIdentityLayout === "participants",
    }}>
    <RunFailureRetryProvider value={runFailureRetryContextValue}>
    <ConversationFileContext.Provider value={openSurfaceFile}>
    <ConversationMessageContext.Provider value={openReferencedMessage}>
    <ConversationPreviewContext.Provider value={previewOpener}>
    <PreviewSessionHost projectId={activeProjectId} userId={currentUserId}
      conversationId={previewSessionsEnabled ? activeConversationEntry?.controllerId : null}
      active={chatVisible} candidates={sessionCandidates} isPrivateChat={completePrivateAudience}>
    <ChatRuntimeActivityContext.Provider value={chatRuntimeActivityValue}>
    <CredentialSetupContext.Provider value={credentialSetupHost}>
    <BrowserRequestHostContext.Provider value={browserRequestHost}>
    <TurnBrowserApprovalContext.Provider value={turnBrowserApproval.value}>
    <TurnBrowserApprovalStateContext.Provider value={chatBrowserApproval.approval}>
    <ChoiceQuestionHostContext.Provider value={choiceQuestionHost}>
    <div
      ref={rootRef}
      className="relative flex h-full min-h-0 flex-col overflow-hidden"
      data-preview-compact={previewTabs}
      data-testid="chat-panel-root"
      // Move the scroller and composer together. Measuring the extra home
      // indicator space on the composer alone lags the iOS resize by a frame.
      style={panelOwnsSafeArea ? { height: "calc(100% - max(0px, var(--instafy-safe-area-inset-bottom) - 0.5rem))" } : undefined}
    >
      {layoutNotice && (
        <div role="status" className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 border-b border-slate-200 px-3 py-1 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-300">
          {layoutNotice.kind === "choose" ? <>
            <span>Other views are saved for this chat.</span>
            <button type="button" className="py-2 font-medium underline underline-offset-2" onClick={layoutNotice.resume}>Resume views</button>
            <button type="button" className="py-2 font-medium" onClick={layoutNotice.keep}>Keep mine</button>
          </> : <>
            <span>Couldn’t sync open views.</span>
            <button type="button" className="py-2 font-medium underline underline-offset-2" onClick={layoutNotice.retry}>Retry</button>
          </>}
        </div>
      )}
      <ConversationSurfaceLayout
        showTabs={!conversationWorkspace && !showComposerNavigationButton}
        chatPanelId={chatPanelId}
        activeId={activeSurfaceId} resourceId={resourceId}
        split={splitSurfaces} wide={wideSurfaces} ratio={surfaces.ratio}
        onSelect={selectChatView}
        onSplitChange={split => updateSurfaces(surfaceScope, state => ({ ...state, split }))}
        onRatioChange={ratio => updateSurfaces(surfaceScope, state => ({ ...state, ratio }))}
        onRatioPreview={previewSurfaceRatio}
        resources={resourceTabs}
        chat={chatSurface}
        content={resourceContent}
      />

      <ChatMessageMenuOverlay
        messageMenu={messageMenu}
        selectedMessageTokenUsage={selectedMessageTokenUsage}
        selectedMessageTimestamp={selectedMessage?.timestamp ?? null}
        onClose={closeMessageMenu}
        onShowActionsView={() =>
          setMessageMenu((current) => (current ? { ...current, view: "actions" } : null))
        }
        onShowTokenUsageView={() =>
          setMessageMenu((current) => (current ? { ...current, view: "token_usage" } : null))
        }
        onCopySelectedMessage={() => void handleCopySelectedMessage()}
        onCopyConversation={() => void handleCopyConversation()}
        onCopyTokenUsage={() => void handleCopyTokenUsage()}
        selectedTextAvailable={Boolean(messageMenu?.selectedText)}
        reviewLabel={selectedReview?.label}
        onReviewChange={supportsReview && selectedReview && selectedHandoff &&
          !normalizedJobThread && !browserComposerActive && !projectWriteDisabled && !onboardingInputLocked &&
          !workerQuestionReply.active && !editingQueuedItem && !queueEditPending && !restoredMessageStash &&
          !assistantTurnPending && !messageTargetActive && !activeConversation?.nextDraft ? () => {
            if (!activeConversationId || !ensureProjectWriteAccess()) return;
            if (latestInputValueRef.current.trim() || activeConversation?.reviewDraft || pendingReplyContextRef.current || imageAttachments.length) {
              showStatus("Finish or stash your current draft first.", "warning", 3500);
              return;
            }
            if (selectedHandoff.savedLater) showStatus("Saved later, possibly with newer edits.", "info", 3500);
            const value = reviewRequest(selectedReview.handle, selectedHandoff);
            setReviewDraft(activeConversationId, {
              mode: "request", sourceMessageId: selectedHandoff.id,
              targetAgentId: availableAgents.find((agent) => agent.handle === selectedReview.handle)?.id,
            });
            latestInputValueRef.current = value;
            latestInputEditorStateRef.current = null;
            onInputChange(activeConversationId, value, null);
            chatInputRef.current?.focusAfterValueSync();
            focusInput({ force: true });
          } : undefined}
        onReplyToSelection={() => handleSelectionReplyAction("reply")}
        onSummarizeSelection={() => handleSelectionReplyAction("summarize")}
        onExplainSelection={() => handleSelectionReplyAction("explain_more")}
        onOpenThread={openSelectedMessageThread}
        openThreadLabel="Open steps in a tab"
      />

      <ChatImageLightboxOverlay
        imageLightbox={imageLightbox}
        onClose={() => setImageLightbox(null)}
      />

      <ChatInvitePromptOverlay
        invitePrompt={invitePrompt}
        invitePromptBusy={invitePromptBusy}
        onClose={handleInvitePromptClose}
        onSendWithout={() => void handleInvitePromptSendWithout()}
        onInviteAndSend={() => void handleInvitePromptInviteAndSend()}
      />

      {aiDialog}
      <CredentialsConnectModal {...gettingStartedConnectModalProps} engineChoices={connectEngineChoices} />

      {!privateEntry && <ChatComposerSurface
        continuousTyping={continuous.control}
        scrollbarInset={chatVisible ? chatScrollbarWidth : 0}
        composerRunStopController={runStop}
        replyContext={<>
          {sendingIntent && (
            <div role="status" className="px-2 text-xs text-slate-600 dark:text-slate-300">
              {sendingIntent === "queue" ? "Queuing message…" : sendingIntent === "steer" ? "Sending to the current reply…" : "Sending…"}
            </div>
          )}
          {!chatVisible && credentialGateState && isManagedAiAllowanceUsedUp(credentialRequirements.managedAi) && (
            <div role="status" className="px-2 text-xs text-slate-600 dark:text-slate-300" data-testid="composer-allowance-notice">
              No Instafy AI prompts left. {describeManagedAiNextAvailable(credentialRequirements.managedAi?.nextAvailableAt)}
            </div>
          )}
          <WorkerQuestionReplyStrip reply={workerQuestionReply} />
          <AgentRoutePreview
            key={composerDraftKey}
            draft={inputValue}
            nextDraft={activeConversation?.nextDraft}
            reviewDraft={activeConversation?.reviewDraft}
            reviewRefusal={reviewRefusal}
            onReviewChange={(review) => {
              if (activeConversationId) setReviewDraft(activeConversationId, review);
            }}
            routes={routes}
            selection={composerSelection}
            handoff={handoff}
            disabled={agentOptionsDisabled}
            menu={agentMenu}
            partnerPicker={partnerPicker}
            onOpenConnections={() => { keepComposerTabOpen(); openAiManager(); }}
            machineHint={machineHint}
            onCheckMachines={() => {
              keepComposerTabOpen();
              if (machineHint === "desktop") return runtimeContext.showDesktopRuntimeHelp();
              requestUrlPush();
              openPanelTab("machines", { activate: true });
            }}
            canEdit={!imageAttachments.length && !pendingReplyContextRef.current}
            busy={assistantTurnPending}
            onWait={activeConversationControllerId && !messageStashMutating && !imageAttachments.length && inputValue.trim()
              ? () => { void handleStashDraft(); } : undefined}
            onManage={openAgentProfileSettings}
            onDraft={(value, nextDraft) => {
              if (!activeConversationId || !ensureProjectWriteAccess() || latestInputValueRef.current !== inputValue) return;
              if (nextDraft !== activeConversation?.nextDraft) setNextDraft(activeConversationId, nextDraft);
              latestInputValueRef.current = value;
              latestInputEditorStateRef.current = null;
              onInputChange(activeConversationId, value, null);
              chatInputRef.current?.focusAfterValueSync();
              focusInput({ force: true });
            }}
          />
        </>}
        artifactPicker={showArtifactPicker && surfaceScope ? {
          scope: surfaceScope, choices: artifacts.choices, selected: artifacts.selected,
          awareness: composerAwareness, onChoose: chooseArtifact,
        } : undefined}
        restoredArtifactNotice={restoredLabel && restoredContext.blocked || blockedArtifact ? (
            <div className="flex items-center gap-2 text-xs" role="status">
              {blockedArtifact ? "Model unavailable" : restoredLabel}
              <Button size="xs" variant="outline" onPress={() => {
                if (blockedArtifact) chooseArtifact(null);
                else setRestoredMessageStash(stash => stash && ({
                  ...stash, composerEnvelope: { ...stash.composerEnvelope, metadata: restoredContext.metadata },
                }));
              }}>Remove file reference</Button>
            </div>
          ) : restoredLabel ? (
            <span role="status" className="min-w-0 truncate rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-medium tabular-nums text-slate-700 dark:bg-[var(--color-studio-dark-active)] dark:text-slate-200">
              {restoredLabel} · Restored draft
            </span>
          ) : null}
        viewNavigation={hasComposerViewNavigation ? conversationWorkspace ? <ConversationWorkspaceViews placement="composer" /> : <ConversationSurfaceTabs
          presentation="composer" chatPanelId={chatPanelId} resources={resourceTabs}
          activeId={activeSurfaceId} resourceId={resourceId} split={false} wide={false} ratio={surfaces.ratio}
          onSelect={selectChatView} onSplitChange={split => updateSurfaces(surfaceScope, state => ({ ...state, split }))}
        /> : null}
        belowWebPage={!showComposerNavigationButton && !splitSurfaces && !previewTabs && (browserVisible || Boolean(visiblePreviewId))}
        overlayWidth={splitSurfaces ? `calc((1 - var(--conversation-resource-ratio, ${surfaces.ratio})) * 100%)` : undefined}
        aboveComposer={chatVisible && (hasNewMessages || replyInProgress || (aboveLatest && !filterId && !jobThread && hasResolvedRecentHistory) || (messageTargetActive && chatScrollHistoryVisit)) ? collapseDraft => (
          <ChatNewMessagesButton
            hasNewMessages={hasNewMessages}
            // The scroll position can expose the button a frame before the arrival observer.
            replyInProgress={hasReplyDraft && !messageTargetActive}
            readingRegionRef={scrollContainerRef}
            onPress={() => {
              collapseDraft();
              if (messageTargetActive) returnToLatestMessages();
              else jumpToNewMessages();
            }}
          />
        ) : null}
        mutationDisabled={projectWriteDisabled}
        silenceHintProps={
          octoSilenceHint.visible ? { onDismiss: octoSilenceHint.dismiss } : null
        }
        accessNotice={
          projectReadOnly
            ? "Read-only access. You can review this space, but you can’t send messages or change files."
            : null
        }
        accessChecking={!projectReadOnly && projectCapabilitiesResolved === false}
        pendingNewTab={pendingBrowserLaunchMode === "new_page"
          ? { onCancel: handleClearPendingNewBrowserSession }
          : null}
        composerOverlayRef={composerOverlayRef}
        onCompactLayoutChange={syncComposerOverlap}
        composerAutoHidden={composerAutoHidden}
        touchLikeInput={touchLikeInput}
        compactBrowserViewport={compactBrowserViewport}
        onSubmit={handleSubmit}
        queuePreviewRef={queueInTranscript ? queuePreviewRef : undefined}
        queueSurfaceProps={{
          totalQueuedCount,
          editingQueuedItem,
          editingRetry,
          chatSendQueueExpanded,
          collapsedQueuedMessageSummary,
          queueCanSendNow,
          chatSendQueueDisplay: chatSendQueueDisplay.map(withSteering),
          sendingAttachment,
          inputValue,
          mutationDisabled: queueEditPending || steeringQueuedMessage,
          onToggleExpanded: toggleSendQueue,
          onSendQueuedMessageNow: handleSendQueuedMessageNow,
          onRemoveQueuedItem: removeChatSendQueueItem,
          onReorderQueuedItem: reorderChatSendQueueItem,
          reorderDisabled:
            serverQueueReordering ||
            (serverSendQueueItems.length > 0 && chatSendQueue.length > 0),
          onEditQueuedMessage: (...args) => {
            if (reviewInProgress()) return;
            if (workerQuestionReply.active) {
              showStatus("Finish or cancel your worker reply before editing a queued message.", "warning");
              return;
            }
            return handleEditQueuedMessage(...args);
          },
          onCancelQueuedEdit: handleCancelQueuedEdit,
          onRequeueEditedMessage: handleRequeueEditedMessage,
          onSendEditedMessageNow: handleSendEditedMessageNow,
        }}
        stashTrayProps={{
          stashes: messageStashes,
          restoredStashId: restoredMessageStash?.id ?? null,
          busy: messageStashMutating,
          onRestore: (...args) => {
            if (workerQuestionReply.active) {
              showStatus("Finish or cancel your worker reply before restoring a saved message.", "warning");
              return;
            }
            return handleRestoreMessageStash(...args);
          },
          onDelete: (stashId) => {
            if (ensureProjectWriteAccess()) {
              void handleDeleteMessageStash(stashId);
            }
          },
        }}
        activeGoal={activeConversationEntry?.activeGoal ?? null}
        activeGoalHealth={activeGoalHealth}
        onPauseGoal={goalBar.pauseGoal}
        onResumeGoal={goalBar.resumeGoal}
        onClearGoal={goalBar.clearGoal}
        onHelpUnblockGoal={handleHelpUnblockGoal}
        goalDetailsCollapseToken={goalDetailsCollapseToken}
        nativeKeyboardOpen={nativeKeyboardOpen}
        panelOwnsSafeArea={panelOwnsSafeArea}
        onboardingInputLocked={onboardingInputLocked}
        onDragOver={handleComposerDragOver}
        onDrop={event => {
          continuous.hold();
          handleComposerDrop(event);
        }}
        chatInputRef={chatInputRef}
        chatInputProps={{
          draftKey: `${activeProjectId ?? "no-project"}:${activeConversationId ?? "no-conversation"}`,
          value: inputValue,
          editorState: inputEditorState,
          ghostSuggestionRemainder: visibleCompletion,
          recordingIndicatorActive: false,
          recordingIndicatorLabel,
          agentHandles: mentionableAgentHandles,
          agentMentionMenu: agentMenu.trigger,
          agentProfiles: mentionProfiles,
          mentionableUsers,
          placeholder: workerQuestionReply.active ? "Your reply…" : chatInputPlaceholder,
          ariaLabel: workerQuestionReply.active ? `Reply to ${workerQuestionReply.active.label}` : undefined,
          onChange: handleChatInputChange,
          onKeyDown: handleInputKeyDown,
          onTyping: continuous.onTyping,
          onCompositionStart: () => {
            dismissCompletion();
            continuous.dismissPrediction();
            continuous.onCompositionStart();
          },
          onCompositionEnd: continuous.onCompositionEnd,
          onPaste: event => {
            continuous.dismissPrediction();
            continuous.hold();
            handleComposerPaste(event);
          },
        }}
        imageInputRef={imageInputRef}
        onImageInputChange={handleImageInputChange}
        imageAttachments={imageAttachments}
        onOpenImage={openImageLightbox}
        onRemoveImageAttachment={removeImageAttachment}
        showVoiceStatus={showVoiceStatus}
        voiceStatusMessage={voiceStatusMessage}
        providerTriggerNoticeProps={providerTriggerNoticeProps}
        showComposerNavigationButton={showComposerNavigationButton && Boolean(onOpenChatNavigation)}
        mobileChatDock={mobileChatDock}
        chatDockMode={chatDockMode}
        composerNavigationDestination="sheet"
        onOpenNavigation={() => onOpenChatNavigation?.()}
        hasUnreadChats={hasUnreadChats}
        composerActionMenuProps={{
          tabAutocomplete: tabAutocomplete || (anyAgentsEnabled && defaultAiCredential) ? {
            enabled: tabAutocomplete,
            onChange: enabled => {
              applyTabAutocomplete(enabled);
              writeComposerInlineCompletionPreference(enabled);
            },
          } : undefined,
          // The pre-AI lock gates sending, not the "+" actions (import a repo,
          // open a browser, invite), none of which need AI connected. Keeping
          // it enabled here is what makes repo import reachable before setup.
          disabled: sendingAttachment,
          mutationDisabled: projectWriteDisabled,
          ...composerBrowserActions({
            transport: browserTransport,
            browserOpen: browserSessionOpen || hasHiddenBrowserSession,
          }),
          showInviteAction:
            canOpenProjectDeviceHandoff(activeProjectId, projectCapabilitiesResolved),
          inviteActionLabel: projectReadOnly ? "Open on another device" : "Invite or open elsewhere",
          pendingNewBrowser: pendingBrowserLaunchMode === "new_page",
          onOpenBrowser: handleOpenBrowserFromLauncher,
          onOpenNewBrowser: handlePrepareNewBrowserSession,
          onOpenInvite: () => setAddMenuOpen(true),
          onImportGithubRepo: beginGithubImport,
          onAddSpaceFile: fileOrigin && !protectedViewer && !previewHistoryOpen ? () => setFileScope({ draft: composerDraftKey, origin: fileOrigin }) : undefined,
          onScanPhotos: scanTarget && canUseChatArtifact ? () => setScanScope(scanTarget) : undefined,
          onMeasureSpace: canMeasure && surfaceScope ? () => setMeasureScope(surfaceScope) : undefined,
          onSelectConnector: handleSelectConnector,
          onBrowseConnectors: openConnectBrowse,
          onConnectAi: user ? openGettingStartedConnectModal : undefined,
          onAddAgent: user ? openNewAgent : undefined,
          installedSkillNames: installedSkills.names,
          onInsertCommand: handleInsertSlashCommand,
          onQueueMessage: () => {
            void invokeSubmitMessage(undefined, { intent: "queue" });
          },
          onStashDraft: () => {
            void handleStashDraft();
          },
          queueDisabled:
            Boolean(workerQuestionReply.active) || submissionPending ||
            !inputValue.trim() ||
            imageAttachments.length > 0 ||
            !activeConversationId ||
            !activeConversationEntry?.controllerId,
          stashDisabled:
            Boolean(workerQuestionReply.active) || messageStashMutating || continuous.sending ||
            submissionPending ||
            !inputValue.trim() ||
            imageAttachments.length > 0 ||
            !activeConversationId ||
            !activeConversationEntry?.controllerId,
        }}
        onOpenImagePicker={openImagePicker}
        imageUploadUnavailableReason={chatAttachmentsUnavailableReason}
        sendingAttachment={sendingAttachment}
        showMobileGhostSuggestionAcceptButton={showMobileGhostSuggestionAcceptButton}
        onAcceptGhostSuggestion={handleAcceptGhostSuggestion}
        showVoicePrimaryAction={showVoicePrimaryAction}
        showVoiceSecondaryAction={showVoiceSecondaryAction}
        voiceConversationActionStripProps={{
          showVoiceRepliesToggle: false,
          voiceActionActive,
          voiceListening: voiceInputListening,
          voiceStarting: voiceInputStarting,
          voiceTranscribing: voiceInputTranscribing,
          voiceState: voiceDebugState.state,
          voiceRoute: voiceDebugState.route,
          voiceCapture: voiceDebugState.capture,
          voiceBackendLabel: voiceDebugState.transcriptionBackendLabel,
          voiceError: voiceDebugState.lastError,
          voiceInteractionMode: "hold",
          disabled: projectWriteDisabled || sendingAttachment,
          onVoicePressStart: () => {
            keepComposerTabOpen();
            return handleStartVoiceInputHold();
          },
          onVoicePressEnd: handleStopVoiceInputHold,
          onVoiceTap: () => {
            keepComposerTabOpen();
            handleChatVoiceTap();
          },
        }}
        sendButtonDisabled={projectWriteDisabled || (workerQuestionReply.active
          ? workerQuestionReply.busy || !inputValue.trim() || sendingAttachment || voiceInputStarting || voiceInputListening || voiceInputTranscribing || voiceHoldActive
          : sendButtonDisabled)}
        sendButtonVariant={sendButtonVariant}
        primaryActionMode={composerPrimaryActionMode}
        sendActionLabel={workerQuestionReply.active
          ? workerQuestionReply.active.index < workerQuestionReply.active.request.questions.length - 1 ? "Next question" : "Send answer"
          : undefined}
        primaryActionBlockedStatus={
          !workerQuestionReply.active && sharedBrowserSendBlocker
            ? SHARED_BROWSER_SEND_BLOCKER_STATUS[sharedBrowserSendBlocker]
            : null
        }
        onSendButtonPress={handleSendButtonPress}
        composerActionIconClass={composerActionIconClass}
        inviteModalProps={{
          isOpen: addMenuOpen,
          onOpenChange: setAddMenuOpen,
          mentionableUsers,
          inviteParticipantIdSet,
          inviteParticipantBusyUserId,
          inviteParticipantsLoading,
          onInviteTeammate: handleInviteTeammate,
          activeConversationVisibility: activeConversation?.visibility ?? null,
          activeConversationControllerId: activeConversation?.controllerId ?? null,
          activeOrgId,
          activeProjectId,
          canShareProject: effectiveCanShareProject,
          canWriteProject: canWriteProject === true,
          preparedEmailInvite: preparedEmailInviteFromCommand,
          onPreparedEmailInviteConsumed: handlePreparedEmailInviteConsumed,
          sharingPermissionsLoading:
            orgMembersLoading || projectCapabilitiesResolved === false,
          onOpenProjectSettings,
        }}
      />}
      <ConnectSheet
        isOpen={connectSheetOpen}
        stage={connectSheet.state?.stage ?? "browse"}
        target={connectSheet.state?.target ?? null}
        showBack={connectSheet.state?.openedFromBrowse ?? false}
        skillStates={installedSkills.states}
        includedPacks={installedSkills.includedPacks}
        checkingSkills={installedSkills.loading}
        setupBlocker={toolSetupBlocker}
        pending={skillImportModal.importPending}
        onSelect={handleSelectConnector}
        onBack={backConnectSheet}
        offer={draftConnector.details}
        onConnect={(connector) => {
          if (connectSheet.state?.request) void draftConnector.confirm();
          else void connectActions.onConnect(connector);
        }}
        onUpdate={connectActions.onUpdate}
        onSetUpAgain={handleConnectSetUpAgain}
        onRetry={() => void installedSkills.refresh()}
        onManageSkills={() => guardNavigation(() => {
          closeConnectSheet();
          requestUrlPush();
          openPanelTab("skills", { activate: true });
        })}
        onChooseAi={() => guardNavigation(() => {
          closeConnectSheet();
          if (toolSetupBlocker) {
            openAgentProfileSettings(toolSetupBlocker.handle);
          }
        })}
        onClose={closeConnectSheet}
      />
      <SkillsImportModal
        {...skillImportModal}
        hasProject={Boolean(activeProjectId)}
        onBrowseSkills={() => guardNavigation(() => {
          skillImportModal.onOpenChange(false);
          openConnectBrowse();
        })}
      />
      {measurementDraft && measureScope && measureScope === surfaceScope && <Suspense fallback={null}>
        <MeasureSpaceDialog key={measureScope} onClose={() => setMeasureScope(null)} onUse={canMeasure ? note => {
          if (!chatInputRef.current || latestProjectAccessRef.current.projectWriteDisabled) return;
          chatInputRef.current.appendDraftText(note);
          setMeasureScope(null);
          focusInput({ force: true });
        } : undefined} />
      </Suspense>}
      {fileScope && fileScope.draft === composerDraftKey && activeProjectId && <ChatSpaceFileDialog
        key={fileScope.draft} projectId={activeProjectId}
        versioning={fileOrigin === fileScope.origin ? { mode: "stateless", originId: fileOrigin } : null}
        onClose={() => setFileScope(null)}
        onUse={fileDraft && !protectedViewer && !previewHistoryOpen ? path => {
          if (!chatInputRef.current || latestProjectAccessRef.current.projectWriteDisabled) return;
          chatInputRef.current.appendDraftText("`" + path + "`");
          focusInput({ force: true });
        } : undefined} />}
      {scanScope && scanScope.chat === surfaceScope && activeProjectId && <ChatScanDialog
        key={scanScope.chat} projectId={activeProjectId}
        versioning={scanTarget?.origin === scanScope.origin && scanTarget.mode === scanScope.mode
          ? { mode: scanScope.mode, originId: scanScope.origin } : null}
        onClose={() => setScanScope(null)}
        onUse={canUseChatArtifact && !protectedViewer && !previewHistoryOpen
          ? path => openSurfaceFile({ path, projectId: activeProjectId, returnTarget: "assistant" }, "chat")
          : undefined} />}
      {agentProfileModal ? (
        // Event-driven profile opens (mention chips, narrow speaker labels) have
        // no anchor, so the card presents as a centered modal at every width.
        <StudioDialogModal
          isOpen
          isDismissable
          onOpenChange={(open) => {
            if (!open) setAgentProfileTarget(null);
          }}
          className="h-[100dvh] min-h-0 overflow-hidden"
          modalClassName="min-h-0 max-h-full w-full max-w-sm overflow-y-auto overscroll-contain"
          dialogAriaLabel={`Agent profile: @${agentProfileModal.handle}`}
        >
          <AgentProfileCardContent
            {...resolveAgentProfileCardProps(agentProfileModal.handle, agentProfileCardIdentity)}
            agentTextOnly={!agentProfileCardIdentity}
            onRequestClose={() => setAgentProfileTarget(null)}
          />
        </StudioDialogModal>
      ) : null}
        </div>
    </ChoiceQuestionHostContext.Provider>
    </TurnBrowserApprovalStateContext.Provider>
    </TurnBrowserApprovalContext.Provider>
    </BrowserRequestHostContext.Provider>
    </CredentialSetupContext.Provider>
    </ChatRuntimeActivityContext.Provider>
    </PreviewSessionHost>
    </ConversationPreviewContext.Provider>
    </ConversationMessageContext.Provider>
    </ConversationFileContext.Provider>
    </RunFailureRetryProvider>
    </ChatRunStopNoticeProvider>
    </WorkerQuestionReplyContext.Provider>
    </ViewerAgentsContext.Provider>
    </MultiAgentRunsContext.Provider>
      );
  }

type MessageMenuView = "actions" | "token_usage";
type MessageMenuKind = "message" | "conversation";

type MessageMenuState = {
  kind: MessageMenuKind;
  messageId: string | null;
  selectedText: string | null;
  x: number;
  y: number;
  maxHeight: number;
  view: MessageMenuView;
};

type ImageLightboxState = {
  src: string;
  alt: string;
};

const MESSAGE_MENU_PADDING = 12;
const MESSAGE_MENU_WIDTH = 256;
const MESSAGE_MENU_HEIGHT_ESTIMATE = 200;

function clampMessageMenuPosition(clientX: number, clientY: number) {
  return clampFloatingSurfacePositionToStudioViewport({
    clientX,
    clientY,
    surfaceWidth: MESSAGE_MENU_WIDTH,
    surfaceHeight: MESSAGE_MENU_HEIGHT_ESTIMATE,
    padding: MESSAGE_MENU_PADDING,
  });
}

function resolveRunSortTimestamp(run: RunRecord): number {
  const updatedAt = Date.parse(run.updatedAt ?? "");
  if (Number.isFinite(updatedAt)) {
    return updatedAt;
  }
  const createdAt = Date.parse(run.createdAt ?? "");
  if (Number.isFinite(createdAt)) {
    return createdAt;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
