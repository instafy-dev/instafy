import type {
  ChangeEventHandler,
  ComponentProps,
  CSSProperties,
  DragEventHandler,
  FormEventHandler,
  KeyboardEventHandler,
  ReactNode,
  RefObject,
} from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import "./ChatComposerSurface.css";
import {
  Archery,
  Bookmark,
  Collapse,
  Globe,
  Check,
  Lock,
  Menu,
  NavArrowDown,
  NavArrowLeft,
  Pause,
  Play,
  Send,
  TaskList,
  WarningTriangle,
  Xmark,
} from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { useNativeBackButtonAction } from "../../../native/useNativeBackButtonAction";
import { useVisualViewportBounds } from "../../../hooks/useVisualViewportBounds";
import { revealFocusedEditable } from "../../../utils/revealFocusedEditable";
import { Surface } from "../../../components/Surface";
import { AttachmentThumbnail } from "../../../components/AttachmentThumbnail";
import { Text } from "../../../components/Text";
import { ComposerMessagePopover } from "./ComposerMessagePanel";
import { ChatsIcon } from "../../../components/AppIcons";
import { ComposerActionMenu } from "./ComposerActionMenu";
import { ContinuousTypingStatus, type ContinuousTypingControl } from "./ContinuousTypingStatus";
import { ComposerArtifactPicker } from "./ComposerArtifactPicker";
import { ComposerInviteModal } from "./ComposerInviteModal";
import { ChatComposerRunActions, resolveComposerRunStopPlacement } from "./ChatComposerRunActions";
import { ChatRunStopFeedback } from "./ChatRunStopControl";
import type { ChatRunStopController } from "./useChatRunStop";
import { ChatInput, type ChatInputHandle } from "./chat-input/ChatInput";
import { CHAT_INPUT_CONTROL_HEIGHT_CLASS } from "./chat-input/chatInputGrowth";
import { useCompactComposerLayout } from "./chat-input/useCompactComposerLayout";
import {
  resolveComposerSendModifierAction,
  type ComposerSendModifierKeys,
} from "./chat-input/enterBehavior";
import {
  CHAT_SEND_QUEUE_ITEMS_ID,
  ChatSendQueuePanel,
  ChatSendQueueSurface,
  ChatSendQueueTrigger,
} from "./ChatSendQueueSurface";
import {
  CHAT_MESSAGE_STASH_PANEL_ID,
  ChatMessageStashPanel,
  ChatMessageStashTray,
  ChatMessageStashTrigger,
} from "./ChatMessageStashTray";
import { OctoSilenceHint } from "./OctoSilenceHint";
import { StatusPill, StatusPillButton, type StatusPillTone } from "./StatusPill";
import { VoiceConversationActionStrip } from "./VoiceConversationActionStrip";
import { RecordingIndicator } from "./RecordingIndicator";
import { ProviderTriggerNotice } from "../../../extensions/ProviderTriggerNotice";
import {
  normalizeConversationGoalProgressSummaryForDisplay,
  type ConversationGoal,
  type ConversationGoalHealth,
} from "../../../conversations/conversationGoals";
import {
  describeSendingImages,
  formatAttachmentSize,
  type PendingChatImageAttachment,
} from "./useChatComposerAttachments";
import { CHAT_IMAGE_ACCEPT } from "../../../lib/chatAttachments";
import { DARK_CANVAS_CLASS } from "../../../theme/darkSurfaces";
import { CHAT_COMPOSER_COLUMN_CLASS_NAME } from "./ChatColumn";
import "./ChatReadingLayout.css";
import { useTouchSendModePicker } from "./useTouchSendModePicker";
import type { TouchSendModePickerOutcome } from "./touchSendModePicker";

export type { ContinuousTypingControl } from "./ContinuousTypingStatus";

type ChatComposerSurfaceProps = {
  overlayWidth?: string;
  /**
   * A web page (the browser, a site preview) ends where this overlay starts:
   * the message box keeps the same space above it as below, on the colour of
   * an empty page, so the page's end does not draw one more line.
   */
  belowWebPage?: boolean;
  /** Native scrollbar space reserved by the transcript in this pane. */
  scrollbarInset?: number;
  composerOverlayRef: RefObject<HTMLDivElement | null>;
  onCompactLayoutChange?: () => void;
  composerAutoHidden: boolean;
  aboveComposer?: ReactNode | ((collapseDraft: () => void) => ReactNode);
  /** Explicit reply recipient, inside the usual composer. */
  replyContext?: ReactNode;
  /**
   * The next message asks for a new browser tab: a token in the context row
   * that cancels the request. Null when no new tab is pending.
   */
  pendingNewTab?: { onCancel: () => void } | null;
  /** Compact conversation views stay in the measured overlay above the input. */
  viewNavigation?: ReactNode;
  artifactPicker?: ComponentProps<typeof ComposerArtifactPicker> & { scope: string };
  restoredArtifactNotice?: ReactNode;
  /**
   * Touch-first input: Enter adds a new line and the Send button sends
   * (resolveComposerEnterAction), so the spoken hints must not promise that
   * Enter sends.
   */
  touchLikeInput?: boolean;
  compactBrowserViewport: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  queueSurfaceProps: ComponentProps<typeof ChatSendQueueSurface>;
  /** In the main conversation the waiting bubbles open the queue. */
  queuePreviewRef?: RefObject<HTMLButtonElement | null>;
  stashTrayProps?: ComponentProps<typeof ChatMessageStashTray> | null;
  activeGoal: ConversationGoal | null;
  activeGoalHealth: ConversationGoalHealth | null;
  onPauseGoal: () => void;
  onResumeGoal: () => void;
  onClearGoal: () => void;
  onHelpUnblockGoal: () => void;
  goalDetailsCollapseToken: number;
  nativeKeyboardOpen: boolean;
  panelOwnsSafeArea?: boolean;
  onboardingInputLocked: boolean;
  onDragOver: DragEventHandler<HTMLDivElement>;
  onDrop: DragEventHandler<HTMLDivElement>;
  chatInputRef: RefObject<ChatInputHandle | null>;
  chatInputProps: ComponentProps<typeof ChatInput>;
  imageInputRef: RefObject<HTMLInputElement | null>;
  onImageInputChange: ChangeEventHandler<HTMLInputElement>;
  imageAttachments: PendingChatImageAttachment[];
  onOpenImage: (src: string, alt: string) => void;
  onRemoveImageAttachment: (attachmentId: string) => void;
  showVoiceStatus: boolean;
  voiceStatusMessage: string;
  providerTriggerNoticeProps: ComponentProps<typeof ProviderTriggerNotice> | null;
  showComposerNavigationButton: boolean;
  mobileChatDock?: ReactNode;
  chatDockMode?: "visible" | "reading" | "typing";
  composerNavigationDestination?: "drawer" | "chats" | "sheet";
  composerNavigationLabel?: string;
  onOpenNavigation: () => void;
  hasUnreadChats?: boolean;
  // The surface supplies corner and glyph geometry; shared buttons own tone
  // and elevation for every rest-row control.
  composerActionMenuProps: Omit<
    ComponentProps<typeof ComposerActionMenu>,
    "triggerClassName" | "triggerIconClassName" | "continuousTyping"
  >;
  continuousTyping?: ContinuousTypingControl | null;
  onOpenImagePicker: () => void;
  /** Why images can't be attached here (no attachment storage), or null. */
  imageUploadUnavailableReason?: string | null;
  sendingAttachment: boolean;
  showMobileGhostSuggestionAcceptButton: boolean;
  onAcceptGhostSuggestion: () => void;
  showVoicePrimaryAction: boolean;
  showVoiceSecondaryAction: boolean;
  voiceConversationActionStripProps: Omit<
    ComponentProps<typeof VoiceConversationActionStrip>,
    "actionClassName" | "actionIconClassName"
  >;
  sendButtonDisabled: boolean;
  sendButtonVariant: ComponentProps<typeof IconButton>["variant"];
  primaryActionMode?: "send" | "steer";
  sendActionLabel?: string;
  /**
   * Why a send or steer would be refused right now (the browser's composer
   * whose browser is still connecting). Announced in place of the Enter hint.
   */
  primaryActionBlockedStatus?: string | null;
  onSendButtonPress: ComponentProps<typeof IconButton>["onPress"];
  // Shared control geometry keeps the primary slot steady as mic becomes Send.
  composerActionIconClass: string;
  inviteModalProps: ComponentProps<typeof ComposerInviteModal>;
  mutationDisabled?: boolean;
  accessNotice?: string | null;
  accessChecking?: boolean;
  silenceHintProps?: ComponentProps<typeof OctoSilenceHint> | null;
  composerRunStopController?: ChatRunStopController | null;
};

// These notices occupy the same strip above the field. Their tone and type
// come from the shared components; only placement and attempted-input feedback
// belong to the composer.
const ACCESS_NOTICE_LAYOUT = "mx-1 px-3 py-2 transition-shadow sm:mx-2";
const ACCESS_NOTICE_ATTENTION = "ring-2 ring-current/30";

