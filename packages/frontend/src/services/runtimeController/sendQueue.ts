import type { DispatchControllerPromptResponse } from "./conversations";
import {
  controllerSenderChanged,
  readControllerError,
  resolveControllerRequestContext,
  runtimeControllerEnabled,
  safeJson,
} from "./core";
import { createControllerReadBudget } from "./readBudget";

export const CONVERSATION_SEND_QUEUE_EVENT = "instafy:conversation-send-queue";

export interface ConversationSendQueueEventDetail {
  projectId: string | null;
  conversationId: string | null;
  data: Record<string, unknown> | null;
}

export type ControllerSendQueueEntryStatus = "queued" | "failed";

export interface ControllerSendQueueEntry {
  clientSendId?: string;
  canSteer?: boolean;
  id: string;
  conversationId: string;
  status: ControllerSendQueueEntryStatus;
  queuePosition: number | null;
  targetAgentHandles: string[];
  message: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: string;
  dispatchedAt: string | null;
  updatedAt?: string;
}

export interface ControllerSendQueueCancelResult {
  ok: boolean;
  entry: ControllerSendQueueEntry | null;
}

export interface ControllerSendQueueReorderResult {
  ok: boolean;
  changed: boolean;
  entries: ControllerSendQueueEntry[];
}

export type ControllerSendQueueDispatchOutcome =
  | "dispatched"
  | "alreadyDispatched"
  | "queued"
  | "notFound";

export interface ControllerSendQueueDispatchResult {
  outcome: ControllerSendQueueDispatchOutcome;
  response: DispatchControllerPromptResponse | null;
}

function normalizeSendQueueEntry(value: unknown): ControllerSendQueueEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const conversationId =
    typeof record.conversationId === "string" ? record.conversationId.trim() : "";
  if (!id || !conversationId) {
    return null;
  }
  const targetAgentHandles = Array.isArray(record.targetAgentHandles)
    ? record.targetAgentHandles.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      )
    : [];
  const message =
    record.message && typeof record.message === "object" && !Array.isArray(record.message)
      ? (record.message as Record<string, unknown>)
      : {};
  return {
    id,
    conversationId,
    ...(record.status === "queued" && record.canSteer === true ? { canSteer: true } : {}),
    ...(typeof record.clientSendId === "string" ? { clientSendId: record.clientSendId } : {}),
    status: record.status === "failed" ? "failed" : "queued",
    queuePosition:
      typeof record.queuePosition === "number" &&
      Number.isSafeInteger(record.queuePosition) &&
      record.queuePosition > 0
        ? record.queuePosition
        : null,
    targetAgentHandles,
    message,
    errorMessage: typeof record.errorMessage === "string" ? record.errorMessage : null,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
    dispatchedAt: typeof record.dispatchedAt === "string" ? record.dispatchedAt : null,
    ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
  };
}

