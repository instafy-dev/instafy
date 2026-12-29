import { useNativeAppActive } from "../../../mobile/appForeground";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Expand, Safari, Xmark } from "iconoir-react";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { IconButton } from "../../../components/Button";
import { StudioMenuSeparator } from "../../../components/aria/StudioMenu";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Surface } from "../../../components/Surface";
import { Text } from "../../../components/Text";
import {
  controllerClient,
  type RuntimeBrowserSessionCapabilities,
  type RuntimeSharedBrowserApprovalRequest,
} from "../../../sdk/instafy";
import { beginBrowserRuntimeClaim } from "../../../runtime/browserRuntimeClaimRegistry";
import { hostedMachineOwnName } from "../../../runtime/runtimeLabels";
import {
  hostedRuntimeLimitDetailsFromError,
  parseHostedRuntimeLimitError,
  type HostedRuntimeLimitErrorDetails,
} from "../../../runtime/hostedRuntimeLimitError";
import {
  getWebdevRuntimeEnv,
  WEBDEV_RUNTIME_FLAVOR,
} from "../../../runtime/utils/webdevRuntime";
import { runtimeDebugLog } from "../../../runtime/utils/runtimeDebug";
import { generateUUID } from "../../../utils/uuid";
import {
  buildBrowserOriginHttpUrl,
  buildBrowserOriginWebSocketUrl,
  type BrowserOriginHttpPath,
  type BrowserOriginSocketPath,
} from "./browserOriginUrls";
import type { StatusIntent } from "../../../status/useStatus";
import { useToastClearanceRef } from "../../../status/toastClearance";
import { useBrowserSessionActions } from "./useBrowserSessionActions";
import { useEndStoppedBrowserPause } from "./useEndStoppedBrowserPause";
import { useExpandedBrowserViewport } from "./useExpandedBrowserViewport";
import { BrowserCursorOverlay } from "./BrowserCursorOverlay";
import { observeBrowserRfbFrames } from "./browserSessionRfbFrame";
import { browserSessionPageIsBlank } from "./browserSessionPages";
import { BrowserExpandButton } from "./BrowserExpandButton";
import {
  BrowserHumanInputContinue,
  BrowserHumanInputStatus,
  canLetOctoContinue,
  sharedBrowserSignInNote,
} from "./BrowserHumanInputControls";
import { RemoteControlSurface } from "./RemoteControlSurface";
import { useBrowserHumanInput } from "./useBrowserHumanInput";
import { BrowserReadingRow } from "./BrowserReadingRow";
import { browserPageAnswered, browserReadingHost, resolveAgentReadingPages } from "./browserAgentTabs";
import { browserPageOrigin, selectSharedBrowserHumanInput, sharedBrowserHumanInputStopped } from "./browserHandoffRouting";
import { ActionTicker } from "./ActionTicker";
import { SharedBrowserCollaborationControls } from "./SharedBrowserCollaborationControls";
import { SharedBrowserDataClearAction } from "./SharedBrowserDataClearAction";
import { SharedBrowserSessionControl } from "./SharedBrowserSessionControl";
import { SharedBrowserProfileStatus } from "./SharedBrowserProfileStatus";
import { buildSharedBrowserResumeUrl } from "./sharedBrowserResume";
import { resolvePublicAppUrl } from "../../../utils/publicAppUrl";
import { SharedBrowserParticipantPointers } from "./SharedBrowserParticipantPointers";
import { collaborationSelfOwnsControl, collaborationSelfParticipant } from "./sharedBrowserCollaboration";
import { useSharedBrowserCollaboration } from "./useSharedBrowserCollaboration";
import { useSustainedFlag } from "./useSustainedFlag";
import type { ChatBrowserTabOpening } from "./useChatBrowserView";
import { BrowserIdentityBadge } from "./BrowserIdentityBadge";
import { BrowserStateBadge } from "./BrowserStateBadge";
import { BrowserSessionArrival, BrowserSessionRecovery, BrowserSessionReconnecting } from "./BrowserSessionRecovery";
import { browserArrivalNote, type BrowserTurnArrival } from "./browserTurnArrival";
import {
  BROWSER_LIVE_STAGE_CLASS,
  shouldForceDockedBrowserFullscreen,
  shouldRenderBrowserSessionFullscreen,
} from "./browserSessionLayout";
import { browserSessionWsDebugFields } from "./browserSessionDebug";
import type { SharedBrowserPresence } from "./browserAutoStart";
import type { BrowserLimitChoice } from "./browserRequest";
import {
  coalesceBrowserRuntimeEnsure,
  listBrowserRuntimeCandidates,
  resolveBrowserRuntimeSelection,
  type BrowserRuntimeCandidate,
  resolveAutoRecyclableBrowserRuntimeIdentity,
  waitForBrowserRuntimeOrigin,
} from "./browserSessionRuntimeEnsure";
import {
  liveSharedBrowserHostCandidate,
  SHARED_BROWSER_HOST_COPY,
  shouldStartSpaceMachineForBrowser,
  startSpaceMachineForBrowser,
  waitForSharedBrowserHostReady,
} from "./sharedBrowserHostAttach";
import { bootBrowserProbeFromError, waitForBootBrowserRunning } from "./bootBrowserWait";
import {
  hostedBrowserViewState,
  type HostedBrowserErrorKind,
  type HostedBrowserFailure,
  type HostedBrowserViewKind,
  type HostedBrowserViewState,
} from "./hostedBrowserViewState";
import {
  SharedBrowserChrome,
  type SharedBrowserChromeProps,
} from "./SharedBrowserChrome";
import { BrowserStatusPill, type BrowserChromeState } from "./BrowserChromeShell";
import {
  CdpScreencastViewer,
  type CdpScreencastDisconnect,
} from "./CdpScreencastViewer";
import {
  WebRtcBrowserViewer,
  type WebRtcBrowserDisconnect,
} from "./WebRtcBrowserViewer";
import { RemoteBrowserMobileKeyboard } from "./RemoteBrowserMobileKeyboard";
import { SharedBrowserApprovalPrompt } from "./SharedBrowserApprovalPrompt";
import {
  useSharedBrowserApproval,
  type SharedBrowserApprovalState,
} from "./useSharedBrowserApproval";
import {
  dispatchRemoteBrowserVirtualInput,
  type RemoteBrowserVirtualInputMessage,
} from "./remoteBrowserInput";
import { normalizedRemoteBrowserPoint } from "./remoteBrowserSurfaceGeometry";
import {
  resolveSharedBrowserFallbackViewerKind,
  resolveSharedBrowserViewerForParticipant,
  sharedBrowserGrantRefreshDelayMs,
  webRtcInputTargetsActivePage,
  type SupportedSharedBrowserViewerKind,
} from "./sharedBrowserViewer";
import {
  applyAdaptiveBrowserRfbEncoding,
  DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
  installBrowserRfbScaledResize,
  resolveBrowserRfbFramebufferSize,
  selectBrowserRfbRenderScale,
} from "./browserSessionRfbQuality";
import {
  applySharedBrowserRfbHumanInput,
  HUMAN_SHARED_BROWSER_CONTROL_OWNER,
  sharedBrowserHumanInputEnabled,
  remoteSharedBrowserController,
  type SharedBrowserControlOwner,
} from "./sharedBrowserControlOwner";

type BrowserSessionStatus = "idle" | "selecting" | "connecting" | "connected" | "error";
type BrowserSessionPresentation = "modal" | "docked";
type BrowserViewportMode = "fit" | "native";
type DockedBrowserLayoutMetrics = {
  height: number;
  maxWidth: number;
  compact: boolean;
};
type BrowserSessionRfbLike = {
  _canvas?: HTMLCanvasElement;
  addEventListener?: (type: "connect" | "disconnect", listener: () => void) => void;
  background?: string;
  clipViewport?: boolean;
  disconnect?: () => void;
  dragViewport?: boolean;
  compressionLevel?: number;
  qualityLevel?: number;
  resizeSession?: boolean;
  scaleViewport?: boolean;
  viewOnly?: boolean;
  showDotCursor?: boolean;
};
type BrowserSessionRfbConstructor = new (
  container: HTMLDivElement,
  url: string,
  options: Record<string, never>,
) => BrowserSessionRfbLike;
type BrowserSessionRfbModule = {
  default?: BrowserSessionRfbConstructor;
  RFB?: BrowserSessionRfbConstructor;
};
const BROWSER_RUNTIME_DISPLAY_NAME = "Browser session";
export const CLEAR_SHARED_BROWSER_HOST_DATA_CONFIRMATION =
  "Clear Shared Browser data for everyone in this space? This signs everyone out of websites, deletes shared cookies and site data, and restarts this space's machine, which stops its previews and terminals. This cannot be undone.";
export const CLEAR_SHARED_BROWSER_HOST_DATA_BUSY_NOTE = "Octo's running work in this space stops too.";
const CLEAR_SHARED_BROWSER_HOST_DATA_SUCCESS =
  "Shared Browser data cleared. Restarting this space's machine…";
const controllerBaseUrl = controllerClient.core.baseUrl;
const CDP_SCREENCAST_REQUESTED =
  (import.meta.env.VITE_INSTAFY_SHARED_BROWSER_CDP_SCREENCAST ?? "").trim() === "1";
const WEBRTC_REQUESTED =
  (import.meta.env.VITE_INSTAFY_SHARED_BROWSER_WEBRTC ?? "").trim() === "1";
const MAX_AUTO_CONNECT_RETRIES = 5;
const AUTO_CONNECT_RETRY_BASE_DELAY_MS = 1000;
/**
 * Reconnects that fatal viewer errors may ask for within this window, even
 * when a connection succeeds in between, so a lane that keeps failing ends in
 * an error instead of reconnecting forever.
 */
const FATAL_VIEWER_ERROR_WINDOW_MS = 60_000;
/**
 * How long a connected browser may wait for its roster before it knows which
 * viewer this participant may use; then it says so and offers Retry.
 */
export const SHARED_BROWSER_VIEWER_WAIT_TIMEOUT_MS = 20_000;
/**
 * Reasons the view keeps for runtime debug (`data-debug-reason`); the screen
 * says "Instafy's browser did not open. Try again." for both.
 */
export const SHARED_BROWSER_VIEWER_WAIT_REASON = "viewer roster did not arrive in time";
export const SHARED_BROWSER_LOST_CONNECTION_REASON = "connection lost and its reconnects were used";
/**
 * How long a browser that had connected may show "Reconnecting…" by itself
 * before it says it lost the connection and offers Retry.
 */
export const SHARED_BROWSER_RECONNECT_TIMEOUT_MS = 60_000;
/**
 * How long a live view must have lost its picture before it says
 * "Reconnecting…". An automatic reconnect that is back sooner (a viewer
 * swap, a cached grant, a socket blip) shows nothing at all.
 */
export const RECONNECTING_GRACE_MS = 1_500;
const DOCKED_BROWSER_ASPECT_RATIO = 1280 / 720;
const connectedBrowserSessionScopes = new Set<string>();
const BROWSER_SESSION_SAFE_ZONE_SELECTOR = "[data-browser-session-safe-zone='true']";
const EMPTY_WEBRTC_ICE_SERVERS: RTCIceServer[] = [];
const DEFAULT_SHARED_BROWSER_VIEWER_KINDS: SupportedSharedBrowserViewerKind[] = ["rfb"];

type WebRtcBrowserConnection = {
  offerUrl: string;
  inputWsUrl: string | null;
  accessToken: string;
  pageId: string | null;
};

type BrowserOriginConnection = {
  projectId: string;
  runtimeId: string;
  originId: string;
  endpoint: string;
  accessToken: string;
  expiresAtMs: number | null;
};

/**
 * A grant refresh that failed for a reason other than its origin going away
 * is asked again after 5 s, then 10, 20, 40 and at most 60 s apart.
 */
export const BROWSER_ORIGIN_TOKEN_REFRESH_RETRY_MS = 5_000;
export const BROWSER_ORIGIN_TOKEN_REFRESH_MAX_RETRY_MS = 60_000;
/** A re-attach keeps a connection whose grant has at least this long left. */
const SHARED_BROWSER_CONNECTION_REUSE_MIN_REMAINING_MS = 30_000;

function eventTargetWithinBrowserSessionSafeZone(target: Node | null): boolean {
  if (!target) {
    return false;
  }
  const element = target instanceof Element ? target : target.parentElement;
  if (!element) {
    return false;
  }
  return Boolean(element.closest(BROWSER_SESSION_SAFE_ZONE_SELECTOR));
}

