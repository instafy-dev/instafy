import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { useProfile } from "../../../profile/ProfileProvider";
import { useAuth } from "../../../providers/AuthProvider";
import { accountSwitchingAvailable, startAddingAccount, switchAccount, type StudioAccount } from "../../../auth/session";
import { useSignedInAccounts } from "../../../auth/useSignedInAccounts";
import { useStudioGuardedAccountChange } from "../../../navigation/StudioDraftNavigationGuard";
import { isAccountSwitchingAllowed } from "../../../services/runtimeController/core";
import { useStatus } from "../../../status/useStatus";
import { useNativeBackButtonAction } from "../../../native/useNativeBackButtonAction";
import { useStudioDesktopLayout } from "../useStudioDesktopLayout";
import { useWorkspaceControls } from "../workspaceControls";
import {
  checkDesktopUpdaterNow,
  desktopUpdaterBridgeAvailable,
  downloadDesktopUpdaterNow,
  installDesktopUpdaterNow,
  setAutomaticDesktopUpdates,
} from "../../../desktop/updates/client";
import { applyStagedNativeOtaUpdate, triggerNativeOtaCheck } from "../../../mobile/ota/bootstrap";
import { otaIsSupportedOnThisClient } from "../../../mobile/ota/shared";
import {
  isDesktopDownloadActive,
  nativeUpdateUnavailableMessage,
  resolveDesktopDownloadFeedback,
  summarizeAppUpdateState,
} from "../../../updates/releaseMetadata";
import { getAppAcquisitionTarget } from "../../../updates/desktopAcquisition";
import { DESKTOP_APP_PUBLIC_LATEST_URL } from "../../../updates/desktopReleaseManifest";
import { useAppUpdateMetadata } from "../../../updates/useAppUpdateMetadata";
import { useDesktopReleaseLookup } from "../../../updates/useDesktopReleaseLookup";
import { StudioSidebarAccountSection } from "./StudioSidebarAccountSection";
import { beginAccountNavigation } from "../../../navigation/accountNavigation";

export interface StudioAccountMenuProps {
  presentation?: "sidebar" | "header";
  showLabels?: boolean;
  collapsedSidebarDensity?: "comfortable" | "compact" | "dense";
  footerRef?: RefObject<HTMLDivElement | null>;
  onProfile?: () => void;
  onSupport?: () => void;
  onSignOut?: () => void;
}

