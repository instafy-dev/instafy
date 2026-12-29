import { getStudioVisitKey } from "../../../navigation/studioVisit";

// A restored position may have a pending arrival before its history loads.
export type ChatArrivalHistory = {
  pending?: boolean;
  baseline?: { userId: string; initialNewest: number; seenContent: Map<string, boolean> };
};

export type ChatScrollHistoryVisit = {
  key: string;
  userId: string;
  projectId: string;
  conversationId: string;
  jobId?: string | null;
  messageId?: string | null;
  artifactId?: string;
  resume?: boolean | "reply";
};

/** A filtered transcript has different rows and therefore its own reading position.
 * Deep links and job threads always use their original history window. */
export function artifactScrollVisit(visit: ChatScrollHistoryVisit | null, artifactId: string | null): ChatScrollHistoryVisit | null {
  if (!visit || !artifactId || visit.messageId || visit.jobId) return visit;
  return { ...visit, artifactId };
}

export function chatTranscriptPrefix(visit: Omit<ChatScrollHistoryVisit, "key">): string {
  return JSON.stringify([visit.userId, visit.projectId, visit.conversationId, visit.jobId ?? null,
    visit.messageId ?? null, visit.artifactId ?? null]) + ":";
}

export function chatScrollSnapshotKey(visit: ChatScrollHistoryVisit | null): string | null {
  if (!visit) return null;
  return chatTranscriptPrefix(visit) + visit.key;
}

// A tab push updates browser history in layout. Router can publish that entry
// several frames later, after the selected transcript is already readable.
export function chatReadingLocation(
  routed: { key: string; pathname: string; search: string; state?: unknown },
  openingTab: boolean,
) {
  if (!openingTab) return routed;
  const entry = window.history.state;
  if (entry?.usr?.instafyResumeChat !== true || typeof entry.key !== "string" || entry.key === routed.key ||
      window.location.pathname !== routed.pathname || new URLSearchParams(window.location.search).has("messageId")) return routed;
  return { key: entry.key, state: entry.usr, search: window.location.search };
}

/** A route may be ahead of (or behind) the hydrated project/conversation providers. */
export function resolveChatScrollHistoryVisit({
  location,
  canReadHistory,
  userId,
  projectId,
  conversationsProjectKey,
  conversationId,
  conversationControllerId,
  jobThread,
}: {
  location: { key: string; state?: unknown; search: string };
  canReadHistory: boolean;
  userId: string | null;
  projectId: string | null;
  conversationsProjectKey: string | null;
  conversationId: string | null;
  conversationControllerId: string | null;
  jobThread?: { conversationId: string; jobId: string } | null;
}): ChatScrollHistoryVisit | null {
  if (!canReadHistory || !userId || !projectId || !conversationId || conversationsProjectKey !== projectId) return null;
  const params = new URLSearchParams(location.search);
  const panel = params.get("panel");
  if (panel && panel !== "chat") return null;
  if (params.get("projectId") !== projectId) return null;
  const controllerId = params.get("conversationControllerId")?.trim();
  if (controllerId ? controllerId !== conversationControllerId : params.get("conversationId") !== conversationId) return null;
  const jobId = jobThread?.jobId.trim() || null;
  if ((params.get("jobId")?.trim() || null) !== jobId ||
      (jobThread && jobThread.conversationId !== conversationId)) return null;
  const messageId = params.get("messageId")?.trim() || null;
  const { state } = location;
  // Opening Chats on a phone creates a route before a chat is selected.
  // Keep the transcript behind the drawer at its current position too.
  const intent = state && typeof state === "object" && "instafyResumeChat" in state && state.instafyResumeChat;
  const resume = !messageId && (intent === "reply" ? intent : intent === true || params.get("workspaceTab") === "history");
  return { key: getStudioVisitKey(location), userId, projectId, conversationId, jobId, messageId, resume };
}
