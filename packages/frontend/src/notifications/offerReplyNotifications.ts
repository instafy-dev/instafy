import type { StatusContextValue } from "../status/StatusProvider";
import { statusBehavior } from "../status/statusBehavior";
import { getNotificationSession, getPushSessionReader } from "./notificationSession";

export const REPLY_NOTIFICATIONS_ID = "reply-notifications";

// Keep the offer and its result outside the transcript. Only the button may
// request permission, and a queued offer must never enable a different account.
export function offerReplyNotifications(
  showStatus: StatusContextValue["showStatus"],
  enable: () => Promise<boolean>,
  markSeen?: () => void,
) {
  const userId = getNotificationSession()?.userId;
  if (!userId) return;
  const options = { id: REPLY_NOTIFICATIONS_ID, nonPreemptive: true, behavior: statusBehavior.informational };
  const request = async () => {
    if (getNotificationSession()?.userId !== userId) return;
    showStatus("Requesting permission…", "info", 15_000, options);
    const current = getPushSessionReader();
    const enabled = await enable().catch(() => false);
    if (!current()) return;
    if (enabled) {
      showStatus("Notifications enabled.", "success", 3_000, options);
    } else {
      showStatus("Notifications were not enabled. Check your device settings.", "error", 12_000, {
        ...options, actionLabel: "Retry", onAction: request,
      });
    }
  };
  showStatus("Get notified when replies arrive?", "info", 15_000, {
    ...options, optionalAction: true, actionLabel: "Enable", onAction: request,
    onShow: () => {
      if (getNotificationSession()?.userId === userId) markSeen?.();
    },
  });
}
