import {
  ControllerApiError,
  normalizeUuidParam,
  readControllerApiError,
  readControllerError,
  resolveControllerRequestContext,
  runtimeControllerEnabled,
} from "./core";

export type ControllerAutomationScheduleKind = "hourly" | "weekly" | "once" | "event";
export type ControllerAutomationRuntimeMode = "auto" | "hosted" | "existing";
export type ControllerAutomationStatus = "active" | "paused";

export interface ControllerAutomation {
  mode?: "prompt" | "space_review";
  resultVisibility?: "private" | "team";
  supportIntake?: "unconfigured" | "disabled" | "enabled" | "retired";
  id: string;
  projectId: string;
  userId: string;
  name: string;
  promptText: string;
  metadata: Record<string, unknown>;
  scheduleKind: ControllerAutomationScheduleKind;
  runAt: string | null;
  intervalHours: number | null;
  byDay: string[];
  byHour: number | null;
  byMinute: number | null;
  timezone: string;
  runtimeMode: ControllerAutomationRuntimeMode;
  runtimeProvider: string | null;
  conversationId: string | null;
  silentWhenNothingToReport: boolean;
  maxSkippedRuns?: number;
  stopWhenResolved?: boolean;
  status: ControllerAutomationStatus;
  lockedUntil: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateControllerAutomationParams {
  projectId: string;
  name: string;
  promptText: string;
  metadata?: Record<string, unknown> | null;
  scheduleKind: ControllerAutomationScheduleKind;
  runAt?: string | null;
  intervalHours?: number | null;
  byDay?: string[] | null;
  byHour?: number | null;
  byMinute?: number | null;
  timezone?: string | null;
  runtimeMode?: ControllerAutomationRuntimeMode | null;
  runtimeProvider?: string | null;
  silentWhenNothingToReport?: boolean | null;
  maxSkippedRuns?: number;
  stopWhenResolved?: boolean;
  status?: ControllerAutomationStatus | null;
  accessToken?: string | null;
}

export interface UpdateControllerAutomationParams {
  automationId: string;
  name?: string | null;
  promptText?: string | null;
  metadata?: Record<string, unknown> | null;
  scheduleKind?: ControllerAutomationScheduleKind | null;
  runAt?: string | null;
  intervalHours?: number | null;
  byDay?: string[] | null;
  byHour?: number | null;
  byMinute?: number | null;
  timezone?: string | null;
  runtimeMode?: ControllerAutomationRuntimeMode | null;
  runtimeProvider?: string | null;
  silentWhenNothingToReport?: boolean | null;
  maxSkippedRuns?: number;
  stopWhenResolved?: boolean;
  status?: ControllerAutomationStatus | null;
  accessToken?: string | null;
}

function normalizeAutomationPayload(payload: unknown): ControllerAutomation | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const projectId = typeof record.projectId === "string" ? record.projectId : "";
  const userId = typeof record.userId === "string" ? record.userId : "";
  const name = typeof record.name === "string" ? record.name : "";
  const promptText = typeof record.promptText === "string" ? record.promptText : "";
  const metadata =
    record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : {};

