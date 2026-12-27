export interface NotificationSession { userId: string; accessToken: string }
let currentSession: NotificationSession | null = null;
let epoch = 0;
const sessionEpochs = new WeakMap<NotificationSession, number>();
export function getNotificationSession(): NotificationSession | null { return currentSession; }
export function isNotificationSessionCurrent(session: NotificationSession): boolean {
  return currentSession !== null && sessionEpochs.get(currentSession) === sessionEpochs.get(session);
}

// A permission dialog can outlive an access token. A push registration can
// follow a refresh until the user signs out, changes accounts or opts out.
let pushRevision = 0;
export function cancelPushRegistrations() { pushRevision++; }
export function getPushSessionReader() {
  const revision = pushRevision;
  return () => revision === pushRevision ? currentSession : null;
}

// An endpoint or token can be re-registered. Finish each write and any
// cleanup before the next write, even if a previous request failed.
export function createPushRegistrationQueue() {
  let tail = Promise.resolve();
  return <T>(write: () => Promise<T>) => {
    const result = tail.then(write);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export function setNotificationSession(session: NotificationSession | null): void {
  if (currentSession?.userId !== session?.userId) cancelPushRegistrations();
  currentSession = session ? { ...session } : null;
  epoch += 1;
  if (currentSession) sessionEpochs.set(currentSession, epoch);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("instafy:notification-session"));
}
export function notificationStorageKey(key: string, userId = currentSession?.userId): string {
  // Signed-out callers cannot inherit any account's device preference.
  return `${key}:${userId ?? "signed-out"}`;
}
