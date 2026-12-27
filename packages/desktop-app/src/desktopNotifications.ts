import type { BrowserWindow, IpcMainInvokeEvent, Notification } from "electron";
import { resolveDesktopNotificationBody, resolveDesktopNotificationClickTargetUrl } from "./deepLinks";

export interface DesktopNotificationPayload {
  body?: string;
  url?: string;
  eventId?: string;
  accountId?: string;
  accountSlot?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createDesktopNotificationPresenter(options: {
  native: typeof Notification;
  getWindows: () => BrowserWindow[];
  getStartUrl: () => string;
  focus: (window: BrowserWindow) => void;
  openLegacyTarget: (url: string) => void;
  visibleSessionScript: string;
}) {
  // Retain a bounded set of native objects so a later Notification Center
  // activation can reach its handler even on platforms that never emit close.
  const active = new Set<Notification>();

  return async (event: IpcMainInvokeEvent, payload: DesktopNotificationPayload): Promise<boolean> => {
    const target = resolveDesktopNotificationClickTargetUrl(payload, options.getStartUrl());
    if (!target || !options.native.isSupported()) return false;
    const { accountSlot, accountId } = payload;
    if (accountSlot !== undefined && (typeof accountSlot !== "string" ||
      (accountSlot !== "default" && !UUID.test(accountSlot)))) return false;
    const window = options.getWindows().find(w => w.webContents === event.sender);
    const frame = event.senderFrame;
    if (!window || !frame || frame !== event.sender.mainFrame) return false;

    const url = new URL(target);
    const path = url.pathname + url.search;
    async function ownsNotification(current: Electron.WebFrameMain): Promise<boolean> {
      if (new URL(current.url).origin !== url.origin) return false;
      if (accountSlot === undefined) {
        const session = await current.executeJavaScript(options.visibleSessionScript);
        return !!session && typeof session === "object" && "userId" in session && session.userId === accountId;
      }
      // The top-level Studio document can attest to a retained login without
      // exporting its credentials or changing the visible session for other IPC.
      const args = [accountSlot, accountId].map(value => JSON.stringify(value)).join(",");
      return await current.executeJavaScript(
        `globalThis.__INSTAFY_IS_NOTIFICATION_OWNER__?.(${args}) === true`,
      ) === true;
    }
    if (!await ownsNotification(frame).catch(() => false) || window.isDestroyed() ||
      frame !== window.webContents.mainFrame || options.getWindows().some(w => w.isFocused())) return false;

    const notification = new options.native({ title: "Instafy", body: resolveDesktopNotificationBody(payload.body) });
    const activate = async () => {
      if (window.isDestroyed()) {
        // Preserve the old cold-window login flow. Never replay a switch into
        // a different window, which has its own selected login and drafts.
        if (accountSlot === undefined && !options.getWindows().length) options.openLegacyTarget(target);
        return;
      }
      const current = window.webContents.mainFrame;
      if (!await ownsNotification(current) || window.isDestroyed() || current !== window.webContents.mainFrame) return;
      if (accountSlot !== undefined) {
        current.send("instafy:notificationClick", path, accountSlot);
      } else {
        void window.loadURL(target);
      }
      options.focus(window);
    };

    return new Promise<boolean>((resolve) => {
      active.add(notification);
      if (active.size > 256) {
        const oldest = active.values().next().value;
        if (oldest) {
          active.delete(oldest);
          oldest.close();
        }
      }
      const timeout = setTimeout(() => {
        finish(false);
        notification.close();
      }, 15_000);
      function finish(shown: boolean) {
        clearTimeout(timeout);
        if (!shown) active.delete(notification);
        resolve(shown);
      }
      notification.once("show", () => finish(true));
      notification.once("failed", () => finish(false));
      notification.once("close", () => finish(false));
      notification.once("click", () => {
        if (!active.delete(notification)) return;
        finish(true);
        void activate().catch(() => { /* The owning document may have gone away. */ });
      });
      try { notification.show(); } catch { finish(false); }
    });
  };
}