  const scheduleKind = record.scheduleKind === "weekly" || record.scheduleKind === "once" ||
    record.scheduleKind === "event" ? record.scheduleKind : "hourly";
  // This version understands event drafts only. Never describe a live or
  // scheduled automation as a private draft if the server contract changes.
  if (scheduleKind === "event" && (
    record.status !== "paused" || record.mode !== "prompt" || record.resultVisibility !== "private" ||
    record.supportIntake != null || record.nextRunAt != null || record.conversationId != null ||
    record.runAt != null || record.intervalHours != null || record.byHour != null || record.byMinute != null ||
    !Array.isArray(record.byDay) || record.byDay.length !== 0
  )) {
    throw new Error("Couldn’t verify this report draft. Refresh Automations before continuing.");
  }
  const runAt =
    typeof record.runAt === "string" && record.runAt.trim().length > 0 ? record.runAt : null;
  const intervalHours =
    typeof record.intervalHours === "number" ? record.intervalHours : null;
  const byDay = Array.isArray(record.byDay)
    ? record.byDay.filter((entry): entry is string => typeof entry === "string")
    : [];
  const byHour = typeof record.byHour === "number" ? record.byHour : null;
  const byMinute = typeof record.byMinute === "number" ? record.byMinute : null;
  const timezone = typeof record.timezone === "string" ? record.timezone : "UTC";
  const runtimeMode =
    record.runtimeMode === "hosted"
      ? "hosted"
      : record.runtimeMode === "existing"
        ? "existing"
        : ("auto" as const);
  const runtimeProvider =
    typeof record.runtimeProvider === "string" && record.runtimeProvider.trim()
      ? record.runtimeProvider.trim()
      : null;
  const conversationId =
    typeof record.conversationId === "string" && record.conversationId.trim()
      ? record.conversationId.trim()
      : null;
  const status = record.status === "paused" ? "paused" : ("active" as const);

  const toMaybeString = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value : null;

  return {
    mode: record.mode === "prompt" || record.mode === "space_review" ? record.mode : undefined,
    resultVisibility: record.resultVisibility === "private" || record.resultVisibility === "team"
      ? record.resultVisibility : undefined,
    supportIntake: record.mode === "prompt" && record.resultVisibility === "private" &&
      (record.supportIntake === "unconfigured" || record.supportIntake === "disabled" ||
        record.supportIntake === "enabled" || record.supportIntake === "retired")
      ? record.supportIntake : undefined,
    id,
    projectId,
    userId,
    name,
    promptText,
    metadata,
    scheduleKind,
    runAt,
    intervalHours,
    byDay,
    byHour,
    byMinute,
    timezone,
    runtimeMode,
    runtimeProvider,
    conversationId,
    silentWhenNothingToReport: record.silentWhenNothingToReport === true,
    maxSkippedRuns: typeof record.maxSkippedRuns === "number" && Number.isInteger(record.maxSkippedRuns) &&
      record.maxSkippedRuns >= 0 && record.maxSkippedRuns <= 7 ? record.maxSkippedRuns : undefined,
    stopWhenResolved: typeof record.stopWhenResolved === "boolean" ? record.stopWhenResolved : undefined,
    status,
    lockedUntil: toMaybeString(record.lockedUntil),
    lastRunAt: toMaybeString(record.lastRunAt),
    nextRunAt: toMaybeString(record.nextRunAt),
    lastError: toMaybeString(record.lastError),
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
  };
}

export async function fetchProjectAutomationsFromController(params: {
  projectId: string;
  accessToken?: string | null;
  signal?: AbortSignal;
}): Promise<ControllerAutomation[] | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const projectId = normalizeUuidParam(params.projectId);
  if (!projectId) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    throw new ControllerApiError({ status: 401, message: "Missing controller session token.", code: null, details: null });
  }

  const response = await fetch(`${requestContext.baseUrl}/projects/${projectId}/automations`, {
    signal: params.signal,
    headers: {
      authorization: `Bearer ${sessionToken}`,
    },
  });

  if (!response.ok) {
    const error = await readControllerApiError(
      response,
      "fetch automations failed",
      requestContext,
    );
    throw new ControllerApiError(error);
  }

  const data = (await response.json().catch(() => null)) as unknown;
  if (!Array.isArray(data)) {
    throw new Error("Controller response missing automations list.");
  }
  return data
    .map(normalizeAutomationPayload)
    .filter((item): item is ControllerAutomation => Boolean(item));
}

