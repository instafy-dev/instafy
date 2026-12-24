import {
  readControllerApiError,
  readControllerError,
  resolveControllerRequestContext,
  runtimeControllerEnabled,
} from "./core";

export interface CreateCodexCredentialParams {
  authJson: unknown;
  label?: string;
  makeDefault?: boolean;
  provider?: string;
  /**
   * The ChatGPT sign-in this uploaded one replaces (Reconnect). When both are
   * of the same ChatGPT account, the controller gives it that sign-in's place
   * (default, agents and their backups) and retires that one as it saves it.
   */
  replacesCredentialId?: string | null;
  /**
   * False saves it with no agent of its own: an API key that is to take
   * another's place (`revokeMyCredential` with `replacementId`) gets that
   * one's agents instead.
   */
  makeAgent?: boolean;
  accessToken?: string | null;
}

export interface CreateCodexCredentialResult {
  success: boolean;
  credentialId?: string;
  /** The agent the controller made for it, if it made one. */
  agentId?: string | null;
  kind?: string;
  isDefault?: boolean;
  /**
   * For an upload sent with `replacesCredentialId`: whether it took that
   * sign-in's place. Null when it named none, or from an older controller,
   * which saves it as a new connection and says nothing.
   */
  replaced?: boolean | null;
  /**
   * Why it did not, and was saved as a new connection beside that one:
   * another ChatGPT account, or an account that could not be read.
   */
  notReplacedReason?: "different_account" | "account_unknown" | null;
  error?: string;
}

export interface SubscriptionUsageWindow {
  kind: "primary" | "secondary";
  usedPercent: number;
  windowMinutes: number;
  resetAt: number;
}

export interface SubscriptionUsage {
  windows: SubscriptionUsageWindow[];
  planName: string | null;
  capturedAt: number;
}

export interface ControllerCredentialListItem {
  id: string;
  kind: string;
  label: string | null;
  isDefault: boolean;
  metadata: unknown;
  /** Controller-resolved model for an unpinned turn. Stored metadata may predate a default change. */
  defaultModel?: string | null;
  subscriptionUsage?: SubscriptionUsage | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListMyCredentialsResult {
  success: boolean;
  credentials: ControllerCredentialListItem[];
  error?: string;
}

export interface SetDefaultCredentialResult {
  success: boolean;
  credentialId?: string;
  kind?: string;
  isDefault?: boolean;
  error?: string;
}

export interface ClearDefaultCredentialResult {
  success: boolean;
  error?: string;
}

export interface RevokeCredentialResult {
  success: boolean;
  /**
   * Whether the connection named as its replacement took over its default,
   * agents and backups. False from an older controller, which moves its agents
   * to the default and clears their backups, as any revoke does.
   */
  replaced?: boolean;
  error?: string;
}

export interface RenameCredentialResult {
  success: boolean;
  /** The renamed connection, as the list shows it. */
  credential?: ControllerCredentialListItem;
  error?: string;
  /** The controller's reason for a refusal, such as `credential_label_has_email`. */
  code?: string | null;
  status?: number;
}

export type DeviceAuthProvider = "codex" | "github";

export interface StartDeviceAuthResult {
  success: boolean;
  sessionId?: string;
  provider?: string;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: string;
  pollIntervalSeconds?: number;
  error?: string;
}

export interface DeviceAuthStatusResult {
  success: boolean;
  sessionId?: string;
  provider?: string;
  status?: "pending" | "completed" | "failed" | "cancelled";
  credentialId?: string | null;
  /**
   * For a finished ChatGPT sign-in started with `replacesCredentialId`:
   * whether it took that sign-in's place (same account, still live). Null
   * when it replaced nothing, or from an older controller.
   */
  replaced?: boolean | null;
  /**
   * Why it did not: another ChatGPT account, an account that could not be
   * read, or the old one was gone.
   */
  notReplacedReason?: "different_account" | "account_unknown" | "gone" | null;
  error?: string | null;
}

export interface CancelDeviceAuthResult {
  success: boolean;
  error?: string;
}

export async function createCodexCredential(
  params: CreateCodexCredentialParams,
): Promise<CreateCodexCredentialResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      error:
        "Runtime controller is not configured. Set VITE_CONTROLLER_URL to enable BYOC credentials.",
    };
  }

  const requestContext = await resolveControllerRequestContext(
    params.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/credentials/codex`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        authJson: params.authJson,
        label: params.label,
        // Let the controller decide whether this should become default when the caller does not care.
        // This prevents new connections from unexpectedly overriding an existing default credential.
        makeDefault: params.makeDefault,
        provider: params.provider,
        replacesCredentialId: params.replacesCredentialId?.trim() || undefined,
        makeAgent: params.makeAgent,
      }),
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to save Codex credentials",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const credentialId =
      typeof payload.credentialId === "string" ? payload.credentialId : undefined;
    const kind = typeof payload.kind === "string" ? payload.kind : undefined;
    const isDefault =
      typeof payload.isDefault === "boolean" ? payload.isDefault : undefined;

    if (!credentialId) {
      return {
        success: false,
        error: "Controller response missing credentialId.",
      };
    }

    return {
      success: true,
      credentialId,
      agentId: typeof payload.agentId === "string" ? payload.agentId : null,
      kind,
      isDefault,
      replaced: typeof payload.replaced === "boolean" ? payload.replaced : null,
      notReplacedReason:
        payload.reason === "different_account" || payload.reason === "account_unknown"
          ? payload.reason
          : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to save credentials: ${message}` };
  }
}

