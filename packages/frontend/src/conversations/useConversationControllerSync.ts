import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
} from "react";
import { controllerClient } from "../sdk/instafy";
import type { ControllerProjectConversation } from "../services/runtimeController/conversations";
import {
  extractConversationGoalFromMetadata,
  shouldApplyConversationGoalSnapshot,
} from "./conversationGoals";
import {
  DEFAULT_CONVERSATION_ROUTING_PREFERENCES,
  extractConversationRoutingPreferences,
  type ConversationRoutingPreferences,
} from "./conversationRoutingMetadata";
import {
  extractConversationDelegatedByAgentIdFromMetadata,
  extractConversationLifecycleFromMetadata,
  extractConversationLocalIdFromMetadata,
  extractConversationOriginMessageIdFromMetadata,
  extractConversationOwnerAgentFromMetadata,
  extractConversationTitleFromMetadata,
  hasRecommendationOrigin,
  isOrdinaryRootChat,
  parseTimestamp,
  resolveConversationVisibility,
  toolSourceOf,
} from "./conversationMetadata";
import {
  isAttachableConversation,
  isEmptyConversationPlaceholder,
  makeConversationId,
  NEW_CHAT_TITLE,
  type ConversationState,
  type ConversationsAction,
  type ConversationsState,
} from "./conversationState";
import { isUuid } from "./conversationMessageUtils";
import { useGatedInterval } from "../runtime/pollingGate";
import { collectInternalConversationIds } from "./internalConversations";
import {
  CONTROLLER_CONVERSATION_LIST_LIMIT,
  controllerConversationHasRemoteMessages,
} from "./conversationRemoteHistory";
import { isRecord } from "../utils/isRecord";
import { savedChatForStartup } from "../workspace/workspaceTabPersistence";

const CONTROLLER_CONVERSATION_BACKFILL_INTERVAL_MS = 30_000;
// A hydration that fails outright (no session token yet, controller hiccup)
// used to sit out the whole backfill interval, so a freshly opened space kept
// showing its local placeholder for up to half a minute. Retry on our own
// schedule instead, backing off so a genuinely unreachable controller is not
// hammered.
const CONTROLLER_CONVERSATION_RETRY_BASE_MS = 1_000;
const CONTROLLER_CONVERSATION_RETRY_MAX_MS = 15_000;
const CONTROLLER_CONVERSATION_RETRY_MAX_ATTEMPTS = 6;
// The controller takes no more in one list request.
const MAX_INCLUDED_CONVERSATIONS = 20;
const runtimeControllerEnabled = controllerClient.core.enabled;

type ControllerConversationFetcher = (args: {
  projectId: string;
  limit: number;
  internalOnly?: boolean;
  rootsOnly?: boolean;
  includeIds?: readonly string[];
  signal?: AbortSignal;
}) => Promise<ControllerProjectConversation[] | null>;

type ControllerConversationMetadataUpdater = (args: {
  conversationId: string;
  metadata: Record<string, unknown>;
}) => Promise<unknown>;

interface ControllerSyncArgs {
  state: ConversationsState;
  currentUserId: string | null;
  controllerProjectMissing: boolean;
  projectAccessPending: boolean;
  projectAccessBlocked: boolean;
  latestStateRef: MutableRefObject<ConversationsState>;
  dispatch: Dispatch<ConversationsAction>;
  controllerConversationSyncEpoch: number;
  bumpControllerConversationSyncEpoch: () => void;
  fetchProjectConversationsFromController: ControllerConversationFetcher;
  updateControllerConversationMetadata: ControllerConversationMetadataUpdater;
}

function conversationsRoutingPreferencesChanged(
  conversation: ConversationState,
  preferences: ConversationRoutingPreferences,
): boolean {
  return (
    conversation.assistantEnabled !== preferences.assistantEnabled ||
    conversation.extraAgentHandles.length !== preferences.extraAgentHandles.length ||
    conversation.extraAgentHandles.some(
      (handle, index) => handle !== preferences.extraAgentHandles[index],
    )
  );
}

/**
 * The chats the list is to hold whatever their age. By itself it holds the
 * space's most recently active ones, but a link, a search result or a saved
 * draft can be of an older chat, which has no name, agents, goal or lifecycle
 * here without its record: those looked up (findConversation), the one on
 * screen, and those this page knows only in part (remoteSummaryPending).
 */
