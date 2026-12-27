import { ChatRunStopNotice } from "./ChatRunStopNotice";
import { ChatRuntimeActivityContext } from "./chatRuntimeActivityContext";
import {
  type ClipboardEvent as ReactClipboardEvent,
  type ComponentProps,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Archery, Globe, MoreHoriz, WarningTriangle } from "iconoir-react";
import { AttachmentThumbnail } from "../../../components/AttachmentThumbnail";
import { Button } from "../../../components/Button";
import { OWN_MESSAGE_BUBBLE_CLASS } from "../../../components/messageStyles";
import { Surface } from "../../../components/Surface";
import { Text } from "../../../components/Text";
import { getSkillImportMessageLabel } from "../../../conversations/conversationAutoTitle";
import { isAutomaticGoalStep } from "../../../conversations/conversationGoals";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { withoutSilentRuns } from "../../../conversations/groupParticipation";
import { downloadChatAttachment, isChatAttachmentStoragePath } from "../../../lib/chatAttachments";
import { useOptionalRuntimeState } from "../../../runtime/RuntimeStateProvider";
import { writeClipboardText } from "../../../runtime/runtimeMenuShared";
import { controllerClient } from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import type { ChatMessage } from "../types";
import { MessageArtifactReference } from "./MessageArtifactReference";
import { ActionRequestOrPreviewEntry } from "./ActionRequestOrPreviewEntry";
import { isBrowserNoticePrompt, isUnsentBrowserNoticePrompt } from "./browserHandBack";
import { CHAT_BUBBLE_MAX_WIDTH } from "./chatBubbleWidth";
import {
  LocalCapabilityInlineEntry,
  ReasoningEntry,
  StatusActivityEntry,
} from "./ChatActivityEntries";
import { AgentJobThreadPreviewLayout } from "./AgentJobThreadPreviewLayout";
import { ChatFileChangeList } from "./ChatFileChangeList";
import { ChoiceQuestionCard } from "./ChoiceQuestionCard";
import { EvidenceReading } from "./EvidenceReading";
import { useReplyChoiceQuestion } from "./choiceQuestionHost";
import { IntegrationRequestEntry, SecretRequestEntry } from "./ChatCredentialRequestEntries";
import { MessageContent } from "./ChatMessageContent";
import { ChatTextAttachment } from "./ChatTextAttachment";
import { ConversationThreadPreviewEntry } from "./ConversationThreadPreviewEntry";
import { MultiAgentPlanEntry } from "./MultiAgentPlanEntry";
import { TimelineEntry } from "./ChatTimelineEntry";
import { promptMetadataRecords, readSteerSendIntent, resolveRunFailurePresentation } from "../../../conversations/runFailurePresentation";
import { extractRunIdFromMetadata } from "./chatAssistantIdentity";
import { extractMessageDetails, getMessageType } from "./chatMessageMetadata";
import { shouldRenderLocalCapabilityStatusAsTimeline } from "./chatMessagePresentation";
import { RunFailureMessageBody, SaveReportDetails, useRunFailureAutoRetryActive } from "./RunFailureNotice";
import { isRuntimeAlertSupersededByStart } from "./runtimeAlertPresentation";
import {
  resolveControllerNoticeActionHandler,
  useControllerNoticeActions,
} from "./ControllerNoticeActions";
import {
  getControllerConversationNoticeKind,
  resolveControllerConversationNoticeContent,
  resolveControllerConversationNoticeLabel,
  resolveControllerConversationNoticeAction,
} from "./controllerConversationNotice";
import { resolveSpineToneFromStatus, ThreadSpine, type ThreadSpineTone } from "./ThreadSpine";
import { buildAgentThreadBranchRows } from "./agentThreadBranchRows";
import { ViewerAgentsContext } from "./viewerAgents";
import { extractThreadRunStatus } from "./threadPreviewHelpers";
import { useAgentJobThreadPreviewState } from "./useAgentJobThreadPreviewState";
import { useAuthorizedImage, useNearViewport } from "./useAuthorizedImage";
import { sanitizeChatMessageCopyEvent } from "./chatSelectionCopy";
import "./ChatIdentityLayout.css";
import { isRecord } from "../../../utils/isRecord";

const { getRawUrl: getWorkspaceFileRawUrl } = controllerClient.workspace.files;
const CHAT_LEFT_SPINE_OFFSET_CLASS = "chat-message-gutter-spine left-[-26px]";

function handleChatMessageCopy(event: ReactClipboardEvent<HTMLDivElement>) {
  sanitizeChatMessageCopyEvent(event.nativeEvent);
}

