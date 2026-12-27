import { getNotificationSession } from "./notificationSession";
import { buildNotificationClickUrl, canonicalNotificationUrl, UUID_PATTERN } from "./notificationContract";
export const NOTIFICATION_RECEIVED_EVENT = "instafy:notification-received";
export const NOTIFICATION_NAVIGATE_EVENT = "instafy:notification-navigate";

/** A foreground delivery or successful tap can arrive after a missed live
 * event. Only the matching account's conversation needs to recheck its cards. */
export function announceNotificationReceived(userId: string, url: unknown) {
  const target = canonicalNotificationUrl(url);
  const params = target ? new URL(target, "https://instafy.invalid").searchParams : null;
  const projectId = params?.get("projectId");
  const conversationId = params?.get("conversationControllerId");
  window.dispatchEvent(new CustomEvent(NOTIFICATION_RECEIVED_EVENT, {
    detail: projectId && conversationId ? { userId, projectId, conversationId } : null,
  }));
}

function openPresentationDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("instafy-notifications", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("presentation");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
/** An atomic, shared claim prevents simultaneous SW, tabs and toast presentation. */
export async function claimNotificationPresentation(accountId: string, eventId: string): Promise<boolean> {
  if (!UUID_PATTERN.test(accountId) || !UUID_PATTERN.test(eventId)) return false;
  try {
    const db = await openPresentationDatabase();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction("presentation", "readwrite");
      const store = tx.objectStore("presentation");
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const old = store.openCursor();
      old.onsuccess = () => {
        const cursor = old.result;
        if (!cursor) return;
        if (typeof cursor.value === "number" && cursor.value < cutoff) cursor.delete();
        cursor.continue();
      };
      const request = store.add(Date.now(), `${accountId}:${eventId}`);
      let claimed = false;
      request.onsuccess = () => { claimed = true; };
      tx.oncomplete = () => { db.close(); resolve(claimed); };
      tx.onabort = () => { db.close(); resolve(false); };
      tx.onerror = () => { /* onabort resolves duplicate constraints */ };
    });
  } catch {
    // If durable deduplication is unavailable, the center still contains the event.
    return false;
  }
}
/** A refused Desktop presentation (for example another window took focus)
 * must not suppress a later toast or a retry for the full claim lifetime. */
export async function releaseNotificationPresentation(accountId: string, eventId: string): Promise<void> {
  if (!UUID_PATTERN.test(accountId) || !UUID_PATTERN.test(eventId)) return;
  try {
    const db = await openPresentationDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("presentation", "readwrite");
      tx.objectStore("presentation").delete(`${accountId}:${eventId}`);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    });
  } catch { /* The event remains unread in Home. */ }
}
// A PushSubscription belongs to the browser profile. A different signed-in
// tab can own it. Read both the service worker gate and the last confirmed
// registration in one transaction before deferring a foreground alert.
export async function webPushOwnership(releasing?: string) {
  try {
    const db = await openPresentationDatabase();
    return await new Promise<{ active: unknown; registered: unknown }>((resolve, reject) => {
      const tx = db.transaction("presentation", releasing ? "readwrite" : "readonly");
      const store = tx.objectStore("presentation");
      const active = store.get("active-account");
      const registered = store.get("web-push-owner");
      if (releasing) registered.onsuccess = () => {
        if (registered.result === releasing) store.delete("web-push-owner");
      };
      tx.oncomplete = () => { db.close(); resolve({ active: active.result, registered: registered.result }); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    });
  } catch { return null; }
}

export async function publishNotificationAccount(
  accountId: string | null,
  options?: { confirmedWebPush?: boolean; releasing?: string },
): Promise<void> {
  try {
    const db = await openPresentationDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("presentation", "readwrite");
      const store = tx.objectStore("presentation");
      if (options?.releasing) {
        const owner = store.get("active-account");
        owner.onsuccess = () => {
          if (owner.result === options.releasing) store.put(null, "active-account");
        };
      } else if (!options?.confirmedWebPush || getNotificationSession()?.userId === accountId) {
        store.put(accountId, "active-account");
        if (options?.confirmedWebPush) store.put(accountId, "web-push-owner");
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    });
  } catch { /* Push fails closed without account state. */ }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.controller?.postMessage({ type: "instafy:notification-account", accountId });
  }
}
export function routeNotificationClick(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const value = payload as Record<string, unknown>;
  const url = buildNotificationClickUrl(value);
  if (!url) return false;
  const session = getNotificationSession();
  if (session && value.accountId !== session.userId) return false;
  // RequireAuth preserves this IDs-only path when no session exists.
  window.dispatchEvent(new CustomEvent(NOTIFICATION_NAVIGATE_EVENT, { detail: { url } }));
  return true;
}
