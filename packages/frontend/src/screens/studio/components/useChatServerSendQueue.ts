import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { goalTurnCommandText } from "../../../conversations/conversationGoals";
import { withDefaultInteractiveWorkspaceExpectations } from "../../../conversations/conversationRuntimeExpectations";
import type { SubmitConversationRuntimeOverride } from "../../../conversations/useConversation";
import { CONTROLLER_RUNTIME_IDLE_TTL_SECONDS_DEFAULT } from "../../../services/runtimeController/core";
import {
  CONVERSATION_SEND_QUEUE_EVENT,
  cancelSendQueueEntry,
  dispatchSendQueueEntryNow,
  enqueueSendQueueEntry,
  listSendQueue,
  reorderSendQueueEntry,
  restoreSendQueueEntry,
  type ControllerSendQueueEntry,
  type ControllerSendQueueEntryStatus,
  type ConversationSendQueueEventDetail,
} from "../../../services/runtimeController/sendQueue";
import { createConversationClientSendId } from "../../../services/runtimeController/sendIntents";
import type { QueuedChatSendItem } from "./chatSendQueueStorage";
import type { BrowserSessionPageTarget } from "./browserSessionPages";
import { readQueuedComposerMetadata, withQueuedComposerMetadata } from "./chatSendQueueComposer";

export type ServerQueuedChatSendItem = QueuedChatSendItem & {
  source: "server";
  canSteer?: boolean;
  status: ControllerSendQueueEntryStatus;
  errorMessage: string | null;
  updatedAt?: string;
  intent?: string;
};

export type EnqueueServerSendQueuePayload = {
  expectedUserId?: string | null;
  message: string;
  composerMessage?: string;
  editorState?: string | null;
  browserPageTarget?: BrowserSessionPageTarget | null;
  browserLaunchMode?: "new_page" | null;
  targetAgentHandles: string[];
  metadata?: Record<string, unknown> | null;
  runtimeOverride?: SubmitConversationRuntimeOverride | null;
  intent?: string | null;
};

export function isServerQueuedChatSendItem(
  item: QueuedChatSendItem,
): item is ServerQueuedChatSendItem {
  return (item as Partial<ServerQueuedChatSendItem>).source === "server";
}

export function reorderServerQueueEntries(
  entries: ControllerSendQueueEntry[],
  entryId: string,
  beforeEntryId: string | null,
): ControllerSendQueueEntry[] {
  const currentIndex = entries.findIndex((entry) => entry.id === entryId);
  if (currentIndex < 0 || beforeEntryId === entryId) {
    return entries;
  }
  const next = entries.filter((entry) => entry.id !== entryId);
  const moving = entries[currentIndex];
  if (beforeEntryId === null) {
    next.push(moving);
  } else {
    const anchorIndex = next.findIndex((entry) => entry.id === beforeEntryId);
    if (anchorIndex < 0) {
      return entries;
    }
    next.splice(anchorIndex, 0, moving);
  }
  return next.every((entry, index) => entry.id === entries[index]?.id) ? entries : next;
}

function sortServerQueueEntriesByPosition(
  entries: ControllerSendQueueEntry[],
): ControllerSendQueueEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const leftPosition = left.entry.queuePosition ?? Number.MAX_SAFE_INTEGER;
      const rightPosition = right.entry.queuePosition ?? Number.MAX_SAFE_INTEGER;
      return leftPosition - rightPosition || left.index - right.index;
    })
    .map(({ entry }) => entry);
}

export function reconcileServerQueueEntryPositions(
  current: ControllerSendQueueEntry[],
  authoritative: ControllerSendQueueEntry[],
): ControllerSendQueueEntry[] {
  const positions = new Map(
    authoritative.map((entry) => [entry.id, entry.queuePosition] as const),
  );
  return sortServerQueueEntriesByPosition(
    current.map((entry) => {
      const queuePosition = positions.get(entry.id);
      return queuePosition !== undefined && queuePosition !== entry.queuePosition
        ? { ...entry, queuePosition }
        : entry;
    }),
  );
}

// Mirrors the prompt body that useConversationControllerDispatch would have
// POSTed to /conversations/:id/messages so the controller can dispatch the
// queued entry verbatim once the target agents go idle.
export function buildServerSendQueuePromptBody(
  payload: EnqueueServerSendQueuePayload,
): Record<string, unknown> {
  const intent = payload.intent ?? "feature";
  const composerMetadata = withQueuedComposerMetadata(payload);
  const metadata =
    intent === "terminal_command"
      ? composerMetadata
      : withDefaultInteractiveWorkspaceExpectations(composerMetadata);
  const runtimeOverride = payload.runtimeOverride?.runtimeId
    ? payload.runtimeOverride
    : null;
  return {
    sessionId: null,
    promptText: payload.message,
    intent,
    metadata: metadata ?? {},
    idleTtlSeconds: CONTROLLER_RUNTIME_IDLE_TTL_SECONDS_DEFAULT,
    ...(runtimeOverride
      ? {
          runtimeId: runtimeOverride.runtimeId,
          runtimeDisplayName: runtimeOverride.runtimeDisplayName,
          preferRuntime: runtimeOverride.preferRuntime,
        }
      : {}),
  };
}

