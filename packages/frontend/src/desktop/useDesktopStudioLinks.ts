import { useLayoutEffect } from "react";
import { getAppRouter } from "../navigation/appRouterBridge";
import { parseNotificationClickUrl } from "../notifications/notificationContract";

/** Only this signed-in Studio may consume Desktop links. Let React Router
 * apply its ordinary draft blockers, history and workspace access checks. */
export function useDesktopStudioLinks(userId: string | null) {
  useLayoutEffect(() => {
    if (!userId) return;
    const router = getAppRouter();
    if (!router) return;
    return window.instafyDesktop?.onStudioLink?.((path) => {
      if (path !== "/studio" && !path.startsWith("/studio?")) return;
      const url = new URL(path, window.location.origin);
      if (url.hash) return;
      if (url.searchParams.has("notificationAccountId") || url.searchParams.has("notificationEventId")) {
        if (parseNotificationClickUrl(path)?.accountId !== userId) return;
      }
      void router.navigate(path);
    });
  }, [userId]);
}
