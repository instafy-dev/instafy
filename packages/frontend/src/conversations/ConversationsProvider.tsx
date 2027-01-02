import {
  createContext,
  PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import type { ChatMessage } from "../screens/studio/types";
import { useRuntime } from "../runtime/useRuntime";
import { useProject } from "../projects/useProject";
import { useAuth } from "../providers/AuthProvider";
import { controllerClient } from "../sdk/instafy";
import { isAppInForeground } from "../notifications/assistantMessageNotifications";
import { isUuid } from "./conversationMessageUtils";
import {
  DEFAULT_CONVERSATION_ROUTING_PREFERENCES,
  normalizeConversationRoutingHandles,
  type ConversationRoutingPreferences,
} from "./conversationRoutingMetadata";
import {
  deriveRuntimePreferenceFromMessages,
  type ConversationLifecycleStatus,
} from "./conversationMetadata";
import type { ConversationGoal } from "./conversationGoals";
import {
  cloneConversationsState,
  conversationsReducer,
  createInitialState,
  isEmptyConversationPlaceholder,
  makeConversationId,
  NEW_CHAT_TITLE,
  type ConversationsAction,
  type ConversationState,
  type ConversationsState,
  type CreateConversationOptions,
  type ExpectedDraft,
  type RecoveredDraft,
} from "./conversationState";
import { normalizeCustomAgentHandle } from "../assistants/localBuiltInAssistantCatalog";
import {
  useConversationControllerSync,
  useConversationMetadataPersistence,
  useConversationRunEffects,
  usePendingConversationEffects,
} from "./useConversationProviderEffects";
import { ConversationMessageMetadataProvider } from "./ConversationMessageMetadata";
import { studioPerformance } from "../telemetry/studioPerformance";
import { savedChatForStartup } from "../workspace/workspaceTabPersistence";
import { recoverSavedConversationDraft, restoreConversationDrafts, saveConversationDrafts } from "./conversationDraftStorage";

const {
  listForProject: fetchProjectConversationsFromController,
  updateMetadata: updateControllerConversationMetadata,
} = controllerClient.conversations;
export type {
  ConversationLifecycleStatus,
  ConversationRuntimePreference,
  ConversationVisibility,
} from "./conversationMetadata";
export type {
  ConversationState,
  CreateConversationOptions,
} from "./conversationState";

type ConversationDebugSnapshot = {
  activeConversationLocalId: string | null;
  activeConversationControllerId: string | null;
  activeConversationAssistantEnabled: boolean | null;
  activeConversationExtraAgentHandles: string[];
  conversations: Array<{
    localId: string;
    controllerId: string | null;
    title: string;
    parentConversationId: string | null;
    threadKind: string | null;
    ownerAgentHandle: string | null;
    activeGoal: ConversationGoal | null;
    assistantEnabled: boolean;
    extraAgentHandles: string[];
  }>;
  createConversation?: (options?: CreateConversationOptions) => string | null;
  selectConversation?: (conversationId: string) => void;
  setConversationControllerId?: (conversationId: string, controllerId: string | null) => void;
  setConversationGoal?: (conversationId: string, goal: ConversationGoal | null) => void;
  markConversationRead?: (conversationId: string) => void;
};

interface ConversationsContextValue {
  projectKey: string;
  remoteConversationHistoryResolved: boolean;
  remoteConversationHistoryError: string | null;
  retryRemoteConversationHistory: () => void;
  /** Adds a chat this page does not hold, by its controller ID; resolves to whether this person can open it. */
  findConversation: (controllerId: string) => Promise<boolean>;
  conversations: ConversationState[];
  activeConversationId: string | null;
  activeConversation: ConversationState | null;
  createConversation: (options?: CreateConversationOptions) => ConversationState;
  selectConversation: (conversationId: string) => void;
  closeConversation: (conversationId: string) => void;
  setConversationLifecycleStatus: (conversationId: string, status: ConversationLifecycleStatus) => void;
  setConversationDraft: (conversationId: string, draft: string, editorState?: string | null, expected?: ExpectedDraft) => void;
  setReviewDraft: (conversationId: string, reviewDraft?: import("./agentReview").AgentReview) => void;
  setNextDraft: (conversationId: string, nextDraft?: string) => void;
  setConversationAssistantEnabled: (conversationId: string, enabled: boolean) => void;
  addConversationAgentHandle: (conversationId: string, handle: string) => void;
  removeConversationAgentHandle: (conversationId: string, handle: string) => void;
  appendMessages: (conversationId: string, messages: ChatMessage[]) => void;
  replaceMessages: (conversationId: string, messages: ChatMessage[]) => void;
  recoverDraft: (conversationId: string, recover: RecoveredDraft) => void;
  /** Drop a local optimistic message and optionally recover its draft. */
  removeUnsentMessage: (conversationId: string, clientMessageId: string, recover?: RecoveredDraft) => void;
  updateMessage: (
    conversationId: string,
    messageId: string,
    updater: (message: ChatMessage) => ChatMessage
  ) => void;
  /** Without a controller ID the chat is lost: a new one takes its place, with the words it never got (`unsent`). */
  setConversationControllerId: (conversationId: string, controllerId: string | null, unsent?: RecoveredDraft[]) => void;
  setConversationTitle: (conversationId: string, title: string) => void;
  setConversationGoal: (conversationId: string, goal: ConversationGoal | null, expectedGoal?: ConversationGoal | null) => void;
  markConversationRead: (conversationId: string) => void;
  linkRunToConversation: (runId: string, conversationId: string) => void;
  /** A send of the chat left for the controller: the typing row shows from now (`dispatchingSince`). */
  beginConversationDispatch: (conversationId: string, token: string) => void;
  /** The controller answered that send, or it failed: its run, if any, carries the row from here. */
  endConversationDispatch: (conversationId: string, token: string) => void;
  unlinkRunFromConversation: (runId: string) => void;
  resolveConversationForRun: (runId: string, options?: { remove?: boolean }) => string | null;
  resolveConversationByController: (controllerId: string | null | undefined) => ConversationState | null;
}

const ConversationsContext = createContext<ConversationsContextValue | undefined>(undefined);

declare global {
  interface Window {
    __INSTAFY_CONVERSATIONS_DEBUG__?: ConversationDebugSnapshot;
  }
}

const normalizeExtraAgentHandle = (handle: string) => normalizeCustomAgentHandle(handle);

type DraftReceiver = {
  userId: string | null;
  recover: (projectKey: string, chat: ConversationState, draft: RecoveredDraft) => boolean;
};

// RequireAuth unmounts the entire Studio on sign-out. Keep only the live
// receiver in this window. A late send checks its account before handing
// back any text, including when its sender has already signed back in.
let liveDraftReceiver: DraftReceiver | null = null;

export const ConversationsProvider = ({ children }: PropsWithChildren) => {
  const { user } = useAuth();
  return <AccountConversationsProvider key={user?.id ?? "anonymous"}>{children}</AccountConversationsProvider>;
};

const AccountConversationsProvider = ({ children }: PropsWithChildren) => {
  const [state, dispatch] = useReducer(conversationsReducer, undefined, createInitialState);
  const [controllerConversationSyncEpoch, bumpControllerConversationSyncEpoch] = useReducer(
    (value: number) => value + 1,
    0,
  );
  const [pendingLeaseSweepEpoch, bumpPendingLeaseSweepEpoch] = useReducer(
    (value: number) => value + 1,
    0,
  );
  const processedRunMessagesRef = useRef<Set<string>>(new Set());
  const notifiedMessageIdsRef = useRef<Set<string>>(new Set());
  const lastBackgroundAtRef = useRef<number>(0);
  const projectStatesRef = useRef<Record<string, ConversationsState>>({});
  const lastProjectIdRef = useRef<string | null>(null);
  const latestStateRef = useRef<ConversationsState>(state);
  const pendingLeaseSweepTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { activeProjectId, projectAccessPending, projectAccessBlocked } = useProject();
  const { user } = useAuth();
  const runtimeContext = useRuntime();
  const {
    runs,
    leasedRunIds,
    clearRunLease,
    pendingConversationMessages,
    ackConversationMessages,
    pendingConversationCreations,
    ackConversationCreations,
    pendingConversationUpdates,
    internalConversationIds,
    ackConversationUpdates
  } = runtimeContext;
  const controllerProjectMissing = runtimeContext.runtime.controllerProjectMissing;
  const currentUserId = user?.id ?? null;

  useLayoutEffect(() => {
    latestStateRef.current = state;
  }, [state]);

  // The sender may already be back in a fresh provider. Merge into its live
  // draft so its next edit also saves the words that came back.
  const receiveDraft = useCallback<DraftReceiver["recover"]>((space, original, recover) => {
    const active = latestStateRef.current;
    if (active.projectKey !== space) return false;
    const chat = active.conversations.find(c => c.localId === original.localId ||
      (original.controllerId && c.controllerId === original.controllerId));
    if (!chat) return false;
    // A deleted or replaced chat must not be revived from storage either.
    if (chat.lifecycleStatus === "deleted" ||
        (chat.controllerId && original.controllerId && chat.controllerId !== original.controllerId)) return true;
    dispatch({ type: "RECOVER_DRAFT", id: chat.localId, recover });
    return true;
  }, []);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const receiver = { userId: currentUserId, recover: receiveDraft };
    mounted.current = true;
    liveDraftReceiver = receiver;
    return () => {
      mounted.current = false;
      if (liveDraftReceiver === receiver) liveDraftReceiver = null;
    };
  }, [currentUserId, receiveDraft]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const recordBackgroundState = () => {
      if (!isAppInForeground()) {
        lastBackgroundAtRef.current = Date.now();
      }
    };

    recordBackgroundState();
    document.addEventListener("visibilitychange", recordBackgroundState);
    window.addEventListener("blur", recordBackgroundState);

    return () => {
      document.removeEventListener("visibilitychange", recordBackgroundState);
      window.removeEventListener("blur", recordBackgroundState);
    };
  }, []);

  const projectKey = useMemo(() => {
    if (activeProjectId && isUuid(activeProjectId)) {
      return activeProjectId;
    }
    if (typeof window !== "undefined") {
      const runtimeWindow = window as typeof window & {
        __INSTAFY_ACTIVE_PROJECT_ID__?: string | null;
      };
      const fromWindow = runtimeWindow.__INSTAFY_ACTIVE_PROJECT_ID__;
      if (fromWindow && isUuid(fromWindow)) {
        return fromWindow;
      }
      try {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = params.get("projectId");
        if (fromUrl && isUuid(fromUrl.trim())) {
          return fromUrl.trim();
        }
      } catch (_error) {
        // ignore malformed URL
      }
    }
    return "default";
  }, [activeProjectId]);

  useLayoutEffect(() => {
    if (lastProjectIdRef.current === projectKey) {
      return;
    }
    const persistedKey = lastProjectIdRef.current ?? projectKey;
    projectStatesRef.current[persistedKey] = {
      ...cloneConversationsState(latestStateRef.current),
      projectKey: persistedKey
    };
    const savedState = projectStatesRef.current[projectKey];
    const nextState = savedState
      ? cloneConversationsState(savedState)
      : cloneConversationsState(createInitialState(projectKey));
    nextState.projectKey = projectKey;
    const restored = currentUserId ? restoreConversationDrafts(currentUserId, nextState) : nextState;
    // A local draft may have no controller row. Select it before rendering
    // the placeholder or persisting that placeholder as the active tab.
    if (restored !== nextState && nextState.conversations.length === 1 &&
        isEmptyConversationPlaceholder(nextState.conversations[0]) &&
        !new URLSearchParams(window.location.search).get("conversationId")) {
      const savedId = savedChatForStartup(projectKey);
      const draft = restored.conversations.find(chat => chat.localId === savedId && chat.lifecycleStatus === "active");
      if (draft) restored.activeId = draft.localId;
    }
    dispatch({ type: "LOAD_STATE", state: restored });
    lastProjectIdRef.current = projectKey;
  }, [currentUserId, projectKey]);

  const savedDraftState = useRef<ConversationsState | null>(null);
  useLayoutEffect(() => {
    // Never overwrite the destination space with the previous reducer state
    // during the one-render project transition. Commit before a reload can run.
    if (!currentUserId || state.projectKey !== projectKey) {
      savedDraftState.current = null;
      return;
    }
    const saved = saveConversationDrafts(currentUserId, state, { previous: savedDraftState.current });
    savedDraftState.current = saved ? state : null;
  }, [currentUserId, projectKey, state]);

  const {
    remoteConversationHistoryResolved,
    remoteConversationHistoryError,
    retryRemoteConversationHistory,
    findConversation,
  } = useConversationControllerSync({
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
  });

  useConversationRunEffects({
    conversations: state.conversations,
    runMap: state.runMap,
    runs,
    leasedRunIds,
    clearRunLease,
    processedRunMessagesRef,
    pendingLeaseSweepEpoch,
    bumpPendingLeaseSweepEpoch,
    pendingLeaseSweepTimeoutRef,
    dispatch,
  });

  usePendingConversationEffects({
    state,
    projectKey,
    currentUserId,
    pendingConversationCreations,
    ackConversationCreations,
    pendingConversationUpdates,
    ackConversationUpdates,
    internalConversationIds,
    pendingConversationMessages,
    ackConversationMessages,
    lastBackgroundAtRef,
    notifiedMessageIdsRef,
    dispatch,
  });

  const {
    setConversationLifecycleStatus,
    persistConversationRoutingPreferences,
  } =
    useConversationMetadataPersistence({
      latestStateRef,
      currentUserId,
      dispatch,
      updateControllerConversationMetadata,
    });

  const createConversation = useCallback(
    (options?: CreateConversationOptions): ConversationState => {
      const initialMessages = options?.messages ?? [];
      const conversation: ConversationState = {
        localId: options?.localId ?? makeConversationId(),
        title: options?.title ?? NEW_CHAT_TITLE,
        visibility: options?.visibility ?? "public",
        lifecycleStatus: "active",
        controllerId: options?.controllerId ?? null,
        parentConversationId: options?.parentConversationId ?? null,
        threadKind: options?.threadKind ?? null,
        ownerAgent: options?.ownerAgent ? { ...options.ownerAgent } : null,
        activeGoal: options?.activeGoal ? { ...options.activeGoal } : null,
        originMessageId: options?.originMessageId ?? null,
        delegatedByAgentId: options?.delegatedByAgentId ?? null,
        messages: initialMessages,
        draft: "",
        draftEditorState: null,
        assistantEnabled:
          options?.assistantEnabled ??
          DEFAULT_CONVERSATION_ROUTING_PREFERENCES.assistantEnabled,
        extraAgentHandles:
          options?.extraAgentHandles && options.extraAgentHandles.length > 0
            ? [...options.extraAgentHandles]
            : [...DEFAULT_CONVERSATION_ROUTING_PREFERENCES.extraAgentHandles],
        unreadCount: 0,
        createdAt: Date.now(),
        pendingRunIds: [],
        awaitingLeaseRunIds: [],
        pendingRunSubmittedAt: {},
        runtimePreference: deriveRuntimePreferenceFromMessages(initialMessages)
      };
      dispatch({ type: "CREATE", conversation, select: options?.select !== false });
      return conversation;
    },
    []
  );

  const selectConversation = useCallback((conversationId: string) => {
    const current = latestStateRef.current;
    if (current.activeId !== conversationId && current.conversations.some((entry) => entry.localId === conversationId)) {
      studioPerformance.beginConversation(current.projectKey, conversationId);
    }
    dispatch({ type: "SELECT", id: conversationId });
  }, []);

  const closeConversation = useCallback((conversationId: string) => {
    setConversationLifecycleStatus(conversationId, "hidden");
  }, [setConversationLifecycleStatus]);

  const setReviewDraft = useCallback((id: string, reviewDraft?: import("./agentReview").AgentReview) => {
    dispatch({ type: "SET_REVIEW_DRAFT", id, reviewDraft });
  }, []);

  const setNextDraft = useCallback((id: string, nextDraft?: string) => {
    dispatch({ type: "SET_NEXT_DRAFT", id, nextDraft });
  }, []);

  // A send can settle once its sender is in another space. The one they left
  // waits in projectStatesRef, and its chat gives up or takes back the words there.
  const updateLeftSpace = useCallback((id: string, ...actions: ConversationsAction[]): boolean => {
    const holdsChat = (space: ConversationsState) => space.conversations.some(chat => chat.localId === id);
    const left = holdsChat(latestStateRef.current) ? undefined : Object.values(projectStatesRef.current).find(holdsChat);
    if (!mounted.current) {
      const active = liveDraftReceiver;
      // The keyed account closed. Its reducer no longer runs, and its snapshot
      // can be stale. Only put back unsent words, never replay a clear or a row.
      const recovery = actions.find(action => action.type === "RECOVER_DRAFT");
      if (!currentUserId || !recovery) return true;
      const space = left ?? latestStateRef.current;
      const chat = space.conversations.find(c => c.localId === id);
      if (!chat || chat.lifecycleStatus === "deleted") return true;
      if (active?.userId === currentUserId && active.recover(space.projectKey, chat, recovery.recover)) return true;
      recoverSavedConversationDraft(currentUserId, space, chat, recovery.recover);
      return true;
    }
    if (!left) return false;
    const updated = projectStatesRef.current[left.projectKey] = actions.reduce(conversationsReducer, left);
    if (currentUserId) saveConversationDrafts(currentUserId, updated);
    return true;
  }, [currentUserId]);

  const setConversationDraft = useCallback((
    conversationId: string, draft: string, editorState: string | null = null, expected?: ExpectedDraft,
  ) => {
    const action = { type: "SET_DRAFT" as const, id: conversationId, draft, editorState, expected };
    // Only a send that settled names what it expects to find.
    if (!expected || !updateLeftSpace(conversationId, action)) dispatch(action);
  }, [updateLeftSpace]);

  const setConversationAssistantEnabled = useCallback((conversationId: string, enabled: boolean) => {
    const conversation =
      latestStateRef.current.conversations.find((entry) => entry.localId === conversationId) ?? null;
    const nextPreferences: ConversationRoutingPreferences = {
      assistantEnabled: enabled,
      extraAgentHandles: conversation?.extraAgentHandles ?? [],
    };
    dispatch({ type: "SET_ASSISTANT_ENABLED", id: conversationId, enabled });
    persistConversationRoutingPreferences(conversationId, nextPreferences);
  }, [persistConversationRoutingPreferences]);

  const addConversationAgentHandle = useCallback((conversationId: string, handle: string) => {
    const normalized = normalizeExtraAgentHandle(handle);
    if (!normalized) {
      return;
    }
    const conversation =
      latestStateRef.current.conversations.find((entry) => entry.localId === conversationId) ?? null;
    const nextHandles = normalizeConversationRoutingHandles([
      ...(conversation?.extraAgentHandles ?? []),
      normalized,
    ]);
    dispatch({ type: "ADD_AGENT_HANDLE", id: conversationId, handle: normalized });
    persistConversationRoutingPreferences(conversationId, {
      assistantEnabled: conversation?.assistantEnabled ?? DEFAULT_CONVERSATION_ROUTING_PREFERENCES.assistantEnabled,
      extraAgentHandles: nextHandles,
    });
  }, [persistConversationRoutingPreferences]);

  const removeConversationAgentHandle = useCallback((conversationId: string, handle: string) => {
    const normalized = normalizeExtraAgentHandle(handle);
    if (!normalized) {
      return;
    }
    const conversation =
      latestStateRef.current.conversations.find((entry) => entry.localId === conversationId) ?? null;
    const nextHandles = (conversation?.extraAgentHandles ?? []).filter((entry) => entry !== normalized);
    dispatch({ type: "REMOVE_AGENT_HANDLE", id: conversationId, handle: normalized });
    persistConversationRoutingPreferences(conversationId, {
      assistantEnabled: conversation?.assistantEnabled ?? DEFAULT_CONVERSATION_ROUTING_PREFERENCES.assistantEnabled,
      extraAgentHandles: nextHandles,
    });
  }, [persistConversationRoutingPreferences]);

  const appendMessages = useCallback((conversationId: string, messages: ChatMessage[]) => {
    dispatch({ type: "APPEND", id: conversationId, messages });
  }, []);

  const replaceMessages = useCallback((conversationId: string, messages: ChatMessage[]) => {
    dispatch({ type: "REPLACE", id: conversationId, messages });
  }, []);

  const recoverDraft = useCallback((id: string, recover: RecoveredDraft) => {
    const action = { type: "RECOVER_DRAFT" as const, id, recover };
    if (!updateLeftSpace(id, action)) dispatch(action);
  }, [updateLeftSpace]);

  const removeUnsentMessage = useCallback((conversationId: string, clientMessageId: string, recover?: RecoveredDraft) => {
    const remove = { type: "REMOVE_UNSENT_MESSAGE" as const, id: conversationId, clientMessageId };
    // The space can have been left before the message showed in it, so its words come back either way.
    if (updateLeftSpace(conversationId, remove, ...(recover ? [{ type: "RECOVER_DRAFT" as const, id: conversationId, recover }] : []))) return;
    dispatch({ ...remove, recover });
  }, [updateLeftSpace]);

  const updateMessage = useCallback(
    (conversationId: string, messageId: string, updater: (message: ChatMessage) => ChatMessage) => {
      dispatch({ type: "UPDATE_MESSAGE", conversationId, messageId, updater });
    },
    []
  );

  const setConversationControllerId = useCallback((conversationId: string, controllerId: string | null, unsent?: RecoveredDraft[]) => {
    // The space can have been left while the controller was making the chat.
    const action = { type: "SET_CONTROLLER" as const, id: conversationId, controllerId, unsent };
    if (!updateLeftSpace(conversationId, action)) dispatch(action);
  }, [updateLeftSpace]);

  const setConversationTitle = useCallback((conversationId: string, title: string) => {
    dispatch({ type: "SET_TITLE", id: conversationId, title });
  }, []);

  const setConversationGoal = useCallback(
    (conversationId: string, goal: ConversationGoal | null, expectedGoal?: ConversationGoal | null) => {
      // An optimistic command can restore only its own snapshot after a failed save.
      // Explicit commands own the controller write; this only projects local state.
      dispatch({ type: "SET_GOAL", id: conversationId, goal, expectedGoal });
    },
    [],
  );

  const markConversationRead = useCallback((conversationId: string) => {
    dispatch({ type: "MARK_READ", id: conversationId });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const activeConversation =
      state.activeId
        ? state.conversations.find((conversation) => conversation.localId === state.activeId) ?? null
        : null;
    window.__INSTAFY_CONVERSATIONS_DEBUG__ = {
      activeConversationLocalId: activeConversation?.localId ?? null,
      activeConversationControllerId: activeConversation?.controllerId ?? null,
      activeConversationAssistantEnabled: activeConversation?.assistantEnabled ?? null,
      activeConversationExtraAgentHandles: [...(activeConversation?.extraAgentHandles ?? [])],
      conversations: state.conversations.map((conversation) => ({
        localId: conversation.localId,
        controllerId: conversation.controllerId,
        title: conversation.title,
        parentConversationId: conversation.parentConversationId,
        threadKind: conversation.threadKind,
        ownerAgentHandle: conversation.ownerAgent?.handle ?? null,
        activeGoal: conversation.activeGoal ? { ...conversation.activeGoal } : null,
        assistantEnabled: conversation.assistantEnabled,
        extraAgentHandles: [...conversation.extraAgentHandles],
      })),
      createConversation: (options?: CreateConversationOptions) =>
        createConversation(options)?.localId ?? null,
      selectConversation,
      setConversationControllerId,
      setConversationGoal,
      markConversationRead,
    };
  }, [
    createConversation,
    markConversationRead,
    selectConversation,
    setConversationControllerId,
    setConversationGoal,
    state,
  ]);

  const linkRunToConversation = useCallback((runId: string, conversationId: string) => {
    dispatch({ type: "LINK_RUN", runId, conversationId });
  }, []);

  const beginConversationDispatch = useCallback((conversationId: string, token: string) => {
    dispatch({ type: "BEGIN_DISPATCH", conversationId, token, at: Date.now() });
  }, []);

  const endConversationDispatch = useCallback((conversationId: string, token: string) => {
    dispatch({ type: "END_DISPATCH", conversationId, token });
  }, []);

  const unlinkRunFromConversation = useCallback((runId: string) => {
    dispatch({ type: "UNLINK_RUN", runId });
  }, []);

  const resolveConversationForRun = useCallback(
    (runId: string, options?: { remove?: boolean }) => {
      const conversationId = state.runMap[runId] ?? null;
      if (conversationId && options?.remove) {
        dispatch({ type: "UNLINK_RUN", runId });
      }
      return conversationId;
    },
    [state.runMap]
  );

  const resolveConversationByController = useCallback(
    (controllerId: string | null | undefined) => {
      if (!controllerId) {
        return null;
      }
      return state.conversations.find((conversation) => conversation.controllerId === controllerId) ?? null;
    },
    [state.conversations]
  );

  const activeConversation = useMemo(() => {
    return state.conversations.find((conversation) => conversation.localId === state.activeId) ?? null;
  }, [state.activeId, state.conversations]);

  const value = useMemo<ConversationsContextValue>(
    () => ({
      projectKey: state.projectKey,
      remoteConversationHistoryResolved,
      remoteConversationHistoryError,
      retryRemoteConversationHistory,
      findConversation,
      conversations: state.conversations,
      activeConversationId: state.activeId,
      activeConversation,
      createConversation,
      selectConversation,
      closeConversation,
      setConversationLifecycleStatus,
      setConversationDraft,
      setReviewDraft,
      setNextDraft,
      setConversationAssistantEnabled,
      addConversationAgentHandle,
      removeConversationAgentHandle,
      appendMessages,
      replaceMessages,
      recoverDraft,
      removeUnsentMessage,
      updateMessage,
      setConversationControllerId,
      setConversationTitle,
      setConversationGoal,
      markConversationRead,
      linkRunToConversation,
      beginConversationDispatch,
      endConversationDispatch,
      unlinkRunFromConversation,
      resolveConversationForRun,
      resolveConversationByController
    }),
    [
      state.projectKey,
      remoteConversationHistoryResolved,
      remoteConversationHistoryError,
      retryRemoteConversationHistory,
      findConversation,
      state.conversations,
      state.activeId,
      activeConversation,
      createConversation,
      selectConversation,
      closeConversation,
      setConversationLifecycleStatus,
      setConversationDraft,
      setReviewDraft,
      setNextDraft,
      setConversationAssistantEnabled,
      addConversationAgentHandle,
      removeConversationAgentHandle,
      appendMessages,
      replaceMessages,
      recoverDraft,
      removeUnsentMessage,
      updateMessage,
      setConversationControllerId,
      setConversationTitle,
      setConversationGoal,
      markConversationRead,
      linkRunToConversation,
      beginConversationDispatch,
      endConversationDispatch,
      unlinkRunFromConversation,
      resolveConversationForRun,
      resolveConversationByController
    ]
  );

  return (
    <ConversationsContext.Provider value={value}>
      <ConversationMessageMetadataProvider conversations={state.conversations} activeConversationId={state.activeId}>
        {children}
      </ConversationMessageMetadataProvider>
    </ConversationsContext.Provider>
  );
};

export function useConversations(): ConversationsContextValue {
  const context = useContext(ConversationsContext);
  if (context === undefined) {
    throw new Error("useConversations must be used within a ConversationsProvider");
  }
  return context;
}
