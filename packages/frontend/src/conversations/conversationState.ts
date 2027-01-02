import type { ChatMessage } from "../screens/studio/types";
import { normalizeCustomAgentHandle } from "../assistants/localBuiltInAssistantCatalog";
import { isUuid, mergeAndSortMessages } from "./conversationMessageUtils";
import {
  DEFAULT_CONVERSATION_ROUTING_PREFERENCES,
  normalizeConversationRoutingHandles,
} from "./conversationRoutingMetadata";
import {
  countNewUnreadAssistantMessages,
  countNewUnreadConversationMessages,
} from "./unreadCount";
import {
  computePlanSignature,
  deriveRuntimePreferenceFromMessages,
  type ConversationOwnerAgent,
  type ConversationLifecycleStatus,
  type ConversationRuntimePreference,
  type ConversationVisibility,
} from "./conversationMetadata";
import {
  conversationGoalsEqual,
  shouldApplyConversationGoalSnapshot,
  type ConversationGoal,
} from "./conversationGoals";
import { isRecord } from "../utils/isRecord";

export interface ConversationState {
  localId: string;
  title: string;
  visibility: ConversationVisibility;
  lifecycleStatus: ConversationLifecycleStatus;
  controllerId: string | null;
  hasRemoteMessages?: boolean;
  /**
   * True for a chat made here from partial data (its ID in the page's address,
   * a message that arrived for a chat this tab had not loaded, or a restored
   * draft) until the controller's chat list confirms it. Until then its title
   * and history are unknown: the default title may hide a real one, so nothing
   * titles it automatically.
   */
  remoteSummaryPending?: boolean;
  /**
   * The controller chat this one was until the controller said it is gone or
   * not this person's to read. Until a reload asks the controller again, no
   * address still naming it may link this chat to it, and no guess may ever take
   * this chat for another of theirs: what they write here is meant for neither.
   */
  unavailableControllerId?: string;
  parentConversationId: string | null;
  threadKind: string | null;
  ownerAgent: ConversationOwnerAgent | null;
  activeGoal: ConversationGoal | null;
  originMessageId: string | null;
  delegatedByAgentId: string | null;
  /**
   * The tool that wrote this row (`metadata.source`, e.g. a site's or a
   * script's own work thread), or absent for a chat a person started. A tool's
   * row never opens a tab by itself and is listed under the Chats "Tool
   * threads" filter instead of among the person's chats.
   */
  toolSource?: string | null;
  /**
   * True for a chat someone else started (or Instafy did, for a suggestion),
   * as the controller says; absent for one this person started. New chat never
   * takes it over, however empty it is.
   */
  startedByOther?: boolean;
  messages: ChatMessage[];
  draft: string;
  /** A split assignment or a recovered send held outside the current draft. */
  nextDraft?: string;
  reviewDraft?: import("./agentReview").AgentReview;
  draftEditorState: string | null;
  assistantEnabled: boolean;
  extraAgentHandles: string[];
  unreadCount: number;
  createdAt: number;
  pendingRunIds: string[];
  awaitingLeaseRunIds: string[];
  pendingRunSubmittedAt: Record<string, number>;
  /**
   * This page's sends of the chat still on their way to the controller, by a
   * token of each send, with when it left. The typing row shows from the press
   * of Send instead of from the controller's answer, which can take seconds
   * (a stopped machine's start, then the send). Its run carries the row from
   * that answer on; a send that started none simply ends its mark.
   */
  dispatchingSince?: Record<string, number>;
  runtimePreference: ConversationRuntimePreference | null;
}

export interface ConversationsState {
  projectKey: string;
  conversations: ConversationState[];
  activeId: string | null;
  sequence: number;
  runMap: Record<string, string>;
}

export interface CreateConversationOptions {
  /** Identity of a controller conversation created before opening its composer. */
  localId?: string;
  controllerId?: string;
  title?: string;
  messages?: ChatMessage[];
  visibility?: ConversationVisibility;
  parentConversationId?: string | null;
  threadKind?: string | null;
  ownerAgent?: ConversationOwnerAgent | null;
  activeGoal?: ConversationGoal | null;
  originMessageId?: string | null;
  delegatedByAgentId?: string | null;
  assistantEnabled?: boolean;
  extraAgentHandles?: string[];
  select?: boolean;
}

interface CreateConversationAction {
  type: "CREATE";
  conversation: ConversationState;
  select: boolean;
}

