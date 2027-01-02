import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { switchAccount } from "../../../auth/session";
import { Button } from "../../../components/Button";
import { SearchInput } from "../../../components/SearchInput";
import type { ConversationState } from "../../../conversations/conversationState";
import { ChatListButton } from "./ChatListButton";
import { beginAccountNavigation } from "../../../navigation/accountNavigation";
import { useStudioGuardedAccountChange } from "../../../navigation/StudioDraftNavigationGuard";
import { buildStudioDestinationSearch, type StudioDestination } from "../../../navigation/studioNavigation";
import { isAccountSwitchingAllowed } from "../../../services/runtimeController/core";
import { useStatus } from "../../../status/useStatus";
import type { OrganizationChatTab } from "../../../workspace/useOrganizationChatTabs";
import type { useRecentChats, RecentChat } from "../useRecentChats";

type Picker = {
  tabs: readonly OrganizationChatTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
};

type RecentChatProps = {
  userId: string | null;
  feed: ReturnType<typeof useRecentChats>;
  mobile?: boolean;
  picker?: Picker;
  activeSpace?: {
    conversations: readonly Pick<ConversationState, "controllerId" | "visibility">[];
    tabs: readonly OrganizationChatTab[];
  };
  activeProjectId: string | null;
  visibleConversationId: string | null;
  onOpen: (destination: Extract<StudioDestination, { kind: "conversation" }>) => void;
};

const RECENT_LIMIT = 8;
type Row = { key: string; chat?: RecentChat; tab?: OrganizationChatTab };

function chatKey(chat: RecentChat) {
  return JSON.stringify([chat.account.userId, chat.projectId, chat.conversationId]);
}

// The feed uses visits to include older chats opened from elsewhere. On a
// persistent sidebar, only new activity should move a row under the pointer.
function desktopRows(chats: RecentChat[], openedExtra: string | null): Row[] {
  const rows: { key: string; chat: RecentChat }[] = [];
  let recentCount = 0;
  for (const chat of chats) {
    if (!openedExtra && recentCount >= RECENT_LIMIT && !chat.unread) continue;
    const key = chatKey(chat);
    // An older unread row can become read before its visit reaches the feed.
    // Keep it outside the eight while open so neither it nor row eight jumps.
    if (key !== openedExtra) {
      recentCount++;
      if (recentCount > RECENT_LIMIT && !chat.unread) continue;
    }
    rows.push({ key, chat });
  }
  return rows.sort((a, b) => b.chat.at - a.chat.at || a.key.localeCompare(b.key));
}

function mobileRows(chats: RecentChat[], userId: string | null, picker: Picker | undefined, previous: string[]) {
  // A local draft has no controller ID. Never match it by title or by a different login's ID.
  const tabs = new Map((picker?.tabs ?? []).map(tab => [
    tab.controllerId ? JSON.stringify([userId, tab.projectId, tab.controllerId]) : "draft:" + tab.id, tab,
  ]));
  const rows = new Map<string, Row>();
  const keep = new Set(previous);
  chats.forEach((chat, index) => {
    const key = chatKey(chat);
    const tab = tabs.get(key);
    if (tab || index < RECENT_LIMIT || chat.unread || keep.has(key)) rows.set(key, { key, chat, tab });
    tabs.delete(key);
  });
  const result: Row[] = [];
  for (const [key, tab] of tabs) {
    if (!previous.length && tab.id === picker?.activeId) result.push({ key, tab });
    else rows.set(key, { key, tab });
  }
  for (const key of previous) {
    const row = rows.get(key);
    if (row) result.push(row);
    rows.delete(key);
  }
  return result.concat([...rows.values()]);
}

function hasChatFilter(picker?: Picker) {
  return Boolean(picker && picker.tabs.length > 6);
}

/** Match the rows the sheet will actually show, including unpaired drafts. */
export function mobileChatPickerSize({ userId, feed, picker }: Pick<RecentChatProps, "userId" | "feed" | "picker">) {
  return {
    count: feed.loading || feed.unavailable ? undefined : mobileRows(feed.chats, userId, picker, []).length,
    filter: hasChatFilter(picker),
  };
}