export interface CredentialTestResult {
  success: boolean;
  ok?: boolean;
  provider?: string | null;
  upstreamEndpoint?: string | null;
  model?: string | null;
  output?: string | null;
  elapsedMs?: number | null;
  error?: string;
}

export async function testMyCredential(
  credentialId: string,
  params?: { accessToken?: string | null },
): Promise<CredentialTestResult> {
  if (!runtimeControllerEnabled) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const normalizedId = credentialId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing credential id." };
  }

  const requestContext = await resolveControllerRequestContext(params?.accessToken ?? null);
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(
      `${requestContext.baseUrl}/me/credentials/${encodeURIComponent(normalizedId)}/test`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${resolvedAccessToken}`,
          accept: "application/json",
        },
      },
    );

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to test credential",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    return {
      success: true,
      ok: typeof payload.ok === "boolean" ? payload.ok : undefined,
      provider: typeof payload.provider === "string" ? payload.provider : null,
      upstreamEndpoint:
        typeof payload.upstreamEndpoint === "string" ? payload.upstreamEndpoint : null,
      model: typeof payload.model === "string" ? payload.model : null,
      output: typeof payload.output === "string" ? payload.output : null,
      elapsedMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to test credential: ${message}` };
  }
}

// Light runtime validation of the `subscriptionUsage` contract the controller
// re-exposes from the proxy. Drops malformed windows and returns null when no
// usable window survives, so the caller can treat "unknown" uniformly.
// Exported for direct testing of the contract-boundary behavior.
export function parseSubscriptionUsage(raw: unknown): SubscriptionUsage | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const rawWindows = Array.isArray(record.windows) ? record.windows : [];
  const windows = rawWindows.reduce<SubscriptionUsageWindow[]>((result, entry) => {
    if (!entry || typeof entry !== "object") {
      return result;
    }
    const win = entry as Record<string, unknown>;
    const kind = win.kind === "primary" || win.kind === "secondary" ? win.kind : null;
    // resetAt is intentionally optional: the proxy omits it when the upstream
    // sends no reset header. A window with a valid percent and length is still
    // worth showing (without a reset label), so don't drop it — default to 0,
    // which the reset formatter treats as "no reset time".
    if (
      kind === null ||
      typeof win.usedPercent !== "number" ||
      typeof win.windowMinutes !== "number"
    ) {
      return result;
    }
    result.push({
      kind,
      usedPercent: win.usedPercent,
      windowMinutes: win.windowMinutes,
      resetAt: typeof win.resetAt === "number" ? win.resetAt : 0,
    });
    return result;
  }, []);

  if (windows.length === 0) {
    return null;
  }

  return {
    windows,
    planName: typeof record.planName === "string" ? record.planName : null,
    capturedAt: typeof record.capturedAt === "number" ? record.capturedAt : 0,
  };
}

