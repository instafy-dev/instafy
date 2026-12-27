/**
 * Which conversations this tab is showing right now, and a signal that the
 * durable notification feed saw a reply in one of them.
 *
 * The open chat normally learns about a reply from one controller SSE event.
 * That stream has no replay, and the chat's own history poll pauses while the
 * tab is idle or hidden, so a single missed event used to leave the chat stale
 * while the notification poll (which keeps running) showed "There is a new
 * reply in your conversation." for the very conversation on screen. The
 * notification center now announces each new reply here so the open chat
 * re-reads its newest page once, and it does not toast a reply for a
 * conversation the user is already looking at.
 */
export const CONVERSATION_REPLY_NOTIFIED_EVENT = "instafy:conversation-reply-notified";

export interface ConversationReplyNotifiedDetail {
  conversationIds: string[];
}

// A registration belongs to one mounted surface. Two panes can show the
// same chat, and either may close first.
type Surface = { conversationId: string; invitations: boolean; previewId?: string };
const visible = new Set<Surface>();
const opened = new Set<(conversationId: string) => void>();
const normalize = (id: string) => id.trim().toLowerCase();

function register(surface: Surface): () => void {
  if (surface.conversationId) {
    visible.add(surface);
    if (surface.previewId === undefined) opened.forEach(listener => listener(surface.conversationId));
  }
  return () => { visible.delete(surface); };
}

export function onConversationOpened(listener: (conversationId: string) => void): () => void {
  opened.add(listener);
  return () => { opened.delete(listener); };
}

/** A Browser turn shows replies. Only a transcript with group cards shows invitations. */
export function registerOpenConversation(conversationId: string, invitations = true): () => void {
  return register({ conversationId: normalize(conversationId), invitations });
}

export function isConversationOpen(conversationId: string | null | undefined): boolean {
  const id = normalize(conversationId ?? "");
  return [...visible].some(surface => surface.conversationId === id && surface.previewId === undefined);
}

/** A preview can show its own invitation while the transcript is hidden. */
export function registerOpenPreviewSession(conversationId: string, previewId: string): () => void {
  return register({ conversationId: normalize(conversationId), invitations: true, previewId: normalize(previewId) });
}

export function isPreviewInvitationVisible(conversationId: string, previewId: string): boolean {
  const id = normalize(conversationId);
  return [...visible].some(surface => surface.conversationId === id && surface.invitations &&
    (surface.previewId === undefined || surface.previewId === normalize(previewId)));
}

export function announceConversationReplies(conversationIds: Iterable<string>): void {
  if (typeof window === "undefined") return;
  const unique = [...new Set([...conversationIds].map(normalize).filter(Boolean))];
  if (!unique.length) return;
  window.dispatchEvent(new CustomEvent<ConversationReplyNotifiedDetail>(CONVERSATION_REPLY_NOTIFIED_EVENT, {
    detail: { conversationIds: unique },
  }));
}

/** Test-only reset. */
export function resetOpenConversationsForTests(): void {
  visible.clear();
}