// The access check is a pending state, not a warning: neutral, quiet, with the
// product's standard working shimmer instead of an amber slab. If it runs long
// the copy escalates honestly rather than spinning forever.
function AccessCheckingNotice({ flash }: { flash: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => clearTimeout(timer);
  }, []);
  const text = slow
    ? "Still checking your access. The workspace may be slow to respond."
    : "Checking your access…";
  return (
    <Text
      as="div"
      variant="caption"
      tone="muted"
      className={`${ACCESS_NOTICE_LAYOUT} rounded-xl ${
        flash ? ACCESS_NOTICE_ATTENTION : ""
      }`}
      data-testid="project-access-checking-notice"
      role="status"
      aria-live="polite"
    >
      <span className="instafy-status-sweep" data-sweep-text={text}>
        {text}
      </span>
    </Text>
  );
}

type OpenSavedMessagePanel = "stash" | "queue" | null;
type DesktopSendModifierMode = "queue" | "stash" | null;

function composerMenuIsOpen(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return false;
  }
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-testid="assistant-mention-menu"], [data-testid="chat-slash-command-menu"]',
    ),
  ).some((menu) => {
    const style = window.getComputedStyle(menu);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

/**
 * Returns focus after a saved-message panel closes, unless the person has
 * already put it somewhere else. The task deferral lets React remove the
 * panel first. By then a click or tap into the editor (or React Aria's own
 * restoration) may have moved focus, and taking it back would send the next
 * keystrokes to a button instead of the draft.
 */
function restoreFocusAfterSavedMessagePanel(focus: () => void, closedContent: HTMLElement | null) {
  if (typeof window === "undefined") {
    return;
  }
  window.setTimeout(() => {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      !active.isConnected ||
      Boolean(closedContent?.contains(active));
    if (focusLost) {
      focus();
    }
  }, 0);
}

function resolveGoalStatusPillTone(tone: ConversationGoalHealth["tone"]): StatusPillTone {
  if (tone === "blocked") {
    return "danger";
  }
  if (tone === "warning") {
    return "warning";
  }
  if (tone === "paused") {
    return "neutral";
  }
  return "primary";
}

// The editor wrapper in the one-row composer is exactly as tall as the row's
// controls (IconButton md: h-9 on a fine pointer, min-h-11 on a coarse one —
// the same tokens chatInputGrowth.ts sizes the editor by) and centres the
// editor inside it, so a single line sits on the control centres. It used
// to be min-h-11 on every pointer: 44px centred in a 36px row put the text
// 4px above the icons on desktop.
export const COMPOSER_EDITOR_WRAPPER_CLASS = `flex ${CHAT_INPUT_CONTROL_HEIGHT_CLASS} min-w-0 flex-1 flex-col justify-center`;

/**
 * Where the next message goes, as one removable token in the composer's
 * context row, like a reply recipient: a new browser tab. The browser pane's
 * own tab picker chooses every other tab a message refers to.
 */
function ComposerContextToken({ label, cancelLabel, onCancel, testId }: {
  label: string;
  cancelLabel: string;
  onCancel: () => void;
  testId: string;
}) {
  return (
    <div className="flex min-w-0 max-w-full" data-testid={`${testId}-token`}>
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-slate-100 py-0.5 pl-2.5 pr-0.5 text-slate-700 dark:bg-[var(--color-studio-dark-active)] dark:text-slate-300">
        <Globe className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
        <Text as="span" variant="caption" tone="inherit" className="truncate">{label}</Text>
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          radius="full"
          onPress={onCancel}
          aria-label={cancelLabel}
          title={cancelLabel}
          data-testid={`${testId}-cancel`}
        >
          <Xmark className="h-3.5 w-3.5" aria-hidden="true" />
        </IconButton>
      </span>
    </div>
  );
}

export function ChatComposerSurface({
  overlayWidth,
  belowWebPage = false,
  scrollbarInset = 0,
  composerOverlayRef,
  onCompactLayoutChange,
  composerAutoHidden,
  aboveComposer,
  replyContext,
  pendingNewTab = null,
  viewNavigation,
  artifactPicker,
  restoredArtifactNotice,
  touchLikeInput = false,
  compactBrowserViewport,
  onSubmit,
  queueSurfaceProps,
  queuePreviewRef,
  stashTrayProps = null,
  activeGoal,
  activeGoalHealth,
  onPauseGoal,
  onResumeGoal,
  onClearGoal,
  onHelpUnblockGoal,
  goalDetailsCollapseToken,
  nativeKeyboardOpen,
  panelOwnsSafeArea = false,
  onboardingInputLocked,
  onDragOver,
  onDrop,
  chatInputRef,
  chatInputProps,
  imageInputRef,
  onImageInputChange,
  imageAttachments,
  onOpenImage,
  onRemoveImageAttachment,
  showVoiceStatus,
  voiceStatusMessage,
  providerTriggerNoticeProps,
  showComposerNavigationButton,
  mobileChatDock,
  chatDockMode = "visible",
  composerNavigationDestination = "drawer",
  composerNavigationLabel = "Back to chats",
  onOpenNavigation,
  hasUnreadChats = false,
  composerActionMenuProps,
  continuousTyping,
  onOpenImagePicker,
  imageUploadUnavailableReason = null,
  sendingAttachment,
  showMobileGhostSuggestionAcceptButton,
  onAcceptGhostSuggestion,
  showVoicePrimaryAction,
  showVoiceSecondaryAction,
  voiceConversationActionStripProps,
  sendButtonDisabled,
  sendButtonVariant,
  primaryActionMode = "send",
  sendActionLabel,
  primaryActionBlockedStatus = null,
  onSendButtonPress,
  composerActionIconClass,
  inviteModalProps,
  mutationDisabled = false,
  accessNotice = null,
  accessChecking = false,
  silenceHintProps = null,
  composerRunStopController = null,
}: ChatComposerSurfaceProps) {
  const composerActionClass = "chat-composer-action";
  const [draftExpanded, setDraftExpanded] = useState(false);
  const visibleViewport = useVisualViewportBounds();
  const formRef = useRef<HTMLFormElement>(null);
  const composerContentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    revealFocusedEditable(formRef.current, {
      context: formRef.current?.querySelector<HTMLElement>('[data-testid="chat-composer-text-row"]'),
    });
  }, [visibleViewport.height, visibleViewport.width]);
  useEffect(() => setDraftExpanded(false), [chatInputProps.draftKey]);
  // Dialogs and menus keep precedence over this in-pane layout change.
  useNativeBackButtonAction(draftExpanded, () => setDraftExpanded(false), 90);
  useEffect(() => {
    if (!draftExpanded) return;
    const frame = requestAnimationFrame(() => {
      composerOverlayRef.current?.querySelector<HTMLElement>('[data-testid="chat-input"]')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [composerOverlayRef, draftExpanded]);
  const gutter = Math.max(0, scrollbarInset);
  const composerHidden = composerAutoHidden && !draftExpanded && !viewNavigation;
  // On iPhone the viewport already hides the dock. Keep it mounted so
  // its return starts with the viewport, before the next resize callback.
  const dock = !draftExpanded && (panelOwnsSafeArea || (!nativeKeyboardOpen && chatDockMode !== "typing")) && mobileChatDock;
  const dockRetracted = dock && chatDockMode === "reading";
  const latestAction = typeof aboveComposer === "function" ? aboveComposer(() => setDraftExpanded(false)) : aboveComposer;
  const showLatestBar = latestAction && !draftExpanded;
  // A read-only composer swallows keystrokes at the Lexical layer; flash the
  // visible notice instead so a blocked attempt never feels like dead input.
  const [blockedInputFlash, setBlockedInputFlash] = useState(false);
  const blockedInputFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleReadOnlyKeyDown = useCallback(() => {
    setBlockedInputFlash(true);
    if (blockedInputFlashTimerRef.current !== null) {
      clearTimeout(blockedInputFlashTimerRef.current);
    }
    blockedInputFlashTimerRef.current = setTimeout(() => setBlockedInputFlash(false), 650);
  }, []);
  useEffect(
    () => () => {
      if (blockedInputFlashTimerRef.current !== null) {
        clearTimeout(blockedInputFlashTimerRef.current);
      }
    },
    [],
  );
  const queueExpandedFromParent = Boolean(queueSurfaceProps.chatSendQueueExpanded);
  const queueEditingItem = queueSurfaceProps.editingQueuedItem;
  const editingQueueMessage = Boolean(queueEditingItem && !queueEditingItem.restoreOnly);
  const queuedMessageCount = queueSurfaceProps.totalQueuedCount;
  const onToggleQueueExpanded = queueSurfaceProps.onToggleExpanded;
  const {
    onQueueMessage: onQueueMessageFromComposer,
    onStashDraft: onStashDraftFromComposer,
    queueDisabled: queueMessageDisabled,
    stashDisabled: stashDraftDisabled,
  } = composerActionMenuProps;
  const showVoiceSecondaryStatus = showVoicePrimaryAction && showVoiceStatus;
  const composerHasUsablePayload =
    chatInputProps.value.trim().length > 0 || imageAttachments.length > 0;
  const voiceInputAvailable = showVoicePrimaryAction || showVoiceSecondaryAction;
  const voiceCaptureInProgress =
    voiceConversationActionStripProps.voiceActionActive ||
    voiceConversationActionStripProps.voiceListening ||
    voiceConversationActionStripProps.voiceStarting ||
    voiceConversationActionStripProps.voiceTranscribing;
  const [menuDictationActive, setMenuDictationActive] = useState(false);
  const menuDictationDraftKeyRef = useRef(chatInputProps.draftKey);
  const menuDictationObservedCaptureRef = useRef(false);
  const voiceInteractionMode = voiceConversationActionStripProps.voiceInteractionMode ?? "hold";
  const menuDictationCapturing =
    menuDictationActive &&
    voiceInteractionMode === "hold" &&
    menuDictationDraftKeyRef.current === chatInputProps.draftKey &&
    voiceCaptureInProgress;
  useEffect(() => {
    setMenuDictationActive(false);
    menuDictationObservedCaptureRef.current = false;
  }, [chatInputProps.draftKey]);
  useEffect(() => {
    if (!menuDictationActive) return;
    if (voiceCaptureInProgress) {
      menuDictationObservedCaptureRef.current = true;
    } else if (menuDictationObservedCaptureRef.current) {
      setMenuDictationActive(false);
      menuDictationObservedCaptureRef.current = false;
    }
  }, [menuDictationActive, voiceCaptureInProgress]);
  const handleMenuDictationStart = () => {
    menuDictationDraftKeyRef.current = chatInputProps.draftKey;
    menuDictationObservedCaptureRef.current = false;
    setMenuDictationActive(voiceInteractionMode === "hold");
    void voiceConversationActionStripProps.onVoiceTap?.();
  };
  const handleDirectVoicePressStart = () => {
    // An unsuccessful menu start must not change a later hold gesture.
    setMenuDictationActive(false);
    menuDictationObservedCaptureRef.current = false;
    return voiceConversationActionStripProps.onVoicePressStart();
  };
  const effectiveVoiceInteractionMode = menuDictationCapturing
    ? "tap"
    : voiceConversationActionStripProps.voiceInteractionMode;
  const displayedVoiceStatusMessage = menuDictationCapturing
    ? voiceConversationActionStripProps.voiceStarting && !voiceConversationActionStripProps.voiceListening
      ? "Starting dictation. Tap the microphone to stop."
      : voiceConversationActionStripProps.voiceTranscribing
        ? "Transcribing dictation…"
        : voiceStatusMessage.startsWith("Recording. Heard:")
          ? `${voiceStatusMessage.replace("Recording.", "Dictating.")} Tap the microphone to stop.`
          : "Dictating. Tap the microphone to stop."
    : voiceStatusMessage;
  // Keep the microphone through the entire capture lifecycle, even when a
  // partial transcript becomes a draft. In particular, a hold must not lose
  // its pointer-owning DOM node before release.
  const showInlineVoiceAction =
    voiceInputAvailable && ((!editingQueueMessage && !composerHasUsablePayload) || voiceCaptureInProgress);
  const runStopActionProps = {
    controller: composerRunStopController,
    hasUsablePayload: composerHasUsablePayload,
    voiceCaptureInProgress: Boolean(voiceCaptureInProgress),
    mutationDisabled: mutationDisabled || accessChecking,
    actionClassName: composerActionClass,
    iconClassName: composerActionIconClass,
  };
  const runStopPlacement = resolveComposerRunStopPlacement(runStopActionProps);
  const runStopPrimaryStatus = composerRunStopController?.phase === "stopping"
    ? "Requesting stop…"
    : composerRunStopController?.phase === "requested"
      ? "Stop requested."
      : composerRunStopController?.phase === "error"
        ? "Stop was not confirmed. Retry is available."
        : composerRunStopController?.escapeStops
          ? "A reply is in progress. Stop is available, or press Escape."
          : "A reply is in progress. Stop is available.";
  const modifierPreviewBaseAvailable =
    !showVoicePrimaryAction &&
    !editingQueueMessage &&
    composerHasUsablePayload &&
    !mutationDisabled;
  const queueModifierAvailable =
    modifierPreviewBaseAvailable &&
    queueMessageDisabled !== true &&
    Boolean(onQueueMessageFromComposer);
  const stashModifierAvailable =
    modifierPreviewBaseAvailable &&
    stashDraftDisabled !== true &&
    Boolean(onStashDraftFromComposer);
  const resolveAvailableDesktopSendModifierMode = useCallback(
    (keys: ComposerSendModifierKeys): DesktopSendModifierMode => {
      const requestedMode = resolveComposerSendModifierAction(keys);
      if (requestedMode === "queue") {
        return queueModifierAvailable ? "queue" : null;
      }
      if (requestedMode === "stash") {
        return stashModifierAvailable ? "stash" : null;
      }
      return null;
    },
    [queueModifierAvailable, stashModifierAvailable],
  );
  const [desktopSendModifierMode, setDesktopSendModifierMode] =
    useState<DesktopSendModifierMode>(null);
  const [desktopSendModifierFocusWithin, setDesktopSendModifierFocusWithin] = useState(false);
  const visibleDesktopSendModifierMode =
    desktopSendModifierFocusWithin &&
    desktopSendModifierMode === "queue" &&
    queueModifierAvailable
      ? "queue"
      : desktopSendModifierFocusWithin &&
          desktopSendModifierMode === "stash" &&
          stashModifierAvailable
        ? "stash"
        : null;
  const visiblePrimaryActionMode = editingQueueMessage ? "save-queue" : visibleDesktopSendModifierMode ?? primaryActionMode;
  const primaryActionLabel = editingQueueMessage ? "Save queued message" :
    visibleDesktopSendModifierMode === "queue"
      ? "Queue message (Command or Ctrl plus Enter)"
      : visibleDesktopSendModifierMode === "stash"
        ? "Stash draft (Command or Ctrl plus Shift plus Enter)"
        : primaryActionMode === "steer"
          ? touchLikeInput ? "Steer current reply" : "Steer current reply (Enter)"
          : sendActionLabel ?? "Send message";
  // On touch, Enter adds a line (the mobile convention, see enterBehavior.ts);
  // the hint said "Enter sends the message" and people waited for a send that
  // never came.
  const primaryActionStatus = editingQueueMessage
    ? touchLikeInput ? "Save returns this message to its place in the queue." : "Enter saves this message in its place in the queue."
    : visibleDesktopSendModifierMode === "queue"
      ? "Queue selected. Press Enter or click to queue the message."
      : visibleDesktopSendModifierMode === "stash"
        ? "Stash selected. Press Enter or click to stash the draft."
        : primaryActionBlockedStatus
          ? primaryActionBlockedStatus
          : touchLikeInput
            ? primaryActionMode === "steer"
              ? "Enter adds a new line. The send button steers the current reply."
              : sendActionLabel ? `Enter adds a new line. ${sendActionLabel}.` : "Enter adds a new line. The send button sends the message."
            : primaryActionMode === "steer"
              ? "Enter steers the current reply."
              : sendActionLabel ? `Enter: ${sendActionLabel}.` : "Enter sends the message.";
  // Hold-to-talk must keep the same microphone DOM node from press through
  // release. The richer active strip is reserved for tap/continuous modes;
  // hold mode communicates activity on the stable button itself.
  const showVoiceActiveStrip =
    showVoicePrimaryAction &&
    showVoiceSecondaryStatus &&
    voiceConversationActionStripProps.voiceInteractionMode !== "hold";
  const showActiveGoal =
    activeGoal !== null &&
    (activeGoal.status === "active" ||
      activeGoal.status === "paused" ||
      activeGoal.status === "blocked");
  const goalHealthTone = activeGoalHealth?.tone ?? "active";
  const goalStatusPillTone = resolveGoalStatusPillTone(goalHealthTone);
  const goalMarkerClass =
    goalHealthTone === "blocked"
      ? "bg-rose-50 text-rose-700 dark:bg-rose-400/10 dark:text-rose-200"
      : goalHealthTone === "warning"
        ? "bg-amber-50 text-amber-700 dark:bg-amber-400/10 dark:text-amber-200"
        : goalHealthTone === "paused"
          ? "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
          : "bg-primary-50 text-primary-700 dark:bg-primary-400/10 dark:text-primary-200";
  const sendPressHandledRef = useRef(false);
  const [goalDetailsExpanded, setGoalDetailsExpanded] = useState(false);
  const [openSavedMessagePanel, setOpenSavedMessagePanel] = useState<OpenSavedMessagePanel>(
    queueExpandedFromParent ? "queue" : null,
  );
  const [queueDragActive, setQueueDragActive] = useState(false);
  const stashTrayTriggerRef = useRef<HTMLButtonElement | null>(null);
  const toolbarQueueRef = useRef<HTMLButtonElement | null>(null);
  const queueTriggerRef = queuePreviewRef ?? toolbarQueueRef;
  const joinedToolbarRef = useRef<HTMLDivElement | null>(null);
  const savedMessageDialogRef = useRef<HTMLDivElement | null>(null);
  const savedMessagePopoverContentRef = useRef<HTMLDivElement | null>(null);
  const savedMessagePopoverHadFocusRef = useRef(false);
  const goalDetail =
    normalizeConversationGoalProgressSummaryForDisplay(activeGoalHealth?.detail) ?? "";
  const hasGoalDetails = goalDetail.length > 0;
  const goalDetailsId = activeGoal ? `chat-active-goal-details-${activeGoal.id}` : undefined;
  const goalDetailsToggleLabel = goalDetailsExpanded
    ? "Hide goal details"
    : "Show goal details";
  const showGoalStatusWarningIcon =
    goalHealthTone === "blocked" || goalHealthTone === "warning";
  const showGoalHelpAction = goalHealthTone === "blocked";
  // Chat and Browser keep the editor and controls in the same positions.
  const composerInlineControlsInTextRow = !showVoiceActiveStrip;
  // Whole views can share the input row. Keep an explicit target, a selection
  // or a warning in view even when the editor only has room for icons.
  const inlinePicker = composerInlineControlsInTextRow && artifactPicker &&
    (!artifactPicker.selected || (artifactPicker.awareness?.mode === "auto" && !artifactPicker.selected.detail));
  const picker = artifactPicker && <ComposerArtifactPicker key={artifactPicker.scope} {...artifactPicker} compact={inlinePicker} />;
  const artifactControl = inlinePicker ? null : picker ?? restoredArtifactNotice;
  const showQueueIcon = !queuePreviewRef && queuedMessageCount > 0 && !queueEditingItem;
  const showSavedMessageControls = Boolean(stashTrayProps?.stashes.length || showQueueIcon || queueEditingItem);
  const compactLayout = useCompactComposerLayout(
    formRef, composerOverlayRef, compactBrowserViewport && composerInlineControlsInTextRow && !draftExpanded, visibleViewport.height,
  );
  // Reserve space for a restored draft or queue before ResizeObserver runs.
  // Changing transcript padding inside its callback can trigger another resize.
  useLayoutEffect(() => {
    onCompactLayoutChange?.();
  }, [compactLayout, onCompactLayoutChange, showSavedMessageControls]);
  const mobileChatsNavigation = showComposerNavigationButton && composerNavigationDestination === "chats";
  const compactNavigationLayout = showComposerNavigationButton && composerNavigationDestination !== "drawer";
  const menuOnRight = compactNavigationLayout && !mobileChatDock;
  const foldSuggestionIntoMenu = showMobileGhostSuggestionAcceptButton;
  const imageUploadDisabled =
    mutationDisabled || editingQueueMessage || sendingAttachment || onboardingInputLocked || Boolean(imageUploadUnavailableReason);
  const sendingImageCount = imageAttachments.filter((attachment) => attachment.sending && !attachment.page).length;
  const sendingPageCount = imageAttachments.filter((attachment) => attachment.sending && attachment.page).length;

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const sendModifierFocusIsWithin = (element: Element | null) => {
      const composer = composerOverlayRef.current;
      if (!composer || !element || !composer.contains(element)) {
        return false;
      }
      return Boolean(
        element.closest('[data-testid="chat-input"], [data-testid="chat-send-button"]'),
      );
    };
    const updatePreview = (event: KeyboardEvent) => {
      const focusWithin = sendModifierFocusIsWithin(document.activeElement);
      setDesktopSendModifierFocusWithin(focusWithin);
      setDesktopSendModifierMode(
        focusWithin && !composerMenuIsOpen()
          ? resolveAvailableDesktopSendModifierMode(event)
          : null,
      );
    };
    const clearPreview = () => {
      setDesktopSendModifierFocusWithin(false);
      setDesktopSendModifierMode(null);
    };
    const handleFocusIn = (event: FocusEvent) => {
      setDesktopSendModifierFocusWithin(sendModifierFocusIsWithin(event.target as Element | null));
    };
    const handleFocusOut = (event: FocusEvent) => {
      if (!sendModifierFocusIsWithin(event.relatedTarget as Element | null)) {
        clearPreview();
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        clearPreview();
      }
    };
    // Lexical may consume editor keyboard events during bubbling. Observe the
    // modifiers in capture so the button preview still reflects the physical
    // keys the user is holding.
    window.addEventListener("keydown", updatePreview, true);
    window.addEventListener("keyup", updatePreview, true);
    window.addEventListener("blur", clearPreview);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("keydown", updatePreview, true);
      window.removeEventListener("keyup", updatePreview, true);
      window.removeEventListener("blur", clearPreview);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [composerOverlayRef, resolveAvailableDesktopSendModifierMode]);

  useEffect(() => {
    setGoalDetailsExpanded(false);
  }, [activeGoal?.id]);

  useEffect(() => {
    setGoalDetailsExpanded(false);
  }, [goalDetailsCollapseToken]);

  useEffect(() => {
    if (queueEditingItem) {
      setOpenSavedMessagePanel(null);
      return;
    }
    if (queueExpandedFromParent) {
      setOpenSavedMessagePanel("queue");
      return;
    }
    setOpenSavedMessagePanel((current) => (current === "queue" ? null : current));
  }, [queueEditingItem, queueExpandedFromParent]);

  useEffect(() => {
    if (openSavedMessagePanel === "stash" && !stashTrayProps?.stashes.length) {
      const shouldFocusComposer =
        savedMessagePopoverHadFocusRef.current ||
        (typeof document !== "undefined" &&
          savedMessagePopoverContentRef.current?.contains(document.activeElement));
      savedMessagePopoverHadFocusRef.current = false;
      setOpenSavedMessagePanel(null);
      if (shouldFocusComposer) {
        restoreFocusAfterSavedMessagePanel(
          () => chatInputRef.current?.focus(),
          savedMessagePopoverContentRef.current,
        );
      }
    }
  }, [chatInputRef, openSavedMessagePanel, stashTrayProps?.stashes.length]);

  useEffect(() => {
    if (openSavedMessagePanel !== "queue" || queuedMessageCount > 0) {
      return;
    }
    const shouldFocusComposer =
      savedMessagePopoverHadFocusRef.current ||
      (typeof document !== "undefined" &&
        savedMessagePopoverContentRef.current?.contains(document.activeElement));
    savedMessagePopoverHadFocusRef.current = false;
    setOpenSavedMessagePanel(null);
    if (queueExpandedFromParent) {
      onToggleQueueExpanded?.();
    }
    if (shouldFocusComposer) {
      restoreFocusAfterSavedMessagePanel(
        () => chatInputRef.current?.focus(),
        savedMessagePopoverContentRef.current,
      );
    }
  }, [
    chatInputRef,
    onToggleQueueExpanded,
    openSavedMessagePanel,
    queuedMessageCount,
    queueExpandedFromParent,
  ]);

  const setExternalQueueExpanded = useCallback(
    (nextExpanded: boolean) => {
      if (queueExpandedFromParent !== nextExpanded) {
        onToggleQueueExpanded?.();
      }
    },
    [onToggleQueueExpanded, queueExpandedFromParent],
  );

  const handleStashTrayExpandedChange = useCallback(
    (nextExpanded: boolean) => {
      if (nextExpanded) {
        setExternalQueueExpanded(false);
        setOpenSavedMessagePanel("stash");
        return;
      }
      setOpenSavedMessagePanel((current) => (current === "stash" ? null : current));
    },
    [setExternalQueueExpanded],
  );

  const handleQueuePanelToggle = useCallback(() => {
    const nextExpanded = openSavedMessagePanel !== "queue";
    setExternalQueueExpanded(nextExpanded);
    setOpenSavedMessagePanel(nextExpanded ? "queue" : null);
  }, [openSavedMessagePanel, setExternalQueueExpanded]);

  const handleSavedMessagePopoverOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen || openSavedMessagePanel === null) {
        return;
      }
      if (openSavedMessagePanel === "queue") {
        setExternalQueueExpanded(false);
      }
      setOpenSavedMessagePanel(null);
    },
    [openSavedMessagePanel, setExternalQueueExpanded],
  );

  const handleSavedMessagePopoverKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>(
    (event) => {
      if (
        event.key !== "Escape" ||
        openSavedMessagePanel === null ||
        queueDragActive
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const trigger =
        openSavedMessagePanel === "stash"
          ? stashTrayTriggerRef.current
          : queueTriggerRef.current;
      const closedContent = savedMessagePopoverContentRef.current;
      handleSavedMessagePopoverOpenChange(false);
      if (trigger) {
        restoreFocusAfterSavedMessagePanel(() => trigger.focus(), closedContent);
      }
    },
    [handleSavedMessagePopoverOpenChange, openSavedMessagePanel, queueDragActive, queueTriggerRef],
  );

  const handleEditQueuedMessageFromPopover = useCallback(
    (id: string) => {
      setExternalQueueExpanded(false);
      setOpenSavedMessagePanel(null);
      queueSurfaceProps.onEditQueuedMessage(id);
    },
    [queueSurfaceProps, setExternalQueueExpanded],
  );

  const savedMessagePopoverTriggerRef =
    openSavedMessagePanel === "stash" ? stashTrayTriggerRef : queueTriggerRef;

  useEffect(() => {
    if (openSavedMessagePanel === null || typeof document === "undefined") {
      return;
    }
    const ownerDocument =
      savedMessagePopoverTriggerRef.current?.ownerDocument ?? document;
    const handlePointerDown = (event: PointerEvent) => {
      if (queueDragActive) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        stashTrayTriggerRef.current?.contains(target) ||
        queueTriggerRef.current?.contains(target) ||
        savedMessagePopoverContentRef.current?.contains(target)
      ) {
        return;
      }
      handleSavedMessagePopoverOpenChange(false);
    };
    ownerDocument.addEventListener("pointerdown", handlePointerDown, true);
    return () => ownerDocument.removeEventListener("pointerdown", handlePointerDown, true);
  }, [
    handleSavedMessagePopoverOpenChange,
    openSavedMessagePanel,
    queueDragActive,
    queueTriggerRef,
    savedMessagePopoverTriggerRef,
  ]);

  useEffect(() => {
    if (openSavedMessagePanel === null || typeof window === "undefined") {
      return;
    }
    const focusTimer = window.setTimeout(() => {
      const firstAction = savedMessagePopoverContentRef.current?.querySelector<HTMLElement>(
        '[data-testid="chat-send-queue-reorder"]:not([disabled]), [data-testid="chat-send-queue-send-now"]:not([disabled]), [data-testid="chat-send-queue-steer"]:not([disabled]), [data-testid="chat-message-stash-restore"]:not([disabled]), button:not([disabled])',
      );
      (firstAction ?? savedMessageDialogRef.current)?.focus();
    }, 0);
    return () => window.clearTimeout(focusTimer);
  }, [openSavedMessagePanel]);

  const markSendPressHandled = useCallback(() => {
    sendPressHandledRef.current = true;
    if (typeof window === "undefined") {
      sendPressHandledRef.current = false;
      return;
    }
    window.setTimeout(() => {
      sendPressHandledRef.current = false;
    }, 0);
  }, []);

  const handleTouchSendModeOutcome = useCallback(
    (outcome: TouchSendModePickerOutcome) => {
      if (outcome.type === "none" || outcome.type === "tap") {
        return;
      }
      // The pointer-up and its synthetic click share one browser task. Reuse
      // the normal one-task duplicate guard so this hold consumes only that
      // activation, never a legitimate follow-up tap.
      markSendPressHandled();
      if (outcome.type !== "commit") {
        return;
      }
      if (outcome.mode === "queue") {
        onQueueMessageFromComposer?.();
        return;
      }
      if (outcome.mode === "stash") {
        onStashDraftFromComposer?.();
        return;
      }
      onSendButtonPress?.({ pointerType: "touch" } as never);
    },
    [
      markSendPressHandled,
      onQueueMessageFromComposer,
      onSendButtonPress,
      onStashDraftFromComposer,
    ],
  );

  const touchSendModePicker = useTouchSendModePicker({
    keyboardOpen: nativeKeyboardOpen,
    primaryMode: primaryActionMode,
    primaryDisabled: mutationDisabled || sendButtonDisabled,
    queueDisabled:
      mutationDisabled ||
      queueMessageDisabled === true ||
      !onQueueMessageFromComposer,
    stashDisabled:
      mutationDisabled ||
      stashDraftDisabled === true ||
      !onStashDraftFromComposer,
    onOutcome: handleTouchSendModeOutcome,
  });

  const handleSendPress = useCallback<NonNullable<ComponentProps<typeof IconButton>["onPress"]>>(
    (event) => {
      if (sendPressHandledRef.current) {
        return;
      }
      markSendPressHandled();
      if (editingQueueMessage) {
        queueSurfaceProps.onRequeueEditedMessage();
        return;
      }
      if (event.pointerType !== "touch") {
        const eventModifierMode = resolveAvailableDesktopSendModifierMode(event);
        const modifierMode =
          eventModifierMode === visibleDesktopSendModifierMode
            ? visibleDesktopSendModifierMode
            : null;
        if (modifierMode === "queue") {
          onQueueMessageFromComposer?.();
          return;
        }
        if (modifierMode === "stash") {
          onStashDraftFromComposer?.();
          return;
        }
      }
      onSendButtonPress?.(event);
    },
    [
      editingQueueMessage,
      queueSurfaceProps,
      markSendPressHandled,
      onQueueMessageFromComposer,
      onSendButtonPress,
      onStashDraftFromComposer,
      resolveAvailableDesktopSendModifierMode,
      visibleDesktopSendModifierMode,
    ],
  );

  const handleSendClick = useCallback<NonNullable<ComponentProps<typeof IconButton>["onClick"]>>(
    (event) => {
      if (sendPressHandledRef.current) {
        return;
      }
      event.preventDefault();
      if (editingQueueMessage) {
        if (!queueSurfaceProps.mutationDisabled && !sendingAttachment && chatInputProps.value.trim()) queueSurfaceProps.onRequeueEditedMessage();
        return;
      }
      const eventModifierMode = resolveAvailableDesktopSendModifierMode(event);
      const modifierMode =
        eventModifierMode === visibleDesktopSendModifierMode
          ? visibleDesktopSendModifierMode
          : null;
      if (modifierMode === "queue") {
        onQueueMessageFromComposer?.();
        return;
      }
      if (modifierMode === "stash") {
        onStashDraftFromComposer?.();
        return;
      }
      if (sendButtonDisabled) {
        return;
      }
      onSendButtonPress?.({ pointerType: "mouse" } as never);
    },
    [
      editingQueueMessage,
      queueSurfaceProps,
      sendingAttachment,
      chatInputProps.value,
      onQueueMessageFromComposer,
      onSendButtonPress,
      onStashDraftFromComposer,
      resolveAvailableDesktopSendModifierMode,
      sendButtonDisabled,
      visibleDesktopSendModifierMode,
    ],
  );
  const toggleGoalDetails = useCallback(() => {
    if (!hasGoalDetails) {
      return;
    }
    setGoalDetailsExpanded((current) => !current);
  }, [hasGoalDetails]);
  const handleHelpUnblockGoal = useCallback<NonNullable<ComponentProps<typeof Button>["onClick"]>>(
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      setGoalDetailsExpanded(false);
      if (typeof window === "undefined") {
        onHelpUnblockGoal();
        return;
      }
      window.setTimeout(() => {
        onHelpUnblockGoal();
      }, 0);
    },
    [onHelpUnblockGoal],
  );

  // Each control is rendered once, with one dress, wherever the row puts it.
  const actionMenuNode = (
    <ComposerActionMenu
      {...composerActionMenuProps}
      continuousTyping={continuousTyping}
      onReturnToDraft={() => chatInputRef.current?.focus()}
      queueDisabled={editingQueueMessage || composerActionMenuProps.queueDisabled}
      stashDisabled={editingQueueMessage || composerActionMenuProps.stashDisabled}
      // An empty draft (no words, no pictures) has nothing to expand.
      onExpandDraft={draftExpanded || !composerHasUsablePayload ? undefined : () => setDraftExpanded(true)}
      mutationDisabled={mutationDisabled}
      onUploadImage={onOpenImagePicker}
      uploadImageDisabled={imageUploadDisabled}
      uploadImageUnavailableReason={imageUploadUnavailableReason}
      onInsertSuggestion={foldSuggestionIntoMenu ? onAcceptGhostSuggestion : undefined}
      onStartVoiceInput={
        voiceInputAvailable && (!showInlineVoiceAction || runStopPlacement === "primary") && voiceConversationActionStripProps.onVoiceTap
          ? handleMenuDictationStart
          : undefined
      }
      voiceInputDisabled={
        voiceConversationActionStripProps.disabled || onboardingInputLocked || accessChecking
      }
      onToggleVoiceReplies={
        voiceConversationActionStripProps.showVoiceRepliesToggle
          ? voiceConversationActionStripProps.onToggleVoiceReplies
          : undefined
      }
      voiceRepliesEnabled={voiceConversationActionStripProps.voiceRepliesEnabled}
      voiceRepliesDisabled={voiceConversationActionStripProps.disabled}
      triggerClassName={composerActionClass}
      triggerIconClassName={composerActionIconClass}
    />
  );
  const switchChats = composerNavigationDestination === "sheet";
  const navigationLabel = mobileChatsNavigation ? composerNavigationLabel : switchChats ? "Switch chats" : "Open navigation";
  const navigationButtonNode = showComposerNavigationButton && !mobileChatDock ? (
    <IconButton
      type="button"
      onPress={onOpenNavigation}
      variant="ghost"
      size="md"
      radius="xl"
      aria-label={navigationLabel}
      title={navigationLabel}
      aria-description={!mobileChatsNavigation && hasUnreadChats ? "Unread chats" : undefined}
      aria-haspopup={mobileChatsNavigation ? undefined : "dialog"}
      data-testid="chat-composer-navigation-button"
      className={composerActionClass}
    >
      <span className="relative flex h-full w-full items-center justify-center">
        {mobileChatsNavigation
          ? <NavArrowLeft className={composerActionIconClass} aria-hidden="true" />
          : switchChats ? <ChatsIcon className={composerActionIconClass} aria-hidden="true" />
          : <Menu className={composerActionIconClass} aria-hidden="true" />}
        {!mobileChatsNavigation && hasUnreadChats ? (
          <span aria-hidden="true" data-testid="chat-composer-navigation-badge"
            className="absolute right-0 top-0 h-2 w-2 rounded-full bg-blue-500 ring-2 ring-white dark:bg-blue-400 dark:ring-[color:var(--color-studio-dark-panel)]" />
        ) : null}
      </span>
    </IconButton>
  ) : null;
  // The mic shares Send's geometry in both its quiet and active states.
  const voiceStripDressProps = {
    actionClassName: composerActionClass,
    actionIconClassName: composerActionIconClass,
  };
  const voiceStripNode = showInlineVoiceAction ? (
    <VoiceConversationActionStrip
      {...voiceConversationActionStripProps}
      {...voiceStripDressProps}
      voiceInteractionMode={effectiveVoiceInteractionMode}
      onVoicePressStart={handleDirectVoicePressStart}
      showVoiceRepliesToggle={false}
    />
  ) : null;
  // Mic and Send share one trailing slot; image upload and dictating into an
  // existing draft remain available in the + menu.
  const sendIconClass = `${composerActionIconClass} transition-colors duration-150 ease-out`;
  const renderSendButton = () =>
    !showInlineVoiceAction ? (
        <IconButton
          type="button"
          {...(editingQueueMessage ? {} : touchSendModePicker.triggerProps)}
          onPress={handleSendPress}
          onClick={handleSendClick}
          isDisabled={
            mutationDisabled ||
            (editingQueueMessage
              ? queueSurfaceProps.mutationDisabled || sendingAttachment || !chatInputProps.value.trim() || imageAttachments.length > 0
              : visibleDesktopSendModifierMode === null && sendButtonDisabled)
          }
          aria-label={primaryActionLabel}
          title={primaryActionLabel}
          style={{ touchAction: "none" }}
          variant={sendButtonVariant === "primary" ? "primary" : "ghost"}
          tone="muted"
          elevation="none"
          size="md"
          radius="xl"
          className={[
            composerActionClass,
            sendingAttachment ? "opacity-70" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-testid="chat-send-button"
          data-send-mode={visiblePrimaryActionMode}
          data-send-rest={sendButtonVariant === "primary" ? "false" : "true"}
          data-send-modifier-preview={
            visibleDesktopSendModifierMode ?? undefined
          }
          data-send-options-open={touchSendModePicker.isOpen ? "true" : "false"}
        >
          <span className="sr-only">{primaryActionLabel}</span>
          {editingQueueMessage ? <Check className={sendIconClass} aria-hidden="true" /> : visibleDesktopSendModifierMode === "queue" ? (
            <TaskList
              className={sendIconClass}
              aria-hidden="true"
              data-testid="chat-queue-action-icon"
            />
          ) : visibleDesktopSendModifierMode === "stash" ? (
            <Bookmark
              className={sendIconClass}
              aria-hidden="true"
              data-testid="chat-stash-action-icon"
            />
          ) : (
            <Send
              className={sendIconClass}
              aria-hidden="true"
              data-testid="chat-send-action-icon"
            />
          )}
        </IconButton>
    ) : null;

  // Where the next message goes, when that is not this chat as usual: in the
  // composer's own row, beside the view switch, so it never floats above the
  // composer over the newest message.
  const contextToken = pendingNewTab ? (
    <ComposerContextToken
      label="New tab for the next message"
      cancelLabel="Cancel new tab"
      onCancel={pendingNewTab.onCancel}
      testId="composer-new-tab"
    />
  ) : null;

  return (
    <>
      <div
        ref={composerOverlayRef}
        className={`chat-composer-reading-area pointer-events-none absolute inset-x-0 bottom-0 z-20 transition-transform duration-200 ease-out motion-reduce:transition-none ${
          composerHidden ? "translate-y-full" : dockRetracted ? "translate-y-12" : "translate-y-0"
        } ${draftExpanded ? "top-0 pt-2" : ""} ${belowWebPage ? DARK_CANVAS_CLASS : ""}`}
        data-testid="chat-composer-overlay"
        data-expanded={draftExpanded || undefined}
        data-browser-session-safe-zone="true"
        style={{ width: overlayWidth }}
      >
        {showLatestBar ? (
          <div
            className={`chat-latest-bar absolute inset-x-0 bottom-full flex justify-center pt-2 transition-[padding] duration-200 ease-out ${
              composerHidden && !panelOwnsSafeArea ? "pb-[max(var(--instafy-safe-area-inset-bottom),0.5rem)]" : "pb-2"
            }`}
            style={{ marginInlineEnd: gutter }}
          >
            {latestAction}
          </div>
        ) : null}
        <div
          className={draftExpanded ? "h-full min-h-0" : showLatestBar ? "chat-latest-base" : belowWebPage ? "pt-2"
            : "bg-[var(--studio-working-surface)] bg-clip-content"}
          style={showLatestBar ? { marginInlineEnd: gutter } : { paddingInlineEnd: gutter }}
        >
        <form
          ref={formRef}
          onSubmit={onSubmit}
          onKeyDown={(event) => {
            if (draftExpanded && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && !composerMenuIsOpen()) {
              event.preventDefault();
              event.stopPropagation();
              setDraftExpanded(false);
            }
          }}
          className={`chat-composer-form chat-composer-reading-column chat-reading-inset pointer-events-none ${CHAT_COMPOSER_COLUMN_CLASS_NAME} ${draftExpanded ? "h-full min-h-0" : ""}`}
          style={{
            "--chat-composer-viewport-height": `${visibleViewport.height}px`,
            "--chat-composer-pane-height": compactLayout.paneHeight ? `${compactLayout.paneHeight}px` : undefined,
            paddingBottom: nativeKeyboardOpen || panelOwnsSafeArea
              ? "0.5rem"
              : "max(var(--instafy-safe-area-inset-bottom), 0.5rem)",
          } as CSSProperties}
        >
          {/* Only visible composer content catches input. The reading
              gutters let wheel/touch scrolling reach the transcript below. */}
          <div ref={composerContentRef} className={`pointer-events-auto ${draftExpanded ? "flex h-full min-h-0 flex-col gap-2" : "space-y-2"}`}>
            {replyContext}
            {showActiveGoal && !draftExpanded ? (
              <Surface
                tone="subtle"
                radius="2xl"
                shadow="none"
                className={`@container/goal pointer-events-auto flex min-w-0 flex-col gap-2 px-3 py-2 ${
                  compactBrowserViewport ? "mx-2" : "mx-1 sm:mx-2"
                }`}
                data-testid="chat-active-goal"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span
                    className={`flex h-7 w-7 flex-none items-center justify-center rounded-full ${goalMarkerClass}`}
                    aria-label="Goal"
                    title="Goal"
                  >
                    <Archery className="h-4 w-4" aria-hidden="true" />
                  </span>
                  {hasGoalDetails ? (
                    <Button
                      type="button"
                      preset="inline"
                      variant="ghost"
                      tone="muted"
                      aria-controls={goalDetailsId}
                      aria-expanded={goalDetailsExpanded}
                      onClick={toggleGoalDetails}
                      className="min-w-0 flex-1 justify-start text-left"
                      data-testid="chat-active-goal-summary"
                    >
                      <span className="min-w-0 flex-1">
                        <Text as="span" variant="bodyStrong" tone="secondary" className="block truncate">
                          {activeGoal.objective}
                        </Text>
                        {/* Follows the button's muted tone, which darkens on its
                            slate-100 hover where plain muted text reads 4.39:1. */}
                        <Text as="span" variant="caption" tone="inherit" className="block truncate">
                          {goalDetail}
                        </Text>
                        {activeGoalHealth && activeGoalHealth.turnCount > 0 ? (
                          <span className="mt-1 block h-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                            <span
                              className={`block h-full rounded-full ${
                                goalHealthTone === "blocked"
                                  ? "bg-rose-500"
                                  : goalHealthTone === "warning"
                                    ? "bg-amber-500"
                                    : "bg-primary-500"
                              }`}
                              style={{ width: `${Math.max(4, activeGoalHealth.progressRatio * 100)}%` }}
                            />
                          </span>
                        ) : null}
                      </span>
                    </Button>
                  ) : (
                    <span className="min-w-0 flex-1">
                      <Text as="span" variant="bodyStrong" tone="secondary" className="block truncate">
                        {activeGoal.objective}
                      </Text>
                      {activeGoalHealth && activeGoalHealth.turnCount > 0 ? (
                        <span className="mt-1 block h-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                          <span
                            className={`block h-full rounded-full ${
                              goalHealthTone === "blocked"
                                ? "bg-rose-500"
                                : goalHealthTone === "warning"
                                  ? "bg-amber-500"
                                  : "bg-primary-500"
                            }`}
                            style={{ width: `${Math.max(4, activeGoalHealth.progressRatio * 100)}%` }}
                          />
                        </span>
                      ) : null}
                    </span>
                  )}
                  {activeGoalHealth ? (
                    hasGoalDetails ? (
                      <StatusPillButton
                        type="button"
                        aria-controls={goalDetailsId}
                        aria-expanded={goalDetailsExpanded}
                        aria-label={`${goalDetailsToggleLabel}: ${activeGoalHealth.label}`}
                        onClick={toggleGoalDetails}
                        className="flex-none"
                        tone={goalStatusPillTone}
                        icon={showGoalStatusWarningIcon ? WarningTriangle : null}
                      >
                        {activeGoalHealth.label}
                      </StatusPillButton>
                    ) : (
                      <StatusPill
                        className="flex-none"
                        tone={goalStatusPillTone}
                        icon={showGoalStatusWarningIcon ? WarningTriangle : null}
                      >
                        {activeGoalHealth.label}
                      </StatusPill>
                    )
                  ) : null}
                  <div className="flex flex-none basis-full items-center justify-end gap-2 @[32rem]/goal:basis-auto">
                    {hasGoalDetails ? (
                      <IconButton
                        aria-controls={goalDetailsId}
                        aria-expanded={goalDetailsExpanded}
                        aria-label={goalDetailsToggleLabel}
                        title={goalDetailsToggleLabel}
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={toggleGoalDetails}
                        tone="muted"
                      >
                        <NavArrowDown
                          className={`h-4 w-4 transition-transform ${goalDetailsExpanded ? "rotate-180" : ""}`}
                          aria-hidden="true"
                        />
                      </IconButton>
                    ) : null}
                    {activeGoal.status === "active" ? (
                      <IconButton
                        aria-label="Pause goal"
                        title="Pause goal"
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={onPauseGoal}
                        isDisabled={mutationDisabled}
                        tone="muted"
                      >
                        <Pause className="h-4 w-4" aria-hidden="true" />
                      </IconButton>
                    ) : (
                      <IconButton
                        aria-label="Resume goal"
                        title="Resume goal"
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={onResumeGoal}
                        isDisabled={mutationDisabled}
                        tone="accent"
                      >
                        <Play className="h-4 w-4" aria-hidden="true" />
                      </IconButton>
                    )}
                    <IconButton
                      aria-label="Clear goal"
                      title="Clear goal"
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={onClearGoal}
                      isDisabled={mutationDisabled}
                      tone="danger"
                    >
                      <Xmark className="h-4 w-4" aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
                {hasGoalDetails && goalDetailsExpanded ? (
                  <div
                    id={goalDetailsId}
                    data-testid="chat-active-goal-details"
                    className="px-3 py-2"
                  >
                    <Text variant="caption" tone="muted">{goalDetail}</Text>
                    {showGoalHelpAction ? (
                      <Button
                        type="button"
                        onClick={handleHelpUnblockGoal}
                        isDisabled={mutationDisabled}
                        preset="inline"
                        variant="outline"
                        className="mt-2"
                      >
                        Help unblock
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </Surface>
            ) : null}
            {accessNotice ? (
              <Surface
                tone="warning"
                radius="xl"
                shadow="none"
                className={`${ACCESS_NOTICE_LAYOUT} ${
                  blockedInputFlash ? ACCESS_NOTICE_ATTENTION : ""
                }`}
                data-testid="project-read-only-notice"
                role="status"
              >
                <Text as="div" variant="caption" tone="warning" className="flex items-start gap-2">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{accessNotice}</span>
                </Text>
              </Surface>
            ) : accessChecking ? (
              <AccessCheckingNotice flash={blockedInputFlash} />
            ) : null}
            {silenceHintProps ? <OctoSilenceHint {...silenceHintProps} /> : null}
            <Surface
              preset="composer"
              radius="none"
              className={`chat-composer-surface flex flex-col overflow-hidden p-1.5 ${draftExpanded ? "min-h-0 flex-1" : ""}`}
              data-compact-navigation={compactNavigationLayout ? "true" : undefined}
              style={{ "--chat-composer-viewport-height": `${visibleViewport.height}px` } as CSSProperties}
              data-testid="chat-composer-surface"
            >
              {contextToken || viewNavigation || artifactControl || showSavedMessageControls ? (
                <div
                  ref={joinedToolbarRef}
                  className="chat-composer-toolbar flex min-w-0 flex-wrap items-center gap-2 px-1 pb-1"
                  data-testid="chat-composer-joined-toolbar"
                >
                  {contextToken}
                  {artifactControl}
                  {/* Wrap the saved controls before squeezing the view labels into
                      an overflowing strip (font metrics vary across platforms). */}
                  {viewNavigation ? <div className="chat-composer-views min-w-0 max-w-full flex-auto">{viewNavigation}</div> : null}
                  {showSavedMessageControls ? (
                    <div
                      role="group"
                      aria-label="Saved messages"
                      className={`ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 ${queueEditingItem ? "w-full" : "shrink-0"}`}
                      data-testid="chat-saved-message-controls"
                    >
                      {stashTrayProps && !queueEditingItem ? (
                        <div className="contents" data-testid="chat-message-stashes">
                          <ChatMessageStashTrigger
                            count={stashTrayProps.stashes.length}
                            expanded={openSavedMessagePanel === "stash"}
                            onExpandedChange={handleStashTrayExpandedChange}
                            triggerRef={stashTrayTriggerRef}
                          />
                        </div>
                      ) : null}
                      {showQueueIcon ? (
                        <div className="contents" data-testid="chat-send-queue">
                          <ChatSendQueueTrigger
                            totalQueuedCount={queuedMessageCount}
                            chatSendQueueDisplay={queueSurfaceProps.chatSendQueueDisplay}
                            collapsedQueuedMessageSummary={queueSurfaceProps.collapsedQueuedMessageSummary}
                            expanded={openSavedMessagePanel === "queue"}
                            onToggleExpanded={handleQueuePanelToggle}
                            triggerRef={queueTriggerRef}
                          />
                        </div>
                      ) : null}
                      {openSavedMessagePanel !== "stash" && stashTrayProps?.stashes.length && !queueEditingItem ? (
                        <span id={CHAT_MESSAGE_STASH_PANEL_ID} hidden />
                      ) : null}
                      {queueEditingItem ? (
                        <div
                          className="contents"
                          data-testid="chat-send-queue"
                        >
                          <ChatSendQueuePanel
                            {...queueSurfaceProps}
                            chatSendQueueExpanded={false}
                            mutationDisabled={mutationDisabled || queueSurfaceProps.mutationDisabled}
                            onToggleExpanded={handleQueuePanelToggle}
                            triggerRef={queueTriggerRef}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {draftExpanded ? (
                <div className="flex shrink-0 items-center justify-between gap-2 px-2 pb-1">
                  <Text as="span" variant="bodyStrong">Draft</Text>
                  {latestAction}
                  <IconButton type="button" variant="ghost" aria-label="Collapse draft"
                    title="Collapse draft" preventFocusOnPress onPress={() => setDraftExpanded(false)}>
                    <Collapse className="h-4 w-4" aria-hidden="true" />
                  </IconButton>
                </div>
              ) : null}
              {imageAttachments.length > 0 ? (
                <Surface
                  tone="muted"
                  radius="xl"
                  shadow="none"
                  className="mb-2 shrink-0 overflow-hidden"
                  aria-busy={sendingImageCount + sendingPageCount > 0 ? true : undefined}
                  data-testid="chat-image-upload-preview"
                >
                  <div
                    className="chat-composer-attachment-list space-y-2 overflow-y-auto p-2"
                    data-expanded={draftExpanded ? "true" : undefined}
                    data-testid="chat-image-upload-list"
                  >
                    {imageAttachments.map((attachment, index) => attachment.page ? (
                      <div
                        key={attachment.id}
                        className={`chat-composer-attachment flex items-center gap-3 ${attachment.sending ? "opacity-60" : ""}`}
                        data-sending={attachment.sending ? "true" : undefined}
                        data-testid="chat-sent-page-attachment"
                      >
                        <Surface
                          tone="muted"
                          radius="lg"
                          shadow="none"
                          className="flex h-12 w-12 shrink-0 items-center justify-center"
                          aria-hidden="true"
                        >
                          <Globe className="h-5 w-5" />
                        </Surface>
                        <div className="chat-composer-attachment-metadata min-w-0 flex-1">
                          <Text as="div" variant="captionStrong" tone="secondary" className="truncate" title={attachment.page.url}>
                            {attachment.page.title || attachment.page.host}
                          </Text>
                          <Text as="div" variant="captionSmall" tone="muted" className="truncate">
                            {`Page from ${attachment.page.host} · ${attachment.page.viewer === "personal" ? "This device" : "This space"}'s browser · ${formatAttachmentSize(attachment.file.size)}`}
                          </Text>
                        </div>
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          onPress={() => onRemoveImageAttachment(attachment.id)}
                          isDisabled={Boolean(attachment.sending)}
                          aria-label="Remove page"
                          data-testid="chat-sent-page-remove"
                        >
                          <Xmark className="h-4 w-4" aria-hidden="true" />
                        </IconButton>
                      </div>
                    ) : (
                      <div
                        key={attachment.id}
                        className={`chat-composer-attachment flex items-center gap-3 ${attachment.sending ? "opacity-60" : ""}`}
                        data-sending={attachment.sending ? "true" : undefined}
                      >
                        <AttachmentThumbnail
                          src={attachment.previewUrl}
                          alt={attachment.file.name}
                          size="composer"
                          onPress={() => onOpenImage(attachment.previewUrl, attachment.file.name)}
                          aria-label={`Preview uploaded image ${index + 1}`}
                          data-testid={`chat-image-upload-preview-item-${index}`}
                        />
                        <div className="chat-composer-attachment-metadata min-w-0 flex-1">
                          <Text as="div" variant="captionStrong" tone="secondary" className="truncate">
                            {attachment.file.name}
                          </Text>
                          <Text as="div" variant="captionSmall" tone="muted">
                            {formatAttachmentSize(attachment.file.size)}
                          </Text>
                        </div>
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          onPress={() => onRemoveImageAttachment(attachment.id)}
                          isDisabled={Boolean(attachment.sending)}
                          aria-label="Remove image"
                          data-testid="chat-image-upload-remove"
                        >
                          <Xmark className="h-4 w-4" aria-hidden="true" />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                  {/* Keep sending progress visible below the scrolling previews. The
                      always-mounted live region announces when an upload starts. */}
                  <Text
                    as="div"
                    role="status"
                    aria-live="polite"
                    variant="caption"
                    tone="muted"
                    className={sendingImageCount + sendingPageCount > 0 ? "p-2" : "sr-only"}
                    data-testid="chat-image-upload-status"
                  >
                    {sendingImageCount + sendingPageCount > 0 ? describeSendingImages(sendingImageCount, sendingPageCount) : ""}
                  </Text>
                </Surface>
              ) : null}
              <span
                role="status"
                aria-atomic="true"
                aria-live="polite"
                className="sr-only"
                data-testid="chat-primary-action-status"
              >
                {runStopPlacement === "primary"
                  ? runStopPrimaryStatus
                  : showInlineVoiceAction
                  ? voiceCaptureInProgress
                    ? ""
                    : "Voice input is available. Type a message to send."
                  : primaryActionStatus}
              </span>
              {/* The editor stays mounted while the primary slot switches from
                  mic to Send. Controls stay bottom-aligned as the text grows. */}
              <div
                className={`relative ${draftExpanded ? "grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)_auto] gap-1" : `flex items-end ${composerInlineControlsInTextRow ? "chat-composer-text-row--inline" : ""} ${compactNavigationLayout ? "gap-1" : "gap-2"}`}`}
                data-testid="chat-composer-text-row"
                data-multiline={compactLayout.multiline || continuousTyping?.enabled || undefined}
                onDragOver={onDragOver}
                onDrop={onDrop}
              >
                {composerInlineControlsInTextRow ? (
                  <div
                    className={`chat-composer-leading-controls flex flex-none items-center gap-0.5 ${draftExpanded ? "col-start-1 row-start-2" : ""}`}
                    data-testid="chat-composer-leading-controls"
                  >
                    {navigationButtonNode}
                    {!menuOnRight ? actionMenuNode : null}
                  </div>
                ) : null}
                <div
                  className={`chat-composer-editor ${
                    draftExpanded
                      ? "col-span-3 row-start-1 h-full min-h-0 min-w-0 px-2"
                      : composerInlineControlsInTextRow
                      ? COMPOSER_EDITOR_WRAPPER_CLASS
                      : "min-w-0 flex-1"
                  }`}
                >
                  <ChatInput
                    ref={chatInputRef}
                    {...chatInputProps}
                    continuousTyping={continuousTyping?.enabled}
                    pendingPrefix={
                      continuousTyping?.enabled &&
                      (continuousTyping.phase === "pending" || continuousTyping.phase === "sending")
                        ? continuousTyping.prefix
                        : null
                    }
                    compact={false}
                    compactViewport={compactBrowserViewport}
                    compactTextHeight={compactLayout.textHeight}
                    expanded={draftExpanded}
                    readOnly={mutationDisabled || accessChecking}
                    onReadOnlyKeyDown={handleReadOnlyKeyDown}
                  />
                </div>
                {composerInlineControlsInTextRow ? (
                  <div
                    className={`chat-composer-trailing-controls flex flex-none items-center justify-end gap-0.5 ${draftExpanded ? "col-start-3 row-start-2" : ""}`}
                    data-testid="chat-composer-trailing-controls"
                  >
                    {continuousTyping?.enabled && (
                      <ContinuousTypingStatus
                        {...continuousTyping}
                        anchorRef={draftExpanded ? undefined : composerContentRef}
                        buttonClassName={composerActionClass}
                      />
                    )}
                    {inlinePicker ? picker : null}
                    {menuOnRight ? actionMenuNode : null}
                    <ChatComposerRunActions {...runStopActionProps}
                      primaryAction={<>{voiceStripNode}{renderSendButton()}</>} />
                  </div>
                ) : null}
              </div>
              {composerRunStopController && runStopPlacement !== "hidden" ? (
                <ChatRunStopFeedback controller={composerRunStopController} />
              ) : null}
              <input
                ref={imageInputRef}
                type="file"
                accept={CHAT_IMAGE_ACCEPT}
                multiple
                disabled={Boolean(imageUploadUnavailableReason)}
                onChange={onImageInputChange}
                className="hidden"
                data-testid="chat-image-upload-input"
              />
              {showVoiceStatus ? (
                <div
                  data-testid="chat-voice-input-status"
                  role="status"
                  aria-live="polite"
                  className="sr-only"
                >
                  {displayedVoiceStatusMessage}
                </div>
              ) : null}
              {providerTriggerNoticeProps ? <ProviderTriggerNotice {...providerTriggerNoticeProps} /> : null}
              {showVoiceActiveStrip ? (
                <div className="pt-1.5">
                  <div className="space-y-2">
                    <Surface
                      tone="muted"
                      radius="2xl"
                      shadow="none"
                      className="flex min-h-14 items-center justify-between gap-3 px-3 py-2"
                      data-testid="chat-voice-active-strip"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <RecordingIndicator presentation="strip" />
                        <Text
                          as="div"
                          variant="bodyStrong"
                          tone="secondary"
                          className="min-w-0 truncate"
                          data-testid="chat-voice-active-strip-status"
                        >
                          {displayedVoiceStatusMessage}
                        </Text>
                      </div>
                      <div className="flex flex-none items-center gap-1.5 sm:gap-2">
                        <ChatComposerRunActions {...runStopActionProps} voiceCaptureInProgress
                          primaryAction={<VoiceConversationActionStrip
                            {...voiceConversationActionStripProps}
                            {...voiceStripDressProps}
                            voiceInteractionMode={effectiveVoiceInteractionMode}
                            onVoicePressStart={handleDirectVoicePressStart}
                            showVoiceRepliesToggle={false}
                          />} />
                      </div>
                    </Surface>
                  </div>
                </div>
              ) : null}
            </Surface>
          </div>
          {/* Slide by the dock's height while reading. Removing the row would
              shrink the transcript's measured scroll range during the drag. */}
          {dock ? <div className={dockRetracted ? "invisible" : undefined}>{dock}</div> : null}
        </form>
        </div>
        {queuedMessageCount > 0 && !queueEditingItem && openSavedMessagePanel !== "queue" ? (
          <span id={CHAT_SEND_QUEUE_ITEMS_ID} hidden />
        ) : null}
        {openSavedMessagePanel !== null && !queueEditingItem ? (
          <ComposerMessagePopover
            key={openSavedMessagePanel}
            triggerRef={openSavedMessagePanel === "stash" ? stashTrayTriggerRef : queuePreviewRef ? formRef : joinedToolbarRef}
            isOpen
            onOpenChange={handleSavedMessagePopoverOpenChange}
            isNonModal
            presentation={openSavedMessagePanel === "queue" ? "bubbles" : "list"}
            isKeyboardDismissDisabled={queueDragActive}
            data-testid="chat-saved-message-popover"
          >
            <div
              ref={savedMessageDialogRef}
              role="dialog"
              aria-label={
                openSavedMessagePanel === "stash" ? "Stashed drafts" : "Queued messages"
              }
              tabIndex={-1}
              className="outline-none"
              onFocusCapture={() => {
                savedMessagePopoverHadFocusRef.current = true;
              }}
            >
              <div
                ref={savedMessagePopoverContentRef}
                onKeyDown={handleSavedMessagePopoverKeyDown}
              >
                {openSavedMessagePanel === "stash" && stashTrayProps ? (
                  <ChatMessageStashPanel
                    stashes={stashTrayProps.stashes}
                    restoredStashId={stashTrayProps.restoredStashId}
                    busy={stashTrayProps.busy}
                    onRestore={(stash) => {
                      stashTrayProps.onRestore(stash);
                      handleStashTrayExpandedChange(false);
                    }}
                    onDelete={stashTrayProps.onDelete}
                  />
                ) : (
                  <ChatSendQueuePanel
                    {...queueSurfaceProps}
                    chatSendQueueExpanded
                    mutationDisabled={mutationDisabled || queueSurfaceProps.mutationDisabled}
                    reorderDisabled={
                      mutationDisabled || queueSurfaceProps.mutationDisabled || queueSurfaceProps.reorderDisabled
                    }
                    onDraggingChange={setQueueDragActive}
                    onToggleExpanded={handleQueuePanelToggle}
                    onEditQueuedMessage={handleEditQueuedMessageFromPopover}
                    triggerRef={queueTriggerRef}
                  />
                )}
              </div>
            </div>
          </ComposerMessagePopover>
        ) : null}
        <ComposerInviteModal {...inviteModalProps} />
        {touchSendModePicker.overlay}
      </div>
    </>
  );
}