/** One connection as GET /me/credentials lists it, or null when it names none. */
function parseCredentialListItem(entry: unknown): ControllerCredentialListItem | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  if (!id) {
    return null;
  }
  return {
    id,
    kind: typeof record.kind === "string" ? record.kind : "unknown",
    label: typeof record.label === "string" ? record.label : null,
    isDefault: Boolean(record.isDefault),
    metadata: record.metadata ?? null,
    defaultModel: typeof record.defaultModel === "string" ? record.defaultModel.trim() || null : null,
    subscriptionUsage: parseSubscriptionUsage(record.subscriptionUsage),
    lastUsedAt: typeof record.lastUsedAt === "string" ? record.lastUsedAt : null,
    revokedAt: typeof record.revokedAt === "string" ? record.revokedAt : null,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
  };
}

export async function listMyCredentials(params?: {
  accessToken?: string | null;
}): Promise<ListMyCredentialsResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      credentials: [],
      error: "Runtime controller is not configured.",
    };
  }

  const requestContext = await resolveControllerRequestContext(
    params?.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, credentials: [], error: "Missing controller session token." };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/credentials`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
      },
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to load credentials",
        requestContext,
      );
      return { success: false, credentials: [], error: errorMessage };
    }

    const payload = (await response.json()) as unknown;
    if (!Array.isArray(payload)) {
      return {
        success: false,
        credentials: [],
        error: "Controller response missing credentials list.",
      };
    }

    const credentials = payload.reduce<ControllerCredentialListItem[]>((result, entry: unknown) => {
        const credential = parseCredentialListItem(entry);
        if (credential) {
          result.push(credential);
        }
        return result;
      }, []);

    return { success: true, credentials };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, credentials: [], error: `Unable to load credentials: ${message}` };
  }
}

export async function setDefaultCredential(
  credentialId: string,
  params?: { accessToken?: string | null; onlyIfFirstChatGpt?: boolean },
): Promise<SetDefaultCredentialResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      error: "Runtime controller is not configured.",
    };
  }

  const normalizedId = credentialId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing credential id." };
  }

  const requestContext = await resolveControllerRequestContext(
    params?.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  // An older controller must reject first-time setup rather than interpret
  // an unknown option on /default as an unconditional switch.
  const action = params?.onlyIfFirstChatGpt ? "default-if-first" : "default";
  try {
    const response = await fetch(
      `${requestContext.baseUrl}/me/credentials/${encodeURIComponent(normalizedId)}/${action}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${resolvedAccessToken}`,
          accept: "application/json",
        },
      },
    );

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to update default credential",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const resolvedCredentialId =
      typeof payload.credentialId === "string" ? payload.credentialId : undefined;
    const kind = typeof payload.kind === "string" ? payload.kind : undefined;
    const isDefault =
      typeof payload.isDefault === "boolean" ? payload.isDefault : undefined;

    if (!resolvedCredentialId) {
      return {
        success: false,
        error: "Controller response missing credentialId.",
      };
    }

    if (
      action === "default-if-first" &&
      (resolvedCredentialId !== normalizedId || kind !== "codex_auth_json" || isDefault !== true)
    ) {
      return { success: false, error: "Could not confirm ChatGPT as the default connection." };
    }

    return { success: true, credentialId: resolvedCredentialId, kind, isDefault };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to update default credential: ${message}` };
  }
}

