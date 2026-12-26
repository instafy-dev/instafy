import { isAppForeground, subscribeForeground } from "../../../mobile/appForeground";

const reconnectEvent = "instafy:controller-stream-reconnected";

/** The controller stream has no replay. A suspended WebView can also miss
 * saves without closing the connection, so check again when it returns. */
export function onWorkspaceReconnect(projectId: string | null | undefined, refresh: () => void, onVisibility?: () => void) {
  function receive(event: Event) {
    if (projectId && (event as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) refresh();
  }
  function resume() {
    if (projectId && isAppForeground() && navigator.onLine) refresh();
  }
  window.addEventListener(reconnectEvent, receive);
  window.addEventListener("online", resume);
  const unsubscribe = subscribeForeground(onVisibility ?? resume);
  return () => {
    window.removeEventListener(reconnectEvent, receive);
    window.removeEventListener("online", resume);
    unsubscribe();
  };
}