function collectBrowserViewerDebugMetrics(container: HTMLDivElement | null) {
  if (!container) {
    return {
      container: null,
      canvases: [],
    };
  }
  const containerRect = container.getBoundingClientRect();
  const canvases = Array.from(container.querySelectorAll("canvas")).map((canvas) => {
    const rect = canvas.getBoundingClientRect();
    return {
      width: canvas.width,
      height: canvas.height,
      rect: {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  });
  return {
    container: {
      width: Math.round(containerRect.width),
      height: Math.round(containerRect.height),
      childElementCount: container.childElementCount,
      scrollWidth: container.scrollWidth,
      scrollHeight: container.scrollHeight,
    },
    canvases,
  };
}

function isSmallBrowserViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return window.matchMedia("(max-width: 640px)").matches;
}

function resolveDockedBrowserLayoutMetrics(viewportHeight: number): DockedBrowserLayoutMetrics {
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  const height = Math.min(Math.max(Math.round(safeHeight * 0.42), 220), 520);
  const maxWidth = Math.min(Math.max(Math.round(safeHeight * 1.2), 720), 1200);
  return {
    height,
    maxWidth,
    compact: safeHeight < 860,
  };
}

function resolveBrowserViewportMode(params: {
  fullscreen: boolean;
  smallViewport: boolean;
}): BrowserViewportMode {
  if (params.smallViewport && params.fullscreen) {
    return "native";
  }
  return "fit";
}

// One load of the viewer's code, shared by the viewers that start at once
// (one lane closing as another opens, such as when Octo takes control). A
// failed load is tried again by the next viewer.
let browserRfbModule: Promise<unknown> | null = null;
function loadBrowserRfbModule(): Promise<unknown> {
  if (!browserRfbModule) {
    const loading: Promise<unknown> = import("@novnc/novnc/lib/rfb");
    browserRfbModule = loading;
    loading.catch(() => {
      if (browserRfbModule === loading) browserRfbModule = null;
    });
  }
  return browserRfbModule;
}

function resolveBrowserSessionRfbConstructor(mod: unknown): BrowserSessionRfbConstructor {
  if (typeof mod === "function") {
    return mod as BrowserSessionRfbConstructor;
  }
  if (typeof mod === "object" && mod !== null) {
    const module = mod as BrowserSessionRfbModule;
    if (typeof module.default === "function") {
      return module.default;
    }
    if (typeof module.RFB === "function") {
      return module.RFB;
    }
  }
  throw new Error("Unable to load the browser viewer runtime.");
}

function applyBrowserViewportMode(
  rfb: BrowserSessionRfbLike | null,
  mode: BrowserViewportMode,
  resizeSession = false,
): void {
  if (!rfb) {
    return;
  }
  if (mode === "native") {
    // Legacy sessions stay at native size for panning. Viewport-only sessions
    // instead negotiate the actual panel size with TigerVNC so the webpage is
    // responsive on narrow surfaces instead of behaving like a desktop crop.
    rfb.resizeSession = resizeSession;
    rfb.scaleViewport = false;
    rfb.clipViewport = false;
    rfb.dragViewport = false;
    return;
  }
  // Fit mode keeps the entire session visible in the panel.
  rfb.scaleViewport = true;
  rfb.clipViewport = false;
  rfb.dragViewport = false;
  rfb.resizeSession = resizeSession;
}

function BrowserSessionStatusPill({
  status,
  view,
  compact = false,
  waitingForYou = false,
}: {
  status: BrowserSessionStatus;
  view: HostedBrowserViewState;
  compact?: boolean;
  /** A pause waits for this person, who holds the browser, to let Octo continue. */
  waitingForYou?: boolean;
}) {
  if (status === "selecting") {
    return <BrowserStateBadge compact={compact}
      data-testid="browser-session-status" role="status" aria-live="polite">Choose session</BrowserStateBadge>;
  }
  // A neutral label; the card says why in its one sentence.
  const state: BrowserChromeState =
    view.kind === "live" ? (waitingForYou ? "waiting" : "ready") : view.kind === "opening" ? "starting" : "off";
  const detail = state === "waiting" ? null : view.kind === "live" ? "Instafy's browser is open." : view.sentence;
  return (
    <BrowserStatusPill
      compact={compact}
      detail={detail}
      state={state}
      // While opening, the view shows its own centered "Opening Instafy's browser…".
      startingShownInView
      testId="browser-session-status"
    />
  );
}

function SharedBrowserControlOwnerPill({
  controlOwner,
}: {
  controlOwner: Extract<SharedBrowserControlOwner, { kind: "agent" }>;
}) {
  const label = `${controlOwner.displayName} has control`;
  return (
    <BrowserStateBadge tone="agent"
      aria-live="polite"
      className="max-w-40"
      data-testid="shared-browser-control-owner"
      role="status"
      title={label}
    >
      <span className="truncate">{label}</span>
    </BrowserStateBadge>
  );
}

function buildBrowserWebSocketUrl(params: {
  endpoint: string;
  token: string;
  browserPath: BrowserOriginSocketPath;
  originId?: string | null;
  pageId?: string | null;
}): string {
  return buildBrowserOriginWebSocketUrl({ ...params, controllerBaseUrl });
}

function buildVncWebSocketUrl({ viewOnly = false, ...params }: {
  endpoint: string;
  token: string;
  originId?: string | null;
  viewOnly?: boolean;
}): string {
  return buildBrowserWebSocketUrl({ ...params, browserPath: viewOnly ? "vnc/view" : "vnc" });
}

function buildBrowserHttpUrl(params: {
  endpoint: string;
  browserPath: BrowserOriginHttpPath;
  originId?: string | null;
}): string {
  return buildBrowserOriginHttpUrl({ ...params, controllerBaseUrl });
}

export function BrowserSessionModal({
  isOpen: requestedOpen,
  onOpenChange,
  projectId,
  browserSessionId: suppliedBrowserSessionId,
  preferRuntimeId,
  resumeRuntimeId = null,
  onRuntimeIdResolved,
  presentation = "modal",
  hideCollapsedConnectedCard = false,
  expandRequestToken = 0,
  attachRequestToken = 0,
  autoAttachToken = 0,
  onConnectionErrorChange = null,
  onSameSpaceLimit = null,
  onViewStateChange = null,
  fillContainer = false,
  toolbarLeading,
  locationOptions,
  transportActive: requestedTransportActive = true,
  canControlBrowser = false,
  canClearBrowserData = false,
  controlOwner = HUMAN_SHARED_BROWSER_CONTROL_OWNER,
  onBackToChat,
  onApprovalPendingChange,
  onStatus,
  sharedBrowserChrome = null,
  sharedBrowserViewerKind = "rfb",
  sharedBrowserCapabilitiesResolved = true,
  sharedBrowserCapabilitiesAvailable = true,
  sharedBrowserCapabilitiesUnsupported = false,
  sharedBrowserAvailableViewerKinds = DEFAULT_SHARED_BROWSER_VIEWER_KINDS,
  humanInputIdentityKey,
  humanInputRunIds = null,
  humanInputStoppedRunIds = null,
  pausedPageId = null,
  currentUserId = null,
  onTakeOverAgent,
  onContinueAfterHumanInput,
  sharedBrowserRfbCapabilities = null,
  sharedBrowserWebRtcCapabilities = null,
  onPresenceChange,
  ensureSpaceMachine = null,
  conversationRuntimeId = null,
  attachOnly = false,
  openedByPerson = true,
  spaceBusy = false,
  runApproval = null,
  conversationId = null,
  chatPageIds = null,
  chatTabOpening = null,
  anotherChatTurn = false,
  agentArrival = null,
  spaceHasTeammates = false,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  browserSessionId?: string | null;
  preferRuntimeId: string | null;
  resumeRuntimeId?: string | null;
  onRuntimeIdResolved?: ((runtimeId: string) => void) | null;
  presentation?: BrowserSessionPresentation;
  hideCollapsedConnectedCard?: boolean;
  expandRequestToken?: number;
  /**
   * Bumped by a press on a card while this browser is open: the browser
   * attaches to its machine again, as the person's own Retry does, keeping
   * the last frame. It starts Instafy's browser when it went idle and shows
   * why when it cannot.
   */
  attachRequestToken?: number;
  /**
   * Bumped by Studio itself while this browser is off or did not open: an
   * agent or another viewer started Instafy's browser, or Studio opens it for
   * a card. It attaches again without a press and never starts the machine.
   */
  autoAttachToken?: number;
  /** The sentence this browser shows when it is not live, or null; null again once it closes. */
  onConnectionErrorChange?: ((error: string | null) => void) | null;
  /** A guided press may wait for an explicit retry of this space's machine limit. */
  onSameSpaceLimit?: ((choice: BrowserLimitChoice) => void) | null;
  /** What this browser shows (off, opening, live, failed, blocked); null once it closes. */
  onViewStateChange?: ((state: HostedBrowserViewKind | null) => void) | null;
  fillContainer?: boolean;
  toolbarLeading?: ReactNode;
  /** Where the browser runs (`BrowserLocationOptions`), shown in its Options menu. */
  locationOptions?: ReactNode;
  transportActive?: boolean;
  canControlBrowser?: boolean;
  canClearBrowserData?: boolean;
  controlOwner?: SharedBrowserControlOwner;
  onBackToChat?: (() => void) | null;
  onApprovalPendingChange?: ((pending: boolean) => void) | null;
  onStatus?: (
    message: string,
    intent?: StatusIntent,
    durationMs?: number,
  ) => void;
  sharedBrowserChrome?: SharedBrowserChromeProps | null;
  sharedBrowserViewerKind?: SupportedSharedBrowserViewerKind | null;
  sharedBrowserCapabilitiesResolved?: boolean;
  sharedBrowserCapabilitiesAvailable?: boolean;
  sharedBrowserCapabilitiesUnsupported?: boolean;
  sharedBrowserAvailableViewerKinds?: SupportedSharedBrowserViewerKind[];
  humanInputIdentityKey?: string;
  humanInputRunIds?: ReadonlySet<string> | null;
  /** The chat's runs a person's Stop ended (`runIdsEndedByStop`): a pause of one of them is over. */
  humanInputStoppedRunIds?: ReadonlySet<string> | null;
  /**
   * The tab of a pause that still waits for this person (openBrowserPause).
   * Once the browser no longer lists it, the empty stage says the page has
   * closed, and how to start over.
   */
  pausedPageId?: string | null;
  currentUserId?: string | null;
  /**
   * Take over. `agentHoldsBrowser`: the browser reports the agent's control,
   * which spans every tab, so the run is stopped from whichever tab is on
   * screen.
   */
  onTakeOverAgent?: ((options?: { agentHoldsBrowser?: boolean }) => Promise<boolean>) | null;
  onContinueAfterHumanInput?: ((message: string) => Promise<boolean>) | null;
  sharedBrowserRfbCapabilities?: RuntimeBrowserSessionCapabilities["rfb"] | null;
  sharedBrowserWebRtcCapabilities?: RuntimeBrowserSessionCapabilities["webrtc"] | null;
  /** Who else is in this browser, from its collaboration roster; null once it closes. */
  onPresenceChange?: ((presence: SharedBrowserPresence | null) => void) | null;
  /**
   * Starts this space's own machine (the generic hosted ensure), for a press
   * that opens Instafy's browser while the machine is not running. Null when
   * the person cannot start it.
   */
  ensureSpaceMachine?: (() => Promise<boolean>) | null;
  /** The machine the conversation runs on; the cold path waits for it. */
  conversationRuntimeId?: string | null;
  /**
   * Set for an open Studio started by itself: it only attaches to the
   * space's running machine and never starts or ensures one.
   */
  attachOnly?: boolean;
  /**
   * False for an open Studio restored by itself (a reload or a return to the
   * conversation with the browser left open): it never starts the space's
   * machine until the person presses Retry. A press, a link or a card that
   * opens the browser leaves it true.
   */
  openedByPerson?: boolean;
  /** Some run is actively progressing in this space. */
  spaceBusy?: boolean;
  /**
   * The approval lane of the conversation's running Instafy's browser job
   * (see useChatSharedBrowserApproval) and its machine, lowercased.
   */
  runApproval?: { runtimeId: string; approval: SharedBrowserApprovalState } | null;
  /**
   * The chat this browser view belongs to. A still picture kept from one chat
   * never shows in another.
   */
  conversationId?: string | null;
  /**
   * The tabs this chat's view shows (chatBrowserTab.ts's `useChatViewTabs`):
   * the chat's own tab and Octo's tabs of its turns while the browser lists
   * them as Octo's. The stage draws a picture, and the address bar an
   * address, only while one of them is in front; any other tab (another
   * chat's page, or none named in front) leaves the stage blank. Its prompts
   * are only those of these tabs. Null for a view that is not a chat's own
   * (an older browser that cannot give a chat a tab): it shows the tab in
   * front.
   */
  chatPageIds?: readonly string[] | null;
  /** Opening this chat's own tab, including an explicit retry when that fails. */
  chatTabOpening?: ChatBrowserTabOpening | null;
  /**
   * A browser turn of another chat holds the browser: the view shows none of
   * it, not even its prompts, only that Octo is working in another chat.
   */
  anotherChatTurn?: boolean;
  /**
   * A browser turn of this chat on its way, with the site its card named:
   * over a blank tab the stage says where Octo is going until its first page.
   */
  agentArrival?: BrowserTurnArrival | null;
  /** Other people can open this space, and with it this browser's sign-ins. */
  spaceHasTeammates?: boolean;
}) {
  const nativeActive = useNativeAppActive();
  const isOpen = requestedOpen && nativeActive;
  const transportActive = requestedTransportActive && nativeActive;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);
  const [mobileKeyboardOccupiedHeight, setMobileKeyboardOccupiedHeight] = useState(0);
  // The toolbar's place for the touch keyboard's icon: its bar opens over the
  // bottom of the page, and nothing floats over the page while it is closed.
  const [mobileKeyboardTriggerSlot, setMobileKeyboardTriggerSlot] = useState<HTMLElement | null>(null);
  const dockedRootRef = useRef<HTMLElement | null>(null);
  const rfbRef = useRef<BrowserSessionRfbLike | null>(null);
  const generatedBrowserSessionId = useMemo(() => generateUUID(), []);
  const browserSessionId = suppliedBrowserSessionId?.trim() || generatedBrowserSessionId;
  const browserDataClearInFlightRef = useRef(false);
  const browserConnectionGenerationRef = useRef(0);
  const [browserDataClearInFlight, setBrowserDataClearInFlight] = useState(false);
  const [collaborationWsUrl, setCollaborationWsUrl] = useState<string | null>(null);
  const [collaborationConnectionKey, setCollaborationConnectionKey] =
    useState<string | null>(null);
  const sharedBrowserViewportOnly = sharedBrowserChrome !== null;
  // The tab in front, when the browser names one; never its first tab in its
  // place, which is whichever chat's page opened first.
  const sharedBrowserActivePage =
    sharedBrowserChrome?.pages.find((page) => page.isActive) ?? null;
  const sharedBrowserPageId = sharedBrowserActivePage?.id ?? null;
  // A chat's view shows only that chat's own tabs (`chatPageIds`), and none
  // during another chat's turn: otherwise its stage is blank, with no
  // address above it, and says what Octo is doing in one line.
  const chatPageInFront = !sharedBrowserViewportOnly || chatPageIds === null ||
    (sharedBrowserActivePage !== null && chatPageIds.includes(sharedBrowserActivePage.id));
  const stageShowsPage = chatPageInFront && !anotherChatTurn;
  // The address bar's tab list names only the chat's own tabs: another
  // chat's page (in a team space, maybe another person's) is never listed,
  // not even by its title, so with one tab there is no list. Over a blank
  // stage the address bar shows no address, and its history, reload and Send
  // page have no page to act on.
  const shownChromePages = useMemo(() => {
    const pages = sharedBrowserChrome?.pages ?? [];
    const chatPages = chatPageIds === null ? pages : pages.filter((page) => chatPageIds.includes(page.id));
    return stageShowsPage ? chatPages : chatPages.map((page) => (page.isActive ? { ...page, isActive: false } : page));
  }, [chatPageIds, sharedBrowserChrome, stageShowsPage]);
  // Where the page on screen is now. A still picture of it is kept only
  // while it stays there: a picture of another address, such as the page an
  // earlier turn left, is never shown under this one.
  const sharedBrowserPageUrl = sharedBrowserActivePage?.url ?? null;
  // The roster belongs to the browser, not to a tab: it stays connected while
  // Studio's tab list is empty or reloading (a page id follows by heartbeat).
  // Tying it to the list made a loop: a view that showed an error emptied the
  // list, the roster closed, its absence read as "connecting", the list came
  // back, the roster opened, and the error came back, ten times a second.
  const collaboration = useSharedBrowserCollaboration({
    active:
      isOpen &&
      transportActive &&
      !browserDataClearInFlight &&
      sharedBrowserViewportOnly,
    pageId: sharedBrowserPageId,
    sessionId: browserSessionId,
    wsUrl: collaborationWsUrl,
    connectionKey: collaborationConnectionKey,
  });
  const publishCollaborationCursor = collaboration.publishCursor;
  const serverAgentOwner =
    collaboration.client.state?.controlOwner?.kind === "agent"
      ? collaboration.client.state.controlOwner
      : null;
  const effectiveAgentControlOwner: Extract<SharedBrowserControlOwner, { kind: "agent" }> | null =
    serverAgentOwner
      ? { kind: "agent", displayName: serverAgentOwner.displayName }
      : controlOwner.kind === "agent"
        ? controlOwner
        : null;
  const remoteController = remoteSharedBrowserController(collaboration.client, effectiveAgentControlOwner);
  const presenceStatus: SharedBrowserPresence["status"] =
    collaboration.client.connectionStatus === "connected" && collaboration.client.participantId && collaboration.client.state
      ? "known"
      : collaboration.client.connectionStatus === "error" ? "unavailable" : "unknown";
  const othersPresent = Boolean(collaboration.client.participantId && collaboration.client.state?.participants.some(
    (participant) => participant.id !== collaboration.client.participantId,
  ));
  const remoteControllerPresent = remoteController !== null;
  const selfControls = collaborationSelfOwnsControl(collaboration.client);
  useEffect(() => {
    onPresenceChange?.({ status: presenceStatus, othersPresent, remoteController: remoteControllerPresent, selfControls });
  }, [onPresenceChange, othersPresent, presenceStatus, remoteControllerPresent, selfControls]);
  useEffect(() => () => onPresenceChange?.(null), [onPresenceChange]);
  const humanOwnsBrowserControl =
    canControlBrowser && collaborationSelfOwnsControl(collaboration.client) && controlOwner.kind === "human";
  const humanInputEnabled =
    humanOwnsBrowserControl && sharedBrowserHumanInputEnabled({ controlOwner, transportActive });
  // Input reaches the page only while the stage shows it: never a tab that is
  // not this chat's, under a blank stage.
  const stageInputEnabled = humanInputEnabled && stageShowsPage;
  const inputAuthorityKey = effectiveAgentControlOwner
    ? `agent:${effectiveAgentControlOwner.displayName}`
    : collaboration.client.state?.controlOwner?.kind === "human"
      ? `human:${collaboration.client.state.controlOwner.participantId}`
      : collaboration.client.state
        ? "none"
        : null;
  // Who controls the browser as this render sees it, for the debug log of a
  // new viewer target (a viewer that rebuilds as control changes hands).
  const controlDebugRef = useRef<Record<string, unknown>>({});
  controlDebugRef.current = {
    humanInputEnabled,
    collaborationSelfOwnsControl: collaborationSelfOwnsControl(collaboration.client),
    collaborationConnectionStatus: collaboration.client.connectionStatus,
    controlOwnerKind: controlOwner.kind,
    serverAgentOwner: serverAgentOwner?.displayName ?? null,
  };
  const requestedRfbRenderScaleRef = useRef<1 | 2>(
    selectBrowserRfbRenderScale({
      devicePixelRatio: typeof window === "undefined" ? 1 : window.devicePixelRatio,
      viewportWidth: typeof window === "undefined" ? 1280 : window.innerWidth,
      viewportHeight: typeof window === "undefined" ? 720 : window.innerHeight,
      maxFramebufferPixels: DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
    }),
  );
  const rfbRenderScale =
    sharedBrowserRfbCapabilities?.renderScale ?? requestedRfbRenderScaleRef.current;
  const rfbMaxFramebufferPixels =
    sharedBrowserRfbCapabilities?.maxFramebufferPixels ??
    DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS;
  const sharedBrowserViewportOnlyRef = useRef(sharedBrowserViewportOnly);
  sharedBrowserViewportOnlyRef.current = sharedBrowserViewportOnly;
  const reconnectTimerRef = useRef<number | null>(null);
  const autoRetryCountRef = useRef(0);
  // When automatic reconnects were scheduled lately: a connection that comes
  // up between them does not give the lane a fresh budget.
  const reconnectTimesRef = useRef<number[]>([]);
  // The current wait is an automatic reconnect, not a person's Retry or press.
  const automaticReconnectRef = useRef(false);
  // The connection attempt on its way, so the reconnect deadline can stop it.
  const connectAttemptAbortRef = useRef<AbortController | null>(null);
  // Instafy's browser this view connected to: its machine and the host's
  // `generation`, which is new for every start of the browser.
  const connectedHostRef = useRef<{ runtimeId: string; generation: string | null } | null>(null);
  // Reconnects fatal viewer errors asked for lately (see FATAL_VIEWER_ERROR_WINDOW_MS).
  const fatalViewerErrorsRef = useRef<{ count: number; lastAtMs: number }>({ count: 0, lastAtMs: 0 });
  const [status, setStatus] = useState<BrowserSessionStatus>("idle");
  // The error on screen and why it happened (see hostedBrowserViewState);
  // `error` is its raw reason.
  const [failure, setFailure] = useState<HostedBrowserFailure | null>(null);
  const error = failure?.reason ?? null;
  // A press's start of the space's machine has taken over a minute: the view
  // says the machine is still starting. The machine coming up, and each
  // attempt, error and connection, clears it.
  const [machineStartSlow, setMachineStartSlow] = useState(false);
  // A browser session machine is starting its boot-time browser again after
  // it stopped: the view says so while the attempt waits for it.
  const [browserRestarting, setBrowserRestarting] = useState(false);
  const [runtimeLimitDetails, setRuntimeLimitDetails] =
    useState<HostedRuntimeLimitErrorDetails | null>(null);
  // `viewOnly`: an RFB address is for its view-only lane (see rfbViewOnlyLane).
  const [resolvedViewerUrl, setResolvedViewerUrl] = useState<{
    kind: SupportedSharedBrowserViewerKind; url: string | null; viewOnly: boolean;
  } | null>(null);
  const wsUrl = resolvedViewerUrl?.url ?? null;
  const [browserInputWsUrl, setBrowserInputWsUrl] = useState<string | null>(null);
  const [webRtcConnection, setWebRtcConnection] =
    useState<WebRtcBrowserConnection | null>(null);
  const [browserOriginConnection, setBrowserOriginConnection] =
    useState<BrowserOriginConnection | null>(null);
  const browserOriginConnectionRef = useRef<BrowserOriginConnection | null>(null);
  const webRtcConnectionRef = useRef<WebRtcBrowserConnection | null>(null);
  const webRtcProjectIdRef = useRef<string | null>(null);
  const preferRuntimeIdRef = useRef(preferRuntimeId);
  const stageInputEnabledRef = useRef(stageInputEnabled);
  const ensureSpaceMachineRef = useRef(ensureSpaceMachine);
  const conversationRuntimeIdRef = useRef(conversationRuntimeId);
  const attachOnlyRef = useRef(attachOnly);
  const openedByPersonRef = useRef(openedByPerson);
  // Every connection attempt has its own number (`connectAttempt`). The
  // attempt the person's own action asked for (Retry, Try again, Clear data, a
  // press on a card) may start the space's machine even when the open itself
  // was automatic (`attachOnly`) or restored; that press counts for its own
  // attempt only, never for a later automatic reconnect. An attempt Studio
  // asked for by itself (`autoAttachToken`) never starts the machine. Both are
  // forgotten when the browser closes or its scope changes.
  const connectAttemptCounterRef = useRef(0);
  const pressedAttemptRef = useRef<number | null>(null);
  const studioAttemptRef = useRef<number | null>(null);
  ensureSpaceMachineRef.current = ensureSpaceMachine;
  conversationRuntimeIdRef.current = conversationRuntimeId;
  attachOnlyRef.current = attachOnly;
  openedByPersonRef.current = openedByPerson;
  preferRuntimeIdRef.current = preferRuntimeId;
  stageInputEnabledRef.current = stageInputEnabled;
  webRtcConnectionRef.current = webRtcConnection;
  browserOriginConnectionRef.current = browserOriginConnection;
  const [viewerOverride, setViewerOverride] =
    useState<SupportedSharedBrowserViewerKind | null>(null);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const startAttempt = useCallback((by: "press" | "studio" | null = null) => {
    connectAttemptCounterRef.current += 1;
    const attempt = connectAttemptCounterRef.current;
    if (by === "press") pressedAttemptRef.current = attempt;
    if (by === "studio") studioAttemptRef.current = attempt;
    setMachineStartSlow(false);
    setBrowserRestarting(false);
    setConnectAttempt(attempt);
  }, []);
  const cancelReconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
  }, []);
  const transportReady = useCallback(() => {
    cancelReconnect();
    autoRetryCountRef.current = 0;
    automaticReconnectRef.current = false;
    setFailure(null);
    setMachineStartSlow(false);
  }, [cancelReconnect]);
  // Explicit attempts get a fresh budget. A brief successful connection
  // between automatic retries still counts toward the rolling limit.
  const resetRetryBudget = useCallback(() => {
    cancelReconnect();
    autoRetryCountRef.current = 0;
    reconnectTimesRef.current = [];
    automaticReconnectRef.current = false;
    fatalViewerErrorsRef.current = { count: 0, lastAtMs: 0 };
  }, [cancelReconnect]);
  const dropViewer = useCallback(() => {
    setResolvedViewerUrl(null);
    setBrowserInputWsUrl(null);
    setWebRtcConnection(null);
    webRtcConnectionRef.current = null;
    webRtcProjectIdRef.current = null;
  }, []);
  // Forgets the connection this view had, and with it everything that used
  // it: the picture and input sockets, the collaboration socket, the approval
  // poll and the grant refresh. Every exit that ends in an error, a restart or
  // a deadline goes through it, so nothing keeps calling an origin the
  // runtime no longer has.
  const dropConnection = useCallback(() => {
    browserOriginConnectionRef.current = null;
    setBrowserOriginConnection(null);
    setCollaborationWsUrl(null);
    setCollaborationConnectionKey(null);
    dropViewer();
  }, [dropViewer]);
  // Ends the attempt with an error: a reconnect on its way and the attempt
  // itself stop (a late answer does not bring the wait back), and the
  // connection is dropped.
  const fail = useCallback((kind: HostedBrowserErrorKind, reason: string) => {
    cancelReconnect();
    browserConnectionGenerationRef.current += 1;
    connectAttemptAbortRef.current?.abort();
    connectAttemptAbortRef.current = null;
    dropConnection();
    setStatus("error");
    setFailure({ kind, reason });
    setMachineStartSlow(false);
    setBrowserRestarting(false);
    runtimeDebugLog("browser-session:failed", { kind, reason });
  }, [cancelReconnect, dropConnection]);
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
  const [capturedFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);
  const capturedFrameScopeRef = useRef<string | null>(null);
  const paintedFrameScopeRef = useRef<string | null>(null);
  const paintedFrameSurfaceRef = useRef<HTMLCanvasElement | HTMLVideoElement | null>(null);
  const framePaintEpochRef = useRef(0);
  const clearRetainedBrowserFrame = useCallback(() => {
    framePaintEpochRef.current += 1;
    capturedFrameScopeRef.current = null;
    paintedFrameScopeRef.current = null;
    paintedFrameSurfaceRef.current = null;
    setFrozenFrameUrl(null);
  }, []);
  const [fullscreen, setFullscreen] = useState(false);
  const [smallViewport, setSmallViewport] = useState<boolean>(() =>
    isSmallBrowserViewport(),
  );
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window === "undefined" ? 900 : window.innerHeight,
  );
  const [desktopDockedCard, setDesktopDockedCard] = useState(false);
  const viewportMode = useMemo<BrowserViewportMode>(
    () => resolveBrowserViewportMode({ fullscreen, smallViewport }),
    [fullscreen, smallViewport],
  );
  const dockedLayout = useMemo(
    () => resolveDockedBrowserLayoutMetrics(viewportHeight),
    [viewportHeight],
  );
  const [runtimeLimitActionBusy, setRuntimeLimitActionBusy] = useState(false);
  const [forcedRuntimeId, setForcedRuntimeId] = useState<string | null>(null);
  const selectionScope = `${currentUserId ?? ""}:${projectId ?? ""}:${resumeRuntimeId ?? ""}`;
  const selectionScopeRef = useRef(selectionScope);
  selectionScopeRef.current = selectionScope;
  const pinnedSessionRef = useRef<{ scope: string; runtimeId: string } | null>(null);
  const [runtimeChoice, setRuntimeChoice] = useState<{ scope: string; runtimeId: string } | null>(null);
  const [sessionIdentity, setSessionIdentity] = useState<{ scope: string; runtimeId: string } | null>(null);
  const [sessionChooserOpen, setSessionChooserOpen] = useState(false);
  // Set while the open session is Instafy's browser on the space's own
  // machine ("attach mode"): no new sessions, no runtime-limit takeover, and
  // Clear data restarts that same machine.
  const [hostAttach, setHostAttach] = useState<{ scope: string; runtimeId: string } | null>(null);
  const attachMode = hostAttach?.scope === selectionScope;
  const sessionControlsVisible = isOpen && transportActive;
  const sessionControlsVisibleRef = useRef(sessionControlsVisible);
  sessionControlsVisibleRef.current = sessionControlsVisible;
  useLayoutEffect(() => {
    // The browser stays mounted while Chat or another resource is selected.
    // Its portalled menu must not outlive the visible toolbar that anchors it.
    if (!sessionControlsVisible) setSessionChooserOpen(false);
  }, [sessionControlsVisible]);
  const [sessionChoices, setSessionChoices] = useState<{
    scope: string; candidates: BrowserRuntimeCandidate[]; loading: boolean; error: string | null;
  }>({ scope: selectionScope, candidates: [], loading: false, error: null });
  useLayoutEffect(() => {
    // A previous account/project/link cannot carry its explicit creation or
    // selection request into the new authenticated surface.
    setForcedRuntimeId(null);
    setRuntimeChoice(null);
    setSessionIdentity(null);
    setSessionChooserOpen(false);
    setHostAttach(null);
    pinnedSessionRef.current = null;
    pressedAttemptRef.current = null;
    studioAttemptRef.current = null;
    connectedHostRef.current = null;
  }, [selectionScope]);
  const chosenRuntimeId = runtimeChoice?.scope === selectionScope ? runtimeChoice.runtimeId : null;
  const selectedSessionRuntimeId = sessionIdentity?.scope === selectionScope ? sessionIdentity.runtimeId : null;
  const frameRuntimeId = browserOriginConnection?.runtimeId ?? selectedSessionRuntimeId;
  const frameOriginRef = useRef<{ runtimeId: string; originId: string } | null>(null);
  if (browserOriginConnection) frameOriginRef.current = {
    runtimeId: browserOriginConnection.runtimeId,
    originId: browserOriginConnection.originId,
  };
  const frameOriginId = frameOriginRef.current?.runtimeId === frameRuntimeId ? frameOriginRef.current.originId : null;
  const frameScope = JSON.stringify([currentUserId, projectId, browserSessionId,
    resumeRuntimeId, preferRuntimeId, forcedRuntimeId,
    frameRuntimeId, frameOriginId, sharedBrowserPageId]);
  const frameScopeRef = useRef(frameScope);
  frameScopeRef.current = frameScope;
  // A still is shown only for the chat and the address it was taken on, so
  // a page an earlier chat or step left never shows under another one. The
  // surface that painted stays a source for a new still: a screencast keeps
  // its connection while its tab moves on.
  const stillScope = JSON.stringify([frameScope, conversationId, sharedBrowserPageUrl]);
  const stillScopeRef = useRef(stillScope);
  stillScopeRef.current = stillScope;
  const retainFrameRef = useRef(isOpen);
  retainFrameRef.current = isOpen && !browserDataClearInFlight;
  const frozenFrameUrl = isOpen && capturedFrameScopeRef.current === stillScope ? capturedFrameUrl : null;
  useEffect(clearRetainedBrowserFrame, [clearRetainedBrowserFrame, frameScope, isOpen]);
  useEffect(() => {
    if (capturedFrameScopeRef.current !== null && capturedFrameScopeRef.current !== stillScope) {
      capturedFrameScopeRef.current = null;
      setFrozenFrameUrl(null);
    }
  }, [stillScope]);

  // The conversation's own approval lane, keyed on its running job's machine
  // and page, stands in for this view's own poll when it is for this view's
  // machine: the sheet then keeps working while this view reconnects or
  // failed, and it shares its state with the chat card, so one answer
  // settles both.
  const viewRuntimeId = (browserOriginConnection?.runtimeId ?? selectedSessionRuntimeId)?.toLowerCase() ?? null;
  const runApprovalApplies = Boolean(runApproval) && (!viewRuntimeId || viewRuntimeId === runApproval?.runtimeId);
  // A chat's view shows and answers only its own chat's prompts, those of a
  // step on one of the chat's tabs, as the chat's own row keeps only its
  // run's. The origin gives a prompt to the person who started the run in
  // any of their chats, so another chat's prompt (its address, its fields,
  // Deny and Allow) would show here, light this chat's Approve, and an
  // answer here would settle that chat's step. A view that is not a chat's
  // own keeps the prompt of the tab it shows.
  const promptOnChatTab = useCallback(
    (request: RuntimeSharedBrowserApprovalRequest) => chatPageIds === null || chatPageIds.includes(request.browserPageId),
    [chatPageIds],
  );
  const ownSharedBrowserApproval = useSharedBrowserApproval({
    // The signed origin marker/request remains authoritative even if the user
    // switches views or hides the Shared transport, so a writable mounted
    // view keeps polling. It reads the prompt of the tab in front, so only
    // while its stage shows a tab of its chat: never during another chat's
    // turn, nor while another chat's page is in front.
    active: isOpen && canControlBrowser && !browserDataClearInFlight && !runApprovalApplies && stageShowsPage,
    // Prompts are raised only inside a run; with none, a slow safety read.
    runActive: spaceBusy || effectiveAgentControlOwner !== null,
    projectId: browserOriginConnection?.projectId ?? projectId,
    browserSessionId,
    runtimeId: browserOriginConnection?.runtimeId ?? null,
    browserPageId: sharedBrowserPageId,
    originEndpoint: browserOriginConnection?.endpoint ?? null,
    originAccessToken: browserOriginConnection?.accessToken ?? null,
    acceptsRequest: promptOnChatTab,
  });
  const sharedBrowserApproval =
    runApprovalApplies && runApproval && canControlBrowser && !browserDataClearInFlight
      ? runApproval.approval
      : ownSharedBrowserApproval;
  const sharedBrowserApprovalRequest = sharedBrowserApproval.pending?.request ?? null;
  useEffect(() => {
    onApprovalPendingChange?.(Boolean(sharedBrowserApproval.pending));
  }, [onApprovalPendingChange, sharedBrowserApproval.pending]);
  useEffect(
    () => () => {
      onApprovalPendingChange?.(false);
    },
    [onApprovalPendingChange],
  );
  const sessionResumeUrl = useMemo(() => projectId && selectedSessionRuntimeId
    ? buildSharedBrowserResumeUrl(resolvePublicAppUrl("/studio"), { projectId, runtimeId: selectedSessionRuntimeId })
    : null, [projectId, selectedSessionRuntimeId]);
  const refreshSessionChoices = useCallback(async () => {
    if (!projectId) return;
    const scope = selectionScope;
    setSessionChoices((current) => ({ scope, candidates: current.scope === scope ? current.candidates : [], loading: true, error: null }));
    try {
      const snapshot = await controllerClient.runtimes.fetchStatus({ projectId });
      if (selectionScopeRef.current !== scope) return;
      if (!snapshot || !Array.isArray(snapshot.runtimes)) throw new Error("Session discovery is unavailable.");
      setSessionChoices({ scope, candidates: listBrowserRuntimeCandidates(snapshot.runtimes), loading: false, error: null });
    } catch {
      if (selectionScopeRef.current === scope) {
        setSessionChoices({ scope, candidates: [], loading: false, error: "Could not load Shared sessions. Try refreshing." });
      }
    }
  }, [projectId, selectionScope]);
  const chooseSession = useCallback((runtimeId: string) => {
    // Only a currently discovered project session can be selected here. The
    // controller independently reauthorizes the exact runtime at connection.
    if (sessionChoices.scope !== selectionScope || !sessionChoices.candidates.some((item) => item.runtimeId === runtimeId)) return;
    onSameSpaceLimit?.("cancel");
    setRuntimeChoice({ scope: selectionScope, runtimeId });
    pinnedSessionRef.current = { scope: selectionScope, runtimeId };
    setSessionIdentity({ scope: selectionScope, runtimeId });
    setForcedRuntimeId(null);
    setSessionChooserOpen(false);
    startAttempt();
  }, [onSameSpaceLimit, selectionScope, sessionChoices, startAttempt]);
  const startNewSession = useCallback(() => {
    if (attachMode || !canControlBrowser || !projectId || !window.confirm("Start a separate Shared Browser session? This does not close another running session. Saved logins are restored only when this space has persistence enabled.")) return;
    onSameSpaceLimit?.("cancel");
    setSessionChooserOpen(false);
    setSessionChoices({ scope: selectionScope, candidates: [], loading: false, error: null });
    setForcedRuntimeId(generateUUID());
    startAttempt();
  }, [attachMode, canControlBrowser, onSameSpaceLimit, projectId, selectionScope, startAttempt]);
  // The runtime serves RFB's view-only lane: a person who does not drive
  // still watches the page over RFB, with their input dropped by the origin.
  const rfbViewOnlyAvailable = sharedBrowserRfbCapabilities?.viewOnly === true;
  const permittedSharedBrowserViewerKinds = useMemo(
    () =>
      humanOwnsBrowserControl || rfbViewOnlyAvailable
        ? sharedBrowserAvailableViewerKinds
        : sharedBrowserAvailableViewerKinds.filter((kind) => kind !== "rfb"),
    [humanOwnsBrowserControl, rfbViewOnlyAvailable, sharedBrowserAvailableViewerKinds],
  );
  const requestedSharedBrowserViewerKind = viewerOverride ?? sharedBrowserViewerKind;
  const participantViewerKind = resolveSharedBrowserViewerForParticipant({
    requested: requestedSharedBrowserViewerKind,
    available: sharedBrowserAvailableViewerKinds,
    // Hiding the surface disables input; it does not change who owns the page.
    humanOwnsControl: humanOwnsBrowserControl,
    rfbViewOnly: rfbViewOnlyAvailable,
  });
  // The collaboration roster intentionally disconnects while hidden. Its idle
  // state must not select another renderer behind the retained view. Input and
  // RFB admission still use fresh ownership and visibility above.
  const retainedViewerRef = useRef({ scope: frameScope, kind: participantViewerKind });
  if (transportActive || retainedViewerRef.current.scope !== frameScope) {
    retainedViewerRef.current = { scope: frameScope, kind: participantViewerKind };
  }
  const activeSharedBrowserViewerKind = transportActive ? participantViewerKind : retainedViewerRef.current.kind;
  // RFB for a person who does not drive (Octo, or another person, does): the
  // view-only lane, which follows the tab Octo works in. Like the driver's
  // lane, it is open only while the view is shown.
  const rfbViewOnlyLane = transportActive &&
    activeSharedBrowserViewerKind === "rfb" && rfbViewOnlyAvailable && !humanInputEnabled;
  const rfbViewOnlyLaneRef = useRef(rfbViewOnlyLane);
  rfbViewOnlyLaneRef.current = rfbViewOnlyLane;
  // RFB and WebRTC send the browser's whole screen, whatever tab is in front,
  // with no page of their own, so someone else in control (another person,
  // or this person's other window) can bring another tab forward before the
  // tab list is read again. Their view says which tab it shows: while that
  // is none of the chat's tabs, or it names none, the stage draws no
  // picture, and none is kept as the chat's.
  const collaborationOwner = collaboration.client.connectionStatus === "connected"
    ? collaboration.client.state?.controlOwner ?? null
    : null;
  const remoteHumanPageId = collaborationOwner?.kind === "human" && collaboration.client.participantId &&
    collaborationOwner.participantId !== collaboration.client.participantId
    ? collaboration.client.state?.participants.find((participant) => participant.id === collaborationOwner.participantId)?.pageId ?? null
    : undefined;
  const screenShowsAnotherTab = (activeSharedBrowserViewerKind === "rfb" || activeSharedBrowserViewerKind === "webrtc") &&
    sharedBrowserViewportOnly &&
    chatPageIds !== null && remoteHumanPageId !== undefined &&
    (remoteHumanPageId === null || !chatPageIds.includes(remoteHumanPageId));
  const screenShowsAnotherTabRef = useRef(screenShowsAnotherTab);
  screenShowsAnotherTabRef.current = screenShowsAnotherTab;
  // The view asks for a picture only while its stage draws the chat's page.
  // Otherwise (another chat's turn, a tab that is none of the chat's in
  // front, or with RFB or WebRTC someone else in control showing another
  // tab) no viewer is connected, so no frame of another chat's page reaches
  // this view, not even under a hidden surface. No still is taken then
  // either: a whole-screen picture may already show that other tab.
  const stageDrawsChatPage = stageShowsPage && !screenShowsAnotherTab;
  const stageDrawsChatPageRef = useRef(stageDrawsChatPage);
  stageDrawsChatPageRef.current = stageDrawsChatPage;
  const sharedBrowserConnectionPageId =
    activeSharedBrowserViewerKind === "rfb" ? null : sharedBrowserPageId;
  // URL resolution follows renderer selection in an effect. Never mount the
  // newly selected protocol with the previous renderer's URL in between, nor
  // one RFB lane with the other's: control changing hands switches the lane.
  const resolvedSharedBrowserViewerKind = resolvedViewerUrl?.kind === activeSharedBrowserViewerKind &&
    (activeSharedBrowserViewerKind !== "rfb" || resolvedViewerUrl.viewOnly === rfbViewOnlyLane)
    ? activeSharedBrowserViewerKind : null;
  // The viewer this render mounts (its kind and URL), or null when none is.
  const mountedViewerTargetRef = useRef<string | null>(null);
  mountedViewerTargetRef.current =
    resolvedSharedBrowserViewerKind && wsUrl ? `${resolvedSharedBrowserViewerKind}\n${wsUrl}` : null;
  const webRtcIceServers =
    sharedBrowserWebRtcCapabilities?.iceServers ?? EMPTY_WEBRTC_ICE_SERVERS;
  const webRtcRelayOnly = sharedBrowserWebRtcCapabilities?.relayOnly ?? false;
  const limitDetails = useMemo(
    () => parseHostedRuntimeLimitError(error, runtimeLimitDetails),
    [error, runtimeLimitDetails],
  );
  // Instafy's browser on the space's own machine never takes over another
  // machine's slot, so attach mode has no limit takeover.
  const limitReached = !attachMode && limitDetails.limitReached;
  // The blocker is a hosted machine. It is quoted by a name of its own; with
  // only the generic one (the stored "Hosted Runtime", or no name) it is "a
  // hosted machine".
  const blockerMachineName = hostedMachineOwnName(limitDetails.blockerRuntimeLabel);
  const blockerMachineCopy = blockerMachineName ? `“${blockerMachineName}”` : "A hosted machine";
  const blockerProjectLabel = limitDetails.blockerProjectLabel?.trim() || null;
  const blockerProjectCopy = blockerProjectLabel
    ? `${blockerMachineCopy} is running in “${blockerProjectLabel}”.`
    : limitDetails.blockerProjectId
      ? `${blockerMachineCopy} is running in ${limitDetails.blockerProjectId === projectId ? "this" : "another"} space.`
      : null;
  const runtimeSlotSummary =
    typeof limitDetails.activeCount === "number" &&
    typeof limitDetails.maxActiveCount === "number"
      ? limitDetails.maxActiveCount === 1
        ? "This team's hosted machine is already in use."
        : `All ${limitDetails.maxActiveCount} hosted machines for this team are in use.`
      : "All hosted machines for this team are in use.";
  const hasTakeoverBlocker = canControlBrowser && !attachMode && Boolean(limitDetails.blockerRuntimeId);
  const setContainerElement = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    setContainerNode((current) => (current === node ? current : node));
  }, []);
  const dispatchMobileBrowserInput = useCallback(
    (message: RemoteBrowserVirtualInputMessage) => {
      const surface = containerRef.current?.querySelector<HTMLElement>(
        '[data-active="true"][data-input-enabled="true"]',
      );
      if (surface) {
        dispatchRemoteBrowserVirtualInput(surface, message);
      }
    },
    [],
  );

  const modalClassName = useMemo(
    () =>
      [
        "max-w-[calc(100vw-2rem)]",
        "h-[calc(100vh-2rem)]",
        "lg:max-w-[min(96vw,78rem)]",
        "lg:h-[min(92vh,54rem)]",
        "overflow-hidden",
      ].join(" "),
    [],
  );
  const fullscreenOverlayClassName = useMemo(
    () => "!items-stretch !justify-stretch !bg-transparent !p-0 !backdrop-blur-none",
    [],
  );
  const fullscreenModalClassName = useMemo(
    () =>
      "!h-full !w-screen !max-w-none !rounded-none !border-0 !shadow-none !overflow-hidden",
    [],
  );
  const fullscreenDialogClassName = useMemo(
    // The overlay is edge-to-edge, but controls must clear native window
    // chrome and mobile cutouts. Keep the insets inside the painted modal.
    () => "!m-0 !h-full !w-full !border-0 !outline-none pt-[var(--instafy-safe-area-inset-top)] pb-[var(--instafy-safe-area-inset-bottom)] pl-[var(--instafy-safe-area-inset-left)] pr-[var(--instafy-safe-area-inset-right)]",
    [],
  );
  const forceViewportFullscreenDocked = shouldForceDockedBrowserFullscreen({
    fillContainer,
    presentation,
    isOpen,
    smallViewport,
    viewportHeight,
  });
  const renderFullscreen = shouldRenderBrowserSessionFullscreen({
    forceViewportFullscreen: forceViewportFullscreenDocked,
    fullscreen,
    transportActive,
  });
  const expandedViewportStyle = useExpandedBrowserViewport(isOpen && renderFullscreen);
  // While the view's address bar waits for the browser's controls, the bar
  // standing in its place keeps toasts below it, at its height: a toast on
  // screen sits clear of it from the view's first frame and stays put when
  // the address bar comes (before, it drew over this bar, then moved down).
  const startingBarToastClearance = useToastClearanceRef<HTMLDivElement>(fillContainer);
  const isInlineDocked = presentation === "docked" && !renderFullscreen;
  const shouldViewportCollapseDocked =
    isInlineDocked && !fillContainer && (viewportHeight < 760 || smallViewport);
  const shouldUseDesktopDockedCard =
    isInlineDocked && !shouldViewportCollapseDocked && desktopDockedCard;
  const connectedScopeKey = projectId?.trim() || null;
  const hasConnectedHint =
    hasConnectedOnce ||
    (connectedScopeKey ? connectedBrowserSessionScopes.has(connectedScopeKey) : false);
  const displayStatus = !error && status === "connecting" && hasConnectedHint ? "connected" : status;
  // The one state on screen: one sentence, one button, one pill.
  const viewState = hostedBrowserViewState({
    status: displayStatus,
    failure,
    hasConnection: browserOriginConnection !== null,
    machineStartSlow,
    browserRestarting,
  });
  const viewLive = viewState.kind === "live";
  const viewKindRef = useRef(viewState.kind);
  viewKindRef.current = viewState.kind;
  // Back in a chat whose browser this page showed before, restored rather
  // than opened by a press, with no turn of the chat on its way: the view
  // finds that browser again in a moment. For that moment it says nothing,
  // neither "Opening Instafy's browser…" nor "Starting…", as nothing is
  // starting; only when finding it takes longer does it say it is opening,
  // as a picture on its way does (RECONNECTING_GRACE_MS).
  const reattaching = isOpen && !openedByPerson && hasConnectedHint && agentArrival === null &&
    failure === null && viewState.kind === "opening" && !machineStartSlow && !browserRestarting;
  const reattachTakesLong = useSustainedFlag(reattaching, RECONNECTING_GRACE_MS);
  const quietReattach = reattaching && !reattachTakesLong;
  const shouldCollapseDocked =
    displayStatus !== "selecting" &&
    (shouldUseDesktopDockedCard || (shouldViewportCollapseDocked && displayStatus !== "connected"));
  // Tail the agent's browser actions while the live view is shown, so we can draw
  // the AI cursor and caption what it's doing. Gated to match where the overlay
  // renders (connected and not collapsed) so a hidden/collapsed session doesn't
  // keep polling. Uses the same runtime the VNC stream resolved to.
  const { actions: browserActions, latestClick: browserLatestClick, logSeq: browserLogSeq } = useBrowserSessionActions({
    enabled:
      isOpen &&
      !browserDataClearInFlight &&
      displayStatus === "connected" &&
      !shouldCollapseDocked,
    browserSessionId,
    projectId,
    preferRuntimeId: forcedRuntimeId ?? preferRuntimeId,
    pageId: sharedBrowserPageId,
    transportActive,
    // Only the agent writes the log: tail it every second only while it may.
    agentActive: spaceBusy || effectiveAgentControlOwner !== null,
  });
  // The caption of Octo's latest step shows only while Octo holds the
  // browser, and only for steps of this hold: never a step an earlier turn
  // left in the log, and never once the turn has ended. The floor is the
  // newest step in the log before the hold, or, when this view first reads
  // the log during the hold (it opened then), the newest step it found.
  const agentActionFloorRef = useRef<number | null>(null);
  if (!effectiveAgentControlOwner || agentActionFloorRef.current === null) {
    agentActionFloorRef.current = browserLogSeq ?? null;
  }
  const agentActionFloor = agentActionFloorRef.current;
  // The ticker keys on its latest action, which filtering keeps as the same
  // object, so a re-render does not re-arm it.
  const agentTurnActions = effectiveAgentControlOwner && agentActionFloor !== null
    ? browserActions.filter((action) => action.seq > agentActionFloor)
    : [];
  const sharedBrowserPageOrigin =
    browserPageOrigin(sharedBrowserChrome?.pages.find((page) => page.id === sharedBrowserPageId)?.url);
  const sharedHumanInputRequest = selectSharedBrowserHumanInput(
    browserActions, currentUserId, sharedBrowserPageId, sharedBrowserPageOrigin, humanInputRunIds,
  );
  const browserHumanInputIdentity =
    `${humanInputIdentityKey ?? ""}:${browserSessionId}:${forcedRuntimeId ?? preferRuntimeId}:${sharedBrowserPageId}`;
  // The pause this view last showed on this page. A pause outlasts its
  // request, as its row does: the sign-in goes to another site, the request
  // runs out, and a view behind Chat reads no log.
  const shownPauseRef = useRef<{ identity: string; request: NonNullable<typeof sharedHumanInputRequest> } | null>(null);
  if (sharedHumanInputRequest) {
    shownPauseRef.current = { identity: browserHumanInputIdentity, request: sharedHumanInputRequest };
  }
  const shownPause = shownPauseRef.current?.identity === browserHumanInputIdentity ? shownPauseRef.current.request : null;
  // A Stop ended the turn that paused: its pause ends with it, here and on
  // the page, and the chat's Continue under the stopped turn is the way on.
  const stoppedPause = sharedBrowserHumanInputStopped(shownPause, humanInputStoppedRunIds) ? shownPause : null;
  useEndStoppedBrowserPause({
    // The outlines are on the pause's own site: a page that has gone on to
    // another has none, and is sent nothing.
    request: stoppedPause?.origin === sharedBrowserPageOrigin ? stoppedPause : null,
    projectId,
    browserSessionId,
    preferRuntimeId: forcedRuntimeId ?? preferRuntimeId,
  });
  const browserHumanInputOptions = {
    identityKey: browserHumanInputIdentity,
    request: sharedHumanInputRequest,
    stoppedHandoffId: stoppedPause?.handoffId ?? null,
    canTakeOver: transportActive && canControlBrowser && Boolean(effectiveAgentControlOwner && onTakeOverAgent),
    humanControlConfirmed: humanInputEnabled,
    canContinue: transportActive && Boolean(onContinueAfterHumanInput),
    // Nobody holds the browser (after Release, say): Let Octo continue takes
    // control first, with Take control's call.
    takeControl: transportActive && canControlBrowser && effectiveAgentControlOwner === null &&
      collaboration.client.state !== null && collaboration.client.state.controlOwner === null &&
      collaborationSelfParticipant(collaboration.client)?.canControl === true
      ? () => collaboration.takeControl()
      : null,
    onTakeOver: async () => onTakeOverAgent
      ? onTakeOverAgent({ agentHoldsBrowser: effectiveAgentControlOwner !== null })
      : false,
    onContinue: async (message: string) => onContinueAfterHumanInput ? onContinueAfterHumanInput(message) : false,
  };
  const browserHumanInputState = useBrowserHumanInput(browserHumanInputOptions);
  // A pause that asked this person for something (a sign-in, a code, a cookie
  // notice): a take-over they chose asks them for nothing. It outlasts its
  // request, as its row does (a sign-in may go to another site, and the
  // request runs out), and is over once the row is, or once Octo drives
  // again because they wrote to it instead.
  const pauseAskedRef = useRef<string | null>(null);
  if (browserHumanInputState.request) {
    pauseAskedRef.current = browserHumanInputOptions.identityKey;
  } else if (!browserHumanInputState.active || effectiveAgentControlOwner !== null) {
    pauseAskedRef.current = null;
  }
  const pauseAsked = pauseAskedRef.current === browserHumanInputOptions.identityKey;
  // A sign-in in this browser stays in the space's one browser profile.
  const signInNote = sharedBrowserSignInNote(spaceHasTeammates);
  // The pages the agent is reading while it holds this browser: its own tabs
  // and the tab its run is bound to. Take over there is the same action as
  // the toolbar's, and the origin's runtime-wide agent marker it ends covers
  // every tab.
  const agentReadingPages = resolveAgentReadingPages({
    pages: sharedBrowserChrome?.pages ?? [],
    agentControlActive: effectiveAgentControlOwner !== null,
    agentPageIds: sharedBrowserChrome?.agentPageIds,
  });
  const collapsedCardMode = shouldCollapseDocked
    ? error
      ? limitReached
        ? "limit"
        : "error"
      : viewLive
        ? "connected"
      : "connecting"
    : null;
  const compactRecovery = collapsedCardMode === "error" || collapsedCardMode === "limit";
  const renderCollapsedConnectedIntoShelf =
    shouldUseDesktopDockedCard &&
    collapsedCardMode === "connected" &&
    hideCollapsedConnectedCard;
  const dockedStageHeight =
    shouldCollapseDocked
      ? collapsedCardMode === "connected"
        ? smallViewport
          ? 80
          : 86
        : collapsedCardMode === "connecting"
          ? smallViewport
            ? 92
            : 96
          : smallViewport
            ? 148
            : 156
      : dockedLayout.height;
  const dockedStageIdealWidth = shouldCollapseDocked
    ? null
    : Math.round(dockedStageHeight * DOCKED_BROWSER_ASPECT_RATIO);
  const dockedStageMaxWidth = shouldCollapseDocked
    ? Math.min(
        dockedLayout.maxWidth,
        Math.max(260, viewportWidth - (smallViewport ? 32 : 64)),
        collapsedCardMode === "connected"
          ? smallViewport
            ? 320
            : 420
          : collapsedCardMode === "connecting"
            ? smallViewport
              ? 340
              : 460
            : smallViewport
              ? 360
              : 560,
      )
    : Math.min(dockedLayout.maxWidth, dockedStageIdealWidth ?? dockedLayout.maxWidth);
  const expandDockedViewer = useCallback(() => {
    setDesktopDockedCard(false);
  }, []);
  const minimizeBrowserSessionToShelf = useCallback(() => {
    if (typeof window === "undefined") {
      onOpenChange(false);
      return;
    }
    window.requestAnimationFrame(() => {
      onOpenChange(false);
    });
  }, [onOpenChange]);
  const toggleFullscreen = useCallback(() => {
    if (forceViewportFullscreenDocked) {
      return;
    }
    setFullscreen((value) => !value);
  }, [forceViewportFullscreenDocked]);
  const freezeCurrentBrowserFrame = useCallback(() => {
    const frameScope = frameScopeRef.current;
    // Never while the stage draws none of the chat's page: when a viewer
    // closes because someone else in control brought another tab forward,
    // its last whole-screen picture may already be that tab.
    if (!retainFrameRef.current || !stageDrawsChatPageRef.current ||
        paintedFrameScopeRef.current !== frameScope || browserDataClearInFlightRef.current) return;
    // A fallback can mount a new blank surface for the same page. Only the
    // exact renderer that supplied pixels may replace the retained picture.
    const surface = paintedFrameSurfaceRef.current;
    if (!surface || !containerRef.current?.contains(surface)) {
      return;
    }
    const sourceWidth =
      surface instanceof HTMLCanvasElement ? surface.width : surface.videoWidth;
    const sourceHeight =
      surface instanceof HTMLCanvasElement ? surface.height : surface.videoHeight;
    if (!sourceWidth || !sourceHeight) {
      return;
    }
    const width = Math.min(sourceWidth, 1280);
    const height = Math.max(1, Math.round((width / sourceWidth) * sourceHeight));
    const snapshot = document.createElement("canvas");
    snapshot.width = width;
    snapshot.height = height;
    const context = snapshot.getContext("2d", { alpha: false });
    if (!context) {
      return;
    }
    try {
      context.drawImage(surface, 0, 0, width, height);
      const url = snapshot.toDataURL("image/jpeg", 0.78);
      capturedFrameScopeRef.current = stillScopeRef.current;
      setFrozenFrameUrl(url);
    } catch {
      // A frozen frame is a visual optimization; transport fallback still works
      // when a platform refuses to snapshot its current video surface.
    }
  }, []);

  const retryConnection = useCallback(() => {
    // Only the person's own actions call this (Open browser, Try again, Clear
    // data); automatic reconnects schedule their own attempt.
    resetRetryBudget();
    setRuntimeLimitActionBusy(false);
    setStatus("connecting");
    setFailure(null);
    setRuntimeLimitDetails(null);
    setHasConnectedOnce(false);
    if (connectedScopeKey) {
      connectedBrowserSessionScopes.delete(connectedScopeKey);
    }
    setResolvedViewerUrl(null);
    setBrowserInputWsUrl(null);
    setWebRtcConnection(null);
    setViewerOverride(null);
    startAttempt("press");
    runtimeDebugLog("browser-session:retry", {
      projectId,
      preferRuntimeId,
      forcedRuntimeId,
    });
  }, [connectedScopeKey, forcedRuntimeId, preferRuntimeId, projectId, resetRetryBudget, startAttempt]);
  const scheduleReconnectAttempt = useCallback(
    (reason: "disconnect" | "connect_failure", debugWsUrl: string): boolean => {
      if (browserDataClearInFlightRef.current) {
        runtimeDebugLog("browser-session:reset-suppressed-reconnect", {
          reason,
          projectId,
        });
        return true;
      }
      // A reconnect is already on its way: a second report of the same
      // failure (an error, then the socket closing) does not count twice.
      if (reconnectTimerRef.current !== null) {
        return true;
      }
      const nowMs = Date.now();
      const recentReconnects = reconnectTimesRef.current.filter(
        (atMs) => nowMs - atMs < FATAL_VIEWER_ERROR_WINDOW_MS,
      );
      if (
        autoRetryCountRef.current < MAX_AUTO_CONNECT_RETRIES &&
        recentReconnects.length < MAX_AUTO_CONNECT_RETRIES
      ) {
        reconnectTimesRef.current = [...recentReconnects, nowMs];
        automaticReconnectRef.current = true;
        freezeCurrentBrowserFrame();
        autoRetryCountRef.current += 1;
        const retryCount = autoRetryCountRef.current;
        const delayMs = Math.min(AUTO_CONNECT_RETRY_BASE_DELAY_MS * retryCount, 5000);
        setStatus("connecting");
        setFailure(null);
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          startAttempt();
        }, delayMs);
        runtimeDebugLog("browser-session:retry-scheduled", {
          ...browserSessionWsDebugFields(debugWsUrl),
          reason,
          retryCount,
          delayMs,
          forcedRuntimeId,
          viewer: activeSharedBrowserViewerKind,
        });
        return true;
      }
      // A failed reconnect must never silently become a different browser.
      // Starting a replacement is an explicit action in Sessions & resume.
      return false;
    },
    [
      activeSharedBrowserViewerKind,
      forcedRuntimeId,
      freezeCurrentBrowserFrame,
      projectId,
      startAttempt,
    ],
  );
  const fallBackFromViewer = useCallback(
    (reason: string): boolean => {
      if (browserDataClearInFlightRef.current) {
        runtimeDebugLog("browser-session:reset-suppressed-fallback", {
          reason,
          projectId,
        });
        return true;
      }
      if (!activeSharedBrowserViewerKind) {
        return false;
      }
      const nextViewer = resolveSharedBrowserFallbackViewerKind(
        activeSharedBrowserViewerKind,
        permittedSharedBrowserViewerKinds,
      );
      if (!nextViewer) {
        return false;
      }
      freezeCurrentBrowserFrame();
      cancelReconnect();
      autoRetryCountRef.current = 0;
      setStatus("connecting");
      setFailure(null);
      dropViewer();
      setViewerOverride(nextViewer);
      runtimeDebugLog("browser-session:transport-fallback", {
        from: activeSharedBrowserViewerKind,
        to: nextViewer,
        reason,
        forcedRuntimeId,
      });
      return true;
    },
    [
      activeSharedBrowserViewerKind,
      forcedRuntimeId,
      freezeCurrentBrowserFrame,
      permittedSharedBrowserViewerKinds,
      projectId,
      cancelReconnect,
      dropViewer,
    ],
  );
  // A separate browser session claims the project's runtime while open, so
  // generic recovery stands down while its ensure, takeover or recycle runs.
  // Attach mode claims only while Clear data runs (the controller fails the
  // reset if a managed machine relaunches before its recheck): otherwise
  // generic recovery keeps the space's own machine up, and the cold path
  // relies on the generic ensure.
  const browserRuntimeClaimRef = useRef<{ projectId: string; release: () => void } | null>(null);
  const releaseBrowserRuntimeClaim = useCallback(() => {
    const claim = browserRuntimeClaimRef.current;
    browserRuntimeClaimRef.current = null;
    claim?.release();
  }, []);
  const holdBrowserRuntimeClaim = useCallback((claimProjectId: string) => {
    if (browserRuntimeClaimRef.current?.projectId === claimProjectId) return;
    browserRuntimeClaimRef.current?.release();
    browserRuntimeClaimRef.current = {
      projectId: claimProjectId,
      release: beginBrowserRuntimeClaim(claimProjectId),
    };
  }, []);
  const handleBrowserDataClearStart = useCallback(() => {
    onSameSpaceLimit?.("cancel");
    // Keep generic recovery from relaunching the space's machine between the
    // controller's stop and its recheck. The retry after the clear releases
    // it again on the attach or cold path.
    if (projectId) holdBrowserRuntimeClaim(projectId);
    setSessionChooserOpen(false);
    browserDataClearInFlightRef.current = true;
    browserConnectionGenerationRef.current += 1;
    setBrowserDataClearInFlight(true);
    // A reconnect may preserve the last frame, but an explicit privacy reset
    // must not keep showing the authenticated page whose data is being erased.
    clearRetainedBrowserFrame();
    cancelReconnect();
    autoRetryCountRef.current = 0;
    setHasConnectedOnce(false);
    if (connectedScopeKey) {
      connectedBrowserSessionScopes.delete(connectedScopeKey);
    }
    setStatus("connecting");
    setFailure(null);
    setRuntimeLimitDetails(null);
    dropConnection();
    runtimeDebugLog("browser-session:reset-start", { projectId });
  }, [cancelReconnect, clearRetainedBrowserFrame, connectedScopeKey, dropConnection, holdBrowserRuntimeClaim, onSameSpaceLimit, projectId]);
  const handleBrowserDataClearSettled = useCallback(
    (succeeded: boolean) => {
      browserDataClearInFlightRef.current = false;
      setBrowserDataClearInFlight(false);
      if (succeeded && !attachMode) {
        // Use a new ensure identity so a just-completed reset cannot reuse an
        // in-flight/coalesced ensure for the runtime that the controller stopped.
        setForcedRuntimeId(generateUUID());
      }
      // In attach mode the controller stopped this space's own machine. The
      // retry below finds the same runtime stopped and starts it again (the
      // cold path), so Studio keeps that runtime id.
      runtimeDebugLog("browser-session:reset-settled", {
        projectId,
        succeeded,
        attachMode,
      });
      // The reset endpoint may have stopped the viewer even when it returns an
      // error. Retry exactly once after either outcome to restore a useful tab.
      retryConnection();
    },
    [attachMode, projectId, retryConnection],
  );
  const closeBrowserSession = useCallback(() => {
    if (connectedScopeKey) {
      connectedBrowserSessionScopes.delete(connectedScopeKey);
    }
    onOpenChange(false);
  }, [connectedScopeKey, onOpenChange]);
  const returnToChat = useCallback(() => {
    setFullscreen(false);
    if (fillContainer && onBackToChat) {
      onBackToChat();
      return;
    }
    closeBrowserSession();
  }, [closeBrowserSession, fillContainer, onBackToChat]);
  const returnToChatLabel = fillContainer && onBackToChat
    ? "Back to chat"
    : "Hide browser session";

  // Only an explicit retry of this exact notice carries a pending walkthrough.
  // Never infer that choice from a reconnect, a label, or a late stop response.
  const limitAction = useRef<{ retry: boolean; stopping: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!isOpen || !limitReached || !canControlBrowser) return;
    const action = { retry: false, stopping: false };
    limitAction.current = action;
    setRuntimeLimitActionBusy(false);
    const sameSpace = projectId && runtimeLimitDetails?.blockerProjectId === projectId &&
      runtimeLimitDetails.blockerRuntimeId;
    if (sameSpace) onSameSpaceLimit?.("waiting");
    return () => {
      limitAction.current = null;
      if (sameSpace) onSameSpaceLimit?.(action.retry ? "retry" : "dismiss");
    };
  }, [canControlBrowser, isOpen, limitReached, onSameSpaceLimit, projectId, runtimeLimitDetails, selectionScope]);

  const retryFromNotice = useCallback(() => {
    if (limitAction.current) limitAction.current.retry = true;
    retryConnection();
  }, [retryConnection]);

  const handleRuntimeLimitTakeover = useCallback(async () => {
    const blockerRuntimeId = limitDetails.blockerRuntimeId?.trim();
    const action = limitAction.current;
    if (!blockerRuntimeId || !action || action.stopping) return;
    action.stopping = true;
    setRuntimeLimitActionBusy(true);
    try {
      const stopped = await controllerClient.runtimes.stop({
        runtimeId: blockerRuntimeId,
        reason: "browser_session_runtime_limit_takeover",
      });
      if (action !== limitAction.current) return;
      if (!stopped) throw new Error("Check your connection and sign-in.");
      retryFromNotice();
    } catch (cause) {
      if (action !== limitAction.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      fail(
        "notice",
        message
          ? `Couldn't stop the blocking machine. ${message}`
          : "Couldn't stop the blocking machine.",
      );
      setRuntimeLimitDetails(null);
      setRuntimeLimitActionBusy(false);
    }
  }, [fail, limitDetails.blockerRuntimeId, retryFromNotice]);

  useEffect(() => {
    if (!transportActive && fullscreen) {
      setFullscreen(false);
    }
  }, [fullscreen, transportActive]);

  useEffect(() => {
    setViewerOverride(null);
  }, [canControlBrowser, projectId, sharedBrowserViewerKind]);

  useEffect(() => {
    if (!isOpen || !projectId) {
      releaseBrowserRuntimeClaim();
      return;
    }
    // Claimed from open, as before; attach mode and the cold path release it
    // once the first status read shows they apply.
    holdBrowserRuntimeClaim(projectId);
    return releaseBrowserRuntimeClaim;
  }, [holdBrowserRuntimeClaim, isOpen, projectId, releaseBrowserRuntimeClaim]);

  useEffect(() => {
    if (!isOpen) {
      cancelReconnect();
      autoRetryCountRef.current = 0;
      reconnectTimesRef.current = [];
      automaticReconnectRef.current = false;
      connectedHostRef.current = null;
      setStatus("idle");
      setFailure(null);
      setMachineStartSlow(false);
      setRuntimeLimitDetails(null);
      setHasConnectedOnce(false);
      setFrozenFrameUrl(null);
      dropConnection();
      setViewerOverride(null);
      setRuntimeLimitActionBusy(false);
      setForcedRuntimeId(null);
      setHostAttach(null);
      pressedAttemptRef.current = null;
      studioAttemptRef.current = null;
      setDesktopDockedCard(false);
      setFullscreen(false);
      return;
    }

    if (browserDataClearInFlight) {
      return;
    }

    if (!projectId) {
      fail("failed", "Space is missing.");
      return;
    }
    // What started this attempt: an automatic reconnect never starts the
    // machine or its browser; an attempt Studio asked for by itself never
    // starts the machine; the person's press counts for its own attempt only.
    const automaticAttempt = automaticReconnectRef.current;
    const pressed = !automaticAttempt && pressedAttemptRef.current === connectAttempt;
    const startedByStudio = studioAttemptRef.current === connectAttempt;
    let cancelled = false;
    const connectionGeneration = browserConnectionGenerationRef.current;
    const connectionCancelled = () =>
      cancelled ||
      browserDataClearInFlightRef.current ||
      connectionGeneration !== browserConnectionGenerationRef.current;
    const startupAbortController = new AbortController();
    connectAttemptAbortRef.current = startupAbortController;
    const existingConnection = browserOriginConnectionRef.current;
    const exactRuntimeId = chosenRuntimeId ?? resumeRuntimeId ??
      (pinnedSessionRef.current?.scope === selectionScope ? pinnedSessionRef.current.runtimeId : null);
    const preservingConnection =
      existingConnection?.projectId === projectId &&
      (!exactRuntimeId || existingConnection.runtimeId === exactRuntimeId) &&
      (!forcedRuntimeId || existingConnection.runtimeId === forcedRuntimeId);
    if (!preservingConnection) {
      setStatus("connecting");
      setFailure(null);
      setRuntimeLimitDetails(null);
      dropConnection();
    }

    void (async () => {
      // When launched from the UI (or a tool call) we may not have a runtime yet.
      // Ensure a hosted runtime so we can route the browser session to it.
      const requestedPreferRuntimeId = preferRuntimeIdRef.current;
      let runtimeId: string | null = null;
      let originId: string | null = null;
      let originEndpoint: string | null = null;
      // A press's ensure, asked again once while the wait below finds the
      // machine silent past its idle time.
      let ensureAgain: (() => Promise<unknown>) | null = null;
      const statusSnapshot = await controllerClient.runtimes.fetchStatus({
        projectId,
        signal: startupAbortController.signal,
        quietOnAbort: true,
      }).catch(() => null);
      if (connectionCancelled()) {
        return;
      }
      const statusEntries = Array.isArray(statusSnapshot?.runtimes) ? statusSnapshot.runtimes : [];
      if (!statusSnapshot) {
        fail("failed", "Could not discover Shared sessions. Refresh sessions to retry.");
        setSessionChoices({ scope: selectionScope, candidates: [], loading: false, error: "Session discovery is unavailable; no new browser was started." });
        return;
      }
      const candidates = listBrowserRuntimeCandidates(statusEntries);
      setSessionChoices({ scope: selectionScope, candidates, loading: false, error: null });
      const hostPolicy = statusSnapshot.sharedBrowserHostPolicy ?? null;
      let attachHost = false;
      if (!forcedRuntimeId) {
        let selection = resolveBrowserRuntimeSelection(statusEntries, exactRuntimeId);
        if (selection.kind === "missing" && hostPolicy === "covered") {
          // A stale pin in a covered space: open the space's own live
          // browser instead, and re-pin it below.
          const liveHost = liveSharedBrowserHostCandidate(statusEntries);
          if (liveHost) selection = { kind: "selected", candidate: liveHost };
        }
        if (shouldStartSpaceMachineForBrowser({
          policy: hostPolicy,
          selection,
          exactRuntimeId,
          entries: statusEntries,
        })) {
          const ensureSpaceMachineForPress = ensureSpaceMachineRef.current;
          if (automaticAttempt || startedByStudio || (attachOnlyRef.current && !pressed)) {
            // An automatic reconnect, or Studio by itself: it never starts a
            // machine. The browser is off until a press opens it.
            releaseBrowserRuntimeClaim();
            fail("off", automaticAttempt
              ? "space machine not running; a reconnect does not start it"
              : "space machine not running; Studio opened this by itself");
            return;
          }
          const canStartSpaceMachine = canControlBrowser && Boolean(ensureSpaceMachineForPress);
          if (canStartSpaceMachine && !openedByPersonRef.current && !pressed) {
            // A restored open (a reload or a return to the conversation)
            // never wakes a machine that stopped while nobody was here.
            releaseBrowserRuntimeClaim();
            fail("off", "space machine not running; a restored open does not start it");
            return;
          }
          if (canStartSpaceMachine && ensureSpaceMachineForPress) {
            // The cold path: start this space's own machine for the press
            // and open its browser once it is up. The generic ensure skips
            // while a browser claim is held, so none is.
            releaseBrowserRuntimeClaim();
            runtimeDebugLog("browser-session:space-machine-cold-start", {
              projectId,
              exactRuntimeId,
            });
            const coldStart = await startSpaceMachineForBrowser({
              projectId,
              pinnedRuntimeId: exactRuntimeId,
              conversationRuntimeId: conversationRuntimeIdRef.current?.trim() || null,
              ensureSpaceMachine: ensureSpaceMachineForPress,
              fetchStatus: controllerClient.runtimes.fetchStatus,
              onSlow: () => {
                if (!connectionCancelled()) setMachineStartSlow(true);
              },
              signal: startupAbortController.signal,
            });
            if (connectionCancelled() || coldStart.kind === "cancelled") {
              return;
            }
            if (coldStart.kind === "error") {
              fail(coldStart.errorKind, coldStart.reason);
              return;
            }
            // The machine is up: what is left is opening its browser.
            setMachineStartSlow(false);
            if (coldStart.kind === "attach") {
              selection = { kind: "selected", candidate: coldStart.candidate };
              setSessionChoices({
                scope: selectionScope,
                candidates: candidates.some((item) => item.runtimeId === coldStart.candidate.runtimeId)
                  ? candidates
                  : [...candidates, coldStart.candidate],
                loading: false,
                error: null,
              });
            }
            // `legacy`: the machine came up without Instafy's browser on
            // demand, so the original selection goes on as before.
          }
        }
        if (selection.kind === "choose" || selection.kind === "missing" || (selection.kind === "new" && !canControlBrowser)) {
          holdBrowserRuntimeClaim(projectId);
          const message = selection.kind === "missing"
            ? "The requested Shared session is not available. Refresh or explicitly choose another session."
            : selection.kind === "new"
              ? "No Shared session is available. Ask a space builder to start one."
              : "Several Shared sessions are running. Choose the session to resume.";
          if (selection.kind === "choose") {
            dropConnection();
            setStatus("selecting");
            setFailure(null);
          } else {
            fail("notice", message);
          }
          setSessionChoices({ scope: selectionScope, candidates, loading: false, error: message });
          // A browser this open did not name, or one that is gone: the
          // choice is the only way on, so Browser options opens with it. An
          // open that names a live machine (a press on a card, or Studio
          // opening one by itself) is selected above and never gets here.
          if (selection.kind !== "new") setSessionChooserOpen(sessionControlsVisibleRef.current);
          return;
        }
        if (selection.kind === "selected") {
          const existingBrowserRuntime = selection.candidate;
          runtimeId = existingBrowserRuntime.runtimeId;
          originId = existingBrowserRuntime.originId;
          originEndpoint = existingBrowserRuntime.endpoint;
          attachHost = existingBrowserRuntime.mode === "lazy";
          runtimeDebugLog("browser-session:reuse-runtime", {
            projectId,
            runtimeId,
            originId,
            originEndpoint,
            mode: existingBrowserRuntime.mode,
          });
        }
      }
      if (attachHost && runtimeId) {
        releaseBrowserRuntimeClaim();
        setHostAttach({ scope: selectionScope, runtimeId });
      } else {
        holdBrowserRuntimeClaim(projectId);
        setHostAttach(null);
      }

      if (
        (!runtimeId || !originId) &&
        ((attachOnlyRef.current && !pressed) || ((automaticAttempt || startedByStudio) && !forcedRuntimeId))
      ) {
        // Studio opened this by itself, or it reconnects by itself: it never
        // ensures a browser runtime.
        releaseBrowserRuntimeClaim();
        fail("off", "no machine with a browser is running; nothing starts one by itself");
        return;
      }

      if (!runtimeId || !originId) {
        const webdevRuntimeEnv = getWebdevRuntimeEnv();
        const browserRect = containerRef.current?.getBoundingClientRect();
        const requestedRfbRenderScale = selectBrowserRfbRenderScale({
          devicePixelRatio: window.devicePixelRatio,
          viewportWidth:
            browserRect && browserRect.width >= 1 ? browserRect.width : window.innerWidth,
          viewportHeight:
            browserRect && browserRect.height >= 1 ? browserRect.height : window.innerHeight,
          maxFramebufferPixels: DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
        });
        requestedRfbRenderScaleRef.current = requestedRfbRenderScale;
        try {
          const pixelTransport = WEBRTC_REQUESTED
            ? "webrtc"
            : CDP_SCREENCAST_REQUESTED
              ? "cdp-screencast"
              : `rfb-${requestedRfbRenderScale}x`;
          const ensureBrowserRuntime = (
            requestedRuntimeId: string | null,
            reuseResolved: boolean,
          ) => {
            const ensureKey = `${projectId}:${requestedRuntimeId?.trim() || "automatic"}:${pixelTransport}`;
            return coalesceBrowserRuntimeEnsure(
              ensureKey,
              () =>
                controllerClient.runtimes.ensure({
                  projectId,
                  provider: "instafy-cloud",
                  displayName: BROWSER_RUNTIME_DISPLAY_NAME,
                  runtimeId: requestedRuntimeId ?? undefined,
                  idleTtlSeconds: 300,
                  metadata: {
                    runtimeFlavor: WEBDEV_RUNTIME_FLAVOR,
                    source: "browser-session",
                    // Ensure the runtime starts its local VNC server / X session when supported.
                    env: {
                      ...webdevRuntimeEnv,
                      INSTAFY_ENABLE_BROWSER_SESSION: "1",
                      INSTAFY_BROWSER_VIEWPORT_ONLY: "1",
                      INSTAFY_BROWSER_RENDER_SCALE: String(requestedRfbRenderScale),
                      INSTAFY_BROWSER_MAX_FRAMEBUFFER_PIXELS: String(
                        DEFAULT_BROWSER_RFB_MAX_FRAMEBUFFER_PIXELS,
                      ),
                      ...(CDP_SCREENCAST_REQUESTED || WEBRTC_REQUESTED
                        ? { INSTAFY_BROWSER_CDP_SCREENCAST: "1" }
                        : {}),
                      ...(WEBRTC_REQUESTED
                        ? {
                            INSTAFY_BROWSER_WEBRTC_ENABLED: "1",
                            INSTAFY_BROWSER_PREFERRED_VIEWER: "webrtc",
                          }
                        : {}),
                      INSTAFY_BROWSER_DISPLAY: ":1",
                      DISPLAY: ":1",
                    },
                  },
                  originMode: "hosted",
                  originProtocols: ["http"],
                }),
              { reuseResolved },
            );
          };

          let ensured: Awaited<ReturnType<typeof ensureBrowserRuntime>>;
          let ensuredRuntimeId = forcedRuntimeId;
          try {
            ensured = await ensureBrowserRuntime(
              ensuredRuntimeId,
              connectAttempt === 0,
            );
          } catch (initialError) {
            const initialLimitDetails = hostedRuntimeLimitDetailsFromError(initialError);
            let recyclableRuntime = initialLimitDetails
              ? resolveAutoRecyclableBrowserRuntimeIdentity({
                  activeProjectId: projectId,
                  blockerProjectId: initialLimitDetails.blockerProjectId,
                  blockerRuntimeId: initialLimitDetails.blockerRuntimeId,
                  blockerRuntimeLabel: initialLimitDetails.blockerRuntimeLabel,
                  projectStatusSnapshot: {
                    projectId,
                    runtimes: statusEntries,
                  },
                })
              : null;
            if (initialLimitDetails && !recyclableRuntime) {
              // The generic Studio ensure and the browser ensure can overlap on
              // a fresh project. Refresh once after the limit response so the
              // blocker identified by the controller is not missed merely
              // because it was absent from the pre-ensure snapshot.
              const refreshedStatus = await controllerClient.runtimes.fetchStatus({
                projectId,
                signal: startupAbortController.signal,
                quietOnAbort: true,
              }).catch(() => null);
              if (connectionCancelled()) {
                return;
              }
              recyclableRuntime = resolveAutoRecyclableBrowserRuntimeIdentity({
                activeProjectId: projectId,
                blockerProjectId: initialLimitDetails.blockerProjectId,
                blockerRuntimeId: initialLimitDetails.blockerRuntimeId,
                blockerRuntimeLabel: initialLimitDetails.blockerRuntimeLabel,
                projectStatusSnapshot: {
                  projectId,
                  runtimes: Array.isArray(refreshedStatus?.runtimes)
                    ? refreshedStatus.runtimes
                    : statusEntries,
                },
              });
            }
            if (!recyclableRuntime) {
              throw initialError;
            }
            const recyclableRuntimeId = recyclableRuntime.runtimeId;

            let stopOutcome;
            try {
              stopOutcome = await controllerClient.runtimes.stopIfIdle({
                runtimeId: recyclableRuntimeId,
                reason: "runtime_limit_takeover",
                expectedProjectId: recyclableRuntime.projectId,
                expectedProvider: recyclableRuntime.provider,
                expectedDisplayName: recyclableRuntime.displayName,
              });
            } catch (stopError) {
              runtimeDebugLog("browser-session:auto-recycle-stop-failed", {
                projectId,
                runtimeId: recyclableRuntimeId,
                error:
                  stopError instanceof Error ? stopError.message : String(stopError),
              });
              throw initialError;
            }
            if (connectionCancelled()) {
              return;
            }

            const runtimeSlotReleased =
              stopOutcome?.statusChanged === true ||
              stopOutcome?.skipReason === "already_stopped";
            runtimeDebugLog("browser-session:auto-recycle-runtime", {
              projectId,
              runtimeId: recyclableRuntimeId,
              statusChanged: stopOutcome?.statusChanged ?? false,
              skipReason: stopOutcome?.skipReason ?? null,
              runtimeSlotReleased,
            });
            if (!runtimeSlotReleased) {
              throw initialError;
            }

            ensuredRuntimeId = recyclableRuntimeId;
            ensured = await ensureBrowserRuntime(ensuredRuntimeId, false);
          }
          if (connectionCancelled()) {
            return;
          }
          runtimeId = ensured?.runtimeId ?? null;
          // Only the person's own open asks again; an automatic reconnect
          // or Studio by itself never does.
          if (runtimeId && !automaticAttempt && !startedByStudio) {
            const ensuredMachineId = runtimeId;
            ensureAgain = () => ensureBrowserRuntime(ensuredMachineId, false);
          }
          runtimeDebugLog("browser-session:ensure-runtime", {
            projectId,
            runtimeId,
            forcedRuntimeId,
            ensuredRuntimeId,
            preferRuntimeId: requestedPreferRuntimeId,
            requestedRfbRenderScale,
          });
        } catch (err) {
          if (connectionCancelled()) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          fail("failed", message || "Couldn't start a hosted machine for Shared Browser.");
          setRuntimeLimitDetails(hostedRuntimeLimitDetailsFromError(err));
          return;
        }
      }

      if (!runtimeId) {
        fail("failed", "Browser session is unavailable (machine id missing).");
        return;
      }

      if (!originId) {
        // The machine may be starting again (a relaunch, or a runtime that
        // restarted itself): wait until it answers, as the cold path does.
        const awaitedOrigin = await waitForBrowserRuntimeOrigin({
          projectId,
          runtimeId,
          fetchStatus: controllerClient.runtimes.fetchStatus,
          signal: startupAbortController.signal,
          onSlow: () => {
            if (!connectionCancelled()) setMachineStartSlow(true);
          },
          ...(ensureAgain ? { ensureAgain } : {}),
        });
        if (!connectionCancelled()) setMachineStartSlow(false);
        originId = awaitedOrigin.originId;
        originEndpoint = awaitedOrigin.endpoint;
        runtimeDebugLog("browser-session:wait-origin", {
          projectId,
          runtimeId,
          originId,
          originEndpoint,
        });
      }
      if (connectionCancelled()) {
        return;
      }
      if (!originId) {
        fail("failed", "Browser session is unavailable (its machine isn't ready yet).");
        return;
      }
      // The machine started again under a new origin: the connection this
      // view kept names an origin the runtime no longer has, so nothing (the
      // grant refresh, the collaboration socket, the approval poll) may keep
      // using it, whatever this attempt ends with.
      const keptConnection = browserOriginConnectionRef.current;
      if (keptConnection && keptConnection.runtimeId === runtimeId && keptConnection.originId !== originId) {
        clearRetainedBrowserFrame();
        dropConnection();
        runtimeDebugLog("browser-session:origin-replaced", { projectId, runtimeId });
      }

      onRuntimeIdResolved?.(runtimeId);
      pinnedSessionRef.current = { scope: selectionScope, runtimeId };
      setSessionIdentity({ scope: selectionScope, runtimeId });

      if (attachHost) {
        // Instafy's browser on the space's machine starts on demand: start
        // it when it is idle and wait until it is ready before any viewer or
        // capability-driven connection.
        const hostWait = await waitForSharedBrowserHostReady({
          projectId,
          runtimeId,
          browserSessionId,
          canControl: canControlBrowser,
          // An automatic reconnect never starts Instafy's browser.
          mayStart: !automaticAttempt,
          client: controllerClient.browserSessions,
          signal: startupAbortController.signal,
        });
        if (connectionCancelled() || hostWait.kind === "cancelled") {
          return;
        }
        runtimeDebugLog("browser-session:host-wait", {
          projectId,
          runtimeId,
          result: hostWait.kind,
        });
        if (hostWait.kind === "error") {
          fail(hostWait.errorKind, hostWait.reason);
          return;
        }
        const generation = hostWait.snapshot.generation;
        const connectedHost = connectedHostRef.current;
        const connectedGeneration = connectedHost?.runtimeId === runtimeId ? connectedHost.generation : null;
        if (connectedGeneration && generation && generation !== connectedGeneration && automaticReconnectRef.current) {
          // It started again while this view reconnected by itself: the
          // pages it showed are gone, so the browser this view had is off,
          // and it stops reconnecting until a press opens the new one.
          connectedHostRef.current = null;
          clearRetainedBrowserFrame();
          fail("off", "Instafy's browser started again on this space's machine");
          runtimeDebugLog("browser-session:host-restarted", { projectId, runtimeId });
          return;
        }
        const liveConnection = browserOriginConnectionRef.current;
        if (
          connectedGeneration &&
          generation === connectedGeneration &&
          preservingConnection &&
          mountedViewerTargetRef.current !== null &&
          liveConnection?.runtimeId === runtimeId &&
          liveConnection.originId === originId &&
          (liveConnection.expiresAtMs === null ||
            liveConnection.expiresAtMs - Date.now() > SHARED_BROWSER_CONNECTION_REUSE_MIN_REMAINING_MS)
        ) {
          // The same browser, and its viewer is still mounted: the viewer
          // reconnects by itself, so this keeps the connection, and with it
          // the last frame, as they are.
          runtimeDebugLog("browser-session:host-same-generation", { projectId, runtimeId });
          return;
        }
        connectedHostRef.current = { runtimeId, generation };
      } else {
        connectedHostRef.current = null;
        // A browser session machine starts its boot-time browser again when
        // it stops, and gives up after too many stops. Its origin says which
        // on a page read: wait while it starts again, and say when it gave
        // up, instead of connecting to a browser that is not there.
        const resolvedRuntimeId = runtimeId;
        const bootWait = await waitForBootBrowserRunning({
          probe: async (signal) => {
            try {
              await controllerClient.browserSessions.fetchPages({
                projectId,
                browserSessionId,
                preferRuntimeId: resolvedRuntimeId,
                signal,
              });
              return "running";
            } catch (cause) {
              return bootBrowserProbeFromError(cause, controllerClient.browserSessions.isUnavailableError);
            }
          },
          onRestarting: () => {
            if (!connectionCancelled()) setBrowserRestarting(true);
          },
          signal: startupAbortController.signal,
        });
        if (connectionCancelled() || bootWait.kind === "cancelled") {
          return;
        }
        setBrowserRestarting(false);
        runtimeDebugLog("browser-session:boot-browser-wait", { projectId, runtimeId, result: bootWait.kind });
        if (bootWait.kind === "stopped") {
          fail("blocked", SHARED_BROWSER_HOST_COPY.stoppedForGood);
          return;
        }
        if (bootWait.kind === "timeout") {
          fail("failed", "the machine did not start its browser again in time");
          return;
        }
      }

      // Runtime discovery is also what unlocks the versioned capability
      // request in the parent. Do not briefly connect the legacy RFB lane and
      // then tear it down when the final WebRTC/CDP choice arrives.
      if (!sharedBrowserCapabilitiesResolved || !sharedBrowserCapabilitiesAvailable) {
        runtimeDebugLog("browser-session:wait-capabilities", {
          projectId,
          runtimeId,
          resolved: sharedBrowserCapabilitiesResolved,
        });
        return;
      }

      const token = await controllerClient.workspace.origin.requestAccessToken({
        projectId,
        protocol: "http",
        scopes: canControlBrowser
          ? ["browser.view", "browser.control"]
          : ["browser.view"],
        originId: originId,
        preferRuntime: runtimeId,
        browserSessionId,
      });
      if (connectionCancelled()) {
        return;
      }
      if (!token) {
        fail("failed", "Browser session is unavailable (origin token request failed).");
        return;
      }
      const endpoint = token.endpoint.trim() || originEndpoint;
      if (!endpoint) {
        fail("failed", "Browser session is unavailable (origin endpoint missing).");
        return;
      }
      const connection: BrowserOriginConnection = {
        projectId,
        runtimeId,
        originId,
        endpoint,
        accessToken: token.token,
        expiresAtMs:
          token.expiresIn > 0 ? Date.now() + token.expiresIn * 1_000 : null,
      };
      setBrowserOriginConnection(connection);
      setCollaborationWsUrl(
        buildBrowserWebSocketUrl({
          endpoint,
          token: token.token,
          originId,
          browserPath: "collaboration",
        }),
      );
      setCollaborationConnectionKey(`${projectId}:${runtimeId}:${originId}`);
    })();

    return () => {
      cancelled = true;
      startupAbortController.abort();
      if (connectAttemptAbortRef.current === startupAbortController) {
        connectAttemptAbortRef.current = null;
      }
      // A start this attempt waited on is not the next attempt's.
      setMachineStartSlow(false);
    };
  }, [
    browserSessionId,
    browserDataClearInFlight,
    canControlBrowser,
    connectAttempt,
    forcedRuntimeId,
    chosenRuntimeId,
    isOpen,
    onRuntimeIdResolved,
    projectId,
    resumeRuntimeId,
    selectionScope,
    sharedBrowserCapabilitiesAvailable,
    sharedBrowserCapabilitiesResolved,
    holdBrowserRuntimeClaim,
    releaseBrowserRuntimeClaim,
    clearRetainedBrowserFrame,
    cancelReconnect,
    dropConnection,
    fail,
  ]);

  useEffect(() => {
    const connection = browserOriginConnection;
    // WebRTC sends the browser's whole screen, as RFB does, so like RFB it is
    // connected only while the view is shown: behind Chat nobody sees which
    // tab is in front. A still of the chat's page stands in until it is back.
    // A screencast asks for the chat's page alone, so it keeps its picture.
    const wholeScreenBehindChat = activeSharedBrowserViewerKind === "webrtc" && !transportActive;
    if (
      !isOpen ||
      browserDataClearInFlight ||
      !connection ||
      !activeSharedBrowserViewerKind ||
      // No picture while the stage draws no page of the chat: the viewer
      // closes, and connects again once the chat's page is in front.
      !stageDrawsChatPage ||
      wholeScreenBehindChat
    ) {
      if (wholeScreenBehindChat) freezeCurrentBrowserFrame();
      // A picture closed because the stage draws none of the chat's page
      // (another chat's turn) is not held: the chat's next one is its first.
      if (!stageDrawsChatPage) paintedFrameScopeRef.current = null;
      dropViewer();
      return;
    }

    const inputUrl =
      canControlBrowser && activeSharedBrowserViewerKind !== "rfb"
        ? buildBrowserWebSocketUrl({
            endpoint: connection.endpoint,
            token: connection.accessToken,
            originId: connection.originId,
            browserPath: "input",
            pageId: sharedBrowserConnectionPageId,
          })
        : null;
    const url =
      activeSharedBrowserViewerKind === "webrtc"
        ? inputUrl
        : activeSharedBrowserViewerKind === "cdp-screencast"
          ? buildBrowserWebSocketUrl({
              endpoint: connection.endpoint,
              token: connection.accessToken,
              originId: connection.originId,
              browserPath: "screencast",
              pageId: sharedBrowserConnectionPageId,
            })
          : buildVncWebSocketUrl({
              endpoint: connection.endpoint,
              token: connection.accessToken,
              originId: connection.originId,
              viewOnly: rfbViewOnlyLane,
            });

    runtimeDebugLog("browser-session:resolved-ws-url", {
      projectId: connection.projectId,
      runtimeId: connection.runtimeId,
      originId: connection.originId,
      endpoint: connection.endpoint,
      viewer: activeSharedBrowserViewerKind,
      wsUrlHost: (() => {
        try {
          return url ? new URL(url).host : "none";
        } catch {
          return "invalid";
        }
      })(),
      wsUrlPath: (() => {
        try {
          return url ? new URL(url).pathname : "none";
        } catch {
          return "invalid";
        }
      })(),
      ...controlDebugRef.current,
    });
    // A viewer that keeps its URL does not connect again, so it would never
    // report again: only a new target is "connecting" (a reconnect attempt that
    // got the same cached grant leaves a connected viewer, or its error, alone).
    if (mountedViewerTargetRef.current !== `${activeSharedBrowserViewerKind}\n${url}`) {
      setStatus("connecting");
      setFailure(null);
    }
    setResolvedViewerUrl({
      kind: activeSharedBrowserViewerKind,
      url,
      viewOnly: activeSharedBrowserViewerKind === "rfb" && rfbViewOnlyLane,
    });
    setBrowserInputWsUrl(inputUrl);

    if (activeSharedBrowserViewerKind === "webrtc") {
      const webRtc: WebRtcBrowserConnection = {
        offerUrl: buildBrowserHttpUrl({
          endpoint: connection.endpoint,
          originId: connection.originId,
          browserPath: "webrtc/offer",
        }),
        inputWsUrl: inputUrl,
        accessToken: connection.accessToken,
        pageId: sharedBrowserConnectionPageId,
      };
      webRtcProjectIdRef.current = connection.projectId;
      webRtcConnectionRef.current = webRtc;
      setWebRtcConnection(webRtc);
    } else {
      webRtcProjectIdRef.current = null;
      webRtcConnectionRef.current = null;
      setWebRtcConnection(null);
    }
  }, [
    activeSharedBrowserViewerKind,
    dropViewer,
    browserOriginConnection,
    browserDataClearInFlight,
    canControlBrowser,
    freezeCurrentBrowserFrame,
    isOpen,
    rfbViewOnlyLane,
    sharedBrowserConnectionPageId,
    stageDrawsChatPage,
    transportActive,
  ]);
  // Without a page of the chat to draw, the view asks for no picture: once it
  // has its connection it is open, with a blank stage or "Octo is working in
  // another chat", never "Opening Instafy's browser…" for a picture it does
  // not want. That never counts as a picture drawn: a view that has drawn
  // none says "Opening Instafy's browser…" while the chat's first one loads,
  // never "Reconnecting…".
  const pictureWithheld = isOpen && !browserDataClearInFlight && browserOriginConnection !== null &&
    activeSharedBrowserViewerKind !== null && !stageDrawsChatPage;
  useEffect(() => {
    if (!pictureWithheld || status !== "connecting") return;
    setStatus("connected");
  }, [pictureWithheld, status]);

  // The grant refresh does not run while the view shows an error (each
  // error drops the connection anyway).
  const grantRefreshPaused = status === "error";
  const scheduleReconnectAttemptRef = useRef(scheduleReconnectAttempt);
  scheduleReconnectAttemptRef.current = scheduleReconnectAttempt;
  useEffect(() => {
    const connection = browserOriginConnection;
    if (!isOpen || browserDataClearInFlight || grantRefreshPaused || !connection?.expiresAtMs) {
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;
    let failures = 0;
    const connectionKey = `${connection.projectId}:${connection.runtimeId}:${connection.originId}`;

    const refreshToken = async () => {
      const result = await controllerClient.workspace.origin.requestAccessTokenResult({
        projectId: connection.projectId,
        protocol: "http",
        scopes: canControlBrowser
          ? ["browser.view", "browser.control"]
          : ["browser.view"],
        originId: connection.originId,
        preferRuntime: connection.runtimeId,
        browserSessionId,
        forceRefresh: true,
      });
      if (cancelled) {
        return;
      }
      if (!result.ok) {
        const grantStatus = result.error.status;
        runtimeDebugLog("browser-session:grant-refresh-failed", {
          projectId: connection.projectId,
          runtimeId: connection.runtimeId,
          originId: connection.originId,
          status: grantStatus,
          code: result.error.code ?? null,
        });
        if (grantStatus === 400) {
          // The controller says this is not the runtime's online origin any
          // more (its machine started again): stop using it and look the
          // runtime's current origin up once. That reconnect is automatic, so
          // it never starts the machine or its browser.
          dropConnection();
          if (!scheduleReconnectAttemptRef.current("connect_failure", "")) {
            fail("failed", "origin grant refused (400); reconnects used");
          }
          return;
        }
        if (grantStatus === 404) {
          // The origin is gone: stop, without looking it up again, so nothing
          // starts the machine.
          fail("off", "origin grant refused (404); the origin is gone");
          return;
        }
        if (grantStatus === 401 || grantStatus === 403) {
          fail("failed", `origin grant refused (${grantStatus})`);
          return;
        }
        failures += 1;
        timerId = window.setTimeout(
          refreshToken,
          Math.min(
            BROWSER_ORIGIN_TOKEN_REFRESH_MAX_RETRY_MS,
            BROWSER_ORIGIN_TOKEN_REFRESH_RETRY_MS * 2 ** (failures - 1),
          ),
        );
        return;
      }
      failures = 0;
      const token = result.token;
      const endpoint = token.endpoint.trim() || connection.endpoint;
      const nextConnection: BrowserOriginConnection = {
        ...connection,
        endpoint,
        accessToken: token.token,
        expiresAtMs:
          token.expiresIn > 0 ? Date.now() + token.expiresIn * 1_000 : null,
      };
      setBrowserOriginConnection((current) => {
        if (!current) {
          return current;
        }
        const currentKey = `${current.projectId}:${current.runtimeId}:${current.originId}`;
        return currentKey === connectionKey ? nextConnection : current;
      });
      // The collaboration hook keeps its live socket while this URL rotates,
      // then uses the fresh token if it has to reconnect.
      setCollaborationWsUrl(
        buildBrowserWebSocketUrl({
          endpoint,
          token: token.token,
          originId: connection.originId,
          browserPath: "collaboration",
        }),
      );
    };

    timerId = window.setTimeout(
      refreshToken,
      sharedBrowserGrantRefreshDelayMs(connection.expiresAtMs),
    );
    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    browserDataClearInFlight,
    browserOriginConnection,
    browserSessionId,
    canControlBrowser,
    dropConnection,
    fail,
    grantRefreshPaused,
    isOpen,
  ]);

  // Once this browser has its connection, the wait for its roster (which
  // says which viewer this participant may use) is bounded. The roster
  // connects only while the view is on screen, so the wait runs only then: a
  // view Studio opened by itself with the person in Chat stays opening while
  // the card's turn goes on there.
  const viewerWaiting =
    isOpen &&
    transportActive &&
    !browserDataClearInFlight &&
    activeSharedBrowserViewerKind === null &&
    sharedBrowserCapabilitiesResolved &&
    sharedBrowserCapabilitiesAvailable &&
    !collaboration.client.state &&
    browserOriginConnection !== null;
  const [viewerWaitExpiredFor, setViewerWaitExpiredFor] = useState<BrowserOriginConnection | null>(null);
  const viewerWaitExpired = viewerWaiting && viewerWaitExpiredFor === browserOriginConnection;
  useEffect(() => {
    if (!viewerWaiting) return;
    const connection = browserOriginConnection;
    const timer = window.setTimeout(() => setViewerWaitExpiredFor(connection), SHARED_BROWSER_VIEWER_WAIT_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [browserOriginConnection, viewerWaiting]);

  useEffect(() => {
    if (
      !isOpen ||
      browserDataClearInFlight ||
      activeSharedBrowserViewerKind !== null
    ) {
      return;
    }
    if (!sharedBrowserCapabilitiesResolved) {
      return;
    }
    if (sharedBrowserCapabilitiesAvailable && !collaboration.client.state) {
      // Only a view that has its connection waits for its roster here; one
      // without it is the attach's (or its error's) to show.
      if (!browserOriginConnection) {
        return;
      }
      if (viewerWaitExpired) {
        fail("failed", SHARED_BROWSER_VIEWER_WAIT_REASON);
        return;
      }
      setStatus("connecting");
      setFailure(null);
      return;
    }
    if (sharedBrowserCapabilitiesAvailable && canControlBrowser && remoteControllerPresent) {
      // Octo or another person drives a browser whose only viewer is the
      // controller's own lane. The browser is open and working; this person
      // has no picture until control comes back, so the view stays live with
      // the last frame and says who has control (Take over), as it does over
      // a picture.
      setStatus("connected");
      setFailure(null);
      return;
    }
    if (sharedBrowserCapabilitiesAvailable && canControlBrowser) {
      // Its roster is known: the person can ask for control with the
      // collaboration controls, so the connection stays.
      setStatus("error");
      setFailure({
        kind: "notice",
        reason: "This browser shows its page only to the person in control. Take control to see and use it.",
      });
      return;
    }
    // The capability read may still answer (it is retried while the machine
    // starts): the attach goes on once it does, so nothing is cancelled here.
    dropConnection();
    setStatus("error");
    if (!sharedBrowserCapabilitiesAvailable && !sharedBrowserCapabilitiesUnsupported) {
      setFailure({ kind: "failed", reason: "Unable to connect to this browser session. Retry when the machine is ready." });
    } else {
      setFailure({
        kind: "notice",
        reason: sharedBrowserCapabilitiesUnsupported
          ? "This Shared Browser viewer requires a newer version of Instafy."
          : "This Shared Browser doesn't offer a safe view-only mode.",
      });
    }
  }, [
    activeSharedBrowserViewerKind,
    browserDataClearInFlight,
    browserOriginConnection,
    canControlBrowser,
    collaboration.client.state,
    dropConnection,
    fail,
    isOpen,
    remoteControllerPresent,
    sharedBrowserCapabilitiesAvailable,
    sharedBrowserCapabilitiesResolved,
    sharedBrowserCapabilitiesUnsupported,
    viewerWaitExpired,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const media = window.matchMedia("(max-width: 640px)");
    const update = () => {
      setSmallViewport(media.matches);
      setViewportWidth(window.innerWidth);
      setViewportHeight(window.innerHeight);
    };
    update();
    media.addEventListener("change", update);
    window.addEventListener("resize", update);
    return () => {
      media.removeEventListener("change", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  useEffect(() => {
    if (!shouldViewportCollapseDocked && desktopDockedCard && smallViewport) {
      setDesktopDockedCard(false);
    }
  }, [desktopDockedCard, shouldViewportCollapseDocked, smallViewport]);

  useEffect(() => {
    if (
      fillContainer ||
      !isOpen ||
      presentation !== "docked" ||
      !smallViewport ||
      fullscreen
    ) {
      return;
    }
    setFullscreen(true);
  }, [fillContainer, fullscreen, isOpen, presentation, smallViewport]);

  // A press on a card while this browser is open: attach to its machine
  // again, as Retry does (the person's own action, so it may start the
  // space's machine), but keep the last frame on screen meanwhile.
  const handledAttachRequestRef = useRef(attachRequestToken);
  useEffect(() => {
    if (attachRequestToken === handledAttachRequestRef.current) {
      return;
    }
    handledAttachRequestRef.current = attachRequestToken;
    if (!isOpen || browserDataClearInFlightRef.current) {
      return;
    }
    resetRetryBudget();
    freezeCurrentBrowserFrame();
    setRuntimeLimitDetails(null);
    setStatus("connecting");
    setFailure(null);
    startAttempt("press");
    runtimeDebugLog("browser-session:reattach", { projectId });
  }, [attachRequestToken, freezeCurrentBrowserFrame, isOpen, projectId, resetRetryBudget, startAttempt]);

  // Studio by itself, while this browser is off or did not open: an agent or
  // another viewer started Instafy's browser, or Studio opens it for a card.
  // It attaches again without a press (hands-free) and never starts the
  // machine; it attaches to whichever run of the browser is there. A request
  // that comes while an attempt is on its way (an automatic reconnect, say)
  // waits for it: it acts once that attempt ends off or failed, and is
  // dropped if it connects.
  const handledAutoAttachRef = useRef(autoAttachToken);
  useEffect(() => {
    if (autoAttachToken === handledAutoAttachRef.current) {
      return;
    }
    if (isOpen && status === "connecting") {
      return;
    }
    handledAutoAttachRef.current = autoAttachToken;
    const kind = viewKindRef.current;
    if (!isOpen || browserDataClearInFlightRef.current || (kind !== "off" && kind !== "failed")) {
      return;
    }
    resetRetryBudget();
    connectedHostRef.current = null;
    setRuntimeLimitDetails(null);
    setStatus("connecting");
    setFailure(null);
    startAttempt("studio");
    runtimeDebugLog("browser-session:auto-attach", { projectId, from: kind });
  }, [autoAttachToken, isOpen, projectId, resetRetryBudget, startAttempt, status]);

  // "Reconnecting…" shows no progress and no Retry, so a browser that had
  // connected waits for it by itself only so long.
  const reconnectingShown =
    isOpen && !browserDataClearInFlight && status === "connecting" && hasConnectedHint && !error &&
    automaticReconnectRef.current;
  useEffect(() => {
    if (!reconnectingShown) return;
    const timer = window.setTimeout(() => {
      // Abandon the attempt on its way: a late answer must not bring the wait
      // back, and its host wait stops reading and starting the browser.
      fail("failed", "reconnect deadline passed");
      runtimeDebugLog("browser-session:reconnect-timeout", { projectId });
    }, SHARED_BROWSER_RECONNECT_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [fail, projectId, reconnectingShown]);

  // On screen only once the picture has been gone for the grace period, and
  // only over a picture of the chat's page this view drew (or its still): its
  // first picture (after a reload, another chat's turn or a switch to another
  // of its tabs) is never a reconnect, even when its first frame takes long
  // or fails. Over the blank stage the view says then that it is opening, as
  // a view does before its first picture, so it never stays blank and silent.
  const pictureOnItsWay = !shouldCollapseDocked && viewLive && status === "connecting";
  const holdsChatPicture = paintedFrameScopeRef.current === frameScope || Boolean(frozenFrameUrl && stageShowsPage);
  const reconnectingNoteShown = useSustainedFlag(pictureOnItsWay && holdsChatPicture, RECONNECTING_GRACE_MS);
  const firstPictureOpeningShown = useSustainedFlag(
    pictureOnItsWay && stageDrawsChatPage && !holdsChatPicture,
    RECONNECTING_GRACE_MS,
  );

  // The card on a chat message says what this browser says.
  const shownError = isOpen && error ? viewState.sentence : null;
  useEffect(() => {
    onConnectionErrorChange?.(shownError);
  }, [onConnectionErrorChange, shownError]);
  useEffect(() => () => onConnectionErrorChange?.(null), [onConnectionErrorChange]);
  const reportedViewKind = isOpen ? viewState.kind : null;
  useEffect(() => {
    onViewStateChange?.(reportedViewKind);
  }, [onViewStateChange, reportedViewKind]);
  useEffect(() => () => onViewStateChange?.(null), [onViewStateChange]);

  useEffect(() => {
    if (!isOpen || expandRequestToken <= 0) {
      return;
    }
    setDesktopDockedCard(false);
    if (shouldViewportCollapseDocked) {
      setFullscreen(true);
    }
  }, [expandRequestToken, isOpen, shouldViewportCollapseDocked]);

  useEffect(() => {
    if (
      !isInlineDocked ||
      fillContainer ||
      !isOpen ||
      fullscreen ||
      smallViewport ||
      status !== "connected" ||
      shouldViewportCollapseDocked ||
      desktopDockedCard
    ) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (dockedRootRef.current?.contains(target)) {
        return;
      }
      if (eventTargetWithinBrowserSessionSafeZone(target)) {
        return;
      }
      minimizeBrowserSessionToShelf();
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (dockedRootRef.current?.contains(target)) {
        return;
      }
      if (eventTargetWithinBrowserSessionSafeZone(target)) {
        return;
      }
      minimizeBrowserSessionToShelf();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn);
    };
  }, [
    desktopDockedCard,
    fillContainer,
    fullscreen,
    isInlineDocked,
    isOpen,
    minimizeBrowserSessionToShelf,
    shouldViewportCollapseDocked,
    smallViewport,
    status,
  ]);

  useEffect(() => {
    if (!isOpen || browserDataClearInFlight) {
      return;
    }

    if (resolvedSharedBrowserViewerKind !== "rfb") {
      return;
    }

    if (!humanInputEnabled && !rfbViewOnlyLane) {
      return;
    }

    const container = containerNode;
    if (!container) {
      return;
    }

    if (!wsUrl) {
      return;
    }

    let cancelled = false;
    let rfb: BrowserSessionRfbLike | null = null;
    let disposeFrameObserver: (() => void) | null = null;
    let painted = false;

    void (async () => {
      try {
        const mod = await loadBrowserRfbModule();
        if (cancelled) {
          return;
        }
        const RFB = resolveBrowserSessionRfbConstructor(mod);
        rfb = new RFB(container, wsUrl, {});
        // noVNC fills its screen with dark grey around the page; the stage
        // under it follows the theme (BROWSER_LIVE_STAGE_CLASS), so the bands
        // a page leaves above and below it on a phone are light in light mode.
        rfb.background = "transparent";
        rfbRef.current = rfb;
        const markFrameConnected = () => {
          setHasConnectedOnce(true);
          if (connectedScopeKey) connectedBrowserSessionScopes.add(connectedScopeKey);
          setStatus("connected");
          setFrozenFrameUrl(null);
        };
        disposeFrameObserver = observeBrowserRfbFrames(rfb, () => {
          if (cancelled || !retainFrameRef.current || browserDataClearInFlightRef.current) return;
          painted = true;
          // A picture of a tab someone else brought forward is never kept as
          // the chat's page (screenShowsAnotherTab).
          paintedFrameScopeRef.current = screenShowsAnotherTabRef.current ? null : frameScopeRef.current;
          paintedFrameSurfaceRef.current = rfb?._canvas ?? null;
          markFrameConnected();
        }, () => `${framePaintEpochRef.current}:${frameScopeRef.current}`);
        applySharedBrowserRfbHumanInput(rfb, stageInputEnabledRef.current);
        const scaledResizeInstalled = installBrowserRfbScaledResize(rfb, {
          renderScale: rfbRenderScale,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
        });
        if (!scaledResizeInstalled && rfbRenderScale > 1) {
          throw new Error("Unable to initialize the HiDPI Shared Browser viewer.");
        }
        // A viewer never resizes the screen the driver uses: the view-only
        // lane scales the picture to fit instead.
        applyBrowserViewportMode(rfb, viewportMode, sharedBrowserViewportOnlyRef.current && !rfbViewOnlyLane);
        const initialRect = container.getBoundingClientRect();
        const initialFramebuffer = resolveBrowserRfbFramebufferSize({
          logicalWidth: initialRect.width,
          logicalHeight: initialRect.height,
          renderScale: rfbRenderScale,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
        });
        applyAdaptiveBrowserRfbEncoding(rfb, {
          framebufferPixels: initialFramebuffer.pixels,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
          renderScale: rfbRenderScale,
          viewportOnly: sharedBrowserViewportOnlyRef.current,
        });
        rfb.showDotCursor = true;
        runtimeDebugLog("browser-session:rfb-init", {
          ...browserSessionWsDebugFields(wsUrl),
          fullscreen,
          presentation,
          viewportMode,
          renderScale: rfbRenderScale,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
          metrics: collectBrowserViewerDebugMetrics(container),
        });

        let connected = false;
        const handleConnect = () => {
          if (cancelled || browserDataClearInFlightRef.current) {
            return;
          }
          connected = true;
          transportReady();
          // A protocol handshake is not a painted frame. Keep the previous
          // picture until the new framebuffer has actually been decoded.
          if (!disposeFrameObserver) markFrameConnected();
          runtimeDebugLog("browser-session:rfb-connected", {
            ...browserSessionWsDebugFields(wsUrl),
            viewportMode,
            metrics: collectBrowserViewerDebugMetrics(containerRef.current),
          });
          window.setTimeout(() => {
            runtimeDebugLog("browser-session:rfb-connected-postpaint", {
              ...browserSessionWsDebugFields(wsUrl),
              viewportMode,
              metrics: collectBrowserViewerDebugMetrics(containerRef.current),
            });
          }, 800);
        };
        const handleDisconnect = () => {
          if (cancelled) {
            return;
          }
          runtimeDebugLog("browser-session:rfb-disconnected", {
            ...browserSessionWsDebugFields(wsUrl),
            connected,
            retryCount: autoRetryCountRef.current,
            forcedRuntimeId,
            metrics: collectBrowserViewerDebugMetrics(containerRef.current),
          });
          if (
            scheduleReconnectAttempt(
              connected ? "disconnect" : "connect_failure",
              wsUrl,
            )
          ) {
            return;
          }
          fail("failed", connected ? "RFB viewer disconnected" : "RFB viewer did not connect");
        };

        rfb.addEventListener?.("connect", handleConnect);
        rfb.addEventListener?.("disconnect", handleDisconnect);
      } catch (err) {
        if (browserDataClearInFlightRef.current) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        runtimeDebugLog("browser-session:rfb-init-error", {
          ...browserSessionWsDebugFields(wsUrl),
          message,
        });
        fail("failed", message || "Unable to load the browser viewer.");
      }
    })();

    return () => {
      cancelled = true;
      // Retain pixels before noVNC removes its canvas, but never recapture the
      // blank surface of a connection that has not painted yet.
      if (painted) freezeCurrentBrowserFrame();
      disposeFrameObserver?.();
      try {
        rfb?.disconnect?.();
      } catch {
        // ignore
      }
      cancelReconnect();
      if (rfbRef.current === rfb) {
        rfbRef.current = null;
      }
    };
  }, [
    connectedScopeKey,
    browserDataClearInFlight,
    containerNode,
    fail,
    forcedRuntimeId,
    fullscreen,
    freezeCurrentBrowserFrame,
    humanInputEnabled,
    isOpen,
    presentation,
    rfbMaxFramebufferPixels,
    rfbRenderScale,
    rfbViewOnlyLane,
    cancelReconnect,
    transportReady,
    scheduleReconnectAttempt,
    resolvedSharedBrowserViewerKind,
    connectAttempt,
    viewportMode,
    wsUrl,
  ]);

  useLayoutEffect(() => {
    applySharedBrowserRfbHumanInput(rfbRef.current, stageInputEnabled);
    if (!stageInputEnabled) {
      const activeElement = document.activeElement;
      if (
        activeElement instanceof HTMLElement &&
        containerNode?.contains(activeElement)
      ) {
        activeElement.blur();
      }
    }
  }, [containerNode, stageInputEnabled]);

  useEffect(() => {
    if (!isOpen || !transportActive || !sharedBrowserPageId || !containerNode) {
      return;
    }
    const handlePointerMove = (event: PointerEvent) => {
      const surface = containerNode.querySelector<HTMLCanvasElement | HTMLVideoElement>(
        "canvas, video",
      );
      if (!surface) {
        return;
      }
      const cursor = normalizedRemoteBrowserPoint(
        surface,
        event.clientX,
        event.clientY,
      );
      if (!cursor) {
        return;
      }
      publishCollaborationCursor(cursor);
    };
    containerNode.addEventListener("pointermove", handlePointerMove, { passive: true });
    return () => containerNode.removeEventListener("pointermove", handlePointerMove);
  }, [
    containerNode,
    isOpen,
    publishCollaborationCursor,
    sharedBrowserPageId,
    transportActive,
  ]);

  useEffect(() => {
    if (!isOpen) {
      try {
        rfbRef.current?.disconnect?.();
      } catch {
        // ignore
      }
      cancelReconnect();
      rfbRef.current = null;
    }
  }, [cancelReconnect, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const container = containerNode;
    if (!container || typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(() => {
      const rfb = rfbRef.current;
      if (!rfb) {
        return;
      }
      const rect = container.getBoundingClientRect();
      // A mounted Shared viewer is intentionally hidden while Personal is
      // active. Do not let that display:none transition become a 0x0 remote
      // desktop resize, which can tear down an otherwise healthy RFB session.
      if (rect.width < 1 || rect.height < 1) {
        return;
      }
      try {
        if (sharedBrowserViewportOnly) {
          // The view-only lane never resizes the screen the driver uses.
          applyBrowserViewportMode(rfb, viewportMode, !rfbViewOnlyLaneRef.current);
        } else if (viewportMode === "fit") {
          // noVNC recalculates viewport scaling when this flag is toggled.
          rfb.scaleViewport = false;
          rfb.scaleViewport = true;
        } else {
          applyBrowserViewportMode(rfb, "native");
        }
        const framebuffer = resolveBrowserRfbFramebufferSize({
          logicalWidth: rect.width,
          logicalHeight: rect.height,
          renderScale: rfbRenderScale,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
        });
        applyAdaptiveBrowserRfbEncoding(rfb, {
          framebufferPixels: framebuffer.pixels,
          maxFramebufferPixels: rfbMaxFramebufferPixels,
          renderScale: rfbRenderScale,
          viewportOnly: sharedBrowserViewportOnly,
        });
      } catch {
        // ignore resize recalculation failures
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [
    containerNode,
    isOpen,
    rfbMaxFramebufferPixels,
    rfbRenderScale,
    sharedBrowserViewportOnly,
    viewportMode,
  ]);

  useEffect(() => {
    const rect = containerNode?.getBoundingClientRect();
    const framebuffer = resolveBrowserRfbFramebufferSize({
      logicalWidth: rect?.width ?? window.innerWidth,
      logicalHeight: rect?.height ?? window.innerHeight,
      renderScale: rfbRenderScale,
      maxFramebufferPixels: rfbMaxFramebufferPixels,
    });
    applyAdaptiveBrowserRfbEncoding(rfbRef.current, {
      framebufferPixels: framebuffer.pixels,
      maxFramebufferPixels: rfbMaxFramebufferPixels,
      renderScale: rfbRenderScale,
      viewportOnly: sharedBrowserViewportOnly,
    });
  }, [
    containerNode,
    rfbMaxFramebufferPixels,
    rfbRenderScale,
    sharedBrowserViewportOnly,
  ]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const rfb = rfbRef.current;
    if (!rfb) {
      return;
    }
    try {
      applyBrowserViewportMode(rfb, viewportMode, sharedBrowserViewportOnly && !rfbViewOnlyLane);
    } catch {
      // ignore viewport mode updates when session is reconnecting
    }
  }, [isOpen, rfbViewOnlyLane, sharedBrowserViewportOnly, viewportMode]);

  const streamingFrameReady = useCallback((selector: string) => {
    if (browserDataClearInFlightRef.current) return false;
    transportReady();
    setHasConnectedOnce(true);
    paintedFrameScopeRef.current = frameScope;
    paintedFrameSurfaceRef.current = containerRef.current?.querySelector<HTMLCanvasElement | HTMLVideoElement>(selector) ?? null;
    setFrozenFrameUrl(null);
    if (connectedScopeKey) connectedBrowserSessionScopes.add(connectedScopeKey);
    setStatus("connected");
    return true;
  }, [connectedScopeKey, frameScope, transportReady]);

  const handleCdpScreencastConnected = useCallback(() => {
    if (!streamingFrameReady('[data-testid="shared-browser-cdp-screencast"]')) return;
    runtimeDebugLog("browser-session:cdp-screencast-connected", {
      ...(wsUrl ? browserSessionWsDebugFields(wsUrl) : {}),
      pageId: sharedBrowserPageId,
      metrics: collectBrowserViewerDebugMetrics(containerRef.current),
    });
  }, [sharedBrowserPageId, streamingFrameReady, wsUrl]);

  const handleCdpScreencastDisconnected = useCallback(
    (detail: CdpScreencastDisconnect) => {
      if (!wsUrl) {
        return;
      }
      runtimeDebugLog("browser-session:cdp-screencast-disconnected", {
        ...browserSessionWsDebugFields(wsUrl),
        ...detail,
        retryCount: autoRetryCountRef.current,
        forcedRuntimeId,
      });
      if (fallBackFromViewer(detail.reason)) {
        return;
      }
      if (
        scheduleReconnectAttempt(
          detail.connected ? "disconnect" : "connect_failure",
          wsUrl,
        )
      ) {
        return;
      }
      fail("failed", detail.connected ? "screencast disconnected" : "screencast did not connect");
    },
    [fail, fallBackFromViewer, forcedRuntimeId, scheduleReconnectAttempt, wsUrl],
  );

  const handleCdpScreencastError = useCallback(
    (message: string, fatal: boolean) => {
      runtimeDebugLog("browser-session:cdp-screencast-error", {
        ...(wsUrl ? browserSessionWsDebugFields(wsUrl) : {}),
        message,
        fatal,
      });
      if (!fatal) {
        return;
      }
      if (fallBackFromViewer(message)) {
        return;
      }
      // A lane that failed for good (the input socket closed, a renderer
      // that never became ready) reconnects, within a bound, rather than
      // waiting in "connecting" with nothing on its way.
      const now = Date.now();
      const recent = now - fatalViewerErrorsRef.current.lastAtMs < FATAL_VIEWER_ERROR_WINDOW_MS;
      const pendingReconnect = reconnectTimerRef.current !== null;
      const count = pendingReconnect
        ? fatalViewerErrorsRef.current.count
        : (recent ? fatalViewerErrorsRef.current.count : 0) + 1;
      fatalViewerErrorsRef.current = { count, lastAtMs: now };
      if (count <= MAX_AUTO_CONNECT_RETRIES && scheduleReconnectAttempt("connect_failure", wsUrl ?? "")) {
        return;
      }
      fail("failed", `${SHARED_BROWSER_LOST_CONNECTION_REASON}: ${message}`);
    },
    [fail, fallBackFromViewer, scheduleReconnectAttempt, wsUrl],
  );

  const handleWebRtcConnected = useCallback(() => {
    if (!streamingFrameReady('[data-testid="shared-browser-webrtc"]')) return;
    runtimeDebugLog("browser-session:webrtc-connected", {
      pageId: sharedBrowserPageId,
      metrics: collectBrowserViewerDebugMetrics(containerRef.current),
    });
  }, [sharedBrowserPageId, streamingFrameReady]);

  const handleWebRtcDisconnected = useCallback(
    (detail: WebRtcBrowserDisconnect) => {
      runtimeDebugLog("browser-session:webrtc-disconnected", {
        ...detail,
        forcedRuntimeId,
      });
      if (fallBackFromViewer(detail.reason)) {
        return;
      }
      fail("failed", detail.connected ? "WebRTC video disconnected" : "WebRTC video did not connect");
    },
    [fail, fallBackFromViewer, forcedRuntimeId],
  );

  const handleWebRtcError = useCallback(
    (message: string, fatal: boolean) => {
      runtimeDebugLog("browser-session:webrtc-error", { message, fatal });
      if (!fatal) {
        return;
      }
      if (fallBackFromViewer(message)) {
        return;
      }
      fail("failed", message || "Shared Browser video is unavailable.");
    },
    [fail, fallBackFromViewer],
  );

  // While the view reconnects, its surface keeps what it last drew. That is
  // kept on screen only when it was drawn with the chat's page in front as it
  // is now (`paintedFrameScopeRef`); a picture of another tab, such as
  // another chat's page shown before, is dropped, and only a still of the
  // page in front (frozenFrameUrl, kept for that page alone) stands in.
  const heldPictureIsChats = paintedFrameScopeRef.current === frameScope;
  const liveSurfaceShown = stageDrawsChatPage &&
    (heldPictureIsChats || !(status === "connecting" && displayStatus === "connected"));
  // While Octo drives, the stage shows the page it is on: the live picture
  // (a viewer that may watch, such as RFB's view-only lane), else a still
  // of that same page, else one plain line saying where Octo is. Never an
  // empty black stage.
  const agentPictureShown = (stageShowsPage && Boolean(frozenFrameUrl)) ||
    (liveSurfaceShown && activeSharedBrowserViewerKind !== null && displayStatus === "connected");
  const agentPage = effectiveAgentControlOwner
    ? agentReadingPages.find((page) => page.id === sharedBrowserPageId) ?? agentReadingPages[0] ?? null
    : null;
  // Over a blank stage, or the blank tab a turn of this chat is on its way
  // to: where Octo is going, or that it is working in another chat.
  const agentArrivalNote = viewLive
    ? browserArrivalNote(agentArrival, stageShowsPage ? sharedBrowserActivePage : null,
      effectiveAgentControlOwner?.displayName ?? "Octo", { anotherChatTurn })
    : null;
  // A page that has not arrived yet is one Octo is opening, as the row of
  // pages above says.
  const agentWhereabouts = effectiveAgentControlOwner && viewLive && !agentPictureShown && !agentArrivalNote
    ? agentPage
      ? browserPageAnswered(agentPage)
        ? `${effectiveAgentControlOwner.displayName} is on ${browserReadingHost(agentPage)}`
        : `${effectiveAgentControlOwner.displayName} is opening ${browserReadingHost(agentPage)}…`
      : `${effectiveAgentControlOwner.displayName} is using the browser`
    : null;
  // A blank tab in front, with nobody on the way to a page: the stage says so
  // in its own colours, never with the browser's white blank page. Not a tab
  // listed with no address: it is on its way to a page, which may have
  // arrived already, and a cover over it took the person's first click.
  const blankPageShown = viewLive && stageShowsPage && sharedBrowserActivePage !== null &&
    browserSessionPageIsBlank(sharedBrowserActivePage) && !agentArrivalNote && !agentWhereabouts;
  // A pause that still waits for this person, on a tab the browser no longer
  // lists: the browser stopped, and its tabs went with it. The empty stage
  // says so, and how to start over, rather than only that no page is open.
  const pausedPageClosed = pausedPageId !== null && sharedBrowserChrome !== null && sharedBrowserChrome.resolved &&
    !sharedBrowserChrome.pages.some((page) => page.id === pausedPageId);
  // Around a live page the stage follows the theme like the chrome above it
  // and the composer below: black under a page in light mode read as dark
  // chrome on a phone, where the page leaves bands above and below it.
  // Without this chat's page, use the same neutral surface as other recovery states.
  const viewportSurfaceClass =
    viewLive && stageShowsPage && !agentWhereabouts
      ? BROWSER_LIVE_STAGE_CLASS
      : "bg-slate-100 dark:bg-slate-950";
  // The row of pages Octo reads, with its one Take over, above the stage.
  const readingRowShown = !shouldCollapseDocked && fillContainer && sharedBrowserChrome !== null &&
    viewLive && !anotherChatTurn && effectiveAgentControlOwner !== null && agentReadingPages.length > 0;
  const readingRowCanTakeOver = browserHumanInputOptions.canTakeOver &&
    (!browserHumanInputState.active || browserHumanInputState.busy === "takeover");
  const recoveryRuntimeLimit = error && limitReached ? {
    summary: runtimeSlotSummary,
    blockerProjectCopy,
    busy: runtimeLimitActionBusy,
    onTakeOver: hasTakeoverBlocker ? handleRuntimeLimitTakeover : undefined,
  } : undefined;
  const compactCardBody = shouldCollapseDocked ? compactRecovery ? (
    <BrowserSessionRecovery presentation="compact" viewState={viewState} reason={error}
      runtimeLimit={recoveryRuntimeLimit} onRetry={retryFromNotice} onHide={closeBrowserSession} />
  ) : (
    <Surface
      tone="default"
      radius="2xl"
      shadow="none"
      className="absolute inset-0 flex items-center"
      data-testid="browser-session-collapsed-card"
    >
      <div
        className={[
          "flex w-full items-center justify-between gap-3 p-3",
          shouldUseDesktopDockedCard ? "cursor-pointer" : "",
        ].join(" ")}
        role={shouldUseDesktopDockedCard ? "button" : undefined}
        tabIndex={shouldUseDesktopDockedCard ? 0 : undefined}
        onClick={shouldUseDesktopDockedCard ? expandDockedViewer : undefined}
        onKeyDown={shouldUseDesktopDockedCard ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            expandDockedViewer();
          }
        } : undefined}
      >
        <div className="flex min-w-0 items-center gap-3">
          <Surface tone="muted" radius="xl" shadow="none" className="flex h-10 w-10 flex-none items-center justify-center">
            <Safari className="h-4 w-4" aria-hidden="true" />
          </Surface>
          <div className="min-w-0">
            {collapsedCardMode === "connecting" ? (
              <LoadingStatus>{viewState.sentence}</LoadingStatus>
            ) : <>
              <Text variant="bodyStrong" tone="primary" className="truncate">Browser</Text>
              <Text as="span" variant="caption" tone="success" className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-current" aria-hidden="true" />
                Connected
              </Text>
            </>}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {collapsedCardMode === "connected" ? (
            <IconButton
              variant="ghost"
              size="sm"
              onPress={closeBrowserSession}
              aria-label="Hide browser session"
              title="Hide browser session"
              tone="muted"
              onClick={(event) => event.stopPropagation()}
            >
              <Xmark className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          ) : null}
          <IconButton
            variant="ghost"
            size="sm"
            onPress={() => setFullscreen(true)}
            aria-label="Open browser fullscreen"
            title="Open browser fullscreen"
            onClick={(event) => event.stopPropagation()}
          >
            <Expand className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    </Surface>
  ) : null;

  const renderSessionControls = (actions?: ReactNode) => !shouldCollapseDocked && projectId ? (
    <SharedBrowserSessionControl
      runtimeId={selectedSessionRuntimeId ?? chosenRuntimeId ?? resumeRuntimeId}
      resumeUrl={sessionResumeUrl}
      actions={actions}
      location={locationOptions}
      open={sessionControlsVisible && sessionChooserOpen}
      busy={sessionChoices.scope === selectionScope && sessionChoices.loading}
      candidates={sessionChoices.scope === selectionScope ? sessionChoices.candidates : []}
      error={sessionChoices.scope === selectionScope ? sessionChoices.error : null}
      selectionRequired={status === "selecting"}
      canStart={canControlBrowser && !attachMode}
      onOpenChange={(open) => { setSessionChooserOpen(open && sessionControlsVisible); if (open && sessionControlsVisible) void refreshSessionChoices(); }}
      onChoose={chooseSession}
      onStart={startNewSession}
      onRefresh={() => { void refreshSessionChoices(); startAttempt(); }}
      footer={canClearBrowserData ? <>
        <StudioMenuSeparator />
        <SharedBrowserDataClearAction
          canClear={canClearBrowserData && !browserDataClearInFlight}
          onClearSettled={handleBrowserDataClearSettled}
          onClearStart={handleBrowserDataClearStart}
          projectId={projectId}
          showStatus={onStatus}
          {...(attachMode
            ? {
                confirmation: spaceBusy
                  ? `${CLEAR_SHARED_BROWSER_HOST_DATA_CONFIRMATION} ${CLEAR_SHARED_BROWSER_HOST_DATA_BUSY_NOTE}`
                  : CLEAR_SHARED_BROWSER_HOST_DATA_CONFIRMATION,
                successMessage: CLEAR_SHARED_BROWSER_HOST_DATA_SUCCESS,
              }
            : {})}
        />
      </> : null}
    >
      {sessionControlsVisible && sessionChooserOpen ? <SharedBrowserProfileStatus projectId={projectId} runtimeId={selectedSessionRuntimeId} currentUserId={currentUserId} active /> : null}
    </SharedBrowserSessionControl>
  ) : null;

  // Who controls the browser means something only while it is live, or once
  // its roster is known on a connection (a renderer only the controller may
  // use asks for control there); "Control syncing…" never stands in for it.
  const collaborationControlsShown =
    viewLive || (collaboration.client.state !== null && browserOriginConnection !== null);
  const renderCollaborationControls = (controls: ReactNode) => (
    <SharedBrowserCollaborationControls
      client={collaboration.client}
      compact={sharedBrowserChrome?.compact ?? false}
      localControlOwner={effectiveAgentControlOwner ?? controlOwner}
      onGrantControl={(participantId) => collaboration.grantControl(participantId)}
      onReleaseControl={() => collaboration.releaseControl()}
      onRequestControl={() => collaboration.requestControl()}
      onTakeControl={() => collaboration.takeControl()}
    >
      {controls}
    </SharedBrowserCollaborationControls>
  );

  // The turn that paused on this person's fields or step holds the browser
  // until it ends, and it writes its reply meanwhile, for seconds. Not a
  // newer turn of the chat (they wrote to Octo instead), nor another chat's.
  const pauseRequest = browserHumanInputState.request ? browserHumanInputOptions.request : null;
  const pauseTurnEnding = effectiveAgentControlOwner !== null && pauseRequest !== null && !anotherChatTurn &&
    (controlOwner.kind !== "agent" || controlOwner.runId === pauseRequest.runId);
  // While a pause or take-over waits and Octo has let go, Let Octo continue
  // sits in a row under the toolbar, which a narrow view folds into a menu.
  // A pause's row shows from the pause, while its turn ends.
  const humanInputRowShown = !shouldCollapseDocked && Boolean(humanInputIdentityKey) &&
    browserHumanInputState.active && (effectiveAgentControlOwner === null || pauseTurnEnding);
  const humanInputCanContinue = canLetOctoContinue({ ...browserHumanInputOptions, state: browserHumanInputState });
  // Through a pause this person can end, the toolbar says who it waits for,
  // in the reading row's words for a prompt, until they let Octo continue.
  const pauseWaitsForYou = humanInputRowShown && humanInputCanContinue && pauseAsked;
  const humanInputControls = !shouldCollapseDocked && humanInputIdentityKey
    ? <BrowserHumanInputStatus {...browserHumanInputOptions} state={browserHumanInputState} continueInRow={humanInputRowShown} /> : null;
  const panelContent = renderCollapsedConnectedIntoShelf ? (
    <div aria-hidden="true" className="pointer-events-none h-px w-px overflow-hidden opacity-0">
      <div ref={setContainerElement} className="h-full w-full overflow-hidden" />
    </div>
  ) : (
    <div className={isInlineDocked && !fillContainer ? "flex flex-col" : "flex h-full min-h-0 flex-col"}>
      {!shouldCollapseDocked && !(fillContainer && sharedBrowserChrome) ? (
        <div
          ref={fillContainer ? startingBarToastClearance : undefined}
          data-testid="browser-session-toolbar"
          className={
            fillContainer
              ? "flex min-h-11 items-center justify-between gap-2 border-b border-slate-200 bg-white px-2 py-0.5 dark:border-slate-800 dark:bg-slate-950 sm:px-3"
              : "flex items-center justify-between gap-2 border-b border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-950 sm:px-4"
          }
          data-browser-session-safe-zone="true"
        >
          <div className="flex min-w-0 items-center gap-2">
            {toolbarLeading}
            {!fillContainer ? (
              <>
                <span
                  className="inline-flex h-7 w-7 flex-none items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                  aria-hidden="true"
                >
                  <Safari className="h-4 w-4" aria-hidden="true" />
                </span>
                <Text variant="bodyStrong" tone="primary" className="truncate">
                  Browser
                </Text>
              </>
            ) : null}
            {effectiveAgentControlOwner ? (
              <SharedBrowserControlOwnerPill controlOwner={effectiveAgentControlOwner} />
            ) : quietReattach ? null : (
              <BrowserSessionStatusPill status={displayStatus} view={viewState} waitingForYou={pauseWaitsForYou} />
            )}
            {toolbarLeading || locationOptions ? null : (
              <BrowserIdentityBadge className={fillContainer ? "inline-flex" : "hidden sm:inline-flex"} />
            )}
          </div>
          <div className="flex flex-none items-center gap-2">
            {humanInputControls}
            <span ref={setMobileKeyboardTriggerSlot} className="contents" />
            {renderSessionControls()}
            {!forceViewportFullscreenDocked ? (
              <BrowserExpandButton
                expanded={fullscreen}
                onPress={toggleFullscreen}
              />
            ) : null}
            <IconButton
              variant="ghost"
              size="xs"
              onPress={returnToChat}
              aria-label={returnToChatLabel}
              title={returnToChatLabel}
              tone="muted"
            >
              <Xmark className="h-4 w-4" aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      ) : null}

      {!shouldCollapseDocked && fillContainer && sharedBrowserChrome ? (
        <SharedBrowserChrome
          {...sharedBrowserChrome}
          pages={shownChromePages}
          // Outside live the address field is empty and disabled: the card
          // says why.
          resolved={viewLive && sharedBrowserChrome.resolved}
          historyUserId={currentUserId}
          historyActive={isOpen && transportActive}
          controlOwner={effectiveAgentControlOwner ?? controlOwner}
          interactionEnabled={humanInputEnabled}
          toolbarActions={(compactNavigation) => (
            <>
              {humanInputIdentityKey ? (
                <BrowserHumanInputStatus {...browserHumanInputOptions} state={browserHumanInputState}
                  continueInRow={humanInputRowShown}
                  renderControls={collaborationControlsShown ? renderCollaborationControls : undefined} />
              ) : collaborationControlsShown ? renderCollaborationControls(null) : null}
              <span ref={setMobileKeyboardTriggerSlot} className="contents" />
              {renderSessionControls(sharedBrowserChrome.compact ? <>
                {compactNavigation}
                {!forceViewportFullscreenDocked ? <BrowserExpandButton expanded={fullscreen} showLabel
                  onPress={() => { setSessionChooserOpen(false); toggleFullscreen(); }} /> : null}
              </> : null)}
              {!projectId ? compactNavigation : null}
              {!forceViewportFullscreenDocked && (!sharedBrowserChrome.compact || !projectId) ? (
                <BrowserExpandButton expanded={fullscreen} onPress={toggleFullscreen} />
              ) : null}
            </>
          )}
          toolbarLeading={toolbarLeading}
          toolbarStatus={quietReattach ? null : (
            <span className={sharedBrowserChrome.compact ? "sr-only" : undefined}>
              <BrowserSessionStatusPill status={displayStatus} view={viewState} waitingForYou={pauseWaitsForYou} />
            </span>
          )}
        />
      ) : null}

      {readingRowShown && effectiveAgentControlOwner ? (
        <BrowserReadingRow
          pages={agentReadingPages}
          agentName={effectiveAgentControlOwner.displayName}
          // The prompt sheet below asks this viewer, who can answer it.
          waitingForYou={sharedBrowserApprovalRequest !== null}
          canTakeOver={readingRowCanTakeOver}
          takingOver={browserHumanInputState.busy === "takeover"}
          // The toolbar's take-over controls already say why a take-over failed.
          error={humanInputIdentityKey ? null : browserHumanInputState.error}
          onTakeOver={() => void browserHumanInputState.takeOver()}
        />
      ) : null}
      {humanInputRowShown && (browserHumanInputState.request || humanInputCanContinue) ? (
        // Outside the toolbar, which a narrow view folds into a menu: the
        // person reads the note before they sign in, and lets Octo continue
        // from here at every width.
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 border-b border-slate-200 px-3 py-1 dark:border-slate-800"
          data-browser-session-safe-zone="true" data-testid="browser-human-input-row">
          {browserHumanInputState.request && browserHumanInputState.request.kind !== "cookies" ? (
            <Text as="p" variant="caption" tone="muted" role="status" className="min-w-0 flex-1"
              data-testid="browser-human-input-sign-in-note">
              {signInNote}
            </Text>
          ) : null}
          <BrowserHumanInputContinue {...browserHumanInputOptions} state={browserHumanInputState} turnEnding={pauseTurnEnding} />
        </div>
      ) : null}
      <div
        key="shared-browser-viewport"
        data-testid="browser-session-viewport"
        className={
          fillContainer
            ? sharedBrowserChrome
              ? `relative flex min-h-0 flex-1 items-center justify-center overflow-hidden ${viewportSurfaceClass}`
              : `relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2 ${viewportSurfaceClass}`
            : isInlineDocked
            ? [
                "flex flex-none justify-center px-3 sm:px-4",
                shouldCollapseDocked
                  ? "bg-transparent py-2.5"
                  : dockedLayout.compact
                    ? "bg-transparent py-2 pb-1.5"
                    : "bg-transparent py-2 pb-2",
              ].join(" ")
            : `relative flex-1 ${viewportSurfaceClass}`
        }
      >
        <div
          className={
            fillContainer
              ? sharedBrowserChrome
                ? "relative h-full w-full overflow-hidden"
                : "relative h-full w-full overflow-hidden rounded-lg"
              : isInlineDocked
              ? shouldCollapseDocked
                ? "relative min-w-0 w-full"
                : "relative w-full overflow-hidden rounded-none border-0 bg-transparent shadow-none"
              : "relative h-full w-full"
          }
          style={
            fillContainer
              ? undefined
              : isInlineDocked
              ? {
                  ...(shouldCollapseDocked
                    ? {
                        // Recovery copy and touch actions determine their own height.
                        height: compactRecovery ? undefined : `${dockedStageHeight}px`,
                        maxWidth: `${dockedStageMaxWidth}px`,
                      }
                    : {
                        width: "100%",
                        maxWidth: `${dockedStageMaxWidth}px`,
                        aspectRatio: `${DOCKED_BROWSER_ASPECT_RATIO}`,
                      }),
                }
              : undefined
          }
          data-testid={isInlineDocked ? "browser-session-stage" : undefined}
          data-shared-browser-viewer={activeSharedBrowserViewerKind ?? "unsupported"}
          data-human-input-enabled={humanInputEnabled ? "true" : "false"}
        >
          {!shouldCollapseDocked && agentArrivalNote ? <BrowserSessionArrival note={agentArrivalNote} /> : null}
          {!shouldCollapseDocked && agentWhereabouts ? (
            <div
              className="absolute inset-0 flex items-center justify-center p-4 text-center"
              data-testid="browser-session-agent-whereabouts"
              role="status"
            >
              <Text variant="body" tone="muted">{agentWhereabouts}</Text>
            </div>
          ) : null}
          {frozenFrameUrl && stageShowsPage ? (
            <img
              alt=""
              aria-hidden="true"
              className={`absolute inset-0 h-full w-full object-contain ${BROWSER_LIVE_STAGE_CLASS}`}
              data-testid="browser-session-frozen-frame"
              src={frozenFrameUrl}
            />
          ) : null}
          <div
            ref={setContainerElement}
            style={mobileKeyboardOccupiedHeight > 0 ? { bottom: mobileKeyboardOccupiedHeight } : undefined}
            className={[
              shouldCollapseDocked
                ? "absolute inset-0 overflow-hidden opacity-0 pointer-events-none"
                : viewportMode === "native"
                  ? "absolute inset-0 overflow-auto touch-pan-x touch-pan-y touch-pinch-zoom"
                  : "absolute inset-0 overflow-hidden",
              frozenFrameUrl ? "opacity-0" : "",
              // Its viewer is connected only while the stage draws the chat's
              // page (stageDrawsChatPage); it stays hidden while it holds no
              // picture of that page yet.
              liveSurfaceShown ? "" : "invisible",
            ].join(" ")}
          >
            {resolvedSharedBrowserViewerKind === "webrtc" && webRtcConnection ? (
              <WebRtcBrowserViewer
                offerUrl={webRtcConnection.offerUrl}
                inputWsUrl={webRtcConnection.inputWsUrl}
                inputAvailable={canControlBrowser}
                accessToken={webRtcConnection.accessToken}
                connectionGeneration={connectAttempt}
                iceServers={webRtcIceServers}
                relayOnly={webRtcRelayOnly}
                renderScale={rfbRenderScale}
                active={
                  transportActive &&
                  liveSurfaceShown &&
                  webRtcInputTargetsActivePage(
                    webRtcConnection.pageId,
                    sharedBrowserConnectionPageId,
                  )
                }
                inputEnabled={
                  stageInputEnabled &&
                  webRtcInputTargetsActivePage(
                    webRtcConnection.pageId,
                    sharedBrowserConnectionPageId,
                  )
                }
                onConnected={handleWebRtcConnected}
                onDisconnected={handleWebRtcDisconnected}
                onTransportError={handleWebRtcError}
              />
            ) : null}
            {resolvedSharedBrowserViewerKind === "cdp-screencast" && wsUrl ? (
              <CdpScreencastViewer
                wsUrl={wsUrl}
                inputWsUrl={browserInputWsUrl}
                inputAvailable={canControlBrowser}
                inputAuthorityKey={inputAuthorityKey}
                connectionGeneration={connectAttempt}
                active={transportActive && liveSurfaceShown}
                inputEnabled={stageInputEnabled}
                onConnected={handleCdpScreencastConnected}
                onDisconnected={handleCdpScreencastDisconnected}
                onTransportError={handleCdpScreencastError}
              />
            ) : null}
          </div>
          {!shouldCollapseDocked && displayStatus === "connected" && stageShowsPage ? (
            <>
              {remoteController && transportActive ? (
                <div
                  className="pointer-events-none absolute inset-0 z-10"
                  data-testid={remoteController.kind === "agent" ? "shared-browser-agent-control-overlay" : "shared-browser-participant-control-overlay"}
                >
                  <RemoteControlSurface controller={remoteController.displayName} working={!browserHumanInputState.active}
                    // One Take over: the reading row's, when it shows one.
                    onTakeOver={browserHumanInputOptions.canTakeOver &&
                      !(remoteController.kind === "agent" && readingRowShown && readingRowCanTakeOver)
                      ? browserHumanInputState.requestTakeOver : undefined} />
                </div>
              ) : null}
              <BrowserCursorOverlay
                containerRef={containerRef}
                latestClick={browserLatestClick}
                renderScale={rfbRenderScale}
              />
              <SharedBrowserParticipantPointers
                activePageId={sharedBrowserPageId}
                containerRef={containerRef}
                participants={collaboration.client.state?.participants ?? []}
                selfParticipantId={collaboration.client.participantId}
              />
              {effectiveAgentControlOwner ? <ActionTicker actions={agentTurnActions} /> : null}
              <RemoteBrowserMobileKeyboard
                enabled={
                  stageInputEnabled && activeSharedBrowserViewerKind !== "rfb"
                }
                triggerPortalTarget={mobileKeyboardTriggerSlot}
                onMessage={dispatchMobileBrowserInput}
                onOccupiedHeightChange={setMobileKeyboardOccupiedHeight}
              />
            </>
          ) : null}
          {!shouldCollapseDocked && blankPageShown ? (
            <div
              className="absolute inset-0 flex items-center justify-center bg-slate-100 p-4 text-center dark:bg-slate-950"
              data-testid="browser-session-blank-page"
            >
              <Text variant="body" tone="muted" className="max-w-sm">
                {pausedPageClosed
                  ? "The page Octo paused on is no longer open in Instafy's browser. Send your request again to start over."
                  : "No page open"}
              </Text>
            </div>
          ) : null}
          {!shouldCollapseDocked && viewLive && !stageShowsPage && !anotherChatTurn &&
            !agentArrivalNote && !agentWhereabouts && chatTabOpening ? (
            <BrowserSessionRecovery
              viewState={{
                kind: chatTabOpening.pending ? "opening" : "failed",
                sentence: chatTabOpening.pending ? "Opening this chat’s tab…" : chatTabOpening.error,
                action: chatTabOpening.pending ? null : "Try again",
              }}
              reason={chatTabOpening.error}
              onRetry={chatTabOpening.onRetry}
            />
          ) : null}
          {reconnectingNoteShown ? <BrowserSessionReconnecting /> : null}
          {/* Where Octo is going, or that it is on a site, already says what the stage waits for. */}
          {firstPictureOpeningShown && !agentArrivalNote && !agentWhereabouts ? (
            <BrowserSessionRecovery reason={null} onRetry={retryConnection}
              viewState={hostedBrowserViewState({ status: "connecting", failure: null, hasConnection: true, machineStartSlow, browserRestarting })} />
          ) : null}
          {compactCardBody}
          {!shouldCollapseDocked && displayStatus !== "selecting" && !viewLive && !quietReattach ? (
            <BrowserSessionRecovery viewState={viewState} reason={error}
              runtimeLimit={recoveryRuntimeLimit} onRetry={retryFromNotice} />
          ) : null}
          {!shouldCollapseDocked && sharedBrowserApprovalRequest ? (
            <SharedBrowserApprovalPrompt
              active={transportActive}
              agentName={effectiveAgentControlOwner?.displayName ?? "Octo"}
              error={sharedBrowserApproval.error}
              onDecision={(decision) => {
                // The prompt this sheet shows, not whatever was polled since.
                void sharedBrowserApproval.decide(decision, sharedBrowserApprovalRequest.approvalId);
              }}
              request={sharedBrowserApprovalRequest}
              submitting={sharedBrowserApproval.submitting}
            />
          ) : null}
        </div>
      </div>
    </div>
  );

  if (presentation === "docked") {
    if (!isOpen) {
      return null;
    }

    if (renderFullscreen) {
      return (
        <StudioDialogModal
          isOpen={isOpen}
          onOpenChange={(open) => {
            if (!open && !forceViewportFullscreenDocked) setFullscreen(false);
            else onOpenChange(open);
          }}
          isDismissable
          dialogAriaLabel="Browser session"
          className={fullscreenOverlayClassName}
          style={expandedViewportStyle}
          modalClassName={fullscreenModalClassName}
          dialogClassName={fullscreenDialogClassName}
          data-testid="browser-session-modal"
        >
          {panelContent}
        </StudioDialogModal>
      );
    }

    return (
      <section
        aria-label="Browser session"
        ref={dockedRootRef}
        className={
          fillContainer
            ? "flex h-full w-full flex-col overflow-hidden bg-white dark:bg-slate-950"
            : shouldCollapseDocked
              ? "w-full"
              : "mx-auto w-full overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-950"
        }
        style={
          fillContainer || shouldCollapseDocked
            ? undefined
            : {
                maxWidth: `${dockedStageMaxWidth}px`,
              }
        }
        data-testid="browser-session-modal"
      >
        {panelContent}
      </section>
    );
  }

  return (
    <StudioDialogModal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      dialogAriaLabel="Browser session"
      className={fullscreen ? fullscreenOverlayClassName : undefined}
      style={fullscreen ? expandedViewportStyle : undefined}
      modalClassName={fullscreen ? fullscreenModalClassName : modalClassName}
      dialogClassName={fullscreen ? fullscreenDialogClassName : "h-full"}
      data-testid="browser-session-modal"
    >
      {panelContent}
    </StudioDialogModal>
  );
}
