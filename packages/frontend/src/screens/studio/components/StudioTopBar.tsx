import { Capacitor } from "@capacitor/core";
import { isWorkspacePreviewTab } from "../../../workspace/workspacePreviewTabs";
import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { desktopTitleBarFree } from "../../../lib/desktopShell";
import { DialogTrigger } from "react-aria-components";
import {
  ChatLines,
  Cube,
  Clock,
  ClockRotateRight,
  Link,
  MoreHoriz,
  NavArrowLeft,
  NavArrowRight,
  NavArrowUp,
  Pin,
  Search,
  SidebarExpand,
  Xmark
} from "iconoir-react";
import { StudioHistoryControls, studioHistoryControlsAvailable } from "../../../navigation/StudioHistoryControls";
import { Button, IconButton } from "../../../components/Button";
import { Badge } from "../../../components/Badge";
import { Text } from "../../../components/Text";
import { StudioEntryLabel } from "../../../components/StudioEntryFrame";
import { OctoMark } from "../../../components/OctoMark";
import { StudioDialogPopover } from "../../../components/aria/StudioPopover";
import { useProfile } from "../../../profile/ProfileProvider";
import { HumanAvatar } from "../../../components/HumanAvatar";
import { getOrgInitials } from "../../../org/orgNaming";
import { useAuth } from "../../../providers/AuthProvider";
import { MobileStudioNavigationHeader, type MobilePageHeader } from "./MobileStudioNavigationHeader";
import type { StudioHistory } from "../../../navigation/useStudioHistory";
import { useNativeBackButtonAction } from "../../../native/useNativeBackButtonAction";
import { useProject } from "../../../projects/useProject";
import { useProjects } from "../../../projects/useProjects";
import { NO_SPACE_OPEN_NAME, spaceDisplayName } from "../../../projects/spaceName";
import { useRuntime } from "../../../runtime/useRuntime";
import { isUUID } from "../../../utils/uuid";
import { ConversationQuickTabs } from "../../../workspace/ConversationQuickTabs";
import { WorkspaceTabs } from "../../../workspace/WorkspaceTabs";
import { unreadBadgeLabel } from "../../../workspace/workspaceTabFactories";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { useConversations } from "../../../conversations/ConversationsProvider";
import { isDefaultConversationTitle } from "../../../conversations/conversationAutoTitle";
import {
  desktopSpeechTunnelBridgeAvailable,
  readDesktopSpeechTunnelStatus,
  type DesktopSpeechTunnelBridgeStatus,
} from "../../../desktop/voiceTunnel/client";
import {
  desktopVoiceHostBridgeAvailable,
  readDesktopVoiceHostStatus,
  type DesktopVoiceHostBridgeStatus,
} from "../../../desktop/voiceHost/client";
import { describeDesktopVoiceStatusSummary } from "../../../desktop/voiceStatusSummary";
import {
  DARK_CANVAS_CLASS,
  DARK_CONTROL_HOVER_CLASS,
  DARK_DIVIDER_BORDER_CLASS,
  DARK_RAIL_BG_CLASS,
  DARK_RAIL_BLUR_BG_CLASS,
  DARK_RAIL_HOVER_CLASS,
  DARK_RAIL_MUTED_BG_CLASS,
} from "../../../theme/darkSurfaces";
import { useWorkspaceControls } from "../workspaceControls";
import { useStudioNavigationPosture } from "../useStudioNavigationPosture";
import { StudioNewChatButton } from "./StudioNewChatButton";
import { ConversationRoster } from "./ConversationRoster";
import { EMPTY_CHAT_PARTICIPANTS_SNAPSHOT, useChatParticipantsSnapshot } from "./chatParticipantsStore";

const COMPACT_TAB_SELECTOR_CLASS =
  "h-10 min-w-0 justify-between gap-2 rounded-xl !border-transparent !bg-slate-100 px-2.5 !text-slate-950 hover:!bg-slate-100 data-[hovered]:!bg-slate-100 focus-visible:ring-primary-600 focus-visible:ring-offset-white max-[375px]:min-h-11 dark:!bg-white/[0.06] dark:!text-slate-50 dark:hover:!bg-white/[0.09] dark:data-[hovered]:!bg-white/[0.09] dark:focus-visible:ring-primary-400 dark:focus-visible:ring-offset-[var(--color-studio-dark-rail)]";

export interface StudioTopBarProps {
  newChatInSidebar?: boolean;
  contextHeaderAbove?: boolean;
  inlineDesktop?: boolean;
  history?: StudioHistory;
  mobilePageHeader?: MobilePageHeader;
  compactMobileContext?: {
    onSearch: () => void;
    searchTriggerRef: RefObject<HTMLButtonElement | null>;
  };
  mobileNavigation?: {
    openingChat?: boolean;
    history: StudioHistory;
    visitKey: string;
    onOpenPicker: () => void;
    onOpenRecent?: () => void;
    onSwitchSpace?: () => void;
  };
}

