import type { StudioAccount } from "../../auth/session";
import { NEW_CHAT_TITLE } from "../../conversations/conversationState";
import type { RecentChatVisit } from "../../navigation/recentChatVisits";
import { UUID_PATTERN, type ProductNotification } from "../../notifications/notificationContract";
import { spaceDisplayName } from "../../projects/spaceName";
import type { NotificationInboxItem } from "../../sdk/instafy";
import type { RecentChatItem } from "../../services/runtimeController/activity";
import { getHomeNotificationTarget, homeNotificationMakesUnread } from "./homeNotifications";

export interface RecentChat {
  isPersonalHome?: boolean;
  account: StudioAccount;
  projectId: string;
  projectName: string;
  conversationId: string;
  title: string;
  unread: boolean;
  at: number;
}

export type ChatMetadata = RecentChat & { orgId: string | null };

function key(projectId: string, conversationId: string) {
  return `${projectId.toLowerCase()}:${conversationId.toLowerCase()}`;
}

/** Only the owning login’s controller response can supply a shortcut.
 * A local visit and a notification can never introduce one on their own. */
export function authorizedChats(account: StudioAccount, items: readonly RecentChatItem[]): ChatMetadata[] {
  const chats = new Map<string, ChatMetadata>();
  for (const { projectId, projectName, isPersonalHome, conversationId, orgId, title, unread, at } of items) {
    if (!UUID_PATTERN.test(projectId) || !UUID_PATTERN.test(conversationId) || typeof unread !== "boolean") continue;
    const timestamp = Date.parse(at);
    const id = key(projectId, conversationId);
    if (!Number.isFinite(timestamp) || (chats.get(id)?.at ?? 0) >= timestamp) continue;
    chats.set(id, {
      account,
      orgId: orgId ?? null,
      isPersonalHome,
      projectId: projectId.toLowerCase(),
      projectName: spaceDisplayName(projectName),
      conversationId: conversationId.toLowerCase(),
      title: title?.trim() || NEW_CHAT_TITLE,
      at: timestamp,
      unread,
    });
  }
  return [...chats.values()];
}

/** Join within one login. A visit can move a chat, but only the owning
 * account's inbox and notification state decide whether it is read. */
export function updateChatRecency(
  authorized: readonly ChatMetadata[],
  visits: readonly RecentChatVisit[],
  inboxItems: readonly NotificationInboxItem[],
  notifications: readonly ProductNotification[],
) {
  const chats = new Map(authorized.map(chat => [key(chat.projectId, chat.conversationId), { ...chat }]));
  let latestMissing = 0;
  function update(projectId: string, conversationId: string, at: number, unread: boolean) {
    const chat = chats.get(key(projectId, conversationId));
    if (!chat) {
      if (Number.isFinite(at)) latestMissing = Math.max(latestMissing, at);
      return;
    }
    if (Number.isFinite(at)) chat.at = Math.max(chat.at, at);
    if (unread) chat.unread = true;
  }
  for (const visit of visits) update(visit.projectId, visit.conversationId, visit.visitedAt, false);
  for (const item of inboxItems) update(item.projectId, item.conversationId, Date.parse(item.lastMessageAt), true);
  for (const item of notifications) {
    if (item.eventName !== "conversation.reply" || typeof item.resourceId !== "string") continue;
    const target = getHomeNotificationTarget(item);
    if (target?.projectId && target.conversationId) {
      update(target.projectId, target.conversationId, Date.parse(item.occurredAt), homeNotificationMakesUnread(item));
    }
  }
  return { chats: [...chats.values()], latestMissing };
}
