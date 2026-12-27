import type { ChatMessage } from "../screens/studio/types";
import {
  extractRuntimePreferenceDetails,
  type RuntimePreferenceDetails,
} from "../runtime/runtimePreferenceUtils";
import { isRecord } from "../utils/isRecord";

export type ConversationVisibility = "public" | "private";

export const CONVERSATION_LIFECYCLE_CHANGED = "instafy:conversation-lifecycle";
export type ConversationLifecycleChange = {
  userId: string;
  conversationId: string;
  status: ConversationLifecycleStatus;
  settled: boolean;
};

export type ConversationLifecycleStatus =
  | "active"
  | "archived"
  | "hidden"
  | "deleted";

export type ConversationRuntimePreference = RuntimePreferenceDetails;
export type ConversationOwnerAgent = {
  id: string | null;
  handle: string | null;
};

const CONVERSATION_LIFECYCLE_METADATA_PREFIX =
  "instafy_conversation_lifecycle_v1_";

function normalizeMessageTypeValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.toLowerCase();
}

/** A delivered finding starts a separate chat; it is not the user's local send. */
export function hasRecommendationOrigin(metadata: Record<string, unknown> | null | undefined): boolean {
  return typeof metadata?.recommendationId === "string" && metadata.recommendationId.trim().length > 0;
}

/**
 * The tool that wrote a conversation (`metadata.source`, trimmed, at most 64
 * chars), or null for a chat a person started. On a conversation (not on a
 * message, where `source` means something else) this key is reserved for the
 * name of the tool that wrote the thread. `threadKind` cannot carry it: the
 * controller only accepts `threadKind` on a nested thread, and a tool's own
 * thread is usually a root.
 */
export function toolSourceOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const source = metadata?.source;
  if (typeof source !== "string") return null;
  const trimmed = source.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 64) : null;
}

/**
 * A tool's own top-level work thread: written by a tool and not nested under a
 * chat. Such a thread never opens a tab by itself, is never the fallback chat,
 * and while active is listed in Chats under "From tools" instead of among the
 * person's chats. A tool thread nested under a chat (even one whose parent is
 * not loaded) stays with that chat.
 */
export function isToolRootThread(conversation: {
  toolSource?: string | null;
  parentConversationId?: string | null;
}): boolean {
  return Boolean(conversation.toolSource) && !conversation.parentConversationId;
}

/**
 * An ordinary chat, one that a person opens and writes in. An automation's
 * thread, an agent's and a tool's own work are made for something else: none
 * of them is ever the blank chat this page still has to tell the controller
 * of, or the chat to land in when the page has no other.
 */
export function isOrdinaryRootChat(chat: {
  threadKind?: string | null;
  parentConversationId?: string | null;
  metadata?: Record<string, unknown> | null;
}): boolean {
  return !chat.threadKind?.trim() && !chat.parentConversationId && toolSourceOf(chat.metadata) === null;
}

export function extractConversationTitleFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!metadata || typeof metadata !== "object") {
    return null;
  }
  const title = metadata.title;
  if (typeof title !== "string") {
    return null;
  }
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractConversationLocalIdFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!metadata || typeof metadata !== "object") {
    return null;
  }
  const raw = metadata.localId ?? metadata.local_id;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAgentHandleValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().replace(/^@+/, "").trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeUuidLikeValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractConversationOwnerAgentFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ConversationOwnerAgent | null {
  if (!isRecord(metadata)) {
    return null;
  }
  const ownerAgent = isRecord(metadata.ownerAgent)
    ? metadata.ownerAgent
    : isRecord(metadata.owner_agent)
      ? metadata.owner_agent
      : null;
  if (!ownerAgent) {
    return null;
  }
  const handle = normalizeAgentHandleValue(ownerAgent.handle);
  const id = normalizeUuidLikeValue(ownerAgent.id);
  if (!handle && !id) {
    return null;
  }
  return { id, handle };
}

export function extractConversationOriginMessageIdFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!isRecord(metadata)) {
    return null;
  }
  return normalizeUuidLikeValue(
    metadata.originMessageId ?? metadata.origin_message_id,
  );
}

export function extractConversationDelegatedByAgentIdFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!isRecord(metadata)) {
    return null;
  }
  return normalizeUuidLikeValue(
    metadata.delegatedByAgentId ?? metadata.delegated_by_agent_id,
  );
}