export async function clearDefaultCredential(params?: {
  accessToken?: string | null;
}): Promise<ClearDefaultCredentialResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      error: "Runtime controller is not configured.",
    };
  }

  const requestContext = await resolveControllerRequestContext(
    params?.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/credentials/default`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
      },
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to switch to managed AI",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to switch to managed AI: ${message}` };
  }
}

export async function startDeviceAuth(
  provider: DeviceAuthProvider,
  params?: {
    accessToken?: string | null;
    /**
     * The ChatGPT sign-in this one replaces. When it finishes and is of the
     * same account, the controller gives it that sign-in's place (name,
     * default and agents) and retires that one.
     */
    replacesCredentialId?: string | null;
    /** Keep the existing default even if the included allowance runs out during sign-in. */
    preserveDefault?: boolean;
  },
): Promise<StartDeviceAuthResult> {
  if (!runtimeControllerEnabled) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const requestContext = await resolveControllerRequestContext(params?.accessToken ?? null);
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const startUrl = `${requestContext.baseUrl}/me/auth/device/${encodeURIComponent(provider)}/start`;
    const replacesCredentialId = params?.replacesCredentialId?.trim() ?? "";

    const body = replacesCredentialId
      ? { replacesCredentialId }
      : provider === "codex" && params?.preserveDefault === true
        ? { preserveDefault: true }
        : null;
    const response = await fetch(startUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to start device login",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    return {
      success: true,
      sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
      provider: typeof payload.provider === "string" ? payload.provider : undefined,
      verificationUrl: typeof payload.verificationUrl === "string" ? payload.verificationUrl : undefined,
      userCode: typeof payload.userCode === "string" ? payload.userCode : undefined,
      expiresAt: typeof payload.expiresAt === "string" ? payload.expiresAt : undefined,
      pollIntervalSeconds: typeof payload.pollIntervalSeconds === "number" ? payload.pollIntervalSeconds : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to start device login: ${message}` };
  }
}

export async function getDeviceAuthStatus(
  sessionId: string,
  params?: { accessToken?: string | null },
): Promise<DeviceAuthStatusResult> {
  if (!runtimeControllerEnabled) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const normalizedId = sessionId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing device auth session id." };
  }

  const requestContext = await resolveControllerRequestContext(params?.accessToken ?? null);
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/auth/device/${encodeURIComponent(normalizedId)}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
      },
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to check device login",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const status = typeof payload.status === "string" ? payload.status : undefined;
    const normalizedStatus =
      status === "pending" || status === "completed" || status === "failed" || status === "cancelled"
        ? status
        : undefined;

    return {
      success: true,
      sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
      provider: typeof payload.provider === "string" ? payload.provider : undefined,
      status: normalizedStatus,
      credentialId: typeof payload.credentialId === "string" ? payload.credentialId : null,
      replaced: typeof payload.replaced === "boolean" ? payload.replaced : null,
      notReplacedReason:
        payload.reason === "different_account" ||
        payload.reason === "account_unknown" ||
        payload.reason === "gone"
          ? payload.reason
          : null,
      error: typeof payload.error === "string" ? payload.error : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to check device login: ${message}` };
  }
}

export async function cancelDeviceAuth(
  sessionId: string,
  params?: { accessToken?: string | null },
): Promise<CancelDeviceAuthResult> {
  if (!runtimeControllerEnabled) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const normalizedId = sessionId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing device auth session id." };
  }

  const requestContext = await resolveControllerRequestContext(params?.accessToken ?? null);
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/auth/device/${encodeURIComponent(normalizedId)}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
      },
    });

    if (response.status === 204) {
      return { success: true };
    }

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to cancel device login",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to cancel device login: ${message}` };
  }
}

/**
 * Removes one of the person's own connections. Its agents go to the default
 * and lose their backups, unless `replacementId` names the connection that
 * takes its place: another of theirs, of the same kind and provider.
 */