export async function reorderSendQueueEntry(params: {
  conversationId: string;
  entryId: string;
  beforeEntryId: string | null;
  accessToken?: string | null;
}): Promise<ControllerSendQueueReorderResult | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    console.warn(
      "[runtime-controller] No access token available; skipping send queue reorder.",
    );
    return null;
  }

  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue/${encodeURIComponent(params.entryId)}/reorder`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ beforeEntryId: params.beforeEntryId }),
    },
  );

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "send queue reorder failed",
      requestContext,
    );
    throw new Error(message);
  }

  const data = (await response.json()) as {
    ok?: unknown;
    changed?: unknown;
    entries?: unknown;
  } | null;
  if (data?.ok !== true || typeof data.changed !== "boolean" || !Array.isArray(data.entries)) {
    throw new Error("send queue reorder returned an invalid response");
  }
  const entries: ControllerSendQueueEntry[] = [];
  const entryIds = new Set<string>();
  const queuePositions = new Set<number>();
  for (const value of data.entries) {
    const entry = normalizeSendQueueEntry(value);
    if (
      !entry ||
      entry.conversationId !== params.conversationId ||
      entry.queuePosition === null ||
      entryIds.has(entry.id) ||
      queuePositions.has(entry.queuePosition)
    ) {
      throw new Error("send queue reorder returned an invalid response");
    }
    entryIds.add(entry.id);
    queuePositions.add(entry.queuePosition);
    entries.push(entry);
  }
  if (
    entries.length === 0 ||
    !entryIds.has(params.entryId) ||
    (params.beforeEntryId !== null &&
      params.beforeEntryId !== params.entryId &&
      !entryIds.has(params.beforeEntryId))
  ) {
    throw new Error("send queue reorder returned an invalid response");
  }
  return {
    ok: true,
    changed: data.changed,
    entries,
  };
}

export async function listSendQueue(params: {
  conversationId: string;
  accessToken?: string | null;
}): Promise<ControllerSendQueueEntry[] | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const budget = createControllerReadBudget();
  try {
    const requestContext = await budget.wait(() => resolveControllerRequestContext(params.accessToken ?? null));
    const sessionToken = requestContext.accessToken;
    if (!sessionToken) {
      console.warn(
        "[runtime-controller] No access token available; skipping send queue fetch.",
      );
      return null;
    }

    const response = await budget.wait(() => fetch(
      `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue`,
      {
        signal: budget.signal,
        headers: {
          authorization: `Bearer ${sessionToken}`,
        },
      },
    ));

    if (!response.ok) {
      const message = await readControllerError(
        response,
        "fetch send queue failed",
        requestContext,
      );
      throw new Error(message);
    }

    const payload = (await budget.wait(() => response.json())) as unknown;
    return (Array.isArray(payload) ? payload : [])
      .map(normalizeSendQueueEntry)
      .filter((entry): entry is ControllerSendQueueEntry => Boolean(entry));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[runtime-controller] fetch send queue error:", message);
    return null;
  } finally {
    budget.dispose();
  }
}

export async function enqueueSendQueueEntry(params: {
  expectedUserId?: string | null;
  clientSendId: string;
  conversationId: string;
  message: Record<string, unknown>;
  targetAgentHandles: string[];
  accessToken?: string | null;
}): Promise<ControllerSendQueueEntry | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (params.expectedUserId && controllerSenderChanged(requestContext, params.expectedUserId)) return null;
  if (!sessionToken) {
    console.warn(
      "[runtime-controller] No access token available; skipping send queue enqueue.",
    );
    return null;
  }

  const body = {
    clientSendId: params.clientSendId,
    message: safeJson(params.message) ?? {},
    targetAgentHandles: params.targetAgentHandles,
  };

  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "send queue enqueue failed",
      requestContext,
    );
    throw new Error(message);
  }

  return normalizeSendQueueEntry(await response.json());
}

export async function cancelSendQueueEntry(params: {
  conversationId: string;
  entryId: string;
  accessToken?: string | null;
}): Promise<ControllerSendQueueCancelResult | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    console.warn(
      "[runtime-controller] No access token available; skipping send queue cancel.",
    );
    return null;
  }

  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue/${encodeURIComponent(params.entryId)}`,
    {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${sessionToken}`,
      },
    },
  );

  if (!response.ok) {
    const message = await readControllerError(
      response,
      "send queue cancel failed",
      requestContext,
    );
    throw new Error(message);
  }

  const data = (await response.json()) as { ok?: unknown; entry?: unknown } | null;
  return {
    ok: data?.ok === true,
    entry: normalizeSendQueueEntry(data?.entry),
  };
}

export async function restoreSendQueueEntry(params: {
  conversationId: string;
  entryId: string;
  message: Record<string, unknown>;
  targetAgentHandles: string[];
  status: ControllerSendQueueEntryStatus;
  expectedUpdatedAt: string;
  accessToken?: string | null;
}): Promise<ControllerSendQueueCancelResult | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }
  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  if (!requestContext.accessToken) {
    return null;
  }
  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue/${encodeURIComponent(params.entryId)}/restore`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${requestContext.accessToken}` },
      body: JSON.stringify({ message: safeJson(params.message) ?? {}, targetAgentHandles: params.targetAgentHandles, status: params.status, expectedUpdatedAt: params.expectedUpdatedAt }),
    },
  );
  if (!response.ok) {
    throw new Error(await readControllerError(response, "send queue restore failed", requestContext));
  }
  const data = (await response.json()) as { ok?: unknown; entry?: unknown } | null;
  const rawEntry = data?.entry as Record<string, unknown> | null;
  // A retried restore may already have dispatched. It is successful, but must
  // not put a completed message back into the visible pending queue.
  const pending = rawEntry?.status === "queued" || rawEntry?.status === "failed";
  const completed = rawEntry?.status === "dispatched" || rawEntry?.status === "recorded";
  const entry = normalizeSendQueueEntry(data?.entry);
  if (data?.ok !== true || (!pending && !completed) || !entry || entry.id !== params.entryId || entry.conversationId !== params.conversationId) {
    throw new Error("send queue restore returned an invalid response");
  }
  return { ok: true, entry: pending ? entry : null };
}

export async function dispatchSendQueueEntryNow(params: {
  conversationId: string;
  entryId: string;
  accessToken?: string | null;
}): Promise<ControllerSendQueueDispatchResult | null> {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  const sessionToken = requestContext.accessToken;
  if (!sessionToken) {
    console.warn(
      "[runtime-controller] No access token available; skipping send queue dispatch.",
    );
    return null;
  }

  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/send-queue/${encodeURIComponent(params.entryId)}/dispatch`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({}),
    },
  );

  if (!response.ok) {
    if (response.status === 404) {
      // The entry id is unknown or was canceled; it is no longer queued.
      return { outcome: "notFound", response: null };
    }
    const message = await readControllerError(
      response,
      "send queue dispatch failed",
      requestContext,
    );
    throw new Error(message);
  }

  const data = (await response.json()) as DispatchControllerPromptResponse & {
    alreadyDispatched?: unknown;
    queued?: unknown;
  };
  if (data.alreadyDispatched === true) {
    // The server drain claimed and dispatched the entry before this request.
    return { outcome: "alreadyDispatched", response: null };
  }
  if (data.queued === true) {
    return { outcome: "queued", response: null };
  }
  return {
    outcome: "dispatched",
    response: {
      ...data,
      conversationId: data.conversationId ?? params.conversationId ?? null,
    },
  };
}
