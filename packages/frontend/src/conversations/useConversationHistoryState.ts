import { useEffect, useMemo, useRef, useCallback, useState } from "react";
import { replaceEqualDeep, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { controllerClient } from "../sdk/instafy";
import type { RunRecord } from "../types";
import type { ChatMessage } from "../screens/studio/types";
import type { ConversationState } from "./ConversationsProvider";
import { mapControllerMessageToChat, mergeAndSortMessages } from "./conversationMessageUtils";
import type { RecoveredDraft } from "./conversationState";
import { takeUnsentWords } from "./unsentWords";
import { chatSendQueueKeys } from "../screens/studio/components/chatSendQueueStorage";
import {
  CONVERSATION_HISTORY_PAGE_SIZE,
  reconcileConversationHistory,
  type ConversationHistoryData,
  type ConversationHistoryPage,
} from "./conversationHistoryPages";
import {
  CONVERSATION_HISTORY_GC_TIME_MS,
  removeOtherAccountsConversationHistory,
  retainConversationHistoryCache,
} from "./conversationHistoryCache";
import {
  CONVERSATION_REPLY_NOTIFIED_EVENT,
  type ConversationReplyNotifiedDetail,
} from "../notifications/openConversations";

const ACTIVE_CONVERSATION_HISTORY_REFETCH_INTERVAL_MS = 10_000;
const TERMINAL_RUN_STATUSES = new Set(["success", "failed", "canceled", "merged"]);
const { enabled: runtimeControllerEnabled } = controllerClient.core;
const { listMessages: fetchConversationMessagesFromController } = controllerClient.conversations;
// Distinguish completed reads even when several finish in the same millisecond.
let historyReadVersion = 0;

// Query pages are immutable. Reuse the display order across readers and tab
// switches only for those exact pages, with no local or SSE changes to merge.
// Evicting or replacing the pages releases their derived list as well.
const orderedHistory = new WeakMap<ConversationHistoryPage[] | ChatMessage[], ChatMessage[]>();

function historyMessages(pages: ConversationHistoryPage[] | undefined, local: ChatMessage[] = []): ChatMessage[] {
  if (!pages?.length) return local.length ? mergeAndSortMessages(local) : [];
  const key = pages.length === 1 ? pages[0].messages : pages;
  const cached = !local.length && orderedHistory.get(key);
  if (cached) return cached;
  const history = pages.length === 1 ? pages[0].messages : pages.flatMap((page) => page.messages);
  if (local.length) return mergeAndSortMessages([...history, ...local]);
  const ordered = mergeAndSortMessages(history);
  orderedHistory.set(key, ordered);
  return ordered;
}

export type BeforePrepend = () => Promise<void> | null;

interface UseConversationHistoryStateArgs {
  activeConversation: ConversationState | null;
  /** The space the chat is in. */
  projectId: string;
  currentUserId: string | null;
  runs: Record<string, RunRecord>;
  setConversationControllerId: (conversationId: string, controllerId: string | null, unsent?: RecoveredDraft[]) => void;
}

export function useConversationHistoryState({
  activeConversation,
  projectId,
  currentUserId,
  runs,
  setConversationControllerId,
}: UseConversationHistoryStateArgs) {
  const queryClient = useQueryClient();
  const controllerConversationId = activeConversation?.controllerId ?? null;
  const [unavailableScope, setUnavailableScope] = useState<{
    userId: string | null; conversationId: string | null; accessDenied: boolean; notFound: boolean;
  } | null>(null);
  const scopeUnavailable = unavailableScope?.userId === currentUserId && unavailableScope?.conversationId === controllerConversationId
    ? unavailableScope : null;
  useEffect(() => setUnavailableScope(null), [currentUserId, controllerConversationId]);
  const queryKey = useMemo(
    () => ["conversation-messages", currentUserId, controllerConversationId] as const,
    [currentUserId, controllerConversationId],
  );
  const latestQueryKey = useMemo(
    () => ["conversation-messages-latest", currentUserId, controllerConversationId] as const,
    [currentUserId, controllerConversationId],
  );
  const enabled = runtimeControllerEnabled && Boolean(currentUserId) && Boolean(controllerConversationId) && !scopeUnavailable;

  useEffect(() => retainConversationHistoryCache(queryClient), [queryClient]);
  useEffect(() => {
    removeOtherAccountsConversationHistory(queryClient, currentUserId);
  }, [queryClient, currentUserId]);

  const fetchPage = useCallback(async (cursor: string | null, signal: AbortSignal, limit = CONVERSATION_HISTORY_PAGE_SIZE): Promise<ConversationHistoryPage> => {
    if (!controllerConversationId || !currentUserId) {
      return { messages: [], nextCursor: null, hasMore: false, notFound: false, accessDenied: false, readVersion: ++historyReadVersion };
    }
    const page = await fetchConversationMessagesFromController({
      conversationId: controllerConversationId,
      cursor: cursor ?? undefined,
      limit,
      accessToken: null,
      signal,
    });
    signal.throwIfAborted();
    if (page === "not_found" || page === "access_denied") {
      return {
        messages: [], nextCursor: null, hasMore: false,
        notFound: page === "not_found", accessDenied: page === "access_denied", readVersion: ++historyReadVersion,
      };
    }
    if (!page) {
      throw new Error("Unable to load conversation history.");
    }
    return {
      messages: (page.messages ?? []).map(mapControllerMessageToChat),
      nextCursor: page.nextCursor ?? null,
      hasMore: page.hasMore,
      notFound: false,
      accessDenied: false,
      readVersion: ++historyReadVersion,
    };
  }, [controllerConversationId, currentUserId]);

  const prependRef = useRef<{ beforePrepend?: BeforePrepend; limit?: number } | undefined>(undefined);
  const controllerMessagesQuery = useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const prepend = pageParam === null ? undefined : prependRef.current;
      const page = await fetchPage(pageParam, signal, prepend?.limit);
      if (prepend?.beforePrepend && page.messages.length) await prepend.beforePrepend();
      signal.throwIfAborted();
      if (pageParam === null) {
        // Seed the recent-page observer so the first rendered messages do not
        // immediately start a second history request.
        queryClient.setQueryData(latestQueryKey, page);
      }
      return page;
    },
    getNextPageParam: (lastPage) => {
      if (!lastPage.hasMore) {
        return undefined;
      }
      return lastPage.nextCursor ?? undefined;
    },
    staleTime: Infinity,
    gcTime: CONVERSATION_HISTORY_GC_TIME_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const latestMessagesQuery = useQuery({
    queryKey: latestQueryKey,
    queryFn: async ({ signal }) => {
      const latest = await fetchPage(null, signal);
      const first = queryClient.getQueryData<ConversationHistoryData>(queryKey)?.pages[0];
      const previous = queryClient.getQueryData<ConversationHistoryPage>(latestQueryKey);
      // Reuse an identical, already applied read. Otherwise the version alone
      // would rebuild and sort the entire loaded transcript on each poll.
      // A newer page can still be waiting for a prepend, so check both caches.
      if (previous && first?.readVersion === previous.readVersion &&
          previous.messages[0]?.id === latest.messages[0]?.id &&
          replaceEqualDeep(previous, { ...latest, readVersion: previous.readVersion }) === previous) {
        return previous;
      }
      const cached = first?.messages;
      const oldest = latest.messages.at(-1)?.id;
      if (!latest.hasMore || !latest.nextCursor || !oldest || !cached?.length ||
          cached.some((message) => message.id === oldest)) {
        return latest;
      }

      // A full page arrived between polls. Read one more cursor before swapping
      // the transcript so the reader's row can survive the refresh.
      const older = await fetchPage(latest.nextCursor, signal).catch(() => null);
      signal.throwIfAborted();
      if (!older) return latest; // Still show a successful refresh if the extra page failed.
      return older.accessDenied || older.notFound ? older : { ...latest, older };
    },
    enabled: enabled && Boolean(controllerMessagesQuery.data?.pages.length),
    staleTime: ACTIVE_CONVERSATION_HISTORY_REFETCH_INTERVAL_MS,
    gcTime: CONVERSATION_HISTORY_GC_TIME_MS,
    refetchInterval: enabled ? ACTIVE_CONVERSATION_HISTORY_REFETCH_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    const latest = latestMessagesQuery.data;
    if (!latest || !controllerMessagesQuery.data || controllerMessagesQuery.isFetchingNextPage) {
      return;
    }
    queryClient.setQueryData<ConversationHistoryData>(queryKey, (cached) => {
      const next = cached && reconcileConversationHistory(cached, latest);
      // Returning the same data would still mark it freshly written on every visit.
      return next === cached ? undefined : next;
    });
  }, [latestMessagesQuery.data, controllerMessagesQuery.data, controllerMessagesQuery.isFetchingNextPage, queryClient, queryKey]);

  const controllerHistoryNotFound = useMemo(() => {
    return Boolean(scopeUnavailable?.notFound || latestMessagesQuery.data?.notFound) || (controllerMessagesQuery.data?.pages ?? []).some((page) => page.notFound);
  }, [scopeUnavailable?.notFound, controllerMessagesQuery.data?.pages, latestMessagesQuery.data?.notFound]);
  const controllerHistoryAccessDenied = useMemo(() => {
    return Boolean(scopeUnavailable?.accessDenied || latestMessagesQuery.data?.accessDenied) || (controllerMessagesQuery.data?.pages ?? []).some((page) => page.accessDenied);
  }, [scopeUnavailable?.accessDenied, controllerMessagesQuery.data?.pages, latestMessagesQuery.data?.accessDenied]);

  const localConversationId = activeConversation?.localId ?? null;
  // What this page has of the chat. It is read once, when the chat is lost.
  const onThisPage = useRef<{ history?: ConversationHistoryPage[]; local?: ChatMessage[] }>({});
  onThisPage.current = { history: controllerMessagesQuery.data?.pages, local: activeConversation?.messages };
  useEffect(() => {
    if (!controllerHistoryNotFound && !controllerHistoryAccessDenied) {
      return;
    }
    if (!localConversationId || !controllerConversationId) {
      return;
    }
    setUnavailableScope({ userId: currentUserId, conversationId: controllerConversationId, accessDenied: controllerHistoryAccessDenied, notFound: controllerHistoryNotFound });
    // Clear every cached page and any local/SSE copies after an explicit
    // denial; a later network error must not resurrect revoked history. The
    // chat that takes this one's place has only the words this one never got.
    queryClient.removeQueries({ queryKey, exact: true });
    queryClient.removeQueries({ queryKey: latestQueryKey, exact: true });
    const { history = [], local = [] } = onThisPage.current;
    setConversationControllerId(localConversationId, null, takeUnsentWords(
      mergeAndSortMessages([...history.flatMap((page) => page.messages), ...local]),
      currentUserId ? chatSendQueueKeys(projectId, localConversationId, controllerConversationId, currentUserId) : null,
    ));
  }, [
    controllerConversationId,
    localConversationId,
    controllerHistoryNotFound,
    controllerHistoryAccessDenied,
    currentUserId,
    projectId,
    queryClient,
    queryKey,
    latestQueryKey,
    setConversationControllerId,
  ]);

  const messages = useMemo(() => {
    if (controllerHistoryAccessDenied || controllerHistoryNotFound || (controllerConversationId && !currentUserId)) {
      return [];
    }
    return historyMessages(controllerMessagesQuery.data?.pages, activeConversation?.messages);
  }, [
    activeConversation?.messages,
    controllerConversationId,
    controllerHistoryAccessDenied,
    controllerHistoryNotFound,
    controllerMessagesQuery.data?.pages,
    currentUserId,
  ]);

  const newestPage = latestMessagesQuery.data ?? controllerMessagesQuery.data?.pages[0];
  const latestArrivalMessages = useMemo<readonly ChatMessage[]>(() => {
    if (controllerHistoryAccessDenied || controllerHistoryNotFound || (controllerConversationId && !currentUserId)) {
      return [];
    }
    // Keep arrival detection separate from paginated transcript history: older
    // rows can share the newest timestamp after timestamp precision is reduced.
    return historyMessages(newestPage && [newestPage], activeConversation?.messages);
  }, [
    activeConversation?.messages,
    controllerConversationId,
    controllerHistoryAccessDenied,
    controllerHistoryNotFound,
    currentUserId,
    newestPage,
  ]);

  const refetchInitial = controllerMessagesQuery.refetch;
  const refetchLatest = latestMessagesQuery.refetch;
  const hasLoadedHistory = Boolean(controllerMessagesQuery.data?.pages.length);
  const refreshHistory = useCallback(() => {
    if (!enabled || controllerHistoryAccessDenied || controllerHistoryNotFound) {
      return;
    }
    // Several UI consumers can request the same refresh. Join the in-flight
    // read instead of cancelling and restarting it for every observer.
    if (hasLoadedHistory) {
      void refetchLatest({ cancelRefetch: false });
    } else {
      void refetchInitial({ cancelRefetch: false });
    }
  }, [enabled, controllerHistoryAccessDenied, controllerHistoryNotFound, hasLoadedHistory, refetchLatest, refetchInitial]);

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      return;
    }
    if (!controllerConversationId) {
      return;
    }
    if (typeof window === "undefined") {
      return;
    }

    // The durable notification feed saw a reply here. Live delivery is a single
    // SSE event with no replay, and the newest-page poll pauses while the tab
    // is idle, so re-read once rather than leave a missed reply off screen
    // while the notification banner already announces it.
    const normalizedConversationId = controllerConversationId.toLowerCase();
    const handleReplyNotified = (event: Event) => {
      const ids = (event as CustomEvent<ConversationReplyNotifiedDetail>).detail?.conversationIds;
      if (Array.isArray(ids) && ids.includes(normalizedConversationId)) {
        refreshHistory();
      }
    };

    window.addEventListener("instafy:controller-stream-reconnected", refreshHistory);
    window.addEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, handleReplyNotified);
    return () => {
      window.removeEventListener("instafy:controller-stream-reconnected", refreshHistory);
      window.removeEventListener(CONVERSATION_REPLY_NOTIFIED_EVENT, handleReplyNotified);
    };
  }, [controllerConversationId, refreshHistory]);

  const runStatusSeenRef = useRef<Map<string, string>>(new Map());
  const runStatusConversationRef = useRef<string | null>(null);

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      return;
    }
    if (!controllerConversationId) {
      return;
    }

    const initializing = runStatusConversationRef.current !== controllerConversationId;
    if (initializing) {
      runStatusConversationRef.current = controllerConversationId;
      runStatusSeenRef.current.clear();
    }
    let shouldRefetch = false;
    Object.values(runs ?? {}).forEach((run) => {
      if (run.runType !== "prompt") {
        return;
      }
      if (run.conversationId !== controllerConversationId) {
        return;
      }
      const previousStatus = runStatusSeenRef.current.get(run.id) ?? null;
      runStatusSeenRef.current.set(run.id, run.status);
      const isTerminal = TERMINAL_RUN_STATUSES.has(run.status);
      const wasTerminal = previousStatus ? TERMINAL_RUN_STATUSES.has(previousStatus) : false;
      if (!initializing && !wasTerminal && isTerminal) {
        shouldRefetch = true;
      }
    });

    if (shouldRefetch) {
      refreshHistory();
    }
  }, [controllerConversationId, refreshHistory, runs]);

  const hasMoreHistory = Boolean(controllerMessagesQuery.hasNextPage);
  // Local/SSE rows can arrive before the controller's first history response.
  // Only an authorized page establishes the remote baseline, including an empty page.
  const hasResolvedHistory = Boolean(activeConversation && currentUserId
    && !controllerHistoryNotFound && !controllerHistoryAccessDenied
    && (!runtimeControllerEnabled || (controllerConversationId && hasLoadedHistory)));
  const isHistoryLoading = controllerMessagesQuery.isFetchingNextPage;
  const needsInitialHistory =
    runtimeControllerEnabled &&
    Boolean(currentUserId) &&
    Boolean(controllerConversationId) &&
    !controllerHistoryNotFound &&
    !controllerHistoryAccessDenied &&
    messages.length === 0 &&
    !(controllerMessagesQuery.data?.pages?.length ?? 0);
  const isInitialHistoryLoading =
    needsInitialHistory && (controllerMessagesQuery.isPending || controllerMessagesQuery.isFetching);
  const initialHistoryError =
    needsInitialHistory && controllerMessagesQuery.isError && !controllerMessagesQuery.isFetching
      ? "Couldn't load messages."
      : null;

  const retryInitialHistory = useCallback(async () => {
    if (!needsInitialHistory || controllerMessagesQuery.isFetching) {
      return;
    }
    await controllerMessagesQuery.refetch();
  }, [controllerMessagesQuery, needsInitialHistory]);

  const loadOlderMessages = useCallback(async (beforePrepend?: BeforePrepend, reason?: "restore") => {
    if (!controllerConversationId) {
      return;
    }
    if (!controllerMessagesQuery.hasNextPage || controllerMessagesQuery.isFetchingNextPage) {
      return;
    }
    // Only a saved position needs to traverse history before showing the chat.
    // Use the controller's full page size there and keep scrolling lightweight.
    const prepend = { beforePrepend, limit: reason === "restore" ? 200 : undefined };
    prependRef.current = prepend;
    try {
      await controllerMessagesQuery.fetchNextPage();
    } finally {
      if (prependRef.current === prepend) prependRef.current = undefined;
    }
  }, [controllerConversationId, controllerMessagesQuery]);

  return {
    messages,
    latestArrivalMessages,
    hasMoreHistory,
    hasResolvedHistory,
    isHistoryLoading,
    isInitialHistoryLoading,
    initialHistoryError,
    retryInitialHistory,
    loadOlderMessages,
  };
}
