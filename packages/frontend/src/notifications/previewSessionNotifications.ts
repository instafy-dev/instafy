import { isAppForeground, subscribeForeground } from "../mobile/appForeground";
import { PREVIEW_SESSION_EVENT, listPreviewSessions, type PreviewSessionEventDetail } from "../services/runtimeController/previewSessions";
import type { StatusContextValue } from "../status/StatusProvider";
import { statusBehavior } from "../status/statusBehavior";
import { isAppInForeground as isNotificationWindowActive } from "./assistantMessageNotifications";
import { UUID_PATTERN } from "./notificationContract";
import { isPreviewInvitationVisible } from "./openConversations";

type Options = Pick<StatusContextValue, "hideStatus" | "showStatus"> & {
  projectId: string; userId: string;
  acknowledge: (id: string, action: "seen" | "read") => Promise<void>;
  current: () => boolean;
  enabled: () => boolean;
  navigate: (url: string) => void;
};
type Notice = {
  sessionId: string; kind: "join" | "invite";
  receipts: Set<string>; presented: boolean; closed: boolean;
};

/** A membership change arrives before the targeted push receipt. Both refer
 * to one presentation. A queued toast is not proof that anyone has seen it. */
export function listenForPreviewSessionNotifications(options: Options) {
  const { projectId, userId, current, enabled, showStatus, hideStatus, navigate } = options;
  const pending = new Map<string, { request: AbortController; detail: PreviewSessionEventDetail }>();
  const shown = new Map<string, Notice>();
  // A paused native WebView can still report visible. The browser also
  // requires window focus before an alert can suppress a pending push.
  const canPresent = () => current() && isAppForeground() && isNotificationWindowActive();
  const cancelPending = () => {
    for (const { request } of pending.values()) request.abort();
    pending.clear();
  };
  const unsubscribe = subscribeForeground(() => { if (!isAppForeground()) cancelPending(); });
  const toastId = (previewId: string) => `session-invite:${userId}:${previewId}`;
  const acknowledge = (id: string, action: "seen" | "read") => {
    if (!canPresent()) return;
    void options.acknowledge(id, action).catch(() => {});
  };
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<PreviewSessionEventDetail>).detail;
    if (detail?.projectId !== projectId || !current()) return;
    const { previewId, conversationId } = detail;
    const prior = pending.get(previewId);
    prior?.request.abort();
    pending.delete(previewId);
    // Batched arrivals produce one receipt. A newer roster invalidation can
    // supersede its read without losing that same conversation's receipt.
    const targeted = !detail.action && prior?.detail.conversationId === conversationId ? prior.detail : detail;
    const { notificationEventId, action } = targeted;
    const receipt = (action === "invite" || action === "join") && notificationEventId && UUID_PATTERN.test(notificationEventId)
      ? notificationEventId : null;
    const id = toastId(previewId);
    const dismiss = () => { if (shown.delete(previewId)) hideStatus(id); };
    const visible = () => {
      if (!canPresent()) return false;
      if (isPreviewInvitationVisible(conversationId, previewId)) {
        if (receipt) acknowledge(receipt, "seen");
        return false;
      }
      return enabled();
    };
    if (!visible()) { dismiss(); return; }
    const request = new AbortController();
    pending.set(previewId, { request, detail: targeted });
    void listPreviewSessions(projectId, conversationId, request.signal).then(sessions => {
      if (request.signal.aborted) return;
      const session = sessions.find(item => item.previewId === previewId);
      if (!session || Date.parse(session.expiresAt) <= Date.now() || !visible()) { dismiss(); return; }
      const me = session.members.find(member => member.userId === userId);
      const previous = shown.get(previewId);
      // Only a targeted join signal can announce a guest. A plain invalidation
      // can also mean a departure, a decline, or the end of the session.
      const host = userId === session.organizerUserId && me?.status === "joined" &&
        session.members.some(member => member.userId !== userId && member.status === "joined");
      const joined = host && action === "join" && receipt;
      if (host && !joined && previous?.sessionId === session.sessionId && previous.kind === "join") return;
      const organizer = session.members.find(member => member.userId === session.organizerUserId);
      if (!organizer || (!joined && (me?.status !== "invited" || action === "join"))) { dismiss(); return; }
      const kind = joined ? "join" : "invite";
      // The first receipt can follow a plain invalidation. A different invite
      // receipt is a re-invitation, even if a quick leave was never observed.
      if (previous?.sessionId === session.sessionId && previous.kind === kind &&
          (!receipt || previous.receipts.has(receipt) || (kind === "invite" ? !previous.receipts.size : !previous.closed))) {
        if (receipt && !previous.receipts.has(receipt)) {
          previous.receipts.add(receipt);
          if (previous.presented) acknowledge(receipt, "seen");
        }
        return;
      }
      if (previous && !previous.closed) dismiss();
      const notice: Notice = { sessionId: session.sessionId, kind, presented: false, closed: false,
        receipts: new Set(receipt ? [receipt] : []) };
      shown.set(previewId, notice);
      const message = joined ? `Someone joined “${session.previewTitle}”.` : `${organizer.name} invited you to “${session.previewTitle}”.`;
      showStatus(message, "info", 10_000, {
        id, behavior: statusBehavior.informational, nonPreemptive: true, actionLabel: "Open chat", actionOnPress: true,
        onShow: () => {
          if (!canPresent() || shown.get(previewId) !== notice) return;
          notice.presented = true;
          notice.receipts.forEach(eventId => acknowledge(eventId, "seen"));
        },
        onClose: () => { notice.closed = true; },
        onAction: () => {
          if (!current() || shown.get(previewId) !== notice) return;
          notice.receipts.forEach(eventId => acknowledge(eventId, "read"));
          navigate(`/studio?projectId=${encodeURIComponent(projectId)}&conversationControllerId=${encodeURIComponent(conversationId)}`);
        },
      });
    }).catch(() => { if (!request.signal.aborted) dismiss(); }).finally(() => {
      if (pending.get(previewId)?.request === request) pending.delete(previewId);
    });
  };
  window.addEventListener(PREVIEW_SESSION_EVENT, receive);
  return () => {
    window.removeEventListener(PREVIEW_SESSION_EVENT, receive);
    unsubscribe();
    cancelPending();
    for (const previewId of shown.keys()) hideStatus(toastId(previewId));
    shown.clear();
  };
}
