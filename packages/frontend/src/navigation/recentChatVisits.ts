import { currentAccountSlot, storedAccount, storedAccounts } from "../auth/accountSlots";
import { UUID_PATTERN } from "../notifications/notificationContract";
import { controllerBaseUrl, isAccountSwitchingAllowed } from "../services/runtimeController/core";

export type RecentChatVisit = { projectId: string; conversationId: string; visitedAt: number };
export const MAX_RECENT_CHAT_VISITS = 24;
const PREFIX = "instafy.recentChats.v1:";
const CHANGED = "instafy:recent-chats-changed";

function storageKey(userId: string, writing = false): string | null {
  if (!UUID_PATTERN.test(userId) || !controllerBaseUrl || !isAccountSwitchingAllowed()) return null;
  // The slot check also rejects an outgoing document during a login switch.
  const active = storedAccount(currentAccountSlot);
  if (!active || (active.userId !== userId && (writing || !storedAccounts().some(account => account.userId === userId)))) return null;
  const project = new URL(import.meta.env.VITE_SUPABASE_URL);
  return PREFIX + JSON.stringify([controllerBaseUrl, project.origin + project.pathname, userId]);
}

function visitsForKey(key: string): RecentChatVisit[] {
  const raw = window.localStorage.getItem(key);
  if (!raw || raw.length > 16_384) return [];
  let items: unknown;
  try { items = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(items)) return [];
  const visits: RecentChatVisit[] = [];
  const now = Date.now();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const { projectId, conversationId, visitedAt } = item;
    if (typeof projectId !== "string" || !UUID_PATTERN.test(projectId) ||
      typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId) ||
      !Number.isSafeInteger(visitedAt) || visitedAt <= 0 || visitedAt > now) continue;
    visits.push({ projectId: projectId.toLowerCase(), conversationId: conversationId.toLowerCase(), visitedAt });
  }
  return visits.sort((a, b) => b.visitedAt - a.visitedAt)
    .filter((visit, index) => visits.findIndex(other => other.projectId === visit.projectId && other.conversationId === visit.conversationId) === index)
    .slice(0, MAX_RECENT_CHAT_VISITS);
}

/** Untrusted pointers only. Resolve each against the login's currently authorized
 * controller data before presenting a title or offering a destination. */
export function readRecentChatVisits(userId: string): RecentChatVisit[] {
  try {
    const key = storageKey(userId);
    return key ? visitsForKey(key) : [];
  } catch { return []; }
}

export function recordRecentChatVisit(userId: string, projectId: string, conversationId: string): boolean {
  if (!UUID_PATTERN.test(projectId) || !UUID_PATTERN.test(conversationId)) return false;
  try {
    const key = storageKey(userId, true);
    if (!key) return false;
    const visit = { projectId: projectId.toLowerCase(), conversationId: conversationId.toLowerCase(), visitedAt: Date.now() };
    const rest = visitsForKey(key).filter(row => row.projectId !== visit.projectId || row.conversationId !== visit.conversationId);
    window.localStorage.setItem(key, JSON.stringify([visit, ...rest].slice(0, MAX_RECENT_CHAT_VISITS)));
    window.dispatchEvent(new Event(CHANGED));
    return true;
  } catch { return false; }
}

export function subscribeRecentChatVisits(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGED, onChange);
  };
}
