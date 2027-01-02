import { Capacitor } from "@capacitor/core";
import { isDesktopShell } from "../lib/desktopShell";
import {
  conversationsReducer, createInitialConversation, type ConversationState, type ConversationsState, type RecoveredDraft,
} from "./conversationState";
import { readAgentReview } from "./agentReview";
import { isUuid } from "./conversationMessageUtils";

const keyFor = (userId: string, projectId: string) =>
  `instafy:conversation-drafts:${JSON.stringify([userId, projectId])}`;
// A browser tab owns its draft. The installed apps need it after a full quit.
const draftStorage = () => isDesktopShell() || Capacitor.isNativePlatform() ? localStorage : sessionStorage;
const MAX_DRAFTS = 50;
const MAX_STORED_LENGTH = 1_000_000;

// Most reducer changes affect one chat's messages or run state. Check only
// the fields saved below before touching synchronous storage or encoding text.
function sameDraft(a: ConversationState, b: ConversationState) {
  return a === b || (!a.draft && !b.draft && !a.nextDraft && !b.nextDraft) ||
    (a.draft === b.draft && a.draftEditorState === b.draftEditorState && a.nextDraft === b.nextDraft &&
      a.reviewDraft === b.reviewDraft && a.localId === b.localId && a.controllerId === b.controllerId &&
      a.unavailableControllerId === b.unavailableControllerId && a.title === b.title &&
      a.visibility === b.visibility && a.createdAt === b.createdAt && a.lifecycleStatus === b.lifecycleStatus);
}

/** Only unsent text/editor state and the identity needed to reopen its composer.
 * History, files, runtime authority and attachments are never stored here. */
export function saveConversationDrafts(
  userId: string, state: ConversationsState, options?: { recovering?: boolean; previous?: ConversationsState | null },
): boolean {
  const previous = options?.previous;
  if (previous && state.projectKey === previous.projectKey && state.sequence === previous.sequence &&
      state.conversations.length === previous.conversations.length &&
      state.conversations.every((chat, i) => sameDraft(chat, previous.conversations[i]))) return true;
  try {
    const key = keyFor(userId, state.projectKey);
    const storage = draftStorage();
    const drafts = state.conversations.filter(c => (c.draft.trim() || c.nextDraft) && c.lifecycleStatus !== "deleted").slice(-MAX_DRAFTS).map(c => ({
      localId: c.localId, controllerId: c.controllerId,
      unavailableControllerId: c.unavailableControllerId, title: c.title,
      visibility: c.visibility, draft: c.draft, draftEditorState: c.draftEditorState,
      nextDraft: c.nextDraft, reviewDraft: readAgentReview(c.reviewDraft),
      createdAt: c.createdAt, lifecycleStatus: c.lifecycleStatus,
    }));
    const serialized = drafts.length ? JSON.stringify({ drafts, sequence: state.sequence }) : null;
    if (options?.recovering && (!serialized || serialized.length > MAX_STORED_LENGTH)) return false;
    if (serialized && serialized.length <= MAX_STORED_LENGTH) {
      if (storage.getItem(key) !== serialized) storage.setItem(key, serialized);
    } else if (storage.getItem(key)) storage.removeItem(key);
    if (storage !== sessionStorage && sessionStorage.getItem(key)) sessionStorage.removeItem(key);
    return true;
  } catch { return false; } // Let the next commit retry if storage was unavailable.
}

/** Only the chat identity comes from a signed-out sender. A newer draft might
 * have been saved since then, so merge against the current account snapshot. */
export function recoverSavedConversationDraft(
  userId: string, space: ConversationsState, original: ConversationState, recover: RecoveredDraft,
): void {
  if (original.lifecycleStatus === "deleted" || !recover.draft.trim()) return;
  const saved = readConversationDrafts(userId, { ...space, conversations: [] });
  if (!saved) return;
  let chat = saved.conversations.find(c => c.localId === original.localId ||
    (original.controllerId && c.controllerId === original.controllerId));
  if (chat?.controllerId && original.controllerId && chat.controllerId !== original.controllerId) return;
  if (!chat) {
    if (saved.conversations.length >= MAX_DRAFTS) return;
    chat = { ...original, draft: "", draftEditorState: null, nextDraft: undefined, reviewDraft: undefined };
    saved.conversations.push(chat);
  }
  const updated = conversationsReducer(saved, { type: "RECOVER_DRAFT", id: chat.localId, recover });
  saveConversationDrafts(userId, updated, { recovering: true });
}