export function StudioRecentChats({ userId, feed, mobile, activeProjectId, visibleConversationId, onOpen, picker, activeSpace }: RecentChatProps) {
  const { chats, loading, unavailable, refresh, revalidate } = feed;
  const { showStatus } = useStatus();
  const guard = useStudioGuardedAccountChange();
  const { key: visit } = useLocation();
  const [pending, setPending] = useState<string | null>(null);
  const request = useRef<symbol | null>(null);
  // A slow account check must never take the user away from a newer choice.
  useLayoutEffect(() => {
    setPending(null);
    return () => { request.current = null; };
  }, [visit, userId]);

  const searchId = useId();
  const [query, setQuery] = useState("");
  const filter = hasChatFilter(picker);
  const search = filter ? query.trim().toLocaleLowerCase() : "";
  // While a drawer is visible, update badges in place and append late responses.
  // Remember keys only. Revoked destinations disappear on the same render.
  const [order, setOrder] = useState<string[]>([]);
  const [extraKeys, setExtraKeys] = useState<string[]>([]);
  const selectedKey = JSON.stringify([userId, activeProjectId, visibleConversationId]);
  const openedExtra = extraKeys.includes(selectedKey) ? selectedKey : null;
  const rows = useMemo(() => mobile ? mobileRows(chats, userId, picker, order)
    : desktopRows(chats, openedExtra), [chats, mobile, openedExtra, order, picker, userId]);
  if (mobile && (rows.length !== order.length || rows.some((row, i) => row.key !== order[i]))) {
    setOrder(rows.map(row => row.key));
  }
  const visible = search ? rows.filter(({ chat, tab }) => [tab?.title, tab?.spaceName, chat?.title, chat?.projectName,
    chat?.account.email].some(text => text?.toLocaleLowerCase().includes(search))) : rows;

  const open = async ({ tab, chat, key }: Row) => {
    const latest = beginAccountNavigation();
    const id = Symbol();
    request.current = id;
    if (tab && picker) {
      setPending(null);
      picker.onSelect(tab.id);
      return;
    }
    if (!chat) return;
    const destination = { kind: "conversation", projectId: chat.projectId, conversationControllerId: chat.conversationId } as const;
    if (chat.account.userId === userId) {
      setPending(null);
      if (!mobile && key !== selectedKey) {
        // Navigation can be delayed or cancelled. Keep the current extra
        // until selection actually changes, plus at most the requested one.
        const next = openedExtra ? [openedExtra] : [];
        if (chats.indexOf(chat) >= RECENT_LIMIT) next.push(key);
        if (next.length || extraKeys.length) setExtraKeys(next);
      }
      onOpen(destination);
      return;
    }
    const current = () => latest() && id === request.current && isAccountSwitchingAllowed();
    setPending(key);
    try {
      if (current() && await revalidate(chat) && current()) {
        const path = "/studio" + buildStudioDestinationSearch("", destination);
        if (await switchAccount(chat.account, path, guard, { isCurrent: current, revalidate: () => revalidate(chat) })) return;
      }
    } catch {
      // A stale login and a revoked chat both leave the current workspace intact.
    } finally {
      if (id === request.current) setPending(null);
    }
    if (current()) {
      refresh();
      showStatus("Couldn’t open that chat. Check the account and try again.", "warning", 5000);
    }
  };

  return <>
    {filter ? <div className="mb-2 px-1">
      <SearchInput id={searchId} label="Filter chats" placeholder="Filter chats" className="min-h-11"
        inputTestId="mobile-chat-switcher-search" value={query} onChange={event => setQuery(event.target.value)} />
    </div> : null}
    <ul data-testid="sidebar-recent-chats" aria-label="Recent chats" aria-busy={loading || pending !== null}>
      {visible.map(row => {
        const { key, chat, tab } = row;
        const here = chat?.account.userId === userId;
        // Desktop tabs supply status only. Keep the authorized feed's title, selection and navigation.
        const local = chat && here && chat.projectId === activeProjectId ? activeSpace : undefined;
        const status = tab ?? local?.tabs.find(item => item.projectId === chat?.projectId && item.controllerId === chat.conversationId);
        const privateChat = local?.conversations.some(item => item.controllerId === chat?.conversationId && item.visibility === "private");
        const selected = tab ? tab.id === picker?.activeId : key === selectedKey;
        const account = !chat || here ? null : chat.account.email || "Other account";
        const title = tab?.title || chat?.title || "New chat";
        const spaceName = tab?.spaceName || chat?.projectName;
        const space = chat?.isPersonalHome && title === spaceName ? null : spaceName;
        // A tab can receive a reply before the feed refreshes. Hide the dot as soon as the desktop chat opens.
        const unread = Boolean((mobile || !selected) && (status?.badge || chat?.unread));
        return <li key={key}>
          <ChatListButton title={title} tab={status} privateChat={privateChat} space={space} account={account} selected={selected}
            testId={tab ? `mobile-navigation-chat-tab-${tab.id}` : "sidebar-recent-chat"}
            unread={unread} pending={pending === key} onPress={() => { void open(row); }} />
        </li>;
      })}
      {!visible.length && (search || !unavailable) ? <li className="px-2 py-2 text-xs text-slate-500 dark:text-slate-400">
        {search ? "No chats match your search." : loading ? "Loading chats…" : "No recent chats yet."}
      </li> : null}
    </ul>
    {unavailable ? <div role="status" className="flex items-center justify-between gap-1 px-2 text-xs text-slate-600 dark:text-slate-400">
      <span>{chats.length ? "Couldn’t load some chats." : "Couldn’t load chats."}</span>
      <Button variant="ghost" size="sm" data-testid="sidebar-recent-retry" onPress={refresh} className="shrink-0">Retry</Button>
    </div> : null}
  </>;
}
