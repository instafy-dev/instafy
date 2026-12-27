import { currentAccountSlot, getAccountSession, isAccountSignedIn, switchAccount } from "../auth/session";
import { controllerClient } from "../sdk/instafy";
import { beginAccountNavigation, type AccountChangeGuard } from "../navigation/accountNavigation";
import { desktopNotificationAccountsEnabled } from "./assistantMessageNotifications";
import { parseNotificationClickUrl } from "./notificationContract";

declare global {
  interface Window {
    __INSTAFY_IS_NOTIFICATION_OWNER__?: (slot: string, userId: string) => boolean;
  }
}

/** Only an activation from the Desktop shell can request an account change.
 * A pasted link or a notificationAccountId query parameter never selects a login. */
export function installNotificationAccountClick(
  userId: string | null, navigate: (url: string) => void, guard: AccountChangeGuard,
) {
  const desktop = window.instafyDesktop;
  if (!desktop?.onNotificationClick || !userId || !desktopNotificationAccountsEnabled()) return;
  let stopped = false;
  const owns = (slot: string, owner: string) => !stopped && desktopNotificationAccountsEnabled() &&
    isAccountSignedIn({ slot: currentAccountSlot, userId }) && isAccountSignedIn({ slot, userId: owner });
  window.__INSTAFY_IS_NOTIFICATION_OWNER__ = owns;

  async function open(path: string, slot: string) {
    const click = parseNotificationClickUrl(path);
    if (!click) return;
    const account = { slot, userId: click.accountId };
    if (!owns(slot, account.userId)) return;
    const latest = beginAccountNavigation();
    const isCurrent = () => latest() && owns(slot, account.userId);

    // The account may have lost access since the banner appeared. Use its
    // authorized ledger, including older pages and events read on another device.
    const revalidate = async () => {
      const session = await getAccountSession(account);
      if (!isCurrent() || !session?.accessToken || session.userId !== click.accountId) return false;
      const cursors = new Set<string>();
      let before: string | null = null;
      do {
        const page = await controllerClient.notifications.list({
          view: "all", before, limit: 100, accessToken: session.accessToken, expectedUserId: click.accountId, isCurrent,
        });
        if (!isCurrent()) return false;
        const item = page.items.find(row => row.id === click.eventId);
        if (item) return !item.archivedAt && item.url === click.resourceUrl;
        before = page.nextCursor;
        if (!before || cursors.has(before)) return false;
        cursors.add(before);
      } while (isCurrent());
      return false;
    };
    if (!await revalidate() || !isCurrent()) return;
    if (slot === currentAccountSlot) navigate(path);
    else await switchAccount(account, path, guard, { isCurrent, revalidate });
  }

  const unsubscribe = desktop.onNotificationClick((path, slot) => {
    void open(path, slot).catch(() => {
      // Fail closed on network/session errors. Nothing was acknowledged.
    });
  });
  return () => {
    stopped = true;
    unsubscribe();
    if (window.__INSTAFY_IS_NOTIFICATION_OWNER__ === owns) delete window.__INSTAFY_IS_NOTIFICATION_OWNER__;
  };
}