/** One account controller for the global rail, compact header and navigation drawer. */
export function StudioAccountMenu({
  presentation = "sidebar",
  showLabels = false,
  collapsedSidebarDensity = "comfortable",
  footerRef,
  onProfile,
  onSupport,
  onSignOut,
}: StudioAccountMenuProps) {
  const controls = useWorkspaceControls();
  const { userEmail } = controls;
  const onOpenProfileSettings = onProfile ?? controls.onOpenProfileSettings;
  const onOpenBugReportInbox = onSupport ?? controls.onOpenBugReportInbox;
  const handleSignOut = onSignOut ?? controls.onSignOut;
  const { profile } = useProfile();
  const { user } = useAuth();
  const { showStatus } = useStatus();
  const isLargeScreen = useStudioDesktopLayout();
  const localFooterRef = useRef<HTMLDivElement | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const canSwitch = Boolean(user?.id && user.email) && accountSwitchingAvailable && isAccountSwitchingAllowed();
  const signedIn = useSignedInAccounts(profileMenuOpen && canSwitch);
  const guardAccountChange = useStudioGuardedAccountChange();
  const selectAccount = async (account?: StudioAccount) => {
    if (!isAccountSwitchingAllowed()) return;
    const latest = beginAccountNavigation();
    const isCurrent = () => latest() && isAccountSwitchingAllowed();
    if (!account) {
      guardAccountChange(() => {
        if (!isCurrent()) return false;
        if (!startAddingAccount()) {
          showStatus("Couldn’t add an account. Check your browser storage settings.", "error", 4000);
          return false;
        }
        return true;
      });
      return;
    }
    if (!await switchAccount(account, "/studio", guardAccountChange, { isCurrent }).catch(() => false) && isCurrent()) {
      showStatus("Couldn’t switch accounts. Try signing in again.", "error", 4000);
    }
  };
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateDialogShowDetails, setUpdateDialogShowDetails] = useState(false);
  const [updateActionPending, setUpdateActionPending] = useState(false);
  const [savingAutomaticUpdates, setSavingAutomaticUpdates] = useState(false);
  const [failedSnapshotAt, setFailedSnapshotAt] = useState<string | null>();
  const updateLongPressTimerRef = useRef<number | null>(null);
  const suppressUpdateRowClickRef = useRef(false);
  useNativeBackButtonAction(updateDialogOpen, () => {
    if (!updateActionPending) setUpdateDialogOpen(false);
  }, 260);
  useEffect(() => {
    setProfileMenuOpen(false);
    setUpdateDialogOpen(false);
  }, [userEmail]);

  const fullName = profile?.fullName?.trim() || null;
  const displayName = fullName || userEmail || "Guest";
  const accountSubtitle = (() => {
    const email = userEmail?.trim() || null;
    if (!email) {
      return null;
    }
    if (!fullName) {
      return null;
    }
    if (fullName.toLowerCase() === email.toLowerCase()) {
      return null;
    }
    return email;
  })();
  const avatarUrl = profile?.avatarUrl?.trim() || null;
  const updateEntrySupported = desktopUpdaterBridgeAvailable() || otaIsSupportedOnThisClient();
  const {
    metadata,
    refresh: refreshUpdateMetadata,
  } = useAppUpdateMetadata(updateEntrySupported);
  // Storage can be unavailable. A failed manual check must still supersede a
  // cached success until a fresh check replaces that snapshot.
  const updateMetadata = useMemo(() => {
    if (
      metadata?.runtime_surface !== "native-ota" ||
      metadata.updates.last_checked_at !== failedSnapshotAt ||
      metadata.updates.phase === "downloaded"
    ) return metadata;
    return {
      ...metadata,
      updates: {
        ...metadata.updates,
        phase: "error",
        primary_action: "check" as const,
        available_version: null,
      },
    };
  }, [metadata, failedSnapshotAt]);
  const updatePresentation = useMemo(
    () => (updateMetadata ? summarizeAppUpdateState(updateMetadata) : null),
    [updateMetadata],
  );
  const shouldRenderUpdateEntry =
    updateEntrySupported && (updateMetadata ? Boolean(updatePresentation?.show) : true);

  const acquisitionTarget = getAppAcquisitionTarget();
  const { lookup: desktopReleaseLookup } = useDesktopReleaseLookup({
    enabled: acquisitionTarget === "desktop",
    manifestUrl: DESKTOP_APP_PUBLIC_LATEST_URL,
  });
  const installEntry = acquisitionTarget === "mobile"
    ? { kind: "mobile-soon" as const }
    : acquisitionTarget === "desktop" && desktopReleaseLookup.status === "available"
      ? { kind: "desktop" as const, version: desktopReleaseLookup.manifest.version }
      : null;

  useEffect(() => {
    if (!profileMenuOpen && !updateDialogOpen) {
      return;
    }
    void refreshUpdateMetadata();
  }, [profileMenuOpen, refreshUpdateMetadata, updateDialogOpen]);

  // The download IPC request may not resolve until the entire file has arrived.
  // Poll the local status only while progress is visible, one request at a time.
  const showDownloadProgress = updateDialogOpen && isDesktopDownloadActive(updateMetadata, updateActionPending);
  useEffect(() => {
    if (!showDownloadProgress) return;
    let active = true;
    const poll = async () => {
      await refreshUpdateMetadata();
      if (active) timer = window.setTimeout(poll, 500);
    };
    let timer = window.setTimeout(poll, 500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [showDownloadProgress, refreshUpdateMetadata]);

  const clearUpdateLongPress = useCallback(() => {
    if (updateLongPressTimerRef.current === null) {
      return;
    }
    window.clearTimeout(updateLongPressTimerRef.current);
    updateLongPressTimerRef.current = null;
  }, []);

  useEffect(() => () => clearUpdateLongPress(), [clearUpdateLongPress]);

  const openUpdateDialog = useCallback(
    async (showDetails: boolean) => {
      setProfileMenuOpen(false);
      setUpdateDialogShowDetails(showDetails);
      setUpdateDialogOpen(true);
      await refreshUpdateMetadata();
    },
    [refreshUpdateMetadata],
  );

  const handleUpdateEntryClick = useCallback(() => {
    clearUpdateLongPress();
    if (suppressUpdateRowClickRef.current) {
      suppressUpdateRowClickRef.current = false;
      return;
    }
    void openUpdateDialog(false);
  }, [clearUpdateLongPress, openUpdateDialog]);

  const handleUpdateEntryContextMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      clearUpdateLongPress();
      suppressUpdateRowClickRef.current = true;
      void openUpdateDialog(true);
    },
    [clearUpdateLongPress, openUpdateDialog],
  );

  const handleUpdateEntryPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      suppressUpdateRowClickRef.current = false;
      clearUpdateLongPress();
      updateLongPressTimerRef.current = window.setTimeout(() => {
        suppressUpdateRowClickRef.current = true;
        void openUpdateDialog(true);
      }, 550);
    },
    [clearUpdateLongPress, openUpdateDialog],
  );

  const handleAutomaticUpdatesChange = async (enabled: boolean) => {
    setSavingAutomaticUpdates(true);
    try {
      const saved = await setAutomaticDesktopUpdates(enabled).catch(() => null);
      if (saved?.automaticUpdates !== enabled) {
        showStatus("Couldn’t save your automatic update setting. Try again.", "error", 4000);
      }
      await refreshUpdateMetadata();
    } finally {
      setSavingAutomaticUpdates(false);
    }
  };

  const handleUpdatePrimaryAction = useCallback(async () => {
    const current = updateMetadata ?? (await refreshUpdateMetadata());
    if (!current) {
      return;
    }

    setUpdateActionPending(true);
    try {
      if (current.runtime_surface === "desktop") {
        if (current.updates.primary_action === "download") {
          const result = await downloadDesktopUpdaterNow();
          const nextMeta = await refreshUpdateMetadata();
          const feedback = resolveDesktopDownloadFeedback(result, nextMeta);
          showStatus(feedback.message, feedback.intent, feedback.intent === "error" ? 3500 : 3000);
          return;
        } else if (current.updates.primary_action === "install") {
          const result = await installDesktopUpdaterNow();
          if (result?.lastInstallRequestAccepted === false) {
            showStatus("Update kept for later.", "info", 2500);
            return;
          }
          showStatus("Restarting to install update.", "success", 2500);
        } else if (current.updates.primary_action === "check") {
          const next = await checkDesktopUpdaterNow();
          const nextMeta = await refreshUpdateMetadata();
          if (next?.phase === "up_to_date" || nextMeta?.updates.phase === "up_to_date") {
            showStatus("Instafy is up to date.", "success", 2500);
          } else if (next?.phase === "error" || nextMeta?.updates.phase === "error") {
            showStatus(nextMeta?.updates.last_error ?? "Update check failed.", "error", 3500);
          }
          return;
        }
      } else if (current.runtime_surface === "native-ota") {
        if (current.updates.primary_action === "install") {
          const applied = await applyStagedNativeOtaUpdate();
          await refreshUpdateMetadata();
          if (applied) {
            showStatus("Restarting to apply the staged update.", "success", 3000);
          } else {
            showStatus("No staged update was found.", "warning", 2500);
          }
          return;
        }
        if (
          current.updates.primary_action === "download" ||
          current.updates.primary_action === "check"
        ) {
          const result = await triggerNativeOtaCheck().catch(() => null);
          const nextMeta = await refreshUpdateMetadata();
          setFailedSnapshotAt(result ? undefined : current.updates.last_checked_at);
          if (!result) {
            showStatus("Instafy couldn’t check for updates. Try again.", "error", 4000);
          } else if (nextMeta?.updates.phase === "downloaded") {
            showStatus("Update is ready. Restart to apply it.", "success", 3000);
          } else if (result.update_available || nextMeta?.updates.last_error) {
            showStatus("Instafy couldn’t prepare the update. Try again.", "error", 4000);
          } else if (result.reason === "already_active") {
            showStatus("Instafy is up to date.", "success", 2500);
          } else {
            showStatus(nativeUpdateUnavailableMessage(result.reason), "warning", 4500);
          }
          return;
        }
      }
      await refreshUpdateMetadata();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to complete update action.";
      showStatus(message, "error", 4000);
    } finally {
      setUpdateActionPending(false);
    }
  }, [refreshUpdateMetadata, showStatus, updateMetadata]);

  return <>
    <StudioSidebarAccountSection
      footerRef={footerRef ?? localFooterRef}
      presentation={presentation}
      showLabels={showLabels}
      collapsedSidebarDensity={collapsedSidebarDensity}
      profileMenuOpen={profileMenuOpen}
      onProfileMenuOpenChange={setProfileMenuOpen}
      avatarUrl={avatarUrl}
      userId={user?.id ?? null}
      displayName={displayName}
      accountSubtitle={accountSubtitle}
      installEntry={installEntry}
      isLargeScreen={isLargeScreen}
      shouldRenderUpdateEntry={shouldRenderUpdateEntry}
      updatePresentation={updatePresentation}
      onUpdateEntryClick={handleUpdateEntryClick}
      onUpdateEntryContextMenu={handleUpdateEntryContextMenu}
      onUpdateEntryPointerDown={handleUpdateEntryPointerDown}
      clearUpdateLongPress={clearUpdateLongPress}
      onOpenProfileSettings={onOpenProfileSettings}
      onOpenSupport={onOpenBugReportInbox}
      accountSwitcher={canSwitch ? {
        others: signedIn.filter(account => account.userId !== user?.id && account.email),
        onSelect: selectAccount,
      } : undefined}
      onSignOut={handleSignOut}
      updateDialogOpen={updateDialogOpen}
      onUpdateDialogOpenChange={setUpdateDialogOpen}
      updateMetadata={updateMetadata}
      updateDialogShowDetails={updateDialogShowDetails}
      onUpdateDialogShowDetailsChange={setUpdateDialogShowDetails}
      onUpdatePrimaryAction={handleUpdatePrimaryAction}
      updateActionPending={updateActionPending}
      onAutomaticUpdatesChange={handleAutomaticUpdatesChange}
      savingAutomaticUpdates={savingAutomaticUpdates}
    />
  </>;
}