function conversationIdsToInclude(state: ConversationsState, lookedUp: readonly string[]): string[] {
  const ids = new Set(lookedUp);
  const active = state.conversations.find((conversation) => conversation.localId === state.activeId);
  const partlyKnown = state.conversations.filter((conversation) => conversation.remoteSummaryPending);
  for (const conversation of [active, ...partlyKnown]) {
    if (conversation?.controllerId && isUuid(conversation.controllerId)) {
      ids.add(conversation.controllerId);
    }
  }
  return [...ids].slice(0, MAX_INCLUDED_CONVERSATIONS);
}

type ConversationLookup = {
  scope: string;
  controllerId: string;
  settle: (found: boolean) => void;
};

export function useConversationControllerSync({
  state,
  currentUserId,
  controllerProjectMissing,
  projectAccessPending,
  projectAccessBlocked,
  latestStateRef,
  dispatch,
  controllerConversationSyncEpoch,
  bumpControllerConversationSyncEpoch,
  fetchProjectConversationsFromController,
  updateControllerConversationMetadata,
}: ControllerSyncArgs) {
  const hydratedScopesRef = useRef<Set<string>>(new Set());
  const completedSyncEpochsRef = useRef<Map<string, number>>(new Map());
  const hydrationFailuresRef = useRef<Map<string, number>>(new Map());
  const hydrationRetryTimerRef = useRef<number | null>(null);
  const cancelHydrationRef = useRef<(() => void) | null>(null);
  const [historyError, setHistoryError] = useState<{ scope: string; message: string } | null>(null);
  const [resolvedScopes, setResolvedScopes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const hydrationScope = `${state.projectKey}:${currentUserId ?? "anonymous"}`;
  const retryRemoteConversationHistory = useCallback(() => {
    cancelHydrationRef.current?.();
    hydrationFailuresRef.current.delete(hydrationScope);
    completedSyncEpochsRef.current.delete(hydrationScope);
    setHistoryError((current) => current?.scope === hydrationScope ? null : current);
    bumpControllerConversationSyncEpoch();
  }, [bumpControllerConversationSyncEpoch, hydrationScope]);

  // A lookup outlives a read that fails or is cut short: the next one asks again.
  const lookupsRef = useRef<ConversationLookup[]>([]);
  const findConversation = useCallback((controllerId: string) => new Promise<boolean>((settle) => {
    lookupsRef.current = [...lookupsRef.current, { scope: hydrationScope, controllerId, settle }];
    bumpControllerConversationSyncEpoch();
  }), [bumpControllerConversationSyncEpoch, hydrationScope]);

  // The list is read while the space's access check is still running: the
  // controller checks access on the list route itself, and waiting for the
  // check first put both reads in series on every switch. A read that fails
  // before the check answers may share its cause, so it stays quiet; once the
  // check confirms the space, the read starts over at once instead of showing
  // that failure or sitting out its backoff.
  const projectAccessPendingRef = useRef(projectAccessPending);
  const failedDuringAccessCheckRef = useRef<string | null>(null);
  useEffect(() => {
    projectAccessPendingRef.current = projectAccessPending;
    if (projectAccessPending) {
      return;
    }
    const failedScope = failedDuringAccessCheckRef.current;
    failedDuringAccessCheckRef.current = null;
    if (failedScope !== hydrationScope || controllerProjectMissing || projectAccessBlocked) {
      return;
    }
    retryRemoteConversationHistory();
  }, [
    controllerProjectMissing,
    hydrationScope,
    projectAccessBlocked,
    projectAccessPending,
    retryRemoteConversationHistory,
  ]);

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      return;
    }
    if (controllerProjectMissing || projectAccessPending || projectAccessBlocked) {
      return;
    }
    if (!isUuid(state.projectKey)) {
      return;
    }
    if (typeof window === "undefined") {
      return;
    }

    const handler: EventListener = (event) => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail ?? null;
      const projectIdFromEvent =
        typeof detail?.projectId === "string" ? detail.projectId : null;
      if (projectIdFromEvent && projectIdFromEvent !== state.projectKey) {
        return;
      }
      bumpControllerConversationSyncEpoch();
    };

    window.addEventListener("instafy:controller-stream-reconnected", handler);
    return () => {
      window.removeEventListener("instafy:controller-stream-reconnected", handler);
    };
  }, [
    bumpControllerConversationSyncEpoch,
    controllerProjectMissing,
    projectAccessBlocked,
    projectAccessPending,
    state.projectKey,
  ]);

  // Backfill every 30 s while the tab is in use, every 3 min once idle, never
  // while hidden (SSE reconnects still bump it), and once on wake. A plain
  // interval kept two list requests per tab going in every background tab.
  useGatedInterval(bumpControllerConversationSyncEpoch, CONTROLLER_CONVERSATION_BACKFILL_INTERVAL_MS, {
    enabled: runtimeControllerEnabled && !controllerProjectMissing && !projectAccessPending &&
      !projectAccessBlocked && isUuid(state.projectKey),
  });

  useEffect(() => {
    if (!runtimeControllerEnabled) {
      return;
    }
    if (controllerProjectMissing || projectAccessBlocked) {
      return;
    }
    if (!isUuid(state.projectKey)) {
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();
    let retryDelayTimer: ReturnType<typeof setTimeout> | undefined;
    let finishRetryDelay: (() => void) | undefined;
    const projectId = state.projectKey;
    if (
      completedSyncEpochsRef.current.get(hydrationScope) ===
      controllerConversationSyncEpoch
    ) {
      return;
    }

    const cancelHydration = () => {
      cancelled = true;
      abortController.abort();
      if (retryDelayTimer !== undefined) clearTimeout(retryDelayTimer);
      finishRetryDelay?.();
      if (hydrationRetryTimerRef.current !== null) {
        window.clearTimeout(hydrationRetryTimerRef.current);
        hydrationRetryTimerRef.current = null;
      }
    };
    cancelHydrationRef.current = cancelHydration;

    void (async () => {
      let remoteConversations: Awaited<ReturnType<ControllerConversationFetcher>> = null;
      let internalConversations: Awaited<ReturnType<ControllerConversationFetcher>> = null;
      let lookups: ConversationLookup[] = [];
      for (let attempt = 0; attempt < 4 && !cancelled; attempt += 1) {
        lookups = lookupsRef.current.filter((lookup) => lookup.scope === hydrationScope);
        try {
          [remoteConversations, internalConversations] = await Promise.all([
            fetchProjectConversationsFromController({
              projectId,
              limit: CONTROLLER_CONVERSATION_LIST_LIMIT,
              includeIds: conversationIdsToInclude(
                latestStateRef.current,
                lookups.map((lookup) => lookup.controllerId),
              ),
              signal: abortController.signal,
            }),
            fetchProjectConversationsFromController({
              projectId, limit: 200, rootsOnly: true, internalOnly: true,
              signal: abortController.signal,
            }),
          ]);
          if (internalConversations === null) remoteConversations = null;
        } catch {
          if (cancelled) return;
          remoteConversations = null;
        }
        if (cancelled) return;
        if (remoteConversations !== null) {
          break;
        }
        if (projectAccessPendingRef.current) {
          failedDuringAccessCheckRef.current = hydrationScope;
        } else {
          // The first unavailable attempt is already actionable. Subsequent
          // automatic retries must not keep a cold list looking perpetually busy.
          setHistoryError((current) => current?.scope === hydrationScope ? current : {
            scope: hydrationScope,
            message: hydratedScopesRef.current.has(hydrationScope)
              ? "Couldn't refresh conversations. Your saved chats are still shown."
              : "Couldn't load conversations.",
          });
        }
        await new Promise<void>((resolve) => {
          finishRetryDelay = resolve;
          retryDelayTimer = setTimeout(() => {
            retryDelayTimer = undefined;
            finishRetryDelay = undefined;
            resolve();
          }, Math.min(500 * (attempt + 1), 2_000));
        });
      }
      if (cancelled) {
        return;
      }
      if (remoteConversations === null) {
        const failures = (hydrationFailuresRef.current.get(hydrationScope) ?? 0) + 1;
        hydrationFailuresRef.current.set(hydrationScope, failures);
        if (failures > CONTROLLER_CONVERSATION_RETRY_MAX_ATTEMPTS) {
          // Give up on the fast lane; the periodic backfill keeps trying.
          return;
        }
        const delay = Math.min(
          CONTROLLER_CONVERSATION_RETRY_BASE_MS * 2 ** (failures - 1),
          CONTROLLER_CONVERSATION_RETRY_MAX_MS,
        );
        if (hydrationRetryTimerRef.current !== null) {
          window.clearTimeout(hydrationRetryTimerRef.current);
        }
        hydrationRetryTimerRef.current = window.setTimeout(() => {
          hydrationRetryTimerRef.current = null;
          bumpControllerConversationSyncEpoch();
        }, delay);
        return;
      }
      hydrationFailuresRef.current.delete(hydrationScope);
      if (failedDuringAccessCheckRef.current === hydrationScope) {
        failedDuringAccessCheckRef.current = null;
      }
      setHistoryError((current) => current?.scope === hydrationScope ? null : current);

      const latestState = latestStateRef.current;
      if (latestState.projectKey !== projectId) {
        return;
      }

      const isInitialSuccessfulHydration = !hydratedScopesRef.current.has(hydrationScope);
      hydratedScopesRef.current.add(hydrationScope);
      // Separate discovery is independent of the newest ordinary chats/runs.
      // Older controllers ignore internalOnly: trust only the new derived field,
      // never their returned ordinary rows or user-supplied metadata markers.
      const internalIds = collectInternalConversationIds(latestState.conversations, (internalConversations ?? [])
        .filter((conversation) => conversation.internalPurpose === "space_review"
          && conversation.projectId === projectId && isUuid(conversation.id))
        .map((conversation) => conversation.id));
      latestState.conversations.forEach((conversation) => {
        if (internalIds.has(conversation.localId)) {
          dispatch({ type: "RETIRE_INTERNAL", id: conversation.localId });
        }
      });
      remoteConversations = remoteConversations.filter((conversation) =>
        conversation.internalPurpose !== "space_review" && !internalIds.has(conversation.id));
      const returnedIds = new Set(remoteConversations.map((conversation) => conversation.id));
      lookupsRef.current = lookupsRef.current.filter((lookup) => !lookups.includes(lookup));
      lookups.forEach((lookup) => lookup.settle(returnedIds.has(lookup.controllerId)));
      if (remoteConversations.length === 0) {
        completedSyncEpochsRef.current.set(
          hydrationScope,
          controllerConversationSyncEpoch,
        );
        setResolvedScopes((current) => {
          if (current.has(hydrationScope)) {
            return current;
          }
          return new Set([...current, hydrationScope]);
        });
        return;
      }

      const controllerToLocal = new Map<string, string>();
      const conversationByLocalId = new Map<string, ConversationState>();
      const localIds = new Set<string>();
      latestState.conversations.forEach((conversation) => {
        conversationByLocalId.set(conversation.localId, conversation);
        localIds.add(conversation.localId);
        if (conversation.controllerId) {
          controllerToLocal.set(conversation.controllerId, conversation.localId);
        }
      });

      const unlinkedByLocalId = new Map<string, ConversationState>();
      latestState.conversations.forEach((conversation) => {
        if (!conversation.controllerId) {
          unlinkedByLocalId.set(conversation.localId, conversation);
        }
      });
      const activeLocalConversation =
        latestState.conversations.find(
          (conversation) => conversation.localId === latestState.activeId,
        ) ?? null;

      remoteConversations.forEach((remote) => {
        const controllerId = typeof remote?.id === "string" ? remote.id : "";
        if (!isUuid(controllerId)) {
          return;
        }

        const metadata = isRecord(remote.metadata) ? remote.metadata : {};
        const hasRemoteMessages = controllerConversationHasRemoteMessages(remote);
        const titleFromMetadata = extractConversationTitleFromMetadata(metadata);
        const localIdFromMetadata = extractConversationLocalIdFromMetadata(metadata);
        const parentConversationIdFromRemote =
          typeof remote.parentConversationId === "string" && isUuid(remote.parentConversationId)
            ? remote.parentConversationId
            : null;
        // A root conversation can carry a kind too: a scheduled thread is a
        // root with thread kind "automation" — it must keep that origin.
        const threadKindFromRemote =
          typeof remote.threadKind === "string" ? remote.threadKind.trim().toLowerCase() || null : null;
        const visibility = resolveConversationVisibility(remote.visibility, metadata);
        const lifecycleStatus = extractConversationLifecycleFromMetadata(
          metadata,
          currentUserId,
        );
        const ownerAgentFromMetadata = extractConversationOwnerAgentFromMetadata(metadata);
        const activeGoalFromMetadata = extractConversationGoalFromMetadata(metadata);
        const originMessageIdFromMetadata =
          extractConversationOriginMessageIdFromMetadata(metadata);
        const delegatedByAgentIdFromMetadata =
          extractConversationDelegatedByAgentIdFromMetadata(metadata);
        const routingPreferencesFromMetadata = extractConversationRoutingPreferences(
          metadata,
          currentUserId,
        );
        const routingPreferences =
          routingPreferencesFromMetadata ?? DEFAULT_CONVERSATION_ROUTING_PREFERENCES;
        const createdByIsSelf = currentUserId !== null && remote.createdBy === currentUserId
          && !hasRecommendationOrigin(metadata);

        const syncExistingConversationFromRemote = (
          conversation: ConversationState,
        ) => {
          if (conversation.hasRemoteMessages !== hasRemoteMessages) {
            dispatch({
              type: "SET_REMOTE_HISTORY",
              id: conversation.localId,
              hasMessages: hasRemoteMessages,
            });
          }
          if (titleFromMetadata && conversation.title !== titleFromMetadata) {
            dispatch({
              type: "SET_TITLE",
              id: conversation.localId,
              title: titleFromMetadata,
            });
          }
          const toolSource = toolSourceOf(metadata);
          if ((conversation.toolSource ?? null) !== toolSource) {
            dispatch({ type: "SET_TOOL_SOURCE", id: conversation.localId, toolSource });
          }
          if ((conversation.startedByOther ?? false) === createdByIsSelf) {
            dispatch({ type: "SET_STARTED_BY_OTHER", id: conversation.localId, startedByOther: !createdByIsSelf });
          }
          if (conversation.remoteSummaryPending) {
            dispatch({
              type: "SET_REMOTE_SUMMARY_PENDING",
              id: conversation.localId,
              pending: false,
            });
          }
          if (conversation.visibility !== visibility) {
            dispatch({
              type: "SET_VISIBILITY",
              id: conversation.localId,
              visibility,
            });
          }
          if (conversation.lifecycleStatus !== lifecycleStatus) {
            dispatch({
              type: "SET_LIFECYCLE",
              id: conversation.localId,
              status: lifecycleStatus,
            });
          }
          if (
            routingPreferencesFromMetadata &&
            conversationsRoutingPreferencesChanged(conversation, routingPreferencesFromMetadata)
          ) {
            dispatch({
              type: "SET_ROUTING_PREFERENCES",
              id: conversation.localId,
              assistantEnabled: routingPreferencesFromMetadata.assistantEnabled,
              extraAgentHandles: routingPreferencesFromMetadata.extraAgentHandles,
            });
          }
          if (
            shouldApplyConversationGoalSnapshot(
              conversation.activeGoal,
              activeGoalFromMetadata,
            )
          ) {
            dispatch({
              type: "SET_GOAL",
              id: conversation.localId,
              goal: activeGoalFromMetadata,
            });
          }
          const resolvedParentConversationId =
            parentConversationIdFromRemote ?? conversation.parentConversationId ?? null;
          const resolvedThreadKind =
            threadKindFromRemote ?? conversation.threadKind ?? null;
          if (
            conversation.parentConversationId !== resolvedParentConversationId ||
            conversation.threadKind !== resolvedThreadKind ||
            conversation.ownerAgent?.id !== ownerAgentFromMetadata?.id ||
            conversation.ownerAgent?.handle !== ownerAgentFromMetadata?.handle ||
            conversation.originMessageId !== originMessageIdFromMetadata ||
            conversation.delegatedByAgentId !== delegatedByAgentIdFromMetadata
          ) {
            dispatch({
              type: "SET_THREAD_META",
              id: conversation.localId,
              parentConversationId: resolvedParentConversationId,
              threadKind: resolvedThreadKind,
              ownerAgent: ownerAgentFromMetadata,
              originMessageId: originMessageIdFromMetadata,
              delegatedByAgentId: delegatedByAgentIdFromMetadata,
            });
          }
        };

        const existingLocalId = controllerToLocal.get(controllerId);
        if (existingLocalId) {
          const existingConversation = conversationByLocalId.get(existingLocalId);
          if (existingConversation) {
            syncExistingConversationFromRemote(existingConversation);
          }
          return;
        }

        const desiredLocalId = localIdFromMetadata ?? controllerId;
        const lookedUp = lookups.some((lookup) => lookup.controllerId === controllerId);
        const findAttachableMatch = (): ConversationState | null => {
          // The chat made for one here, even with its first message still on its
          // way. That message is for no chat this one was before it was lost.
          const candidate = unlinkedByLocalId.get(desiredLocalId);
          if (candidate && (isAttachableConversation(candidate) || candidate.unavailableControllerId !== controllerId)) {
            return candidate;
          }
          // The rest guesses which blank chat here this one is. An automation's
          // thread took a new space's only chat over, with the draft in it. One
          // opened by its ID is none of them either.
          if (localIdFromMetadata || lookedUp || !isOrdinaryRootChat(remote)) {
            return null;
          }
          // Never one with words in it, or one that other people would then see:
          // what this person writes there is meant for no other chat.
          const blank = [...unlinkedByLocalId.values()].filter((conversation) =>
            isEmptyConversationPlaceholder(conversation) && conversation.visibility === visibility);
          return blank.find((conversation) => conversation.localId === latestState.activeId &&
              (!titleFromMetadata || conversation.title === titleFromMetadata)) ??
            blank.find((conversation) => conversation.title === titleFromMetadata) ??
            (blank.length === 1 ? blank[0] : null);
        };

        // One that seemed to be gone, and was looked up and found, goes back
        // to the chat it was, along with what the person was writing in it.
        const foundAgain = lookedUp
          ? [...unlinkedByLocalId.values()].find((chat) =>
              chat.unavailableControllerId === controllerId && isAttachableConversation(chat))
          : undefined;
        const match = createdByIsSelf ? findAttachableMatch() : null;
        // A replacement created from here names both its local ID and who
        // can read it. An unrelated public chat can reuse the same local ID.
        const misguessed = match?.unavailableControllerId &&
          (match.localId !== localIdFromMetadata || match.visibility !== visibility);
        const existingAttachable = foundAgain ?? (misguessed ? null : match);
        if (existingAttachable && !existingAttachable.controllerId) {
          // Dispatch updates React after this batch. Consume the snapshot's
          // placeholder now so another remote row cannot bind to it as well.
          unlinkedByLocalId.delete(existingAttachable.localId);
          dispatch({ type: "SET_CONTROLLER", id: existingAttachable.localId, controllerId });
          syncExistingConversationFromRemote(existingAttachable);

          if (!localIdFromMetadata && !foundAgain) {
            void updateControllerConversationMetadata({
              conversationId: controllerId,
              metadata: {
                ...metadata,
                title: titleFromMetadata ?? existingAttachable.title,
                localId: existingAttachable.localId,
              },
            });
          }
          controllerToLocal.set(controllerId, existingAttachable.localId);
          return;
        }

        let localId = desiredLocalId;
        if (localIds.has(localId)) {
          // A chat opened by a link that did not work at first can have this ID.
          localId = localIds.has(controllerId) ? makeConversationId() : controllerId;
        }
        localIds.add(localId);

        // An untitled chat is "New chat" until its first prompt names it, the
        // same on every sync and in any order: never a number from its place
        // in the list, which changed whenever the list did.
        const conversation: ConversationState = {
          localId,
          title: titleFromMetadata ?? NEW_CHAT_TITLE,
          visibility,
          lifecycleStatus,
          controllerId,
          hasRemoteMessages,
          parentConversationId: parentConversationIdFromRemote,
          threadKind: threadKindFromRemote,
          ownerAgent: ownerAgentFromMetadata,
          activeGoal: activeGoalFromMetadata,
          originMessageId: originMessageIdFromMetadata,
          delegatedByAgentId: delegatedByAgentIdFromMetadata,
          toolSource: toolSourceOf(metadata),
          ...(createdByIsSelf ? {} : { startedByOther: true }),
          messages: [],
          draft: "",
          draftEditorState: null,
          assistantEnabled: routingPreferences.assistantEnabled,
          extraAgentHandles: [...routingPreferences.extraAgentHandles],
          unreadCount: 0,
          createdAt: parseTimestamp(remote.createdAt ?? null),
          pendingRunIds: [],
          awaitingLeaseRunIds: [],
          pendingRunSubmittedAt: {},
          runtimePreference: null,
        };
        dispatch({ type: "CREATE", conversation, select: false });
        controllerToLocal.set(controllerId, conversation.localId);
      });

      const shouldAutoSelectControllerConversation = (() => {
        if (!isInitialSuccessfulHydration) {
          return false;
        }
        if (!activeLocalConversation || !isEmptyConversationPlaceholder(activeLocalConversation)) {
          return false;
        }
        if (typeof window === "undefined") {
          return true;
        }
        try {
          const params = new URLSearchParams(window.location.search);
          const controllerParam = params.get("conversationControllerId");
          return !isUuid(controllerParam ?? "") && !params.get("conversationId")?.trim();
        } catch {
          return true;
        }
      })();

      if (shouldAutoSelectControllerConversation) {
        // Resolve the saved tab before selecting a default. Once a conversation
        // is active, the tab strip follows that choice and persists it again.
        const savedId = savedChatForStartup(projectId);
        const candidates = remoteConversations
          .filter((remote) => isUuid(typeof remote?.id === "string" ? remote.id : ""))
          .filter((remote) => !hasRecommendationOrigin(remote.metadata))
          // A tool's own work thread is not the chat to land in.
          .filter((remote) => toolSourceOf(remote.metadata) === null)
          .filter((remote) => extractConversationLifecycleFromMetadata(remote.metadata, currentUserId) === "active")
          .map((remote) => ({
            localId: controllerToLocal.get(remote.id),
            controllerId: remote.id,
            createdAt: parseTimestamp(remote.createdAt),
            ordinary: isOrdinaryRootChat(remote),
          }));
        const restored = savedId
          ? candidates.find((chat) => chat.localId === savedId || chat.controllerId === savedId)
          : undefined;
        const candidateLocalId = restored?.localId ?? (latestState.conversations.length === 1
          ? candidates.filter((chat) => chat.ordinary).sort((a, b) => b.createdAt - a.createdAt)[0]?.localId : null);
        if (
          activeLocalConversation &&
          candidateLocalId &&
          candidateLocalId !== activeLocalConversation.localId
        ) {
          dispatch({ type: "SELECT", id: candidateLocalId });
          if (unlinkedByLocalId.has(activeLocalConversation.localId)) {
            dispatch({ type: "CLOSE", id: activeLocalConversation.localId });
          }
        }
      }

      completedSyncEpochsRef.current.set(
        hydrationScope,
        controllerConversationSyncEpoch,
      );
      setResolvedScopes((current) => {
        if (current.has(hydrationScope)) {
          return current;
        }
        return new Set([...current, hydrationScope]);
      });
    })();

    return () => {
      cancelHydration();
      if (cancelHydrationRef.current === cancelHydration) cancelHydrationRef.current = null;
    };
  }, [
    bumpControllerConversationSyncEpoch,
    controllerConversationSyncEpoch,
    controllerProjectMissing,
    currentUserId,
    dispatch,
    fetchProjectConversationsFromController,
    hydrationScope,
    latestStateRef,
    projectAccessBlocked,
    state.projectKey,
    updateControllerConversationMetadata,
  ]);

  return {
    remoteConversationHistoryResolved:
      !runtimeControllerEnabled ||
      !isUuid(state.projectKey) ||
      controllerProjectMissing ||
      projectAccessBlocked ||
      resolvedScopes.has(hydrationScope),
    remoteConversationHistoryError:
      !controllerProjectMissing && !projectAccessPending && !projectAccessBlocked &&
      historyError?.scope === hydrationScope ? historyError.message : null,
    retryRemoteConversationHistory,
    /**
     * Asks the controller for a chat this page does not hold and adds it to
     * the chats. Resolves to whether this person can open it.
     */
    findConversation,
  };
}