export type RecoveredDraft = Pick<ConversationState, "draft" | "draftEditorState">;
/** What a chat's box must still hold to be changed: these words, or this very draft with its editor state. */
export type ExpectedDraft = Pick<RecoveredDraft, "draft"> & Partial<RecoveredDraft>;

// Use the latest draft in the original chat, even if its editor was unmounted.
// Never slip a failed question into the next message someone sends.
function recoverDraft(chat: ConversationState, recover: RecoveredDraft): ConversationState {
  if (!chat.draft.trim()) return { ...chat, ...recover };
  if (recover.draft.trim() === chat.draft.trim()) return chat;
  return { ...chat, nextDraft: [recover.draft, chat.nextDraft].filter(Boolean).join("\n\n") };
}

export type ConversationsAction =
  | CreateConversationAction
  | { type: "SELECT"; id: string }
  | { type: "CLOSE"; id: string }
  | { type: "SET_LIFECYCLE"; id: string; status: ConversationLifecycleStatus }
  | { type: "RETIRE_INTERNAL"; id: string }
  | { type: "SET_DRAFT"; id: string; draft: string; editorState: string | null; expected?: ExpectedDraft }
  | { type: "SET_REVIEW_DRAFT"; id: string; reviewDraft?: ConversationState["reviewDraft"] }
  | { type: "SET_NEXT_DRAFT"; id: string; nextDraft: string | undefined }
  | { type: "SET_ASSISTANT_ENABLED"; id: string; enabled: boolean }
  | {
      type: "SET_ROUTING_PREFERENCES";
      id: string;
      assistantEnabled: boolean;
      extraAgentHandles: string[];
    }
  | { type: "ADD_AGENT_HANDLE"; id: string; handle: string }
  | { type: "REMOVE_AGENT_HANDLE"; id: string; handle: string }
  | { type: "APPEND"; id: string; messages: ChatMessage[] }
  | { type: "REPLACE"; id: string; messages: ChatMessage[] }
  | { type: "RECOVER_DRAFT"; id: string; recover: RecoveredDraft }
  | { type: "REMOVE_UNSENT_MESSAGE"; id: string; clientMessageId: string; recover?: RecoveredDraft }
  | {
      type: "UPDATE_MESSAGE";
      conversationId: string;
      messageId: string;
      updater: (message: ChatMessage) => ChatMessage;
    }
  /** `unsent`: for a chat that is lost (null), the words it never got (unsentWords.ts). */
  | { type: "SET_CONTROLLER"; id: string; controllerId: string | null; unsent?: RecoveredDraft[] }
  | { type: "SET_REMOTE_HISTORY"; id: string; hasMessages: boolean }
  | { type: "SET_REMOTE_SUMMARY_PENDING"; id: string; pending: boolean }
  | { type: "SET_TITLE"; id: string; title: string }
  | { type: "SET_GOAL"; id: string; goal: ConversationGoal | null; expectedGoal?: ConversationGoal | null }
  | { type: "SET_VISIBILITY"; id: string; visibility: ConversationVisibility }
  | { type: "SET_TOOL_SOURCE"; id: string; toolSource: string | null }
  | { type: "SET_STARTED_BY_OTHER"; id: string; startedByOther: boolean }
  | {
      type: "SET_THREAD_META";
      id: string;
      parentConversationId: string | null;
      threadKind: string | null;
      ownerAgent: ConversationOwnerAgent | null;
      originMessageId: string | null;
      delegatedByAgentId: string | null;
    }
  | { type: "MARK_READ"; id: string }
  | { type: "LINK_RUN"; runId: string; conversationId: string }
  | { type: "UNLINK_RUN"; runId: string }
  | { type: "LEASE_CONFIRMED"; conversationId: string; runId: string }
  | { type: "BEGIN_DISPATCH"; conversationId: string; token: string; at: number }
  | { type: "END_DISPATCH"; conversationId: string; token: string }
  | {
      type: "APPLY_REMOTE_MESSAGE";
      conversationId: string;
      message: ChatMessage;
      currentUserId: string | null;
    }
  | { type: "LOAD_STATE"; state: ConversationsState };

