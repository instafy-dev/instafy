import { Capacitor } from "@capacitor/core";
import { organizationChatId, useOrganizationChatTabs } from "../workspace/useOrganizationChatTabs";
import { ConversationWorkspaceViews } from "../workspace/ConversationWorkspaceViews";
import { chatListDestination, type StudioDestination } from "../navigation/studioNavigation";
import { openChat } from "../workspace/openChat";
import { conversationSurfaceScope, selectConversationView } from "../workspace/conversationSurfaces";
import { DEFAULT_HOME_LIST_STATE, StudioListNavigationProvider, useStudioListNavigation } from "../navigation/StudioListNavigation";
import { StudioDraftsProvider, StudioDraftPanel } from "../workspace/StudioDrafts";
import { StudioDraftNavigationGuard, useStudioGuardedAccountChange } from "../navigation/StudioDraftNavigationGuard";
import { StudioFileBufferDrafts } from "../workspace/StudioFileBufferDrafts";
import { buildHomeFeed } from "./studio/homeFeed";
import { getHomeNotificationTarget } from "./studio/homeNotifications";
import { processNotificationClickDestination } from "../notifications/notificationClickDestination";
import { installNotificationAccountClick } from "../notifications/notificationAccountClick";
import { useNotificationCenter } from "../notifications/useNotificationCenter";
import { isDefaultConversationTitle } from "../conversations/conversationAutoTitle";
import { UUID_PATTERN, parseNotificationClickUrl } from "../notifications/notificationContract";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invalidateAccountNavigation } from "../navigation/accountNavigation";
import { useLocation, useNavigate } from "react-router-dom";
import { useDesktopStudioLinks } from "../desktop/useDesktopStudioLinks";
import { StudioNavigationProvider, useStudioNavigation } from "../navigation/useStudioNavigation";
import { StudioHistoryControls } from "../navigation/StudioHistoryControls";
import { StudioPanelScrollContainer, buildStudioPanelScrollIdentity } from "../navigation/StudioPanelScrollContainer";
import { resolveSettingsRoute } from "./studio/settingsRoute";
import { getStudioVisitKey } from "../navigation/studioVisit";
import { useStudioHistory } from "../navigation/useStudioHistory";
import { useHomeReturn } from "../navigation/useHomeReturn";
import { useRequestedChatLookup } from "./useRequestedChatLookup";
import { useRouteOwnedWorkspaceDrawer } from "./useRouteOwnedWorkspaceDrawer";
import { Bell, ChatLines, Clock, Coins, Cpu, Cube, GitBranch, Globe, Group, Lock, Page, Puzzle, Search, SidebarCollapse, SidebarExpand, User, Xmark } from "iconoir-react";
import { fetchCreditPolicy } from "../credits/creditService";
import { useRuntimeStopNotice } from "../runtime/hooks/useRuntimeStopNotice";
import { isHostedRuntime, runtimeEntryIsReady } from "../runtime/utils/runtimeEntry";
import { Button, IconButton } from "../components/Button";
import { ProjectAccessRecoveryBanner, StudioStartupGate } from "./StudioStartup";
import { StudioWorkspaceAvailability } from "../workspace/StudioWorkspaceAvailability";
import { WorkspaceAvailabilityBanner } from "../workspace/WorkspaceAvailabilityBanner";
import { Badge } from "../components/Badge";
import { Heading } from "../components/Heading";
import { PageTitleInNavigationContext } from "../components/PageTitleContext";
import { Surface } from "../components/Surface";
import { Text } from "../components/Text";
import { DARK_RAIL_SURFACE_CLASS } from "../theme/darkSurfaces";
import { ChatsIcon } from "../components/AppIcons";
import {
  resolvePreferredFilesMobileViewForExplorerOpen,
  resolveStudioFilesMobileView,
  resolveStudioFilesMobileViewChange,
  type FilesPanelMobileView,
} from "./studioFilesMobileView";
import { buildGithubImportRetryIdentity } from "./studio/components/githubImportRetryRegistry";
import { ParticipantsDrawer } from "./studio/components/ParticipantsDrawer";
import {
  setParticipantsDrawerOpen,
  useParticipantsDrawerOpen,
} from "./studio/components/chatParticipantsStore";
import { useStudioSearch, type StudioSearchRequest } from "./studio/components/useStudioSearch";
import { StudioDesktopHeader } from "./studio/components/StudioDesktopHeader";
import { StudioSearchContext } from "./studio/components/StudioSearchContext";
import { StudioSearchReturnProvider } from "./studio/components/StudioSearchReturnContext";
import { StudioMobileContextHeader } from "./studio/components/StudioMobileContextHeader";
import type { MobilePageHeader } from "./studio/components/MobileStudioNavigationHeader";
import { MobileStudioHistoryControls } from "./studio/components/MobileStudioHistoryControls";
import { useStudioSearchRecords } from "./studio/useStudioSearchRecords";
import { getStudioWorkspaceOwnerKey, useStudioKnownFiles } from "./studio/useStudioKnownFiles";
import { useStudioSearchNavigation } from "./studio/useStudioSearchNavigation";
import { useStudioSearchHistory } from "./studio/useStudioSearchHistory";
import { useNativeBackButtonAction } from "../native/useNativeBackButtonAction";
import { desktopTitleBarFree } from "../lib/desktopShell";
import "./studio/StudioContextLayout.css";
import { StudioSidebar } from "./studio/components/StudioSidebar";
import { StudioSpaceChats } from "./studio/components/StudioSpaceChats";
import { MobileChatDock } from "./studio/components/MobileChatDock";
import { mobileChatPickerSize, StudioRecentChats } from "./studio/components/StudioRecentChats";
import { useRecentChats } from "./studio/useRecentChats";
import { useSignedInAccounts } from "../auth/useSignedInAccounts";
import { StudioMobileSidebarOverlay } from "./studio/components/StudioMobileSidebarOverlay";
import { OpenChatList } from "./studio/components/OpenChatList";
import { StudioTopBar } from "./studio/components/StudioTopBar";
import { WorkspaceHydratingFrame } from "./studio/components/WorkspaceHydratingFrame";
import { MobileBottomDock } from "./studio/components/MobileBottomDock";
import { ProjectLauncher } from "./studio/components/ProjectLauncher";
import { ChatPanel } from "./studio/components/ChatPanel";
import { ChatAttachmentDraftsProvider } from "./studio/components/ChatAttachmentDrafts";
import {
  chatReadingOwnPrompts,
  openChatAwaitingOk,
  useStudioTabTitle,
  WaitingBrowserPrompts,
  withChatsAwaitingOk,
} from "./studio/components/WaitingBrowserPrompts";
import {
  ControllerNoticeActionsProvider,
  type ControllerNoticeActionsContextValue,
} from "./studio/components/ControllerNoticeActions";
import { ProjectPickerPanel } from "./studio/components/ProjectPickerPanel";
import { setMachinesPanelFocus } from "./studio/components/machinesPanelStore";
import {
  AiPanel,
  AutomationsPanel,
  CreditsPanel,
  ExtensionsPanel,
  FilesPanel,
  GitDiffView,
  GitReviewView,
  MachinesPanel,
  TeamPanel,
  SecretsPanel,
  SettingsPanel,
  SkillsPanel,
  SourceControlDrawer,
} from "./studio/StudioLazyPanels";
import { HomeChatActions, ManageSpaceConnections } from "./studio/components/HomeChatActions";
import { HomePanel } from "./studio/components/HomePanel";
import { useStudioBugReportController } from "./studio/components/useStudioBugReportController";
import { StudioDiagnostics } from "./studio/components/StudioDiagnostics";
import { Status } from "../status/Status";
import { StatusDock } from "../status/StatusDock";
import { useToastAreaRef } from "../status/toastClearance";
import type { SettingsTab, StudioNavItem, StudioPanel } from "./studio/types";
import { useAuth } from "../providers/AuthProvider";
import { useWorkspaceUi } from "../workspace/useWorkspace";
import { useStatus } from "../status/useStatus";
import { useProject } from "../projects/useProject";
import { useProjects } from "../projects/useProjects";
import { useSpaceAutoName } from "../projects/useSpaceAutoName";
import { createControllerSpace } from "../projects/createControllerSpace";
import { useCredits } from "../credits/useCredits";
import {
  clearControllerAccessTokenOverride,
  CONTROLLER_AUTH_ERROR_EVENT,
  controllerClient,
  type ControllerAuthErrorDetail,
} from "../sdk/instafy";
import { ProviderBindingApprovalHost } from "./studio/components/ProviderBindingApprovalHost";
import { useRuntime } from "../runtime/useRuntime";
import { type SubmitPromptResult } from "../prompts/usePromptActions";
import { usePromptBootstrap } from "./studio/hooks/usePromptBootstrap";
import { useProjectMemoryBootstrap } from "./useProjectMemoryBootstrap";
import { useSpacesPanelForMissingProject } from "./useSpacesPanelForMissingProject";
import { useHomeAttentionInbox } from "./useHomeAttentionInbox";
import { useStartNewChat } from "./studio/useStartNewChat";
import { NO_SPACE_OPEN_NAME } from "../projects/spaceName";
import { useCreatePrivateConversation } from "./studio/hooks/useCreatePrivateConversation";
import { useConversations, type ConversationState } from "../conversations/ConversationsProvider";
import { isUUID } from "../utils/uuid";
import { writeClipboardText } from "../runtime/runtimeMenuShared";
import {
  canStartSpaceOnThisComputer,
  describeDesktopSpaceStartOutcome,
  startSpaceOnThisComputer,
  useRestoreDesktopWorkspace,
} from "../runtime/desktopSpaceStart";
import { INSTAFY_CLI_URL } from "../config/externalLinks";
import { isWorkspaceLoadingChats, resolveMobileOverviewSection, resolveTopbarLocation, resolveWorkspaceEmptyState, useStudioNavigationPosture, type TopbarLocation } from "./studio/useStudioNavigationPosture";
import { getTabIdForPanel } from "../workspace/workspaceTabFactories";
import { WorkspaceTabsProvider, useWorkspaceTabs } from "../workspace/WorkspaceTabsProvider";
import type { WorkspaceGitReviewSource } from "../workspace/gitReviewTypes";
import { ConversationHistoryTab } from "../workspace/ConversationHistoryTab";
import { useWorkspaceActivity } from "../workspace/useWorkspaceActivity";
import { WorkspaceControlsProvider } from "./studio/workspaceControls";
import {
  buildHomeAttentionEntries,
  excludeVisibleConversationInboxItems,
  resolveVisibleChatControllerId,
} from "./studio/homeAttention";
import {
  executeGithubProjectImport,
  formatGithubImportSuccessMessage,
} from "./studio/components/githubImport";
import { isPersonalOrgName } from "../org/orgNaming";
import { buildStudioViewportStyle, shouldHideContextWhileTyping } from "./studioViewport";
import { KeyboardTurnContext, useStudioViewportState } from "./useStudioViewportState";
import { writePendingProjectSwitch } from "./pendingProjectSwitch";
import { controllerBaseUrl, isAccountSwitchingAllowed } from "../services/runtimeController/core";
import { useAutoDesktopSpeechTunnel } from "../desktop/voiceTunnel/useAutoDesktopSpeechTunnel";
import { useStudioLayoutChromeState } from "./useStudioLayoutChromeState";
import { useStudioLayoutWorkspaceRouting, workspaceRouteScopeReady } from "./useStudioLayoutWorkspaceRouting";
import { useWorkspaceVersioningBadge } from "./useWorkspaceVersioningBadge";
import { sourceControlTitle as resolveSourceControlTitle, useActiveWorkspaceVersioning } from "../workspace/useActiveWorkspaceVersioning";
import { canRememberTeamWorkspace, resolveActiveTeamName, resolveSpaceIndependentPanel, resolveStudioSearchContext, resolveTeamNavigationScope, usesGlobalNavigationContext } from "./studio/teamNavigation";
import { readCachedControllerOrgs } from "./studio/components/sidebarOrgSnapshot";
import { StudioPanelPerformance } from "../telemetry/StudioPanelPerformance";


const sidebarPrimaryAccentClass = "text-primary-600 dark:text-primary-500";

const navItems: StudioNavItem[] = [
  { id: "chat", label: "Assistant", icon: ChatLines, accent: sidebarPrimaryAccentClass },
  { id: "automations", label: "Automations", icon: Clock, accent: sidebarPrimaryAccentClass },
  { id: "code", label: "Files", icon: Page, accent: sidebarPrimaryAccentClass },
  { id: "sourceControl", label: "Changes", icon: GitBranch, accent: sidebarPrimaryAccentClass },
];

const navMoreItems: StudioNavItem[] = [
  { id: "home", label: "Activity", icon: Bell, accent: sidebarPrimaryAccentClass },
  { id: "extensions", label: "Extensions", icon: Globe, accent: sidebarPrimaryAccentClass },
  { id: "secrets", label: "Secrets", icon: Lock, accent: sidebarPrimaryAccentClass },
  { id: "skills", label: "Skills", icon: Puzzle, accent: sidebarPrimaryAccentClass },
  { id: "ai", label: "Your AI", icon: Cpu, accent: sidebarPrimaryAccentClass },
  { id: "machines", label: "Machines", icon: Cube, accent: sidebarPrimaryAccentClass },
  { id: "credits", label: "Credits", icon: Coins, accent: sidebarPrimaryAccentClass }
];

/** The compact header's title and glyph for each {@link resolveTopbarLocation} result. */
const topbarLocations: Record<TopbarLocation, { title: string; icon: ReactNode }> = {
  files: { title: "Files", icon: <Page className="text-[16px]" aria-hidden="true" /> },
  history: { title: "Chats", icon: <ChatsIcon className="text-[16px]" aria-hidden="true" /> },
  sourceControl: { title: "Changes", icon: <GitBranch className="text-[16px]" aria-hidden="true" /> },
  chat: { title: "Chat", icon: <ChatLines className="text-[16px]" aria-hidden="true" /> },
};

type GitReviewOpenDetail = {
  review?: WorkspaceGitReviewSource | null;
};

export function StudioLayout() {
  const { user } = useAuth();
  useDesktopStudioLinks(user?.id ?? null);
  const location = useLocation();
  const restorePanelDestination = useStudioNavigation();
  return (
    <StudioDraftsProvider key={user?.id ?? "signed-out"}>
      <StudioFileBufferDrafts />
      <ChatAttachmentDraftsProvider>
        <StudioDraftNavigationGuard canChangeAccount={isAccountSwitchingAllowed}>
          <StudioStartupGate>
            <WorkspaceTabsProvider
              conversationWorkspaceUserId={user?.id ?? null}
              locationSearch={location.search}
              onRestorePanelDestination={restorePanelDestination}
            >
              <StudioWorkspaceAvailability><StudioLayoutInner /></StudioWorkspaceAvailability>
            </WorkspaceTabsProvider>
          </StudioStartupGate>
        </StudioDraftNavigationGuard>
      </ChatAttachmentDraftsProvider>
    </StudioDraftsProvider>
  );
}

