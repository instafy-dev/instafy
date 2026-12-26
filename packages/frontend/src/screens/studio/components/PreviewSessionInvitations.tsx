import { isAppForeground, subscribeForeground } from "../../../mobile/appForeground";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { HumanAvatar } from "../../../components/HumanAvatar";
import { NOTIFICATION_RECEIVED_EVENT } from "../../../notifications/notificationPresentation";
import { invalidateAfterInFlight } from "../../../projects/invalidateAfterInFlight";
import { isSitePreviewsUnavailable, type ControllerSitePreview } from "../../../services/runtimeController/previews";
import {
  PREVIEW_SESSION_EVENT, listPreviewSessions, type PreviewSession, type PreviewSessionEventDetail,
} from "../../../services/runtimeController/previewSessions";
import { useConversationPreviewOpener } from "../../../workspace/ConversationPreviewContext";
import { sitePreviewCardTitle } from "./sitePreviewRequest";
import { PreviewSessionAudience, type PreviewSessionCandidate } from "./PreviewSessionAudience";
import type { usePreviewGroup } from "./previewHost/PreviewGroupControls";

type CardRequest = {
  previewId: string;
  generation: string;
  expires: number;
  action: { op: "invite"; inviteeUserIds: string[] } | { op: "join"; sessionId: string };
};

type Scope = { projectId: string; userId: string; conversationId: string };
type Host = Scope & {
  candidates: readonly PreviewSessionCandidate[];
  isPrivateChat: boolean;
  sessions: PreviewSession[] | undefined;
  visibleCards: ReadonlySet<string>;
  markVisible: (id: string, visible: boolean) => void;
  request: { current: CardRequest | null };
};
const SessionContext = createContext<Host | null>(null);

export function usePreviewSessionHost(projectId: string) {
  const host = useContext(SessionContext);
  return host?.projectId === projectId ? host : null;
}

/**
 * One notice per session in this conversation. Later quiets it without
 * declining. Opening the preview never accepts an invitation or shares a fix.
 */
function SessionNotice({ session, userId, onCard }: { session: PreviewSession; userId: string; onCard: boolean }) {
  const opener = useConversationPreviewOpener();
  const [later, setLater] = useState(false);
  const organizer = session.members.find(member => member.userId === session.organizerUserId);
  const self = session.members.find(member => member.userId === userId);
  if (onCard || !organizer || !self || (self.status !== "joined" && self.status !== "invited") || !opener ||
    opener.visiblePreviewId === session.previewId || Date.parse(session.expiresAt) <= Date.now()) return null;

  const invited = self.status === "invited";
  const expanded = invited && !later;
  const title = session.previewTitle;
  const action = expanded ? "Open" : invited ? "View invite" : "Open group";
  const others = session.members.filter(member => member !== self && member.status === "joined");
  const names = others.length <= 2 ? others.map(member => member.name).join(", ") : "";
  const description = invited ? `${organizer.name} invited you` : !others.length ? "Waiting for others"
    : `${others.length + 1} in group${names ? " · " + names : ""}`;
  return (
    <div data-testid="preview-session-card" data-state={expanded ? "invited" : self.status === "joined" ? "joined" : "later"}
      className="flex max-w-md items-center gap-2 rounded-2xl bg-slate-100 py-1.5 pl-3 pr-2 dark:bg-[var(--color-studio-dark-panel-soft)]">
      <HumanAvatar userId={organizer.userId} displayName={organizer.name} className="h-7 w-7 text-xs" />
      <div className="min-w-0 flex-1 text-slate-900 dark:text-slate-100" role="status" aria-atomic="true">
        <div className={`text-sm font-semibold ${expanded ? "line-clamp-2 text-balance [overflow-wrap:anywhere]" : "truncate"}`} title={title}>{title}</div>
        <div className="truncate text-xs text-slate-600 dark:text-slate-300" title={description}>{description}</div>
      </div>
      {expanded ? <Button preset="inline" variant="ghost" className="min-h-10 shrink-0"
        data-testid="preview-session-later" onPress={() => setLater(true)}>Later</Button> : null}
      <Button preset="inline" variant={expanded ? "primary" : "ghost"} className="min-h-10 shrink-0"
        aria-label={`${action} · ${title} · ${description}`} data-testid="preview-session-open"
        onPress={() => { setLater(true); opener.openPreview({ previewId: session.previewId, title }); }}>
        {action}
      </Button>
    </div>
  );
}