export async function revokeMyCredential(
  credentialId: string,
  params?: { accessToken?: string | null; replacementId?: string | null },
): Promise<RevokeCredentialResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      error: "Runtime controller is not configured.",
    };
  }

  const normalizedId = credentialId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing credential id." };
  }

  const requestContext = await resolveControllerRequestContext(
    params?.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  const replacementId = params?.replacementId?.trim();
  const query = replacementId ? `?replacementId=${encodeURIComponent(replacementId)}` : "";
  try {
    const response = await fetch(
      `${requestContext.baseUrl}/me/credentials/${encodeURIComponent(normalizedId)}${query}`,
      {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${resolvedAccessToken}`,
          accept: "application/json",
        },
      },
    );

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to revoke credential",
        requestContext,
      );
      return { success: false, error: errorMessage };
    }

    if (!replacementId) {
      return { success: true };
    }
    const payload = (await response.json().catch(() => null)) as { replaced?: unknown } | null;
    return { success: true, replaced: payload?.replaced === true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to revoke credential: ${message}` };
  }
}

/**
 * Renames one of the person's own connections. Their agents still named after
 * it take the new name; handles stay. A refusal keeps the controller's code,
 * such as `credential_label_has_email`, and its plain message.
 */
export async function renameMyCredential(
  credentialId: string,
  label: string,
  params?: { accessToken?: string | null },
): Promise<RenameCredentialResult> {
  if (!runtimeControllerEnabled) {
    return { success: false, error: "Runtime controller is not configured." };
  }

  const normalizedId = credentialId.trim();
  if (!normalizedId) {
    return { success: false, error: "Missing credential id." };
  }

  const requestContext = await resolveControllerRequestContext(params?.accessToken ?? null);
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return { success: false, error: "Missing controller session token." };
  }

  try {
    const response = await fetch(
      `${requestContext.baseUrl}/me/credentials/${encodeURIComponent(normalizedId)}`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${resolvedAccessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ label }),
      },
    );

    if (!response.ok) {
      const refusal = await readControllerApiError(
        response,
        "Unable to rename connection",
        requestContext,
      );
      return {
        success: false,
        error: refusal.message,
        code: refusal.code,
        status: refusal.status,
      };
    }

    const credential = parseCredentialListItem(await response.json());
    if (!credential) {
      return { success: false, error: "Controller response missing the renamed connection." };
    }
    return { success: true, credential };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: `Unable to rename connection: ${message}` };
  }
}

/**
 * Why Instafy AI cannot run a turn for this person right now, as the
 * controller reports it next to `available: false`. Older controllers omit it.
 */
export type ManagedAiUnavailableReason =
  | "disabled"
  | "no_proxy"
  | "proxy_unreachable"
  | "proxy_needs_credential"
  | "daily_limit_reached";

const MANAGED_AI_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set<ManagedAiUnavailableReason>([
  "disabled",
  "no_proxy",
  "proxy_unreachable",
  "proxy_needs_credential",
  "daily_limit_reached",
]);

export interface CredentialRequirementsResult {
  success: boolean;
  requiresUserCredentials: boolean;
  proxyBackend: string | null;
  hasDefaultCredential: boolean;
  /** The controller can still select the person's first ChatGPT connection during setup. */
  canDefaultFirstChatGpt?: boolean;
  managedAi: {
    enabled: boolean;
    available: boolean;
    label: string;
    /** The model managed turns run on, as the controller resolves it. */
    modelId: string | null;
    modelLabel: string | null;
    creditBurnAmount: number;
    dailyPromptLimit: number;
    dailyPromptsUsed: number;
    remainingPrompts: number | null;
    /**
     * When the next prompt frees up (ISO time), sent only once the allowance
     * is used up. Older controllers leave it out.
     */
    nextAvailableAt?: string | null;
    /** Why `available` is false. Null when available or from an older controller. */
    unavailableReason?: ManagedAiUnavailableReason | null;
  } | null;
  error?: string;
}

