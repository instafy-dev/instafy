import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { prepareStudio } from "../utils/harness.js";

test("hides reply contents in the background and acknowledges the click once during chat load", async ({ page }) => {
  const eventId = randomUUID();
  const conversationId = randomUUID();
  const messageId = randomUUID();
  let projectId: string | null = null;
  let available = false;
  let seenAt: string | null = null;
  const readIds: string[] = [];
  await page.route(/\/me\/notifications(?:\?|$)/, async (route) => {
    await route.fulfill({ json: {
      ok: true, nextCursor: null, unreadCount: available ? 1 : 0, asOf: new Date().toISOString(),
      items: available ? [{ id: eventId, version: 1, eventName: "conversation.reply", category: "conversations", resourceType: "conversation", resourceId: conversationId, occurredAt: new Date().toISOString(), title: "An unsafe arbitrary title", body: "Private prompt and assistant response", url: `/studio?projectId=${projectId}&conversationControllerId=${conversationId}`, seenAt, readAt: null, archivedAt: null }] : [],
    } });
  });
  await page.route(/\/me\/notifications\/preferences$/, (route) => route.fulfill({ json: { ok: true, hidePreviews: true, preferences: [{ category: "conversations", channel: "local", enabled: true }, { category: "conversations", channel: "web_push", enabled: false }] } }));
  await page.route(/\/me\/notifications\/state$/, async (route) => {
    const { id, action } = route.request().postDataJSON();
    if (action === "read") {
      readIds.push(id);
      // Let the conversation hydrate while its click receipt is in flight.
      await expect(page.locator(`[data-chat-scroll-message-id="${messageId}"]`)).toBeVisible();
    }
    seenAt = new Date().toISOString();
    await route.fulfill({ json: { ok: true } });
  });
  await page.addInitScript(() => {
    const calls: Array<{ title: string; options?: { body?: string; tag?: string } }> = [];
    (window as unknown as { __PW_NOTIFICATIONS__?: typeof calls }).__PW_NOTIFICATIONS__ = calls;
    class FakeNotification {
      static permission = "granted";
      static async requestPermission() { return "granted"; }
      constructor(title: string, options?: { body?: string; tag?: string }) { calls.push({ title, options }); }
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });
  });
  projectId = await prepareStudio(page, { waitForHostedRuntime: false });
  if (!projectId) throw new Error("spaceId missing");
  const accountId = await page.evaluate(async () => {
    const client = (window as typeof window & { __INSTAFY_SUPABASE__?: { auth: { getSession: () => Promise<{ data: { session: { user: { id: string } } | null } }> } } }).__INSTAFY_SUPABASE__;
    const session = (await client?.auth.getSession())?.data.session;
    if (!session) throw new Error("Authenticated notification account missing");
    window.localStorage.setItem(`instafy.notifications.enabled:${session.user.id}`, "1");
    // Exercise local browser presentation, not real external delivery.
    (document as unknown as { hasFocus: () => boolean }).hasFocus = () => false;
    return session.user.id;
  });
  available = true;
  await page.evaluate(() => window.dispatchEvent(new Event("instafy:notification-received")));
  const calls = () => page.evaluate(() => (window as unknown as { __PW_NOTIFICATIONS__: Array<{ title: string; options?: { body?: string; tag?: string } }> }).__PW_NOTIFICATIONS__);
  await expect.poll(async () => (await calls()).length).toBe(1);
  const notification = (await calls())[0];
  expect(notification.title).toBe("Instafy");
  expect(notification.options?.body).toBe("You have a new notification.");
  expect(notification.options?.tag).toBe(`${accountId}:${eventId}`);
  await expect.poll(() => seenAt).not.toBeNull();
  const refresh = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/me/notifications") && url.searchParams.get("view") === "unread";
  });
  await page.evaluate(() => window.dispatchEvent(new Event("instafy:notification-received")));
  await refresh;
  expect(await calls()).toHaveLength(1);

  const createdAt = new Date().toISOString();
  const message = {
    id: messageId, conversationId, projectId, role: "assistant", content: "Notification destination", metadata: {}, createdAt,
  };
  await page.route(url => url.pathname.endsWith(`/projects/${projectId}/conversations`), route => route.fulfill({ json: [{
    id: conversationId, projectId, createdBy: accountId, visibility: "private", metadata: { title: "Test conversation" },
    createdAt, updatedAt: createdAt, lastMessageId: message.id, lastMessageAt: createdAt, lastMessagePreview: message.content,
  }] }));
  await page.route(url => url.pathname.endsWith(`/conversations/${conversationId}/messages`), route =>
    route.fulfill({ json: { messages: [message], hasMore: false, nextCursor: null } }));
  const query = new URLSearchParams({
    projectId, conversationControllerId: conversationId, notificationEventId: eventId, notificationAccountId: accountId,
  });
  await page.goto(`/studio?${query}`, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(url => url.searchParams.get("conversationControllerId") === conversationId &&
    !url.searchParams.has("notificationEventId"));
  expect(readIds).toEqual([eventId]);
});
