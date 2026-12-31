import { useState } from "react";
import { TreeDisclosureButton } from "../../../components/TreeDisclosureButton";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { useConversationRows } from "../../../workspace/useConversationRows";
import type { OrganizationChatTab } from "../../../workspace/useOrganizationChatTabs";
import type { RecentChat } from "../useRecentChats";
import { ChatListButton } from "./ChatListButton";

export function StudioSpaceChats({ userId, projectId, recent, tabs, onOpen }: {
  userId: string | null;
  projectId: string;
  recent: readonly RecentChat[];
  tabs: readonly OrganizationChatTab[];
  onOpen: (conversationId: string) => void;
}) {
  const { conversations, activeConversationId, remoteConversationHistoryResolved, projectKey } = useConversations();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const { conversationTreeIndex, visibleRows, historyPending } = useConversationRows({
    conversations, activeConversationId, remoteConversationHistoryResolved, expanded,
  });
  // During a switch the provider can still hold the previous space for one commit.
  const loading = projectKey !== projectId || historyPending;
  const openTabs = new Map(tabs.filter(tab => tab.projectId === projectId).map(tab => [tab.conversationId, tab]));
  const unread = new Set(recent.filter(chat => chat.unread && chat.account.userId === userId && chat.projectId === projectId)
    .map(chat => chat.conversationId));

  return <ul data-testid="sidebar-space-chats" aria-label="Space chats" aria-busy={loading}>
    {loading || !visibleRows.length ? <li className="px-2 py-2 text-xs text-slate-500 dark:text-slate-400">
      {loading ? "Loading chats…" : "No active chats yet."}
    </li> : visibleRows.map(({ id, depth, hasChildren, expanded: open }) => {
      const chat = conversationTreeIndex.byId.get(id);
      if (!chat) return null;
      const tab = openTabs.get(id);
      const selected = id === activeConversationId;
      return <li key={id} className="flex items-center" style={{ paddingInlineStart: Math.min(depth, 5) * 16 }}>
        {hasChildren ? <TreeDisclosureButton expanded={open} label={open ? "Collapse threads" : "Expand threads"}
          className="h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11"
          onPress={() => setExpanded(current => ({ ...current, [id]: !current[id] }))} /> : null}
        <ChatListButton testId="sidebar-space-chat" title={chat.title || "New chat"} selected={selected} tab={tab}
          privateChat={chat.visibility === "private"} onPress={() => onOpen(id)}
          unread={Boolean(tab?.badge || (!selected && chat.controllerId && unread.has(chat.controllerId)))} />
      </li>;
    })}
  </ul>;
}