function StudioLayoutInner() {
  const auth = useAuth();
  const authLoading = auth.loading;
  const user = auth.user;
  const signOut = auth.signOut;
  const { isLargeScreen, showTouchBottomDock, touchLikeInput } = useStudioNavigationPosture();
  const location = useLocation();
  const [searchRequest, setSearchRequest] = useState<StudioSearchRequest & { key: string } | null>(null);
  const navigate = useNavigate();
  const { viewportHeightPx, rotating, rotationStartPx, dismissStartPx, waitingForDismissResize, keyboardMotion, keyboardOpen, previewKeyboardOpen } = useStudioViewportState({
    trackKeyboard: showTouchBottomDock,
    // A wide landscape phone can already show the view tabs in its header.
    trackPreviewKeyboard: touchLikeInput,
  });
  // Keep one chronological history owner across responsive header changes.
  const studioHistory = useStudioHistory();
  const viewportHeightStyle = useMemo(
    () => buildStudioViewportStyle(viewportHeightPx, keyboardOpen),
    [keyboardOpen, viewportHeightPx],
  );

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const originalHtmlOverflow = document.documentElement.style.overflow;
    const originalBodyOverflow = document.body.style.overflow;
    const originalScrollRestoration = window.history.scrollRestoration;

    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    window.history.scrollRestoration = "manual";

    return () => {
      document.documentElement.style.overflow = originalHtmlOverflow;
      document.body.style.overflow = originalBodyOverflow;
      window.history.scrollRestoration = originalScrollRestoration;
    };
  }, []);

  const {
    activePanel,
    isProjectLauncherOpen,
    setIsProjectLauncherOpen,
  } = useWorkspaceUi();
  const [projectLauncherPreferredOrgId, setProjectLauncherPreferredOrgId] = useState<string | null>(null);
  const [projectLauncherPreferredOrgName, setProjectLauncherPreferredOrgName] = useState<string | null>(null);
  const {
    conversationWorkspace,
    tabs: workspaceTabs,
    conversationTabsReady,
    conversationTabsRestored,
    closeTab: closeWorkspaceTab,
    keepTabOpen,
    openPanelTab,
    openFileTab,
    openConversationTab,
    openJobThreadTab,
    openGitReviewTab,
    restoreGitReviewTab,
    focusTab: focusWorkspaceTab,
    requestUrlNavigation,
    peekUrlNavigation,
    consumeUrlNavigation,
    resetTabs,
    activeTab: activeWorkspaceTab,
    setPanelTabMeta,
    conversationSurfaces,
    conversationBrowser,
  } =
    useWorkspaceTabs();
  const requestHistoryPush = useCallback(() => {
    requestUrlNavigation("push");
  }, [requestUrlNavigation]);


  const { showStatus } = useStatus();
  useEffect(() => {
    if (!auth.user?.id || !window.instafyDesktop?.desktopUpdaterResumeRuntime || !isAccountSwitchingAllowed()) return;
    void window.instafyDesktop.desktopUpdaterResumeRuntime(controllerBaseUrl).catch(() => {
      showStatus("Instafy updated, but couldn’t restart the local runtime. Start it again in Machines.", "warning", 6000);
    });
  }, [auth.user?.id, showStatus]);
  const {
    projectInitialized,
    projectAccessPending,
    projectCapabilitiesResolved,
    projectAccessUnavailable,
    projectAccessBlocked: projectAccessBlockedFromProject,
    projectDiscoveryError,
    projectProvisionFailed,
    activeProjectName: storedProjectName,
    activeProjectId: storedProjectId,
    canWriteProject,
    canManageConnections,
  } = useProject();
  const { billing: creditBilling, controllerEnabled: creditsControllerEnabled } = useCredits();
  const { runtime, runtimeReady, effectiveRuntimeId, runtimeStatuses, showDesktopRuntimeHelp, localWorkspace, desktopOrigin, runs } =
    useRuntime();

  // A remembered space can still be awaiting verification on an account page.
  const activeProjectId = projectInitialized ? storedProjectId : "";
  const activeProjectName = projectInitialized ? storedProjectName : null;
  const controllerProjectMissing =
    runtime.controllerProjectMissing || projectAccessBlockedFromProject || Boolean(projectDiscoveryError || projectProvisionFailed);
  const projectReadyForWorkspace = projectInitialized && !projectAccessPending;
  const canUseCurrentSpace = projectReadyForWorkspace && !controllerProjectMissing &&
    projectCapabilitiesResolved && !projectAccessUnavailable;
  const { createProject, projectList } = useProjects();

  useRestoreDesktopWorkspace(
    canUseCurrentSpace && canWriteProject && auth.user?.id && isAccountSwitchingAllowed() ? activeProjectId : null,
  );
  useAutoDesktopSpeechTunnel({
    enabled: projectReadyForWorkspace && !controllerProjectMissing && controllerBaseUrl.trim().length > 0,
    projectId: activeProjectId,
    controllerUrl: controllerBaseUrl,
  });
  const activeProjectSummary = useMemo(
    () => projectList.find((project) => project.id === activeProjectId) ?? null,
    [activeProjectId, projectList],
  );
  const orgSettingsTitle = isPersonalOrgName(activeProjectSummary?.orgName) ? "Personal settings" : "Team settings";
  const currentUserId = user?.id ?? null;
  const listNavigation = useStudioListNavigation(currentUserId);
  const homeListState = listNavigation.getState("home", DEFAULT_HOME_LIST_STATE);
  const knownWorkspaceFiles = useStudioKnownFiles(currentUserId,
    projectReadyForWorkspace && !controllerProjectMissing ? activeProjectId : null,
    getStudioWorkspaceOwnerKey({ effectiveRuntimeId, localWorkspace, desktopOrigin }));
  const activeProjectOrgKey = activeProjectSummary?.orgId ?? "personal";
  const navigationScope = resolveTeamNavigationScope(location.search, activeProjectOrgKey);
  const homeContext = activeProjectSummary?.isPersonalHome === true && navigationScope.orgKey === activeProjectOrgKey;
  const personalHomeActive = homeContext && navigationScope.page === "workspace";
  const orgContext = !personalHomeActive && (navigationScope.page === "workspace" || navigationScope.page === "team");
  const homeOverview = conversationWorkspace && navigationScope.page === "home";
  const homeReturn = useHomeReturn(currentUserId, homeOverview);
  const searchRoute = new URLSearchParams(location.search);
  const searchKey = JSON.stringify([currentUserId, getStudioVisitKey(location), navigationScope.orgKey, activeProjectId, navigationScope.page, navigationScope.page === "home" ? homeListState.teamFilter : null,
    ...["conversationId", "conversationControllerId", "jobId", "panel", "settingsTab", "settingsOrgId", "settingsCategory"].map(key => searchRoute.get(key))]);
  const searchHidesWorkspace = searchRequest?.key === searchKey && searchRequest.open;
  const searchHistory = useStudioSearchHistory(currentUserId, getStudioVisitKey(location), searchKey,
    currentUserId ? `${currentUserId}:${activeProjectId ?? "no-project"}` : null);

  const [navigationTeam, setNavigationTeam] = useState<{ userId: string | null; key: string; name: string; avatarUrl: string | null; accentColor?: string | null } | null>(null);
  const handleActiveTeamChange = useCallback((team: { key: string; name: string; avatarUrl: string | null; accentColor?: string | null }) => {
    setNavigationTeam((current) => current?.userId === currentUserId && current.key === team.key && current.name === team.name && current.avatarUrl === team.avatarUrl && current.accentColor === team.accentColor
      ? current : { userId: currentUserId, ...team });
  }, [currentUserId]);
  const selectedTeamMetadata = navigationTeam?.userId === currentUserId && navigationTeam.key === navigationScope.orgKey
    ? navigationTeam : readCachedControllerOrgs(user?.email).find((org) => org.id === navigationScope.orgKey);
  const activeTeamName = resolveActiveTeamName(navigationScope.orgKey, selectedTeamMetadata?.name,
    { orgKey: activeProjectOrgKey, orgName: activeProjectSummary?.orgName });
  const activeTeamAvatarUrl = navigationScope.orgKey === "personal" ? null : selectedTeamMetadata?.avatarUrl ?? null;
  const teamReturnRoutes = useRef<{ userId: string | null; routes: Map<string, string> }>({ userId: currentUserId, routes: new Map() });
  if (teamReturnRoutes.current.userId !== currentUserId) {
    teamReturnRoutes.current = { userId: currentUserId, routes: new Map() };
  }
  useEffect(() => {
    if (!canRememberTeamWorkspace(location.search, activeProjectId, activeProjectOrgKey)) return;
    const params = new URLSearchParams(location.search);
    if (params.get("workspaceTab") === "workspaces") params.delete("workspaceTab");
    teamReturnRoutes.current.routes.set(activeProjectOrgKey, `${location.pathname}?${params}`);
  }, [activeProjectId, activeProjectOrgKey, currentUserId, location.pathname, location.search]);
  const {
    projectKey: conversationsProjectKey,
    conversations,
    activeConversationId,
    remoteConversationHistoryResolved,
    remoteConversationHistoryError,
    retryRemoteConversationHistory,
    findConversation,
    createConversation,
    selectConversation,
    setConversationControllerId
  } = useConversations();
  const organizationTabs = useOrganizationChatTabs({
    userId: currentUserId, orgKey: navigationScope.orgKey, projects: projectList, projectId: activeProjectId,
    ready: conversationTabsRestored && projectReadyForWorkspace && !controllerProjectMissing && conversationsProjectKey === activeProjectId
      && (!new URLSearchParams(location.search).get("projectId") || new URLSearchParams(location.search).get("projectId") === activeProjectId),
    tabs: workspaceTabs, conversations, runs, activeTab: activeWorkspaceTab,
  });
  const activeWorkspaceTabId = activeWorkspaceTab?.id ?? null;
  const activeWorkspaceTabKind = activeWorkspaceTab?.kind ?? null;
  const activeWorkspacePanelTab = activeWorkspaceTab?.kind === "panel" ? activeWorkspaceTab : null;
  const activeWorkspaceJobThreadTab = activeWorkspaceTab?.kind === "jobThread" ? activeWorkspaceTab : null;
  const activeWorkspaceGitReviewTab = activeWorkspaceTab?.kind === "gitReview" ? activeWorkspaceTab : null;
  const activeWorkspaceTabPanel = activeWorkspacePanelTab?.panel ?? null;
  const activeWorkspaceTabJobId = activeWorkspaceJobThreadTab?.jobId ?? null;
  const activeWorkspaceTabConversationId = activeWorkspaceJobThreadTab?.conversationId ?? null;
  const activeWorkspaceGitReviewReturnTabId = activeWorkspaceGitReviewTab?.returnTabId ?? null;
  const activeWorkspaceReviewTabId =
    activeWorkspaceTabKind === "gitReview" ? activeWorkspaceTabId : null;
  useWorkspaceActivity();
  const lastControllerAuthErrorRef = useRef(0);
  const activeConversation = useMemo(() => {
    if (!activeConversationId) {
      return null;
    }
    return conversations.find((conversation) => conversation.localId === activeConversationId) ?? null;
  }, [activeConversationId, conversations]);
  // Controller notices ("Workspace unavailable", "Scheduled run couldn't
  // start") used to be text-only cards naming a composer Runtime button that no
  // longer exists. They get their action here, where both the Machines route
  // and the self-host dialog already live.
  const controllerNoticeActionsValue = useMemo<ControllerNoticeActionsContextValue>(
    () => ({
      onOpenMachines: () => {
        // Push before opening, or the ?panel= reconciliation snaps the
        // workspace straight back to the chat surface.
        requestHistoryPush();
        openPanelTab("machines", { activate: true });
      },
      onShowSelfHostHelp: showDesktopRuntimeHelp,
      onOpenCredits: () => {
        requestHistoryPush();
        openPanelTab("credits", { activate: true });
      },
      onRunAutomation: (automationId: string) => {
        void (async () => {
          try {
            const started = await controllerClient.automations.runNow({ automationId });
            if (started) {
              showStatus("Running the schedule now…", "info", 3500);
              return;
            }
            showStatus("Couldn't start that run. Try again in a moment.", "error", 4500);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            showStatus(`Couldn't start that run: ${message}`, "error", 5000);
          }
        })();
      },
      viewerUserId: currentUserId,
      // False until the space's access resolves, as for the machine controls
      // themselves (RuntimeOperationsProvider, MachinesPanel).
      canChangeSpace: canWriteProject,
    }),
    [canWriteProject, currentUserId, openPanelTab, requestHistoryPush, showDesktopRuntimeHelp, showStatus],
  );
  // The URL can already identify an account page before space-owned tabs
  // hydrate. Keep it mounted through reconciliation, including a denied space.
  const requestedOverview = resolveSpaceIndependentPanel(location.search);
  const directPanel = controllerProjectMissing || !projectReadyForWorkspace ||
    (requestedOverview !== activeWorkspaceTabPanel && peekUrlNavigation() === null)
    ? requestedOverview : null;
  const isChatSurfaceVisible = !directPanel && (
    activeWorkspaceTab?.kind === "conversation" ||
    activeWorkspaceTab?.kind === "jobThread" ||
    (activeWorkspaceTab?.kind === "panel" && activeWorkspaceTab.panel === "chat"));
  // The participants drawer is an overlay opened from the chat roster facepile,
  // so it needs no width gate: it renders over the workspace content when open.
  const participantsDrawerOpen = useParticipantsDrawerOpen();
  const visibleConversationControllerId = isChatSurfaceVisible && !searchHidesWorkspace
    ? resolveVisibleChatControllerId(activeWorkspaceTab?.kind, activeConversation, searchRoute.get("conversationControllerId"))
    : null;
  const visibleConversationLocalId = useMemo((): string | null => {
    if (!isChatSurfaceVisible || searchHidesWorkspace) {
      return null;
    }
    const controllerId = (visibleConversationControllerId ?? "").trim().toLowerCase();
    if (controllerId) {
      const controllerMatch = conversations.find(
        (conversation) => (conversation.controllerId ?? "").trim().toLowerCase() === controllerId,
      );
      if (controllerMatch) {
        return controllerMatch.localId;
      }
    }
    return activeWorkspaceTab?.kind === "jobThread" ? null : (activeConversation?.localId ?? null);
  }, [
    activeConversation?.localId,
    activeWorkspaceTab?.kind,
    conversations,
    isChatSurfaceVisible,
    visibleConversationControllerId,
    searchHidesWorkspace,
  ]);
  // A reply's toast names its chat, as the chat list names it, when the chat is one this tab has.
  const chatNamesRef = useRef(conversations);
  chatNamesRef.current = conversations;
  const notificationChatName = useCallback((conversationId: string) => {
    const id = conversationId.trim().toLowerCase();
    const title = chatNamesRef.current.find(conversation => conversation.controllerId?.trim().toLowerCase() === id)?.title.trim();
    return title && !isDefaultConversationTitle(title) ? title : null;
  }, []);
  const updateConversationSurfaces = conversationSurfaces.update;
  const showChatTranscript = useCallback((projectId: string | null, conversationId: string | null) => {
    if (!conversationId || projectId !== activeProjectId || conversationsProjectKey !== activeProjectId) return;
    const chat = chatNamesRef.current.find(item => item.controllerId === conversationId);
    if (!chat) return;
    // Home and notifications open the transcript even if the last view
    // of this chat was a file, browser or site.
    const scope = conversationSurfaceScope(currentUserId, activeProjectId, chat.localId);
    updateConversationSurfaces(scope, state => selectConversationView(state, "chat"));
    return chat.localId;
  }, [activeProjectId, conversationsProjectKey, currentUserId, updateConversationSurfaces]);
  const navigateFromNotification = useCallback((url: string, resume?: "reply") => {
    const params = new URL(url, "https://instafy.invalid").searchParams;
    showChatTranscript(params.get("projectId"), params.get("conversationControllerId"));
    navigate(url, resume ? { state: { instafyResumeChat: resume } } : undefined);
  }, [navigate, showChatTranscript]);
  const guardAccountChange = useStudioGuardedAccountChange();
  const [homeRequest, setHomeRequest] = useState(0);
  const [connectionsProjectId, setConnectionsProjectId] = useState<string | null>(null);
  const manageConnections = canUseCurrentSpace && canManageConnections && navigationScope.page === "workspace"
    ? () => setConnectionsProjectId(activeProjectId) : undefined;
  useLayoutEffect(() => {
    setHomeRequest(0);
    setConnectionsProjectId(null);
    return invalidateAccountNavigation;
  }, [location.key, currentUserId]);
  // Chat hydration can replace these callbacks while a read receipt is
  // in flight. A new handler must not consume the same click again.
  const clickActions = useRef({ navigateFromNotification, guardAccountChange, showChatTranscript });
  clickActions.current = { navigateFromNotification, guardAccountChange, showChatTranscript };
  useEffect(() => installNotificationAccountClick(
    currentUserId,
    url => clickActions.current.navigateFromNotification(url),
    (proceed, verify) => clickActions.current.guardAccountChange(proceed, verify),
  ), [currentUserId]);
  const notificationCenter = useNotificationCenter({
    userId: currentUserId, accessToken: auth.session?.access_token ?? null, navigate: navigateFromNotification, chatName: notificationChatName, activeProjectId,
  });
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const openDiagnostics = useCallback(() => setDiagnosticsOpen(true), []);
  useEffect(() => { setDiagnosticsOpen(false); }, [currentUserId]);
  const bugReportController = useStudioBugReportController({
    onOpenDiagnostics: openDiagnostics,
    currentUserId,
    activeProjectId,
    activeConversationId: activeConversation?.controllerId ?? null,
    activeConversationLocalId: activeConversation?.localId ?? null,
    activeRuntimeId: effectiveRuntimeId,
    controllerProjectMissing,
  });
  const openSupportReport = bugReportController.onOpenBugReportInbox;
  // Pin a click to one visit and account through auth and chat hydration.
  const notificationDestination = useMemo(() => {
    const url = location.pathname + location.search;
    return parseNotificationClickUrl(url) && { url, userId: currentUserId, accessToken: auth.session?.access_token ?? null };
  }, [auth.session?.access_token, currentUserId, location.pathname, location.search]);
  const currentDestination = useRef(notificationDestination);
  currentDestination.current = notificationDestination;
  const waitingForNotificationChat = searchRoute.has("conversationControllerId") &&
    searchRoute.get("notificationAccountId")?.toLowerCase() === currentUserId && (
      !conversationTabsReady || conversationsProjectKey !== activeProjectId || searchRoute.get("projectId") !== activeProjectId ||
      searchRoute.get("conversationControllerId") !== activeConversation?.controllerId
    );
  useEffect(() => {
    if (!notificationDestination || waitingForNotificationChat) return;
    let active = true;
    const isCurrent = () => active && currentDestination.current === notificationDestination;
    void processNotificationClickDestination({
      ...notificationDestination, isCurrent,
      openResource: (resourceUrl) => {
        const params = new URL(resourceUrl, "https://instafy.invalid").searchParams;
        const reportId = params.get("supportReportId");
        if (reportId) openSupportReport(reportId);
        else clickActions.current.showChatTranscript(params.get("projectId"), params.get("conversationControllerId"));
      },
    }).then((result) => {
      if (result.status === "pending" || !result.resourceUrl || !isCurrent()) return;
      const target = new URL(result.status === "ignored" ? "/studio" : result.resourceUrl, "https://instafy.invalid");
      target.searchParams.delete("supportReportId");
      navigate(`${target.pathname}${target.search}`, { replace: true });
    }).catch(() => {
      // Keep IDs-only metadata in the URL for an authenticated reload retry.
    });
    return () => { active = false; };
  }, [navigate, notificationDestination, openSupportReport, waitingForNotificationChat]);
  useEffect(() => {
    if (!currentUserId || notificationDestination) return;
    const params = new URLSearchParams(location.search);
    const reportId = params.get("supportReportId");
    if (!reportId || !UUID_PATTERN.test(reportId)) return;
    openSupportReport(reportId);
    params.delete("supportReportId");
    params.delete("notificationEventId");
    params.delete("notificationAccountId");
    navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
  }, [currentUserId, location.pathname, location.search, navigate, notificationDestination, openSupportReport]);
  const [projectPickerSearchTerm, setProjectPickerSearchTerm] = useState("");
  const [preferredFilesMobileView, setPreferredFilesMobileView] =
    useState<FilesPanelMobileView>("tree");

  useEffect(() => {
    if (!isLargeScreen && activeWorkspaceTabKind === "file") {
      setPreferredFilesMobileView("viewer");
    }
  }, [activeWorkspaceTabId, activeWorkspaceTabKind, isLargeScreen]);

  const filesMobileViewProjectRef = useRef(activeProjectId);
  useEffect(() => {
    if (filesMobileViewProjectRef.current === activeProjectId) {
      return;
    }
    filesMobileViewProjectRef.current = activeProjectId;
    setPreferredFilesMobileView("tree");
  }, [activeProjectId]);

  const { items: homeAttentionInboxItems, refresh: refreshHomeAttentionCount } = useHomeAttentionInbox({
    currentUserId,
    visibleConversationControllerId,
  });

  const visibleHomeAttentionInboxItems = useMemo(
    () => excludeVisibleConversationInboxItems(homeAttentionInboxItems, visibleConversationControllerId),
    [homeAttentionInboxItems, visibleConversationControllerId],
  );

  const homeAttentionFeed = useMemo(() => buildHomeFeed({
    attentionEntries: buildHomeAttentionEntries({
      conversations, runs, inboxItems: visibleHomeAttentionInboxItems,
      currentSpaceName: (activeProjectName ?? "").trim() || NO_SPACE_OPEN_NAME,
      visibleConversationLocalId, visibleConversationControllerId,
    }),
    notifications: notificationCenter.page.items.filter(item => {
      const target = getHomeNotificationTarget(item);
      return item.eventName !== "conversation.reply" || !visibleConversationControllerId || target?.conversationId !== visibleConversationControllerId;
    }),
    supportReports: bugReportController.supportUnreadReports,
    recentConversations: [], projects: projectList,
    activeProject: projectList.find(project => project.id === activeProjectId) ?? null,
    conversations, teamFilter: "all", lastSeenAt: null,
  }), [activeProjectId, activeProjectName, bugReportController.supportUnreadReports, conversations, notificationCenter.page.items, projectList,
    runs, visibleConversationControllerId, visibleConversationLocalId, visibleHomeAttentionInboxItems]);
  const homeAttentionCount = homeAttentionFeed.needs.length;
  const { homeAttentionByProject, homeAttentionByOrg } = useMemo(() => {
    const byProject: Record<string, number> = {};
    const byOrg: Record<string, number> = {};
    for (const item of homeAttentionFeed.needs) {
      if (item.project.id) byProject[item.project.id] = (byProject[item.project.id] ?? 0) + 1;
      if (item.team.key !== "all") byOrg[item.team.key] = (byOrg[item.team.key] ?? 0) + 1;
    }
    return { homeAttentionByProject: byProject, homeAttentionByOrg: byOrg };
  }, [homeAttentionFeed.needs]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const payload = (event as CustomEvent<ControllerAuthErrorDetail>).detail;
      const message =
        typeof payload?.message === "string" && payload.message.trim().length > 0
          ? payload.message.trim()
          : "Your session is no longer valid.";

      const now = Date.now();
      if (now - lastControllerAuthErrorRef.current < 4000) {
        return;
      }
      lastControllerAuthErrorRef.current = now;

      showStatus(`${message} Sign in again.`, "error", 6000);
      clearControllerAccessTokenOverride();
      void signOut().catch(() => {});
      navigate("/login");
    };

    window.addEventListener(CONTROLLER_AUTH_ERROR_EVENT, handler);
    return () => window.removeEventListener(CONTROLLER_AUTH_ERROR_EVENT, handler);
  }, [navigate, showStatus, signOut]);

  useSpacesPanelForMissingProject({
    activeProjectId,
    routedProjectId: searchRoute.get("projectId"),
    controllerProjectMissing,
    projectReadyForWorkspace,
    openPanelTab,
  });

  useProjectMemoryBootstrap({
    activeProjectId,
    controllerProjectMissing,
    projectReadyForWorkspace,
  });
  const {
    filesExplorerPortalTarget,
    handleFilesExplorerPortalRef,
    workspaceSwitcherPortalTarget,
    handleWorkspaceSwitcherPortalRef,
    handleLeftDrawerResizeStart,
    leftDrawer,
    leftDrawerResizing,
    leftDrawerWidth,
    mobileGitReviewSheet,
    openMobileGitReview,
    mobileSidebarOpen,
    mobileSidebarNavigation,
    runAfterSidebarClose,
    setLeftDrawer,
    setMobileGitReviewSheet,
    setMobileSidebarOpen,
    setSidebarCollapsed,
    toggleSidebar: handleToggleSidebar,
    sidebarCollapsed,
  } = useStudioLayoutChromeState({ isLargeScreen, conversationWorkspace, lostChatId: activeConversation?.unavailableControllerId,
    scopeKey: currentUserId ? `${currentUserId}:${activeProjectId ?? "no-project"}` : null });
  useEffect(() => {
    if (mobileSidebarNavigation.error) showStatus(mobileSidebarNavigation.error, "error", 5000);
  }, [mobileSidebarNavigation.error, showStatus]);
  const closeSearchForNavigation = useRef<() => void>(() => {});
  const runStudioNavigation = useCallback((action: () => void) => {
    closeSearchForNavigation.current();
    runAfterSidebarClose(() => {
      consumeUrlNavigation();
      action();
    });
  }, [consumeUrlNavigation, runAfterSidebarClose]);
  const navigateToDestination = useStudioNavigation(runStudioNavigation);
  // On a phone the history or file drawer covers the chat. Dismiss it in
  // the same history entry as the selection so Back can reopen that page.
  const prepareChatNavigation = useCallback(() => {
    requestHistoryPush();
    if (!isLargeScreen) setLeftDrawer(null);
  }, [isLargeScreen, requestHistoryPush, setLeftDrawer]);
  // A press on a chat of this space opens it in the press itself (openChat):
  // nothing of the chat on screen stays drawn after it.
  const openChatFromPress = useCallback((destination: Extract<StudioDestination, { kind: "conversation" }>,
    options: { restoreWorkspace: boolean }) => openChat(destination, {
    activeProjectId, conversationsProjectKey, conversations,
    // Another space's chat: commit the destination before any following
    // click builds on it. Mixing local tab mutation with routed cross-space
    // selection loses rapid clicks.
    navigate: navigateToDestination,
    open: (conversationId, openOptions) => runStudioNavigation(() => {
      prepareChatNavigation();
      openConversationTab(conversationId, openOptions);
    }),
  }, options), [activeProjectId, conversations, conversationsProjectKey, navigateToDestination, openConversationTab,
    prepareChatNavigation, runStudioNavigation]);
  useRequestedChatLookup({
    search: location.search,
    ready: remoteConversationHistoryResolved && workspaceRouteScopeReady({
      search: location.search, projectReady: projectReadyForWorkspace, activeProjectId, conversationsProjectKey }),
    conversations,
    findConversation,
    onUnavailable: () => {
      showStatus("That chat isn't available. It may have been deleted, or you may not have access to it.", "warning", 10_000);
      if (!activeProjectId || !activeConversation) return;
      // The chat on screen stayed there: the address names it again.
      navigateToDestination({ kind: "conversation", projectId: activeProjectId, conversationId: activeConversation.localId,
        conversationControllerId: activeConversation.controllerId }, { replace: true });
    },
  });
  // The chats where a prompt of the person's browser turn waits, off screen
  // (WaitingBrowserPrompts): their tabs say Approve.
  const [chatsAwaitingOk, setChatsAwaitingOk] = useState<ReadonlySet<string>>(() => new Set());
  // The chat on screen reads its own prompts; its Browser view says Approve.
  const chatOnScreen = chatReadingOwnPrompts(activeWorkspaceTab?.kind, visibleConversationControllerId);
  // While the open space is blocked, or none is open, the title names none.
  // While a prompt waits, here or in another chat, it says so instead.
  useStudioTabTitle(
    activeProjectId && projectReadyForWorkspace && !controllerProjectMissing ? (activeProjectName ?? "").trim() : "",
    chatsAwaitingOk.size > 0 || (chatOnScreen !== null && conversationBrowser.attention),
  );
  const viewChatAwaitingOk = useCallback((chat: { conversationId: string; localId: string | null }) => {
    if (!activeProjectId) return;
    // Its prompt shows in its Chat or Browser view, never a file or a site.
    openChatAwaitingOk({ userId: currentUserId, projectId: activeProjectId, chat,
      updateSurfaces: updateConversationSurfaces,
      navigate: (destination) => destination.kind === "conversation"
        ? openChatFromPress(destination, { restoreWorkspace: false })
        : navigateToDestination(destination) });
  }, [activeProjectId, currentUserId, navigateToDestination, openChatFromPress, updateConversationSurfaces]);
  const organizationTabActions = {
    tabs: withChatsAwaitingOk(organizationTabs.tabs, chatsAwaitingOk),
    activeId: activeProjectId && activeConversationId ? organizationChatId(activeProjectId, activeConversationId) : null,
    onSelect: (id: string) => {
      const tab = organizationTabs.tabs.find(item => item.id === id);
      if (!tab) return;
      openChatFromPress({ kind: "conversation", projectId: tab.projectId,
        conversationId: tab.conversationId, conversationControllerId: tab.controllerId, viewTabId: tab.viewTabId },
      { restoreWorkspace: true });
    },
    // Every listed tab is the open space's.
    onClose: (id: string) => {
      const tab = organizationTabs.tabs.find(item => item.id === id);
      const current = tab && workspaceTabs.find(item => item.kind === "conversation" && item.conversationId === tab.conversationId);
      if (current) closeWorkspaceTab(current.id);
    },
    onKeep: (id: string) => {
      const tab = organizationTabs.tabs.find(item => item.id === id);
      const current = tab && workspaceTabs.find(item => item.kind === "conversation" && item.conversationId === tab.conversationId);
      if (current) keepTabOpen(current.id);
    },
  };
  const handleHomeReturn = homeReturn.canReturn ? () => runStudioNavigation(homeReturn.returnToPrevious) : undefined;
  // A workspace URL opened on desktop keeps the same visit on a phone. It
  // does not become a second, synthetic sidebar-history branch on resize.
  const routeOwnedMobileWorkspaceDrawer = !isLargeScreen && leftDrawer === "workspaces" && !mobileSidebarOpen;
  const { dismiss: dismissRouteOwnedWorkspaceDrawer } = useRouteOwnedWorkspaceDrawer({
    enabled: routeOwnedMobileWorkspaceDrawer,
    history: studioHistory,
  });
  const {
    settingsTab,
    settingsOrgId,
    handlePanelSelect,
  } = useStudioLayoutWorkspaceRouting({
    activeConversationControllerId: activeConversation?.controllerId ?? null,
    activeConversationId,
    activePanel,
    activeProjectId,
    activeWorkspaceGitReviewReturnTabId,
    activeWorkspaceReviewTabId,
    activeWorkspaceTabConversationId,
    activeWorkspaceTabId,
    activeWorkspaceTabJobId,
    activeWorkspaceTabKind,
    activeWorkspaceTabPanel,
    conversationTabsReady,
    consumeUrlNavigation,
    conversations,
    conversationsProjectKey,
    focusWorkspaceTab,
    isLargeScreen,
    leftDrawer,
    locationPathname: location.pathname,
    locationSearch: location.search,
    locationKey: location.key,
    locationState: location.state,
    navigate,
    openConversationTab,
    openJobThreadTab,
    openPanelTab,
    peekUrlNavigation,
    projectReadyForWorkspace,
    requestUrlNavigation,
    restoreGitReviewTab,
    selectConversation,
    setConversationControllerId,
    setIsProjectLauncherOpen,
    setLeftDrawer,
    setMobileSidebarOpen,
    workspaceTabs,
  });
  const filesMobileView = resolveStudioFilesMobileView({
    isLargeScreen,
    leftDrawer,
    preferredView: preferredFilesMobileView,
  });
  const isConversationHistoryActive = leftDrawer === "history";

  const creditsIndicator = useMemo(() => {
    if (!creditsControllerEnabled) {
      return null;
    }
    const creditBalance = creditBilling.creditBalance ?? 0;
    const creditLimit = creditBilling.creditLimit ?? 0;
    if (creditLimit <= 0) {
      return null;
    }
    if (creditBalance <= 0) {
      return { tone: "danger" as const, label: "Out of credits" };
    }
    const lowBalanceThreshold = Math.max(2, Math.floor(creditLimit * 0.2));
    if (creditBalance <= lowBalanceThreshold) {
      return { tone: "warning" as const, label: "Low credits" };
    }
    return null;
  }, [creditBilling.creditBalance, creditBilling.creditLimit, creditsControllerEnabled]);

  // Proactively nudge the user once when they cross into a low/empty balance,
  // with a direct link to the Credits panel. Re-arms once the balance recovers,
  // so it fires on a crossing rather than nagging on every render.
  const creditNudgeLevelRef = useRef<null | "low" | "out">(null);
  const creditIndicatorTone = creditsIndicator?.tone ?? null;
  useEffect(() => {
    const level = creditIndicatorTone === "danger" ? "out" : creditIndicatorTone === "warning" ? "low" : null;
    if (level === null) {
      creditNudgeLevelRef.current = null;
      return;
    }
    if (creditNudgeLevelRef.current === level) {
      return;
    }
    creditNudgeLevelRef.current = level;
    const balance = creditBilling.creditBalance ?? 0;
    showStatus(
      level === "out"
        ? "You're out of credits. Refill to keep going."
        : `Low on credits: ${balance} left. Refill to keep chatting.`,
      level === "out" ? "error" : "warning",
      8000,
      {
        id: "credits-low-nudge",
        actionLabel: level === "out" ? "Refill" : "Open credits",
        onAction: () => openPanelTab("credits"),
        forceVisible: true,
      },
    );
  }, [creditIndicatorTone, creditBilling.creditBalance, openPanelTab, showStatus]);

  // Whether a hosted machine in this space is up.
  const hostedRuntimeOnline = useMemo(
    () =>
      runtimeStatuses.some(
        (entry) => Boolean(entry) && isHostedRuntime(entry) && runtimeEntryIsReady(entry),
      ),
    [runtimeStatuses],
  );

  useRuntimeStopNotice({
    activeProjectId,
    hostedRuntimeReady: hostedRuntimeOnline,
    showStatus,
    openPanelTab,
  });

  // T-30 runway warning: while a hosted machine is online, warn once when the
  // remaining balance covers less than ~30 minutes of runtime, so the pause
  // at credit exhaustion never comes as a surprise.
  const hostedBurnPerMinuteRef = useRef<{ projectId: string; perMinute: number } | null>(null);
  const runwayWarnedRef = useRef(false);
  useEffect(() => {
    if (!creditsControllerEnabled || !activeProjectId || !hostedRuntimeOnline) {
      return;
    }
    let cancelled = false;
    const evaluate = async () => {
      let burn = hostedBurnPerMinuteRef.current;
      if (!burn || burn.projectId !== activeProjectId) {
        const result = await fetchCreditPolicy(activeProjectId).catch(() => null);
        if (cancelled) {
          return;
        }
        const rates = [
          ...(result?.policy?.usage?.hostedRuntimeProviders ?? []),
          ...(result?.policy?.usage?.hostedRuntime ? [result.policy.usage.hostedRuntime] : []),
        ].filter((rate) => rate.enabled && rate.creditsPerMinute > 0);
        burn = {
          projectId: activeProjectId,
          perMinute: rates.length > 0 ? Math.max(...rates.map((rate) => rate.creditsPerMinute)) : 0,
        };
        hostedBurnPerMinuteRef.current = burn;
      }
      if (burn.perMinute <= 0) {
        return;
      }
      const balance = creditBilling.creditBalance ?? 0;
      const minutesLeft = balance / burn.perMinute;
      if (minutesLeft > 45) {
        runwayWarnedRef.current = false;
        return;
      }
      if (minutesLeft <= 30 && minutesLeft > 0 && !runwayWarnedRef.current) {
        runwayWarnedRef.current = true;
        showStatus(
          `Heads up: today's credits cover about ${Math.max(1, Math.round(minutesLeft))} more minutes. The hosted machine pauses when they run out. Credits refill at 00:00 UTC.`,
          "warning",
          10000,
          {
            id: "runtime-runway-warning",
            actionLabel: "Open credits",
            onAction: () => openPanelTab("credits"),
            forceVisible: true,
          },
        );
      }
    };
    void evaluate();
    return () => {
      cancelled = true;
    };
  }, [
    activeProjectId,
    creditBilling.creditBalance,
    creditsControllerEnabled,
    hostedRuntimeOnline,
    openPanelTab,
    showStatus,
  ]);

  // Changes (legacy) or History (stateless and Desktop spaces): the nav
  // label, the topbar title and the badge's source follow the mode.
  const workspaceVersioning = useActiveWorkspaceVersioning({
    enabled: projectReadyForWorkspace && !controllerProjectMissing,
  });
  const sourceControlTitle = resolveSourceControlTitle(workspaceVersioning.chromeMode);
  const { badge: sourceControlBadge } = useWorkspaceVersioningBadge({
    activeProjectId,
    controllerProjectMissing,
    projectReadyForWorkspace,
    effectiveRuntimeId,
    runtimeReady,
    chromeMode: workspaceVersioning.chromeMode,
    historyReady: workspaceVersioning.historyReady,
    originId: workspaceVersioning.originId,
  });

    useEffect(() => {
      if (typeof window === "undefined") {
        return;
      }
      const handler = () => {
        runStudioNavigation(() => {
          navigateToDestination({ kind: "drawer", workspaceTab: "sourceControl" });
        });
      };
      window.addEventListener("instafy:open-source-control", handler);
      return () => {
        window.removeEventListener("instafy:open-source-control", handler);
      };
    }, [navigateToDestination, runStudioNavigation]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = () => {
      // Runtime toasts are above WorkspaceTabsProvider; the destination owner
      // handles the event after any mobile drawer history has closed.
      navigateToDestination({ kind: "panel", panel: "machines" });
    };
    window.addEventListener("instafy:open-machines", handler as EventListener);
    return () => {
      window.removeEventListener("instafy:open-machines", handler as EventListener);
    };
  }, [navigateToDestination]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const custom = event as CustomEvent<GitReviewOpenDetail>;
      const review = custom.detail?.review ?? null;
      if (!review) {
        return;
      }
      runStudioNavigation(() => {
        if (!isLargeScreen) {
          openMobileGitReview(review);
          return;
        }
        requestHistoryPush();
        openGitReviewTab(review);
      });
    };
    window.addEventListener("instafy:open-git-review", handler as EventListener);
    return () => {
      window.removeEventListener("instafy:open-git-review", handler as EventListener);
    };
  }, [
    isLargeScreen,
    openGitReviewTab,
    openMobileGitReview,
    requestHistoryPush,
    runStudioNavigation,
  ]);

    const sidebarItems = useMemo(() => {
      return navItems.map((item) => {
        if (item.id === "sourceControl") {
          return { ...item, label: sourceControlTitle, badge: sourceControlBadge };
        }
        return item;
      });
    }, [sourceControlBadge, sourceControlTitle]);

    const sidebarMoreItems = useMemo(() => {
      return navMoreItems.map((item) => item.id === "credits" ? { ...item, indicator: creditsIndicator ?? null } : item);
    }, [creditsIndicator]);

  useEffect(() => {
    if (!isLargeScreen || !mobileGitReviewSheet) {
      return;
    }
    requestHistoryPush();
    openGitReviewTab(mobileGitReviewSheet);
    setMobileGitReviewSheet(null);
  }, [isLargeScreen, mobileGitReviewSheet, openGitReviewTab, requestHistoryPush, setMobileGitReviewSheet]);

  // The sheet dismisses on backdrop tap; Escape must work too.
  useEffect(() => {
    if (isLargeScreen || !mobileGitReviewSheet) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileGitReviewSheet(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isLargeScreen, mobileGitReviewSheet, setMobileGitReviewSheet]);

  const handleOpenConversationHistory = useCallback(() => {
    navigateToDestination(chatListDestination(isLargeScreen, leftDrawer === "history"));
  }, [isLargeScreen, leftDrawer, navigateToDestination]);

  const [mobilePickerMode, setMobilePickerMode] = useState<"teams-and-spaces" | "spaces">("teams-and-spaces");
  const handleWorkspaceSwitcherOpenChange = useCallback((open: boolean) => {
    if (!isLargeScreen) {
      if (routeOwnedMobileWorkspaceDrawer) {
        if (!open) dismissRouteOwnedWorkspaceDrawer();
      } else if (open) {
        mobileSidebarNavigation.openView("workspace");
      }
      return;
    }
    if (open || leftDrawer === "workspaces") {
      navigateToDestination({ kind: "drawer", workspaceTab: open ? "workspaces" : null });
    }
  }, [dismissRouteOwnedWorkspaceDrawer, isLargeScreen, leftDrawer, mobileSidebarNavigation, navigateToDestination, routeOwnedMobileWorkspaceDrawer]);

  const openMobileContextDirectory = useCallback((mode: "teams-and-spaces" | "spaces") => {
    setMobilePickerMode(mode);
    setLeftDrawer(null);
    mobileSidebarNavigation.openView("workspace");
  }, [mobileSidebarNavigation, setLeftDrawer]);

  const handleMobileSidebarOpenChange = useCallback((open: boolean) => {
    if (!open && routeOwnedMobileWorkspaceDrawer) {
      dismissRouteOwnedWorkspaceDrawer();
    } else {
      setMobileSidebarOpen(open);
    }
  }, [dismissRouteOwnedWorkspaceDrawer, routeOwnedMobileWorkspaceDrawer, setMobileSidebarOpen]);

  // Switching lists leaves the chat, draft and browser history in place.
  const [desktopChatScope, setDesktopChatScope] = useState<"recent" | "space" | null>(null);
  // The side drawer always follows the current space. Only the bottom sheet switches lists.
  const [mobileSheetScope, setMobileSheetScope] = useState<"recent" | "space">("recent");

  const handleOpenTeam = useCallback((orgKey: string) => {
    navigateToDestination({ kind: "panel", panel: "team", teamId: orgKey });
  }, [navigateToDestination]);
  const handleReturnToTeam = useCallback((orgKey: string) => {
    const target = teamReturnRoutes.current.routes.get(orgKey);
    if (target) navigateToDestination({ kind: "route", search: new URL(target, "https://instafy.invalid").search });
    else if (orgKey === activeProjectOrgKey && activeProjectId) {
      navigateToDestination({ kind: "conversation", projectId: activeProjectId });
    } else handleOpenTeam(orgKey);
  }, [activeProjectId, activeProjectOrgKey, handleOpenTeam, navigateToDestination]);
  const handleActivateProject = useCallback((projectId: string, orgKey: string) => {
    setDesktopChatScope("space");
    const previous = teamReturnRoutes.current.routes.get(orgKey);
    const previousUrl = previous ? new URL(previous, "https://instafy.invalid") : null;
    navigateToDestination(previousUrl?.searchParams.get("projectId") === projectId
      ? { kind: "route", search: previousUrl.search }
      : { kind: "conversation", projectId });
  }, [navigateToDestination]);
  // Keep the current chat in place while resolving Home. No intermediate
  // dashboard, activity acknowledgement or extra Back entry.
  const handleOpenHome = useCallback(() => {
    runStudioNavigation(() => {
      setDesktopChatScope("space");
      setHomeRequest(request => request + 1);
    });
  }, [runStudioNavigation]);
  const openActivity = useCallback((replace = false) => {
    navigateToDestination({ kind: "panel", panel: "home", homeView: "activity", teamId: homeContext ? null : navigationScope.orgKey }, { replace });
  }, [homeContext, navigateToDestination, navigationScope.orgKey]);
  const handleNavigationPanelSelect = useCallback((panel: StudioPanel) => {
    if (panel === "home") openActivity();
    else if (panel === "team") handleOpenTeam(navigationScope.orgKey);
    else runStudioNavigation(() => handlePanelSelect(panel));
  }, [handleOpenTeam, handlePanelSelect, openActivity, navigationScope.orgKey, runStudioNavigation]);
  const handleNavigateBack = useCallback(() => {
    consumeUrlNavigation();
    if (studioHistory.canGoBack) studioHistory.goBack();
    else if (homeContext) handleOpenHome();
    else handleOpenTeam(navigationScope.orgKey);
  }, [consumeUrlNavigation, handleOpenHome, handleOpenTeam, homeContext, studioHistory, navigationScope.orgKey]);

  const handleOpenChatNavigation = useCallback((scope: "recent" | "space" = "recent") => {
    if (isLargeScreen) {
      setDesktopChatScope(scope);
      setSidebarCollapsed(false);
      return;
    }
    // The composer opens the same navigation state from the bottom on both
    // touch devices and narrow browser windows, preserving the destination below.
    setMobileSheetScope(scope);
    mobileSidebarNavigation.openView("sidebar", "bottom");
  }, [isLargeScreen, mobileSidebarNavigation, setSidebarCollapsed]);
  const mobileBottomNavigation = mobileSidebarOpen && mobileSidebarNavigation.presentation === "bottom";

  const prepareWorkspaceForNewSession = useCallback((options?: { closeProjectLauncher?: boolean }) => {
    if (options?.closeProjectLauncher !== false) {
      setIsProjectLauncherOpen(false);
    }
    resetTabs();
    setLeftDrawer(null);

  }, [resetTabs, setIsProjectLauncherOpen, setLeftDrawer]);

  const handleOpenProjectPicker = useCallback(() => {
    navigateToDestination({ kind: "panel", panel: "projects" });
  }, [navigateToDestination]);

  const handlePromptBootstrapResult = useCallback(
    (result: SubmitPromptResult) => {
      if (result.status === "success") {
        prepareWorkspaceForNewSession();
        return;
      }
      if (result.status === "error") {
        const message =
          result.error instanceof Error ? result.error.message : "Unable to send prompt. Try again.";
        showStatus(message, "error", 4000);
      }
    },
    [prepareWorkspaceForNewSession, showStatus]
  );

  usePromptBootstrap(handlePromptBootstrapResult);
  useSpaceAutoName();

  const prepareNewChat = useCallback(() => {
    setDesktopChatScope("space");
    prepareChatNavigation();
  }, [prepareChatNavigation]);
  const createFreshConversation = useStartNewChat({
    activeProjectId,
    beforeOpen: prepareNewChat,
  });

  // As New chat opens one (useStartNewChat): the chat, its tab and the screen at once.
  const handlePrivateConversationCreated = useCallback((conversation: ConversationState) => {
    prepareNewChat();
    openConversationTab(conversation.localId, { fallbackConversation: conversation });
  }, [openConversationTab, prepareNewChat]);

  const handleCreatePrivateConversation = useCreatePrivateConversation({
    projectId: activeProjectId,
    userId: currentUserId,
    accessToken: auth.session?.access_token ?? null,
    createConversation,
    showStatus,
    onCreated: handlePrivateConversationCreated,
  });

  const handleCreateBlankProject = useCallback(
    async (
      projectName?: string,
      org?: { orgId?: string | null; orgSlug?: string | null; orgName?: string | null }
    ) => {
      const { projectInfo, projectName: resolvedName } = await createControllerSpace(projectName, org);
      if (!projectInfo?.projectId || !isUUID(projectInfo.projectId)) {
        showStatus("Unable to start a new space right now.", "error", 4000);
        throw new Error("project-create-failed");
      }
      writePendingProjectSwitch(projectInfo.projectId);
      createProject({
        projectId: projectInfo.projectId,
        projectName: resolvedName,
        orgId: projectInfo.orgId ?? null,
        orgName: projectInfo.orgName ?? null
      });
      prepareWorkspaceForNewSession();
      // The URL is the source of truth for project identity: access
      // hydration and the routing sync both follow ?projectId, so a store-only
      // switch would leave the composer locked behind a stale access check.
      navigateToDestination({ kind: "conversation", projectId: projectInfo.projectId });
      showStatus("Created a new space.", "success", 2500);
    },
    [createProject, navigateToDestination, prepareWorkspaceForNewSession, showStatus]
  );

  const handleCreateGithubProject = useCallback(
    async (
      projectName: string,
      org: { orgId?: string | null; orgSlug?: string | null; orgName?: string | null },
      github: { repo: string; ref?: string | null; githubDeviceAuthSessionId?: string | null },
    ): Promise<{ success: boolean; error?: string | null }> => {
      const { projectInfo, projectName: resolvedName } = await createControllerSpace(projectName, org);
      if (!projectInfo?.projectId || !isUUID(projectInfo.projectId)) {
        return { success: false, error: "Unable to start a new space right now." };
      }

      writePendingProjectSwitch(projectInfo.projectId);

      createProject({
        projectId: projectInfo.projectId,
        projectName: resolvedName,
        orgId: projectInfo.orgId ?? null,
        orgName: projectInfo.orgName ?? null
      });
      prepareWorkspaceForNewSession({ closeProjectLauncher: false });
      navigateToDestination({ kind: "conversation", projectId: projectInfo.projectId });

      const targetPath = controllerClient.projects.deriveGithubImportTargetPath(github.repo);
      const importIdentity = buildGithubImportRetryIdentity({
        projectId: projectInfo.projectId,
        sourceMessageId: "project-launcher",
        repo: github.repo,
        ref: github.ref ?? null,
        targetPath,
      });
      const importResult = await executeGithubProjectImport({
        projectId: projectInfo.projectId,
        repo: github.repo,
        ref: github.ref ?? null,
        targetPath,
        githubDeviceAuthSessionId: github.githubDeviceAuthSessionId ?? null,
        idempotencyKey: importIdentity.idempotencyKey,
      });
      if (!importResult.success) {
        return { success: false, error: importResult.error ?? "GitHub import failed." };
      }
      showStatus(
        formatGithubImportSuccessMessage({
          repo: github.repo,
          fileCount: importResult.fileCount ?? null,
          targetPath: importResult.targetPath ?? null,
        }),
        "success",
        3500,
      );
      if (importResult.notice) {
        showStatus(importResult.notice, "info", 9000, {
          id: "github-import-fit-notice",
          forceVisible: true,
        });
      }
      return { success: true };
    },
    [createProject, navigateToDestination, prepareWorkspaceForNewSession, showStatus]
  );

  const handleOpenSettingsTab = useCallback(
    (tab: SettingsTab, meta: { title: string; icon: ReactNode }) => {
      runAfterSidebarClose(() => {
        setPanelTabMeta("settings", meta);
        navigateToDestination({ kind: "panel", panel: "settings", settingsTab: tab });
      });
    },
    [navigateToDestination, runAfterSidebarClose, setPanelTabMeta]
  );

  const handleOpenOrgSettings = useCallback((organizationId?: string | null, category: "profile" | "members" = "profile") => {
    const orgId = organizationId ?? activeProjectSummary?.orgId ?? null;
    if (activeProjectSummary?.isPersonalHome && orgId === activeProjectSummary.orgId) return;
    runStudioNavigation(() => {
      setPanelTabMeta("settings", {
        title: orgId === activeProjectSummary?.orgId ? orgSettingsTitle : "Team settings",
        icon: <Group className="text-[16px]" aria-hidden="true" />,
      });
      navigateToDestination({ kind: "panel", panel: "settings", settingsTab: "org", settingsOrgId: orgId, settingsCategory: category });
    });
  }, [activeProjectSummary?.isPersonalHome, activeProjectSummary?.orgId, navigateToDestination, orgSettingsTitle, runStudioNavigation, setPanelTabMeta]);

  // ChatPanel's read-only notice cannot open a workspace tab itself:
  // WorkspaceTabsProvider is mounted below the providers that panel runs in, so
  // it asks here, the same way "instafy:open-source-control" does.
  useEffect(() => {
    if (typeof window === "undefined") {
      return undefined;
    }
    const handler = () => {
      handleOpenOrgSettings(undefined, "members");
    };
    window.addEventListener("instafy:open-org-members", handler);
    return () => {
      window.removeEventListener("instafy:open-org-members", handler);
    };
  }, [handleOpenOrgSettings]);

  const handleOpenProjectSettings = useCallback(() => {
    handleOpenSettingsTab("project", {
      title: "Space settings",
      icon: <Cube className="text-[16px]" aria-hidden="true" />
    });
  }, [handleOpenSettingsTab]);

  const handleOpenProfileSettings = useCallback(() => {
    runStudioNavigation(() => {
      setPanelTabMeta("settings", {
        title: "Your settings",
        icon: <User className="text-[16px]" aria-hidden="true" />
      });
      navigateToDestination({ kind: "panel", panel: "settings", settingsTab: "profile", teamId: homeContext ? null : navigationScope.orgKey });
    });
  }, [homeContext, navigateToDestination, navigationScope.orgKey, runStudioNavigation, setPanelTabMeta]);

  const handleNewProject = (preferredOrgId?: string | null) => {
    setProjectLauncherPreferredOrgId(preferredOrgId ?? null);
    // The name the team list shows for that team, so New space reads it at once.
    setProjectLauncherPreferredOrgName(preferredOrgId
      ? readCachedControllerOrgs(user?.email).find((org) => org.id === preferredOrgId)?.name ?? null
      : null);
    setIsProjectLauncherOpen(true);
    showStatus("Start a new space with a prompt or template.", "info", 3500);
  };


  useEffect(() => {
    if (!authLoading && !user) {
      navigate("/login", { replace: true });
    }
  }, [authLoading, navigate, user]);


  const handleSignOut = useCallback(async () => {
    try {
      await signOut?.();
      showStatus("Signed out.", "info", 2000);
      navigate("/login", { replace: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to sign out";
      showStatus(message, "error");
    }
  }, [navigate, showStatus, signOut]);
  const mobileOverviewSection = resolveMobileOverviewSection(activeWorkspaceTab, leftDrawer);
  const showMobileBottomDock = showTouchBottomDock && mobileOverviewSection !== null && !keyboardOpen;
  const handleMobileDockOpenChat = useCallback(() => {
    navigateToDestination({ kind: "panel", panel: "chat", workspaceTab: "history" });
  }, [navigateToDestination]);
  const handleMobileDockOpenProjects = useCallback(() => {
    navigateToDestination({ kind: "panel", panel: "projects" });
  }, [navigateToDestination]);
  const handleFilesMobileViewChange = useCallback(
    (nextView: FilesPanelMobileView) => {
      const change = resolveStudioFilesMobileViewChange({
        isLargeScreen,
        leftDrawer,
        preferredView: preferredFilesMobileView,
        requestedView: nextView,
      });
      setPreferredFilesMobileView(change.preferredView);
      if (change.shouldCloseExplorer) {
        requestHistoryPush();
        setLeftDrawer(null);
      }
    },
    [
      isLargeScreen,
      leftDrawer,
      preferredFilesMobileView,
      requestHistoryPush,
      setLeftDrawer,
    ],
  );
  const handleRequestCloseFilesExplorer = useCallback(() => {
    if (!isLargeScreen) {
      setPreferredFilesMobileView("viewer");
    }
    requestHistoryPush();
    if (leftDrawer === "files") {
      setLeftDrawer(null);
    }
  }, [isLargeScreen, leftDrawer, requestHistoryPush, setLeftDrawer]);
  const handleRequestOpenFilesExplorer = useCallback(() => {
    if (leftDrawer === "files") {
      return;
    }
    setPreferredFilesMobileView((current) =>
      resolvePreferredFilesMobileViewForExplorerOpen({
        isLargeScreen,
        preferredView: current,
      }),
    );
    requestHistoryPush();
    setLeftDrawer("files");
  }, [isLargeScreen, leftDrawer, requestHistoryPush, setLeftDrawer]);
  const projectAccessBlocked = controllerProjectMissing;
  const showSpaceRecovery = !directPanel && Boolean(projectDiscoveryError || (!activeProjectId && projectProvisionFailed));
  const visiblePanel = directPanel ?? activePanel;
  const sidebarActivePanel =
    leftDrawer === "files"
      ? "code"
      : leftDrawer === "sourceControl"
        ? "sourceControl"
        : visiblePanel;
  const shouldShowFilesWorkspace =
    !directPanel && !projectAccessBlocked &&
    (activeWorkspaceTab?.kind === "file" ||
      (activeWorkspaceTab?.kind === "panel" && activeWorkspaceTab.panel === "code"));
  const shouldRenderFilesExplorerPortal =
    leftDrawer === "files" && !shouldShowFilesWorkspace;
  const showMobileLeftDrawerOverlay =
    !isLargeScreen && leftDrawer !== null && leftDrawer !== "workspaces" && !(leftDrawer === "files" && shouldShowFilesWorkspace);
  const routeParams = new URLSearchParams(location.search);
  const routedPanel = routeParams.get("panel") ?? "chat";
  const homeLink = routedPanel === "home" && routeParams.get("view") !== "activity" && !routeParams.has("workspaceTab");
  const workspaceEmptyState = shouldShowFilesWorkspace ? null : resolveWorkspaceEmptyState({
    hasActiveTab: Boolean(activeWorkspaceTab),
    conversationTabsReady,
    // History can be ready one render before the provider applies the selected tab.
    restoringChat: routedPanel === "chat" && Boolean(activeProjectId) && conversations.length > 0 && !conversationTabsRestored,
    historyError: Boolean(remoteConversationHistoryError),
    projectAccessBlocked,
  });
  const workspaceLoadingChats = isWorkspaceLoadingChats(workspaceEmptyState, routedPanel);
  const topbarLocation = resolveTopbarLocation({
    drawerOverlay: showMobileLeftDrawerOverlay ? leftDrawer : null,
    loadingChats: workspaceLoadingChats,
  });
  const topbarLocationOverride = topbarLocation
    ? topbarLocation === "sourceControl"
      ? { ...topbarLocations.sourceControl, title: sourceControlTitle }
      : topbarLocations[topbarLocation]
    : null;

  const showChatActions = canUseCurrentSpace;

  const workspaceTabsElement = null;
  const panelScrollReady = projectReadyForWorkspace &&
    (!routeParams.get("projectId") || routeParams.get("projectId") === activeProjectId) &&
    routedPanel === activeWorkspaceTabPanel;
  const panelScrollIdentity = buildStudioPanelScrollIdentity({
    userId: currentUserId, projectId: activeProjectId,
    visitKey: getStudioVisitKey(location), panel: directPanel ?? activeWorkspaceTabPanel ?? "projects",
    section: routedPanel === "settings"
      ? JSON.stringify({ ...resolveSettingsRoute(location.search, settingsTab), organizationId: settingsOrgId })
      : routedPanel === "team" ? navigationScope.orgKey : null,
  });

  const [mobileDrawerActionsTarget, setMobileDrawerActionsTarget] = useState<HTMLDivElement | null>(null);
  const [desktopDrawerHeaderTarget, setDesktopDrawerHeaderTarget] = useState<HTMLDivElement | null>(null);
  const globalNavigationContext = usesGlobalNavigationContext(navigationScope.page, activeProjectId);
  const canListChats = Boolean(currentUserId && auth.session?.access_token && isAccountSwitchingAllowed());
  const signedIn = useSignedInAccounts(canListChats);
  // Keep the authorized list warm while the phone drawer is closed. Home
  // continues to use only the foreground login's inbox and notification data.
  const recentFeed = useRecentChats({
    visibleConversationId: visibleConversationControllerId,
    userId: currentUserId, signedIn, accessToken: auth.session?.access_token ?? null,
    inboxItems: homeAttentionInboxItems, notifications: notificationCenter.page.items, enabled: canListChats,
  });
  const hasUnreadChats = recentFeed.chats.some(chat => chat.unread) ||
    organizationTabActions.tabs.some(tab => Boolean(tab.badge));
  const mobileChatVisible = !isLargeScreen && !leftDrawer && activeWorkspaceTabKind === "conversation" &&
    visibleConversationLocalId === activeConversationId;
  const mobileChatPicker = {
    tabs: organizationTabActions.tabs,
    activeId: organizationTabActions.activeId,
    onSelect: (id: string) => {
      if (mobileChatVisible && id === organizationTabActions.activeId) handleMobileSidebarOpenChange(false);
      else organizationTabActions.onSelect(id);
    },
  };
  const spaceAvailable = activeProjectId && canUseCurrentSpace && navigationScope.orgKey === activeProjectOrgKey && !globalNavigationContext;
  // Activity already shows this login's recents. Allow the rail to reveal
  // cross-account shortcuts without exposing the space behind Activity.
  const homeShortcuts = isLargeScreen && globalNavigationContext && canListChats && !sidebarCollapsed &&
    (desktopChatScope === "recent" || (desktopChatScope === null && signedIn.length > 1));
  const recentActive = isLargeScreen && globalNavigationContext ? homeShortcuts
    : !spaceAvailable || (isLargeScreen ? desktopChatScope !== "space" : mobileBottomNavigation && mobileSheetScope === "recent");
  let chatList: ReactNode = null;
  if (recentActive && canListChats) {
    chatList = <StudioRecentChats key={currentUserId} userId={currentUserId} feed={recentFeed} mobile={!isLargeScreen}
      activeProjectId={activeProjectId} visibleConversationId={visibleConversationControllerId}
      activeSpace={isLargeScreen && spaceAvailable && conversationsProjectKey === activeProjectId
        ? { conversations, tabs: organizationTabActions.tabs } : undefined}
      picker={mobileBottomNavigation ? mobileChatPicker : undefined}
      onOpen={destination => openChatFromPress(destination, { restoreWorkspace: false })} />;
  } else if (!recentActive && spaceAvailable && (canListChats || !isLargeScreen)) {
    chatList = <StudioSpaceChats key={JSON.stringify([currentUserId, activeProjectId])} userId={currentUserId} projectId={activeProjectId}
      recent={recentFeed.chats} tabs={organizationTabActions.tabs}
      onOpen={conversationId => {
        if (mobileChatVisible && conversationId === activeConversationId) {
          handleMobileSidebarOpenChange(false);
        } else {
          openChatFromPress({ kind: "conversation", projectId: activeProjectId, conversationId }, { restoreWorkspace: true });
        }
      }} />;
  }
  const desktopPaneHeaderTarget = isLargeScreen && !sidebarCollapsed && !globalNavigationContext
    ? desktopDrawerHeaderTarget : null;

  const visibleSettingsTab = directPanel ? resolveSettingsRoute(location.search, settingsTab).tab : settingsTab;
  const renderSpaceIndependentPanel = (panel: StudioPanel, organizationId: string | null) => panel === "home" ? (
    routedPanel === "home" && !homeLink && <HomePanel canResumeConversation={canUseCurrentSpace && conversationsProjectKey === activeProjectId} inboxItems={homeAttentionInboxItems} refreshInbox={refreshHomeAttentionCount} notifications={notificationCenter} supportReports={bugReportController.supportUnreadReports} supportLoading={bugReportController.supportNotificationsLoading} supportError={bugReportController.supportNotificationsError} refreshSupport={() => bugReportController.refreshSupportNotifications()} onOpenSupport={bugReportController.onOpenBugReportInbox} />
  ) : panel === "team" ? (
    <TeamPanel organizationId={navigationScope.orgKey === "personal" ? null : navigationScope.orgKey} />
  ) : panel === "settings" ? (
    <SettingsPanel activeTab={visibleSettingsTab} organizationId={organizationId} onOrganizationChange={(id) => {
      navigateToDestination({ kind: "panel", panel: "settings", settingsTab: "org", settingsOrgId: id,
        settingsCategory: resolveSettingsRoute(window.location.search, "org").category });
    }} />
  ) : null;

  let workspaceContent: ReactNode;
  let workspaceContentIsLazy = false;
  if (directPanel) {
    workspaceContentIsLazy = directPanel !== "home";
    const routedSettingsOrgId = routeParams.get("settingsOrgId")?.trim() ?? "";
    workspaceContent = (
      <div className="flex h-full flex-col overflow-hidden">
        <StudioPanelScrollContainer identity={panelScrollIdentity} ready={panelScrollReady} className="flex-1 overflow-y-auto" data-testid="studio-panel-scroll">
          {renderSpaceIndependentPanel(directPanel, isUUID(routedSettingsOrgId) ? routedSettingsOrgId : null)}
        </StudioPanelScrollContainer>
      </div>
    );
  } else if (showSpaceRecovery) {
    // The picker would start a second discovery loop and show a second Retry.
    workspaceContent = <ProjectAccessRecoveryBanner onNewSpace={() => handleNewProject()} />;
  } else if (projectAccessBlocked) {
    const scroller = (
      <div className="flex-1 overflow-y-auto">
        <ProjectPickerPanel
          onCreateProject={handleCreateBlankProject}
          searchTerm={projectPickerSearchTerm}
          onSearchTermChange={setProjectPickerSearchTerm}
        />
      </div>
    );
    workspaceContent = (
      <div className="flex h-full flex-col overflow-hidden">
        {scroller}
      </div>
    );
  } else if (shouldShowFilesWorkspace) {
    workspaceContentIsLazy = true;
    workspaceContent = (
      <FilesPanel
        tabsSlot={workspaceTabsElement}
        previewOwnerId={user?.id ?? null}
        onDirectoryEntriesLoaded={knownWorkspaceFiles.recordDirectory}
        showExplorer
        explorerPortalTarget={filesExplorerPortalTarget}
        explorerHeaderPortalTarget={leftDrawer === "files" ? desktopPaneHeaderTarget : null}
        renderMobileExplorerHeader={!isLargeScreen ? header => renderMobileWorkspaceHeader(header, true) : undefined}
        mobileView={filesMobileView}
        onMobileViewChange={handleFilesMobileViewChange}
        onRequestOpenExplorer={handleRequestOpenFilesExplorer}
        onRequestCloseExplorer={handleRequestCloseFilesExplorer}
      />
    );
  } else if (!activeWorkspaceTab) {
    // The retry line belongs to the failed-fetch path only; a refresh that
    // fails after the tabs were restored leaves the space usable as is.
    const showHistoryRetry = !conversationTabsReady && Boolean(remoteConversationHistoryError);
    workspaceContent = workspaceEmptyState === "hydrating" ? (
      <WorkspaceHydratingFrame loadingChats={workspaceLoadingChats} />
    ) : (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-slate-500">
        <p>Open a panel to get started.</p>
        {showHistoryRetry ? (
          <div role="status" className="flex items-center gap-2" data-testid="workspace-history-retry">
            <span>Couldn’t load this space’s chats.</span>
            <Button size="xs" variant="ghost" onPress={retryRemoteConversationHistory}>Retry</Button>
          </div>
        ) : null}
      </div>
    );
  } else if (activeWorkspaceTab.kind === "jobThread") {
    workspaceContent = (
      <div className="flex h-full flex-col">
        <div className="flex-1 min-h-0">
          <ChatPanel jobThread={{ conversationId: activeWorkspaceTab.conversationId, jobId: activeWorkspaceTab.jobId }} />
        </div>
      </div>
    );
  } else if (activeWorkspaceTab.kind === "conversation") {
    workspaceContent = (
      <div className="flex h-full flex-col">
        <div className="flex-1 min-h-0">
          <ChatPanel />
        </div>
      </div>
    );
  } else if (activeWorkspaceTab.kind === "gitDiff") {
    workspaceContentIsLazy = true;
    workspaceContent = (
      <GitDiffView path={activeWorkspaceTab.path} commitRange={activeWorkspaceTab.commitRange} />
    );
  } else if (activeWorkspaceTab.kind === "gitReview") {
    workspaceContentIsLazy = true;
    workspaceContent = <GitReviewView review={activeWorkspaceTab.review} />;
  } else if (activeWorkspaceTab.kind === "panel") {
    if (activeWorkspaceTab.panel === "chat") {
      workspaceContent = (
        <div className="flex h-full flex-col">
          <div className="flex-1 min-h-0">
            <ChatPanel />
          </div>
        </div>
      );
    } else if (activeWorkspaceTab.panel === "sourceControl") {
      workspaceContentIsLazy = true;
      workspaceContent = (
        <div className="flex h-full flex-col overflow-hidden">
          <SourceControlDrawer title={sourceControlTitle} />
        </div>
      );
    } else if (activeWorkspaceTab.panel === "projects") {
      const scroller = (
        <StudioPanelScrollContainer identity={panelScrollIdentity} ready={panelScrollReady} className="flex-1 overflow-y-auto">
          <ProjectPickerPanel
            onCreateProject={handleCreateBlankProject}
            searchTerm={projectPickerSearchTerm}
            onSearchTermChange={setProjectPickerSearchTerm}
          />
        </StudioPanelScrollContainer>
      );
      workspaceContent = (
        <div className="flex h-full flex-col overflow-hidden">
          {scroller}
        </div>
      );
    } else {
      workspaceContentIsLazy = activeWorkspaceTab.panel !== "home";
      const scroller = (
        <StudioPanelScrollContainer identity={panelScrollIdentity} ready={panelScrollReady} className="flex-1 overflow-y-auto" data-testid="studio-panel-scroll">
          {renderSpaceIndependentPanel(activeWorkspaceTab.panel, settingsOrgId) ?? (activeWorkspaceTab.panel === "credits" ? (
            <CreditsPanel />
          ) : activeWorkspaceTab.panel === "extensions" ? (
            <ExtensionsPanel />
          ) : activeWorkspaceTab.panel === "skills" ? (
            <SkillsPanel />
          ) : activeWorkspaceTab.panel === "secrets" ? (
            <SecretsPanel />
          ) : activeWorkspaceTab.panel === "ai" ? (
            <AiPanel />
          ) : activeWorkspaceTab.panel === "automations" ? (
            <AutomationsPanel />
          ) : activeWorkspaceTab.panel === "machines" ? (
            <MachinesPanel />
          ) : null)}
        </StudioPanelScrollContainer>
      );
      workspaceContent = (
        <div className="flex h-full flex-col overflow-hidden">
          {scroller}
        </div>
      );
    }
  }
  workspaceContent = <StudioDraftPanel value={directPanel ?? activeWorkspaceTabPanel ?? "chat"}>{workspaceContent}</StudioDraftPanel>;
  const mobileOverviewDock = showMobileBottomDock && mobileOverviewSection ? (
    <MobileBottomDock
      activeSlot={mobileOverviewSection}
      homeAttentionCount={homeAttentionCount}
      onHomePress={handleOpenHome}
      onChatPress={handleMobileDockOpenChat}
      onProjectsPress={handleMobileDockOpenProjects}
    />
  ) : null;
  const mobileTopbarNavigation = !isLargeScreen ? {
    openingChat: topbarLocation === "chat",
    // Opening navigation adds history entries within the same page visit.
    // Keep its trigger mounted so the modal can restore keyboard focus on close.
    visitKey: getStudioVisitKey(location),
    history: studioHistory,
    onOpenPicker: handleToggleSidebar,
    onOpenRecent: canListChats ? handleOpenChatNavigation : undefined,
    onSwitchSpace: () => openMobileContextDirectory(homeContext ? "teams-and-spaces" : "spaces"),
  } : undefined;
  const hideMobileContextWhileTyping = shouldHideContextWhileTyping({
    isTouchConversation: touchLikeInput && isChatSurfaceVisible && !showMobileLeftDrawerOverlay,
    keyboardOpen: keyboardOpen || !!previewKeyboardOpen,
    viewportHeightPx,
  });
  const shortPreview = previewKeyboardOpen && hideMobileContextWhileTyping;
  // Landscape Safari can leave just 29px. If even a 46px tab row and a
  // 44px field with 10px insets cannot coexist, restore tabs on keyboard dismissal.
  const previewFieldOnly = shortPreview && viewportHeightPx !== null && viewportHeightPx < 110;
  if (!isChatSurfaceVisible || projectAccessBlocked) {
    workspaceContent = (
      <StudioPanelPerformance
        projectId={activeProjectId}
        organizationId={activeProjectSummary?.orgId ?? null}
        enabled={Boolean(directPanel) || !activeProjectId || conversationsProjectKey === activeProjectId}
        loading={!directPanel && (!projectReadyForWorkspace || !workspaceContent || (!activeWorkspaceTab && !projectAccessBlocked))}
        error={projectReadyForWorkspace && projectAccessBlocked && !directPanel}
        deferred={workspaceContentIsLazy}
        requestedPanel={directPanel ?? (projectAccessBlocked ? "projects" : activePanel)}
      >
        {workspaceContent}
      </StudioPanelPerformance>
    );
  }
  const workspaceSurface = shouldShowFilesWorkspace ? (
    <div className="studio-content-surface flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-slate-700 dark:text-slate-200">
      <div key={activeProjectId ?? "files-workspace"} className="min-h-0 flex-1">
        {workspaceContent}
      </div>
      {!showMobileLeftDrawerOverlay ? mobileOverviewDock : null}
    </div>
  ) : (
    <div className="studio-content-surface flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-slate-700 dark:text-slate-200">
      {workspaceTabsElement}
      {conversationWorkspace && !directPanel ? <ConversationWorkspaceViews /> : null}
      <div className="flex-1 overflow-hidden">
        <div key={directPanel ? getTabIdForPanel(directPanel) : activeWorkspaceTab?.id ?? "empty"} className="h-full" id={activeWorkspaceTab?.workspaceOwner ? "conversation-workspace-resource" : undefined} role={activeWorkspaceTab?.workspaceOwner ? "tabpanel" : undefined} aria-label={activeWorkspaceTab?.workspaceOwner ? activeWorkspaceTab.title : undefined}>
          {workspaceContent}
        </div>
      </div>
      {!showMobileLeftDrawerOverlay ? mobileOverviewDock : null}
    </div>
  );

  const [desktopContextTarget, setDesktopContextTarget] = useState<HTMLDivElement | null>(null);
  const [mobileContextTarget, setMobileContextTarget] = useState<HTMLDivElement | null>(null);
  const desktopSearchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileSearchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overlaySearchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const workspaceSearchContext = resolveStudioSearchContext(
    { id: navigationScope.orgKey, name: activeTeamName },
    activeProjectSummary ? { id: activeProjectSummary.id, orgId: activeProjectSummary.orgId, name: activeProjectName ?? activeProjectSummary.name } : null,
    projectAccessBlocked,
  );
  const homeSearchTeam = homeListState.teamFilter === "all" ? null : {
    id: homeListState.teamFilter,
    name: homeListState.teamFilter === "personal" ? "Personal"
      : readCachedControllerOrgs(user?.email).find(org => org.id === homeListState.teamFilter)?.name ?? "Team",
  };
  const { org: searchOrg, space: searchSpace } = navigationScope.page === "home"
    ? { org: homeSearchTeam, space: null }
    : navigationScope.page === "account" ? { org: null, space: null } : workspaceSearchContext;
  const searchNavigation = useStudioSearchNavigation({
    viewerUserId: currentUserId, location, activeProjectId,
    projectReady: projectReadyForWorkspace, projectAccessBlocked, conversationsProjectKey,
    navigateToDestination, openFileTab, getSearchOriginToken: searchHistory.getOriginToken,
  });
  const searchData = useStudioSearchRecords({
    viewerUserId: currentUserId,
    enabled: searchRequest?.key === searchKey && searchRequest.open,
    query: searchRequest?.key === searchKey ? searchRequest.query : '',
    restoreMessagePages: searchRequest?.key === searchKey ? searchRequest.restoreMessagePages : undefined,
    restoreSpacePages: searchRequest?.key === searchKey ? searchRequest.restoreSpacePages : undefined,
    scope: searchRequest?.key === searchKey ? searchRequest.scope : searchSpace ? "space" : searchOrg ? "org" : "all",
    orgId: searchOrg?.id ?? null,
    spaceId: searchSpace?.id ?? null,
    projects: projectList,
    knownFiles: knownWorkspaceFiles.files,
    activeConversations: activeProjectId && conversationsProjectKey === activeProjectId ? { projectId: activeProjectId, items: conversations } : null,
    onActivate: searchNavigation.activateTarget,
  });
  const search = useStudioSearch({
    scopeKey: searchKey, org: personalHomeActive ? null : searchOrg, space: searchSpace, records: searchData.records,
    loading: searchData.loading, error: searchData.error, onRetry: searchData.retry, notice: searchData.notice,
    remainingSpaces: searchData.remainingSpaces, onLoadMoreSpaces: searchData.loadMoreSpaces, spacePageCount: searchData.spacePageCount,
    hasMoreMessages: searchData.hasMoreMessages, loadingMoreMessages: searchData.loadingMoreMessages,
    onLoadMoreMessages: searchData.loadMoreMessages, messagePageCount: searchData.messagePageCount,
    restoreSession: searchHistory.restoredSession, onBeforeResultActivate: searchHistory.remember, onDismiss: searchHistory.dismiss,
    fullPage: true, returnFocusRef: isLargeScreen ? desktopSearchTriggerRef : showMobileLeftDrawerOverlay ? overlaySearchTriggerRef : mobileSearchTriggerRef,
    onRequestChange: request => setSearchRequest({ ...request, key: searchKey }),
    onOpen: () => { if (!isLargeScreen) runAfterSidebarClose(() => {}); },
  });
  closeSearchForNavigation.current = () => { search.closeSearch(false); searchNavigation.cancelPending(); };
  // Toasts sit over the workspace (or the search that takes its place), never
  // over the navigation beside it.
  const workspaceToastArea = useToastAreaRef<HTMLDivElement>(true);
  const searchToastArea = useToastAreaRef<HTMLDivElement>(true);
  useNativeBackButtonAction(search.open, () => search.closeSearch(), 200);
  const contextHomeActive = personalHomeActive || navigationScope.page === "home";
  const accountOverview = navigationScope.page === "account";
  // Settings can open before space access resolves. A space link reserves
  // the sidebar's width without exposing its controls during that check.
  const reserveContext = accountOverview && !projectInitialized && Boolean(routeParams.get("projectId")?.trim());
  const railOnly = globalNavigationContext && !reserveContext;
  const handleAccountReturn = () => runStudioNavigation(() => {
    if (studioHistory.canGoBack) studioHistory.goBack();
    else handleOpenHome();
  });
  const compactMobileSettingsHeader = conversationWorkspace && visiblePanel === "settings";
  const mobileSettingsTitle = visibleSettingsTab === "profile" ? "Your settings" : visibleSettingsTab === "project" ? "Space settings"
    : navigationScope.orgKey === "personal" ? "Personal settings" : "Team settings";
  const mobilePageTitle = topbarLocationOverride?.title ?? (compactMobileSettingsHeader ? mobileSettingsTitle : navigationScope.page === "workspace"
    ? activeWorkspaceTab?.title ?? "Space"
    : navigationScope.page === "account" ? "Your settings" : contextHomeActive ? "Activity" : activeTeamName);
  const mobileContextHeader = (overlay = false) => <StudioMobileContextHeader
    teamName={activeTeamName} teamAvatarUrl={activeTeamAvatarUrl} accentColor={selectedTeamMetadata?.accentColor} teamId={navigationScope.orgKey}
    projects={projectList} activeProjectId={activeProjectId} attentionCounts={homeAttentionByProject}
    orgContext={orgContext}
    accountOverview={accountOverview && !overlay} onAccountReturn={handleAccountReturn}
    homeActive={contextHomeActive} homeOverview={homeOverview && !overlay} onHomeReturn={handleHomeReturn} homeAttentionCount={homeAttentionCount} searchRef={overlay ? overlaySearchTriggerRef : mobileSearchTriggerRef}
    onHome={handleOpenHome} onSearch={search.openSearch} onProfile={handleOpenProfileSettings}
    onSupport={() => runStudioNavigation(bugReportController.onOpenBugReportInbox)}
    onSignOut={() => runStudioNavigation(() => { void handleSignOut(); })}
    onTeam={() => handleOpenTeam(navigationScope.orgKey)}
    onSettings={navigationScope.orgKey === "personal" ? undefined : () => handleOpenOrgSettings(navigationScope.orgKey)}
    onSwitchTeam={() => openMobileContextDirectory("teams-and-spaces")}
    onBrowseSpaces={() => openMobileContextDirectory(homeContext ? "teams-and-spaces" : "spaces")}
    onManageConnections={manageConnections}
    onNewSpace={() => runStudioNavigation(() => handleNewProject(homeContext || navigationScope.orgKey === "personal" ? null : navigationScope.orgKey))}
    onSpace={id => handleActivateProject(id, navigationScope.orgKey)}
  />;

  const mobileDrawerPageHeader = !isLargeScreen && leftDrawer === "sourceControl"
    ? { title: sourceControlTitle, actions: <div ref={setMobileDrawerActionsTarget} /> }
    : undefined;

  const renderMobileWorkspaceHeader = (pageHeader?: MobilePageHeader, includeRecovery = false) => (
    <><StudioTopBar
      contextHeaderAbove={!conversationWorkspace}
      compactMobileContext={conversationWorkspace ? {
        onSearch: search.openSearch,
        searchTriggerRef: showMobileLeftDrawerOverlay ? overlaySearchTriggerRef : mobileSearchTriggerRef,
      } : undefined}
      mobileNavigation={mobileTopbarNavigation}
      mobilePageHeader={pageHeader}
    />{includeRecovery ? <ProjectAccessRecoveryBanner><WorkspaceAvailabilityBanner /></ProjectAccessRecoveryBanner> : null}</>
  );

  if (!user) return null;

  return (
    <StudioNavigationProvider value={runStudioNavigation}>
    <PageTitleInNavigationContext.Provider value={accountOverview ? "Your settings" : homeOverview ? "Activity" : isLargeScreen ? null : mobilePageTitle}>
    <StudioListNavigationProvider value={listNavigation}>
    <StudioSearchReturnProvider value={{ originToken: searchHistory.originToken, returnToResults: () => runStudioNavigation(searchHistory.returnToResults) }}>
    <ControllerNoticeActionsProvider value={controllerNoticeActionsValue}>
      <div
        className="studio-context-layout relative flex h-screen min-h-screen overflow-hidden bg-slate-50 dark:bg-[var(--color-studio-dark-canvas)]"
        data-keyboard-open={keyboardOpen || undefined}
        data-keyboard-moving={keyboardMotion}
        data-dismiss-waiting={waitingForDismissResize}
        data-rotating={rotationStartPx ? (rotating ? "keyboard" : "return") : rotating}
        data-native-ios={Capacitor.getPlatform() === "ios" || undefined}
        data-preview-keyboard={previewKeyboardOpen ? (shortPreview ? "short" : "open") : undefined}
        data-preview-field-only={previewFieldOnly || undefined}
        data-conversation-workspace={conversationWorkspace}
        data-search-open={search.open}
        data-wide={isLargeScreen}
        data-linked-navigation={isLargeScreen && !railOnly && !search.open}
        data-titlebar-free={desktopTitleBarFree()}
        style={{
          ...viewportHeightStyle,
          ...(dismissStartPx && { "--studio-dismiss-start": `${dismissStartPx}px` }),
          ...(rotationStartPx && { "--studio-rotation-start": `${rotationStartPx}px` }),
          paddingLeft: "var(--instafy-safe-area-inset-left)",
          paddingRight: "var(--instafy-safe-area-inset-right)",
          ...({ "--studio-context-top": desktopTitleBarFree() ? "0px" : "var(--instafy-safe-area-inset-top)", } as React.CSSProperties),
        }}
      >
        <WorkspaceControlsProvider
          value={{
            userId: currentUserId,
            userEmail: user?.email ?? null,
            homeAttentionCount,
            hasUnreadChats,
            homeAttentionByProject,
            homeAttentionByOrg,
            onSignOut: handleSignOut,
            activeProjectName,
            sidebarCollapsed,
            sidebarOpen: isLargeScreen ? !sidebarCollapsed && !globalNavigationContext : mobileSidebarOpen,
            navigationPage: showMobileLeftDrawerOverlay ? "workspace" : navigationScope.page,
            activeTeamName,
            activeTeamAvatarUrl,
            organizationChatTabs: organizationTabActions,
            onOpenHome: handleOpenHome,
            onManageSpaceConnections: manageConnections,
            onOpenTeamSwitcher: () => handleWorkspaceSwitcherOpenChange(true),
            onNavigateBack: handleNavigateBack,
            onToggleSidebar: handleToggleSidebar,
            onOpenChatNavigation: handleOpenChatNavigation,
            onBrowseChats: handleOpenConversationHistory,
            chatNavigationLabel: searchHistory.originToken ? "Back to results" : listNavigation.returnLabel ?? "Back to chats",
            onStartNewProject: handleNewProject,
            onStartNewConversation: createFreshConversation,
            onStartPrivateConversation: handleCreatePrivateConversation,
            showChatActions,
            onOpenProjectPicker: handleOpenProjectPicker,
            onOpenOrgSettings: handleOpenOrgSettings,
            onOpenProjectSettings: handleOpenProjectSettings,
            onOpenProfileSettings: handleOpenProfileSettings,
            onOpenBugReport: bugReportController.onOpenBugReport,
            onOpenBugReportInbox: bugReportController.onOpenBugReportInbox,
            onOpenDiagnostics: openDiagnostics,
            supportUnreadCount: bugReportController.supportUnreadCount,
            topbarLocationOverride,
            shakeToReportEnabled: bugReportController.shakeToReportEnabled,
            onToggleShakeToReport: bugReportController.onToggleShakeToReport,
            onSimulateShakeToReport: bugReportController.onSimulateShakeToReport,
            onTestShakeToReport: bugReportController.onTestShakeToReport,
            shakeToReportStatus: bugReportController.shakeToReportStatus,
          }}
        >
          {manageConnections && activeProjectId === connectionsProjectId ? (
            <ManageSpaceConnections key={`${currentUserId}:${activeProjectId}`} projectId={activeProjectId} onClose={() => setConnectionsProjectId(null)} />
          ) : null}
          {homeRequest || homeLink ? <HomeChatActions key={`${location.key}:${homeRequest}`} activeProjectId={canUseCurrentSpace ? activeProjectId : null}
            shortcut={{
              allowCreate: Boolean(homeRequest),
              cancel: () => homeLink ? openActivity(true) : setHomeRequest(0),
              unavailable: () => { setHomeRequest(0); openActivity(homeLink); },
            }}
            onOpen={(projectId, conversationControllerId) => {
              setHomeRequest(0);
              const conversationId = showChatTranscript(projectId, conversationControllerId);
              navigateToDestination({ kind: "conversation", projectId, conversationId, conversationControllerId }, { replace: homeLink });
            }}
          /> : null}
          {shouldRenderFilesExplorerPortal ? (
            <FilesPanel
              renderMode="portal"
              previewOwnerId={user?.id ?? null}
              onDirectoryEntriesLoaded={knownWorkspaceFiles.recordDirectory}
              showExplorer
              explorerPortalTarget={filesExplorerPortalTarget}
              explorerHeaderPortalTarget={leftDrawer === "files" ? desktopPaneHeaderTarget : null}
              renderMobileExplorerHeader={!isLargeScreen ? header => renderMobileWorkspaceHeader(header, true) : undefined}
              mobileView={filesMobileView}
              onMobileViewChange={handleFilesMobileViewChange}
              onRequestOpenExplorer={handleRequestOpenFilesExplorer}
              onRequestCloseExplorer={handleRequestCloseFilesExplorer}
            />
          ) : null}
          {isLargeScreen ? <StudioDesktopHeader contextRef={setDesktopContextTarget} searchTriggerRef={desktopSearchTriggerRef}
            searchOpen={search.open} onSearch={search.openSearch} orgContext={orgContext} orgName={activeTeamName} accentColor={selectedTeamMetadata?.accentColor}
            drawerHeaderRef={setDesktopDrawerHeaderTarget} drawerWidth={leftDrawer ? leftDrawerWidth : 0}
            navigationCollapsed={sidebarCollapsed} onToggleSidebar={handleToggleSidebar} navigationHidden={railOnly && !homeShortcuts} homeOverview={homeOverview} onHomeReturn={handleHomeReturn}
            accountOverview={accountOverview} onAccountReturn={handleAccountReturn}>
            <StudioTopBar newChatInSidebar inlineDesktop history={studioHistory} />
          </StudioDesktopHeader> : null}
          {isLargeScreen ? (
              <StudioSidebar
                navigationPresentation="path"
                navigationHeaderExternal
                navigationToggleExternal
                compactContextHeader={!search.open}
                navigationHeaderPortalTarget={desktopContextTarget}
                renderNavigationHeader={context => search.open
                  ? search.renderControl(false, <StudioSearchContext scope={search.scope} context={context} onBroaden={search.changeScope} />)
                  : homeOverview || accountOverview ? null : <div className="studio-desktop-context" role="group" aria-label="Active space">
                    {context.space}
                  </div>}
                onNavigationHeaderAction={() => search.closeSearch(false)}
                chatList={chatList}
                recentActive={recentActive && !sidebarCollapsed}
                onToggleRecent={canListChats ? () => {
                  setDesktopChatScope(sidebarCollapsed || !recentActive ? "recent" : "space");
                  if (sidebarCollapsed) setSidebarCollapsed(false);
                } : undefined}
                items={sidebarItems}
                moreItems={sidebarMoreItems}
                activePanel={sidebarActivePanel}
                pinnedPanel={null}
                onSelect={handleNavigationPanelSelect}
                selectedOrgKey={navigationScope.orgKey}
                onOpenTeam={handleOpenTeam}
                onReturnToTeam={handleReturnToTeam}
                onActivateProject={handleActivateProject}
                onActiveTeamChange={handleActiveTeamChange}
                hideContext={globalNavigationContext}
                reserveContext={reserveContext && !search.open}
                onOpenConversationHistory={handleOpenConversationHistory}
                isConversationHistoryActive={isConversationHistoryActive}
                workspaceSwitcherOpen={leftDrawer === "workspaces"}
                onWorkspaceSwitcherOpenChange={handleWorkspaceSwitcherOpenChange}
                workspaceSwitcherPortalTarget={workspaceSwitcherPortalTarget}
                workspaceSwitcherHeaderPortalTarget={leftDrawer === "workspaces" ? desktopPaneHeaderTarget : null}
                collapsed={sidebarCollapsed}
              />
          ) : null}

          {isLargeScreen && leftDrawer ? (
            <div
              className="studio-context-drawer relative flex h-full shrink-0"
              style={{ width: `${leftDrawerWidth}px` }}
            >
              <div className="studio-content-surface flex h-full min-w-0 flex-1 flex-col border-r border-slate-200/70 dark:border-[color:var(--color-studio-dark-divider)]">
                {leftDrawer === "history" ? (
                  <ConversationHistoryTab
                    headerPortalTarget={desktopPaneHeaderTarget}
                    onStartNewConversation={createFreshConversation}
                    onRequestClose={() => {
                      requestHistoryPush();
                      setLeftDrawer(null);
                    }}
                  />
                ) : leftDrawer === "workspaces" ? (
                  <div
                    ref={handleWorkspaceSwitcherPortalRef}
                    className="flex-1 min-h-0"
                    data-testid="workspace-switcher-drawer"
                  />
                ) : leftDrawer === "files" ? (
                  <div
                    ref={handleFilesExplorerPortalRef}
                    className="flex-1 min-h-0"
                    data-testid="files-explorer-drawer"
                  />
                ) : leftDrawer === "sourceControl" ? (
                  <SourceControlDrawer
                    headerPortalTarget={desktopPaneHeaderTarget}
                    title={sourceControlTitle}
                    onRequestClose={() => {
                      requestHistoryPush();
                      setLeftDrawer(null);
                    }}
                  />
                ) : null}
              </div>
              <button
                type="button"
                aria-label="Resize left drawer"
                data-testid="left-drawer-resize-handle"
                onPointerDown={handleLeftDrawerResizeStart}
                className="group absolute -right-1 top-0 z-20 h-full w-2 cursor-col-resize touch-none select-none focus:outline-none"
              >
                <span
                  aria-hidden="true"
                  className={[
                    "pointer-events-none absolute left-1/2 top-1/2 h-14 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-300 transition-opacity dark:bg-white/25",
                    leftDrawerResizing ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  ].join(" ")}
                />
              </button>
            </div>
          ) : null}

          {search.open ? <div ref={searchToastArea} className="studio-context-search-screen">
            {!isLargeScreen ? <header className="studio-context-search-mobile" aria-label="Search">{search.renderControl()}</header> : null}
            {isLargeScreen ? <StudioHistoryControls history={studioHistory} className="self-start px-1" />
              : <div className="px-1"><MobileStudioHistoryControls history={studioHistory} returnToSearch={false} /></div>}
            <main className="flex min-h-0 min-w-0 flex-1" aria-label="Search results" data-testid="studio-search-screen">{search.results}</main>
          </div> : null}
          <div
            ref={workspaceToastArea}
            className="studio-context-workspace flex flex-1 min-h-0 min-w-0 flex-col"
            data-typing-compact={(!isLargeScreen && keyboardOpen && viewportHeightPx !== null && viewportHeightPx < 480) || undefined}
            data-short-keyboard={(!isLargeScreen && hideMobileContextWhileTyping) || undefined}
            hidden={search.open}
            aria-hidden={search.open || showMobileLeftDrawerOverlay || undefined}
            inert={search.open || showMobileLeftDrawerOverlay || undefined}
          >
            {!isLargeScreen && !hideMobileContextWhileTyping && (accountOverview || !conversationWorkspace || navigationScope.page !== "workspace" && !compactMobileSettingsHeader) ? mobileContextHeader() : null}
            {!isLargeScreen && !shortPreview && !homeOverview && !accountOverview ? compactMobileSettingsHeader ? renderMobileWorkspaceHeader({ title: mobilePageTitle, actions: null }) : navigationScope.page === "workspace" ? shouldShowFilesWorkspace && filesMobileView === "tree" ? null : renderMobileWorkspaceHeader(!showMobileLeftDrawerOverlay && filesMobileView === "tree" ? mobileDrawerPageHeader : undefined) : <div className={`flex min-h-14 shrink-0 items-center gap-2 border-b border-slate-200/70 bg-slate-50 px-1 py-1 ${DARK_RAIL_SURFACE_CLASS}`}>
              <IconButton variant="ghost" aria-label="Open navigation" data-testid="topbar-sidebar-toggle" onPress={handleToggleSidebar} className="!min-h-12 !min-w-12"><SidebarExpand className="h-[18px] w-[18px]" aria-hidden="true" /></IconButton>
              <MobileStudioHistoryControls history={studioHistory} />
              <h1 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-700 dark:text-slate-200">{mobilePageTitle}</h1>
            </div> : null}
            {!showSpaceRecovery && !showMobileLeftDrawerOverlay && !(!isLargeScreen && shouldShowFilesWorkspace && filesMobileView === "tree") ? <ProjectAccessRecoveryBanner>
              {(!homeOverview && !accountOverview) || leftDrawer === "files" || leftDrawer === "sourceControl" ? <WorkspaceAvailabilityBanner /> : null}
            </ProjectAccessRecoveryBanner> : null}
            {/* relative: the participants drawer overlays the right edge of the
                workspace content rather than pushing it, so it never competes
                with the code/preview panel for width. */}
            <div className="relative flex flex-1 min-h-0 min-w-0 outline-none" tabIndex={-1} data-testid="studio-context-workspace-focus">
              <div
                className={
                  isLargeScreen
                    ? "flex flex-1 min-h-0 min-w-0"
                    : "flex flex-1 min-h-0 min-w-0 flex-col gap-3 overflow-hidden"
                }
              >
                <KeyboardTurnContext.Provider value={!!rotationStartPx}>{workspaceSurface}</KeyboardTurnContext.Provider>
              </div>
              {isChatSurfaceVisible && participantsDrawerOpen ? (
                <ParticipantsDrawer
                  projectId={activeProjectId}
                  onClose={() => setParticipantsDrawerOpen(false)}
                  onOpenMachine={(runtimeId) => {
                    // Deep-link: focus that machine on the Machines page, then
                    // open the page (which replaces the chat surface).
                    setMachinesPanelFocus(runtimeId);
                    openPanelTab("machines", { activate: true });
                  }}
                />
              ) : null}
            </div>
          </div>

          {!search.open && !isLargeScreen ? (
            <StudioMobileSidebarOverlay isOpen={mobileSidebarOpen || routeOwnedMobileWorkspaceDrawer}
              presentation={mobileBottomNavigation ? "bottom" : "side"}
              pickerSize={(mobileSidebarOpen || routeOwnedMobileWorkspaceDrawer) && mobileBottomNavigation && recentActive && chatList
                ? mobileChatPickerSize({ userId: currentUserId, feed: recentFeed, picker: mobileChatPicker })
                : undefined}
              showCloseFooter={mobileSidebarNavigation.view !== "sidebar"}
              onClose={() => handleMobileSidebarOpenChange(false)}
              contextBar={mobileSidebarNavigation.view !== "sidebar" || leftDrawer === "workspaces" ? null : mobileBottomNavigation ?
                <div className="shrink-0 px-2 pb-1">
                  <MobileChatDock active={recentActive ? "recent" : "space"} hasUnreadChats={hasUnreadChats}
                    onOpenHome={handleOpenHome} onOpenChatNavigation={scope => {
                      if (scope === (recentActive ? "recent" : "space")) handleMobileSidebarOpenChange(false);
                      else setMobileSheetScope(scope);
                    }} />
                </div> :
                <div className="studio-mobile-context-header">
                  <IconButton variant="ghost" onPress={() => handleMobileSidebarOpenChange(false)}
                    aria-label="Close navigation" title="Close navigation" aria-expanded="true"
                    data-testid={conversationWorkspace ? "mobile-navigation-close" : "sidebar-drawer-toggle"} className="!min-h-12 !min-w-12 shrink-0">
                    <SidebarCollapse className="h-[18px] w-[18px]" aria-hidden="true" />
                  </IconButton>
                  <div ref={setMobileContextTarget} className="min-w-0 flex-1" />
                  <IconButton variant="ghost" aria-label="Search" title="Search" onPress={search.openSearch} data-testid="mobile-navigation-sheet-search" className="!min-h-12 !min-w-11 shrink-0"><Search className="h-[18px] w-[18px]" aria-hidden="true" /></IconButton>
                </div>}>
              <StudioSidebar
                navigationPresentation="path"
                workspaceSwitcherInitialMode={mobilePickerMode}
                navigationHeaderExternal
                navigationToggleExternal
                navigationHeaderPortalTarget={mobileContextTarget}
                mobileOverlay
                mobileSheet={mobileBottomNavigation}
                chatList={chatList}
                recentActive={recentActive}
                onSheetSearch={search.openSearch}
                mobileSheetContent={mobileBottomNavigation ? chatList ??
                  <OpenChatList {...mobileChatPicker}
                    spaceName={activeProjectName ?? "this space"} testIdPrefix="mobile-navigation-chat"
                  /> : undefined}
                hideContext={globalNavigationContext}
                mobileNavigation={mobileSidebarOpen ? mobileSidebarNavigation : undefined}
                runSidebarAction={runStudioNavigation}
                items={sidebarItems}
                moreItems={sidebarMoreItems}
                activePanel={sidebarActivePanel}
                pinnedPanel={null}
                onRequestClose={() => handleMobileSidebarOpenChange(false)}
                onSelect={handleNavigationPanelSelect}
                onOpenConversationHistory={handleOpenConversationHistory}
                isConversationHistoryActive={isConversationHistoryActive}
                selectedOrgKey={navigationScope.orgKey}
                onOpenTeam={handleOpenTeam}
                onReturnToTeam={handleReturnToTeam}
                onActivateProject={handleActivateProject}
                onActiveTeamChange={handleActiveTeamChange}
                workspaceSwitcherOpen={leftDrawer === "workspaces"}
                onWorkspaceSwitcherOpenChange={handleWorkspaceSwitcherOpenChange}
                workspaceSwitcherPortalTarget={workspaceSwitcherPortalTarget}
                collapsed={false}
              />
            </StudioMobileSidebarOverlay>
          ) : null}

          {showMobileLeftDrawerOverlay ? (
            <div
              className="fixed inset-0 z-[60] flex h-full flex-col bg-white dark:bg-[var(--color-studio-dark-panel)]"
              data-testid="mobile-left-drawer-overlay"
              hidden={search.open}
              inert={search.open || mobileSidebarOpen || undefined}
              aria-hidden={search.open || mobileSidebarOpen || undefined}
              style={{
                ...viewportHeightStyle,
                paddingBottom: showMobileBottomDock || keyboardOpen ? "0px" : "var(--instafy-safe-area-inset-bottom)",
                paddingLeft: "var(--instafy-safe-area-inset-left)",
                paddingRight: "var(--instafy-safe-area-inset-right)",
              }}
            >
              {!conversationWorkspace ? mobileContextHeader(true) : null}
              {leftDrawer !== "history" && leftDrawer !== "files" ? renderMobileWorkspaceHeader(mobileDrawerPageHeader, true) : null}
              <div className="flex-1 min-h-0 overflow-hidden outline-none" tabIndex={-1} data-testid="studio-context-workspace-focus">
                  {leftDrawer === "history" ? (
                    <ConversationHistoryTab
                      renderMobileHeader={(header) => renderMobileWorkspaceHeader(header, true)}
                      onStartNewConversation={createFreshConversation}
                      onRequestClose={() => {
                        requestHistoryPush();
                        setLeftDrawer(null);
                    }}
                  />
                ) : leftDrawer === "files" ? (
                  <div
                    ref={handleFilesExplorerPortalRef}
                    className="h-full"
                    data-testid="files-explorer-drawer"
                  />
                ) : leftDrawer === "sourceControl" ? (
                  <SourceControlDrawer
                    actionsPortalTarget={mobileDrawerActionsTarget}
                    onOpenReview={openMobileGitReview}
                    title={sourceControlTitle}
                    onRequestClose={() => {
                      requestHistoryPush();
                      setLeftDrawer(null);
                    }}
                  />
                ) : null}
              </div>
              {leftDrawer === "history" ? (
                <StatusDock active={!search.open && !mobileSidebarOpen} ownerKey="mobile-chat-history" />
              ) : null}
              {mobileOverviewDock}
            </div>
          ) : null}

          {!search.open && !isLargeScreen && mobileGitReviewSheet ? (
            <div
              className="fixed inset-0 z-[70] flex items-end"
              data-testid="mobile-git-review-sheet-overlay"
              style={{
                paddingBottom: "var(--instafy-safe-area-inset-bottom)",
                paddingLeft: "var(--instafy-safe-area-inset-left)",
                paddingRight: "var(--instafy-safe-area-inset-right)",
              }}
            >
              <button
                type="button"
                className="absolute inset-0 bg-slate-900/30 backdrop-blur-sm"
                aria-label="Close review"
                onClick={() => setMobileGitReviewSheet(null)}
                data-testid="mobile-git-review-sheet-backdrop"
              />
              <div className="relative flex max-h-[85vh] w-full flex-col overflow-hidden rounded-t-[28px] border border-slate-200/70 bg-white shadow-2xl dark:border-[color:var(--color-studio-dark-panel-border)] dark:bg-[var(--color-studio-dark-panel)]">
                <GitReviewView
                  review={mobileGitReviewSheet}
                  presentation="sheet"
                  onOpenFullReview={() => {
                    requestHistoryPush();
                    openGitReviewTab(mobileGitReviewSheet);
                    setMobileGitReviewSheet(null);
                  }}
                  onRequestClose={() => setMobileGitReviewSheet(null)}
                />
              </div>
            </div>
          ) : null}
          {bugReportController.dialogs}
          <StudioDiagnostics key={currentUserId} isOpen={diagnosticsOpen} onOpenChange={setDiagnosticsOpen} />
        </WorkspaceControlsProvider>
      </div>
      <ProjectLauncher
        open={isProjectLauncherOpen}
        preferredOrgId={projectLauncherPreferredOrgId}
        preferredOrgName={projectLauncherPreferredOrgName}
        currentUserId={currentUserId}
        onClose={() => {
          setIsProjectLauncherOpen(false);
          setProjectLauncherPreferredOrgId(null);
          setProjectLauncherPreferredOrgName(null);
        }}
        onCreateBlank={handleCreateBlankProject}
        onCreateFromGithub={handleCreateGithubProject}
      />
      <ProviderBindingApprovalHost />
      <WaitingBrowserPrompts
        enabled={controllerClient.core.enabled && canWriteProject && projectReadyForWorkspace && !controllerProjectMissing}
        userId={currentUserId}
        projectId={activeProjectId}
        runs={runs}
        chats={conversations}
        chatOnScreen={chatOnScreen}
        onView={viewChatAwaitingOk}
        onWaitingChange={setChatsAwaitingOk}
      />
      <Status />
      <DesktopRuntimeHelpDialog />
    </ControllerNoticeActionsProvider>
    </StudioSearchReturnProvider>
    </StudioListNavigationProvider>
    </PageTitleInNavigationContext.Provider>
    </StudioNavigationProvider>
  );
}

function DesktopRuntimeHelpDialog() {
  const { isDesktopRuntimeHelpVisible, hideDesktopRuntimeHelp } = useRuntime();
  const { activeProjectId } = useProject();
  const { showStatus } = useStatus();
  const [desktopRuntimeBusy, setDesktopRuntimeBusy] = useState(false);
  const [desktopRuntimeStatus, setDesktopRuntimeStatus] = useState<{
    running: boolean;
    pid?: number;
    logFilePath?: string;
    } | null>(null);

  const serverUrl =
    controllerClient.core.baseUrl || "http://127.0.0.1:8788";
  const cliCommand = `instafy runtime start --space ${activeProjectId ?? "<space-id>"} --server-url ${serverUrl} --supabase-access-token <your-supabase-token>`;
  const canUseDesktopApp = canStartSpaceOnThisComputer();

  // The dialog otherwise only closes via its (x); Escape must work too.
  useEffect(() => {
    if (!isDesktopRuntimeHelpVisible) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        hideDesktopRuntimeHelp();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [hideDesktopRuntimeHelp, isDesktopRuntimeHelpVisible]);

  useEffect(() => {
    if (!isDesktopRuntimeHelpVisible || !canUseDesktopApp) {
      setDesktopRuntimeStatus(null);
      return;
    }
    let cancelled = false;
    void window.instafyDesktop
      ?.desktopRuntimeStatus?.()
      .then((status) => {
        if (cancelled) {
          return;
        }
        setDesktopRuntimeStatus({
          running: Boolean(status?.running),
          pid: typeof status?.pid === "number" ? status.pid : undefined,
          logFilePath:
            typeof status?.logFilePath === "string" ? status.logFilePath : undefined,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setDesktopRuntimeStatus({ running: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canUseDesktopApp, isDesktopRuntimeHelpVisible]);

  if (!isDesktopRuntimeHelpVisible) {
    return null;
  }

  const handleCopyCliCommand = async () => {
    try {
      await writeClipboardText(cliCommand);
      showStatus("CLI command copied.", "success", 2500, { presentation: "confirmation" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to copy.";
      showStatus(message, "error", 3500);
    }
  };

  const handleStartDesktopRuntime = async () => {
    if (!activeProjectId) {
      showStatus("Select a space before starting it on this computer.", "error", 4000);
      return;
    }
    if (desktopRuntimeBusy) {
      return;
    }

    setDesktopRuntimeBusy(true);
    try {
      // The same start as a waiting turn's Start (desktopSpaceStart.ts).
      const outcome = await startSpaceOnThisComputer(activeProjectId);
      const status = describeDesktopSpaceStartOutcome(outcome);
      showStatus(status.message, status.intent, status.durationMs);
      if (outcome.kind !== "started") {
        return;
      }
      const refreshed = outcome.status;
      if (refreshed) {
        setDesktopRuntimeStatus({
          running: Boolean(refreshed.running),
          pid: typeof refreshed.pid === "number" ? refreshed.pid : undefined,
          logFilePath:
            typeof refreshed.logFilePath === "string" ? refreshed.logFilePath : undefined,
        });
      }
      hideDesktopRuntimeHelp();
    } finally {
      setDesktopRuntimeBusy(false);
    }
  };

  const handleStopDesktopRuntime = async () => {
    if (!canUseDesktopApp || !window.instafyDesktop?.stopDesktopRuntime) {
      return;
    }
    if (desktopRuntimeBusy) {
      return;
    }
    setDesktopRuntimeBusy(true);
    try {
      await window.instafyDesktop.stopDesktopRuntime();
      setDesktopRuntimeStatus({ running: false });
      // Desktop stops the space it runs here, which need not be this one.
      showStatus("Stopped the space running on this computer.", "success", 3200);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`Couldn't stop the space running on this computer: ${message}`, "error", 5000);
    } finally {
      setDesktopRuntimeBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/40 pb-[max(var(--instafy-safe-area-inset-bottom),1rem)] pl-[max(var(--instafy-safe-area-inset-left),1rem)] pr-[max(var(--instafy-safe-area-inset-right),1rem)] pt-[max(var(--instafy-safe-area-inset-top),1rem)]"
      data-testid="desktop-runtime-help-dialog"
    >
      <Surface
        tone="default"
        radius="2xl"
        shadow="lg"
        className="max-h-full w-full max-w-xl overflow-y-auto p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Heading level={2}>Connect your own machine</Heading>
            <Text variant="body" tone="secondary" className="mt-1 max-w-lg">
              {canUseDesktopApp
                ? "Agents can work on this computer, or on a self-hosted machine you start with the Instafy CLI."
                : "Agents can work on a self-hosted machine you start with the Instafy CLI."}
            </Text>
          </div>
          <IconButton
            variant="ghost"
            size="sm"
            radius="full"
            aria-label="Close"
            onPress={hideDesktopRuntimeHelp}
          >
            <Xmark className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </div>

        <div className="mt-5 grid gap-3">
          {canUseDesktopApp ? (
            <div className="rounded-2xl border border-slate-200/70 bg-white p-4 dark:border-[color:var(--color-studio-dark-panel-border)] dark:bg-[var(--color-studio-dark-panel)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge size="xs" tone="info">
                    Installed
                  </Badge>
                  <Text variant="bodyStrong" tone="primary">
                    Instafy Desktop app
                  </Text>
                </div>
                {desktopRuntimeStatus?.running ? (
                  <Button
                    variant="outline"
                    size="xs"
                    radius="full"
                    onPress={handleStopDesktopRuntime}
                    isDisabled={desktopRuntimeBusy}
                  >
                    {desktopRuntimeBusy ? "Stopping…" : "Stop"}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="xs"
                    radius="full"
                    onPress={handleStartDesktopRuntime}
                    isDisabled={desktopRuntimeBusy}
                  >
                    {desktopRuntimeBusy ? "Starting…" : "Start on this computer"}
                  </Button>
                )}
              </div>
              <Text variant="caption" tone="muted" className="mt-2">
                {/* The space Desktop runs here may not be this one. */}
                {desktopRuntimeStatus?.running
                  ? `A space is running on this computer${typeof desktopRuntimeStatus.pid === "number" ? ` (pid ${desktopRuntimeStatus.pid})` : ""}.`
                  : "Lets agents in this space work on this computer."}
              </Text>
              {desktopRuntimeStatus?.running && desktopRuntimeStatus.logFilePath ? (
                <Text variant="caption" tone="muted" className="mt-1">
                  Logs: <span className="font-mono">{desktopRuntimeStatus.logFilePath}</span>
                </Text>
              ) : null}
            </div>
          ) : null}

          <div className="rounded-2xl border border-slate-200/70 bg-white p-4 dark:border-[color:var(--color-studio-dark-panel-border)] dark:bg-[var(--color-studio-dark-panel)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Text variant="bodyStrong" tone="primary">
                @instafy/cli
              </Text>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  radius="full"
                  onPress={() => window.open(INSTAFY_CLI_URL, "_blank", "noopener,noreferrer")}
                >
                  Open docs
                </Button>
                <Button variant="primary" size="xs" radius="full" onPress={handleCopyCliCommand}>
                  Copy command
                </Button>
              </div>
            </div>
            <div className="mt-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[12px] text-slate-700 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-200">
              {cliCommand}
            </div>
          </div>
        </div>
      </Surface>
    </div>
  );
}
