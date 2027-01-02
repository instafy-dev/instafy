import { createPushRegistrationQueue, getNotificationSession, getPushSessionReader, type NotificationSession } from "./notificationSession";
import { logNotificationDebug } from "./notificationsDebug";
import { webPushOwnership, webPushScope } from "./notificationPresentation";
import {
  type WebPushSubscriptionPayload,
  controllerClient,
} from "../sdk/instafy";

const mutateWebSubscription = createPushRegistrationQueue();

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padded = base64String.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64String.length / 4) * 4, "=");
  const raw = atob(padded);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function canUseWebPush(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return "serviceWorker" in navigator && "PushManager" in window;
}

function hasGrantedNotificationPermission(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (!("Notification" in window)) {
    return false;
  }
  return Notification.permission === "granted";
}

async function ensureServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!canUseWebPush()) {
    return null;
  }
  try {
    const scope = webPushScope();
    const registration = await navigator.serviceWorker.register("/sw.js", { scope });
    // ready refers to the current document's worker, always the app scope.
    if (scope === "/") return await navigator.serviceWorker.ready.catch(() => registration);
    if (registration.scope !== location.origin + scope) return null;
    if (registration.active) return registration;
    const worker = registration.installing ?? registration.waiting;
    if (!worker) return null;
    return await new Promise<ServiceWorkerRegistration | null>((resolve) => {
      const timeout = setTimeout(finish, 10_000);
      function finish() {
        clearTimeout(timeout);
        worker?.removeEventListener("statechange", changed);
        resolve(registration.active ? registration : null);
      }
      function changed() {
        if (registration.active || worker?.state === "redundant") finish();
      }
      worker.addEventListener("statechange", changed);
      changed();
    });
  } catch (_error) {
    return null;
  }
}

async function loadExistingSubscription(scope = webPushScope()): Promise<PushSubscription | null> {
  if (!canUseWebPush()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration(scope);
    // getRegistration falls back to the root when a login has no worker.
    if (!registration || registration.scope !== location.origin + scope) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

// A detached endpoint may no longer be discoverable when the user clicks
// Retry. Keep failures in this document only, scoped to the requesting login.
const failedRemovals = new Map<string, Set<string>>();

async function removeEndpoints({ userId, accessToken }: NotificationSession, retired: string[], current?: PushSubscription | null) {
  const pending = failedRemovals.get(userId) ?? new Set<string>();
  // The controller deletes only this user's endpoint. A different login may
  // have reclaimed an older worker, so never unsubscribe it in the browser.
  for (const sub of [current, ...await Promise.all(retired.map(loadExistingSubscription))]) {
    if (sub?.endpoint) pending.add(sub.endpoint);
  }
  await Promise.all([...pending].map(async endpoint => {
    const removed = await controllerClient.notifications.removeWebPushSubscription({ endpoint, accessToken });
    if (removed.success) pending.delete(endpoint);
  }));
  if (pending.size && getNotificationSession()?.userId === userId) failedRemovals.set(userId, pending);
  else failedRemovals.delete(userId);
  return pending.size === 0;
}

export async function hasActiveWebPushSubscription(userId: string): Promise<boolean> {
  if (!userId || !hasGrantedNotificationPermission()) return false;
  const subscription = await loadExistingSubscription();
  if (!subscription) return false;
  const owner = await webPushOwnership();
  const active = owner?.active === userId && owner.registered === userId;
  logNotificationDebug("web push subscription check", { active });
  return active;
}

export async function unregisterWebPushSubscription(session = getNotificationSession()): Promise<boolean> {
  if (!canUseWebPush()) {
    return true;
  }
  if (!session) return false;
  const owner = await webPushOwnership({ release: session.userId });
  const retired = owner?.retired ?? [];
  const subscription = owner?.registered && owner.registered !== session.userId
    ? null : await loadExistingSubscription();
  if (!subscription && !retired.length && !failedRemovals.has(session.userId)) return true;
  try { await subscription?.unsubscribe(); } catch { /* Still detach from the controller. */ }
  return mutateWebSubscription(() => removeEndpoints(session, retired, subscription));
}

function extractSubscriptionPayload(subscription: PushSubscription): WebPushSubscriptionPayload | null {
  try {
    const json = subscription.toJSON() as {
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
    };
    const endpoint = typeof json.endpoint === "string" ? json.endpoint.trim() : "";
    const p256dh = typeof json.keys?.p256dh === "string" ? json.keys.p256dh.trim() : "";
    const auth = typeof json.keys?.auth === "string" ? json.keys.auth.trim() : "";
    if (!endpoint || !p256dh || !auth) {
      return null;
    }
    return { endpoint, keys: { p256dh, auth } };
  } catch (_error) {
    return null;
  }
}

export async function ensureWebPushSubscriptionRegistered(): Promise<boolean> {
  const current = getPushSessionReader();
  if (!current()) return false;
  if (!canUseWebPush()) {
    logNotificationDebug("web push registration skipped: API unavailable");
    return false;
  }
  // Never trigger browser permission prompts here; explicit opt-in happens via UI actions.
  if (!hasGrantedNotificationPermission()) {
    return false;
  }

  const vapid = await controllerClient.notifications.getWebPushVapidPublicKey();
  const publicKey = vapid.success ? vapid.publicKey?.trim() ?? "" : "";
  if (!publicKey) {
    logNotificationDebug("web push registration failed: missing VAPID public key", {
      error: vapid.error ?? null,
    });
    return false;
  }

  const registration = await ensureServiceWorkerRegistration();
  if (!registration) {
    logNotificationDebug("web push registration failed: service worker unavailable");
    return false;
  }

  let subscription = await registration.pushManager.getSubscription();
  if (!current()) return false;
  if (!subscription) {
    try {
      const applicationServerKey = urlBase64ToUint8Array(publicKey);
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey.buffer as ArrayBuffer,
      });
    } catch (_error) {
      logNotificationDebug("web push registration failed: subscribe() threw");
      return false;
    }
  }

  const payload = extractSubscriptionPayload(subscription);
  if (!payload) {
    logNotificationDebug("web push registration failed: invalid subscription payload");
    return false;
  }

  return mutateWebSubscription(async () => {
    const session = current();
    if (!session) return false;
    const stored = await controllerClient.notifications.upsertWebPushSubscription({
      accessToken: session.accessToken,
      subscription: payload,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : undefined,
    });
    if (!current() && stored.success) {
      await controllerClient.notifications.removeWebPushSubscription({ endpoint: payload.endpoint, accessToken: session.accessToken });
      return false;
    }
    if (stored.success) {
      const owner = await webPushOwnership({ confirm: session.userId });
      failedRemovals.get(session.userId)?.delete(payload.endpoint);
      if (owner?.retired.length || failedRemovals.has(session.userId)) {
        await removeEndpoints(session, owner?.retired ?? []);
      }
    }
    logNotificationDebug("web push registration upsert result", {
      success: stored.success,
      error: stored.error ?? null,
    });
    return stored.success;
  });
}