export function createConversationThreadMetadataPatch(input: {
  ownerAgentId?: string | null;
  ownerAgentHandle?: string | null;
  originMessageId?: string | null;
  delegatedByAgentId?: string | null;
}): Record<string, unknown> {
  const handle = normalizeAgentHandleValue(input.ownerAgentHandle);
  const id = normalizeUuidLikeValue(input.ownerAgentId);
  const originMessageId = normalizeUuidLikeValue(input.originMessageId);
  const delegatedByAgentId = normalizeUuidLikeValue(input.delegatedByAgentId);

  const patch: Record<string, unknown> = {};
  if (handle || id) {
    patch.ownerAgent = {
      ...(id ? { id } : {}),
      ...(handle ? { handle } : {}),
    };
  }
  if (originMessageId) {
    patch.originMessageId = originMessageId;
  }
  if (delegatedByAgentId) {
    patch.delegatedByAgentId = delegatedByAgentId;
  }
  return patch;
}

export function extractConversationLocalIdFromMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  if (!metadata || typeof metadata !== "object") {
    return null;
  }
  const candidate =
    metadata.conversation_metadata ?? metadata.conversationMetadata;
  if (!isRecord(candidate)) {
    return null;
  }
  const raw = candidate.localId ?? candidate.local_id;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The automation's thread that a message belongs to, as the message a schedule
 * sends there describes it: a page can hear of the thread from it first.
 */
export function extractAutomationThreadFromMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): { title: string | null; visibility: ConversationVisibility } | null {
  const thread = metadata?.conversation_metadata;
  if (!isRecord(thread) || typeof thread.automationId !== "string") {
    return null;
  }
  return {
    title: extractConversationTitleFromMetadata(thread),
    visibility: resolveConversationVisibility(null, thread),
  };
}

export function getConversationLifecycleMetadataKey(userId: string): string {
  return `${CONVERSATION_LIFECYCLE_METADATA_PREFIX}${userId}`;
}

function normalizeConversationLifecycleStatus(
  value: unknown,
): ConversationLifecycleStatus | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "active" ||
    normalized === "archived" ||
    normalized === "hidden" ||
    normalized === "deleted"
  ) {
    return normalized;
  }
  return null;
}

export function extractConversationLifecycleFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
  userId: string | null,
): ConversationLifecycleStatus {
  if (!metadata || !userId) {
    return "active";
  }
  const key = getConversationLifecycleMetadataKey(userId);
  const raw = metadata[key];
  const direct = normalizeConversationLifecycleStatus(raw);
  if (direct) {
    return direct;
  }
  if (isRecord(raw)) {
    const fromObject = normalizeConversationLifecycleStatus(raw.status);
    if (fromObject) {
      return fromObject;
    }
  }
  return "active";
}

export function resolveConversationVisibilityCandidate(
  value: unknown,
): ConversationVisibility | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "private") {
    return "private";
  }
  if (normalized === "public") {
    return "public";
  }
  return null;
}

export function resolveConversationVisibility(
  value: unknown,
  metadata?: Record<string, unknown> | null | undefined,
): ConversationVisibility {
  return (
    resolveConversationVisibilityCandidate(value) ??
    resolveConversationVisibilityCandidate(metadata?.visibility) ??
    "public"
  );
}

export function computePlanSignature(message: ChatMessage): string | null {
  const type = normalizeMessageTypeValue(message.messageType);
  let resolvedType = type;
  if (!resolvedType && isRecord(message.metadata)) {
    resolvedType =
      normalizeMessageTypeValue(message.metadata.messageType) ??
      normalizeMessageTypeValue(message.metadata.message_type);
  }
  if (resolvedType !== "todo_list") {
    return null;
  }
  if (!isRecord(message.metadata)) {
    return `plan:${message.content.trim()}`;
  }
  const details = isRecord(message.metadata.details)
    ? message.metadata.details
    : null;
  const items = details && Array.isArray(details.items) ? details.items : null;
  const signatureSource = items ? JSON.stringify(items) : message.content.trim();
  return `plan:${signatureSource}`;
}

export function deriveRuntimePreferenceFromMessages(
  messages: ChatMessage[],
): ConversationRuntimePreference | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const metadata = isRecord(message.metadata) ? message.metadata : null;
    const preference = extractRuntimePreferenceDetails(null, metadata);
    if (preference) {
      return preference;
    }
  }
  return null;
}

export function parseTimestamp(value: string | null | undefined): number {
  if (!value) {
    return Date.now();
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}
