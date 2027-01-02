import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  accountSwitchingAvailable, currentAccountSlot, getAccountSession, isAccountSignedIn,
  isCurrentAccountSelected, type StudioAccount,
} from "../../auth/session";
import { readRecentChatVisits, subscribeRecentChatVisits, type RecentChatVisit } from "../../navigation/recentChatVisits";
import { CONVERSATION_LIFECYCLE_CHANGED, type ConversationLifecycleChange } from "../../conversations/conversationMetadata";
import { NOTIFICATION_FEED_CHANGED_EVENT } from "../../notifications/notificationFeedEvents";
import { NOTIFICATION_RECEIVED_EVENT } from "../../notifications/notificationPresentation";
import type { ProductNotification } from "../../notifications/notificationContract";
import { PROJECT_ACCESS_REFRESH_EVENT, type ProjectAccessRefreshEventDetail } from "../../projects/projectAccessEvents";
import { startGatedInterval } from "../../runtime/pollingGate";
import { controllerClient, type NotificationInboxItem } from "../../sdk/instafy";
import { isAccountSwitchingAllowed } from "../../services/runtimeController/core";
import { authorizedChats, recentChatTime, updateChatRecency, type ChatMetadata, type RecentChat } from "./recentChats";

export type { RecentChat } from "./recentChats";

const UNREAD_CHECK_MS = 30_000;
const CHAT_REFRESH_MS = 120_000;

interface Options {
  userId: string | null;
  accessToken: string | null;
  signedIn: StudioAccount[];
  inboxItems: readonly NotificationInboxItem[];
  notifications: readonly ProductNotification[];
  visibleConversationId?: string | null;
  enabled?: boolean;
}

interface Snapshot {
  userId: string;
  chats: ChatMetadata[];
  visits: RecentChatVisit[];
  requestedAt: number;
  unavailable: boolean;
}

interface Actions {
  refresh: (accounts?: StudioAccount[]) => void;
  revalidate: (chat: RecentChat) => Promise<boolean>;
}

async function readChats(
  account: StudioAccount, activeToken: string | null, isCurrent: () => boolean, conversationId?: string,
) {
  if (!isCurrent()) return null;
  const session = accountSwitchingAvailable
    ? await getAccountSession(account)
    : { userId: account.userId, accessToken: activeToken };
  if (!session?.accessToken || session.userId !== account.userId || !isCurrent()) return null;
  const items = await controllerClient.activity.recentChats({
    expectedUserId: account.userId, accessToken: session.accessToken, isCurrent, conversationId,
    includeIds: conversationId ? undefined : readRecentChatVisits(account.userId).map(visit => visit.conversationId),
  });
  return isCurrent() ? authorizedChats(account, items) : null;
}

