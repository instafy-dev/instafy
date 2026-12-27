import { currentAccountSlot, getAccountSession, isAccountSignedIn, observeSignedInAccounts, type StudioAccount } from "../auth/session";
import { controllerClient } from "../sdk/instafy";
import { areMessageNotificationsEnabled, desktopNotificationAccountsEnabled, isAppInForeground, notifyAssistantMessage } from "./assistantMessageNotifications";
import type { NotificationPreferences, ProductNotification } from "./notificationContract";
import { claimNotificationPresentation, releaseNotificationPresentation } from "./notificationPresentation";

export function localNotificationEnabled(prefs: NotificationPreferences, category: ProductNotification["category"]) {
  return !prefs.preferences.some(p => p.category === category && p.channel === "local" && !p.enabled);
}

/** Both the visible login and retained logins use the same event claim. A
 * successful display is seen, never read. Only opening the destination reads it. */
export async function presentDesktopNotification(
  userId: string, item: ProductNotification, prefs: NotificationPreferences, isCurrent: () => boolean, accountSlot?: string,
): Promise<boolean> {
  if (!isCurrent() || isAppInForeground() || !areMessageNotificationsEnabled(userId) ||
    !localNotificationEnabled(prefs, item.category) || !(await claimNotificationPresentation(userId, item.id))) return false;
  let presented = false;
  try {
    if (!isCurrent() || isAppInForeground()) return false;
    presented = await notifyAssistantMessage({
      title: "Instafy", body: prefs.hidePreviews === false ? item.body : "You have a new notification.",
      url: item.url, eventId: item.id, accountId: userId, ...(accountSlot ? { accountSlot } : {}),
    });
    return presented;
  } catch {
    return false;
  } finally {
    if (!presented) await releaseNotificationPresentation(userId, item.id);
  }
}

async function pollRetainedAccount(account: StudioAccount, since: number, current: () => boolean) {
  const { userId, slot } = account;
  const isCurrent = () => current() && isAccountSignedIn(account);
  if (!isCurrent() || !areMessageNotificationsEnabled(userId)) return;
  const session = await getAccountSession(account);
  if (!session?.accessToken || session.userId !== userId || !isCurrent()) return;
  const owner = { expectedUserId: userId, isCurrent };
  const { accessToken } = session;
  // Only the newest unread page is needed for alerts. Retained accounts'
  // contents never enter the active Home, open-chat state or in-app toasts.
  const page = await controllerClient.notifications.list({ view: "unread", accessToken, ...owner });
  if (!isCurrent() || isAppInForeground()) return;
  const fresh = page.items.filter(item => !item.seenAt && !item.readAt && !item.archivedAt && Date.parse(item.occurredAt) > since);
  if (!fresh.length) return;
  const prefs = await controllerClient.notifications.getPreferences(accessToken, owner);
  for (const item of fresh.reverse()) {
    if (!isCurrent() || isAppInForeground()) return;
    if (await presentDesktopNotification(userId, item, prefs, isCurrent, slot) && isCurrent()) {
      await controllerClient.notifications.updateState({ id: item.id, action: "seen", accessToken, ...owner }).catch(() => {});
    }
  }
}

/** Browser/mobile push has a separate owner. Electron relies on this timer
 * while the ordinary UI polling gate is idle or stopped in a hidden window. */
export function startDesktopNotificationPolling(
  userId: string, interval: number, checkActive: () => void, baseline: () => number | null, current: () => boolean,
) {
  if (typeof window.instafyDesktop?.notify !== "function") return;
  let stopped = false;
  let retained: StudioAccount[] = [];
  const pending = new Set<string>();
  const unsubscribe = desktopNotificationAccountsEnabled() ? observeSignedInAccounts(accounts => {
    retained = accounts.filter(account => account.slot !== currentAccountSlot && account.userId !== userId);
  }) : undefined;
  const eligible = () => !stopped && current() && desktopNotificationAccountsEnabled() &&
    isAccountSignedIn({ slot: currentAccountSlot, userId });
  const timer = window.setInterval(() => {
    if (stopped || !current() || isAppInForeground()) return;
    if (areMessageNotificationsEnabled(userId)) checkActive();
    const since = baseline();
    if (since === null || !eligible()) return;
    for (const account of retained) {
      const key = `${account.slot}:${account.userId}`;
      if (pending.has(key)) continue;
      pending.add(key);
      void pollRetainedAccount(account, since, eligible)
        .catch(() => { /* Keep one unavailable account from blocking the others. */ })
        .finally(() => pending.delete(key));
    }
  }, interval);
  return () => { stopped = true; window.clearInterval(timer); unsubscribe?.(); };
}