export function restoreConversationDrafts(userId: string, state: ConversationsState): ConversationsState {
  return readConversationDrafts(userId, state) ?? state;
}

// An unreadable snapshot is not an empty one. A late send must leave it alone.
function readConversationDrafts(userId: string, state: ConversationsState): ConversationsState | null {
  try {
    const key = keyFor(userId, state.projectKey);
    const storage = draftStorage();
    // An app updating in place may still have the draft in this session.
    const serialized = storage.getItem(key) ?? (storage === sessionStorage ? null : sessionStorage.getItem(key));
    if (serialized === null) return state;
    if (serialized.length > MAX_STORED_LENGTH) return null;
    const saved = JSON.parse(serialized);
    if (!Array.isArray(saved?.drafts)) return null;
    const conversations = [...state.conversations];
    for (const entry of saved.drafts.slice(-MAX_DRAFTS)) {
      if (!entry || typeof entry.localId !== "string" || !entry.localId ||
          typeof entry.draft !== "string") continue;
      const nextDraft = typeof entry.nextDraft === "string" && entry.nextDraft.trim() ? entry.nextDraft : undefined;
      if (!entry.draft.trim() && !nextDraft) continue;
      const controllerId = isUuid(entry.controllerId) ? entry.controllerId : null;
      const lost = isUuid(entry.unavailableControllerId) ? entry.unavailableControllerId : undefined;
      // Back or a link can reuse the local ID for a different controller chat.
      // Keep that chat open and give the saved draft a separate local ID.
      const linked = controllerId ? conversations.findIndex(c => c.controllerId === controllerId) : -1;
      const match = linked >= 0 ? linked : conversations.findIndex(c => c.localId === entry.localId);
      const storedId = controllerId ?? lost;
      const currentId = conversations[match]?.controllerId ?? conversations[match]?.unavailableControllerId;
      const conflict = storedId && currentId && storedId !== currentId;
      const index = conflict ? -1 : match;
      const existing = conversations[index];
      if (existing?.draft.trim() || existing?.nextDraft) continue;
      const linkedId = existing?.controllerId ?? controllerId;
      // Of a chat it opened by its address this page knows no more than the ID.
      const known = existing?.controllerId && !existing.remoteSummaryPending ? existing : null;
      const conversation: ConversationState = {
        ...(existing ?? createInitialConversation({ localId: conflict ? undefined : entry.localId, controllerId })),
        controllerId: linkedId,
        unavailableControllerId: linkedId ? undefined : lost ?? existing?.unavailableControllerId,
        title: known ? known.title : typeof entry.title === "string" ? entry.title : "New chat",
        visibility: known ? known.visibility : entry.visibility === "private" ? "private" : "public",
        lifecycleStatus: known ? known.lifecycleStatus
          : entry.lifecycleStatus === "hidden" || entry.lifecycleStatus === "archived" ? entry.lifecycleStatus : "active",
        createdAt: existing?.createdAt ?? (Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now()),
        draft: entry.draft,
        reviewDraft: entry.draft.trim() ? readAgentReview(entry.reviewDraft) : undefined,
        nextDraft,
        draftEditorState: typeof entry.draftEditorState === "string" ? entry.draftEditorState : null,
        // A saved controller chat may have been titled or written in since;
        // the chat list confirms both (see remoteSummaryPending).
        ...(!existing?.controllerId && controllerId ? { remoteSummaryPending: true } : {}),
      };
      if (index >= 0) conversations[index] = conversation;
      else conversations.push(conversation);
    }
    return {
      ...state, conversations,
      sequence: Number.isSafeInteger(saved.sequence) ? Math.max(state.sequence, saved.sequence) : state.sequence,
    };
  } catch { return null; }
}
