import { focusChatAfterClick } from "./focusChatComposer";
import { useStudioListScrollIdentity, useStudioListState } from "../navigation/StudioListNavigation";
import { StudioPanelScrollContainer } from "../navigation/StudioPanelScrollContainer";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Check, Filter, Lock, MoreHoriz, Pin, Plus, Search, Trash, Xmark } from "iconoir-react";
import { MenuTrigger } from "react-aria-components";
import { IconButton } from "../components/Button";
import { EntityRow } from "../components/EntityRow";
import { Input } from "../components/Input";
import { LoadingStatus } from "../components/LoadingStatus";
import { TreeDisclosureButton, TreeRowMarkerSlot } from "../components/TreeDisclosureButton";
import { useConversations } from "../conversations/ConversationsProvider";
import { isEmptyConversationPlaceholder } from "../conversations/conversationState";
import { isToolRootThread } from "../conversations/conversationMetadata";
import type { ConversationLifecycleStatus } from "../conversations/ConversationsProvider";
import { MenuItemContent } from "../components/MenuItemContent";
import { StudioPopover } from "../components/aria/StudioPopover";
import { StudioMenu, StudioMenuItem, StudioMenuSeparator } from "../components/aria/StudioMenu";
import {
  PICKER_LIST_ROW_ACTIVE_CLASS,
  PICKER_LIST_ROW_GEOMETRY_CLASS,
  pickerListRowTextClassName,
} from "../components/listRowStyles";
import { DARK_DIVIDER_BORDER_CLASS } from "../theme/darkSurfaces";
import { SEMANTIC_TONE_CLASSES } from "../theme/semanticTones";
import { controllerClient } from "../sdk/instafy";
import { useStartConversationThread } from "./useStartConversationThread";
import { useWorkspaceUi } from "./useWorkspace";
import { useWorkspaceTabs } from "./WorkspaceTabsProvider";
import { useStatus } from "../status/useStatus";
import { statusBehavior } from "../status/statusBehavior";
import { useStudioDesktopLayout } from "../screens/studio/useStudioDesktopLayout";
import { DrawerHeader } from "../components/DrawerHeader";
import { SearchInput } from "../components/SearchInput";

type ChatListFilter = ConversationLifecycleStatus | "tools";

export interface ConversationHistoryTabProps {
  headerPortalTarget?: HTMLElement | null;
  renderMobileHeader?: (header: { title: string; actions: ReactNode }) => ReactNode;
  onRequestClose?: () => void;
  onStartNewConversation?: () => void;
}

