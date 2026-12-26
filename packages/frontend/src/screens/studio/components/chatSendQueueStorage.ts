import type { SubmitConversationRuntimeOverride } from "../../../conversations/useConversation";
import type { BrowserSessionPageTarget } from "./browserSessionPages";

const CHAT_SEND_QUEUE_STORAGE_PREFIX = "instafy.chat.sendQueue.v1";

export type QueuedChatSendItem = {
  id: string;
  message: string;
  editorState: string | null;
  createdAt: number;
  targetAgentHandles: string[];
  browserPageTarget: BrowserSessionPageTarget | null;
  browserLaunchMode: "new_page" | null;
  metadata?: Record<string, unknown> | null;
  runtimeOverride?: SubmitConversationRuntimeOverride | null;
  /** What it goes out under once its words were edited. Until then, its own `id`. */
  clientMessageId?: string;
  /** A confirmed allowance refusal must not retry on renewal or reload. */
  needsManualSend?: boolean;
};

/** The client message id a queued message goes out under, the same for each try. */
export const queuedItemSentAs = (item: QueuedChatSendItem): string => item.clientMessageId ?? item.id;

/** What still waits once a message is out. Words edited since it left go out under an id of their own, so they stay. */
export const withoutQueuedItemSentAs = (sentAs: string, items: QueuedChatSendItem[]): QueuedChatSendItem[] =>
  items.filter((item) => queuedItemSentAs(item) !== sentAs);

export type EditingQueuedChatItem = {
  item: QueuedChatSendItem;
  /** The server's id of the chat whose queue it was taken from, if that had one. */
  controllerId?: string | null;
  targetAgentHandles: string[];
  originalQueueOrder?: string[];
  restoreOnly?: boolean;
};

// Keep the edited item beside its surviving neighbours. A new message added
// during the edit must not move ahead of it just because it was temporarily
// taken out of the queue.
export function restoreEditedQueueItem(
  items: QueuedChatSendItem[],
  item: QueuedChatSendItem,
  originalQueueOrder?: string[],
): QueuedChatSendItem[] {
  const remaining = items.filter((entry) => entry.id !== item.id);
  const originalIndex = originalQueueOrder?.indexOf(item.id) ?? -1;
  if (!originalQueueOrder || originalIndex < 0) {
    return [...remaining, item];
  }
  const following = originalQueueOrder.slice(originalIndex + 1);
  const nextId = following.find((id) => remaining.some((entry) => entry.id === id));
  if (nextId) {
    remaining.splice(remaining.findIndex((entry) => entry.id === nextId), 0, item);
    return remaining;
  }
  const preceding = originalQueueOrder.slice(0, originalIndex).reverse();
  const previousId = preceding.find((id) => remaining.some((entry) => entry.id === id));
  const insertAt = previousId
    ? remaining.findIndex((entry) => entry.id === previousId) + 1
    : 0;
  remaining.splice(insertAt, 0, item);
  return remaining;
}

/**
 * The places one person's queue in one chat can be in, the one to write to
 * first. They name the person, so whoever signs in next on this device never
 * sends it.
 * - By the chat's id on the server. A chat made here can have another local id
 *   after a restart. (Once the server has lost the chat, its words go back in
 *   the message box: unsentWords.ts.)
 * - By its local id, from before it was on the server. Marked as local, since a
 *   link opened too early leaves an empty chat with the linked chat's id.
 * - Where older versions kept it. That names no person: whoever opens the chat
 *   first gets it.
 */
export function chatSendQueueKeys(
  projectId: string, localId: string, controllerId: string | null, userId: string,
): string[] {
  const place = (...of: string[]) => [CHAT_SEND_QUEUE_STORAGE_PREFIX, projectId, ...of].join(":");
  return [...(controllerId ? [place(controllerId, userId)] : []), place("local", localId, userId), place(localId)];
}

export function readChatSendQueue(key: string): QueuedChatSendItem[] {
  if (typeof window === "undefined") {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((entry: unknown): QueuedChatSendItem | null => {
        if (!entry || typeof entry !== "object") {
          return null;
        }
        const record = entry as Record<string, unknown>;
        const id = typeof record.id === "string" ? record.id.trim() : "";
        const message = typeof record.message === "string" ? record.message : "";
        const editorState = typeof record.editorState === "string" ? record.editorState : null;
        const createdAt = typeof record.createdAt === "number" ? record.createdAt : Date.now();
        const targetAgentHandles = Array.isArray(record.targetAgentHandles)
          ? record.targetAgentHandles
              .filter((value): value is string => typeof value === "string")
              .map((value) => value.trim().toLowerCase())
              .filter((value) => value.length > 0)
          : [];
        const browserPageTargetRecord =
          record.browserPageTarget && typeof record.browserPageTarget === "object"
            ? (record.browserPageTarget as Record<string, unknown>)
            : null;
        const browserPageTargetId =
          typeof browserPageTargetRecord?.id === "string" ? browserPageTargetRecord.id.trim() : "";
        const browserPageTargetUrl =
          typeof browserPageTargetRecord?.url === "string" ? browserPageTargetRecord.url.trim() : "";
        const browserPageTargetHost =
          typeof browserPageTargetRecord?.host === "string" ? browserPageTargetRecord.host.trim() : "";
        const browserPageTargetLabel =
          typeof browserPageTargetRecord?.label === "string" ? browserPageTargetRecord.label.trim() : "";
        const browserPageTarget =
          browserPageTargetId && browserPageTargetUrl && browserPageTargetHost && browserPageTargetLabel
            ? {
                id: browserPageTargetId,
                url: browserPageTargetUrl,
                host: browserPageTargetHost,
                label: browserPageTargetLabel,
              }
            : null;
        const browserLaunchMode = record.browserLaunchMode === "new_page" ? "new_page" : null;
        const metadata =
          record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
            ? (record.metadata as Record<string, unknown>)
            : null;
        const runtimeOverrideRecord =
          record.runtimeOverride &&
          typeof record.runtimeOverride === "object" &&
          !Array.isArray(record.runtimeOverride)
            ? (record.runtimeOverride as Record<string, unknown>)
            : null;
        const runtimeId =
          typeof runtimeOverrideRecord?.runtimeId === "string"
            ? runtimeOverrideRecord.runtimeId.trim()
            : "";
        const runtimeDisplayName =
          typeof runtimeOverrideRecord?.runtimeDisplayName === "string"
            ? runtimeOverrideRecord.runtimeDisplayName.trim() || null
            : null;
        const preferRuntime =
          typeof runtimeOverrideRecord?.preferRuntime === "boolean"
            ? runtimeOverrideRecord.preferRuntime
            : null;
        const runtimeOverride: SubmitConversationRuntimeOverride | null = runtimeId
          ? { runtimeId, runtimeDisplayName, preferRuntime }
          : null;
        if (!id || !message.trim()) {
          return null;
        }
        return {
          id,
          message,
          editorState,
          createdAt,
          targetAgentHandles,
          browserPageTarget,
          browserLaunchMode,
          metadata,
          ...(runtimeOverride ? { runtimeOverride } : {}),
          ...(record.needsManualSend === true ? { needsManualSend: true } : {}),
          ...(typeof record.clientMessageId === "string" ? { clientMessageId: record.clientMessageId } : {}),
        };
      })
      .filter((entry): entry is QueuedChatSendItem => Boolean(entry));
  } catch {
    return [];
  }
}

/** Whether storage took it. */
export function writeChatSendQueue(key: string, items: QueuedChatSendItem[]): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(items));
    }
    return true;
  } catch {
    return false;
  }
}