export function StudioTopBar({ history, mobileNavigation, mobilePageHeader, compactMobileContext, newChatInSidebar = false, contextHeaderAbove = false, inlineDesktop = false }: StudioTopBarProps = {}) {
  const {
    activeProjectName,
    onStartNewConversation,
    showChatActions = false,
    onToggleSidebar,
    sidebarOpen,
    onOpenProjectSettings,
    onOpenProfileSettings,
    onOpenHome,
    onManageSpaceConnections,
    onOpenTeamSwitcher,
    onNavigateBack,
    navigationPage = "workspace",
    activeTeamName,
    activeTeamAvatarUrl,
    organizationChatTabs,
    onOpenChatNavigation,
    onBrowseChats,
    topbarLocationOverride,
  } = useWorkspaceControls();
  const { activeProjectId, projectList } = useProjects();
  const { user } = useAuth();
  const currentUserId = user?.id ?? null;
  const { projectAccessBlocked } = useProject();
  const { profile } = useProfile();

  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [desktopVoiceHostStatus, setDesktopVoiceHostStatus] = useState<DesktopVoiceHostBridgeStatus | null>(null);
  const [desktopSpeechTunnelStatus, setDesktopSpeechTunnelStatus] = useState<DesktopSpeechTunnelBridgeStatus | null>(null);
  const [desktopVoiceStatusLoading, setDesktopVoiceStatusLoading] = useState(false);

  const { conversationWorkspace, conversationTabsRestored, tabs: workspaceTabs, activeTabId, focusTab, closeTab, keepTabOpen, requestUrlPush, openConversationTab } = useWorkspaceTabs();
  const { conversations, activeConversationId, remoteConversationHistoryResolved,
    remoteConversationHistoryError, projectKey: conversationsProjectKey } = useConversations();
  const participantsSnapshot = useChatParticipantsSnapshot();
  const { runtime } = useRuntime();
  const controllerProjectMissing = runtime.controllerProjectMissing || projectAccessBlocked;
  const shouldShowNewChat = !newChatInSidebar && showChatActions && Boolean(onStartNewConversation);
  const { isLargeScreen, showTouchBottomDock } = useStudioNavigationPosture();
  const hasCompactNavigation = !isLargeScreen && Boolean(mobileNavigation);
  const isGlobalPage = navigationPage !== "workspace";
  const globalHistoryAvailable = !isLargeScreen && isGlobalPage && showTouchBottomDock &&
    Boolean(mobileNavigation?.history.canGoBack || mobileNavigation?.history.canGoForward);
  useNativeBackButtonAction(globalHistoryAvailable && historyMenuOpen, () => setHistoryMenuOpen(false));

  useEffect(() => {
    setHistoryMenuOpen(false);
    if (hasCompactNavigation) setTabMenuOpen(false);
  }, [activeProjectId, currentUserId, hasCompactNavigation, mobileNavigation?.visitKey, navigationPage, showTouchBottomDock]);

  const activeWorkspaceTab = useMemo(() => {
    if (!activeTabId) {
      return null;
    }
    return workspaceTabs.find((tab) => tab.id === activeTabId) ?? null;
  }, [activeTabId, workspaceTabs]);
  const activeConversation = useMemo(() => {
    if (activeWorkspaceTab?.kind !== "conversation") {
      return null;
    }
    return conversations.find((conversation) => conversation.localId === activeWorkspaceTab.conversationId) ?? null;
  }, [activeWorkspaceTab, conversations]);
  // With its space deleted, the chat list can stay keyed to it (the URL or
  // the last access check still names it); a back button would open there.
  const conversationsSpaceRemoved = isUUID(conversationsProjectKey)
    && !projectList.some((project) => project.id === conversationsProjectKey);
  const returnConversation = conversationWorkspace && !conversationsSpaceRemoved
    && activeWorkspaceTab?.kind !== "conversation" && !activeWorkspaceTab?.workspaceOwner
    ? conversations.find(conversation => conversation.localId === activeConversationId && conversation.lifecycleStatus !== "deleted") : null;
  // An untitled chat is called "New chat", the name of the command that starts
  // a chat, so the way back to it says where it goes instead of that name.
  const returnTitle = returnConversation && !isDefaultConversationTitle(returnConversation.title)
    ? returnConversation.title.trim() || null : null;
  const returnLabel = returnTitle ? `Back to ${returnTitle}` : "Back to chat";
  const draftReturn = !isLargeScreen && !controllerProjectMissing &&
    returnConversation?.draft?.trim() && activeWorkspaceTab?.kind === "panel" &&
    (activeWorkspaceTab.panel === "ai" || activeWorkspaceTab.panel === "machines") ? (
      <Button variant="ghost" size="sm" className="min-h-11 gap-1" aria-label="Back to draft"
        onPress={() => { requestUrlPush(); openConversationTab(returnConversation.localId, { restoreWorkspace: true }); }}>
        <NavArrowLeft className="h-4 w-4" aria-hidden="true" />Draft
      </Button>
    ) : null;
  const parentConversation = useMemo(() => {
    const parentId = activeConversation?.parentConversationId?.trim() ?? "";
    if (!parentId) {
      return null;
    }
    return conversations.find((conversation) => conversation.controllerId === parentId || conversation.localId === parentId) ?? null;
  }, [activeConversation?.parentConversationId, conversations]);
  const personalHome = projectList.some(project => project.id === activeProjectId && project.isPersonalHome);
  const resolvedProjectName = activeProjectId ? spaceDisplayName(activeProjectName) : NO_SPACE_OPEN_NAME;
  const workConversation = conversationWorkspace && activeWorkspaceTab?.workspaceOwner
    ? conversations.find(conversation => conversation.localId === activeWorkspaceTab.workspaceOwner?.conversationId) : null;
  const topbarLocationTitle = topbarLocationOverride?.title ?? workConversation?.title ?? activeWorkspaceTab?.title ?? resolvedProjectName;
  // The tab label can trail the restored conversation by one paint.
  const titleConversation = !topbarLocationOverride && isDefaultConversationTitle(topbarLocationTitle) ? activeConversation : null;
  const waitingForChatTitle = remoteConversationHistoryResolved === false && isDefaultConversationTitle(titleConversation?.title);
  const pendingLink = waitingForChatTitle && titleConversation?.remoteSummaryPending;
  const chatTitle = pendingLink ? "Chat" : titleConversation?.title ?? topbarLocationTitle;
  // ChatPanel owns the live roster. Do not briefly show the previous chat's
  // members while it publishes the newly selected conversation's snapshot.
  const headerParticipants = participantsSnapshot.conversationId === (activeConversation?.controllerId ?? null)
    ? participantsSnapshot : EMPTY_CHAT_PARTICIPANTS_SNAPSHOT;
  const participantsControl = conversationWorkspace && activeConversation && !controllerProjectMissing && !isGlobalPage &&
    (!isLargeScreen && !mobilePageHeader && !topbarLocationOverride) ? (
      <ConversationRoster
        humans={headerParticipants.humans}
        agents={headerParticipants.agents}
        hasCredentialWarning={headerParticipants.agents.some(agent =>
          agent.credentialState === "missing" || agent.credentialState === "revoked" || agent.credentialState === "none")}
        placement="header"
        maxAvatars={isLargeScreen ? 3 : 2}
      />
    ) : null;
  const handleOpenParentConversation = useCallback(() => {
    if (!parentConversation) {
      return;
    }
    requestUrlPush();
    openConversationTab(parentConversation.localId);
  }, [openConversationTab, parentConversation, requestUrlPush]);
  const desktopVoiceStatusEnabled =
    isLargeScreen &&
    Boolean(activeProjectId?.trim()) &&
    (desktopVoiceHostBridgeAvailable() || desktopSpeechTunnelBridgeAvailable());

  useEffect(() => {
    if (!desktopVoiceStatusEnabled) {
      setDesktopVoiceHostStatus(null);
      setDesktopSpeechTunnelStatus(null);
      setDesktopVoiceStatusLoading(false);
      return;
    }

    let cancelled = false;
    const refresh = async (initial: boolean) => {
      if (initial) {
        setDesktopVoiceStatusLoading(true);
      }
      try {
        const [hostStatus, tunnelStatus] = await Promise.all([
          desktopVoiceHostBridgeAvailable() ? readDesktopVoiceHostStatus() : Promise.resolve(null),
          desktopSpeechTunnelBridgeAvailable() ? readDesktopSpeechTunnelStatus() : Promise.resolve(null),
        ]);
        if (!cancelled) {
          setDesktopVoiceHostStatus(hostStatus);
          setDesktopSpeechTunnelStatus(tunnelStatus);
        }
      } finally {
        if (initial && !cancelled) {
          setDesktopVoiceStatusLoading(false);
        }
      }
    };

    void refresh(true);
    const intervalId = window.setInterval(() => {
      void refresh(false);
    }, 15000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [desktopVoiceStatusEnabled]);

  const desktopVoiceStatusSummary = useMemo(
    () =>
      describeDesktopVoiceStatusSummary({
        activeProjectId,
        hostStatus: desktopVoiceHostStatus,
        tunnelStatus: desktopSpeechTunnelStatus,
        loading: desktopVoiceStatusLoading,
      }),
    [activeProjectId, desktopSpeechTunnelStatus, desktopVoiceHostStatus, desktopVoiceStatusLoading],
  );

  const handleSelectWorkspaceTab = useCallback(
    (tabId: string) => {
      if (!tabId) {
        return;
      }
      if (tabId === activeTabId) {
        setTabMenuOpen(false);
        return;
      }
      requestUrlPush();
      focusTab(tabId);
      setTabMenuOpen(false);
    },
    [activeTabId, focusTab, requestUrlPush],
  );

  const tabsMenu = (
    <StudioDialogPopover
      placement="bottom end"
      offset={8}
      className="w-72 p-2 text-sm"
      data-testid="topbar-tab-selector-menu"
    >
      <div className="max-h-80 space-y-1 overflow-auto">
        {workspaceTabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          return (
            <div key={tab.id} className="flex items-center gap-2">
              <Button
                onPress={() => handleSelectWorkspaceTab(tab.id)}
                variant="ghost"
                size="sm"
                radius="xl"
                fullWidth
                data-testid={`topbar-tab-item-${tab.id}`}
                className={[
                  "flex-1 justify-start gap-2 focus-visible:ring-offset-0",
                  isActive
                    ? "bg-slate-100 text-slate-900 dark:bg-white/[0.07] dark:text-slate-50"
                    : `text-slate-600 hover:bg-slate-100 data-[hovered]:bg-slate-100 dark:text-slate-200 ${DARK_CONTROL_HOVER_CLASS}`,
                ].join(" ")}
                aria-current={isActive ? "page" : undefined}
              >
                <span aria-hidden="true" className="shrink-0 text-slate-600 dark:text-slate-400">
                  {tab.icon}
                </span>
                <span className={`min-w-0 flex-1 truncate text-left ${isLargeScreen && isWorkspacePreviewTab(tab) ? "italic" : ""}`}>{tab.title}</span>
                {tab.badge ? (
                  <span
                    className="inline-flex h-4 min-w-[1rem] shrink-0 items-center justify-center rounded-full bg-primary-500/90 px-1 text-3xs font-semibold leading-none text-white dark:bg-primary-500/85"
                    aria-label={unreadBadgeLabel(tab.badge)}
                  >
                    {tab.badge}
                  </span>
                ) : null}
              </Button>
              {isWorkspacePreviewTab(tab) ? (
                <IconButton
                  onPress={() => keepTabOpen(tab.id)}
                  variant="ghost"
                  size="xs"
                  radius="full"
                  aria-label={`Keep ${tab.title} open`}
                  title="Keep open"
                  data-testid={`topbar-tab-keep-open-${tab.id}`}
                  // The title truncates first; the row's own controls keep their size.
                  className={`shrink-0 text-slate-400 hover:bg-slate-100 data-[hovered]:bg-slate-100 dark:text-slate-400 ${DARK_CONTROL_HOVER_CLASS}`}
                >
                  <Pin className="h-4 w-4" aria-hidden="true" />
                </IconButton>
              ) : null}
              {tab.closable ? (
                <IconButton
                  onPress={() => closeTab(tab.id)}
                  variant="ghost"
                  size="xs"
                  radius="full"
                  aria-label={`Close ${tab.title}`}
                  data-testid={`topbar-tab-close-${tab.id}`}
                  className={`shrink-0 text-slate-400 hover:bg-slate-100 data-[hovered]:bg-slate-100 dark:text-slate-400 ${DARK_CONTROL_HOVER_CLASS}`}
                >
                  <Xmark className="h-4 w-4" aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          );
        })}
      </div>
    </StudioDialogPopover>
  );

  const useDesktopTabChrome = isLargeScreen && !controllerProjectMissing && !conversationWorkspace;
  // A restored draft can be editable before the other saved tabs arrive.
  // A direct link can also have a tab before its chat summary arrives.
  const restoringChatTabs = conversationWorkspace && !isGlobalPage && !controllerProjectMissing && !remoteConversationHistoryError &&
    (!activeWorkspaceTab ? Boolean(topbarLocationOverride) : activeWorkspaceTab.kind === "conversation" &&
      (!conversationTabsRestored || pendingLink));
  const showConversationQuickTabs = conversationWorkspace && Boolean(activeConversation || workConversation || (!activeWorkspaceTab && organizationChatTabs?.tabs.length));
  const showMobileChatSwitcher = showConversationQuickTabs && !mobilePageHeader && !topbarLocationOverride && !controllerProjectMissing;
  // Only the integrated macOS layout: elsewhere the header keeps the inset
  // (a real notch on iOS) and the shell keeps owning the drag strip.
  const titleBarFree = useDesktopTabChrome && desktopTitleBarFree();
  const hasDesktopTabs = useDesktopTabChrome && workspaceTabs.length > 0;
  const resolvedTeamName = activeTeamName?.trim() || "Team & spaces";
  const chatTabs = organizationChatTabs?.tabs ?? workspaceTabs.filter(tab => tab.kind === "conversation");
  const activeChatTabId = organizationChatTabs ? organizationChatTabs.activeId
    : chatTabs.find(tab => tab.conversationId === (activeConversation ?? workConversation)?.localId)?.id ?? null;
  // An error restores the controls before the retry can supply the linked title.
  const openChatTabs = pendingLink && remoteConversationHistoryError
    ? chatTabs.map(tab => tab.id === activeChatTabId && isDefaultConversationTitle(tab.title) ? { ...tab, title: chatTitle } : tab)
    : chatTabs;
  const selectOpenChat = (id: string) => {
    if (id === activeChatTabId) return;
    if (organizationChatTabs) {
      organizationChatTabs.onSelect(id);
      return;
    }
    const tab = openChatTabs.find(item => item.id === id);
    if (!tab) return;
    requestUrlPush();
    openConversationTab(tab.conversationId, { restoreWorkspace: true, preview: true });
  };
  const projectNameText = (
    <Text as="span" variant="bodyStrong" tone="primary" className="truncate">
      {resolvedProjectName}
    </Text>
  );
  const projectNameLabel = (
    <div className="flex min-w-0 items-center gap-2">
      <Cube className="text-base text-slate-600 dark:text-slate-400" aria-hidden="true" />
      {projectNameText}
      {desktopVoiceStatusSummary ? (
        <Button
          variant="ghost"
          size="xs"
          radius="full"
          onPress={() => {
            onOpenProjectSettings?.();
          }}
          isDisabled={!onOpenProjectSettings}
          data-testid="topbar-desktop-voice-status"
          className="h-7 min-w-0 gap-1 rounded-full px-2 shadow-none"
          title={desktopVoiceStatusSummary.detail}
        >
          <Badge tone={desktopVoiceStatusSummary.tone}>{desktopVoiceStatusSummary.label}</Badge>
        </Button>
      ) : null}
    </div>
  );
  const desktopEmptyStateTab = (
    <div
      className="inline-flex h-[48px] items-center gap-2 px-4 text-sm font-medium text-slate-900 dark:text-slate-50"
      data-testid="workspace-tabs-empty-state"
    >
      <Cube className="text-base text-slate-600 dark:text-slate-400" aria-hidden="true" />
      <span className="truncate">{resolvedProjectName}</span>
    </div>
  );
  const parentConversationButton = parentConversation ? (
    <IconButton
      onPress={handleOpenParentConversation}
      variant="ghost"
      radius="full"
      size="md"
      aria-label={`Open parent conversation: ${parentConversation.title || "Conversation"}`}
      title={`Open parent: ${parentConversation.title || "Conversation"}`}
      data-testid="topbar-parent-conversation-button"
      className={`h-10 w-10 bg-transparent text-slate-600 shadow-none max-[375px]:h-11 max-[375px]:w-11 dark:text-slate-200 ${DARK_RAIL_HOVER_CLASS}`}
    >
      <NavArrowUp className="h-5 w-5" aria-hidden="true" />
    </IconButton>
  ) : null;

  const desktopTabActionButtonClassName =
    `h-[48px] w-12 flex-none rounded-none border border-transparent px-0 text-slate-500 transition-colors hover:bg-slate-100/80 hover:text-slate-900 data-[hovered]:bg-slate-100/80 data-[hovered]:text-slate-900 focus-visible:ring-primary-600 focus-visible:ring-offset-white dark:text-slate-300 dark:hover:text-slate-50 dark:data-[hovered]:text-slate-50 dark:focus-visible:ring-primary-400 dark:focus-visible:ring-offset-[var(--color-studio-dark-rail)] [aria-expanded=true]:dark:bg-white/[0.05] ${DARK_RAIL_HOVER_CLASS}`;
  const desktopParentConversationButton = parentConversation ? (
    <IconButton
      onPress={handleOpenParentConversation}
      variant="ghost"
      radius="none"
      size="sm"
      aria-label={`Open parent conversation: ${parentConversation.title || "Conversation"}`}
      title={`Open parent: ${parentConversation.title || "Conversation"}`}
      data-testid="topbar-parent-conversation-button"
      className={desktopTabActionButtonClassName}
    >
      <NavArrowUp className="h-5 w-5" aria-hidden="true" />
    </IconButton>
  ) : null;
  const mobileBackButton = (
    <IconButton
      onPress={onNavigateBack}
      isDisabled={!onNavigateBack}
      variant="ghost"
      radius="full"
      size="md"
      aria-label="Back"
      data-testid="topbar-back-button"
      className={`h-10 w-10 shrink-0 text-slate-600 max-[375px]:h-11 max-[375px]:w-11 dark:text-slate-200 ${DARK_RAIL_HOVER_CLASS}`}
    >
      <NavArrowLeft className="h-5 w-5" aria-hidden="true" />
    </IconButton>
  );

  const Header = inlineDesktop && isLargeScreen ? "div" : "header";
  return (
      <Header
        role={inlineDesktop && isLargeScreen ? "navigation" : undefined}
        aria-label={isGlobalPage ? "Team navigation" : `${resolvedProjectName} workspace navigation`}
        className={[
          // iOS briefly pans sticky content offscreen on keyboard dismissal.
          // The mobile header sits outside the scrolling transcript.
          inlineDesktop && isLargeScreen ? "studio-desktop-tabbar"
            : hasCompactNavigation && showTouchBottomDock && Capacitor.getPlatform() === "ios" ? "relative z-40"
            : "sticky top-0 z-40",
          // On a shell that has vacated the title bar the tab strip IS the
          // title bar, so the header must not pad itself clear of the window
          // buttons -- that padding is what produced an empty band across the
          // full width when only the leftmost ~70px was ever obstructed. The
          // rail absorbs the buttons instead. Everywhere else (iOS notches,
          // older shells) the inset still applies and must: it is the same
          // variable.
          titleBarFree || contextHeaderAbove || inlineDesktop ? "" : "pt-[var(--instafy-safe-area-inset-top)]",
          // With the shell's drag strip reduced to a corner, this row is the
          // window's drag handle. The class also opts interactive descendants
          // back out of dragging -- see instafy-titlebar-drag in tailwind.css.
          titleBarFree ? "instafy-titlebar-drag" : "",
          isLargeScreen
            ? useDesktopTabChrome
              ? `bg-white ${DARK_CANVAS_CLASS}`
              : `bg-white/95 ${DARK_RAIL_MUTED_BG_CLASS}`
            : contextHeaderAbove || compactMobileContext
              ? `bg-slate-50 ${DARK_RAIL_BG_CLASS}`
              : `bg-white/70 backdrop-blur-md ${DARK_RAIL_BLUR_BG_CLASS}`,
          isLargeScreen
            ? useDesktopTabChrome
              // No bottom border in tab-chrome mode: the tab strip draws its own
              // baseline, and a 1px transparent border here still occupies a row
              // that the header's background paints through — which lands between
              // the active tab and the panel it fuses into and reads as a hairline
              // seam. The strip's baseline provides the divider instead.
              ? ""
              : `border-b border-slate-200/70 ${DARK_DIVIDER_BORDER_CLASS}`
            : hasDesktopTabs
              ? "border-b border-transparent"
              : "border-b border-transparent",
        ].join(" ")}
      >
      <Text
        as="span"
        variant="bodyStrong"
        tone="primary"
        className="sr-only"
        aria-hidden="true"
        data-testid="topbar-project-name"
      >
        {resolvedProjectName}
      </Text>
      {useDesktopTabChrome ? (
        <WorkspaceTabs
          titleBarInset={!inlineDesktop}
          flushStart={!inlineDesktop}
          leading={<><StudioHistoryControls history={history ?? mobileNavigation?.history} />{desktopParentConversationButton}</>}
          className="bg-transparent pr-0 pt-0 dark:bg-transparent"
          emptyStateContent={!hasDesktopTabs ? desktopEmptyStateTab : undefined}
          tabStripActions={
            shouldShowNewChat ? (
              <StudioNewChatButton
                testId="chat-new-conversation"
                size="sm"
                radius="none"
                className={desktopTabActionButtonClassName}
              />
            ) : null
          }
          actions={
            hasDesktopTabs ? (
              <div className="flex items-center">
                <DialogTrigger
                  isOpen={tabMenuOpen}
                  onOpenChange={(open) => setTabMenuOpen((current) => (open && current ? false : open))}
                >
                  <IconButton
                    variant="ghost"
                    radius="none"
                    size="sm"
                    aria-label="Browse tabs"
                    data-testid="topbar-tab-overflow"
                    className={desktopTabActionButtonClassName}
                  >
                    <MoreHoriz className="h-5 w-5" aria-hidden="true" />
                  </IconButton>
                  {tabsMenu}
                </DialogTrigger>
              </div>
            ) : null
          }
        />
      ) : isLargeScreen && restoringChatTabs ? (
        <div className="flex h-12 items-end pl-7" aria-hidden="true" data-testid="chat-tabs-placeholder">
          <StudioEntryLabel title="Chat" />
        </div>
      ) : isLargeScreen ? (
        <div className={`flex items-center gap-2 px-4 sm:px-5 ${inlineDesktop ? "h-12" : "py-2"}`}>
          <StudioHistoryControls history={history ?? mobileNavigation?.history} />
          {parentConversationButton}
          <div className="min-w-0 flex-1">{showConversationQuickTabs ? (
            <>
              <h1 className="sr-only" data-testid="conversation-workspace-title">{chatTitle}</h1>
              <ConversationQuickTabs tabs={openChatTabs}
                activeId={activeChatTabId}
                scopeName={resolvedProjectName}
                newChat={showChatActions && !isGlobalPage && !controllerProjectMissing && activeProjectId && onStartNewConversation
                  ? { spaceName: resolvedProjectName, onCreate: onStartNewConversation } : undefined}
                onSelect={selectOpenChat}
                onClose={organizationChatTabs?.onClose ?? closeTab} onKeep={organizationChatTabs?.onKeep ?? keepTabOpen} />
            </>
          ) : conversationWorkspace ? (
            <h1 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100" data-testid="conversation-workspace-title">
              <span aria-hidden="true">{workConversation ? <ChatLines className="h-5 w-5" /> : activeWorkspaceTab?.icon}</span><span className="truncate">{topbarLocationTitle}</span>
            </h1>
          ) : projectNameLabel}</div>
          {participantsControl}
          {returnConversation ? <Button variant="ghost" size="sm" className="min-w-0 max-w-60 gap-1.5"
            aria-label={returnLabel} title={returnLabel} onPress={() => { requestUrlPush(); openConversationTab(returnConversation.localId, { restoreWorkspace: true }); }}>
            <NavArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="truncate">{returnTitle ?? returnLabel}</span>
          </Button> : null}
          {shouldShowNewChat && !showConversationQuickTabs ? <StudioNewChatButton /> : null}
        </div>
      ) : isGlobalPage && !mobilePageHeader ? (
        <div className="flex items-center gap-2 px-4 py-2 max-[375px]:gap-1 max-[375px]:px-3" data-testid="topbar-global-navigation">
          <IconButton
            onPress={onOpenHome}
            isDisabled={!onOpenHome}
            variant="ghost"
            radius="full"
            size="md"
            aria-label="Open Home chat"
            title="Open Home chat"
            aria-current={navigationPage === "home" ? "page" : undefined}
            data-testid="topbar-home-button"
            className={`!min-h-12 !min-w-12 shrink-0 text-slate-600 dark:text-slate-200 ${DARK_RAIL_HOVER_CLASS} aria-[current=page]:bg-primary-50 aria-[current=page]:text-primary-600 dark:aria-[current=page]:bg-primary-500/15 dark:aria-[current=page]:text-primary-400`}
          >
            <span aria-hidden="true"><OctoMark className="h-6 w-6 text-brand-ink dark:text-brand-paper" /></span>
          </IconButton>
          <Button
            onPress={onToggleSidebar ?? onOpenTeamSwitcher}
            isDisabled={!onOpenTeamSwitcher && !onToggleSidebar}
            variant="ghost"
            size="sm"
            radius="lg"
            aria-label={`${onToggleSidebar ? "Open navigation" : "Choose team"}: ${resolvedTeamName}`}
            aria-expanded={sidebarOpen ?? false}
            data-testid="topbar-team-selector"
            className={`!min-h-12 min-w-0 max-w-72 justify-start gap-2 px-1.5 text-left text-slate-900 dark:text-slate-100 ${DARK_RAIL_HOVER_CLASS}`}
          >
            <span aria-hidden="true" data-testid="topbar-team-avatar"
              className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-slate-200 text-2xs font-semibold text-slate-700 max-[375px]:hidden dark:bg-white/10 dark:text-slate-200">
              {activeTeamAvatarUrl ? <img src={activeTeamAvatarUrl} alt="" className="h-full w-full object-cover" /> : getOrgInitials(resolvedTeamName)}
            </span>
            <span className="min-w-0 truncate text-sm font-semibold" data-testid="topbar-team-name">{resolvedTeamName}</span>
            <SidebarExpand className="h-4 w-4 shrink-0 text-slate-600 dark:text-slate-400" aria-hidden="true" />
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-1">
              {globalHistoryAvailable && mobileNavigation ? (
              <DialogTrigger isOpen={historyMenuOpen} onOpenChange={setHistoryMenuOpen}>
                <IconButton
                  variant="ghost"
                  radius="full"
                  size="md"
                  aria-label="Navigation history"
                  data-testid="topbar-history-menu-trigger"
                  className={`!min-h-12 !min-w-12 shrink-0 text-slate-600 dark:text-slate-200 ${DARK_RAIL_HOVER_CLASS}`}
                >
                  <Clock className="h-5 w-5" aria-hidden="true" />
                </IconButton>
                <StudioDialogPopover placement="bottom end" offset={4} className="w-48 max-w-[calc(100vw-1.5rem)] p-2" data-testid="topbar-history-menu">
                  <div className="flex flex-col gap-1">
                    <Button variant="ghost" className="!min-h-12 !min-w-12 justify-start gap-2 px-3" aria-label="Go back"
                      data-testid="topbar-history-back" isDisabled={!mobileNavigation.history.canGoBack}
                      onPress={() => { setHistoryMenuOpen(false); mobileNavigation.history.goBack(); }}>
                      <NavArrowLeft className="h-5 w-5" aria-hidden="true" />Back
                    </Button>
                    <Button variant="ghost" className="!min-h-12 !min-w-12 justify-start gap-2 px-3" aria-label="Go forward"
                      data-testid="topbar-history-forward" isDisabled={!mobileNavigation.history.canGoForward}
                      onPress={() => { setHistoryMenuOpen(false); mobileNavigation.history.goForward(); }}>
                      <NavArrowRight className="h-5 w-5" aria-hidden="true" />Forward
                    </Button>
                  </div>
                </StudioDialogPopover>
              </DialogTrigger>
            ) : null}
            <IconButton
              onPress={onOpenProfileSettings}
              isDisabled={!onOpenProfileSettings}
              variant="ghost"
              radius="full"
              size="md"
              aria-label="Open profile settings"
              aria-current={navigationPage === "account" ? "page" : undefined}
              data-testid="topbar-profile-button"
              className="!min-h-12 !min-w-12 shrink-0 p-1"
            >
              <HumanAvatar userId={user?.id} displayName={profile?.fullName} avatarUrl={profile?.avatarUrl} />
            </IconButton>
          </div>
        </div>
      ) : mobileNavigation ? (
        <MobileStudioNavigationHeader
          key={JSON.stringify([currentUserId, activeProjectId, mobileNavigation.visitKey])}
          {...mobileNavigation}
          historyInMenu={Boolean(compactMobileContext) || showTouchBottomDock && !topbarLocationOverride && (
            activeWorkspaceTab?.kind === "conversation" ||
            activeWorkspaceTab?.kind === "jobThread" ||
            (activeWorkspaceTab?.kind === "panel" && activeWorkspaceTab.panel === "chat")
          )}
          onOpenPicker={onToggleSidebar ?? mobileNavigation.onOpenPicker}
          title={mobilePageHeader?.title ?? (mobileNavigation.openingChat || (waitingForChatTitle && !remoteConversationHistoryError) ? "" : chatTitle)}
          conversationSwitcher={showMobileChatSwitcher ? {
            onOpenChatNavigation,
            tabs: openChatTabs.map(tab => ({ ...tab, spaceName: "spaceName" in tab ? tab.spaceName : resolvedProjectName })),
            activeId: activeChatTabId,
            onSelect: selectOpenChat,
            onBrowseChats,
            onSwitchSpace: mobileNavigation.onSwitchSpace,
          } : undefined}
          titleIcon={mobilePageHeader || compactMobileContext ? undefined : topbarLocationOverride ? topbarLocationOverride.icon : activeWorkspaceTab?.icon}
          primaryActions={mobilePageHeader?.actions ?? draftReturn ?? participantsControl}
          pageMenuActions={[
            ...(compactMobileContext ? [
              ...(onOpenHome ? [{ label: "Open Home chat", icon: <span aria-hidden="true"><OctoMark className="h-5 w-5" /></span>, onPress: onOpenHome }] : []),
              { label: "Search", icon: <Search className="h-5 w-5" aria-hidden="true" />, onPress: compactMobileContext.onSearch, testId: "mobile-header-search" },
            ] : []),
            ...(!showMobileChatSwitcher && mobileNavigation.onOpenRecent ? [{
              label: "Recent chats", icon: <ClockRotateRight className="h-5 w-5" aria-hidden="true" />,
              onPress: mobileNavigation.onOpenRecent, testId: "mobile-header-recent",
            }] : []),
            ...(onManageSpaceConnections ? [{ label: "Connected spaces", icon: <Link className="h-5 w-5" aria-hidden="true" />, onPress: onManageSpaceConnections, testId: "mobile-header-connections" }] : []),
            ...(mobilePageHeader?.menuActions ?? []),
          ]}
          spaceName={resolvedProjectName}
          teamName={compactMobileContext && !personalHome ? resolvedTeamName : undefined}
          showSpaceName={!contextHeaderAbove && !(personalHome && (mobilePageHeader?.title ?? chatTitle) === resolvedProjectName)}
          moreButtonRef={compactMobileContext?.searchTriggerRef}
          sidebarOpen={sidebarOpen}
          onOpenSettings={onOpenProjectSettings}
          onNewChat={showChatActions && onStartNewConversation ? onStartNewConversation : undefined}
          parentConversation={parentConversation ? {
            title: parentConversation.title || "Conversation",
            onOpen: handleOpenParentConversation,
          } : undefined}
          onMoreOpenChange={(open) => { if (!open) setTabMenuOpen(false); }}
          tabsAction={workspaceTabs.length > 0 && !controllerProjectMissing ? (
            <DialogTrigger isOpen={tabMenuOpen} onOpenChange={setTabMenuOpen}>
              <Button variant="ghost" className="!min-h-12 !min-w-12 justify-start px-3" aria-label="Browse tabs" data-testid="topbar-tab-overflow">
                Browse tabs
              </Button>
              {tabsMenu}
            </DialogTrigger>
          ) : undefined}
        />
      ) : (
        <div className="flex min-w-0 items-center gap-1 px-3 py-2 max-[375px]:px-2" data-testid="topbar-workspace-navigation">
          {mobileBackButton}
          <Button
            onPress={onToggleSidebar ?? onOpenTeamSwitcher}
            isDisabled={!onToggleSidebar && !onOpenTeamSwitcher}
            variant="ghost"
            size="sm"
            radius="xl"
            aria-label={`Open space navigation: ${resolvedProjectName}`}
            aria-expanded={sidebarOpen ?? false}
            data-testid="topbar-sidebar-toggle"
            className={`${COMPACT_TAB_SELECTOR_CLASS} flex-1 text-left`}
          >
            <SidebarExpand className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              {!contextHeaderAbove ? <span className="block truncate text-2xs font-normal text-slate-600 dark:text-slate-400">{resolvedProjectName}</span> : null}
              <span className="block truncate text-xs font-semibold">{topbarLocationTitle}</span>
            </span>
          </Button>
          <div className="flex shrink-0 items-center">
            {participantsControl}
            {parentConversationButton}
            {workspaceTabs.length > 0 && !controllerProjectMissing ? (
              <DialogTrigger
                isOpen={tabMenuOpen}
                onOpenChange={(open) => setTabMenuOpen((current) => (open && current ? false : open))}
              >
                <IconButton
                  variant="ghost"
                  size="md"
                  radius="full"
                  data-testid="topbar-tab-selector"
                  className="h-10 w-10"
                  aria-label="Browse tabs"
                >
                  <MoreHoriz className="h-5 w-5" aria-hidden="true" />
                </IconButton>
                {tabsMenu}
              </DialogTrigger>
            ) : null}
            {shouldShowNewChat ? <StudioNewChatButton /> : null}
            </div>
        </div>
      )}
      {!isLargeScreen && !showTouchBottomDock && (!hasCompactNavigation || isGlobalPage) && studioHistoryControlsAvailable() ? (
        <div className={`flex items-center border-t border-slate-200/70 px-3 ${DARK_DIVIDER_BORDER_CLASS}`} data-testid="studio-mobile-history-bar">
          <StudioHistoryControls history={history ?? mobileNavigation?.history} />
        </div>
      ) : null}
    </Header>
  );
}