/** Reads the `managedAi` block of GET /me/credentials/requirements. */
export function parseManagedAiAccess(value: unknown): CredentialRequirementsResult["managedAi"] {
  if (!value || typeof value !== "object") {
    return null;
  }
  const managedAiPayload = value as Record<string, unknown>;
  return {
    enabled: Boolean(managedAiPayload.enabled),
    available: Boolean(managedAiPayload.available),
    label:
      typeof managedAiPayload.label === "string" && managedAiPayload.label.trim().length > 0
        ? managedAiPayload.label
        : "Instafy AI",
    modelId:
      typeof managedAiPayload.modelId === "string" && managedAiPayload.modelId.trim()
        ? managedAiPayload.modelId.trim()
        : null,
    modelLabel:
      typeof managedAiPayload.modelLabel === "string" && managedAiPayload.modelLabel.trim()
        ? managedAiPayload.modelLabel.trim()
        : null,
    creditBurnAmount:
      typeof managedAiPayload.creditBurnAmount === "number"
        ? managedAiPayload.creditBurnAmount
        : 0,
    dailyPromptLimit:
      typeof managedAiPayload.dailyPromptLimit === "number"
        ? managedAiPayload.dailyPromptLimit
        : 0,
    dailyPromptsUsed:
      typeof managedAiPayload.dailyPromptsUsed === "number"
        ? managedAiPayload.dailyPromptsUsed
        : 0,
    remainingPrompts:
      typeof managedAiPayload.remainingPrompts === "number"
        ? managedAiPayload.remainingPrompts
        : null,
    nextAvailableAt:
      typeof managedAiPayload.nextAvailableAt === "string" &&
      Number.isFinite(Date.parse(managedAiPayload.nextAvailableAt))
        ? managedAiPayload.nextAvailableAt
        : null,
    unavailableReason:
      typeof managedAiPayload.unavailableReason === "string" &&
      MANAGED_AI_UNAVAILABLE_REASONS.has(managedAiPayload.unavailableReason)
        ? (managedAiPayload.unavailableReason as ManagedAiUnavailableReason)
        : null,
  };
}

export async function getCredentialRequirements(params?: {
  accessToken?: string | null;
}): Promise<CredentialRequirementsResult> {
  if (!runtimeControllerEnabled) {
    return {
      success: false,
      requiresUserCredentials: false,
      proxyBackend: null,
      hasDefaultCredential: false,
      managedAi: null,
      error: "Runtime controller is not configured.",
    };
  }

  const requestContext = await resolveControllerRequestContext(
    params?.accessToken ?? null,
  );
  const resolvedAccessToken = requestContext.accessToken;
  if (!resolvedAccessToken) {
    return {
      success: false,
      requiresUserCredentials: false,
      proxyBackend: null,
      hasDefaultCredential: false,
      managedAi: null,
      error: "Missing controller session token.",
    };
  }

  try {
    const response = await fetch(`${requestContext.baseUrl}/me/credentials/requirements`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${resolvedAccessToken}`,
        accept: "application/json",
      },
    });

    if (!response.ok) {
      const errorMessage = await readControllerError(
        response,
        "Unable to load credential requirements",
        requestContext,
      );
      return {
        success: false,
        requiresUserCredentials: false,
        proxyBackend: null,
        hasDefaultCredential: false,
        managedAi: null,
        error: errorMessage,
      };
    }

    const payload = (await response.json()) as Record<string, unknown>;
    return {
      success: true,
      requiresUserCredentials: Boolean(payload.requiresUserCredentials),
      proxyBackend: typeof payload.proxyBackend === "string" ? payload.proxyBackend : null,
      hasDefaultCredential: Boolean(payload.hasDefaultCredential),
      canDefaultFirstChatGpt: payload.canDefaultFirstChatGpt === true,
      managedAi: parseManagedAiAccess(payload.managedAi),
      error: typeof payload.error === "string" ? payload.error : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      requiresUserCredentials: false,
      proxyBackend: null,
      hasDefaultCredential: false,
      managedAi: null,
      error: `Unable to load credential requirements: ${message}`,
    };
  }
}