export function ConversationHistoryTab({
  headerPortalTarget,
  renderMobileHeader,
  onRequestClose,
  onStartNewConversation,
}: ConversationHistoryTabProps = {}) {
  const {
    conversations,
    activeConversationId,
    setConversationLifecycleStatus,
    setConversationTitle,
    remoteConversationHistoryResolved,
  } = useConversations();
  const { conversationWorkspace, tabs, closeTab, keepTabOpen, openConversationTab, requestUrlPush } = useWorkspaceTabs();
  const { showStatus } = useStatus();
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const { requestConversationInvite } = useWorkspaceUi();
  const isLargeScreen = useStudioDesktopLayout();
  const startThread = useStartConversationThread(() => {
    if (!isLargeScreen) onRequestClose?.();
  });
  const compactDrawer = isLargeScreen;
  const externalHeader = isLargeScreen && !!headerPortalTarget;
  const collapsibleSearch = !isLargeScreen || externalHeader;
  const scrollIdentity = useStudioListScrollIdentity("chats");
  const [query, setQuery] = useStudioListState("chat-query", "", !isLargeScreen);
  // "tools": the active top-level threads a tool wrote (metadata.source, e.g. a site or script writing its own thread). They
  // are not the person's chats, so Active leaves them out. Once archived, hidden or trashed they are listed under that status
  // like any chat, so they keep the one restore path.
  const [filter, setFilter] = useStudioListState<ChatListFilter>("chat-filter", "active", !isLargeScreen);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);
  // A restored query must never filter the list behind a collapsed control.
  const showSearch = !collapsibleSearch || searchOpen || query.length > 0;
  const searchToggleLabel = showSearch
    ? query.length > 0 ? "Clear and close name filter" : "Close name filter"
    : "Filter chats by name";
  const closeSearch = () => {
    setQuery("");
    setSearchOpen(false);
    searchToggleRef.current?.focus();
  };
  const toggleSearch = () => {
    if (showSearch) {
      closeSearch();
      return;
    }
    // Mount and focus during the tap so native keyboards can open immediately.
    flushSync(() => setSearchOpen(true));
    searchInputRef.current?.focus({ preventScroll: true });
  };
  const [expanded, setExpanded] = useStudioListState<Record<string, boolean>>("chat-expanded", {}, !isLargeScreen);
  // Inline rename is only reachable through the row's "…" menu: the edit state
  // borrows the real Input look (border + focus ring) so it reads as editable,
  // while plain selection stays a fill around the complete row — see #139.
  const [rename, setRename] = useState<{ conversationId: string; draft: string } | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameIgnoreBlurRef = useRef(false);

  useEffect(() => {
    const renamingConversationId = rename?.conversationId;
    if (!renamingConversationId) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [rename?.conversationId]);

  const openConversationTabs = useMemo(() => {
    const conversationTabs = tabs.filter(
      (tab): tab is Extract<(typeof tabs)[number], { kind: "conversation" }> => tab.kind === "conversation"
    );
    const openIds = new Set(conversationTabs.map((tab) => tab.conversationId));
    const tabIdByConversationId = new Map(conversationTabs.map((tab) => [tab.conversationId, tab.id]));
    const previewIds = new Set(conversationTabs.filter((tab) => tab.preview).map((tab) => tab.conversationId));
    return { openIds, tabIdByConversationId, previewIds };
  }, [tabs]);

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

  const collectConversationSubtreeIds = useMemo(() => {
    const childrenById = conversationTreeIndex.childrenById;
    return (rootId: string): string[] => {
      const result: string[] = [];
      const stack: string[] = [rootId];
      const seen = new Set<string>();
      while (stack.length > 0) {
        const id = stack.pop();
        if (!id) {
          continue;
        }
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        result.push(id);
        const children = childrenById.get(id) ?? [];
        for (let index = children.length - 1; index >= 0; index -= 1) {
          stack.push(children[index]);
        }
      }
      return result;
    };
  }, [conversationTreeIndex.childrenById]);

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

  // The marker gutter exists for structure (disclosure arrows, nesting, the
  // private-chat lock). A flat list of public chats does not reserve that column.
  const showMarkerGutter = useMemo(
    () =>
      visibleRows.some((row) => {
        if (row.hasChildren || row.depth > 0) {
          return true;
        }
        const conversation = conversationTreeIndex.byId.get(row.id);
        return conversation?.visibility === "private";
      }),
    [conversationTreeIndex.byId, visibleRows],
  );

  const handleCloseConversationTab = (conversationId: string) => {
    const tabId = openConversationTabs.tabIdByConversationId.get(conversationId);
    if (!tabId) {
      return;
    }
    closeTab(tabId);
  };

  const counts = useMemo(() => {
    const totals: Record<ChatListFilter, number> = {
      active: 0,
      archived: 0,
      hidden: 0,
      deleted: 0,
      tools: 0,
    };
    conversations.forEach((conversation) => {
      totals[conversation.lifecycleStatus === "active" && isToolRootThread(conversation) ? "tools" : conversation.lifecycleStatus] += 1;
    });
    return totals;
  }, [conversations]);

  const filterOptions = useMemo(
    () => [
      { value: "active" as const, label: "Active", count: counts.active, title: "Chats" },
      { value: "archived" as const, label: "Archived", count: counts.archived, title: "Archived chats" },
      { value: "hidden" as const, label: "Hidden", count: counts.hidden, title: "Hidden chats" },
      { value: "deleted" as const, label: "Trash", count: counts.deleted, title: "Trash" },
      // Only offered when a tool has written a thread (or the filter is already on).
      ...(counts.tools > 0 || filter === "tools"
        ? [{ value: "tools" as const, label: "From tools", count: counts.tools, title: "From tools" }]
        : []),
    ],
    [counts.active, counts.archived, counts.hidden, counts.deleted, counts.tools, filter],
  );
  const selectedFilter = filterOptions.find((option) => option.value === filter) ?? filterOptions[0];
  const hasStatusFilter = filter !== "active";

  const handleConversationLifecycleChange = (
    conversationId: string,
    nextStatus: ConversationLifecycleStatus,
    options?: { confirmDelete?: boolean }
  ) => {
    const conversation = conversations.find((entry) => entry.localId === conversationId) ?? null;
    if (!conversation) {
      return;
    }
    if (conversation.lifecycleStatus === nextStatus) {
      return;
    }

    if (options?.confirmDelete && typeof window !== "undefined") {
      const confirmed = window.confirm("Delete this conversation? You can restore it from Trash.");
      if (!confirmed) {
        return;
      }
    }

    const subtreeIds = collectConversationSubtreeIds(conversationId);
    const previousStatuses = new Map<string, ConversationLifecycleStatus>();
    subtreeIds.forEach((id) => {
      const entry = conversations.find((candidate) => candidate.localId === id) ?? null;
      if (entry) {
        previousStatuses.set(id, entry.lifecycleStatus);
      }
    });

    if (nextStatus === "archived" || nextStatus === "hidden" || nextStatus === "deleted") {
      subtreeIds.forEach((id) => handleCloseConversationTab(id));
    }

    subtreeIds.forEach((id) => setConversationLifecycleStatus(id, nextStatus));

    const nextLabel =
      nextStatus === "archived"
        ? "Archived conversation."
        : nextStatus === "hidden"
          ? "Hidden conversation."
          : nextStatus === "deleted"
            ? "Moved conversation to Trash."
            : "Restored conversation.";

    const affectedLabel = subtreeIds.length > 1 ? ` (${subtreeIds.length - 1} thread${subtreeIds.length === 2 ? "" : "s"})` : "";

    // The offer expires independently of reading time; lifecycle metadata does not.
    const undoExpiresAt = Date.now() + 6000;
    showStatus(`${nextLabel}${affectedLabel}`, nextStatus === "deleted" ? "warning" : "info", 6000, {
      behavior: statusBehavior.deadline(undoExpiresAt),
      actionLabel: "Undo",
      onAction: () => {
        if (Date.now() >= undoExpiresAt) return;
        previousStatuses.forEach((status, id) => {
          if (conversationsRef.current.find((entry) => entry.localId === id)?.lifecycleStatus === nextStatus) {
            setConversationLifecycleStatus(id, status);
          }
        });
      }
    });
  };

  const beginRename = (conversationId: string) => {
    const conversation = conversations.find((entry) => entry.localId === conversationId) ?? null;
    if (!conversation) {
      return;
    }
    renameIgnoreBlurRef.current = false;
    setRename({ conversationId, draft: conversation.title });
  };

  const cancelRename = (options?: { ignoreBlur?: boolean }) => {
    if (options?.ignoreBlur) {
      renameIgnoreBlurRef.current = true;
    }
    setRename(null);
  };

  const commitRename = async () => {
    if (!rename) {
      return;
    }
    const nextTitle = rename.draft.trim();
    if (!nextTitle) {
      showStatus("Conversation name can't be empty.", "error", 4000);
      return;
    }
    const conversation = conversations.find((entry) => entry.localId === rename.conversationId) ?? null;
    if (!conversation) {
      setRename(null);
      return;
    }
    if (nextTitle === conversation.title) {
      setRename(null);
      return;
    }

    const previousTitle = conversation.title;
    setConversationTitle(conversation.localId, nextTitle);
    renameIgnoreBlurRef.current = false;
    setRename(null);

    if (!conversation.controllerId) {
      return;
    }

    const updated = await controllerClient.conversations.updateMetadata({
      conversationId: conversation.controllerId,
      metadata: { title: nextTitle },
    });

    if (!updated) {
      setConversationTitle(conversation.localId, previousTitle);
      showStatus("Unable to rename conversation. Try again.", "error", 4000);
    }
  };

  const handleRenameBlur = () => {
    if (renameIgnoreBlurRef.current) {
      renameIgnoreBlurRef.current = false;
      return;
    }
    void commitRename();
  };

  const statusFilterControl = (
    <MenuTrigger isOpen={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
      <IconButton
        variant="ghost"
        size="sm"
        radius="lg"
        aria-label={`Filter chats: ${selectedFilter.label}`}
        title={`Filter chats: ${selectedFilter.label}`}
        data-testid="conversation-history-filter"
        tone="muted"
      >
        <span className="relative h-4 w-4">
          <Filter className="h-4 w-4" aria-hidden="true" />
          {hasStatusFilter ? (
            <span
              aria-hidden="true"
              data-testid="conversation-history-filter-indicator"
              className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-primary-500"
            />
          ) : null}
        </span>
      </IconButton>
      <StudioPopover placement="bottom end" layout="menu">
        <StudioMenu
          aria-label="Show chats"
          selectionMode="single"
          selectedKeys={new Set([filter])}
          onAction={(key) => {
            const selected = filterOptions.find((option) => option.value === key);
            if (selected) {
              setFilter(selected.value);
            }
            setFilterMenuOpen(false);
          }}
        >
          {filterOptions.map((option) => (
            <StudioMenuItem
              key={option.value}
              id={option.value}
              textValue={`${option.label} (${option.count})`}
            >
              <MenuItemContent end={option.value === filter ? <Check aria-hidden="true" /> : undefined}>
                {option.label} ({option.count})
              </MenuItemContent>
            </StudioMenuItem>
          ))}
        </StudioMenu>
      </StudioPopover>
    </MenuTrigger>
  );

  const headerActions = (
    <>
      {collapsibleSearch ? <>
        <IconButton
          ref={searchToggleRef}
          variant={showSearch ? "secondary" : "ghost"}
          size="sm"
          radius="full"
          aria-label={searchToggleLabel}
          title={searchToggleLabel}
          aria-expanded={showSearch}
          aria-controls={showSearch ? "conversation-history-search" : undefined}
          onPress={toggleSearch}
          data-testid="conversation-history-search-toggle"
          tone="muted"
        >
          <Search className="h-4 w-4" aria-hidden="true" />
        </IconButton>
        {statusFilterControl}
      </> : null}
      {onStartNewConversation ? (
        <IconButton
          variant="ghost"
          size="sm"
          radius="full"
          aria-label="New chat"
          title="New chat"
          onPress={() => {
            setFilter("active");
            setQuery("");
            setSearchOpen(false);
            onStartNewConversation();
            if (!isLargeScreen) {
              onRequestClose?.();
            }
          }}
          data-testid="conversation-history-new-chat"
          tone="muted"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
        </IconButton>
      ) : null}
      {isLargeScreen && onRequestClose ? (
        <IconButton
          variant="ghost"
          size="sm"
          radius="full"
          aria-label="Close chat history"
          title="Close chat history"
          onPress={onRequestClose}
          data-testid="conversation-history-close"
          tone="muted"
        >
          <Xmark className="h-4 w-4" aria-hidden="true" />
        </IconButton>
      ) : null}
    </>
  );
  const mobileTitle = filter === "active" ? "Chats" : selectedFilter.label;
  const mobileHeader = !isLargeScreen && renderMobileHeader
    ? renderMobileHeader({ title: mobileTitle, actions: headerActions })
    : null;

  const header = mobileHeader ?? <DrawerHeader
    portalTarget={externalHeader ? headerPortalTarget : null}
    title={isLargeScreen ? selectedFilter.title : mobileTitle}
    titleAs="h2" frame="rail" actions={headerActions}
  />;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-testid="conversation-history-panel">
      {externalHeader ? header : null}
      <div className={`shrink-0 ${(!externalHeader && !mobileHeader) || showSearch ? `border-b border-slate-200/70 ${DARK_DIVIDER_BORDER_CLASS}` : ""} ${showSearch ? externalHeader ? "py-3" : "pb-3" : ""}`}>
        {!externalHeader ? header : null}
        {showSearch ? <div className="relative mx-4">
          <SearchInput
            ref={searchInputRef}
            id="conversation-history-search"
            label="Filter chats by name"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (collapsibleSearch && event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
              }
            }}
            placeholder="Filter by name"
            size="md"
            radius="xl"
            className={`pointer-coarse:min-h-12 ${compactDrawer ? externalHeader ? "min-h-10" : "pr-12 min-h-10" : "min-h-12"}`}
            data-testid="conversation-history-search"
          />
          {!collapsibleSearch ? <div className="absolute right-1 top-1/2 -translate-y-1/2">
            {statusFilterControl}
          </div> : null}
        </div> : null}
      </div>

      <StudioPanelScrollContainer identity={!isLargeScreen && scrollIdentity ? JSON.stringify([scrollIdentity, query, filter]) : null} ready={!historyPending} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {historyPending ? (
          <div
            className="flex h-full items-center justify-center px-4 py-10"
            data-testid="conversation-history-loading"
          >
            <LoadingStatus>Loading conversations…</LoadingStatus>
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="flex h-full items-center justify-center px-4 py-10">
            <span className="text-sm text-slate-500 dark:text-slate-400">No conversations found.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-1" data-testid="conversation-history-list">
            {visibleRows.map((row) => {
              const conversation = conversationTreeIndex.byId.get(row.id) ?? null;
              if (!conversation) {
                return null;
              }
              const isOpen = openConversationTabs.openIds.has(conversation.localId);
              const isActive = conversation.localId === activeConversationId;
              const isDeleted = conversation.lifecycleStatus === "deleted";
              const openConversation = () => {
                if (isDeleted) {
                  return;
                }
                const shouldPush = conversation.localId !== activeConversationId;
                if (shouldPush) {
                  requestUrlPush();
                }
                focusChatAfterClick();
                openConversationTab(conversation.localId, { preview: true, restoreWorkspace: conversationWorkspace });
                if (!isLargeScreen) {
                  onRequestClose?.();
                }
              };
              const leadingMarker = showMarkerGutter ? (
                <TreeRowMarkerSlot depth={row.depth} className="max-[900px]:h-11 max-[900px]:w-11 pointer-coarse:h-11 pointer-coarse:w-11">
                  {row.hasChildren ? (
                    <TreeDisclosureButton
                      expanded={row.expanded}
                      label={row.expanded ? "Collapse threads" : "Expand threads"}
                      title={row.expanded ? "Collapse threads" : "Expand threads"}
                      testId="conversation-history-toggle"
                      className="max-[900px]:h-11 max-[900px]:w-11 pointer-coarse:h-11 pointer-coarse:w-11 [&>svg]:h-4 [&>svg]:w-4"
                      onPress={() => {
                        setExpanded((current) => ({
                          ...current,
                          [conversation.localId]: !current[conversation.localId],
                        }));
                      }}
                    />
                  ) : conversation.visibility === "private" ? (
                    <Lock className={!compactDrawer ? "h-5 w-5 text-slate-400 dark:text-slate-500" : "h-4 w-4 text-slate-400 dark:text-slate-500"} aria-hidden="true" />
                  ) : null}
                </TreeRowMarkerSlot>
              ) : null;
              if (rename?.conversationId === conversation.localId) {
                return (
                  <div
                    key={conversation.localId}
                    className="flex min-w-0 items-center"
                    data-testid="conversation-history-rename-row"
                  >
                    {leadingMarker ? <div className="flex shrink-0 items-center">{leadingMarker}</div> : null}
                    <Input
                      ref={renameInputRef}
                      value={rename.draft}
                      onChange={(event) => setRename({ ...rename, draft: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void commitRename();
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          cancelRename({ ignoreBlur: true });
                        }
                      }}
                      onBlur={handleRenameBlur}
                      size="sm"
                      radius="xl"
                      tone="default"
                      aria-label={`Rename ${conversation.title}`}
                      data-testid="conversation-history-rename-input"
                    />
                  </div>
                );
              }
              return (
                <EntityRow
                  key={conversation.localId}
                  containerClassName={[
                    "group/history-row !gap-0 rounded-xl pr-1 transition-colors",
                    isActive
                      ? PICKER_LIST_ROW_ACTIVE_CLASS
                      : "hover:bg-slate-50 dark:hover:bg-[var(--color-studio-dark-rail-hover)]",
                  ].join(" ")}
                  surface="plain"
                  leadingAccessory={leadingMarker}
                  title={conversation.title}
                  pressable
                  selected={isActive}
                  density="compact"
                  onPress={() => openConversation()}
                  isDisabled={isDeleted}
                  data-testid="conversation-history-item"
                  data-conversation-id={conversation.localId}
                  aria-current={isActive ? "page" : undefined}
                  titleClassName={isDeleted ? "!font-normal line-through !text-slate-400 dark:!text-slate-500" : pickerListRowTextClassName(isActive)}
                  end={
                    // A conversation a schedule opens says so; nothing else changes.
                    conversation.threadKind === "automation" ? (
                      <span className="text-xs text-slate-500 dark:text-slate-400">Scheduled</span>
                    ) : undefined
                  }
                  className={
                    [
                      PICKER_LIST_ROW_GEOMETRY_CLASS,
                      showMarkerGutter ? "!pl-1" : "!pl-3.5",
                      "!border-0 !bg-transparent !rounded-xl !py-2",
                      isDeleted ? "opacity-70" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")
                  }
                  trailingAction={
                    <div className="flex items-center gap-1">
                      <div
                        onClick={(event) => {
                          event.stopPropagation();
                        }}
                        onKeyDown={(event) => {
                          event.stopPropagation();
                        }}
                      >
                        <MenuTrigger>
                          <IconButton
                            variant="ghost"
                            radius="full"
                            size="sm"
                            aria-label={`Manage ${conversation.title}`}
                            data-testid={`conversation-history-menu-${conversation.localId}`}
                            title={`Manage ${conversation.title}`}
                            tone="muted"
                          >
                            <MoreHoriz className="h-4 w-4" aria-hidden="true" />
                          </IconButton>
                          <StudioPopover placement="left top" layout="menu">
                            <StudioMenu
                              aria-label="Conversation actions"
                              onAction={(key) => {
                                const action = String(key);
                                if (action === "new-thread") {
                                  void startThread(conversation.localId);
                                } else if (action === "invite") {
                                  requestUrlPush();
                                  openConversationTab(conversation.localId);
                                  requestConversationInvite(conversation.localId);
                                  if (!isLargeScreen) onRequestClose?.();
                                } else if (action === "keep-open") {
                                  const tabId = openConversationTabs.tabIdByConversationId.get(conversation.localId);
                                  if (tabId) keepTabOpen(tabId);
                                } else if (action === "close-tab") {
                                  handleCloseConversationTab(conversation.localId);
                                } else if (action === "rename") {
                                  beginRename(conversation.localId);
                                } else if (action === "restore") {
                                  handleConversationLifecycleChange(conversation.localId, "active");
                                } else if (action === "archive") {
                                  handleConversationLifecycleChange(conversation.localId, "archived");
                                } else if (action === "hide") {
                                  handleConversationLifecycleChange(conversation.localId, "hidden");
                                } else if (action === "delete") {
                                  handleConversationLifecycleChange(conversation.localId, "deleted", {
                                    confirmDelete: true,
                                  });
                                }
                              }}
                            >
                              {conversation.lifecycleStatus !== "deleted" ? (
                                <StudioMenuItem id="new-thread" data-testid="conversation-history-menu-new-thread">
                                  <MenuItemContent>New thread</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {conversation.visibility === "private" && conversation.lifecycleStatus !== "deleted" ? (
                                <StudioMenuItem id="invite" data-testid="conversation-history-menu-invite">
                                  <MenuItemContent>Invite teammate…</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {!conversationWorkspace && openConversationTabs.previewIds.has(conversation.localId) ? (
                                <StudioMenuItem id="keep-open" data-testid="conversation-history-menu-keep-open">
                                  <MenuItemContent start={<Pin aria-hidden="true" />}>Keep open</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {!conversationWorkspace && isOpen ? (
                                <StudioMenuItem id="close-tab" data-testid="conversation-history-menu-close-tab">
                                  <MenuItemContent start={<Xmark aria-hidden="true" />}>Close tab</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {conversation.lifecycleStatus !== "deleted" ? (
                                <StudioMenuItem id="rename" data-testid="conversation-history-menu-rename">
                                  <MenuItemContent>Rename</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {conversation.lifecycleStatus === "archived" ||
                              conversation.lifecycleStatus === "hidden" ||
                              conversation.lifecycleStatus === "deleted" ? (
                                <StudioMenuItem id="restore">
                                  <MenuItemContent>Restore</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {conversation.lifecycleStatus !== "archived" && conversation.lifecycleStatus !== "deleted" ? (
                                <StudioMenuItem id="archive">
                                  <MenuItemContent>Archive</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              {conversation.lifecycleStatus !== "hidden" && conversation.lifecycleStatus !== "deleted" ? (
                                <StudioMenuItem id="hide">
                                  <MenuItemContent>Hide</MenuItemContent>
                                </StudioMenuItem>
                              ) : null}
                              <StudioMenuSeparator />
                              {conversation.lifecycleStatus === "deleted" ? (
                                <StudioMenuItem id="delete-forever" isDisabled>
                                  <MenuItemContent start={<Trash aria-hidden="true" />}>Delete forever (soon)</MenuItemContent>
                                </StudioMenuItem>
                              ) : (
                                <StudioMenuItem id="delete">
                                  <MenuItemContent
                                    start={<Trash aria-hidden="true" />}
                                    textClassName={SEMANTIC_TONE_CLASSES.danger.text}
                                  >
                                    Delete…
                                  </MenuItemContent>
                                </StudioMenuItem>
                              )}
                            </StudioMenu>
                          </StudioPopover>
                        </MenuTrigger>
                      </div>
                    </div>
                  }
                />
              );
            })}
          </div>
        )}
      </StudioPanelScrollContainer>
    </div>
  );
}
