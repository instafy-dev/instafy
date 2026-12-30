import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Check,
  Computer,
  Globe,
  NavArrowDown,
  NavArrowLeft,
  NavArrowRight,
  Pause,
  Play,
  Refresh,
  Trash,
  MoreHoriz,
  Xmark,
} from "iconoir-react";
import { signInReturnUrl } from "@instafy/sdk/plugin-auth";
import { useAppForeground } from "../../../mobile/appForeground";
import { normalizeBrowserAddress, personalBrowserAddressInput } from "./browserAddress";
import { BrowserAddressField } from "./BrowserAddressField";
import { useBrowserAddressDraft } from "./useBrowserAddressDraft";
import { browserSessionPageIsPlaceholder } from "./browserSessionPages";
import { Checkbox } from "../../../components/Checkbox";
import { Select } from "../../../components/Select";
import { Button, IconButton } from "../../../components/Button";
import { tabItemStyles } from "../../../components/tabs/TabPresentation";
import { MenuItemContent } from "../../../components/MenuItemContent";
import { Text } from "../../../components/Text";
import { Surface } from "../../../components/Surface";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { StatusDock } from "../../../status/StatusDock";
import { useStatus } from "../../../status/useStatus";
import { StudioMenuAction, StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { useStudioModalNativeOcclusion } from "../../../components/aria/studioModalOcclusion";
import { BrowserToolsOverlayContext, BrowserToolsPopover } from "./BrowserToolsPopover";
import { BrowserExpandButton } from "./BrowserExpandButton";
import { SendPageToOctoButton } from "./SendPageToOctoButton";
import { BrowserHumanInputContinue, BrowserHumanInputStatus, canLetOctoContinue } from "./BrowserHumanInputControls";
import { useBrowserHumanInput } from "./useBrowserHumanInput";
import { BrowserStateBadge } from "./BrowserStateBadge";
import { BrowserReadingRow } from "./BrowserReadingRow";
import { BROWSER_TOOLBAR_DIVIDER_CLASS, BROWSER_TOOLBAR_SURFACE_CLASS } from "./browserChromeStyles";
import { personalBrowserTabPages, resolveAgentReadingPages, shownBrowserPageTitle } from "./browserAgentTabs";
import { browserPageOrigin } from "./browserHandoffRouting";
import {
  BrowserChromeShell,
  BrowserStatusPill,
  type BrowserChromeState,
} from "./BrowserChromeShell";
import { personalBrowserOwnerTier, personalBrowserRoutineAvailable } from "./personalBrowserApprovalPolicy";
import type { PersonalBrowserAiSetup } from "./usePersonalBrowserAiSetup";
import type {
  BrowserTransport,
  usePersonalBrowserBridge,
} from "./usePersonalBrowserBridge";

type PersonalBrowserModel = ReturnType<typeof usePersonalBrowserBridge>;

type BrowserLocationProps = {
  checked: boolean;
  mode: BrowserTransport;
  onModeChange: (mode: BrowserTransport) => void;
  personalAvailable: boolean;
};

/**
 * Where the browser runs: this device (the Personal Browser) or the
 * workspace (Shared Browser). A setting, not navigation, so it sits in the
 * browser's Options menu.
 */
export function BrowserLocationOptions({
  checked,
  mode,
  onModeChange,
  personalAvailable,
  onChosen,
}: BrowserLocationProps & { onChosen?: () => void }) {
  const descriptionId = useId();
  const choose = (next: BrowserTransport) => { onChosen?.(); onModeChange(next); };
  return <div data-browser-session-safe-zone="true" data-testid="browser-location-options">
    <Text variant="bodyStrong" tone="primary" className="px-2.5 py-1">Run browser on</Text>
    <div role="group" aria-label="Browser location">
      <StudioMenuAction aria-label="This device" aria-pressed={mode === "personal"}
        aria-describedby={`${descriptionId}-personal`} data-testid="browser-transport-personal"
        isDisabled={!checked || !personalAvailable} onPress={() => choose("personal")}>
        <MenuItemContent start={<Computer aria-hidden="true" />} end={mode === "personal" ? <Check aria-hidden="true" /> : null}
          description={<span id={`${descriptionId}-personal`}>
            {!checked ? "Checking this device… " : !personalAvailable ? "Available in the Instafy desktop app. " : ""}
            Your logins stay on this device and follow you across spaces. They are not copied to this space's browser or your other devices.
          </span>}>
          This device
        </MenuItemContent>
      </StudioMenuAction>
      <StudioMenuAction aria-label="This space" aria-pressed={mode === "shared"}
        aria-describedby={`${descriptionId}-shared`} data-testid="browser-transport-shared" onPress={() => choose("shared")}>
        <MenuItemContent start={<Globe aria-hidden="true" />} end={mode === "shared" ? <Check aria-hidden="true" /> : null}
          description={<span id={`${descriptionId}-shared`}>People in this space see the same remote browser and logged-in pages. Your personal logins are not copied here.</span>}>
          This space
        </MenuItemContent>
      </StudioMenuAction>
    </div>
  </div>;
}

/**
 * The location choice on its own button, for a bar that has no Options menu
 * yet. Browser toolbars put `BrowserLocationOptions` in their Options instead.
 */
export function BrowserTransportSelector({
  compact = false,
  ...location
}: BrowserLocationProps & { compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const label = location.mode === "personal" ? "This device" : "This space";
  return <div data-browser-session-safe-zone="true" data-testid="browser-transport-selector" data-compact={compact ? "true" : "false"}>
    <BrowserToolsPopover placement="bottom start" label="Browser location" isOpen={open} onOpenChange={setOpen} trigger={
      <Button variant="ghost" preset="toolbar" className="shrink-0" aria-label={`Browser location: ${label}`} data-testid="browser-location-menu" title={location.mode === "personal" ? "Runs on this device" : "Runs in this space"}>
        {location.mode === "personal" ? <Computer className="h-3.5 w-3.5" aria-hidden="true" /> : <Globe className="h-3.5 w-3.5" aria-hidden="true" />}
        <NavArrowDown className="h-3 w-3" aria-hidden="true" />
      </Button>
    }>
      <BrowserLocationOptions {...location} onChosen={() => setOpen(false)} />
    </BrowserToolsPopover>
  </div>;
}

type PersonalBrowserTab = NonNullable<InstafyDesktopPersonalBrowserStatus["tabs"]>[number];

function tabLabel(tab: PersonalBrowserTab): string {
  const title = shownBrowserPageTitle(tab.title);
  if (title) return title;
  try {
    return new URL(tab.url).host || "New tab";
  } catch {
    return "New tab";
  }
}

/**
 * The open tabs, shown once Octo has opened one of its own. Octo's tabs are
 * marked, so every tab it uses is visible and named as its; the person shows
 * or closes them once Octo is paused.
 */
export function PersonalBrowserTabRow({
  tabs,
  locked,
  onSelect,
  onClose,
}: {
  tabs: readonly PersonalBrowserTab[];
  locked: boolean;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
}) {
  if (tabs.length < 2) return null;
  return (
    <div
      className={`flex min-w-0 items-stretch gap-2 overflow-x-auto p-2 ${BROWSER_TOOLBAR_DIVIDER_CLASS} ${BROWSER_TOOLBAR_SURFACE_CLASS}`}
      role="group"
      aria-label="Browser tabs"
      data-testid="personal-browser-tabs"
    >
      {tabs.map((tab) => {
        const label = tabLabel(tab);
        const byOcto = tab.openedBy === "agent";
        return (
          <div
            key={tab.id}
            className={`${tabItemStyles("contained", tab.active)} min-w-0 max-w-[14rem]`}
            data-testid="personal-browser-tab"
            data-active={tab.active ? "true" : "false"}
            data-opened-by={tab.openedBy}
          >
            <Button
              variant="ghost"
              size="xs"
              radius="xl"
              className="min-w-0 flex-1 self-stretch justify-start"
              aria-pressed={tab.active}
              aria-label={byOcto ? `${label} (opened by Octo)` : label}
              title={locked && !tab.active ? "Pause Octo to switch tabs" : tab.url}
              isDisabled={locked && !tab.active}
              onPress={() => onSelect(tab.id)}
            >
              {byOcto ? <BrowserStateBadge tone="agent" size="xs" compact>Octo</BrowserStateBadge> : null}
              <span className="min-w-0 truncate">{label}</span>
            </Button>
            {byOcto ? (
              <IconButton
                aria-label={`Close ${label}`}
                size="sm"
                variant="ghost"
                isDisabled={locked}
                onPress={() => onClose(tab.id)}
              >
                <Xmark className="h-3 w-3" aria-hidden="true" />
              </IconButton>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function personalBrowserStatus(model: PersonalBrowserModel): {
  state: BrowserChromeState;
  detail: string;
} {
  if (model.recovering) {
    return { state: "starting", detail: "Reopening Personal Browser…" };
  }
  if (model.status?.state === "error") {
    return {
      state: "unavailable",
      detail: model.status.error ?? "Personal Browser is unavailable.",
    };
  }
  if (model.status?.state === "opening") {
    return { state: "starting", detail: "Opening Personal Browser…" };
  }
  if (model.status?.state !== "ready") {
    return { state: "starting", detail: "Preparing Personal Browser…" };
  }
  if (model.agentPhase === "unavailable" && model.agentError) {
    return {
      state: "unavailable",
      detail: model.agentError,
    };
  }
  if (model.status.tabControlActive) {
    return { state: "paused", detail: "Agent control is paused while a participant controls this tab." };
  }
  if (!model.status.agentControlEnabled && model.status.humanControlReady === false) {
    return { state: "starting", detail: "Waiting for agent operations to stop…" };
  }
  if (!model.status.agentControlEnabled) {
    return { state: "paused", detail: "Agent control is paused." };
  }
  if (model.agentPhase === "unavailable") {
    return {
      state: "unavailable",
      detail: model.agentError ?? "Agent control is unavailable.",
    };
  }
  if (model.agentPhase === "starting" || model.agentPhase === "idle") {
    return { state: "starting", detail: "Starting agent control…" };
  }
  return { state: "ready", detail: "Personal Browser and agent control are ready." };
}

export function PersonalBrowserSurface({
  active,
  aiSetup,
  compactChrome = false,
  agentWorking = false,
  model,
  locationOptions,
  humanInputIdentityKey,
  historyUserId,
  onContinueAfterHumanInput,
  credentialGuide,
  onFinishPrivateEntry,
  onPauseAgentControl,
  onSendPage,
  sendPagePending = false,
  sharingControls,
}: {
  active: boolean;
  aiSetup?: PersonalBrowserAiSetup | null;
  compactChrome?: boolean;
  agentWorking?: boolean;
  model: PersonalBrowserModel;
  /** Where the browser runs (`BrowserLocationOptions`), shown in its Options menu. */
  locationOptions?: ReactNode;
  humanInputIdentityKey?: string;
  historyUserId?: string | null;
  onContinueAfterHumanInput?: (message: string, approvalMode: "ask" | "routine", afterSignIn?: string) => Promise<boolean>;
  credentialGuide?: { url: string; firstStep: boolean; form: ReactNode } | null;
  onFinishPrivateEntry?: () => void;
  /** The person paused agent control: the toolbar button or any Take over. */
  onPauseAgentControl?: () => void;
  /** Send page to Octo; absent when this person cannot add attachments here. */
  onSendPage?: () => void;
  sendPagePending?: boolean;
  sharingControls?: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastValidBoundsRef = useRef<InstafyDesktopPersonalBrowserBounds>({
    x: 1,
    y: 1,
    width: 1,
    height: 1,
  });
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const { value: address, setValue: setAddress } = useBrowserAddressDraft({
    pageIdentity: JSON.stringify([model.ownerId, model.status?.activeTabId ?? null]),
    pageAddress: model.status && !browserSessionPageIsPlaceholder(model.status) ? model.status.url : "",
    inputRef: addressInputRef,
  });
  const [overlayPreview, setOverlayPreview] = useState<{ identity: string; url: string } | null>(null);
  const boundsRequestRef = useRef(0);
  const [overlayCount, setOverlayCount] = useState(0);
  const modalOccluded = useStudioModalNativeOcclusion();
  const occluded = overlayCount > 0 || modalOccluded;
  const occludedRef = useRef(occluded);
  occludedRef.current = occluded;
  const overlayEpochRef = useRef({ occluded: false, generation: 0 });
  if (overlayEpochRef.current.occluded !== occluded) {
    overlayEpochRef.current = { occluded, generation: overlayEpochRef.current.generation + 1 };
  }
  const acceptedPreviewRequestRef = useRef(0);
  const agentWorkingRef = useRef(agentWorking);
  agentWorkingRef.current = agentWorking;
  const reportBoundsRef = useRef<(() => void) | null>(null);
  const registerOverlay = useCallback(() => {
    setOverlayCount(count => count + 1);
    return () => setOverlayCount(count => count - 1);
  }, []);
  const [fullscreen, setFullscreen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const searchEngineFieldId = useId();
  const macUseHintId = useId();
  const { showStatus } = useStatus();
  const expanded = active && fullscreen;
  const selectedApprovalMode = model.preferredApprovalMode;
  const [dismissedClearDataFeedbackKey, setDismissedClearDataFeedbackKey] =
    useState<string | null>(null);
  const ready = model.status?.state === "ready";
  const humanInputLocked = model.status?.agentControlEnabled === true || model.status?.humanControlReady === false || model.status?.tabControlActive === true;
  const visible = active && model.available && ready;
  const ownerId = model.ownerId;
  const previewIdentity = JSON.stringify([ownerId, model.status?.ownerId, model.status?.activeTabId, model.status?.url, ready]);
  const previewUrl = overlayPreview?.identity === previewIdentity ? overlayPreview.url : null;
  const routineApprovalAvailable = personalBrowserRoutineAvailable(model.status);
  // On an owner-tier Desktop, "routine" frees reading and links only.
  const ownerTierApproval = personalBrowserOwnerTier(model.status);

  useEffect(() => {
    if (!active) {
      setFullscreen(false);
      // Choosing the workspace in Options hides this surface; its menu goes with it.
      setSettingsOpen(false);
    }
  }, [active]);

  useEffect(() => {
    if (model.clearDataState === "clearing") {
      setDismissedClearDataFeedbackKey(null);
    }
  }, [model.clearDataState]);

  useLayoutEffect(() => {
    const bridge = typeof window === "undefined" ? undefined : window.instafyDesktop;
    const viewport = viewportRef.current;
    if (!viewport || !ownerId || typeof bridge?.personalBrowserSetBounds !== "function") {
      return undefined;
    }

    let disposed = false;
    let frame: number | null = null;
    const reportNow = () => {
      if (disposed) return;
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      const rect = viewport.getBoundingClientRect();
      const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      const offsetLeft = window.visualViewport?.offsetLeft ?? 0;
      const offsetTop = window.visualViewport?.offsetTop ?? 0;
      const left = Math.max(rect.left, offsetLeft);
      const top = Math.max(rect.top, offsetTop);
      const right = Math.min(rect.right, offsetLeft + viewportWidth);
      const bottom = Math.min(rect.bottom, offsetTop + viewportHeight);
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      if (width >= 1 && height >= 1) {
        lastValidBoundsRef.current = {
          x: Math.round(left),
          y: Math.round(top),
          width: Math.max(1, Math.round(width)),
          height: Math.max(1, Math.round(height)),
        };
      }
      const shown = visible && width > 0 && height > 0;
      const occluded = occludedRef.current;
      const overlayGeneration = overlayEpochRef.current.generation;
      const request = ++boundsRequestRef.current;
      void bridge.personalBrowserSetBounds?.({
        ...lastValidBoundsRef.current,
        visible: shown,
        occluded,
        agentWorking: agentWorkingRef.current,
        ownerId,
      }).then(result => {
        if (disposed) return;
        const resultIdentity = JSON.stringify([ownerId, result.ownerId, result.activeTabId, result.url, result.state === "ready"]);
        const sameOverlay = occluded && occludedRef.current && overlayGeneration === overlayEpochRef.current.generation;
        // Native capture happens only when occlusion starts. A later geometry
        // report has no preview and must not invalidate that pending capture.
        if (sameOverlay && request >= acceptedPreviewRequestRef.current && result.previewDataUrl && result.ownerId === ownerId && resultIdentity === previewIdentity) {
          acceptedPreviewRequestRef.current = request;
          setOverlayPreview({ identity: previewIdentity, url: result.previewDataUrl });
        } else if (request === boundsRequestRef.current && shown && !occluded) {
          // Keep the matching menu preview until the native view has been
          // restored. A late hide/capture reply must not replace this frame.
          setOverlayPreview(null);
        }
      }).catch(() => undefined);
    };
    const report = () => {
      if (frame === null) frame = window.requestAnimationFrame(reportNow);
    };

    reportBoundsRef.current = reportNow;
    // Visibility is a handoff, not a resize: send it in this layout pass so
    // switching back does not insert an extra hidden native frame.
    reportNow();
    // The pane can start at zero height. ResizeObserver already runs after
    // layout, so publish its first usable bounds even if frames are paused.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reportNow);
    observer?.observe(viewport);
    window.addEventListener("resize", report);
    window.addEventListener("scroll", report, true);
    window.visualViewport?.addEventListener("resize", report);
    window.visualViewport?.addEventListener("scroll", report);
    return () => {
      disposed = true;
      reportBoundsRef.current = null;
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
      observer?.disconnect();
      window.removeEventListener("resize", report);
      window.removeEventListener("scroll", report, true);
      window.visualViewport?.removeEventListener("resize", report);
      window.visualViewport?.removeEventListener("scroll", report);
    };
  }, [expanded, ownerId, visible, previewIdentity]);

  useLayoutEffect(() => {
    const bridge = window.instafyDesktop;
    return () => {
      // Only an owner change or actual unmount needs a separate hide. Effect
      // restarts (including fullscreen) report the new bounds directly.
      if (ownerId) void bridge?.personalBrowserSetBounds?.({
        ...lastValidBoundsRef.current,
        visible: false,
        ownerId,
      }).catch(() => undefined);
    };
  }, [ownerId]);

  useLayoutEffect(() => {
    // Take over removes the reading row. Hand the new page area back to
    // Electron immediately, even when animation frames are suspended.
    reportBoundsRef.current?.();
  }, [occluded, agentWorking, model.status?.agentControlEnabled]);
  useLayoutEffect(() => { setOverlayPreview(null); }, [previewIdentity]);

  const navigateToAddress = useCallback(
    (nextAddress: string) => {
      if (!active || !ready || humanInputLocked) {
        return false;
      }
      setAddress(browserSessionPageIsPlaceholder({ url: nextAddress }) ? "" : nextAddress);
      model.clearNavigationError();
      void model.navigate(nextAddress);
      // Words that are not an address search with the chosen engine, when the Desktop can.
      const opens = model.searchChoice
        ? personalBrowserAddressInput(nextAddress).kind !== "invalid"
        : Boolean(normalizeBrowserAddress(nextAddress));
      if (!opens) return false;
      addressInputRef.current?.blur();
      return true;
    },
    [active, ready, humanInputLocked, model, setAddress],
  );
  const handleClearData = useCallback(() => {
    if (!window.confirm(
      "Clear your Personal Browser cookies and site data on this device? This signs you out of websites across all your projects on this device. It does not clear Shared Browser, your Instafy sign-in, or your other browsers. This cannot be undone.",
    )) {
      return;
    }
    void model.clearData();
  }, [model]);

  const browserStatus = personalBrowserStatus(model);
  const personalHumanInputRequest = model.status?.humanInputRequest;
  const ownsNativeStatus = Boolean(ownerId) && model.status?.ownerId === ownerId;
  const setMacComputerUse = active && ownsNativeStatus && typeof window !== "undefined"
    ? window.instafyDesktop?.personalBrowserSetMacComputerUse : undefined;
  const macUse = typeof setMacComputerUse === "function" ? model.status?.macComputerUse : undefined;
  // The native runtime can be online even when this message's agent cannot
  // use it. Keep manual browsing, Take over and Stop available during setup.
  const setup = active && ready && ownsNativeStatus && !model.status?.tabControlActive ? aiSetup : null;
  const macUseBlocked = model.status?.sharing || model.status?.tabControlActive
    ? "Stop sharing this tab first."
    : setup
    ? setup.message
    : !model.status?.agentControlEnabled
    ? "Resume agent control to choose a Mac window."
    : browserStatus.state !== "ready"
    ? "Agent control must be ready first."
    : agentWorking
    ? "Wait for the current task to finish."
    : null;
  function changeMacComputerUse(enabled: boolean) {
    if (!ownerId || !setMacComputerUse || (enabled && macUseBlocked)) return;
    setSettingsOpen(false);
    // The host emits every state change, including expiry. A late dialog reply
    // must never restore a stopped session or a different owner's status.
    void setMacComputerUse({ ownerId, enabled }).catch(() => {
      showStatus(enabled
        ? "Couldn’t start Mac computer use. Try again in Browser settings."
        : "Couldn’t confirm that Mac computer use stopped. Pause agent control.", "error", 5000);
    });
  }
  const foreground = useAppForeground();
  const [manualHandoff, setManualHandoff] = useState<string | null>(null);
  const privateEntry = ownsNativeStatus && model.status?.privateEntry === true;
  const setPrivateEntry = window.instafyDesktop?.personalBrowserSetPrivateEntry;
  const [changingEntry, setChangingEntry] = useState(false);
  const privateAvailable = Boolean(visible && ownsNativeStatus && setPrivateEntry && credentialGuide &&
    !model.status?.sharing && !model.status?.tabControlActive && macUse !== "active" && macUse !== "choosing");
  const pendingId = model.pendingHandoff?.handoffId;
  const guidedSignIn = privateAvailable && !privateEntry && credentialGuide?.firstStep &&
    pendingId && manualHandoff !== pendingId;
  const humanInputOptions = {
    signInCompletedHandoffId: guidedSignIn && foreground && !agentWorking && !setup &&
      model.status?.url === signInReturnUrl(credentialGuide.url) ? model.status?.signInCompletedHandoffId : undefined,
    identityKey: `${humanInputIdentityKey ?? ""}:${ownerId}`,
    pendingHandoff: ownsNativeStatus && model.status?.agentControlEnabled === false ? model.pendingHandoff : null,
    request: ownsNativeStatus && personalHumanInputRequest && personalHumanInputRequest.origin === browserPageOrigin(model.status?.url) ? personalHumanInputRequest : null,
    canTakeOver: active && ownsNativeStatus && model.status?.agentControlEnabled === true && typeof model.status?.humanControlReady === "boolean",
    humanControlConfirmed: ownsNativeStatus && ready && model.status?.humanControlReady === true,
    // Continue returns to the agent that paused, independent of draft mentions.
    canContinue: active && ownsNativeStatus && Boolean(onContinueAfterHumanInput),
    takeoverRequestId: ownsNativeStatus ? model.status?.takeoverRequestId : undefined,
    onTakeOver: async () => {
      // Every take-over is a Pause: Octo does not reopen the browser by
      // itself afterwards, as after the toolbar's Pause.
      onPauseAgentControl?.();
      const status = await model.setAgentControlEnabled(false);
      return status?.agentControlEnabled === false;
    },
    onContinue: async (message: string, afterSignIn?: string) => {
      if (!onContinueAfterHumanInput) return false;
      const mode = routineApprovalAvailable ? selectedApprovalMode : "ask";
      return afterSignIn
        ? onContinueAfterHumanInput(message, mode, afterSignIn)
        : onContinueAfterHumanInput(message, mode);
    },
  };
  const humanInputState = useBrowserHumanInput(humanInputOptions);
  const humanInputAvailable = ready && Boolean(humanInputIdentityKey && onContinueAfterHumanInput);
  // Whenever the agent holds control of this browser, the pages it is
  // reading: the tabs it opened and the tab on screen, which is the one it
  // controls. That is the case with or without a turn of this conversation
  // working, since another conversation's turn, or a resumed browser between
  // turns, holds it too. Take over is the same action as the toolbar's: Pause
  // revokes the broker, so it ends the agent's control of every tab at once.
  const personalPages = personalBrowserTabPages(ownsNativeStatus ? model.status : null);
  const agentReadingPages = resolveAgentReadingPages({
    pages: personalPages,
    agentControlActive: ready && ownsNativeStatus &&
      model.status?.agentControlEnabled === true && !model.status?.tabControlActive,
    agentPageIds: personalPages.filter((page) => page.isActive).map((page) => page.id),
  });
  const humanInputControls = { ...humanInputOptions, state: humanInputState };
  const showHandoff = humanInputAvailable && !model.status?.tabControlActive &&
    canLetOctoContinue(humanInputControls);
  const canOfferResume = !setup && ready && !model.status?.agentControlEnabled && !humanInputState.active;
  const resumeFromStatus = canOfferResume && browserStatus.state === "paused" && model.agentPhase !== "unavailable";
  const clearDataMessage =
    model.clearDataState === "clearing"
      ? "Clearing Personal Browser data…"
      : model.clearDataState === "succeeded"
        ? "Personal Browser data cleared."
        : model.clearDataState === "failed"
          ? model.clearDataError ?? "Personal Browser data could not be cleared."
          : null;
  const clearDataFeedbackKey = clearDataMessage
    ? `${model.clearDataState}:${model.clearDataError ?? ""}`
    : null;
  const clearDataFeedbackDismissible =
    model.clearDataState === "succeeded" || model.clearDataState === "failed";
  const visibleClearDataMessage =
    clearDataFeedbackKey && dismissedClearDataFeedbackKey !== clearDataFeedbackKey
      ? clearDataMessage
      : null;
  const feedbackMessage =
    model.navigationError ?? model.agentError ?? visibleClearDataMessage;
  const feedbackIsError = Boolean(
    model.navigationError || model.agentError || model.clearDataState === "failed",
  );

  const changePrivateEntry = useCallback(async (url: string | null) => {
    if (!ownerId || !setPrivateEntry || changingEntry) return;
    if (url) onPauseAgentControl?.();
    setChangingEntry(true);
    try {
      const status = await setPrivateEntry({ ownerId, url });
      if (status.ownerId !== ownerId || Boolean(status.privateEntry) !== Boolean(url)) throw new Error();
    } catch {
      showStatus(url
        ? "Couldn’t open private setup. Keep the key hidden here and use your own private tab."
        : "Couldn’t close private setup. Close the browser view.", "error", 5000);
    } finally {
      setChangingEntry(false);
    }
  }, [changingEntry, onPauseAgentControl, ownerId, setPrivateEntry, showStatus]);

  // A new turn (including Save and continue) retires the guide. Never return
  // a private page to a normal tab. Desktop also destroys it when hidden.
  const closingGuide = useRef(false);
  useEffect(() => {
    if (!active || !privateEntry) {
      closingGuide.current = false;
    } else if (!credentialGuide && !closingGuide.current && !changingEntry) {
      closingGuide.current = true;
      // Switching to chat alone leaves the browser open in a split layout.
      void changePrivateEntry(null);
      onFinishPrivateEntry?.();
    }
  }, [active, changePrivateEntry, changingEntry, credentialGuide, onFinishPrivateEntry, privateEntry]);

  const content = (
    <BrowserToolsOverlayContext.Provider value={registerOverlay}>
    <div
      className={active ? "flex h-full min-h-0 flex-1 flex-col" : "hidden"}
      data-testid="personal-browser-surface"
    >
      {privateEntry ? (
        <div className="max-h-[45%] shrink-0 space-y-2 overflow-auto px-3 py-2" data-testid="private-credential-entry">
          <div className="flex items-center justify-between gap-2">
            <Text variant="bodyStrong">Private setup · {browserPageOrigin(credentialGuide?.url)}</Text>
            <Button preset="inline" variant="outline" isDisabled={changingEntry}
              onPress={() => void changePrivateEntry(null)}>Close private setup</Button>
          </div>
          <Text as="p" variant="caption" tone="muted">
            Octo and other viewers can’t see this page. Check the site before revealing your key.
          </Text>
          {privateAvailable && model.status?.agentControlEnabled === false && model.status.humanControlReady && credentialGuide?.form}
        </div>
      ) : <>
      <BrowserChromeShell
        label="Personal browser controls"
        navigation={
          <div className="flex items-center gap-2">
          {!compactChrome ? (<>
            <IconButton
              aria-label="Back"
              isDisabled={!ready || humanInputLocked || !model.status?.canGoBack}
              onPress={() => void model.goBack()}
              size="sm"
              variant="ghost"
            >
              <NavArrowLeft className="h-4 w-4" aria-hidden="true" />
            </IconButton>
            <IconButton
              aria-label="Forward"
              isDisabled={!ready || humanInputLocked || !model.status?.canGoForward}
              onPress={() => void model.goForward()}
              size="sm"
              variant="ghost"
            >
              <NavArrowRight className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          </>) : null}
          <IconButton
            aria-label="Reload"
            isDisabled={!ready || humanInputLocked}
            onPress={() => void model.reload()}
            size="sm"
            variant="ghost"
          >
            <Refresh className="h-4 w-4" aria-hidden="true" />
          </IconButton>
          </div>
        }
        address={
          <BrowserAddressField
            ref={addressInputRef}
            testIdPrefix="personal-browser"
            errorId={model.navigationError ? "personal-browser-address-error" : undefined}
            invalid={Boolean(model.navigationError)}
            disabled={!active || !ready || humanInputLocked}
            value={address}
            historyUserId={historyUserId}
            currentPage={active && ready && ownsNativeStatus && model.status ? {
              url: model.status.url,
              title: model.status.title,
            } : null}
            onNavigate={navigateToAddress}
            errorMessage={model.navigationError}
            onValueChange={(value) => {
              setAddress(value);
              model.clearNavigationError();
            }}
            placeholder={
              model.status?.tabControlActive
                ? "Take back control to navigate"
                : humanInputLocked
                ? "Pause agent control to navigate"
                : ready
                ? model.searchChoice ? "Search or enter an address" : "Enter an address"
                : model.recovering
                  ? "Reopening Personal Browser…"
                  : model.status?.state === "error"
                    ? "Personal Browser unavailable"
                    : "Opening Personal Browser…"
            }
          />
        }
        status={showHandoff || (setup && (browserStatus.state === "ready" || browserStatus.state === "paused")) ? null :
          <BrowserStatusPill
            compact={compactChrome}
            detail={ready ? browserStatus.detail : undefined}
            startingShownInView={!ready}
            state={browserStatus.state}
            testId="personal-browser-agent-status"
            resume={resumeFromStatus ? {
              disabled: model.status?.humanControlReady === false || model.status?.tabControlActive,
              onPress: () => void model.setAgentControlEnabled(true, routineApprovalAvailable ? selectedApprovalMode : undefined),
            } : undefined}
          />
        }
        actions={
          <>
          {humanInputAvailable && !model.status?.tabControlActive ? <BrowserHumanInputStatus {...humanInputControls} continueInRow={showHandoff} /> : null}
          {canOfferResume && model.agentPhase === "unavailable" ? (
            <IconButton
              aria-label="Retry agent control"
              onPress={() => void model.retryAgentControl()}
              size="sm"
              title="Retry agent control"
              variant="ghost"
            >
              <Refresh className="h-3.5 w-3.5" aria-hidden="true" />
            </IconButton>
          ) : !resumeFromStatus && ((model.status?.agentControlEnabled && (!humanInputAvailable || humanInputState.active)) || canOfferResume) ? (
            <IconButton
              aria-label={model.status?.agentControlEnabled ? "Pause agent control" : "Resume agent control"}
              isDisabled={!model.status?.agentControlEnabled && (model.status?.humanControlReady === false || model.status?.tabControlActive)}
              onPress={() => {
                if (model.status?.agentControlEnabled) onPauseAgentControl?.();
                void model.setAgentControlEnabled(
                  !model.status?.agentControlEnabled,
                  routineApprovalAvailable ? selectedApprovalMode : undefined,
                );
              }}
              size="sm"
              title={model.status?.agentControlEnabled ? "Pause agent control" : "Resume agent control"}
              variant="ghost"
            >
              {model.status?.agentControlEnabled ? (
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </IconButton>
          ) : null}
          {onSendPage ? (
            <SendPageToOctoButton
              onPress={onSendPage}
              pending={sendPagePending}
              disabled={!active || !ready || !ownsNativeStatus || !/^https?:\/\//i.test(model.status?.url ?? "")}
            />
          ) : null}
          <BrowserToolsPopover label="Browser settings" isOpen={settingsOpen} onOpenChange={setSettingsOpen} trigger={<IconButton aria-label="Browser settings" variant="ghost" size="sm"><MoreHoriz className="h-4 w-4" aria-hidden="true" /></IconButton>}>
            {compactChrome ? (
              <div role="group" aria-label="Page history">
                <StudioMenuAction
                  isDisabled={!ready || humanInputLocked || !model.status?.canGoBack}
                  onPress={() => { setSettingsOpen(false); void model.goBack(); }}
                >
                  <MenuItemContent start={<NavArrowLeft aria-hidden="true" />}>Back</MenuItemContent>
                </StudioMenuAction>
                <StudioMenuAction
                  isDisabled={!ready || humanInputLocked || !model.status?.canGoForward}
                  onPress={() => { setSettingsOpen(false); void model.goForward(); }}
                >
                  <MenuItemContent start={<NavArrowRight aria-hidden="true" />}>Forward</MenuItemContent>
                </StudioMenuAction>
              </div>
            ) : null}
            {locationOptions ? <>
              {compactChrome ? <StudioMenuSeparator /> : null}
              {locationOptions}
              {routineApprovalAvailable || model.searchChoice || macUse === "off" ? <StudioMenuSeparator /> : null}
            </> : null}
            {macUse === "off" ? (
              <StudioMenuAction
                aria-label="Use a Mac app"
                aria-describedby={macUseHintId}
                data-testid="personal-browser-mac-use"
                isDisabled={Boolean(macUseBlocked)}
                onPress={() => changeMacComputerUse(true)}
              >
                <MenuItemContent start={<Computer aria-hidden="true" />} description={
                  <span id={macUseHintId}>{macUseBlocked ?? "Choose one window for your agents to read. You approve each change."}</span>
                }>
                  Use a Mac app…
                </MenuItemContent>
              </StudioMenuAction>
            ) : null}
            {routineApprovalAvailable ? (
              <div className="space-y-1 px-2.5 py-1" data-browser-session-safe-zone="true">
                <Checkbox
                  label={ownerTierApproval
                    ? "Let Octo browse and read without asking for each site"
                    : "Allow routine browsing without asking each time"}
                  isSelected={humanInputLocked ? model.status?.approvalMode === "routine" : selectedApprovalMode === "routine"}
                  data-testid="personal-browser-routine-approval"
                  isDisabled={humanInputLocked}
                  onChange={(checked) => model.setPreferredApprovalMode(checked ? "routine" : "ask")}
                />
                <Text variant="caption" tone="muted">
                  {model.status?.tabControlActive
                    ? "Take back control before continuing the AI task."
                    : humanInputState.active
                    ? "When ready, choose Let Octo continue."
                    : humanInputLocked
                    ? "Take over to change approvals."
                    : ownerTierApproval
                    ? "Choose before Resume. Forms, buttons and messages still ask; secrets stay manual."
                    : "Choose before Resume. High-impact actions still ask; secrets stay manual."}
                </Text>
              </div>
            ) : null}
          {model.searchChoice ? (
            <div className="flex items-center gap-2 px-2.5 py-1">
              <Text as="label" htmlFor={searchEngineFieldId} variant="caption" tone="muted" className="shrink-0">Search with</Text>
              <Select
                id={searchEngineFieldId}
                size="sm"
                value={model.searchChoice.selected ?? ""}
                data-testid="personal-browser-search-engine"
                onChange={(event) => void model.setSearchEngine(event.target.value)}
              >
                {model.searchChoice.engines.map((engine) => (
                  <option key={engine.id} value={engine.id}>{engine.name}</option>
                ))}
              </Select>
            </div>
          ) : null}
          <StudioMenuSeparator />
          <StudioMenuAction
            aria-label={
              model.clearDataState === "clearing"
                ? "Clearing personal browser data"
                : "Clear personal browser data"
            }
            isDisabled={!ready || model.clearDataState === "clearing"}
            onPress={handleClearData}
          >
            <MenuItemContent start={model.clearDataState === "clearing" ? (
              <Refresh className="animate-spin" aria-hidden="true" />
            ) : (
              <Trash aria-hidden="true" />
            )}>
            Clear personal browser data
            </MenuItemContent>
          </StudioMenuAction>
          </BrowserToolsPopover>
          {sharingControls}
          <BrowserExpandButton
            expanded={expanded}
            onPress={() => setFullscreen((value) => !value)}
            testId="personal-browser-fullscreen-toggle"
          />
          </>
        }
        feedback={feedbackMessage}
        feedbackId={model.navigationError ? "personal-browser-address-error" : undefined}
        feedbackTestId="personal-browser-feedback"
        feedbackTone={feedbackIsError ? "error" : "success"}
        onDismissFeedback={
          model.navigationError
            ? model.clearNavigationError
            : clearDataFeedbackKey && clearDataFeedbackDismissible
              ? () => setDismissedClearDataFeedbackKey(clearDataFeedbackKey)
              : null
        }
        testId="personal-browser-chrome"
      />
      {showHandoff ? (
        <InlineNotice
          appearance="bar"
          className="shrink-0"
          data-testid="browser-human-input-row"
          actions={<>
            {guidedSignIn && <Button preset="inline" variant="ghost"
              onPress={() => {
                setManualHandoff(pendingId);
                if (humanInputState.busy === "continue") void model.setAgentControlEnabled(false);
              }}>Stay in control</Button>}
            <BrowserHumanInputContinue {...humanInputControls} guidedSignIn={Boolean(guidedSignIn)} />
          </>}
        >
          {guidedSignIn
            ? "Sign in here. If Studio detects sign-in, Octo will continue once."
            : "Finish this step on the page. Octo will wait until you choose to continue."}
        </InlineNotice>
      ) : null}
      {setup ? (
        <InlineNotice
          appearance="bar"
          role="status"
          data-testid="personal-browser-ai-setup"
          actions={setup.action ? (
            <Button preset="inline" variant="outline" data-browser-session-safe-zone="true"
              onPress={() => { setFullscreen(false); setup.action?.onAction(); }}>
              {setup.action.actionLabel}
            </Button>
          ) : null}
        >
          {setup.message}
        </InlineNotice>
      ) : null}
      {macUse === "active" || macUse === "choosing" ? (
        <InlineNotice
          appearance="bar"
          role="status"
          data-testid="personal-browser-mac-status"
          actions={
            <Button
              preset="inline"
              variant="outline"
              aria-label="Stop Mac computer use"
              data-browser-session-safe-zone="true"
              data-testid="personal-browser-mac-stop"
              onPress={() => changeMacComputerUse(false)}
            >
              Stop
            </Button>
          }
        >
          {macUse === "choosing"
            ? "Finish setup and review the window in Instafy."
            : setup ? "Mac window access is on. You can stop sharing at any time."
            : "Mac computer use is on. Send your task to this browser. You approve each change."}
        </InlineNotice>
      ) : null}
      <PersonalBrowserTabRow
        tabs={ready && ownsNativeStatus ? model.status?.tabs ?? [] : []}
        locked={humanInputLocked}
        onSelect={(tabId) => void model.selectTab(tabId)}
        onClose={(tabId) => void model.closeTab(tabId)}
      />
      <BrowserReadingRow
        pages={agentReadingPages}
        waitingForYou={Boolean(setup && !agentWorking)}
        canTakeOver={humanInputOptions.canTakeOver && (!humanInputState.active || humanInputState.busy === "takeover")}
        takingOver={humanInputState.busy === "takeover"}
        // The toolbar's take-over controls already say why a take-over failed.
        error={humanInputAvailable ? null : humanInputState.error}
        onTakeOver={() => void humanInputState.takeOver()}
      />
      {privateAvailable && credentialGuide && !agentWorking && !pendingId && !humanInputState.busy &&
        browserPageOrigin(model.status?.url) === browserPageOrigin(credentialGuide.url) ? (
        <InlineNotice appearance="bar" className="shrink-0" actions={
          <Button preset="inline" variant="primary" isDisabled={changingEntry} isPending={changingEntry}
            onPress={() => void changePrivateEntry(credentialGuide.url)}>Enter key privately</Button>
        }>
          Open a private view before revealing your key.
        </InlineNotice>
      ) : null}
      </>}
      <div className="flex min-h-0 flex-1 flex-col" data-testid="personal-browser-page-area">
      <StatusDock active={visible && ownsNativeStatus && typeof window.instafyDesktop?.personalBrowserSetBounds === "function"} ownerKey={ownerId} />
      <div
        ref={viewportRef}
        aria-label="Personal browser content"
        className="relative min-h-0 flex-1 overflow-hidden bg-slate-100 dark:bg-slate-950"
        data-testid="personal-browser-viewport"
      >
        {visible && !privateEntry && previewUrl ? <img alt="" aria-hidden src={previewUrl} className="pointer-events-none absolute inset-0 h-full w-full object-fill" data-testid="personal-browser-overlay-preview" /> : null}
        {!ready ? (
          <div className="absolute inset-0 flex min-h-0 items-center justify-center p-2">
            <Surface tone="default" radius="2xl" shadow="none"
              className="max-h-full min-w-0 w-full max-w-md space-y-3 overflow-y-auto p-4"
              data-testid="personal-browser-state-card">
              {browserStatus.state === "starting" ? (
                // The retry button already shows progress. Announce recovery
                // without inserting a row that scrolls its focused action away.
                <LoadingStatus className={model.recovering && model.status?.state === "error" ? "sr-only" : "min-w-0 [overflow-wrap:anywhere]"}>{browserStatus.detail}</LoadingStatus>
              ) : !model.status?.error ? (
                <Text variant="bodyStrong" tone="primary" className="[overflow-wrap:anywhere]">{browserStatus.detail}</Text>
              ) : null}
              {model.status?.error ? (
                <InlineNotice tone="danger" appearance="inline" role="alert">{model.status.error}</InlineNotice>
              ) : null}
              {model.status?.state === "error" ? (
                <Button
                  preset="inline"
                  aria-label="Retry Personal Browser"
                  icon={<Refresh className="h-3.5 w-3.5" aria-hidden="true" />}
                  isPending={model.recovering}
                  isDisabled={!model.available && !model.recovering}
                  onPress={model.retryOpen}
                  variant="secondary"
                >
                  Retry
                </Button>
              ) : null}
            </Surface>
          </div>
        ) : null}
      </div>
      </div>
    </div>
    </BrowserToolsOverlayContext.Provider>
  );

  if (expanded) {
    return (
      <StudioDialogModal
        isOpen
        onOpenChange={setFullscreen}
        dialogAriaLabel="Personal Browser"
        occludesNativeSurface={false}
        className="!items-stretch !justify-stretch !p-0"
        modalClassName="!h-dvh !w-screen !max-w-none !overflow-hidden !rounded-none !border-0"
        dialogClassName="h-full pt-[var(--instafy-safe-area-inset-top)] pb-[var(--instafy-safe-area-inset-bottom)] pl-[var(--instafy-safe-area-inset-left)] pr-[var(--instafy-safe-area-inset-right)]"
        data-testid="personal-browser-expanded"
      >
        {content}
      </StudioDialogModal>
    );
  }
  return content;
}
