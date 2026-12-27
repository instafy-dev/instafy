import { Capacitor } from "@capacitor/core";
import { currentAccountSlot, isCurrentAccountSelected, storedAccount } from "../auth/accountSlots";
import { getAppRouter } from "../navigation/appRouterBridge";
import { announceNotificationReceived, NOTIFICATION_NAVIGATE_EVENT, NOTIFICATION_RECEIVED_EVENT, routeNotificationClick } from "./notificationPresentation";
import { getNotificationSession } from "./notificationSession";
import { parseNotificationClickUrl } from "./notificationContract";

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
  const onMessage = ({ data, ports }: MessageEvent) => {
    if (data?.type === NOTIFICATION_RECEIVED_EVENT) receive(data);
    if (data?.type === "instafy:notification-owner") {
      const session = getNotificationSession();
      const owner = !isCurrentAccountSelected() ? null
        : session ? (session.userId === data.accountId ? "match" : null)
          : storedAccount(currentAccountSlot) ? null : "signed-out";
      ports[0]?.postMessage(owner);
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
