import { getOrgDisplayName } from "../../org/orgNaming";
import { spaceDisplayName } from "../../projects/spaceName";
import type { ConversationState } from "../../conversations/ConversationsProvider";
import { isTimelineMessage } from "../../conversations/conversationMessageUtils";
import { withoutSilentRuns } from "../../conversations/groupParticipation";
import type { NotificationInboxItem } from "../../sdk/instafy";
import type { RunRecord } from "../../types";
import { isHiddenByPresentation } from "./components/chatMessageMetadata";
import { shouldDisplayChatMessage } from "./components/chatMessagePresentation";
import { isPersonsMessage } from "./components/choiceQuestion";
import type { ChatMessage } from "./types";

export type HomeAttentionKind = "running" | "queued" | "reply";
export type HomeFailureStatusLabel = "Run failed" | "Machine unavailable" | "Automation failed" | "Credits exhausted";

/** Only structured types/codes identify a failure; preview text is user content. */
export function homeFailureStatusLabel(
  messageType: string | null | undefined,
  data?: Record<string, unknown> | null,
): HomeFailureStatusLabel | undefined {
  const details = data?.details && typeof data.details === "object" && !Array.isArray(data.details)
    ? data.details as Record<string, unknown>
    : null;
  const code = data?.failureCode ?? details?.failureCode ?? data?.reason ?? details?.reason;
  switch (messageType?.trim().toLowerCase()) {
    case "error":
    case "run.failed":
    case "automation.failed":
      if (code === "runtime_unavailable" || code === "self_hosted_runtime_offline") return "Machine unavailable";
      if (code === "insufficient_credits") return "Credits exhausted";
      return messageType?.trim().toLowerCase() === "automation.failed" ? "Automation failed" : "Run failed";
    case "credit.exhausted":
      return "Credits exhausted";
    case "runtime_alert":
      return code === "runtime_unavailable" ? "Machine unavailable" : undefined;
    default:
      return undefined;
  }
}

interface HomeAttentionEntryBase {
  key: string;
  title: string;
  subtitle: string;
  meta: string | null;
  preview: string | null;
  kind: HomeAttentionKind;
  statusLabel?: HomeFailureStatusLabel;
  testId: string;
}

export interface HomeAttentionConversationEntry extends HomeAttentionEntryBase {
  source: "conversation";
  localConversationId: string;
}

export interface HomeAttentionInboxEntry extends HomeAttentionEntryBase {
  source: "inbox";
  inboxItem: NotificationInboxItem;
}

export type HomeAttentionEntry = HomeAttentionConversationEntry | HomeAttentionInboxEntry;

interface BuildHomeAttentionEntriesOptions {
  conversations: ConversationState[];
  /** The page's, by which a chat whose agents are only deciding whether to join in is not at work. */
  runs?: Readonly<Record<string, RunRecord>> | null;
  inboxItems: NotificationInboxItem[];
  currentSpaceName: string;
  /** Local conversation currently rendered in a visible Chat surface. */
  visibleConversationLocalId?: string | null;
  /** Controller conversation currently rendered in a visible Chat surface. */
  visibleConversationControllerId?: string | null;
  /** Optional cap; the queue is uncapped by default (bounded by MAX_ATTENTION_ENTRIES). */
  limit?: number;
}

/** Render-safety ceiling, far above anything a real account produces. */
const MAX_ATTENTION_ENTRIES = 200;

