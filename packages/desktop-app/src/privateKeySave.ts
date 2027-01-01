import { normalizeVisibleInstafySession, resolveTrustedDesktopControllerOrigin, type DesktopCodexVisibleSession } from "./codexCredentialBridge";
import type { PersonalBrowserProfile } from "./personalBrowserIdentity";

// The only inputs from Studio. Controller origin, bearer and key stay in main.
export type PrivateKeyRequest = {
  ownerId: string;
  entryId: string;
  projectId: string;
  name: string;
  agentHandle: string;
};

export type PrivateKeySaveResult = "saved" | "unavailable" | "missing" | "needsPress";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPrivateKeyRequest(input: unknown): input is PrivateKeyRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const request = input as Record<string, unknown>;
  return Object.keys(request).length === 5 &&
    typeof request.ownerId === "string" && request.ownerId.length > 0 && request.ownerId.length <= 256 &&
    typeof request.entryId === "string" && request.entryId.length > 0 && request.entryId.length <= 256 &&
    typeof request.projectId === "string" && uuid.test(request.projectId) &&
    typeof request.name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(request.name) &&
    typeof request.agentHandle === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(request.agentHandle);
}

/**
 * The controller checks write access, encrypts the value and atomically
 * rejects duplicate names. Never retry a failed create as a replacement.
 */
export async function createPrivateKey(
  request: PrivateKeyRequest,
  value: string,
  options: {
    appUrl: string;
    callerUrl: string;
    profile: PersonalBrowserProfile;
    isCurrent: () => boolean;
    resolveCurrentSession: () => Promise<DesktopCodexVisibleSession | null>;
    fetch: (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "json">>;
  },
): Promise<boolean> {
  try {
    const { profile, isCurrent, resolveCurrentSession } = options;
    if (!isCurrent() || !isPrivateKeyRequest(request) || !value || value.length > 16_384 || /\s/.test(value)) return false;
    const origin = resolveTrustedDesktopControllerOrigin(options.appUrl, options.callerUrl, profile.controllerOrigin);
    const identity = normalizeVisibleInstafySession(await resolveCurrentSession());
    if (identity.userId !== profile.userId || !isCurrent()) return false;
    const response = await options.fetch(`${origin}/projects/${request.projectId}/secrets`, {
      method: "POST",
      headers: { authorization: `Bearer ${identity.accessToken}`, "content-type": "application/json" },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ name: request.name, value, agentHandles: [request.agentHandle] }),
    });
    if (!response.ok || !isCurrent()) return false;
    const result = await response.json() as { id?: unknown };
    if (typeof result?.id !== "string" || !uuid.test(result.id)) return false;
    const current = normalizeVisibleInstafySession(await resolveCurrentSession());
    return current.userId === profile.userId && isCurrent();
  } catch {
    // Network and controller errors can include the submission. They must
    // never reach Electron IPC, the renderer or logs.
    return false;
  }
}
