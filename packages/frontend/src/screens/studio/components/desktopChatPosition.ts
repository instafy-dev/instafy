import { isUuid } from "../../../conversations/conversationMessageUtils";
import { isDesktopShell } from "../../../lib/desktopShell";
import { conversationLayoutKey, loadPersistedWorkspaceTabs } from "../../../workspace/workspaceTabPersistence";
import type { ChatMessage } from "../types";

type Position = {
  clientWidth: number;
  anchor: { messageId: string; offset: number; readFraction?: number };
};

const STORAGE = "instafy.workspace.chat-positions.v1";
const MAX_POSITIONS = 50;

function savedPositions(): Array<Position & { key: string; timestamp: number }> {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE) ?? "[]");
    return Array.isArray(data) ? data.slice(0, MAX_POSITIONS).filter(entry =>
      typeof entry?.key === "string" && Number.isFinite(entry.clientWidth) && Number.isFinite(entry.timestamp) &&
      typeof entry.anchor?.messageId === "string" && isUuid(entry.anchor.messageId) &&
      Number.isFinite(entry.anchor.offset) && Number.isFinite(entry.anchor.readFraction)) : [];
  } catch {
    return [];
  }
}

// The in-memory Back/Forward snapshots remain authoritative in a running
// window. A retained Desktop tab only needs the ID and geometry of one row.
export function desktopChatPosition(userId: string, projectId: string, localId: string, controllerId: string) {
  if (!isDesktopShell()) return null;
  // Direct links can open under the controller ID before the tab list
  // resolves the same chat to its local ID on the next launch.
  const key = conversationLayoutKey(JSON.stringify([userId, projectId, controllerId]));
  const saved = savedPositions().find(item => item.key === key);
  const tabs = saved && loadPersistedWorkspaceTabs()?.projects[projectId];
  const initial = tabs?.conversations.some(id => id === localId || id === controllerId) ? saved : undefined;
  let previous = JSON.stringify(saved);
  return {
    initial,
    save(snapshot: { clientWidth: number; anchor: Position["anchor"] | null }, messages: ChatMessage[]) {
      const { clientWidth, anchor } = snapshot;
      // Never persist a temporary draft ID, a run ID or any message text.
      const timestamp = anchor && messages.find(message => message.id === anchor.messageId)?.timestamp;
      const next = anchor && timestamp != null && isUuid(anchor.messageId)
        ? { key, clientWidth, timestamp, anchor: { messageId: anchor.messageId, offset: anchor.offset, readFraction: anchor.readFraction } }
        : undefined;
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