export function useRecentChats({ userId, accessToken, signedIn, inboxItems, notifications, visibleConversationId, enabled = true }: Options) {
  const available = enabled && !!userId && !!accessToken && isAccountSwitchingAllowed() && isCurrentAccountSelected();
  const accounts = useMemo((): StudioAccount[] => {
    if (!available || !userId) return [];
    if (!accountSwitchingAvailable) return [{ userId, slot: currentAccountSlot, email: "" }];
    return signedIn.some(a => a.slot === currentAccountSlot && a.userId === userId) ? signedIn : [];
  }, [available, signedIn, userId]);

  const actions = useRef<Actions | null>(null);
  const [snapshots, setSnapshots] = useState(new Map<string, Snapshot>());
  // Slots supply fresh credentials per request. Rotating a token alone
  // should not restart all accounts' timers and initial page reads.
  const token = accountSwitchingAvailable ? null : accessToken;

  useEffect(() => {
    if (!accounts.length || !userId) {
      setSnapshots(previous => previous.size ? new Map() : previous);
      return;
    }
    const active = { slot: currentAccountSlot, userId };
    let stopped = false;
    let accessVersion = 0;
    const pending = new Map<string, symbol>();
    const hidden = new Map<string, ConversationLifecycleChange["status"]>();
    const current = (account: StudioAccount) => !stopped && isCurrentAccountSelected() && isAccountSwitchingAllowed() &&
      (!accountSwitchingAvailable || (isAccountSignedIn(active) && (account.slot === currentAccountSlot || isAccountSignedIn(account))));
    // A login removal or slot reuse drops just its own snapshot. Polls keep
    // valid rows on screen until their replacement has arrived.
    setSnapshots(previous => new Map([...previous].filter(([slot, snapshot]) =>
      accounts.some(a => a.slot === slot && a.userId === snapshot.userId))));

    async function load(account: StudioAccount, mode: "refresh" | "access" | "poll" = "refresh") {
      const { slot } = account;
      if (pending.has(slot) && mode !== "access") return;
      const requestedAt = Date.now();
      const request = Symbol();
      pending.set(slot, request);
      const isCurrent = () => current(account) && pending.get(slot) === request;
      const result = await readChats(account, token, isCurrent).catch(() => null);
      if (stopped || pending.get(slot) !== request) return;
      pending.delete(slot);
      const unavailable = !result || !current(account);
      const snapshot = {
        userId: account.userId, requestedAt, unavailable,
        chats: unavailable ? [] : result.filter(row => slot !== currentAccountSlot || !hidden.has(row.conversationId)),
        visits: readRecentChatVisits(account.userId),
      };
      setSnapshots(previous => new Map(previous).set(slot, snapshot));
    }

    async function revalidate(chat: RecentChat) {
      const account = accounts.find(a => a.slot === chat.account.slot && a.userId === chat.account.userId);
      if (!account || !current(account)) return false;
      const version = accessVersion;
      const isCurrent = () => version === accessVersion && current(account);
      const result = await readChats(account, token, isCurrent, chat.conversationId).catch(() => null);
      if (!isCurrent()) return false;
      const matches = (row: RecentChat) => row.projectId === chat.projectId && row.conversationId === chat.conversationId;
      if (result?.some(matches)) return true;
      // The exact check has superseded any older poll. Do not retain a
      // denied title while the list refreshes or if that refresh stalls.
      pending.delete(account.slot);
      setSnapshots(previous => {
        const snapshot = previous.get(account.slot);
        if (snapshot?.userId !== account.userId) return previous;
        return new Map(previous).set(account.slot, {
          ...snapshot,
          unavailable: !result || snapshot.unavailable,
          chats: result ? snapshot.chats.filter(row => !matches(row)) : [],
        });
      });
      return false;
    }
    actions.current = { refresh: (targets = accounts) => targets.forEach(account => { void load(account); }), revalidate };

    const unsubscribe = subscribeRecentChatVisits(() => {
      const visits = new Map(accounts.map(account => [account.slot, readRecentChatVisits(account.userId)]));
      setSnapshots(previous => new Map([...previous].map(([slot, snapshot]) =>
        [slot, { ...snapshot, visits: visits.get(slot) ?? [] }])));
    });
    const onAccessChange = (event: Event) => {
      accessVersion++;
      const { deletedProjectId, deletedOrgId } = (event as CustomEvent<ProjectAccessRefreshEventDetail>).detail ?? {};
      if (deletedProjectId || deletedOrgId) {
        setSnapshots(previous => new Map([...previous].map(([slot, snapshot]) => [slot, {
          ...snapshot,
          chats: snapshot.chats.filter(chat => !(deletedProjectId && chat.projectId === deletedProjectId) &&
            !(deletedOrgId && chat.orgId === deletedOrgId)),
        }])));
      }
      accounts.forEach(account => { void load(account, "access"); });
    };
    const foreground = accounts.find(account => account.slot === currentAccountSlot);
    const onLifecycle = (event: Event) => {
      const detail = (event as CustomEvent<ConversationLifecycleChange>).detail;
      if (!foreground || detail?.userId !== userId) return;
      // Remove the row on the press. In-flight lookups must not revive it
      // while the per-viewer metadata write is still being persisted.
      if (!detail.settled) {
        if (detail.status !== "active") {
          hidden.set(detail.conversationId, detail.status);
          setSnapshots(previous => {
            const snapshot = previous.get(currentAccountSlot);
            if (!snapshot) return previous;
            return new Map(previous).set(currentAccountSlot, {
              ...snapshot, chats: snapshot.chats.filter(chat => chat.conversationId !== detail.conversationId),
            });
          });
        } else hidden.delete(detail.conversationId);
      } else {
        // After the write, the controller owns visibility again. A later
        // restore in another window must reach this list on refresh.
        if (hidden.get(detail.conversationId) === detail.status) hidden.delete(detail.conversationId);
        void load(foreground, "access");
      }
    };
    const onRead = (event: Event) => {
      const owner = (event as CustomEvent<{ userId?: string }>).detail?.userId;
      const account = owner ? accounts.find(candidate => candidate.userId === owner) : foreground;
      if (account) void load(account, "access");
    };
    // Active replies already wake the notification center. Other logins
    // have no foreground subscription, so check them while Studio is open.
    const timers = accounts.map(account => {
      const retained = account.slot !== currentAccountSlot;
      void load(account);
      return startGatedInterval(() => { void load(account, "poll"); }, retained ? UNREAD_CHECK_MS : CHAT_REFRESH_MS);
    });
    window.addEventListener(PROJECT_ACCESS_REFRESH_EVENT, onAccessChange);
    window.addEventListener(CONVERSATION_LIFECYCLE_CHANGED, onLifecycle);
    window.addEventListener(NOTIFICATION_FEED_CHANGED_EVENT, onRead);
    window.addEventListener(NOTIFICATION_RECEIVED_EVENT, onRead);
    return () => {
      stopped = true;
      actions.current = null;
      unsubscribe();
      timers.forEach(timer => timer.stop());
      window.removeEventListener(PROJECT_ACCESS_REFRESH_EVENT, onAccessChange);
      window.removeEventListener(CONVERSATION_LIFECYCLE_CHANGED, onLifecycle);
      window.removeEventListener(NOTIFICATION_FEED_CHANGED_EVENT, onRead);
      window.removeEventListener(NOTIFICATION_RECEIVED_EVENT, onRead);
    };
  }, [accounts, token, userId]);

  // Home already refreshes the active inbox on pushes and acknowledgements.
  // Only a new destination needs another authorized title lookup.
  const { chats: recent, missing } = useMemo(() => {
    const chats: RecentChat[] = [];
    const missing: StudioAccount[] = [];
    for (const account of accounts) {
      const snapshot = snapshots.get(account.slot);
      if (!snapshot || snapshot.userId !== account.userId || snapshot.unavailable) continue;
      const active = account.slot === currentAccountSlot;
      const rows = updateChatRecency(snapshot.chats, snapshot.visits, active ? inboxItems : [], active ? notifications : []);
      chats.push(...rows.chats);
      if (rows.latestMissing > snapshot.requestedAt && rows.latestMissing <= Date.now()) missing.push(account);
    }
    return { chats: chats.sort((a, b) => recentChatTime(b) - recentChatTime(a)), missing };
  }, [accounts, snapshots, inboxItems, notifications]);
  // Changing the visible chat only masks its stale unread flag. Keep the
  // authorized list intact so the other login's identical ID stays unread.
  const chats = useMemo(() => {
    if (!visibleConversationId) return recent;
    const index = recent.findIndex(chat => chat.account.slot === currentAccountSlot && chat.conversationId === visibleConversationId);
    if (index < 0 || !recent[index].unread) return recent;
    const visible = recent.slice();
    visible[index] = { ...recent[index], unread: false };
    return visible;
  }, [recent, visibleConversationId]);
  useEffect(() => { if (missing.length) actions.current?.refresh(missing); }, [missing]);

  const refresh = useCallback(() => actions.current?.refresh(), []);
  const revalidate = useCallback((chat: RecentChat) => actions.current?.revalidate(chat) ?? Promise.resolve(false), []);
  const loading = accounts.some(account => snapshots.get(account.slot)?.userId !== account.userId);
  const unavailable = available && (!accounts.length || accounts.some(account => snapshots.get(account.slot)?.unavailable));
  return { chats, loading, unavailable, refresh, revalidate };
}
