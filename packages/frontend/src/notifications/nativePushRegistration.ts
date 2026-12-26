import { Capacitor } from "@capacitor/core";
import { controllerClient } from "../sdk/instafy";
import { getNotificationSession, isNotificationSessionCurrent, notificationStorageKey, type NotificationSession } from "./notificationSession";

let initialized: Promise<void> | null = null;
interface Registration {
  session: NotificationSession;
  pending: Promise<boolean> | null;
  finish: (ok: boolean) => void;
}
let registration: Registration | null = null;
let disableRevision = 0;
const REGISTRATION_TIMEOUT_MS = 20_000;
const NATIVE_TOKEN_STORAGE_KEY = "instafy.notifications.native_push_token";
// One native device token can move between accounts. Serialize all server writes,
// including cleanup of already-started old-account requests, so a delayed upsert
// can never overtake the new owner's registration.
let tokenMutation: Promise<void> = Promise.resolve();
function mutateNativeToken<T>(operation: () => Promise<T>): Promise<T> {
  const result = tokenMutation.then(operation, operation);
  tokenMutation = result.then(() => {}, () => {});
  return result;
}
export function resolveNativePushPlatform(): "ios" | "android" | null {
  const platform = Capacitor.getPlatform();
  return platform === "ios" || platform === "android" ? platform : null;
}
async function ensureNativePushListeners(): Promise<void> {
  if (initialized) return initialized;
  initialized = (async () => {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    await PushNotifications.addListener("registration", (token) => {
      const request = registration;
      if (!request) return;
      const { session } = request;
      const current = () => registration === request && isNotificationSessionCurrent(session);
      const value = token?.value?.trim() ?? "";
      if (!current() || !value || resolveNativePushPlatform() !== "ios") return request.finish(false);
      void mutateNativeToken(async () => {
        if (!current()) return false;
        // The native Debug/Release configuration selects the APNs entitlement.
        // Both iOS builds can run the exact same production web bundle.
        const result = await controllerClient.notifications.upsertNativePushToken({
          token: value, platform: "ios", environment: Capacitor.DEBUG ? "sandbox" : "production", accessToken: session.accessToken,
        });
        if (!result.success) return false;
        if (!current()) {
          await controllerClient.notifications.removeNativePushToken({ token: value, platform: "ios", accessToken: session.accessToken });
          return false;
        }
        const key = notificationStorageKey(NATIVE_TOKEN_STORAGE_KEY, session.userId);
        try { window.localStorage.setItem(key, value); } catch { /* unavailable storage */ }
        return true;
      }).then(request.finish, () => request.finish(false));
    });
    await PushNotifications.addListener("registrationError", () => {
      registration?.finish(false);
      console.warn("[push] native push registration failed");
    });
  })().catch((error) => { initialized = null; throw error; });
  return initialized;
}
async function registerNativePush(requestPermission: boolean): Promise<boolean> {
  // FCM is not implemented. Never register Android tokens as if delivery worked.
  if (!Capacitor.isNativePlatform() || resolveNativePushPlatform() !== "ios") return false;
  const session = getNotificationSession();
  if (!session) return false;
  const revision = disableRevision;
  const current = () => revision === disableRevision && isNotificationSessionCurrent(session);
  try {
    const { PushNotifications } = await import("@capacitor/push-notifications");
    await ensureNativePushListeners();
    let permission = await PushNotifications.checkPermissions();
    if (current() && requestPermission && permission.receive !== "granted") permission = await PushNotifications.requestPermissions();
    if (permission.receive !== "granted" || !current()) return false;
    if (registration?.session === session && registration.pending) return registration.pending;
    registration?.finish(false);
    // Capacitor resolves register() as soon as it schedules the OS request.
    // Wait for the token and controller acknowledgement. A successful listener
    // stays bound to this session for later APNs token rotations.
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), REGISTRATION_TIMEOUT_MS);
      finish = (ok) => {
        clearTimeout(timer);
        if (registration?.finish === finish) {
          if (ok) registration.pending = null;
          else registration = null;
        }
        resolve(ok && current());
      };
    });
    registration = { session, pending, finish };
    void PushNotifications.register().catch(() => finish(false));
    return pending;
  } catch { return false; }
}
export function ensureNativePushTokenRegistered(): Promise<boolean> { return registerNativePush(false); }
export function requestNativePushTokenRegistered(): Promise<boolean> { return registerNativePush(true); }
export async function unregisterNativePushToken(session = getNotificationSession()): Promise<boolean> {
  // Disabling on this device can race the permission check before a request exists.
  if (!session || session.userId === getNotificationSession()?.userId) disableRevision++;
  if (!session || registration?.session.userId === session.userId) registration?.finish(false);
  if (!Capacitor.isNativePlatform() || typeof window === "undefined") return true;
  const platform = resolveNativePushPlatform();
  if (!platform) return true;
  const key = notificationStorageKey(NATIVE_TOKEN_STORAGE_KEY, session?.userId);
  let token = "";
  try {
    token = window.localStorage.getItem(key) ?? window.localStorage.getItem(NATIVE_TOKEN_STORAGE_KEY) ?? "";
    window.localStorage.removeItem(NATIVE_TOKEN_STORAGE_KEY);
  } catch { /* unavailable storage */ }
  let unregistered = true;
  // Registration is iOS-only. Android's plugin accesses Firebase even during
  // unregister, which crashes native builds without an FCM configuration.
  // Still remove historical Android tokens from the server below.
  if (platform === "ios") {
    try {
      const { PushNotifications } = await import("@capacitor/push-notifications");
      await PushNotifications.unregister();
    } catch { unregistered = false; }
  }
  // Detach the supported OS token before a network operation that may wait while offline.
  let removed = true;
  if (token.trim() && session) {
    const result = await mutateNativeToken(() => controllerClient.notifications.removeNativePushToken({ token: token.trim(), platform, accessToken: session.accessToken }));
    removed = result.success;
    if (removed) { try { window.localStorage.removeItem(key); } catch { /* unavailable storage */ } }
  }
  return removed && unregistered;
}
