import { Capacitor } from "@capacitor/core";
import { isUuid } from "../../../conversations/conversationMessageUtils";
import { isDesktopShell } from "../../../lib/desktopShell";
import { conversationLayoutKey, loadPersistedWorkspaceTabs } from "../../../workspace/workspaceTabPersistence";
import { extractAgentJobId } from "./chatMessagePresentation";
import type { ChatArrivalHistory } from "./chatScrollHistory";
import type { ChatMessage } from "../types";

type Position = {
  clientWidth: number;
  turnStartId?: string;
  unread?: boolean;
  anchor: { messageId: string; offset: number; readFraction?: number };
};

type DraftProgress = { characters: number; height: number };
type SavedPosition = { key: string } & ((Position & { timestamp: number }) | (DraftProgress & { draftKey: string }));

const STORAGE = "instafy.workspace.chat-positions.v1";
const MAX_POSITIONS = 50;

function savedPositions(): SavedPosition[] {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.slice(0, MAX_POSITIONS).filter(entry => {
      if (typeof entry?.key !== "string") return false;
      if ("draftKey" in entry) {
        return typeof entry.draftKey === "string" && Number.isSafeInteger(entry.characters) && entry.characters >= 0 &&
          Number.isFinite(entry.height) && entry.height >= 0;
      }
      return Number.isFinite(entry.clientWidth) && Number.isFinite(entry.timestamp) &&
        (entry.turnStartId === undefined || (typeof entry.turnStartId === "string" && isUuid(entry.turnStartId))) &&
        typeof entry.anchor?.messageId === "string" && isUuid(entry.anchor.messageId) &&
        Number.isFinite(entry.anchor.offset) && Number.isFinite(entry.anchor.readFraction);
    });
  } catch {
    return [];
  }
}

// The in-memory Back/Forward snapshots remain authoritative in a running
// window. Only the same completed turn may resume a live reading position.
export function desktopChatPosition(userId: string, projectId: string, localId: string, controllerId: string) {
  if (!isDesktopShell() && !Capacitor.isNativePlatform()) return null;
  // Direct links can open under the controller ID before the tab list
  // resolves the same chat to its local ID on the next launch.
  const key = conversationLayoutKey(JSON.stringify([userId, projectId, controllerId]));
  const saved = savedPositions().find(item => item.key === key);
  const tabs = saved && loadPersistedWorkspaceTabs()?.projects[projectId];
  const initial = tabs?.conversations.some(id => id === localId || id === controllerId) ? saved : undefined;
  let previous = JSON.stringify(saved);
  return {
    initial: initial && !("draftKey" in initial) ? initial : undefined,
    draft: initial && "draftKey" in initial ? initial : undefined,
    save(snapshot: {
      clientWidth: number;
      anchor: (Position["anchor"] & { replyId?: string }) | null;
      arrivals: ChatArrivalHistory;
      followedDraft?: DraftProgress & { jobId: string };
    }, messages: ChatMessage[]) {
      const { clientWidth, anchor, followedDraft } = snapshot;
      // Never persist a temporary draft ID, a run ID or any message text.
      const id = anchor?.replyId ?? anchor?.messageId;
      const reply = id && isUuid(id) ? messages.find(message => message.id === id) : undefined;
      // The reply alone may be the first message of a page. Go back as far
      // as the first saved step we saw, so its turn has the same layout.
      const job = anchor?.replyId && anchor.messageId.slice("agent-job-thread:".length);
      const start = job && reply ? messages.find(message => extractAgentJobId(message) === job && isUuid(message.id)) : undefined;
      const next = followedDraft ? {
        key, draftKey: conversationLayoutKey(followedDraft.jobId), characters: followedDraft.characters, height: followedDraft.height,
      } : anchor && reply?.timestamp != null ? {
        key, clientWidth, timestamp: start?.timestamp ?? reply.timestamp,
        unread: snapshot.arrivals.pending || undefined,
        turnStartId: start && start.id !== reply.id ? start.id : undefined,
        anchor: { messageId: reply.id, offset: anchor.offset, readFraction: anchor.readFraction },
      } : undefined;
      const signature = JSON.stringify(next);
      if (signature === previous) return;
      previous = signature;
      try {
        const others = savedPositions().filter(item => item.key !== key);
        if (next) others.unshift(next);
        if (others.length) localStorage.setItem(STORAGE, JSON.stringify(others.slice(0, MAX_POSITIONS)));
        else localStorage.removeItem(STORAGE);
      } catch { /* Reading positions are optional when storage is unavailable. */ }
    },
  };
}
