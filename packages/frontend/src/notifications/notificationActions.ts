import { Capacitor } from "@capacitor/core";
import { currentAccountSlot, isCurrentAccountSelected, storedAccount } from "../auth/accountSlots";
import { getAppRouter } from "../navigation/appRouterBridge";
import { announceNotificationReceived, NOTIFICATION_NAVIGATE_EVENT, NOTIFICATION_RECEIVED_EVENT, routeNotificationClick } from "./notificationPresentation";
import { getNotificationSession } from "./notificationSession";
import { buildNotificationClickUrl, parseNotificationClickUrl, UUID_PATTERN } from "./notificationContract";

// A retained login is a candidate only while Studio has a guard for unsaved work.
// Resolve it again on activation. A probe never reserves a login for a later click.
type RetainedClick = (accountId: string) => ((path: string) => void) | undefined;
let retainedClick: RetainedClick | undefined;
export function registerRetainedNotificationClick(handler: RetainedClick) {
  retainedClick = handler;
  return () => { if (retainedClick === handler) retainedClick = undefined; };
}

function retainedActivation(event: MessageEvent) {
  const accountId = event.data?.accountId;
  if (!event.isTrusted || event.origin !== window.location.origin || typeof ServiceWorker === "undefined" ||
    !(event.source instanceof ServiceWorker) || event.source.scriptURL !== new URL("/sw.js", window.location.origin).href ||
    typeof accountId !== "string" || !UUID_PATTERN.test(accountId)) return;
  return retainedClick?.(accountId.toLowerCase());
}

type ListenerHandle = { remove: () => Promise<void> };
export function installNotificationActionListeners(): () => void {
  let disposed = false;
  const handles: ListenerHandle[] = [];
  const add = (handle: ListenerHandle) => { if (disposed) void handle.remove(); else handles.push(handle); };
  const onNavigate = (event: Event) => {
    const url = (event as CustomEvent<{url?: unknown}>).detail?.url;
    const click = parseNotificationClickUrl(url);
    const session = getNotificationSession();
    if (!click || typeof url !== "string" || (session && session.userId !== click.accountId)) return;
    // Keep the current webview and its auth bootstrap. RequireAuth holds a
    // cold tap until the restored account can be checked.
    const router = getAppRouter();
    if (router) void router.navigate(url);
    else window.location.assign(url);
  };
  window.addEventListener(NOTIFICATION_NAVIGATE_EVENT, onNavigate);
  const receive = (payload: { accountId?: unknown; url?: unknown } | null) => {
    const owner = getNotificationSession();
    if (!disposed && owner && payload?.accountId === owner.userId) announceNotificationReceived(owner.userId, payload.url);
  };
  const onMessage = (event: MessageEvent) => {
    const { data, ports } = event;
    if (data?.type === NOTIFICATION_RECEIVED_EVENT) receive(data);
    if (data?.type === "instafy:notification-owner") {
      const session = getNotificationSession();
      let owner: string | null = null;
      if (isCurrentAccountSelected()) {
        if (!session) owner = storedAccount(currentAccountSlot) ? null : "signed-out";
        else if (session.userId === data.accountId) owner = "match";
        else if (retainedActivation(event)) owner = "retained";
      }
      ports[0]?.postMessage(owner);
    }
    if (data?.type === "instafy:notification-switch") {
      const path = buildNotificationClickUrl(data);
      if (path) retainedActivation(event)?.(path);
    }
    // The login may have changed since the ownership check.
    if (data?.type === "instafy:notification-click" && isCurrentAccountSelected() &&
        data.accountId && getNotificationSession()?.userId === data.accountId) routeNotificationClick(data);
  };
  navigator.serviceWorker?.addEventListener("message", onMessage);
  if (Capacitor.isNativePlatform()) {
    void (async () => {
      const { PushNotifications } = await import("@capacitor/push-notifications");
      // Capacitor releases a retained cold-start tap to the *first* listener.
      // A discarded StrictMode mount must never claim that callback.
      if (disposed) return;
      add(await PushNotifications.addListener("pushNotificationActionPerformed", (action) => {
        if (!disposed && action.actionId === "tap") routeNotificationClick(action.notification.data);
      }));
      if (disposed) return;
      add(await PushNotifications.addListener("pushNotificationReceived", notification => receive(notification.data)));
      const { LocalNotifications } = await import("@capacitor/local-notifications");
      if (disposed) return;
      add(await LocalNotifications.addListener("localNotificationActionPerformed", (action) => {
        if (!disposed && action.actionId === "tap") routeNotificationClick(action.notification.extra);
      }));
    })().catch(() => { /* The center remains available without native plugins. */ });
  }
  return () => {
    disposed = true;
    window.removeEventListener(NOTIFICATION_NAVIGATE_EVENT, onNavigate);
    navigator.serviceWorker?.removeEventListener("message", onMessage);
    for (const handle of handles) void handle.remove();
  };
}