export function mapServerSendQueueEntryToQueuedItem(
  entry: ControllerSendQueueEntry,
): ServerQueuedChatSendItem | null {
  const promptText =
    typeof entry.message.promptText === "string" ? entry.message.promptText : "";
  if (!promptText.trim()) {
    return null;
  }
  const metadata =
    entry.message.metadata &&
    typeof entry.message.metadata === "object" &&
    !Array.isArray(entry.message.metadata)
      ? (entry.message.metadata as Record<string, unknown>)
      : null;
  const createdAtMs = Date.parse(entry.createdAt);
  const runtimeId =
    typeof entry.message.runtimeId === "string"
      ? entry.message.runtimeId.trim()
      : "";
  const runtimeDisplayName =
    typeof entry.message.runtimeDisplayName === "string"
      ? entry.message.runtimeDisplayName.trim() || null
      : null;
  const preferRuntime =
    typeof entry.message.preferRuntime === "boolean"
      ? entry.message.preferRuntime
      : null;
  const runtimeOverride: SubmitConversationRuntimeOverride | null = runtimeId
    ? { runtimeId, runtimeDisplayName, preferRuntime }
    : null;
  const restored = readQueuedComposerMetadata(metadata, promptText);
  return {
    id: entry.id,
    message: restored.composer?.message ?? goalTurnCommandText(metadata) ?? promptText,
    editorState: restored.composer?.editorState ?? null,
    createdAt: Number.isFinite(createdAtMs) ? createdAtMs : Date.now(),
    targetAgentHandles: entry.targetAgentHandles,
    browserPageTarget: restored.composer?.browserPageTarget ?? null,
    browserLaunchMode: restored.composer?.browserLaunchMode ?? null,
    metadata: restored.metadata,
    ...(typeof metadata?.clientMessageId === "string" ? { clientMessageId: metadata.clientMessageId } : {}),
    ...(runtimeOverride ? { runtimeOverride } : {}),
    source: "server",
    status: entry.status,
    errorMessage: entry.errorMessage,
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    ...(entry.canSteer ? { canSteer: true } : {}),
    ...(typeof entry.message.intent === "string" ? { intent: entry.message.intent } : {}),
  };
}

