import { controllerJsonRequest } from "./client";
import { resolveControllerRequestContext } from "./core";
import { pinnedRequestContext, type RequestOwner } from "./pinnedRequest";
import { canonicalNotificationUrl, isNotificationEventName, NOTIFICATION_CATEGORIES, NOTIFICATION_EVENT_LABELS, UUID_PATTERN, type NotificationPage, type NotificationPreferences, type ProductNotification } from "../../notifications/notificationContract";

export async function listProductNotifications(params: RequestOwner & { view?: "all" | "unread"; before?: string | null; limit?: number; accessToken?: string } = {}): Promise<NotificationPage> {
  const pinned = params.expectedUserId !== undefined;
  const requestContext = pinned ? await pinnedRequestContext(params.accessToken, params) : undefined;
  const result = await controllerJsonRequest<NotificationPage>({
    path: "/me/notifications", searchParams: { view: params.view ?? "all", before: params.before, limit: params.limit ?? 25 },
    accessToken: params.accessToken, requestContext, fallbackError: "Unable to load notifications",
  });
  if (pinned && !params.isCurrent?.()) throw new Error("The notification session changed.");
  if (!result.success) throw new Error(result.error);
  const page = result.value;
  if (!Array.isArray(page.items) || typeof page.asOf !== "string" || !Number.isFinite(page.unreadCount)) throw new Error("Invalid notification response.");
  const items: ProductNotification[] = [];
  for (const item of page.items) {
    if (!item || typeof item !== "object" || item.version !== 1) continue;
    const url = canonicalNotificationUrl(item.url);
    if (!UUID_PATTERN.test(item.id) || !isNotificationEventName(item.eventName) || !url || !NOTIFICATION_CATEGORIES.includes(item.category)) continue;
    items.push({ ...item, url, title: "Instafy", body: NOTIFICATION_EVENT_LABELS[item.eventName] });
  }
  return { items, nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null, unreadCount: Math.max(0, page.unreadCount), asOf: page.asOf };
}
export async function updateProductNotificationState(params: RequestOwner & {
  id: string;
  action: "seen" | "read" | "archive";
  accessToken?: string;
}): Promise<void> {
  const pinned = params.expectedUserId !== undefined;
  const requestContext = pinned ? await pinnedRequestContext(params.accessToken, params) : undefined;
  const result = await controllerJsonRequest({
    path: "/me/notifications/state", method: "POST", accessToken: params.accessToken,
    ...(requestContext ? { requestContext } : {}),
    body: { id: params.id, action: params.action, ...(pinned ? { expectedUserId: params.expectedUserId } : {}) },
    fallbackError: "Unable to update notification",
  });
  if (!result.success) throw new Error(result.error);
}
export async function readAllProductNotifications(params: { before: string; accessToken?: string }): Promise<void> {
  const result = await controllerJsonRequest({ path: "/me/notifications/read-all", method: "POST", accessToken: params.accessToken, body: { before: params.before }, fallbackError: "Unable to mark notifications read" });
  if (!result.success) throw new Error(result.error);
}

/** Acknowledge only persisted source messages the caller actually displayed. */
export async function readConversationProductNotifications(params: {
  conversationId: string;
  messageIds: string[];
  expectedUserId: string;
  accessToken: string;
  isCurrent: () => boolean;
}): Promise<void> {
  if (!UUID_PATTERN.test(params.conversationId) || !UUID_PATTERN.test(params.expectedUserId) ||
    !params.accessToken.trim() || params.messageIds.length === 0 || params.messageIds.length > 100 ||
    params.messageIds.some((id) => !UUID_PATTERN.test(id))) {
    throw new Error("Invalid conversation notification acknowledgement.");
  }
  if (!params.isCurrent()) throw new Error("The notification session changed.");
  const requestContext = await resolveControllerRequestContext(params.accessToken);
  // A custom controller binding may replace an explicit token. Never send an
  // acknowledgement observed under one account with that other credential.
  if (!params.isCurrent() || requestContext.accessToken !== params.accessToken) {
    throw new Error("The notification session changed.");
  }
  const result = await controllerJsonRequest<{ ok: boolean }>({
    path: "/me/notifications/conversation-read",
    method: "POST",
    requestContext,
    body: {
      conversationId: params.conversationId,
      messageIds: [...new Set(params.messageIds)],
      expectedUserId: params.expectedUserId,
    },
    fallbackError: "Unable to acknowledge conversation notifications",
  });
  if (!result.success) throw new Error(result.error);
  if (result.value?.ok !== true) throw new Error("Invalid conversation notification acknowledgement response.");
}
export async function getProductNotificationPreferences(accessToken?: string, owner?: RequestOwner): Promise<NotificationPreferences> {
  const requestContext = owner ? await pinnedRequestContext(accessToken, owner) : undefined;
  const result = await controllerJsonRequest<NotificationPreferences>({ path: "/me/notifications/preferences", accessToken, requestContext, fallbackError: "Unable to load notification preferences" });
  if (owner && !owner.isCurrent?.()) throw new Error("The notification session changed.");
  if (!result.success) throw new Error(result.error);
  return result.value;
}
export async function saveProductNotificationPreferences(params: Partial<NotificationPreferences> & { accessToken?: string }): Promise<NotificationPreferences> {
  const result = await controllerJsonRequest<NotificationPreferences>({ path: "/me/notifications/preferences", method: "POST", accessToken: params.accessToken, body: { hidePreviews: params.hidePreviews, preferences: params.preferences }, fallbackError: "Unable to save notification preferences" });
  if (!result.success) throw new Error(result.error);
  return result.value;
}