type Props = {
  projectId?: string | null;
  userId?: string | null;
  conversationId?: string | null;
  active: boolean;
  candidates: readonly PreviewSessionCandidate[];
  isPrivateChat: boolean;
  children: ReactNode;
};

/** One subscription for all the cards and the fallback at the end of the chat.
 * No location, URL or share grant belongs in the conversation query. */
export function PreviewSessionHost({ projectId, conversationId, userId, active, candidates, isPrivateChat, children }: Props) {
  const opener = useConversationPreviewOpener();
  const client = useQueryClient();
  const queryKey = useMemo(() => ["preview-sessions", userId, projectId, conversationId], [userId, projectId, conversationId]);
  const { data, isError } = useQuery<PreviewSession[]>({
    queryKey,
    // Older controllers can still serve ordinary previews. A missing group
    // route should not cause calls on every focus or stream reconnect.
    enabled: query => Boolean(active && projectId && conversationId && userId) &&
      (query.state.data !== undefined || !isSitePreviewsUnavailable(query.state.error)),
    queryFn: async ({ signal }) => {
      if (!projectId || !conversationId || !userId) return [];
      const sessions = await listPreviewSessions(projectId, conversationId, signal);
      // Leaving or declining stops the timer. A new invite still arrives via
      // targeted invalidation, even while the rest of the group continues.
      return sessions.filter(session => Date.parse(session.expiresAt) > Date.now() &&
        session.members.some(member => member.userId === userId && (member.status === "joined" || member.status === "invited")));
    },
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
    // Empty chats have no timer. A live invitation also checks for expiry
    // and lost updates while the person is here.
    refetchInterval: query => query.state.data?.length && !query.state.error ? 15_000 : false,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (!active || !projectId || !conversationId || !userId) return;
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<Partial<PreviewSessionEventDetail & Scope>>).detail;
      if (event.type === NOTIFICATION_RECEIVED_EVENT &&
        (detail?.userId !== userId || detail.projectId !== projectId || detail.conversationId !== conversationId)) return;
      if (detail?.projectId && detail.projectId !== projectId) return;
      if (event.type === PREVIEW_SESSION_EVENT && detail?.conversationId !== conversationId) return;
      void invalidateAfterInFlight(client, { queryKey, exact: true });
    };
    window.addEventListener(PREVIEW_SESSION_EVENT, refresh);
    window.addEventListener(NOTIFICATION_RECEIVED_EVENT, refresh);
    window.addEventListener("instafy:controller-stream-reconnected", refresh);
    return () => {
      window.removeEventListener(PREVIEW_SESSION_EVENT, refresh);
      window.removeEventListener(NOTIFICATION_RECEIVED_EVENT, refresh);
      window.removeEventListener("instafy:controller-stream-reconnected", refresh);
    };
  }, [active, client, projectId, conversationId, userId, queryKey]);

  // Scope the one-shot handoff to the current account and conversation.
  // Never save it with a tab or let Back, backgrounding or a later open replay it.
  const request = useRef<CardRequest | null>(null);
  useLayoutEffect(() => { request.current = null; }, [queryKey]);
  const visibleId = opener?.visiblePreviewId;
  useEffect(() => {
    if (request.current?.previewId !== visibleId) request.current = null;
    return subscribeForeground(() => { if (!isAppForeground()) request.current = null; });
  }, [request, visibleId]);
  const [visibleCards, setVisibleCards] = useState<ReadonlySet<string>>(() => new Set());
  const markVisible = useCallback((id: string, visible: boolean) => {
    setVisibleCards(current => {
      if (current.has(id) === visible) return current;
      const next = new Set(current);
      if (visible) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const value = useMemo<Host | null>(() => projectId && conversationId && userId ? {
    projectId, conversationId, userId, candidates, isPrivateChat, visibleCards, markVisible, request,
    sessions: active && !isError ? data : undefined,
  } : null, [projectId, conversationId, userId, candidates, isPrivateChat, visibleCards, markVisible, request, active, isError, data]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** Keep an invitation reachable if its card is above the viewport or not in
 * the loaded history. Never show two ways to open the very same invitation. */
export function PreviewSessionInvitations() {
  const host = useContext(SessionContext);
  if (!host?.sessions?.length) return null;
  return <div className="space-y-2 empty:hidden">
    {host.sessions.map(session => <SessionNotice key={session.sessionId} session={session} userId={host.userId}
      onCard={host.visibleCards.has(session.sessionId)} />)}
  </div>;
}

export function PreviewSessionCardControls({ projectId, preview }: { projectId: string; preview: ControllerSitePreview }) {
  const host = usePreviewSessionHost(projectId);
  const opener = useConversationPreviewOpener();
  const element = useRef<HTMLDivElement>(null);
  const { previewId, previewGeneration } = preview;
  const title = sitePreviewCardTitle(preview.title);
  const session = host?.sessions?.find(s => s.previewId === previewId &&
    (previewGeneration ? s.previewGeneration === previewGeneration : s.previewTitle === title.replace(/\s+/g, " ")) &&
    Date.parse(s.expiresAt) > Date.now());
  const id = session?.sessionId;
  const mark = host?.markVisible;
  useEffect(() => {
    const node = element.current;
    if (!id || !node || !mark) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => mark(id, entry.isIntersecting && entry.intersectionRatio >= 0.5),
      { threshold: 0.5 });
    observer.observe(node);
    return () => { observer.disconnect(); mark(id, false); };
  }, [id, mark]);

  if (!host?.sessions || !opener) return null;
  const generation = session?.previewGeneration ?? previewGeneration;
  if (!generation) return null;
  const launch = (action: CardRequest["action"]) => {
    host.request.current = { previewId, generation, action, expires: Date.now() + 20_000 };
    opener.openPreview({ previewId, title });
  };
  if (!session) {
    if (!preview.sharedLocation || !host.candidates.length) return null;
    return <div className="relative z-10 mt-2">
      <PreviewSessionAudience key={generation} candidates={host.candidates} isPrivateChat={host.isPrivateChat}
        compact testId="preview-card-start" pending={false} onInvite={inviteeUserIds => launch({ op: "invite", inviteeUserIds })} />
    </div>;
  }
  const owner = session.members.find(member => member.userId === session.organizerUserId);
  const me = session.members.find(member => member.userId === host.userId);
  if (!owner || !me) return null;
  const invited = me.status === "invited";
  const joined = session.members.filter(member => member.status === "joined");
  const description = invited ? owner.name + " invited you" : joined.length > 1
    ? joined.length + " in group" : "Waiting for others";
  return (
    <div ref={element} data-testid="preview-card-group" className="relative z-10 mt-2 flex min-w-0 items-center gap-2">
      <HumanAvatar userId={owner.userId} displayName={owner.name} className="h-7 w-7 shrink-0 text-xs" />
      <div className="min-w-0 flex-1 text-sm font-medium" role="status">
        <div className="truncate" title={description}>{description}</div>
        <div className="truncate text-xs font-normal text-slate-600 dark:text-slate-300">
          {invited ? "Join without sharing" : joined.filter(m => m !== me).map(m => m.name).join(", ") || "Hosting"}
        </div>
      </div>
      <Button preset="inline" variant={invited ? "primary" : "secondary"} className="min-h-11 shrink-0"
        data-testid={invited ? "preview-card-join" : "preview-card-group-open"}
        aria-label={invited ? "Join " + title + " without sharing location" : "Open group · " + title}
        onPress={() => invited ? launch({ op: "join", sessionId: session.sessionId }) : opener.openPreview({ previewId, title })}>
        {invited ? "Join" : "Open"}
      </Button>
    </div>
  );
}

/** Only an opted-in, visible viewer may turn the card press into a request.
 * Recheck the exact generation, audience and current session after loading.
 * The only possible actions here are invite and join. GPS is always separate. */
export function useSessionCardRequest(group: ReturnType<typeof usePreviewGroup>, scope: {
  projectId: string; conversationId?: string | null; userId?: string | null;
  previewId: string; generation?: string; visible: boolean;
}) {
  const host = useContext(SessionContext);
  useEffect(() => {
    const intent = host?.request.current;
    if (!host || !intent || !scope.visible || intent.previewId !== scope.previewId) return;
    if (group.disconnected || group.unavailable || group.error || !isAppForeground() || Date.now() >= intent.expires ||
      host.userId !== scope.userId || host.projectId !== scope.projectId || host.conversationId !== scope.conversationId ||
      (scope.generation && scope.generation !== intent.generation)) {
      host.request.current = null;
      return;
    }
    if (!scope.generation || !group.checked) return;
    host.request.current = null;
    if (!group.visible || group.pending) return;
    group.setOpen(true);
    const { action } = intent;
    if (action.op === "join") {
      if (group.invited && group.session?.sessionId === action.sessionId) group.act(action);
    } else if (!group.session && action.inviteeUserIds.every(id => host.candidates.some(person => person.userId === id))) {
      group.act(action);
    }
  }, [group, host, scope]);
}