export type NotchedMessageShellProps = {
  align: "left" | "right";
  messageId?: string;
  testId?: string;
  messageType?: string;
  showNotch?: boolean;
  showStartNotch?: boolean;
  width?: "fit" | "full";
  padding?: "normal" | "none";
  className?: string;
  onPointerDownCapture?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel?: (event: PointerEvent<HTMLDivElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onClickCapture?: (event: MouseEvent<HTMLDivElement>) => void;
  children: ReactNode;
};

export function NotchedMessageShell({
  messageId,
  testId,
  messageType,
  width = "fit",
  padding = "normal",
  className,
  onPointerDownCapture,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onContextMenu,
  onClickCapture,
  children,
}: NotchedMessageShellProps) {
  const widthClassName =
    width === "full"
      ? `w-full ${CHAT_BUBBLE_MAX_WIDTH.messageFull}`
      : `w-fit ${CHAT_BUBBLE_MAX_WIDTH.message}`;
  // No horizontal padding: the shell's left edge IS the chat alignment line —
  // speaker header, body text, and chip rows all start on it (#177).
  const paddingClassName = padding === "none" ? "" : "py-1";

  return (
    <div
      data-testid={testId}
      data-chat-message-id={messageId}
      data-message-type={messageType}
      data-chat-message-copy-root="true"
      className={`chat-message-shell group relative inline-flex ${widthClassName} min-w-0 flex-col items-start ${paddingClassName} text-sm text-slate-700 dark:text-slate-200 ${className ?? ""}`.trim()}
      onCopy={handleChatMessageCopy}
      onPointerDownCapture={onPointerDownCapture}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onContextMenu={onContextMenu}
      onClickCapture={onClickCapture}
    >
      {/*
        Always full width, not just for `width="full"`: the shell above is a
        column flex container with `items-start`, so a cross-axis (width)
        auto-sized flex item ignores the shell's own max-width and grows to
        its content's max-content size instead of wrapping (#207). Giving
        this single content child an explicit width resolves it against the
        shell's already-clamped size, which is what actually makes long
        prose wrap at the shell's max-width instead of overflowing it. Short
        content is unaffected: percentage widths are treated as `auto` when
        the shell itself computes its own fit-content size, so narrow
        bubbles still hug their content exactly as before.
      */}
      <div className="w-full min-w-0">{children}</div>
    </div>
  );
}

type ChatAttachmentDetails = {
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
};

/**
 * An image a message carries: in Storage (`storagePath`), or an older one
 * uploaded into the workspace (`workspacePath`, read through /raw).
 */
type ChatImageAttachmentDescriptor = ChatAttachmentDetails & {
  kind: "image";
  storagePath: string | null;
  workspacePath: string | null;
  previewUrl: string | null;
};

/** A text file a message carries in Storage, such as a merge snapshot. */
type ChatFileAttachmentDescriptor = ChatAttachmentDetails & {
  kind: "file";
  storagePath: string;
};

type ChatAttachmentDescriptor = ChatImageAttachmentDescriptor | ChatFileAttachmentDescriptor;

function readTrimmedString(value: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function parseAttachment(value: unknown): ChatAttachmentDescriptor | null {
  if (!isRecord(value)) {
    return null;
  }
  const kind = typeof value.kind === "string" ? value.kind.trim().toLowerCase() : "";
  if (kind !== "image" && kind !== "file") {
    return null;
  }
  const storagePathRaw = readTrimmedString(value, "storagePath", "storage_path");
  // Only a name of the bucket's own shape is ever downloaded.
  const storagePath = isChatAttachmentStoragePath(storagePathRaw) ? storagePathRaw : null;
  const sizeBytesValue =
    typeof value.sizeBytes === "number"
      ? value.sizeBytes
      : typeof value.size_bytes === "number"
        ? value.size_bytes
        : null;
  const details: ChatAttachmentDetails = {
    fileName: readTrimmedString(value, "fileName", "file_name"),
    mimeType: readTrimmedString(value, "mimeType", "mime_type"),
    sizeBytes:
      typeof sizeBytesValue === "number" && Number.isFinite(sizeBytesValue) && sizeBytesValue >= 0
        ? sizeBytesValue
        : null,
  };
  if (kind === "file") {
    return storagePath ? { kind: "file", storagePath, ...details } : null;
  }
  const workspacePath = readTrimmedString(value, "workspacePath", "workspace_path");
  // Only a local preview: a URL another member wrote into the metadata would
  // make every reader's client fetch it.
  const previewUrlRaw = readTrimmedString(value, "previewUrl");
  const previewUrl = previewUrlRaw && /^(blob:|data:image\/)/i.test(previewUrlRaw) ? previewUrlRaw : null;
  if (!storagePath && !workspacePath && !previewUrl) {
    return null;
  }
  return { kind: "image", storagePath, workspacePath, previewUrl, ...details };
}

export function extractChatAttachments(message: ChatMessage): ChatAttachmentDescriptor[] {
  if (!message.metadata || !isRecord(message.metadata)) {
    return [];
  }
  const metadata = message.metadata as Record<string, unknown>;
  const attachmentsDirect = metadata.attachments;
  const attachments = Array.isArray(attachmentsDirect)
    ? attachmentsDirect
    : (() => {
        const promptMetadata = metadata.prompt_metadata;
        if (isRecord(promptMetadata) && Array.isArray(promptMetadata.attachments)) {
          return promptMetadata.attachments as unknown[];
        }
        const promptMetadataCamel = metadata.promptMetadata;
        if (isRecord(promptMetadataCamel) && Array.isArray(promptMetadataCamel.attachments)) {
          return promptMetadataCamel.attachments as unknown[];
        }
        return null;
      })();

  if (!attachments) {
    return [];
  }

  return attachments
    .map((entry) => parseAttachment(entry))
    .filter((entry): entry is ChatAttachmentDescriptor => entry !== null);
}

function ChatAttachmentImageTile({
  imageUrl,
  alt,
  status,
  onRetry,
  onImageError,
  onOpenImage,
}: {
  imageUrl: string | null;
  alt: string;
  status?: "loading" | "ready" | "unavailable" | "failed";
  onRetry?: () => void;
  onImageError?: () => void;
  onOpenImage?: (src: string, alt: string) => void;
}) {
  if (status === "unavailable") {
    return (
      <Surface tone="muted" radius="lg" shadow="none" role="img" aria-label={`${alt} is unavailable`} title={alt}
        className="flex h-24 w-24 items-center justify-center p-2 text-center" data-testid="chat-image-attachment-unavailable">
        <Text as="span" variant="caption" tone="muted">Image unavailable</Text>
      </Surface>
    );
  }
  if (status === "failed") {
    return (
      <Button type="button" variant="secondary" size="icon" radius="lg" elevation="none" onPress={onRetry}
        aria-label={`Couldn't load ${alt}. Try again`} title={alt} className="h-24 w-24" data-testid="chat-image-attachment-retry">
        <span className="flex flex-col items-center gap-1 p-2 text-center">
          <Text as="span" variant="caption" tone="muted">Couldn't load image</Text>
          <Text as="span" variant="captionStrong">Try again</Text>
        </span>
      </Button>
    );
  }
  if (!imageUrl) {
    return (
      <Surface
        tone="muted"
        radius="lg"
        shadow="none"
        role="img"
        aria-label={`Loading ${alt}`}
        aria-busy="true"
        className="h-24 w-24"
        data-testid="chat-image-attachment-placeholder"
      />
    );
  }

  return (
    <AttachmentThumbnail
      src={imageUrl}
      alt={alt}
      size="message"
      onPress={() => onOpenImage?.(imageUrl, alt)}
      onImageError={onImageError}
      aria-label={`Open ${alt}`}
      data-testid="chat-image-attachment-thumbnail"
    />
  );
}

function ChatMessageStorageImage({
  storagePath,
  alt,
  onOpenImage,
}: {
  storagePath: string;
  alt: string;
  onOpenImage?: (src: string, alt: string) => void;
}) {
  const [nearRef, near] = useNearViewport();
  const { state, retry } = useAuthorizedImage(storagePath, () => downloadChatAttachment(storagePath), near);
  const [unreadableUrl, setUnreadableUrl] = useState<string | null>(null);
  return (
    <div ref={nearRef} className="h-24 w-24">
      <ChatAttachmentImageTile
        imageUrl={state.status === "ready" ? state.url : null}
        status={state.status === "ready" && state.url === unreadableUrl ? "unavailable" : state.status}
        onRetry={retry}
        onImageError={() => { if (state.status === "ready") setUnreadableUrl(state.url); }}
        alt={alt}
        onOpenImage={onOpenImage}
      />
    </div>
  );
}

function ChatMessageWorkspaceImage({
  attachment,
  alt,
  projectId,
  runtimeId,
  onOpenImage,
}: {
  attachment: ChatImageAttachmentDescriptor;
  alt: string;
  projectId: string | null | undefined;
  runtimeId: string | null | undefined;
  onOpenImage?: (src: string, alt: string) => void;
}) {
  const imageKey = `${projectId ?? ""}:${runtimeId ?? ""}:${attachment.workspacePath ?? ""}:${attachment.previewUrl ?? ""}`;
  const [state, setState] = useState<{ key: string; status: "loading" | "ready" | "failed" | "unavailable"; url: string | null }>({
    key: imageKey,
    status: attachment.previewUrl ? "ready" : "loading",
    url: attachment.previewUrl,
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (attachment.previewUrl) {
      setState({ key: imageKey, status: "ready", url: attachment.previewUrl });
      return;
    }
    const path = attachment.workspacePath;
    if (!projectId || !path) {
      setState({ key: imageKey, status: "unavailable", url: null });
      return;
    }
    let cancelled = false;
    setState({ key: imageKey, status: "loading", url: null });
    void (async () => {
      try {
        const rawUrl = await getWorkspaceFileRawUrl({ projectId, path, runtimeId: runtimeId ?? null });
        if (!cancelled) setState({ key: imageKey, status: rawUrl ? "ready" : "failed", url: rawUrl });
      } catch {
        if (!cancelled) setState({ key: imageKey, status: "failed", url: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachment.previewUrl, attachment.workspacePath, projectId, runtimeId, imageKey, attempt]);

  const current = state.key === imageKey ? state : { status: "loading" as const, url: null };
  return <ChatAttachmentImageTile imageUrl={current.url} status={current.status} alt={alt} onOpenImage={onOpenImage}
    onRetry={() => setAttempt((value) => value + 1)}
    onImageError={() => setState({ key: imageKey, status: attachment.previewUrl ? "unavailable" : "failed", url: null })} />;
}

function ChatMessageImageAttachment({
  attachment,
  projectId,
  runtimeId,
  onOpenImage,
}: {
  attachment: ChatImageAttachmentDescriptor;
  projectId: string | null | undefined;
  runtimeId: string | null | undefined;
  onOpenImage?: (src: string, alt: string) => void;
}) {
  const alt = attachment.fileName ?? "Image attachment";
  if (attachment.storagePath) {
    return (
      <ChatMessageStorageImage
        storagePath={attachment.storagePath}
        alt={alt}
        onOpenImage={onOpenImage}
      />
    );
  }
  return (
    <ChatMessageWorkspaceImage
      attachment={attachment}
      alt={alt}
      projectId={projectId}
      runtimeId={runtimeId}
      onOpenImage={onOpenImage}
    />
  );
}

function ChatMessageFileAttachment({ attachment }: { attachment: ChatFileAttachmentDescriptor }) {
  const label = attachment.fileName ?? "Attached file";
  return <ChatTextAttachment storagePath={attachment.storagePath} fileName={label} />;
}

/**
 * A first-party connector's `/skills import` line, as its chip sends it: the
 * bubble says what it does, and the command itself stays one click away.
 */
function SkillImportMessageBody({ label, command }: { label: string; command: string }) {
  return (
    <div data-testid="chat-skill-import-message">
      <Text as="p" variant="body" tone="inherit" className="break-words">{label}</Text>
      <details className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        <summary
          className="w-fit cursor-pointer rounded-md py-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500"
          data-testid="chat-skill-import-command-toggle"
        >
          Show command
        </summary>
        <code
          className="mt-1 block whitespace-pre-wrap break-all font-mono text-[0.92em] text-slate-600 dark:text-slate-300"
          data-testid="chat-skill-import-command"
        >
          {command}
        </code>
      </details>
    </div>
  );
}

/**
 * The record of a continuation sent to Instafy's browser for a
 * request_browser card: a muted one-line notice, "Octo opened Instafy's
 * browser for <host>", not a bubble the person wrote. The task it sent is
 * kept as the prompt's dispatched content.
 */
export function BrowserRequestNoticeRow({ message }: { message: ChatMessage }) {
  return (
    <div
      data-chat-message-id={message.id}
      data-testid="chat-browser-request-notice"
      className="flex justify-center px-2 py-0.5"
    >
      <Text as="div" variant="caption" tone="muted" className="flex min-w-0 items-center gap-1.5 text-center">
        <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{message.content.trim()}</span>
      </Text>
    </div>
  );
}

/**
 * A goal going on by itself: a muted one-line notice, "Continuing the goal:
 * <objective>", with the goal bar's own mark, not a bubble of the person whose
 * goal it is. A chat can hold a hundred of these, so a long objective is cut
 * to the one line.
 */
export function GoalStepNoticeRow({ message }: { message: ChatMessage }) {
  const line = message.content.trim();
  return (
    <div
      data-chat-message-id={message.id}
      data-testid="chat-goal-step-notice"
      className="flex justify-center px-2 py-0.5"
    >
      <Text as="div" variant="caption" tone="muted" className="flex min-w-0 items-center gap-1.5">
        <Archery className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate" title={line}>{line}</span>
      </Text>
    </div>
  );
}

export type UserMessageBubbleProps = {
  message: ChatMessage;
  repeatedQuote?: string;
  projectId?: string | null;
  runtimeId?: string | null;
  align?: "left" | "right";
  showNotch?: boolean;
  showStartNotch?: boolean;
  onOpenImage?: (src: string, alt: string) => void;
  mentionableAgentHandles?: string[] | null;
};

export function UserMessageBubble({
  message,
  repeatedQuote,
  projectId,
  runtimeId,
  align = "right",
  showNotch = true,
  showStartNotch = false,
  onOpenImage,
  mentionableAgentHandles,
}: UserMessageBubbleProps) {
  if (isBrowserNoticePrompt(message)) {
    return isUnsentBrowserNoticePrompt(message) ? null : <BrowserRequestNoticeRow message={message} />;
  }
  if (isAutomaticGoalStep(message)) {
    return <GoalStepNoticeRow message={message} />;
  }
  return (
    <PersonMessageBubble
      message={message}
      repeatedQuote={repeatedQuote}
      projectId={projectId}
      runtimeId={runtimeId}
      align={align}
      showNotch={showNotch}
      showStartNotch={showStartNotch}
      onOpenImage={onOpenImage}
      mentionableAgentHandles={mentionableAgentHandles}
    />
  );
}

function SteerStatus({ state, content }: { state: unknown; content: string }) {
  const { showStatus } = useStatus();
  if (state !== "pending" && state !== "delivering" && state !== "rejected") return null;
  const rejected = state === "rejected";
  return (
    <div className="mt-1 flex select-none flex-wrap items-center gap-x-2 text-xs">
      <span role="status" className={rejected ? "text-amber-800 dark:text-amber-300" : "text-slate-600 dark:text-slate-300"}>
        {rejected ? "This message didn’t reach the reply." : "Waiting for the agent to accept this message…"}
      </span>
      {rejected && (
        <Button type="button" preset="inline" variant="ghost" onPress={() => void writeClipboardText(content).then(
          () => showStatus("Copied message.", "success", 2000, { presentation: "confirmation" }),
          () => showStatus("Couldn’t copy the message. Select the text to copy it.", "warning", 4500),
        )}>Copy message</Button>
      )}
    </div>
  );
}

function PersonMessageBubble({
  message,
  repeatedQuote,
  projectId,
  runtimeId,
  align = "right",
  showNotch = true,
  showStartNotch = false,
  onOpenImage,
  mentionableAgentHandles,
}: UserMessageBubbleProps) {
  const attachments = useMemo(() => extractChatAttachments(message), [message]);
  const artifact = promptMetadataRecords(message.metadata).find(record => record.artifactContext != null)?.artifactContext;
  const hasText = message.content.trim().length > 0;
  const skillImportLabel = useMemo(() => getSkillImportMessageLabel(message.content), [message.content]);
  const isOwnMessage = align === "right";
  const steer = isOwnMessage ? readSteerSendIntent(message) : null;
  const fileChanges = Array.isArray(message.files) ? message.files : [];
  const hasFileChanges = fileChanges.length > 0;

  return (
    <NotchedMessageShell
      align={align}
      messageId={message.id}
      testId="chat-bubble-user"
      showNotch={isOwnMessage ? false : showNotch}
      showStartNotch={isOwnMessage ? false : showStartNotch}
      padding={isOwnMessage ? "none" : "normal"}
      className={
        isOwnMessage
          ? OWN_MESSAGE_BUBBLE_CLASS
          : "text-slate-800 dark:text-slate-200"
      }
    >
      {artifact != null && <MessageArtifactReference value={artifact} projectId={projectId} />}
      {attachments.length > 0 ? (
        <div className="mb-2 mt-0.5 flex flex-wrap gap-2">
          {attachments.map((attachment, index) => {
            const key =
              attachment.storagePath ??
              (attachment.kind === "image" ? attachment.workspacePath ?? attachment.previewUrl : null) ??
              attachment.fileName ??
              `attachment-${index}`;
            return attachment.kind === "image" ? (
              <ChatMessageImageAttachment
                key={key}
                attachment={attachment}
                projectId={projectId ?? null}
                runtimeId={runtimeId ?? null}
                onOpenImage={onOpenImage}
              />
            ) : (
              <ChatMessageFileAttachment key={key} attachment={attachment} />
            );
          })}
        </div>
      ) : null}
      {skillImportLabel ? (
        <SkillImportMessageBody label={skillImportLabel} command={message.content.trim()} />
      ) : hasText ? (
        <MessageContent
          content={message.content}
          isOwnMessage={isOwnMessage}
          repeatedQuote={repeatedQuote}
          metadata={
            message.metadata && isRecord(message.metadata)
              ? (message.metadata as Record<string, unknown>)
              : null
          }
          projectId={projectId ?? null}
          mentionableAgentHandles={mentionableAgentHandles}
        />
      ) : null}
      {steer && <SteerStatus state={steer.state} content={message.content} />}
      {hasFileChanges ? (
        <div className="mt-2">
          <ChatFileChangeList files={fileChanges} projectId={projectId} commitRange={message.commitRange ?? null} unsavedReason={message.unsavedReason ?? null} messageId={message.id} messageTimestamp={message.timestamp} />
        </div>
      ) : null}
    </NotchedMessageShell>
  );
}

/**
 * An error bubble: red while it shows a failure, plain while Instafy tries the
 * failed turn again by itself, when it is one quiet line.
 */
function ErrorBubbleSurface({
  failureMessage,
  className,
  ...props
}: ComponentProps<typeof Surface> & { failureMessage: ChatMessage | null }) {
  const quiet = useRunFailureAutoRetryActive(failureMessage);
  return (
    <Surface
      {...props}
      tone={quiet ? "subtle" : "danger"}
      radius="2xl"
      shadow={quiet ? "none" : "sm"}
      className={`${className ?? ""} ${quiet ? "" : "text-rose-700"}`}
    />
  );
}

function AgentJobThreadPreviewEntry({
  message,
  projectId,
  onCancelTerminalCommand,
  onMessageContextMenu,
  showHeaderAvatar = true,
  showHeaderIdentity = true,
  hideThreadSpine = false,
  runStatusShownInEntryHeader = false,
}: {
  message: ChatMessage;
  projectId?: string | null;
  onCancelTerminalCommand?: (() => void | Promise<void>) | null;
  onMessageContextMenu?: (event: MouseEvent<HTMLDivElement>, messageId: string) => void;
  showHeaderAvatar?: boolean;
  showHeaderIdentity?: boolean;
  hideThreadSpine?: boolean;
  runStatusShownInEntryHeader?: boolean;
}) {
  const previewState = useAgentJobThreadPreviewState({
    message,
    projectId,
    onCancelTerminalCommand,
    showHeaderAvatar: showHeaderIdentity && showHeaderAvatar,
    hideThreadSpine,
  });
  const { conversations } = useConversations();
  const runs = useOptionalRuntimeState()?.runs;
  const savedAgents = useContext(ViewerAgentsContext);
  const { openConversationTab, requestUrlPush } = useWorkspaceTabs();
  const branchThreads = useMemo(
    () => buildAgentThreadBranchRows({ message, conversations: withoutSilentRuns(conversations, runs), savedAgents }),
    [conversations, message, runs, savedAgents],
  );
  const handleOpenBranchThread = useCallback(
    (threadLocalId: string) => {
      if (!threadLocalId) {
        return;
      }
      requestUrlPush();
      openConversationTab(threadLocalId);
    },
    [openConversationTab, requestUrlPush],
  );

  if (!previewState) {
    return null;
  }

  return (
    <AgentJobThreadPreviewLayout
      {...previewState}
      branchThreads={branchThreads}
      onOpenBranchThread={handleOpenBranchThread}
      MessageContent={MessageContent}
      ChatFileChangeList={ChatFileChangeList}
      onMessageContextMenu={onMessageContextMenu}
      showHeaderIdentity={showHeaderIdentity}
      runStatusShownInEntryHeader={runStatusShownInEntryHeader}
    />
  );
}

export { ChatRuntimeActivityContext };

function ControllerConversationNoticeEntry({
  message,
  messageType,
  projectId,
  showNotch,
  mentionableAgentHandles,
  onPointerDownCapture,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onContextMenu,
  onClickCapture,
}: {
  message: ChatMessage;
  messageType: "runtime_alert" | "run_cancellation";
  projectId?: string | null;
  showNotch: boolean;
  mentionableAgentHandles?: string[] | null;
  onPointerDownCapture?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel?: (event: PointerEvent<HTMLDivElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  onClickCapture?: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const isRuntimeAlert = messageType === "runtime_alert";
  const { workspaceStarting, workspaceStartingSince, runtimeLimitRunIds } = useContext(ChatRuntimeActivityContext);
  // While a workspace start is live, the activity row by the composer is the
  // source of truth; older runtime alerts demote to a quiet history line so
  // the transcript never says "failed" and "starting" at full volume at once.
  // The alert this very start just produced stays at full volume, and so does
  // the card of a message that still waits for a free machine.
  const alertRunId = extractRunIdFromMetadata(message.metadata);
  const superseded =
    isRuntimeAlert &&
    isRuntimeAlertSupersededByStart({
      alertTimestamp: message.timestamp,
      waitsOnRuntimeLimit: alertRunId !== null && runtimeLimitRunIds.has(alertRunId),
      workspaceStarting,
      workspaceStartingSince,
    });
  const label = resolveControllerConversationNoticeLabel(message);
  const spineTone: ThreadSpineTone = label === null ? "neutral" : "warning";
  const noticeClassName = isRuntimeAlert
    ? "border-secondary-200/80 bg-secondary-50/80 text-secondary-900 shadow-sm dark:border-secondary-400/25 dark:bg-secondary-500/10 dark:text-secondary-100"
    : "border-rose-200/80 bg-rose-50/80 text-rose-900 shadow-sm dark:border-rose-400/25 dark:bg-rose-500/10 dark:text-rose-100";
  // Without the provider (thread previews, tests) the card keeps its old
  // button-free shape rather than throwing, and the wording for someone who
  // can change the space.
  const noticeActions = useControllerNoticeActions();
  // Only someone who can change the space is told to start, reconnect or stop
  // a machine in Machines; a viewer reads what happened.
  const displayContent = resolveControllerConversationNoticeContent(message, {
    viewerUserId: noticeActions?.viewerUserId ?? null,
    canChangeSpace: noticeActions?.canChangeSpace,
  });
  const noticeAction = resolveControllerConversationNoticeAction(message, {
    viewerUserId: noticeActions?.viewerUserId ?? null,
  });
  const handleNoticeAction = resolveControllerNoticeActionHandler(noticeAction, noticeActions);

  return (
    <NotchedMessageShell
      align="left"
      messageId={message.id}
      testId="chat-controller-notice"
      messageType={messageType}
      showNotch={showNotch}
      className="pr-2"
      onPointerDownCapture={onPointerDownCapture}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onContextMenu={onContextMenu}
      onClickCapture={onClickCapture}
    >
      {isRuntimeAlert ? <ThreadSpine
        tone={spineTone}
        className={`pointer-events-none absolute top-0 h-full ${CHAT_LEFT_SPINE_OFFSET_CLASS}`}
        notches={[{ maskLine: true }]}
      /> : null}
      {!isRuntimeAlert ? <ChatRunStopNotice message={message} /> : label === null || superseded ? (
        <div
          className={`${CHAT_BUBBLE_MAX_WIDTH.notice} px-1 py-0.5 text-xs text-slate-500 dark:text-slate-400`}
          data-runtime-alert-superseded={superseded || undefined}
        >
          {label === null ? displayContent : `Earlier: ${label.toLowerCase()}. A new workspace start is in progress below.`}
        </div>
      ) : (
        <div className={`${CHAT_BUBBLE_MAX_WIDTH.notice} rounded-xl border px-3 py-2 text-sm ${noticeClassName}`}>
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <WarningTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {label}
          </div>
          <div className="mt-0.5">
            <MessageContent
              content={displayContent}
              metadata={
                message.metadata && isRecord(message.metadata)
                  ? (message.metadata as Record<string, unknown>)
                  : null
              }
              projectId={projectId ?? null}
              mentionableAgentHandles={mentionableAgentHandles}
            />
          </div>
          {noticeAction && handleNoticeAction ? (
            <div className="mt-2">
              <button
                type="button"
                data-testid="chat-controller-notice-action"
                onClick={handleNoticeAction}
                className={`inline-flex flex-none items-center justify-center rounded-full border px-2.5 py-1 text-xs font-medium transition focus:outline-none focus-visible:ring-2 ${
                  isRuntimeAlert
                    ? "border-secondary-300/70 text-secondary-800 hover:bg-secondary-100/70 focus-visible:ring-secondary-400 dark:border-secondary-400/30 dark:text-secondary-100 dark:hover:bg-secondary-500/15"
                    : "border-rose-300/70 text-rose-800 hover:bg-rose-100/70 focus-visible:ring-rose-400 dark:border-rose-400/30 dark:text-rose-100 dark:hover:bg-rose-500/15"
                }`}
              >
                {noticeAction.label}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </NotchedMessageShell>
  );
}

export type AssistantMessageEntryProps = {
  message: ChatMessage;
  conversationMessages: ChatMessage[];
  projectId?: string | null;
  showNotch?: boolean;
  defaultPlanExpanded?: boolean;
  showAgentIdentityAvatar?: boolean;
  showAgentThreadHeaderIdentity?: boolean;
  onRequestActions?: (messageId: string, anchorRect: DOMRect | null) => void;
  onRequestActionsAtPoint?: (messageId: string, clientX: number, clientY: number) => void;
  onMessageContextMenu?: (event: MouseEvent<HTMLDivElement>, messageId: string) => void;
  onCancelTerminalCommand?: (() => void | Promise<void>) | null;
  conversationLocalId?: string | null;
  conversationControllerId?: string | null;
  mentionableAgentHandles?: string[] | null;
  useOuterWorkflowSpine?: boolean;
  renderContext?: "conversation" | "runTrace";
  /**
   * True when the surrounding row's speaker header already carries the
   * terminal run-status marker, so job-thread previews skip the duplicate
   * content-level status caption (#145).
   */
  runStatusShownInEntryHeader?: boolean;
};

export function AssistantMessageEntry({
  message,
  conversationMessages,
  projectId,
  showNotch = true,
  defaultPlanExpanded,
  showAgentIdentityAvatar = true,
  showAgentThreadHeaderIdentity = true,
  onRequestActions,
  onRequestActionsAtPoint,
  onMessageContextMenu,
  onCancelTerminalCommand,
  conversationLocalId,
  conversationControllerId,
  mentionableAgentHandles,
  useOuterWorkflowSpine = false,
  renderContext = "conversation",
  runStatusShownInEntryHeader = false,
}: AssistantMessageEntryProps) {
  const messageType = getMessageType(message);
  const details = extractMessageDetails(message.metadata);
  const metadataRecord =
    message.metadata && isRecord(message.metadata)
      ? (message.metadata as Record<string, unknown>)
      : null;
  const choice = useReplyChoiceQuestion(message);
  const actionAnchorRef = useRef<HTMLButtonElement | null>(null);
  const { openJobThreadTab, requestUrlPush: requestWorkspaceUrlPush } = useWorkspaceTabs();
  const handleOpenActions = useCallback(() => {
    if (!onRequestActions) {
      return;
    }
    const rect = actionAnchorRef.current?.getBoundingClientRect() ?? null;
    onRequestActions(message.id, rect);
  }, [message.id, onRequestActions]);
  const handleOpenWorkerRunTrace = useCallback(
    ({ jobId, title }: { jobId: string; title: string }) => {
      if (!conversationLocalId || !jobId) {
        return;
      }
      requestWorkspaceUrlPush();
      openJobThreadTab({ conversationId: conversationLocalId, jobId, title });
    },
    [conversationLocalId, openJobThreadTab, requestWorkspaceUrlPush],
  );
  const handleBubbleContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!onMessageContextMenu) {
        return;
      }
      onMessageContextMenu(event, message.id);
    },
    [message.id, onMessageContextMenu],
  );
  const longPressTimeoutRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (longPressTimeoutRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(longPressTimeoutRef.current);
    }
    longPressTimeoutRef.current = null;
    longPressStartRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clearLongPress();
    };
  }, [clearLongPress]);

  const handleBubblePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!onRequestActionsAtPoint) {
        return;
      }
      const pointerType = (event.pointerType ?? "").toLowerCase();
      const touchLikePointer = pointerType === "touch" || pointerType === "pen";
      if (!touchLikePointer) {
        return;
      }
      clearLongPress();
      longPressTriggeredRef.current = false;
      longPressStartRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };

      if (typeof window === "undefined") {
        return;
      }
      const HOLD_MS = 420;
      longPressTimeoutRef.current = window.setTimeout(() => {
        longPressTimeoutRef.current = null;
        const start = longPressStartRef.current;
        if (!start) {
          return;
        }
        longPressTriggeredRef.current = true;
        onRequestActionsAtPoint(message.id, start.x, start.y);
      }, HOLD_MS);
    },
    [clearLongPress, message.id, onRequestActionsAtPoint],
  );

  const handleBubblePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const start = longPressStartRef.current;
      if (!start || event.pointerId !== start.pointerId) {
        return;
      }
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (dx * dx + dy * dy > 64) {
        clearLongPress();
      }
    },
    [clearLongPress],
  );

  const handleBubblePointerUp = useCallback(() => {
    clearLongPress();
  }, [clearLongPress]);

  const handleBubblePointerCancel = useCallback(() => {
    clearLongPress();
  }, [clearLongPress]);

  const handleBubbleClickCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!longPressTriggeredRef.current) {
      return;
    }
    longPressTriggeredRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  // A plan's helper chips stop their own touch presses (a long-press there
  // opens the lane's menu instead), so do file links (theirs opens the file's
  // preview), and a question's answers stop theirs, so handleBubblePointerDown
  // never sees them. Every press in a bubble resets the latch here, in the
  // capture phase, before any inner handler: after a long-press on the message,
  // whose closing click lands on the message menu's backdrop (or never comes,
  // on Android), the next tap or click on a chip, a link or an answer must
  // still go through.
  const handleBubblePointerDownCapture = useCallback(() => {
    longPressTriggeredRef.current = false;
  }, []);

  const controllerNoticeKind = getControllerConversationNoticeKind(message);
  if (controllerNoticeKind) {
    return (
      <ControllerConversationNoticeEntry
        message={message}
        messageType={controllerNoticeKind}
        projectId={projectId}
        showNotch={showNotch}
        mentionableAgentHandles={mentionableAgentHandles}
        onPointerDownCapture={handleBubblePointerDownCapture}
        onPointerDown={handleBubblePointerDown}
        onPointerMove={handleBubblePointerMove}
        onPointerUp={handleBubblePointerUp}
        onPointerCancel={handleBubblePointerCancel}
        onContextMenu={handleBubbleContextMenu}
        onClickCapture={handleBubbleClickCapture}
      />
    );
  }

  if (messageType === "reasoning") {
    return <ReasoningEntry message={message} projectId={projectId} ChatFileChangeList={ChatFileChangeList} />;
  }

  if (messageType === "status") {
    if (shouldRenderLocalCapabilityStatusAsTimeline(message)) {
      return (
        <LocalCapabilityInlineEntry
          message={message}
          projectId={projectId}
          mentionableAgentHandles={mentionableAgentHandles}
          NotchedMessageShell={NotchedMessageShell}
          MessageContent={MessageContent}
          ChatFileChangeList={ChatFileChangeList}
          chatLeftSpineOffsetClass={CHAT_LEFT_SPINE_OFFSET_CLASS}
        />
      );
    }
    return (
      <StatusActivityEntry
        message={message}
        projectId={projectId}
        NotchedMessageShell={NotchedMessageShell}
        ChatFileChangeList={ChatFileChangeList}
        chatLeftSpineOffsetClass={CHAT_LEFT_SPINE_OFFSET_CLASS}
      />
    );
  }

  if (messageType === "local_capability_result") {
    return (
      <LocalCapabilityInlineEntry
        message={message}
        projectId={projectId}
        mentionableAgentHandles={mentionableAgentHandles}
        NotchedMessageShell={NotchedMessageShell}
        MessageContent={MessageContent}
        ChatFileChangeList={ChatFileChangeList}
        chatLeftSpineOffsetClass={CHAT_LEFT_SPINE_OFFSET_CLASS}
      />
    );
  }

  if (messageType === "conversation_thread") {
    return (
      <ConversationThreadPreviewEntry
        message={message}
        AssistantMessageEntry={AssistantMessageEntry}
        UserMessageBubble={UserMessageBubble}
        onMessageContextMenu={onMessageContextMenu}
      />
    );
  }

  if (messageType === "agent_job_thread") {
    return (
      <AgentJobThreadPreviewEntry
        message={message}
        projectId={projectId}
        onCancelTerminalCommand={onCancelTerminalCommand ?? null}
        onMessageContextMenu={onMessageContextMenu}
        showHeaderAvatar={showAgentIdentityAvatar}
        showHeaderIdentity={showAgentThreadHeaderIdentity}
        hideThreadSpine={useOuterWorkflowSpine}
        runStatusShownInEntryHeader={runStatusShownInEntryHeader}
      />
    );
  }

  if (messageType === "secret_request") {
    return <SecretRequestEntry message={message} projectId={projectId ?? null} details={details} />;
  }

  if (messageType === "integration_request") {
    return <IntegrationRequestEntry message={message} projectId={projectId ?? null} details={details} />;
  }

  if (messageType === "action_request") {
    return <ActionRequestOrPreviewEntry message={message} details={details} projectId={projectId ?? null} />;
  }

  if (messageType === "multi_agent_plan") {
    return (
      <NotchedMessageShell
        align="left"
        messageId={message.id}
        testId="chat-bubble-assistant"
        messageType={messageType}
        showNotch={showNotch}
        className="pr-2"
        onPointerDownCapture={handleBubblePointerDownCapture}
        onPointerDown={handleBubblePointerDown}
        onPointerMove={handleBubblePointerMove}
        onPointerUp={handleBubblePointerUp}
        onPointerCancel={handleBubblePointerCancel}
        onContextMenu={handleBubbleContextMenu}
        onClickCapture={handleBubbleClickCapture}
      >
        {useOuterWorkflowSpine ? null : (
          <ThreadSpine
            tone="primary"
            className={`pointer-events-none absolute top-0 h-full ${CHAT_LEFT_SPINE_OFFSET_CLASS}`}
            notches={[{ maskLine: true }]}
          />
        )}
        <div className="min-w-0">
          <MessageContent
            content={message.content}
            metadata={metadataRecord}
            projectId={projectId ?? null}
            mentionableAgentHandles={mentionableAgentHandles}
          />
          <MultiAgentPlanEntry
            details={details}
            planMessage={message}
            conversationMessages={conversationMessages}
            conversationLocalId={conversationLocalId ?? null}
            onOpenWorkerRunTrace={handleOpenWorkerRunTrace}
          />
        </div>
      </NotchedMessageShell>
    );
  }

  if (
    messageType &&
    ["command_execution", "mcp_tool_call", "todo_list", "file_change", "web_search", "token_usage", "runtime_switch"].includes(
      messageType
    )
  ) {
    return (
      <TimelineEntry
        message={messageType === "todo_list" ? { ...message, content: "" } : message}
        conversationMessages={conversationMessages}
        details={details}
        metadataRecord={metadataRecord}
        defaultPlanExpanded={defaultPlanExpanded}
        projectId={projectId}
        onCancelTerminalCommand={onCancelTerminalCommand ?? null}
        conversationLocalId={conversationLocalId ?? null}
        conversationControllerId={conversationControllerId ?? null}
        MessageContent={MessageContent}
        ChatFileChangeList={ChatFileChangeList}
        renderContext={renderContext}
      />
    );
  }

  const isError = messageType === "error";
  const singleMessageSpineTone: ThreadSpineTone =
    resolveSpineToneFromStatus(extractThreadRunStatus(message)) ?? (isError ? "danger" : "primary");
  // Failed-run error bubbles show the same failure block as a failed turn: a
  // short friendly sentence, its actions, and the raw technical text behind
  // Details.
  const runFailurePresentation = isError
    ? resolveRunFailurePresentation({
        metadata: metadataRecord,
        content: message.content,
        assumeFailed: true,
      })
    : null;

  if (!isError) {
    return (
      <NotchedMessageShell
        align="left"
        messageId={message.id}
        testId="chat-bubble-assistant"
        messageType={messageType ?? undefined}
        showNotch={showNotch}
        className="pr-2"
        onPointerDownCapture={handleBubblePointerDownCapture}
        onPointerDown={handleBubblePointerDown}
        onPointerMove={handleBubblePointerMove}
        onPointerUp={handleBubblePointerUp}
        onPointerCancel={handleBubblePointerCancel}
        onContextMenu={handleBubbleContextMenu}
        onClickCapture={handleBubbleClickCapture}
      >
        <div className="min-w-0">
          {choice?.before === "" ? null : (
            <EvidenceReading message={renderContext === "conversation" ? message : null}>
              <MessageContent
                isAssistantReply={message.role === "assistant"}
                content={choice ? choice.before : message.content}
                metadata={metadataRecord}
                projectId={projectId ?? null}
                mentionableAgentHandles={mentionableAgentHandles}
              />
            </EvidenceReading>
          )}
          {message.files && message.files.length > 0 ? (
            <div className="mt-2">
              <ChatFileChangeList files={message.files} projectId={projectId} commitRange={message.commitRange ?? null} unsavedReason={message.unsavedReason ?? null} messageId={message.id} messageTimestamp={message.timestamp} />
              {message.saveFooter ? <SaveReportDetails message={message} /> : null}
            </div>
          ) : null}
          {choice ? (
            <div className={choice.before === "" && !message.files?.length ? "" : "mt-2"}>
              <ChoiceQuestionCard reply={message} question={choice.question} />
            </div>
          ) : null}
        </div>
        {onRequestActions ? (
          <Button
            ref={actionAnchorRef}
            variant="ghost"
            size="icon"
            radius="full"
            onPress={handleOpenActions}
            className="chat-message-actions-trigger absolute left-full top-1 ml-1 h-6 w-6 p-0 text-slate-500 transition-opacity hover:text-slate-700 hover:!bg-transparent data-[hovered]:!bg-transparent data-[pressed]:!bg-transparent dark:text-slate-400 dark:hover:text-slate-200 dark:hover:!bg-transparent dark:data-[hovered]:!bg-transparent dark:data-[pressed]:!bg-transparent"
            aria-label="Message actions"
            data-testid="chat-message-actions"
          >
            <MoreHoriz className="h-4 w-4" aria-hidden="true" />
          </Button>
        ) : null}
      </NotchedMessageShell>
    );
  }

  const failure = (
    <div
      data-chat-message-id={message.id}
      className="chat-message-shell group relative inline-flex max-w-full"
      onPointerDownCapture={handleBubblePointerDownCapture}
      onPointerDown={handleBubblePointerDown}
      onPointerMove={handleBubblePointerMove}
      onPointerUp={handleBubblePointerUp}
      onPointerCancel={handleBubblePointerCancel}
      onContextMenu={handleBubbleContextMenu}
      onClickCapture={handleBubbleClickCapture}
    >
      <ThreadSpine
        tone={singleMessageSpineTone}
        className={`pointer-events-none absolute top-0 h-full ${CHAT_LEFT_SPINE_OFFSET_CLASS}`}
        notches={[{ maskLine: true }]}
      />
      <ErrorBubbleSurface
        failureMessage={runFailurePresentation ? message : null}
        data-testid="chat-bubble-assistant"
        data-message-type={messageType ?? undefined}
        className={`relative ${CHAT_BUBBLE_MAX_WIDTH.alert} px-4 py-3 text-sm`}
      >
        {runFailurePresentation ? (
          <RunFailureMessageBody message={message} presentation={runFailurePresentation} />
        ) : (
          <MessageContent
            content={message.content}
            metadata={metadataRecord}
            projectId={projectId ?? null}
            mentionableAgentHandles={mentionableAgentHandles}
          />
        )}
        {message.files && message.files.length > 0 ? (
          <div className="mt-2">
            <ChatFileChangeList files={message.files} projectId={projectId} commitRange={message.commitRange ?? null} unsavedReason={message.unsavedReason ?? null} messageId={message.id} messageTimestamp={message.timestamp} />
          </div>
        ) : null}
        {onRequestActions ? (
          <Button
            ref={actionAnchorRef}
            variant="ghost"
            size="icon"
            radius="full"
            onPress={handleOpenActions}
            className="chat-message-actions-trigger absolute left-full top-1 ml-1 h-6 w-6 p-0 text-slate-500 transition-opacity hover:text-slate-700 hover:!bg-transparent data-[hovered]:!bg-transparent data-[pressed]:!bg-transparent dark:text-slate-400 dark:hover:text-slate-200 dark:hover:!bg-transparent dark:data-[hovered]:!bg-transparent dark:data-[pressed]:!bg-transparent"
            aria-label="Message actions"
            data-testid="chat-message-actions"
          >
            <MoreHoriz className="h-4 w-4" aria-hidden="true" />
          </Button>
        ) : null}
      </ErrorBubbleSurface>
    </div>
  );
  return <EvidenceReading message={renderContext === "conversation" ? message : null}>{failure}</EvidenceReading>;
}