export async function createProjectAutomationInController(
  params: CreateControllerAutomationParams,
): Promise<ControllerAutomation | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const projectId = normalizeUuidParam(params.projectId);
  if (!projectId) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    return null;
  }

  // An incoming event draft has no timer, thread or runtime settings.
  const body: Record<string, unknown> = params.scheduleKind === "event" ? {
    name: params.name,
    promptText: params.promptText,
    mode: "prompt",
    scheduleKind: "event",
    resultVisibility: "private",
    status: "paused",
  } : {
    name: params.name,
    promptText: params.promptText,
    scheduleKind: params.scheduleKind,
    runAt: params.runAt ?? undefined,
    intervalHours: params.intervalHours ?? undefined,
    byDay: params.byDay ?? undefined,
    byHour: params.byHour ?? undefined,
    byMinute: params.byMinute ?? undefined,
    timezone: params.timezone ?? undefined,
    runtimeMode: params.runtimeMode ?? undefined,
    runtimeProvider: params.runtimeProvider ?? undefined,
    silentWhenNothingToReport: params.silentWhenNothingToReport ?? undefined,
    maxSkippedRuns: params.maxSkippedRuns,
    stopWhenResolved: params.stopWhenResolved,
    status: params.status ?? undefined,
    metadata: params.metadata ?? undefined,
  };

  const response = await fetch(`${requestContext.baseUrl}/projects/${projectId}/automations`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${sessionToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "create automation failed",
      requestContext,
    );
    throw new Error(message);
  }

  const data = (await response.json().catch(() => null)) as unknown;
  return normalizeAutomationPayload(data);
}

export async function updateAutomationInController(
  params: UpdateControllerAutomationParams,
): Promise<ControllerAutomation | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const automationId = normalizeUuidParam(params.automationId);
  if (!automationId) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    return null;
  }

  const body: Record<string, unknown> = {};
  const writeIfDefined = (key: string, value: unknown) => {
    if (typeof value !== "undefined") {
      body[key] = value;
    }
  };

  writeIfDefined("name", params.name ?? undefined);
  writeIfDefined("promptText", params.promptText ?? undefined);
  writeIfDefined("metadata", params.metadata ?? undefined);
  writeIfDefined("scheduleKind", params.scheduleKind ?? undefined);
  writeIfDefined("runAt", params.runAt ?? undefined);
  writeIfDefined("intervalHours", params.intervalHours ?? undefined);
  writeIfDefined("byDay", params.byDay ?? undefined);
  writeIfDefined("byHour", params.byHour ?? undefined);
  writeIfDefined("byMinute", params.byMinute ?? undefined);
  writeIfDefined("timezone", params.timezone ?? undefined);
  writeIfDefined("runtimeMode", params.runtimeMode ?? undefined);
  writeIfDefined("runtimeProvider", params.runtimeProvider ?? undefined);
  writeIfDefined(
    "silentWhenNothingToReport",
    params.silentWhenNothingToReport ?? undefined,
  );
  writeIfDefined("maxSkippedRuns", params.maxSkippedRuns);
  writeIfDefined("stopWhenResolved", params.stopWhenResolved);
  writeIfDefined("status", params.status ?? undefined);

  const response = await fetch(`${requestContext.baseUrl}/automations/${automationId}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${sessionToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "update automation failed",
      requestContext,
    );
    throw new Error(message);
  }

  const data = (await response.json().catch(() => null)) as unknown;
  return normalizeAutomationPayload(data);
}

export async function deleteAutomationInController(params: {
  automationId: string;
  accessToken?: string | null;
}): Promise<boolean> {
  if (!runtimeControllerEnabled) {
    return false;
  }

  const automationId = normalizeUuidParam(params.automationId);
  if (!automationId) {
    return false;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    return false;
  }

  const response = await fetch(`${requestContext.baseUrl}/automations/${automationId}`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${sessionToken}`,
    },
  });

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "delete automation failed",
      requestContext,
    );
    throw new Error(message);
  }

  return true;
}