export const makeConversationId = () =>
  `conv-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function resolveInitialConversationParamsFromQuery(requireProjectId?: string | null): {
  localId: string | null;
  controllerId: string | null;
} {
  if (typeof window === "undefined") {
    return { localId: null, controllerId: null };
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const required = requireProjectId && isUuid(requireProjectId) ? requireProjectId : null;
    if (required) {
      const projectParam = params.get("projectId");
      if (!projectParam || projectParam.trim() !== required) {
        return { localId: null, controllerId: null };
      }
    }
    const conversationId = params.get("conversationId");
    const controllerId = params.get("conversationControllerId");
    const localId =
      conversationId && conversationId.trim().length > 0
        ? conversationId.trim()
        : null;
    const controller =
      controllerId && controllerId.trim().length > 0 ? controllerId.trim() : null;
    return {
      localId,
      controllerId: isUuid(controller) ? controller : null,
    };
  } catch {
    return { localId: null, controllerId: null };
  }
}

/**
 * What a chat is called until its first prompt names it. Every untitled chat
 * has this one name, never a number: a number taken from a chat's place in the
 * list changed whenever the list did, so a chat could not be found again by it.
 */
export const NEW_CHAT_TITLE = "New chat";

export function createInitialConversation(prefilled?: {
  localId?: string | null;
  controllerId?: string | null;
}): ConversationState {
  return {
    localId:
      prefilled?.localId && prefilled.localId.length > 0
        ? prefilled.localId
        : makeConversationId(),
    title: NEW_CHAT_TITLE,
    visibility: "public",
    lifecycleStatus: "active",
    controllerId: prefilled?.controllerId ?? null,
    hasRemoteMessages: false,
    parentConversationId: null,
    threadKind: null,
    ownerAgent: null,
    activeGoal: null,
    originMessageId: null,
    delegatedByAgentId: null,
    messages: [],
    draft: "",
    draftEditorState: null,
    assistantEnabled: DEFAULT_CONVERSATION_ROUTING_PREFERENCES.assistantEnabled,
    extraAgentHandles: [
      ...DEFAULT_CONVERSATION_ROUTING_PREFERENCES.extraAgentHandles,
    ],
    unreadCount: 0,
    createdAt: Date.now(),
    pendingRunIds: [],
    awaitingLeaseRunIds: [],
    pendingRunSubmittedAt: {},
    runtimePreference: null,
  };
}

export function createInitialState(projectKey = "default"): ConversationsState {
  const params = resolveInitialConversationParamsFromQuery(projectKey);
  const conversation: ConversationState = {
    // A controller-only link needs a stable tab id for the next bare launch.
    ...createInitialConversation({ ...params, localId: params.localId ?? params.controllerId }),
    ...(params.controllerId ? { remoteSummaryPending: true } : {}),
  };
  return {
    projectKey,
    conversations: [conversation],
    activeId: conversation.localId,
    sequence: 2,
    runMap: {},
  };
}

/**
 * A chat whose controller chat is gone, or no longer this person's to read,
 * becomes a new one in its place: nothing of the other chat stays in it, while
 * what the person was writing does, with what they chose for that message (that
 * its turn may only read, say) and whom it was meant to be shown to. So do the
 * words the other chat never got (`unsent`), in the box or beside what is there.
 */
function withoutControllerConversation(
  state: ConversationsState, localId: string, unsent: readonly RecoveredDraft[] = [],
): ConversationsState {
  if (!state.conversations.some((conversation) => conversation.localId === localId && conversation.controllerId)) {
    return state;
  }
  return {
    ...state,
    conversations: state.conversations.map((conversation) => {
      if (conversation.localId !== localId || !conversation.controllerId) return conversation;
      const inItsPlace: ConversationState = {
        ...createInitialConversation({ localId }),
        unavailableControllerId: conversation.controllerId,
        visibility: conversation.visibility,
        draft: conversation.draft,
        draftEditorState: conversation.draftEditorState,
        reviewDraft: conversation.reviewDraft,
        nextDraft: conversation.nextDraft,
        assistantEnabled: conversation.assistantEnabled,
        extraAgentHandles: conversation.extraAgentHandles,
      };
      // A message with an image stays in the box until the server has it.
      const words = unsent.filter(({ draft }) => draft.trim() !== conversation.draft.trim());
      if (!words.length) return inItsPlace;
      return recoverDraft(inItsPlace, words.length === 1 ? words[0]!
        : { draft: words.map(({ draft }) => draft).join("\n\n"), draftEditorState: null });
    }),
    runMap: Object.fromEntries(Object.entries(state.runMap).filter(([, id]) => id !== localId)),
  };
}

export function isEmptyConversationPlaceholder(
  conversation: ConversationState,
): boolean {
  if (conversation.controllerId) {
    return false;
  }
  if (conversation.messages.length > 0) {
    return false;
  }
  if (conversation.draft.trim().length > 0 || conversation.nextDraft) {
    return false;
  }
  if (conversation.pendingRunIds.length > 0) {
    return false;
  }
  if (conversation.awaitingLeaseRunIds.length > 0) {
    return false;
  }
  return true;
}

export function isAttachableConversation(
  conversation: ConversationState,
): boolean {
  if (conversation.controllerId) {
    return false;
  }
  if (conversation.messages.length > 0) {
    return false;
  }
  if (conversation.pendingRunIds.length > 0) {
    return false;
  }
  if (conversation.awaitingLeaseRunIds.length > 0) {
    return false;
  }
  return true;
}

export function extractLastUserMessageContent(
  conversation: ConversationState,
): string | null {
  for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (message.role === "user") {
      const content = message.content.trim();
      return content.length > 0 ? content : null;
    }
  }
  return null;
}

function normalizePendingRunSubmittedAt(
  pendingRunIds: string[],
  raw: unknown,
): Record<string, number> {
  const fallbackAt = Date.now();
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const normalized: Record<string, number> = {};
  pendingRunIds.forEach((runId) => {
    const value = record?.[runId];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      normalized[runId] = value;
      return;
    }
    normalized[runId] = fallbackAt;
  });
  return normalized;
}

function firstText(values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function resolveAppendClientMessageId(message: ChatMessage): string | null {
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  const promptMetadata =
    metadata && isRecord(metadata.promptMetadata)
      ? metadata.promptMetadata
      : metadata && isRecord(metadata.prompt_metadata)
        ? metadata.prompt_metadata
        : metadata;
  return firstText([
    metadata?.clientMessageId,
    metadata?.client_message_id,
    promptMetadata?.clientMessageId,
    promptMetadata?.client_message_id,
  ]);
}

function appendUniqueConversationMessages(
  existingMessages: ChatMessage[],
  incomingMessages: ChatMessage[],
): ChatMessage[] {
  if (incomingMessages.length === 0) {
    return existingMessages;
  }
  const nextMessages = [...existingMessages];
  const seenIds = new Set(nextMessages.map((message) => message.id));
  const seenClientMessageIds = new Set(
    nextMessages
      .map(resolveAppendClientMessageId)
      .filter((entry): entry is string => Boolean(entry)),
  );

  incomingMessages.forEach((message) => {
    if (seenIds.has(message.id)) {
      return;
    }
    const clientMessageId = resolveAppendClientMessageId(message);
    if (clientMessageId && seenClientMessageIds.has(clientMessageId)) {
      return;
    }
    nextMessages.push(message);
    seenIds.add(message.id);
    if (clientMessageId) {
      seenClientMessageIds.add(clientMessageId);
    }
  });
  return nextMessages;
}

export function cloneConversationState(
  conversation: ConversationState,
): ConversationState {
  const pendingRunSubmittedAt = normalizePendingRunSubmittedAt(
    conversation.pendingRunIds,
    conversation.pendingRunSubmittedAt,
  );
  return {
    ...conversation,
    messages: [...conversation.messages],
    pendingRunIds: [...conversation.pendingRunIds],
    awaitingLeaseRunIds: [...conversation.awaitingLeaseRunIds],
    pendingRunSubmittedAt,
    extraAgentHandles: [...conversation.extraAgentHandles],
    ownerAgent: conversation.ownerAgent ? { ...conversation.ownerAgent } : null,
    activeGoal: conversation.activeGoal ? { ...conversation.activeGoal } : null,
    originMessageId: conversation.originMessageId ?? null,
    delegatedByAgentId: conversation.delegatedByAgentId ?? null,
    runtimePreference: conversation.runtimePreference
      ? { ...conversation.runtimePreference }
      : null,
  };
}

export function cloneConversationsState(
  state: ConversationsState,
): ConversationsState {
  return {
    projectKey: state.projectKey,
    conversations: state.conversations.map(cloneConversationState),
    activeId: state.activeId,
    sequence: state.sequence,
    runMap: { ...state.runMap },
  };
}

function normalizeExtraAgentHandle(raw: string): string | null {
  return normalizeCustomAgentHandle(raw);
}

export function conversationsReducer(
  state: ConversationsState,
  action: ConversationsAction,
): ConversationsState {
  switch (action.type) {
    case "LOAD_STATE": {
      return cloneConversationsState(action.state);
    }
    case "CREATE": {
      const added = action.conversation;
      const shouldSelect = action.select || state.activeId === null;
      // The page hears of a chat it asked for twice, in the answer and in the
      // live event, and either can come first. What the chat has by then stays.
      const here = state.conversations.find((conversation) =>
        conversation.localId === added.localId && conversation.controllerId === added.controllerId);
      const conversations = here
        ? state.conversations.map((conversation) => conversation === here ? {
            ...here,
            title: here.title === NEW_CHAT_TITLE ? added.title : here.title,
            messages: mergeAndSortMessages([...here.messages, ...added.messages]),
            unreadCount: shouldSelect ? 0 : here.unreadCount,
          } : conversation)
        : [...state.conversations, added];
      return {
        projectKey: state.projectKey,
        conversations,
        activeId: shouldSelect ? added.localId : state.activeId,
        sequence: Math.max(state.sequence, conversations.length + 1),
        runMap: state.runMap,
      };
    }
    case "SELECT": {
      if (
        !state.conversations.some(
          (conversation) => conversation.localId === action.id,
        )
      ) {
        return state;
      }
      return {
        ...state,
        activeId: action.id,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, unreadCount: 0 }
            : conversation,
        ),
      };
    }
    case "CLOSE": {
      if (state.conversations.length <= 1) {
        return state;
      }
      const conversations = state.conversations.filter(
        (conversation) => conversation.localId !== action.id,
      );
      const runEntries = Object.entries(state.runMap).filter(
        ([, conversationId]) => conversationId !== action.id,
      );
      const runMap = Object.fromEntries(runEntries);
      let activeId = state.activeId;
      if (activeId === action.id) {
        const fallback =
          conversations[conversations.length - 1] ?? conversations[0] ?? null;
        activeId = fallback ? fallback.localId : null;
      }
      return {
        projectKey: state.projectKey,
        conversations,
        activeId,
        sequence: state.sequence,
        runMap,
      };
    }
    case "SET_LIFECYCLE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, lifecycleStatus: action.status }
            : conversation,
        ),
      };
    }
    case "RETIRE_INTERNAL": {
      // Preserve history and an explicitly opened audit tab, but never treat
      // a controller-internal conversation as normal unread/pending work.
      return {
        ...state,
        conversations: state.conversations.map((conversation) => conversation.localId === action.id
          ? { ...conversation, lifecycleStatus: "hidden", unreadCount: 0,
            pendingRunIds: [], awaitingLeaseRunIds: [], pendingRunSubmittedAt: {} }
          : conversation),
        runMap: Object.fromEntries(Object.entries(state.runMap).filter(([, id]) => id !== action.id)),
      };
    }
    case "SET_REVIEW_DRAFT":
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id ? { ...conversation, reviewDraft: action.reviewDraft } : conversation),
      };
    case "SET_NEXT_DRAFT":
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id ? { ...conversation, nextDraft: action.nextDraft } : conversation),
      };
    case "SET_DRAFT": {
      // A slow image send can finish after an edit or a tab switch.
      if (action.expected) {
        const chat = state.conversations.find(entry => entry.localId === action.id);
        const { draft, draftEditorState } = action.expected;
        const holdsIt = draftEditorState === undefined
          ? chat?.draft.trim() === draft.trim()
          : chat?.draft === draft && chat.draftEditorState === draftEditorState;
        if (!holdsIt) {
          return state;
        }
      }
      const trimmed = action.draft.trim();
      const draftEditorState = trimmed ? action.editorState : null;
      let conversations = state.conversations;
      for (let i = 0; i < conversations.length; i++) {
        const chat = conversations[i];
        if (chat.localId !== action.id) continue;
        const reviewDraft = trimmed ? chat.reviewDraft : undefined;
        if (chat.draft === action.draft && chat.draftEditorState === draftEditorState && chat.reviewDraft === reviewDraft) continue;
        if (conversations === state.conversations) conversations = conversations.slice();
        conversations[i] = { ...chat, draft: action.draft, draftEditorState, reviewDraft };
      }
      return conversations === state.conversations ? state : { ...state, conversations };
    }
    case "SET_ASSISTANT_ENABLED": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, assistantEnabled: action.enabled }
            : conversation,
        ),
      };
    }
    case "SET_ROUTING_PREFERENCES": {
      const nextHandles = normalizeConversationRoutingHandles(
        action.extraAgentHandles,
      );
      return {
        ...state,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.id) {
            return conversation;
          }
          const sameEnabled =
            conversation.assistantEnabled === action.assistantEnabled;
          const sameHandles =
            conversation.extraAgentHandles.length === nextHandles.length &&
            conversation.extraAgentHandles.every(
              (handle, index) => handle === nextHandles[index],
            );
          if (sameEnabled && sameHandles) {
            return conversation;
          }
          return {
            ...conversation,
            assistantEnabled: action.assistantEnabled,
            extraAgentHandles: nextHandles,
          };
        }),
      };
    }
    case "ADD_AGENT_HANDLE": {
      const normalized = normalizeExtraAgentHandle(action.handle);
      if (!normalized) {
        return state;
      }
      let changed = false;
      const conversations = state.conversations.map((conversation) => {
        if (conversation.localId !== action.id) {
          return conversation;
        }
        if (conversation.extraAgentHandles.includes(normalized)) {
          return conversation;
        }
        changed = true;
        return {
          ...conversation,
          extraAgentHandles: [...conversation.extraAgentHandles, normalized],
        };
      });
      return changed ? { ...state, conversations } : state;
    }
    case "REMOVE_AGENT_HANDLE": {
      const normalized = normalizeExtraAgentHandle(action.handle);
      if (!normalized) {
        return state;
      }
      let changed = false;
      const conversations = state.conversations.map((conversation) => {
        if (conversation.localId !== action.id) {
          return conversation;
        }
        if (!conversation.extraAgentHandles.includes(normalized)) {
          return conversation;
        }
        changed = true;
        return {
          ...conversation,
          extraAgentHandles: conversation.extraAgentHandles.filter(
            (handle) => handle !== normalized,
          ),
        };
      });
      return changed ? { ...state, conversations } : state;
    }
    case "APPEND": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.id) {
            return conversation;
          }
          const nextMessages = appendUniqueConversationMessages(
            conversation.messages,
            action.messages,
          );
          const runtimePreference =
            deriveRuntimePreferenceFromMessages(nextMessages);
          const unreadIncrement =
            conversation.localId === state.activeId
              ? 0
              : countNewUnreadAssistantMessages(
                  conversation.messages,
                  nextMessages,
                );
          return {
            ...conversation,
            messages: nextMessages,
            unreadCount:
              conversation.localId === state.activeId
                ? 0
                : conversation.unreadCount + unreadIncrement,
            runtimePreference,
          };
        }),
      };
    }
    case "REPLACE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? {
                ...conversation,
                messages: action.messages,
                unreadCount:
                  conversation.localId === state.activeId
                    ? 0
                    : conversation.unreadCount +
                      countNewUnreadAssistantMessages(
                        conversation.messages,
                        action.messages,
                      ),
                runtimePreference:
                  deriveRuntimePreferenceFromMessages(action.messages),
              }
            : conversation,
        ),
      };
    }
    case "RECOVER_DRAFT":
      return {
        ...state,
        conversations: state.conversations.map((chat) =>
          chat.localId === action.id ? recoverDraft(chat, action.recover) : chat),
      };
    case "REMOVE_UNSENT_MESSAGE": {
      // Remove only the optimistic copy. A late server row may already
      // have replaced it while we checked an uncertain response.
      let removed = false;
      const conversations = state.conversations.map((conversation) => {
        if (conversation.localId !== action.id) {
          return conversation;
        }
        const nextMessages = conversation.messages.filter(
          (message) =>
            message.role !== "user" || isUuid(message.id) || resolveAppendClientMessageId(message) !== action.clientMessageId,
        );
        if (nextMessages.length === conversation.messages.length) {
          return conversation;
        }
        removed = true;
        const next = {
          ...conversation,
          messages: nextMessages,
          runtimePreference: deriveRuntimePreferenceFromMessages(nextMessages),
        };
        return action.recover ? recoverDraft(next, action.recover) : next;
      });
      return removed ? { ...state, conversations } : state;
    }
    case "UPDATE_MESSAGE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.conversationId) {
            return conversation;
          }
          const nextMessages = conversation.messages.map((message) =>
            message.id === action.messageId ? action.updater(message) : message,
          );
          return {
            ...conversation,
            messages: nextMessages,
            runtimePreference: deriveRuntimePreferenceFromMessages(nextMessages),
          };
        }),
      };
    }
    case "SET_CONTROLLER": {
      if (action.controllerId === null) {
        return withoutControllerConversation(state, action.id, action.unsent);
      }
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, controllerId: action.controllerId, unavailableControllerId: undefined }
            : conversation,
        ),
      };
    }
    case "SET_REMOTE_HISTORY": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, hasRemoteMessages: action.hasMessages }
            : conversation,
        ),
      };
    }
    case "SET_STARTED_BY_OTHER": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, startedByOther: action.startedByOther }
            : conversation,
        ),
      };
    }
    case "SET_REMOTE_SUMMARY_PENDING": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, remoteSummaryPending: action.pending }
            : conversation,
        ),
      };
    }
    case "SET_TITLE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, title: action.title }
            : conversation,
        ),
      };
    }
    case "SET_GOAL": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? (action.expectedGoal !== undefined
                ? conversationGoalsEqual(conversation.activeGoal, action.expectedGoal)
                : shouldApplyConversationGoalSnapshot(conversation.activeGoal, action.goal))
              ? { ...conversation, activeGoal: action.goal ? { ...action.goal } : null }
              : conversation
            : conversation,
        ),
      };
    }
    case "SET_VISIBILITY": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, visibility: action.visibility }
            : conversation,
        ),
      };
    }
    case "SET_TOOL_SOURCE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, toolSource: action.toolSource }
            : conversation,
        ),
      };
    }
    case "SET_THREAD_META": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? {
                ...conversation,
                parentConversationId: action.parentConversationId,
                threadKind: action.threadKind,
                ownerAgent: action.ownerAgent ? { ...action.ownerAgent } : null,
                originMessageId: action.originMessageId,
                delegatedByAgentId: action.delegatedByAgentId,
              }
            : conversation,
        ),
      };
    }
    case "MARK_READ": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.id
            ? { ...conversation, unreadCount: 0 }
            : conversation,
        ),
      };
    }
    case "LINK_RUN": {
      const existingConversationId = state.runMap[action.runId];
      const runMap =
        existingConversationId === action.conversationId
          ? state.runMap
          : {
              ...state.runMap,
              [action.runId]: action.conversationId,
            };
      return {
        ...state,
        runMap,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.conversationId) {
            return conversation;
          }
          const alreadyPending = conversation.pendingRunIds.includes(
            action.runId,
          );
          const alreadyAwaitingLease = conversation.awaitingLeaseRunIds.includes(
            action.runId,
          );
          const submittedAt =
            conversation.pendingRunSubmittedAt[action.runId] ?? Date.now();
          if (
            alreadyPending &&
            alreadyAwaitingLease &&
            conversation.pendingRunSubmittedAt[action.runId] === submittedAt
          ) {
            return conversation;
          }
          return {
            ...conversation,
            pendingRunIds: alreadyPending
              ? conversation.pendingRunIds
              : [...conversation.pendingRunIds, action.runId],
            awaitingLeaseRunIds: alreadyAwaitingLease
              ? conversation.awaitingLeaseRunIds
              : [...conversation.awaitingLeaseRunIds, action.runId],
            pendingRunSubmittedAt: {
              ...conversation.pendingRunSubmittedAt,
              [action.runId]: submittedAt,
            },
          };
        }),
      };
    }
    case "UNLINK_RUN": {
      const mappedConversationId = state.runMap[action.runId] ?? null;
      const rest =
        action.runId in state.runMap
          ? (() => {
              const next = { ...state.runMap };
              delete next[action.runId];
              return next;
            })()
          : state.runMap;
      let changed = action.runId in state.runMap;
      const nextConversations = state.conversations.map((conversation) => {
        const shouldProcess = mappedConversationId
          ? conversation.localId === mappedConversationId
          : conversation.pendingRunIds.includes(action.runId) ||
            conversation.awaitingLeaseRunIds.includes(action.runId);
        if (!shouldProcess) {
          return conversation;
        }
        const nextPendingRunIds = conversation.pendingRunIds.filter(
          (runId) => runId !== action.runId,
        );
        const nextAwaitingLeaseRunIds =
          conversation.awaitingLeaseRunIds.filter(
            (runId) => runId !== action.runId,
          );
        const hadSubmittedAt = action.runId in conversation.pendingRunSubmittedAt;
        const nextPendingRunSubmittedAt = { ...conversation.pendingRunSubmittedAt };
        delete nextPendingRunSubmittedAt[action.runId];
        if (
          nextPendingRunIds.length === conversation.pendingRunIds.length &&
          nextAwaitingLeaseRunIds.length ===
            conversation.awaitingLeaseRunIds.length &&
          !hadSubmittedAt
        ) {
          return conversation;
        }
        changed = true;
        return {
          ...conversation,
          pendingRunIds: nextPendingRunIds,
          awaitingLeaseRunIds: nextAwaitingLeaseRunIds,
          pendingRunSubmittedAt: nextPendingRunSubmittedAt,
        };
      });
      if (!changed) {
        return state;
      }
      return {
        ...state,
        runMap: rest,
        conversations: nextConversations,
      };
    }
    case "LEASE_CONFIRMED": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.conversationId) {
            return conversation;
          }
          const nextPendingRunSubmittedAt = {
            ...conversation.pendingRunSubmittedAt,
          };
          delete nextPendingRunSubmittedAt[action.runId];
          return {
            ...conversation,
            awaitingLeaseRunIds: conversation.awaitingLeaseRunIds.filter(
              (runId) => runId !== action.runId,
            ),
            pendingRunSubmittedAt: nextPendingRunSubmittedAt,
          };
        }),
      };
    }
    case "BEGIN_DISPATCH": {
      if (!state.conversations.some((conversation) => conversation.localId === action.conversationId)) {
        return state;
      }
      return {
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.localId === action.conversationId
            ? {
                ...conversation,
                dispatchingSince: { ...(conversation.dispatchingSince ?? {}), [action.token]: action.at },
              }
            : conversation,
        ),
      };
    }
    case "END_DISPATCH": {
      let changed = false;
      const conversations = state.conversations.map((conversation) => {
        if (
          conversation.localId !== action.conversationId ||
          !conversation.dispatchingSince ||
          !(action.token in conversation.dispatchingSince)
        ) {
          return conversation;
        }
        changed = true;
        const dispatchingSince = { ...conversation.dispatchingSince };
        delete dispatchingSince[action.token];
        return { ...conversation, dispatchingSince };
      });
      return changed ? { ...state, conversations } : state;
    }
    case "APPLY_REMOTE_MESSAGE": {
      return {
        ...state,
        conversations: state.conversations.map((conversation) => {
          if (conversation.localId !== action.conversationId) {
            return conversation;
          }
          const existingIndex = conversation.messages.findIndex(
            (message) => message.id === action.message.id,
          );
          let nextMessages: ChatMessage[];
          if (existingIndex >= 0) {
            const mergedRemote = mergeAndSortMessages([
              conversation.messages[existingIndex],
              action.message,
            ])[0];
            nextMessages = conversation.messages.map((message, index) =>
              index === existingIndex ? mergedRemote ?? action.message : message,
            );
          } else {
            const remoteClientId = resolveAppendClientMessageId(action.message);
            const filtered = conversation.messages.filter(
              (message) =>
                !(
                  message.role === action.message.role &&
                  message.content === action.message.content &&
                  !isUuid(message.id) &&
                  (message.role !== "user" || !resolveAppendClientMessageId(message) ||
                    resolveAppendClientMessageId(message) === remoteClientId)
                ),
            );
            const newPlanSignature = computePlanSignature(action.message);
            if (
              newPlanSignature &&
              filtered.some(
                (existing) => computePlanSignature(existing) === newPlanSignature,
              )
            ) {
              return conversation;
            }
            nextMessages = mergeAndSortMessages([...filtered, action.message]);
          }
          const unreadIncrement =
            conversation.localId === state.activeId || existingIndex >= 0
              ? 0
              : countNewUnreadConversationMessages(
                  conversation.messages,
                  nextMessages,
                  action.currentUserId,
                );
          return {
            ...conversation,
            messages: nextMessages,
            unreadCount: conversation.localId === state.activeId
              ? 0
              : conversation.unreadCount + unreadIncrement,
            runtimePreference: deriveRuntimePreferenceFromMessages(nextMessages),
          };
        }),
      };
    }
    default:
      return state;
  }
}