export function useChatServerSendQueue({
  conversationControllerId,
  runtimeControllerEnabled,
}: {
  conversationControllerId: string | null;
  runtimeControllerEnabled: boolean;
}) {
  const [serverSendQueueEntries, setServerSendQueueEntries] = useState<
    ControllerSendQueueEntry[]
  >([]);
  const [serverQueueReordering, setServerQueueReordering] = useState(false);
  const [hydratedConversationId, setHydratedConversationId] = useState<string | null>(null);
  const reorderInFlightRef = useRef<symbol | null>(null);
  const canceledEntryVersionsRef = useRef(new Map<string, string>());
  const refreshEpochRef = useRef(0);
  const queueGenerationRef = useRef(0);
  const conversationControllerIdRef = useRef(conversationControllerId);
  const serverQueueEnabled = runtimeControllerEnabled && Boolean(conversationControllerId);
  const serverQueueHydrated =
    !serverQueueEnabled || hydratedConversationId === conversationControllerId;
  conversationControllerIdRef.current = conversationControllerId;

  // Optimistic mutations resolve asynchronously, so a slow response can land
  // after a conversation switch. Capture the queue generation and the
  // conversation the request targets before the awaited call: commits are
  // discarded when either changed (the queue was reset for another
  // conversation, or reset and rehydrated after switching away and back).
  // Concurrent refreshes must NOT invalidate a fresh commit — the commit is
  // the only guaranteed signal that the mutation happened, while a refresh
  // that started mid-flight may have read a snapshot that predates it.
  // Instead, applying a commit bumps the refresh epoch so refreshes that
  // started earlier cannot clobber the optimistic state.
  const beginQueueMutation = useCallback((conversationId: string) => {
    const generation = queueGenerationRef.current;
    return {
      commit: (
        updater: (previous: ControllerSendQueueEntry[]) => ControllerSendQueueEntry[],
      ) => {
        if (
          queueGenerationRef.current !== generation ||
          conversationControllerIdRef.current !== conversationId
        ) {
          return;
        }
        refreshEpochRef.current += 1;
        setServerSendQueueEntries(updater);
      },
    };
  }, []);

  /** Whether the controller answered, where there is a queue to ask it for. */
  const refreshServerSendQueue = useCallback(async (): Promise<boolean> => {
    const conversationId = conversationControllerId;
    if (!runtimeControllerEnabled || !conversationId) {
      if (conversationControllerIdRef.current === conversationId) {
        setServerSendQueueEntries([]);
        setHydratedConversationId(null);
      }
      return true;
    }
    if (conversationControllerIdRef.current !== conversationId) {
      return true;
    }
    const generation = queueGenerationRef.current;
    const epoch = ++refreshEpochRef.current;
    const entries = await listSendQueue({ conversationId });
    const currentQueue =
      queueGenerationRef.current === generation &&
      conversationControllerIdRef.current === conversationId;
    if (entries && currentQueue && refreshEpochRef.current === epoch) {
      setHydratedConversationId(conversationId);
      setServerSendQueueEntries(entries);
    }
    return entries !== null;
  }, [conversationControllerId, runtimeControllerEnabled]);

  useEffect(() => {
    refreshEpochRef.current += 1;
    queueGenerationRef.current += 1;
    reorderInFlightRef.current = null;
    setServerQueueReordering(false);
    setHydratedConversationId(null);
    setServerSendQueueEntries([]);
    if (!serverQueueEnabled) {
      return;
    }
    void refreshServerSendQueue();
  }, [refreshServerSendQueue, serverQueueEnabled]);

  useEffect(() => {
    if (!serverQueueEnabled || typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<ConversationSendQueueEventDetail>).detail;
      if (!detail || detail.conversationId !== conversationControllerId) {
        return;
      }
      void refreshServerSendQueue();
    };
    // Those events are missed while the connection is cut.
    const handleReconnected = () => void refreshServerSendQueue();
    window.addEventListener(CONVERSATION_SEND_QUEUE_EVENT, handler);
    window.addEventListener("instafy:controller-stream-reconnected", handleReconnected);
    return () => {
      window.removeEventListener(CONVERSATION_SEND_QUEUE_EVENT, handler);
      window.removeEventListener("instafy:controller-stream-reconnected", handleReconnected);
    };
  }, [conversationControllerId, refreshServerSendQueue, serverQueueEnabled]);

  const enqueueServerSendQueueItem = useCallback(
    async (payload: EnqueueServerSendQueuePayload): Promise<boolean> => {
      if (!runtimeControllerEnabled || !conversationControllerId) {
        return false;
      }
      let message: Record<string, unknown>;
      try {
        message = buildServerSendQueuePromptBody(payload);
      } catch {
        // No request was sent. The caller can preserve the full draft in its
        // local queue; never mistake an older server entry for this write.
        return false;
      }
      const conversationId = conversationControllerId;
      const clientSendId = createConversationClientSendId();
      if (!clientSendId) return false;
      const mutation = beginQueueMutation(conversationId);
      try {
        const entry = await enqueueSendQueueEntry({
          expectedUserId: payload.expectedUserId,
          clientSendId,
          conversationId,
          message,
          targetAgentHandles: payload.targetAgentHandles,
        });
        if (!entry) {
          return false;
        }
        mutation.commit((previous) => {
          if (previous.some((existing) => existing.id === entry.id)) {
            return previous;
          }
          return [...previous, entry];
        });
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn("[chat] server send queue enqueue failed:", message);
        // A lost response can hide a committed write. Repeating the same
        // prompt for the same agents is a distinct send.
        const entries = await listSendQueue({ conversationId });
        if (!entries?.some(entry => entry.conversationId === conversationId && entry.clientSendId === clientSendId)) {
          return false;
        }
        mutation.commit(() => entries);
        return true;
      }
    },
    [beginQueueMutation, conversationControllerId, runtimeControllerEnabled],
  );

  const removeServerSendQueueEntry = useCallback(
    async (entryId: string): Promise<boolean> => {
      if (!runtimeControllerEnabled || !conversationControllerId) {
        return false;
      }
      const conversationId = conversationControllerId;
      const mutation = beginQueueMutation(conversationId);
      try {
        const result = await cancelSendQueueEntry({
          conversationId,
          entryId,
        });
        if (!result?.ok) {
          return false;
        }
        if (result.entry?.updatedAt) {
          canceledEntryVersionsRef.current.set(`${conversationId}:${entryId}`, result.entry.updatedAt);
        }
        mutation.commit((previous) => previous.filter((entry) => entry.id !== entryId));
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn("[chat] server send queue cancel failed:", message);
        void refreshServerSendQueue();
        return false;
      }
    },
    [beginQueueMutation, conversationControllerId, refreshServerSendQueue, runtimeControllerEnabled],
  );

  const restoreServerSendQueueItem = useCallback(
    async (entryId: string, payload: EnqueueServerSendQueuePayload, status: ControllerSendQueueEntryStatus = "queued"): Promise<boolean> => {
      if (!runtimeControllerEnabled || !conversationControllerId) {
        return false;
      }
      const conversationId = conversationControllerId;
      const mutation = beginQueueMutation(conversationId);
      const versionKey = `${conversationId}:${entryId}`;
      const expectedUpdatedAt = canceledEntryVersionsRef.current.get(versionKey);
      if (!expectedUpdatedAt) {
        return false;
      }
      try {
        const result = await restoreSendQueueEntry({
          conversationId,
          entryId,
          message: buildServerSendQueuePromptBody(payload),
          targetAgentHandles: payload.targetAgentHandles,
          status,
          expectedUpdatedAt,
        });
        if (!result?.ok) {
          return false;
        }
        mutation.commit((previous) => sortServerQueueEntriesByPosition([
          ...previous.filter((entry) => entry.id !== entryId),
          ...(result.entry ? [result.entry] : []),
        ]));
        canceledEntryVersionsRef.current.delete(versionKey);
        return true;
      } catch (error) {
        console.warn("[chat] server send queue restore failed:", error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [beginQueueMutation, conversationControllerId, runtimeControllerEnabled],
  );

  const dispatchServerSendQueueEntryNow = useCallback(
    async (entryId: string): Promise<boolean> => {
      if (!runtimeControllerEnabled || !conversationControllerId) {
        return false;
      }
      const conversationId = conversationControllerId;
      const mutation = beginQueueMutation(conversationId);
      const result = await dispatchSendQueueEntryNow({
        conversationId,
        entryId,
      }).catch(async (error: unknown) => {
        // The controller finishes a send whose answer is lost. If the entry
        // stayed listed, the next press would stop the turn that answers it.
        await refreshServerSendQueue();
        throw error;
      });
      if (!result) {
        return false;
      }
      if (result.outcome === "queued") {
        mutation.commit((previous) => previous);
        void refreshServerSendQueue();
        return false;
      }
      mutation.commit((previous) => previous.filter((entry) => entry.id !== entryId));
      if (result.outcome !== "dispatched") {
        // The server drain already dispatched the entry, or it was removed
        // elsewhere. Either way it is no longer queued, so treat the send as
        // successful and resync instead of surfacing an error.
        void refreshServerSendQueue();
      }
      return true;
    },
    [beginQueueMutation, conversationControllerId, refreshServerSendQueue, runtimeControllerEnabled],
  );

  const reorderServerSendQueueEntry = useCallback(
    async (entryId: string, beforeEntryId: string | null): Promise<boolean> => {
      if (
        !runtimeControllerEnabled ||
        !conversationControllerId ||
        reorderInFlightRef.current !== null
      ) {
        return false;
      }
      const conversationId = conversationControllerId;
      const mutation = beginQueueMutation(conversationId);
      const reorderToken = Symbol("send-queue-reorder");
      reorderInFlightRef.current = reorderToken;
      setServerQueueReordering(true);
      mutation.commit((previous) =>
        reorderServerQueueEntries(previous, entryId, beforeEntryId),
      );
      try {
        const result = await reorderSendQueueEntry({
          conversationId,
          entryId,
          beforeEntryId,
        });
        if (!result?.ok) {
          mutation.commit(sortServerQueueEntriesByPosition);
          await refreshServerSendQueue();
          return false;
        }
        mutation.commit((previous) =>
          reconcileServerQueueEntryPositions(previous, result.entries),
        );
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn("[chat] server send queue reorder failed:", message);
        mutation.commit(sortServerQueueEntriesByPosition);
        await refreshServerSendQueue();
        return false;
      } finally {
        if (reorderInFlightRef.current === reorderToken) {
          reorderInFlightRef.current = null;
          setServerQueueReordering(false);
        }
      }
    },
    [
      beginQueueMutation,
      conversationControllerId,
      refreshServerSendQueue,
      runtimeControllerEnabled,
    ],
  );

  const serverSendQueueItems = useMemo(
    () =>
      serverSendQueueEntries
        // The previous chat's entries can survive until the reset effect runs.
        .filter(entry => entry.conversationId === conversationControllerId)
        .map(mapServerSendQueueEntryToQueuedItem)
        .filter((item): item is ServerQueuedChatSendItem => Boolean(item)),
    [conversationControllerId, serverSendQueueEntries],
  );

  return {
    dispatchServerSendQueueEntryNow,
    enqueueServerSendQueueItem,
    refreshServerSendQueue,
    removeServerSendQueueEntry,
    restoreServerSendQueueItem,
    reorderServerSendQueueEntry,
    serverQueueReordering,
    serverQueueEnabled,
    serverQueueHydrated,
    serverSendQueueItems,
  };
}
