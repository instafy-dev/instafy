import { generateUUID } from "../../utils/uuid";
import {
  ControllerApiError,
  controllerSenderChanged,
  readControllerApiError,
  resolveControllerRequestContext,
  runtimeControllerEnabled,
  safeJson,
} from "./core";
import { createControllerRequestBudget } from "./readBudget";

export type ConversationSendIntentMode = "queue" | "steer";

export type ConversationSendIntentRequest = Record<string, unknown>;

export type ConversationSendIntentResult = {
  clientSendId: string;
  requestedMode: ConversationSendIntentMode;
  appliedMode: ConversationSendIntentMode;
  state: string;
  deduplicated: boolean;
  queueEntry: Record<string, unknown> | null;
  commandId: string | null;
  jobId: string | null;
  runId: string | null;
  messageId: string | null;
  sequence: number | null;
};

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeMode(value: unknown): ConversationSendIntentMode | null {
  return value === "queue" || value === "steer" ? value : null;
}

export function normalizeConversationSendIntentResult(
  value: unknown,
): ConversationSendIntentResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const clientSendId = readString(record, "clientSendId");
  const requestedMode = normalizeMode(record.requestedMode);
  const appliedMode = normalizeMode(record.appliedMode);
  const state = readString(record, "state") ?? readString(record, "status");
  if (!clientSendId || !requestedMode || !appliedMode || !state) {
    return null;
  }
  const queueEntry =
    record.queueEntry && typeof record.queueEntry === "object" && !Array.isArray(record.queueEntry)
      ? (record.queueEntry as Record<string, unknown>)
      : null;
  return {
    clientSendId,
    requestedMode,
    appliedMode,
    state,
    deduplicated: record.deduplicated === true,
    queueEntry,
    commandId: readString(record, "commandId"),
    jobId: readString(record, "jobId"),
    runId: readString(record, "runId"),
    messageId: readString(record, "messageId"),
    sequence:
      typeof record.sequence === "number" && Number.isFinite(record.sequence)
        ? record.sequence
        : null,
  };
}

export function createConversationClientSendId(): string | null {
  try {
    return generateUUID();
  } catch {
    // Keep the draft or queue entry intact if the browser lacks Web Crypto.
    return null;
  }
}

export function createConversationSendIntentAttemptKey(params: {
  conversationId: string;
  mode: ConversationSendIntentMode;
  request: ConversationSendIntentRequest;
  expectedActiveJobId?: string | null;
  targetAgentHandles?: string[];
}): string {
  return JSON.stringify({
    conversationId: params.conversationId,
    mode: params.mode,
    request: safeJson(params.request) ?? {},
    expectedActiveJobId: params.expectedActiveJobId ?? null,
    targetAgentHandles: params.targetAgentHandles ?? [],
  });
}

type SendIntentContext = {
  signal?: AbortSignal;
  expectedUserId?: string | null;
  conversationId: string;
  clientSendId: string;
  mode: ConversationSendIntentMode;
  accessToken?: string | null;
};

type SendIntentParams = SendIntentContext & {
  request: ConversationSendIntentRequest;
  expectedActiveJobId?: string | null;
  targetAgentHandles?: string[];
};

export async function sendConversationIntent(params: SendIntentParams): Promise<ConversationSendIntentResult | null> {
  return sendIntent(params, "send-intents", {
    clientSendId: params.clientSendId,
    mode: params.mode,
    request: safeJson(params.request) ?? {},
    ...(params.expectedActiveJobId ? { expectedActiveJobId: params.expectedActiveJobId } : {}),
    ...(params.targetAgentHandles ? { targetAgentHandles: params.targetAgentHandles } : {}),
  });
}

export async function steerQueuedMessage(params: {
  conversationId: string;
  entryId: string;
  expectedUserId: string;
  clientSendId: string;
  expectedActiveJobId: string;
  expectedUpdatedAt: string;
  targetAgentHandle: string;
  signal?: AbortSignal;
}): Promise<ConversationSendIntentResult | null> {
  const { conversationId, entryId, expectedUserId, clientSendId, expectedActiveJobId, expectedUpdatedAt, targetAgentHandle, signal } = params;
  if (!expectedUserId?.trim()) return null;
  const result = await sendIntent(
    { conversationId, expectedUserId, clientSendId, mode: "steer", signal },
    `send-queue/${encodeURIComponent(entryId)}/steer`,
    { clientSendId, expectedActiveJobId, expectedUpdatedAt, targetAgentHandle },
  );
  if (result && (result.jobId !== expectedActiveJobId || !result.commandId)) {
    throw new Error("Controller returned an invalid send intent response.");
  }
  return result;
}

async function sendIntent(params: SendIntentContext, path: string, body: Record<string, unknown>) {
  if (!runtimeControllerEnabled) {
    return null;
  }

  const budget = createControllerRequestBudget(30_000, "Message action timed out.", params.signal);
  try {
    return await budget.wait(() => postSendIntent(params, path, body, budget.signal));
  } finally {
    budget.dispose();
  }
}

async function postSendIntent(params: SendIntentContext, path: string, body: Record<string, unknown>, signal: AbortSignal) {
  const requestContext = await resolveControllerRequestContext(params.accessToken ?? null);
  signal.throwIfAborted();
  if (params.expectedUserId && controllerSenderChanged(requestContext, params.expectedUserId)) return null;
  if (!requestContext.accessToken) {
    console.warn("[runtime-controller] No access token available; skipping send intent.");
    return null;
  }

  const response = await fetch(
    `${requestContext.baseUrl}/conversations/${encodeURIComponent(params.conversationId)}/${path}`,
    {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${requestContext.accessToken}`,
      },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    throw new ControllerApiError(
      await readControllerApiError(response, "send intent failed", requestContext),
    );
  }

  const result = normalizeConversationSendIntentResult(await response.json());
  const states = params.mode === "queue"
    ? ["queued", "dispatched", "recorded", "failed", "canceled"]
    : ["pending", "delivering", "applied", "rejected"];
  if (!result || result.clientSendId !== params.clientSendId || !states.includes(result.state) ||
      result.requestedMode !== params.mode || result.appliedMode !== params.mode) {
    throw new Error("Controller returned an invalid send intent response.");
  }
  return result;
}