export async function runAutomationNowInController(params: {
  automationId: string;
  accessToken?: string | null;
}): Promise<boolean> {
  if (!runtimeControllerEnabled) {
    return false;
  }

  const automationId = normalizeUuidParam(params.automationId);
  if (!automationId) {
    return false;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    return false;
  }

  const response = await fetch(`${requestContext.baseUrl}/automations/${automationId}/run`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${sessionToken}`,
    },
  });

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "run automation failed",
      requestContext,
    );
    throw new Error(message);
  }

  return true;
}

interface RepositoryAccess {
  id: string;
  action: "github.repository.metadata.read";
  appId: string;
  installationId: string;
  accountId: string;
  repositoryId: string;
}

export interface ControllerAutomationConnection extends RepositoryAccess {
  grantedAt: string;
}

export interface ControllerAutomationConnectionOffer extends RepositoryAccess {
  verifiedAt: string;
  expiresAt: string;
}

type ConnectionRequest =
  | { kind: "list"; signal?: AbortSignal }
  | { kind: "offers" }
  | { kind: "revoke" | "preview" | "accept"; id: string }
  | { kind: "proposal"; id: string; signal?: AbortSignal }
  | { kind: "grantProposal"; id: string }
  | { kind: "revokeProposal"; id: string; permissionId: string };

function connectionPath(operation: ConnectionRequest) {
  if (operation.kind === "list") return "";
  if (operation.kind === "offers") return "/offers";
  const id = normalizeUuidParam(operation.id);
  if (!id || id !== operation.id) throw new Error("Invalid automation connection request.");
  switch (operation.kind) {
    case "revoke": return `/${id}`;
    case "preview": return `/offers/${id}`;
    case "accept": return `/offers/${id}/accept`;
    case "proposal":
    case "grantProposal": return `/${id}/proposal-permission`;
    case "revokeProposal": {
      const permissionId = normalizeUuidParam(operation.permissionId);
      if (!permissionId || permissionId !== operation.permissionId) throw new Error("Invalid proposal permission.");
      return `/${id}/proposal-permission/${permissionId}`;
    }
  }
}

async function connectionRequest(automationId: string, operation: ConnectionRequest): Promise<unknown> {
  const task = normalizeUuidParam(automationId);
  if (!runtimeControllerEnabled || !task) throw new Error("Invalid automation connection request.");
  const suffix = connectionPath(operation);
  const context = await resolveControllerRequestContext(null);
  if (!context.accessToken) throw new Error("A controller session is required.");
  const url = `${context.baseUrl}/automations/${task}/connections`;
  const body = operation.kind === "accept" ? "{}" : operation.kind === "grantProposal"
    ? JSON.stringify({ action: "github.pull_request.propose" }) : undefined;
  const revoke = operation.kind === "revoke" || operation.kind === "revokeProposal";
  const headers: Record<string, string> = { authorization: `Bearer ${context.accessToken}` };
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(url + suffix, {
    method: body ? "POST" : revoke ? "DELETE" : "GET",
    headers,
    body,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: "signal" in operation ? operation.signal : undefined,
  });
  // An old controller may support metadata alone. Never infer permission
  // from that binding or treat an unsupported write as confirmation.
  if ((operation.kind === "list" || operation.kind === "proposal") &&
      [403, 404, 405].includes(response.status)) return undefined;
  if (operation.kind === "offers" && [404, 405].includes(response.status)) return undefined;
  if (!response.ok) {
    throw new ControllerApiError(await readControllerApiError(response, "Connection unavailable", context));
  }
  return response.json();
}

function connectionRecord(value: unknown): Record<string, unknown> & { id: string } {
  if (!value || typeof value !== "object" || !("id" in value) ||
      typeof value.id !== "string" || normalizeUuidParam(value.id) !== value.id) {
    throw new Error("Invalid connection response.");
  }
  return { ...value, id: value.id };
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error("Invalid connection time.");
  }
  return value;
}

function providerId(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) {
    throw new Error("Invalid connection target.");
  }
  return value;
}

function repository(item: ReturnType<typeof connectionRecord>): RepositoryAccess {
  if (item.action !== "github.repository.metadata.read") throw new Error("Unsupported connection scope.");
  return {
    id: item.id,
    action: item.action,
    appId: providerId(item.appId),
    installationId: providerId(item.installationId),
    accountId: providerId(item.accountId),
    repositoryId: providerId(item.repositoryId),
  };
}

export async function fetchAutomationConnections(params: {
  automationId: string;
  signal?: AbortSignal;
}): Promise<ControllerAutomationConnection[] | null> {
  const items = await connectionRequest(params.automationId, { kind: "list", signal: params.signal });
  if (items === undefined) return null;
  if (!Array.isArray(items)) throw new Error("Invalid connection list.");
  const ids = new Set<string>();
  return items.map((item) => {
    const record = connectionRecord(item);
    if (ids.has(record.id)) throw new Error("Duplicate connection.");
    ids.add(record.id);
    return { ...repository(record), grantedAt: timestamp(record.grantedAt) };
  });
}

type OfferTarget = { automationId: string; offerId: string };

function connectionOffer(value: unknown): ControllerAutomationConnectionOffer {
  const record = connectionRecord(value);
  const verifiedAt = timestamp(record.verifiedAt);
  const expiresAt = timestamp(record.expiresAt);
  const duration = Date.parse(expiresAt) - Date.parse(verifiedAt);
  if (duration <= 0 || duration > 15 * 60_000) {
    throw new Error("Invalid connection offer.");
  }
  return { ...repository(record), verifiedAt, expiresAt };
}

export async function fetchPendingAutomationConnectionOffer(params: { automationId: string }) {
  const offers = await connectionRequest(params.automationId, { kind: "offers" });
  if (offers === undefined) return null;
  if (!Array.isArray(offers) || offers.length > 1) throw new Error("Invalid connection offers.");
  return offers.length ? connectionOffer(offers[0]) : null;
}

export async function previewAutomationConnectionOffer(params: OfferTarget): Promise<ControllerAutomationConnectionOffer> {
  const offer = connectionOffer(await connectionRequest(params.automationId, { kind: "preview", id: params.offerId }));
  if (offer.id !== params.offerId) throw new Error("Invalid connection offer.");
  return offer;
}

export async function acceptAutomationConnectionOffer(params: OfferTarget) {
  const record = connectionRecord(await connectionRequest(params.automationId, { kind: "accept", id: params.offerId }));
  return { id: record.id, grantedAt: timestamp(record.grantedAt) };
}

export async function revokeAutomationConnection(params: {
  automationId: string;
  connectionId: string;
}): Promise<void> {
  const record = connectionRecord(await connectionRequest(params.automationId, { kind: "revoke", id: params.connectionId }));
  if (record.id !== params.connectionId) throw new Error("Unconfirmed connection revocation.");
  timestamp(record.revokedAt);
}

type ProposalTarget = { automationId: string; connectionId: string };

function proposalPermission(value: unknown) {
  if (!value || typeof value !== "object" || !("state" in value)) throw new Error("Invalid proposal permission.");
  const { state } = value;
  const size = Object.keys(value).length;
  if (state === "available" && size === 1) return { state } as const;
  if (state === "revoked" && size === 1) return { state } as const;
  if (state === "granted" && size === 3) {
    const { id, grantedAt } = connectionRecord(value);
    return { state, id, grantedAt: timestamp(grantedAt) } as const;
  }
  throw new Error("Invalid proposal permission.");
}

export async function fetchAutomationProposalPermission(params: ProposalTarget & { signal?: AbortSignal }) {
  const result = await connectionRequest(params.automationId, {
    kind: "proposal", id: params.connectionId, signal: params.signal,
  });
  return result === undefined ? null : proposalPermission(result);
}

export async function grantAutomationProposalPermission(params: ProposalTarget) {
  const result = proposalPermission(await connectionRequest(params.automationId, {
    kind: "grantProposal", id: params.connectionId,
  }));
  if (result.state !== "granted") throw new Error("Unconfirmed proposal permission.");
  return result;
}

export async function revokeAutomationProposalPermission(params: ProposalTarget & { permissionId: string }) {
  const result = proposalPermission(await connectionRequest(params.automationId, {
    kind: "revokeProposal", id: params.connectionId, permissionId: params.permissionId,
  }));
  if (result.state !== "revoked") throw new Error("Unconfirmed proposal revocation.");
  return result;
}
