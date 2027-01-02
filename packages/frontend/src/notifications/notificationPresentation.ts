import { currentAccountSlot, DEFAULT_SLOT, storedAccounts } from "../auth/accountSlots";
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
// Push subscriptions belong to a service worker registration. Keep the
// existing default login on the app worker and isolate each additional login.
export function webPushScope(slot = currentAccountSlot) {
  return slot === DEFAULT_SLOT ? "/" : `/instafy-push/${slot}/`;
}

// Keep these keys in sync with public/sw.js. Presentation claims still dedupe
// by account/event across all tabs and registrations.
function pushKey(key: string, slot = currentAccountSlot) {
  const scope = webPushScope(slot);
  return scope === "/" ? key : `${key}:${scope}`;
}

// A login can still own the old shared root registration or a duplicate
// sign-in. Close its other gates atomically on confirmation and on release,
// including a sign-out before the new subscription has been registered.
function retireOtherGates(store: IDBObjectStore, userId: string) {
  const retired: string[] = [];
  const slots = new Set([DEFAULT_SLOT]);
  for (const account of storedAccounts()) if (account.userId === userId) slots.add(account.slot);
  slots.delete(currentAccountSlot);
  for (const slot of slots) {
    const key = pushKey("web-push-owner", slot);
    const previous = store.get(key);
    previous.onsuccess = () => {
      if (previous.result !== userId) return;
      store.delete(key);
      retired.push(webPushScope(slot));
    };
  }
  return retired;
}

export async function webPushOwnership(change?: { confirm: string } | { release: string }) {
  try {
    const db = await openPresentationDatabase();
    return await new Promise<{ active: unknown; registered: unknown; retired: string[] }>((resolve, reject) => {
      const tx = db.transaction("presentation", change ? "readwrite" : "readonly");
      const store = tx.objectStore("presentation");
      const activeKey = pushKey("active-account");
      const ownerKey = pushKey("web-push-owner");
      const active = store.get(activeKey);
      const registered = store.get(ownerKey);
      let retired: string[] = [];
      if (change && "release" in change) {
        retired = retireOtherGates(store, change.release);
        registered.onsuccess = () => {
          if (registered.result === change.release) store.delete(ownerKey);
        };
      } else if (change && getNotificationSession()?.userId === change.confirm) {
        retired = retireOtherGates(store, change.confirm);
        store.put(change.confirm, activeKey);
        store.put(change.confirm, ownerKey);
      }
      tx.oncomplete = () => { db.close(); resolve({ active: active.result, registered: registered.result, retired }); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    });
  } catch { return null; }
}

export async function publishNotificationAccount(accountId: string | null, options?: { releasing: string }): Promise<void> {
  try {
    const db = await openPresentationDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("presentation", "readwrite");
      const store = tx.objectStore("presentation");
      const key = pushKey("active-account");
      if (options?.releasing) {
        const owner = store.get(key);
        owner.onsuccess = () => {
          if (owner.result === options.releasing) store.put(null, key);
        };
      } else store.put(accountId, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    });
  } catch { /* Push fails closed without account state. */ }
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