function formatRelativeTimestamp(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const timestamp = new Date(raw).getTime();
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  const diffMs = Date.now() - timestamp;
  const diffMinutes = Math.max(0, Math.round(diffMs / 60000));
  if (diffMinutes < 1) {
    return "just now";
  }
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d ago`;
}

/**
 * The newest thing said in a chat, by a person or an agent. An agent's steps
 * ("Tool call started: …") are not, nor is a prompt nobody wrote (a goal's next
 * step, a scheduled run) or a line kept out of the transcript, such as the one
 * an Undo leaves in the chat's history.
 */
export function newestWords(conversation: ConversationState): ChatMessage | null {
  return conversation.messages.findLast((message) =>
    message.content.trim().length > 0 && !isHiddenByPresentation(message) &&
    (message.role === "user" ? isPersonsMessage(message) : !isTimelineMessage(message) && shouldDisplayChatMessage(message)),
  ) ?? null;
}

function getConversationPreview(conversation: ConversationState): string | null {
  return newestWords(conversation)?.content.trim() ?? null;
}

function normalizeConversationIdentity(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

// Switching tabs opens the selected chat before the address changes. Count
// updates against the chat on screen, even for a draft without a controller.
export function resolveVisibleChatControllerId(
  tabKind: string | undefined,
  active: Pick<ConversationState, "controllerId"> | null,
  routedId: string | null,
): string | null {
  const activeId = active?.controllerId?.trim() || null;
  if (tabKind === "conversation" && active) return activeId;
  return routedId?.trim() || activeId;
}

export function excludeVisibleConversationInboxItems(
  inboxItems: NotificationInboxItem[],
  visibleConversationControllerId: string | null | undefined,
): NotificationInboxItem[] {
  const visibleControllerId = normalizeConversationIdentity(visibleConversationControllerId);
  if (!visibleControllerId) {
    return inboxItems;
  }
  const filtered = inboxItems.filter(
    (item) => normalizeConversationIdentity(item.conversationId) !== visibleControllerId,
  );
  return filtered.length === inboxItems.length ? inboxItems : filtered;
}

export function buildHomeAttentionEntries({
  conversations: allConversations,
  runs,
  inboxItems,
  currentSpaceName,
  visibleConversationLocalId,
  visibleConversationControllerId,
  limit,
}: BuildHomeAttentionEntriesOptions): HomeAttentionEntry[] {
  const conversations = withoutSilentRuns(allConversations, runs);
  const maxEntries = Math.min(limit ?? MAX_ATTENTION_ENTRIES, MAX_ATTENTION_ENTRIES);
  const items: HomeAttentionEntry[] = [];
  const seenConversationIds = new Set<string>();
  const visibleLocalId = normalizeConversationIdentity(visibleConversationLocalId);
  const visibleControllerId = normalizeConversationIdentity(visibleConversationControllerId);
  const inboxByConversationId = new Map(inboxItems.map((item) => [normalizeConversationIdentity(item.conversationId), item]));

  const registerConversation = (
    conversation: ConversationState,
    kind: HomeAttentionKind,
    subtitle: string,
    meta: string | null,
    preview: string | null,
  ) => {
    const localId = normalizeConversationIdentity(conversation.localId);
    const controllerId = normalizeConversationIdentity(conversation.controllerId);
    if (
      (visibleLocalId && localId === visibleLocalId) ||
      (visibleControllerId && controllerId === visibleControllerId)
    ) {
      return;
    }
    const dedupeKey = controllerId || localId;
    if (!dedupeKey || seenConversationIds.has(dedupeKey)) {
      return;
    }
    seenConversationIds.add(dedupeKey);
    const lastMessage = conversation.messages.at(-1);
    const metadataType = lastMessage?.metadata?.messageType;
    const matchingInbox = inboxByConversationId.get(controllerId);
    const statusLabel = kind === "reply" && lastMessage?.role === "assistant"
      ? homeFailureStatusLabel(
          lastMessage?.messageType ?? (typeof metadataType === "string" ? metadataType : null),
          lastMessage?.metadata,
        ) ?? (matchingInbox?.lastMessageId === lastMessage?.id
          ? homeFailureStatusLabel(matchingInbox?.lastMessageType)
          : undefined)
      : undefined;
    items.push({
      key: `${kind}-${conversation.localId}`,
      title: conversation.title || "Conversation",
      subtitle,
      meta,
      preview,
      kind,
      statusLabel,
      source: "conversation",
      localConversationId: conversation.localId,
      testId: `home-attention-conversation-${dedupeKey}`,
    });
  };

  [...conversations]
    .filter((conversation) => conversation.lifecycleStatus === "active" && conversation.pendingRunIds.length > 0)
    .sort((a, b) => {
      const aTimestamp = a.messages.at(-1)?.timestamp ?? a.createdAt;
      const bTimestamp = b.messages.at(-1)?.timestamp ?? b.createdAt;
      return bTimestamp - aTimestamp;
    })
    .forEach((conversation) => {
      registerConversation(
        conversation,
        "running",
        `${currentSpaceName} · run in progress`,
        null,
        getConversationPreview(conversation),
      );
    });

  [...conversations]
    .filter(
      (conversation) =>
        conversation.lifecycleStatus === "active" &&
        conversation.pendingRunIds.length === 0 &&
        conversation.awaitingLeaseRunIds.length > 0,
    )
    .sort((a, b) => {
      const aTimestamp = a.messages.at(-1)?.timestamp ?? a.createdAt;
      const bTimestamp = b.messages.at(-1)?.timestamp ?? b.createdAt;
      return bTimestamp - aTimestamp;
    })
    .forEach((conversation) => {
      registerConversation(
        conversation,
        "queued",
        `${currentSpaceName} · waiting for a machine`,
        null,
        getConversationPreview(conversation),
      );
    });

  [...conversations]
    .filter(
      (conversation) =>
        conversation.lifecycleStatus === "active" &&
        conversation.pendingRunIds.length === 0 &&
        conversation.awaitingLeaseRunIds.length === 0 &&
        conversation.unreadCount > 0,
    )
    .sort((a, b) => {
      if (b.unreadCount !== a.unreadCount) {
        return b.unreadCount - a.unreadCount;
      }
      const aTimestamp = a.messages.at(-1)?.timestamp ?? a.createdAt;
      const bTimestamp = b.messages.at(-1)?.timestamp ?? b.createdAt;
      return bTimestamp - aTimestamp;
    })
    .forEach((conversation) => {
      const unreadLabel = conversation.unreadCount === 1 ? "1 unread" : `${conversation.unreadCount} unread`;
      registerConversation(
        conversation,
        "reply",
        `${currentSpaceName} · ${unreadLabel}`,
        null,
        getConversationPreview(conversation),
      );
    });

  excludeVisibleConversationInboxItems(inboxItems, visibleControllerId).forEach((item) => {
    if (items.length >= maxEntries) {
      return;
    }
    const conversationId = normalizeConversationIdentity(item.conversationId);
    if (!conversationId || seenConversationIds.has(conversationId)) {
      return;
    }
    seenConversationIds.add(conversationId);
    const orgLabel = getOrgDisplayName(item.orgName ?? null);
    items.push({
      key: `inbox-${conversationId}`,
      title: item.conversationTitle?.trim() || "New reply",
      subtitle: [spaceDisplayName(item.projectName), orgLabel].filter(Boolean).join(" · "),
      meta: formatRelativeTimestamp(item.lastMessageAt),
      preview: item.lastMessagePreview?.trim() || null,
      kind: "reply",
      statusLabel: homeFailureStatusLabel(item.lastMessageType),
      source: "inbox",
      inboxItem: item,
      testId: `home-attention-conversation-${conversationId}`,
    });
  });

  return items.slice(0, maxEntries);
}
