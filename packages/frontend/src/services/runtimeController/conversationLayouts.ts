import { isRecord } from "../../utils/isRecord";
import {
  controllerRequestContextUserId, readControllerApiError, resolveControllerRequestContext, runtimeControllerEnabled,
} from "./core";
import { type ConversationLayoutWire, isConversationLayoutWire, isLayoutUuid } from "./conversationLayoutContract";
import { createControllerReadBudget } from "./readBudget";

type Change = { baseRevision: string | null; layout: ConversationLayoutWire | null };
export type ConversationLayoutRequest = {
  userId: string;
  projectId: string;
  conversationId: string;
  signal: AbortSignal;
} & ({ method: "GET" } | ({ method: "PUT" } & Change));

export type ConversationLayoutResult =
  | { kind: "ok"; revision: string | null; layout: ConversationLayoutWire | null }
  | { kind: "conflict" | "revoked" | "unsupported" | "unavailable" | "invalid" };

// Snapshot the exact fields before awaiting credentials. Never serialize a caller-owned object.
function copyLayout(layout: ConversationLayoutWire | null): ConversationLayoutWire | null {
  if (layout === null) return null;
  const { schemaVersion, files, previewIds, activeId, resourceId, context } = layout;
  return { schemaVersion, files: [...files], previewIds: [...previewIds], activeId, resourceId, context };
}

function snapshot(value: unknown, change?: Change): ConversationLayoutResult {
  if (!isRecord(value) || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "revision") || !Object.hasOwn(value, "layout")) return { kind: "invalid" };
  const { revision, layout } = value;
  if (revision !== null && !isLayoutUuid(revision)) return { kind: "invalid" };
  if (layout !== null && (!revision || !isConversationLayoutWire(layout))) return { kind: "invalid" };
  const stored = copyLayout(layout);
  // Even a clear has a new revision. A stale or unrelated reply cannot acknowledge this write.
  if (change && (!revision || revision === change.baseRevision ||
      JSON.stringify(stored) !== JSON.stringify(change.layout))) return { kind: "invalid" };
  return { kind: "ok", revision, layout: stored };
}

/** One request only. An interrupted write may have landed, so read again before resolving a conflict. */
export async function requestConversationLayout(request: ConversationLayoutRequest): Promise<ConversationLayoutResult> {
  const { userId, projectId, conversationId, signal, method } = request;
  signal.throwIfAborted();
  if (!runtimeControllerEnabled) return { kind: "unsupported" };
  if (!isLayoutUuid(userId) || !isLayoutUuid(projectId) || !isLayoutUuid(conversationId)) return { kind: "invalid" };
  let change: Change | undefined;
  if (method === "PUT") {
    const { baseRevision, layout } = request;
    if ((baseRevision !== null && !isLayoutUuid(baseRevision)) ||
        (layout !== null && !isConversationLayoutWire(layout))) return { kind: "invalid" };
    change = { baseRevision, layout: copyLayout(layout) };
  } else if (method !== "GET") return { kind: "invalid" };

  const budget = createControllerReadBudget(signal);
  try {
    const context = await budget.wait(() => resolveControllerRequestContext(null));
    if (!context.baseUrl || !context.accessToken) return { kind: "unavailable" };
    const caller = controllerRequestContextUserId(context);
    if (caller && caller !== userId) return { kind: "unavailable" };
    const query = new URLSearchParams({ expectedUserId: userId, expectedProjectId: projectId });
    const url = `${context.baseUrl}/conversations/${conversationId}/layout?${query}`;
    const response = await budget.wait(() => fetch(url, {
      method, signal: budget.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { authorization: `Bearer ${context.accessToken}`, accept: "application/json",
        ...(change && { "content-type": "application/json" }) },
      ...(change && { body: JSON.stringify(change) }),
    }));
    if (response.status === 200) return snapshot(await budget.wait<unknown>(() => response.json()), change);
    if (response.status === 401 || response.status === 404) {
      // Core handles expired sessions. Only a scoped JSON rejection establishes lost chat access.
      const error = await budget.wait(() => readControllerApiError(response, "Chat layout unavailable", context));
      if (response.status === 404) return { kind: error.code === "conversation_layout_unavailable" ? "revoked" : "unsupported" };
      return { kind: "unavailable" };
    }
    void response.body?.cancel().catch(() => undefined);
    // The controller can reject a request during account switching. The
    // previous account's layout is still valid when that person returns.
    if (response.status === 403) return { kind: "unavailable" };
    if (response.status === 409) return { kind: "conflict" };
    if (response.status === 405) return { kind: "unsupported" };
    return { kind: response.ok || response.status === 400 ? "invalid" : "unavailable" };
  } catch (error) {
    signal.throwIfAborted();
    return { kind: error instanceof SyntaxError ? "invalid" : "unavailable" };
  } finally {
    budget.dispose();
  }
}
