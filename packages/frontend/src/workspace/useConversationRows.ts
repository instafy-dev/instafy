import { useMemo } from "react";
import type { ConversationLifecycleStatus, ConversationState } from "../conversations/ConversationsProvider";
import { isEmptyConversationPlaceholder } from "../conversations/conversationState";
import { isToolRootThread } from "../conversations/conversationMetadata";

export type ChatListFilter = ConversationLifecycleStatus | "tools";

/** The space picker and full history share ordering, lifecycle and thread visibility. */
export function useConversationRows({
  conversations, activeConversationId, remoteConversationHistoryResolved, expanded, query = "", filter = "active",
}: {
  conversations: readonly ConversationState[];
  activeConversationId: string | null;
  remoteConversationHistoryResolved: boolean;
  expanded: Record<string, boolean>;
  query?: string;
  filter?: ChatListFilter;
}) {
  const conversationTreeIndex = useMemo(() => {
    const byId = new Map(conversations.map((conversation) => [conversation.localId, conversation] as const));
    const indexById = new Map(conversations.map((conversation, index) => [conversation.localId, index] as const));
    const localIdByControllerId = new Map<string, string>();
    conversations.forEach((conversation) => {
      if (conversation.controllerId) {
        localIdByControllerId.set(conversation.controllerId, conversation.localId);
      }
    });
    const childrenById = new Map<string, string[]>();
    const parentLocalIdById = new Map<string, string | null>();

    conversations.forEach((conversation) => {
      const parentControllerId = conversation.parentConversationId;
      if (!parentControllerId) {
        parentLocalIdById.set(conversation.localId, null);
        return;
      }
      const parentLocalId = localIdByControllerId.get(parentControllerId) ?? null;
      if (!parentLocalId || parentLocalId === conversation.localId) {
        parentLocalIdById.set(conversation.localId, null);
        return;
      }
      parentLocalIdById.set(conversation.localId, parentLocalId);
      const existing = childrenById.get(parentLocalId) ?? [];
      existing.push(conversation.localId);
      childrenById.set(parentLocalId, existing);
    });

    childrenById.forEach((children, parentId) => {
      const sorted = [...children].sort((a, b) => {
        const aIndex = indexById.get(a) ?? Number.POSITIVE_INFINITY;
        const bIndex = indexById.get(b) ?? Number.POSITIVE_INFINITY;
        return aIndex - bIndex;
      });
      childrenById.set(parentId, sorted);
    });

    const roots = conversations
      .filter((conversation) => {
        return parentLocalIdById.get(conversation.localId) === null;
      })
      .map((conversation) => conversation.localId)
      .sort((a, b) => {
        const aIndex = indexById.get(a) ?? Number.POSITIVE_INFINITY;
        const bIndex = indexById.get(b) ?? Number.POSITIVE_INFINITY;
        return aIndex - bIndex;
      });

    return { byId, childrenById, roots, parentLocalIdById };
  }, [conversations]);

  const activeThreadPath = useMemo(() => {
    const path = new Set<string>();
    if (!activeConversationId) {
      return path;
    }
    let current: string | null = activeConversationId;
    while (current) {
      if (path.has(current)) {
        break;
      }
      path.add(current);
      const parentConversationId: string | null = conversationTreeIndex.parentLocalIdById.get(current) ?? null;
      current = parentConversationId && parentConversationId !== current ? parentConversationId : null;
    }
    return path;
  }, [activeConversationId, conversationTreeIndex.parentLocalIdById]);

  type ConversationTreeNode = { id: string; children: ConversationTreeNode[] };

  const filteredTree = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const { byId, childrenById, roots } = conversationTreeIndex;

    const walk = (id: string, depth: number): ConversationTreeNode | null => {
      const conversation = byId.get(id) ?? null;
      if (!conversation) {
        return null;
      }
      // An active tool root thread is listed under "From tools" instead of Active; a nested one stays with its chat.
      const listedStatus: ChatListFilter =
        conversation.lifecycleStatus === "active" && isToolRootThread(conversation) ? "tools" : conversation.lifecycleStatus;
      const childStatus = filter === "tools" ? "active" : filter;
      if (depth === 0 ? listedStatus !== filter : conversation.lifecycleStatus !== childStatus) {
        return null;
      }
      const nextChildren = (childrenById.get(id) ?? [])
        .map((childId) => walk(childId, depth + 1))
        .filter((child): child is ConversationTreeNode => child !== null);
      const matches = needle.length === 0 ? true : conversation.title.toLowerCase().includes(needle);
      if (needle.length > 0 && !matches && nextChildren.length === 0) {
        return null;
      }
      return { id, children: nextChildren };
    };

    return roots.map((id) => walk(id, 0)).filter((node): node is ConversationTreeNode => node !== null);
  }, [conversationTreeIndex, filter, query]);

  const visibleRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const forceExpand = needle.length > 0;
    const rows: Array<{ id: string; depth: number; hasChildren: boolean; expanded: boolean }> = [];

    const walk = (node: ConversationTreeNode, depth: number) => {
      const isExpanded = forceExpand || activeThreadPath.has(node.id) || Boolean(expanded[node.id]);
      rows.push({
        id: node.id,
        depth,
        hasChildren: node.children.length > 0,
        expanded: isExpanded
      });
      if (node.children.length === 0 || !isExpanded) {
        return;
      }
      node.children.forEach((child) => walk(child, depth + 1));
    };

    filteredTree.forEach((node) => walk(node, 0));
    return rows;
  }, [activeThreadPath, expanded, filteredTree, query]);

  // A space we have not opened yet starts with a single local placeholder
  // while its real conversations are still being fetched. Listing that
  // placeholder — or worse, "No conversations found." — makes an org the
  // viewer does have chats in look empty until they reload.
  const historyPending = useMemo(
    () => !remoteConversationHistoryResolved && conversations.every(isEmptyConversationPlaceholder),
    [conversations, remoteConversationHistoryResolved],
  );

  return { conversationTreeIndex, visibleRows, historyPending };
}
