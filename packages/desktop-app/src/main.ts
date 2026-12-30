import { createDesktopNotificationPresenter, type DesktopNotificationPayload } from "./desktopNotifications";
import { registerStudioWindow, getStudioWindow, getStudioWindows, focusMainWindow, loadStudioDocument, sendStudioLink } from "./desktopWindows";
import {
  STUDIO_LOCATION_PROMPT,
  createStudioPermissionHandlers,
  parseStoredStudioLocationConsent,
  type StoredStudioLocationConsent,
  type StudioLocationPermissionState,
} from "./studioPermissions";
import { BrowserWindow, Menu, Notification, Tray, app, dialog, ipcMain, nativeImage, nativeTheme, net, powerMonitor, shell } from "electron";
import { spawn } from "node:child_process";
import { MacComputerUse } from "./macComputerUse";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  startDesktopRuntime,
  stopDesktopRuntime,
  type DesktopRuntimeHandle,
  type StartDesktopRuntimeOptions,
} from "@instafy/desktop-runtime-agent";
import {
  SERIAL_HARDWARE_PROVIDER_DESCRIPTOR,
  SERIAL_HARDWARE_PROVIDER_ID,
  type LocalHardwareIoActionRunRequest,
  type LocalHardwareIoActionRunResult,
  type LocalHardwareIoOpportunityListResult,
  type SerialPortListResult,
  type SerialPortProbeResult,
} from "@instafy/sdk/hardware-provider";
import {
  listHardwareIoOpportunities,
  listHardwareSerialPorts,
  probeHardwareSerialPort,
  runHardwareIoAction,
} from "@instafy/sdk/hardware-node";
import { desktopLog, installDesktopLogging } from "./logging";
import { showDesktopUpdateProgress } from "./desktopUpdateWindow";
import { externalBrowserUrl } from "./externalUrls";
import {
  createHeldDesktopAuthCallback,
  findInstafyDesktopDeepLinkArg,
  INSTAFY_DESKTOP_PROTOCOL,
  resolveDesktopDeepLinkTargetUrl,
  isDesktopAuthCallbackDeepLink,
} from "./deepLinks";
import {
  createBluetoothSelectionCoordinator,
  summarizeBluetoothDevices,
  type ElectronBluetoothDeviceDescriptor,
} from "./bluetoothSelection";
import {
  desktopUpdaterStatus,
  isDesktopUpdaterReadyToInstall,
  performDesktopUpdaterInstallAfterQuitApproved,
  checkForDesktopUpdatesInteractively,
  offerAutomaticDesktopUpdates,
  setAutomaticDesktopUpdates,
  startDesktopUpdater,
  triggerDesktopUpdaterCheck,
  triggerDesktopUpdaterDownload,
  triggerDesktopUpdaterInstall,
} from "./updater";
import {
  CURRENT_DESKTOP_EXTENSION_REGISTRY,
} from "./currentDesktopFeatureComposition";
import {
  desktopRuntimeLaunchGrantsEqual,
  desktopRuntimeLaunchGrantsForStart,
  desktopRuntimeLaunchGrantsHeld,
  hasNonJoinerFormatCharacter,
  invokeDesktopExtensionWithLaunchGrants,
  type DesktopExtensionConsentBackend,
  type DesktopExtensionDialogs,
  type DesktopExtensionHost,
  type DesktopRuntimeResolvedLaunchGrant,
} from "./desktopExtensionRegistry";
import {
  DESKTOP_RUNTIME_PROCESS_EXIT_REASON,
  DesktopRuntimeHttpError,
  assertDesktopRuntimeResumed,
  buildConsentChangeRestartOptions,
  buildDesktopRuntimeDrainUrl,
  buildDesktopRuntimeResumeUrl,
  buildDesktopRuntimeStopUrl,
  canResumeDesktopRuntimeAfterFailedQuit,
  confirmDesktopRuntimeReplacement,
  createDesktopQuitWaitControl,
  desktopRuntimeExitedByItself,
  desktopRuntimeExitedForDeletedSpace,
  projectToResume,
  readDesktopRuntimeActiveJobCount,
  resolveRefreshedDesktopRuntimeAccessToken,
  resolveDesktopRuntimeControllerCredentialAction,
  resolveDesktopRuntimeLaunchGrantUserId,
  runDesktopRuntimeExitCleanup,
  type DesktopRuntimeControllerCredentialMode,
  type DesktopRuntimeControllerCredentialProvenance,
  type DesktopRuntimeReplacementDecision,
  type DesktopRuntimeUpdateResume,
  type DesktopWorkspaceResume,
  workspaceResumeHint,
  withRefreshedDesktopRuntimeAccess,
  withDesktopRuntimeTimeout,
} from "./desktopRuntimeActivity";
import { createDesktopVoiceHostSupervisor } from "./speechHostSupervisor";
import { createDesktopSpeechTunnelSupervisor, type DesktopSpeechTunnelStartOptions } from "./speechTunnelSupervisor";
import {
  PersonalBrowserHost,
  type PersonalBrowserReleaseLease,
  type PersonalBrowserStatus,
} from "./personalBrowserHost";
import { createFileTeammateActivityStore } from "./personalBrowserTeammateActivity";
import {
  PERSONAL_BROWSER_SEARCH_ENGINES,
  searchAddress,
  searchChoice,
  selectedSearchEngine,
} from "./personalBrowserSearch";
import {
  isPersonalBrowserFeatureEnabled,
} from "./personalBrowserSecurity";
import {
  resolveSmokeParentWatchdogConfig,
  startSmokeParentWatchdog,
} from "./smokeParentWatchdog";
import {
  connectDefaultCodexCredential,
  getDefaultCodexAuthJsonStatus,
  normalizeVisibleInstafySession,
  type DesktopCodexCredentialConnectRequest,
  type DesktopCodexVisibleSession,
  type DesktopInstafySessionIdentity,
} from "./codexCredentialBridge";
import {
  assertDesktopControllerStartSessionBinding,
  resolveDesktopControllerStartBoundUserId,
  resolveDesktopControllerStartCredentialProvenance,
  resolveTrustedDesktopControllerForExtension,
  resolveTrustedDesktopControllerForStart,
} from "./desktopControllerTrust";
import { resolveVerifiedBundledRuntimeAgent } from "./bundledRuntimeAgent";
import {
  attestPersonalBrowserIdentity,
  resolvePersonalBrowserRuntimeConnection,
  type PersonalBrowserProfile,
} from "./personalBrowserIdentity";
import { createPrivateKey, isPrivateKeyRequest, type PrivateKeySaveResult } from "./privateKeySave";

type DesktopRuntimeResumeRequest =
  | { resumeAfterUpdate: true; controllerUrl: string }
  | { restoreWorkspace: true; projectId: string; controllerUrl: string; handoffId?: string };

type DesktopRuntimeStartRequest = {
  projectId: string;
  controllerUrl: string;
  controllerAccessToken: string;
  controllerCredentialMode?: DesktopRuntimeControllerCredentialMode;
  proxyBaseUrl?: string;
  displayName?: string;
  workspaceDir?: string;
  runtimeBinaryPath?: string;
  enablePersonalBrowser?: boolean;
  personalBrowserOwnerId?: string;
};

type DesktopRuntimeStartResponse = {
  pid: number;
  logFilePath?: string;
  runtimeId?: string;
};

type DesktopSpeechTunnelStartRequest = DesktopSpeechTunnelStartOptions & {
  waitForReady?: boolean;
};

type DesktopVoiceHostBootstrapRequest = {
  action?: "check" | "install_transcription" | "remove_transcription";
  dryRun?: boolean;
};

type DesktopVoiceHostSetEnabledRequest = {
  enabled?: boolean;
};

type DesktopExtensionInvokeRequest = {
  extensionId?: unknown;
  method?: unknown;
  payload?: unknown;
  /** The renderer's controller; the shell's trust policy decides whether a method sees it. */
  controllerUrl?: unknown;
};

const DEFAULT_PROD_URL = "https://prod.instafy.dev/studio";
const DEFAULT_DEV_URL = "http://127.0.0.1:5173/studio";

const READ_VISIBLE_SUPABASE_SESSION_SCRIPT = `
  (async () => {
    const client = globalThis.__INSTAFY_SUPABASE__;
    if (!client?.auth || typeof client.auth.getSession !== "function") {
      return null;
    }
    let result = await client.auth.getSession();
    let session = result?.data?.session ?? null;
    const expiresAt = Number(session?.expires_at ?? 0);
    if (
      session &&
      Number.isFinite(expiresAt) &&
      expiresAt * 1000 - Date.now() < 60000 &&
      typeof client.auth.refreshSession === "function"
    ) {
      result = await client.auth.refreshSession();
      session = result?.data?.session ?? null;
    }
    if (!session) {
      return null;
    }
    return {
      accessToken: typeof session.access_token === "string" ? session.access_token : "",
      userId: typeof session.user?.id === "string" ? session.user.id : "",
      expiresAt: Number(session.expires_at ?? 0),
      email: typeof session.user?.email === "string" ? session.user.email : "",
    };
  })()
`;

async function resolveVisibleSupabaseSession(
  event: Electron.IpcMainInvokeEvent,
): Promise<DesktopCodexVisibleSession | null> {
  const callerFrame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  if (
    !callerFrame ||
    callerFrame.processId !== mainFrame.processId ||
    callerFrame.routingId !== mainFrame.routingId
  ) {
    throw new Error("Desktop credential requests must come from the active top-level app.");
  }
  const value = await mainFrame.executeJavaScript(
    READ_VISIBLE_SUPABASE_SESSION_SCRIPT,
  );
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  return {
    accessToken:
      typeof record.accessToken === "string" ? record.accessToken : undefined,
    userId: typeof record.userId === "string" ? record.userId : undefined,
    expiresAt:
      typeof record.expiresAt === "number" ? record.expiresAt : undefined,
    email: typeof record.email === "string" ? record.email : undefined,
  };
}

type DesktopAppConfig = {
  automaticUpdates?: boolean;
  resumeAfterUpdate?: DesktopRuntimeUpdateResume;
  reopenWorkspace?: DesktopWorkspaceResume;
  runtimeBinaryPath?: string;
  workspaceDir?: string;
  /** Per-space bring-your-own-folder bindings keyed by space/project id. */
  projectWorkspaceDirs?: Record<string, string>;
  desktopVoiceHostEnabled?: boolean;
  desktopHardwareHostId?: string;
  /** The one-time answer to "Allow Instafy to use your location?". */
  studioLocationConsent?: StoredStudioLocationConsent;
  /** The engine the Personal Browser's address bar searches with (an id from the skill's list). */
  personalBrowserSearchEngine?: string;
  /**
   * Feature modules' consent records, by module, controller origin and
   * Instafy user. They stay in this file and are never sent anywhere.
   */
  desktopExtensionConsents?: unknown;
};

type DesktopLocalHardwareHostStatus = {
  runtimeHostId: string;
  runtimeHostLabel: string;
  platform: string;
  providerIds: string[];
  supportedCapabilities: string[];
};

const CONFIG_FILENAME = "desktop-config.json";

installDesktopLogging();

function readArgValue(flagName: string): string | null {
  for (const rawArg of process.argv.slice(1)) {
    if (rawArg === flagName) {
      return "";
    }
    if (rawArg.startsWith(`${flagName}=`)) {
      const value = rawArg.slice(flagName.length + 1).trim();
      return value.length > 0 ? value : "";
    }
  }
  return null;
}

function parseBooleanOverride(value: string | null | undefined): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function resolveDesktopUserDataDir(): string | null {
  const explicitEnv = process.env.INSTAFY_DESKTOP_USER_DATA_DIR?.trim();
  if (explicitEnv) {
    return path.resolve(explicitEnv);
  }
  const explicitArg = readArgValue("--instafy-user-data-dir");
  if (typeof explicitArg === "string" && explicitArg.trim().length > 0) {
    return path.resolve(explicitArg.trim());
  }
  return null;
}

function shouldAllowMultipleInstances(): boolean {
  if (parseBooleanOverride(process.env.INSTAFY_DESKTOP_ALLOW_MULTIPLE_INSTANCES)) {
    return true;
  }
  return process.argv.includes("--allow-multiple-instances");
}

function shouldUseFakeMediaDevices(): boolean {
  if (parseBooleanOverride(process.env.INSTAFY_DESKTOP_FAKE_MEDIA)) {
    return true;
  }
  return process.argv.includes("--instafy-fake-media");
}

const desktopUserDataDir = resolveDesktopUserDataDir();
if (desktopUserDataDir) {
  fs.mkdirSync(desktopUserDataDir, { recursive: true });
  app.setPath("userData", desktopUserDataDir);
}

const smokeParentWatchdogConfig = resolveSmokeParentWatchdogConfig(
  process.env.INSTAFY_DESKTOP_SMOKE_PARENT_PID,
  process.env.INSTAFY_DESKTOP_SMOKE_RECOVERY_MARKER,
  readArgValue("--instafy-smoke-recovery-marker"),
  process.env.INSTAFY_DESKTOP_SMOKE_RECOVERY_ROOT,
  desktopUserDataDir,
);
const stopSmokeParentWatchdog = smokeParentWatchdogConfig
  ? startSmokeParentWatchdog(smokeParentWatchdogConfig, {
      onParentLost: () => {
        desktopLog("warn", "[instafy-desktop] smoke parent exited; closing disposable app");
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) {
            window.destroy();
          }
        }
        app.exit(0);
      },
    })
  : () => {};

if (shouldUseFakeMediaDevices()) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
}

registerDesktopDeepLinkProtocol();

function normalizeStartUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      parsed.pathname = "/studio";
    }
    return parsed.toString();
  } catch (_error) {
    return value;
  }
}

function getStartUrl() {
  const explicitUrl = process.env.INSTAFY_APP_URL?.trim();
  if (explicitUrl) {
    return normalizeStartUrl(explicitUrl);
  }

  const explicitArg = readArgValue("--instafy-app-url");
  if (typeof explicitArg === "string" && explicitArg.trim().length > 0) {
    return normalizeStartUrl(explicitArg.trim());
  }

  if (app.isPackaged) {
    return DEFAULT_PROD_URL;
  }

  return DEFAULT_DEV_URL;
}

function registerDesktopDeepLinkProtocol() {
  try {
    const defaultApp = (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp === true;
    if (defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(INSTAFY_DESKTOP_PROTOCOL, process.execPath, [
        path.resolve(process.argv[1] ?? ""),
      ]);
      return;
    }
    app.setAsDefaultProtocolClient(INSTAFY_DESKTOP_PROTOCOL);
  } catch (error) {
    desktopLog("warn", "[instafy-desktop] deep-link-protocol-registration-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function getAllowedOrigin(): string {
  return new URL(getStartUrl()).origin;
}

function assertAllowedCaller(event: Electron.IpcMainInvokeEvent): string {
  const callerUrl = event.senderFrame?.url ?? event.sender?.getURL?.() ?? "";
  if (!callerUrl) {
    throw new Error("Missing caller URL for desktop IPC request.");
  }
  const callerOrigin = new URL(callerUrl).origin;
  const allowedOrigin = getAllowedOrigin();
  if (callerOrigin !== allowedOrigin) {
    throw new Error(`Blocked desktop IPC request from origin ${callerOrigin}.`);
  }
  return callerUrl;
}

type StudioRendererGenerationLease = {
  webContentsId: number;
  generation: number;
  frameProcessId: number;
  frameRoutingId: number;
};

type StudioRendererGenerationState = {
  generation: number;
  acceptsIpc: boolean;
  listensForStudioLinks?: boolean;
  restartBlocked?: boolean;
};

const studioRendererGenerations = new Map<number, StudioRendererGenerationState>();

function advanceStudioRendererGeneration(webContentsId: number) {
  const current = studioRendererGenerations.get(webContentsId);
  studioRendererGenerations.set(
    webContentsId,
    { generation: (current?.generation ?? 0) + 1, acceptsIpc: false },
  );
}

function acceptStudioRendererGeneration(webContentsId: number) {
  const current = studioRendererGenerations.get(webContentsId);
  if (!current) {
    return;
  }
  studioRendererGenerations.set(webContentsId, { ...current, acceptsIpc: true });
}

function captureStudioRendererGeneration(
  event: Electron.IpcMainInvokeEvent,
): StudioRendererGenerationLease {
  const webContentsId = event.sender.id;
  const senderFrame = event.senderFrame;
  const state = studioRendererGenerations.get(webContentsId);
  if (!senderFrame || !state?.acceptsIpc) {
    throw new Error("Studio renderer is no longer active.");
  }
  return {
    webContentsId,
    generation: state.generation,
    frameProcessId: senderFrame.processId,
    frameRoutingId: senderFrame.routingId,
  };
}

function studioRendererGenerationIsCurrent(lease: StudioRendererGenerationLease): boolean {
  const window = BrowserWindow.getAllWindows().find(
    (candidate) => candidate.webContents.id === lease.webContentsId,
  );
  const state = studioRendererGenerations.get(lease.webContentsId);
  if (!window || !state?.acceptsIpc || state.generation !== lease.generation) {
    return false;
  }
  const frame = window.webContents.mainFrame;
  return (
    frame.processId === lease.frameProcessId &&
    frame.routingId === lease.frameRoutingId
  );
}

function assertStudioRendererGenerationCurrent(lease: StudioRendererGenerationLease) {
  if (!studioRendererGenerationIsCurrent(lease)) {
    throw new Error("Studio renderer changed while Personal Browser work was queued.");
  }
}

function resolveDefaultWorkspaceDir(): string {
  return path.join(os.homedir(), ".instafy", "workspace");
}

function resolveLogFilePath(projectId: string): string {
  const safe = projectId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(app.getPath("logs"), `runtime-agent-${safe}.log`);
}

function readConfig(): DesktopAppConfig {
  try {
    const raw = fs.readFileSync(path.join(app.getPath("userData"), CONFIG_FILENAME), "utf8");
    const parsed = JSON.parse(raw) as DesktopAppConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfig(next: DesktopAppConfig) {
  const filePath = path.join(app.getPath("userData"), CONFIG_FILENAME);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");
}

const desktopExtensionConsents: DesktopExtensionConsentBackend = Object.freeze({
  read: () => readConfig().desktopExtensionConsents,
  write: (data) => {
    writeConfig({ ...readConfig(), desktopExtensionConsents: data });
  },
});

// Studio's session has no permission handler by default, and Electron then
// grants everything -- including geolocation to any page framed inside Studio.
// One handler set, shared by every Studio window, so a question already open
// is never asked twice. See studioPermissions.ts for the policy.
const studioPermissionHandlers = createStudioPermissionHandlers<Electron.WebContents>({
  getStudioOrigin: () => getAllowedOrigin(),
  isStudioContents: (contents) =>
    Boolean(contents) && getStudioWindows().some((window) => window.webContents === contents),
  readConsent: () => parseStoredStudioLocationConsent(readConfig().studioLocationConsent),
  writeConsent: (consent) => {
    const next = { ...readConfig() };
    if (consent) {
      next.studioLocationConsent = consent;
    } else {
      delete next.studioLocationConsent;
    }
    writeConfig(next);
  },
  askUser: async (contents) => {
    const window = BrowserWindow.fromWebContents(contents);
    const options: Electron.MessageBoxOptions = {
      type: "question",
      buttons: [STUDIO_LOCATION_PROMPT.allowLabel, STUDIO_LOCATION_PROMPT.denyLabel],
      defaultId: 0,
      cancelId: 1,
      message: STUDIO_LOCATION_PROMPT.message,
      detail: STUDIO_LOCATION_PROMPT.detail,
    };
    const result = window && !window.isDestroyed()
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return result.response === 0;
  },
  // macOS asks the person itself (Location Services, with Instafy's usage
  // string), so the app's own question would be a second prompt for the same thing.
  systemAsks: process.platform === "darwin",
  log: (event, payload) => desktopLog("info", `[instafy-desktop] ${event}`, payload),
});

function installStudioPermissionHandlers(window: BrowserWindow) {
  const studioSession = window.webContents.session;
  studioSession.setPermissionRequestHandler(studioPermissionHandlers.requestHandler);
  studioSession.setPermissionCheckHandler(studioPermissionHandlers.checkHandler);
}

function describeStudioLocationPermission(state: StudioLocationPermissionState): string {
  if (state === "granted") return "Instafy can use your location.";
  if (state === "denied") return "Instafy is not allowed to use your location.";
  if (state === "system") return "macOS decides whether Instafy can use your location.";
  return "Instafy will ask the first time a site wants your location.";
}

async function showStudioLocationPermissionDialog() {
  const state = studioPermissionHandlers.locationPermissionState();
  const window = getStudioWindow();
  const options: Electron.MessageBoxOptions = state === "ask"
    ? { type: "info", buttons: ["OK"], message: describeStudioLocationPermission(state) }
    : {
        type: "info",
        buttons: ["Reset", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        message: describeStudioLocationPermission(state),
        detail: "Reset to be asked again the next time a site wants your location.",
      };
  if (state === "system") {
    const systemOptions: Electron.MessageBoxOptions = {
      type: "info",
      buttons: ["OK"],
      message: describeStudioLocationPermission(state),
      detail: "macOS asks the first time a site wants it. Change it in System Settings → Privacy & Security → Location Services.",
    };
    if (window) await dialog.showMessageBox(window, systemOptions);
    else await dialog.showMessageBox(systemOptions);
    return;
  }
  const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  if (state !== "ask" && result.response === 0) {
    studioPermissionHandlers.resetLocationPermission();
  }
}

function getShortHostname(): string {
  return os.hostname().split(".")[0]?.trim() || os.hostname();
}

function isMachineGeneratedHostname(value: string): boolean {
  const normalized = value.trim();
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      normalized,
    ) ||
    /^[0-9a-f-]{20,}$/i.test(normalized)
  );
}

function getDesktopHardwareHostLabel(platform = os.platform()): string {
  const hostname = getShortHostname();
  if (!hostname || isMachineGeneratedHostname(hostname)) {
    if (platform === "darwin") {
      return "This Mac";
    }
    if (platform === "win32") {
      return "This PC";
    }
    return "This computer";
  }
  return `Desktop on ${hostname}`;
}

function resolveDesktopHardwareHostId(config: DesktopAppConfig = readConfig()): string {
  const existing = config.desktopHardwareHostId?.trim();
  if (existing) {
    return existing;
  }
  const nextId = `desktop-${randomUUID()}`;
  writeConfig({ ...config, desktopHardwareHostId: nextId });
  return nextId;
}

function getDesktopLocalHardwareHostStatus(): DesktopLocalHardwareHostStatus {
  const platform = os.platform();
  return {
    runtimeHostId: resolveDesktopHardwareHostId(),
    runtimeHostLabel: getDesktopHardwareHostLabel(platform),
    platform,
    providerIds: [SERIAL_HARDWARE_PROVIDER_ID],
    supportedCapabilities: SERIAL_HARDWARE_PROVIDER_DESCRIPTOR.requestedCapabilities,
  };
}

function resolveDesktopVoiceHostOptIn(config: DesktopAppConfig = readConfig()) {
  return config.desktopVoiceHostEnabled === true;
}

function appendBluetoothDebugLog(event: string, payload: Record<string, unknown>) {
  try {
    const logPath = path.join(app.getPath("userData"), "bluetooth-debug.ndjson");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        at: new Date().toISOString(),
        event,
        ...payload,
      })}\n`,
      "utf8",
    );
  } catch (error) {
    desktopLog("warn", "[instafy-desktop] bluetooth-debug-log-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

let pendingDesktopDeepLinkTargetUrl: string | null = null;
// An auth callback can arrive before any renderer exists: launched cold by the
// deep link, or (on macOS) while the app is running with every window closed.
// webContents.send would be delivered to nobody, so the URL is parked here and
// the renderer drains it on mount, mirroring how the mobile bridge hands over
// its pending URL. It expires ten minutes after it arrives.
const heldDesktopAuthCallback = createHeldDesktopAuthCallback();

function loadStudio(window: BrowserWindow, target: string) {
  void loadStudioDocument(window, target, async () => {
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      message: "Couldn’t open Instafy",
      detail: "Check your internet connection and try again.",
      buttons: ["Try again", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  });
}

function openUrlInMainWindow(targetUrl: string) {
  const existingWindow = getStudioWindow();
  if (!existingWindow) {
    createMainWindow(targetUrl);
    return;
  }
  // An older frontend has no listener. Keep document navigation for an
  // owned Personal Browser so its existing revocation boundary still runs.
  const renderer = studioRendererGenerations.get(existingWindow.webContents.id);
  if (!renderer?.acceptsIpc || !renderer.listensForStudioLinks || personalBrowserHost?.getStatus().ownerId ||
      !sendStudioLink(existingWindow, targetUrl, getAllowedOrigin())) {
    loadStudio(existingWindow, targetUrl);
  }
  focusMainWindow(existingWindow);
}

function handleDesktopDeepLink(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== "string") {
    return false;
  }
  if (isDesktopAuthCallbackDeepLink(rawUrl)) {
    // Park it unconditionally, then try live delivery. The renderer drains the
    // slot on mount, so a callback that arrives before it is listening -- or
    // with no window at all -- still completes the sign-in.
    heldDesktopAuthCallback.hold(rawUrl);
    const window = getStudioWindow() ?? null;
    if (window) {
      window.webContents.send("instafy:authCallback", rawUrl);
      focusMainWindow(window);
    } else if (app.isReady()) {
      createMainWindow();
    }
    desktopLog("info", "[instafy-desktop] auth callback received", {
      delivered: Boolean(window),
    });
    return true;
  }
  const targetUrl = resolveDesktopDeepLinkTargetUrl(rawUrl, getStartUrl());
  if (!targetUrl) {
    return false;
  }
  if (!app.isReady()) {
    pendingDesktopDeepLinkTargetUrl = targetUrl;
    return true;
  }
  openUrlInMainWindow(targetUrl);
  return true;
}

function createMainWindow(initialUrl?: string) {
  const startUrl = initialUrl ?? getStartUrl();
  const bluetoothSelectionCoordinator = createBluetoothSelectionCoordinator({
    onLog(event, payload) {
      appendBluetoothDebugLog(event, payload);
      desktopLog("info", `[instafy-desktop] ${event}`, payload);
    },
  });
  const mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#141414" : "#f8f8f6",
    // No stock title bar on macOS: the traffic lights float over the app's
    // own chrome and content runs flush to the top, like every polished Mac
    // Electron app. Because hiding the bar removes the only way to drag the
    // window, the shell injects its own drag region and top inset after every
    // load (applyMacWindowChromeDragRegion) -- it does NOT depend on the
    // loaded frontend providing them. The shell hides the bar and the shell
    // makes the window movable, atomically, so a frontend of any version
    // (including one rolled back below this release) is always draggable.
    // Center the 14px native controls in Studio's 52px integrated header.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 19 } }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  registerStudioWindow(mainWindow);
  installStudioPermissionHandlers(mainWindow);
  const mainWebContentsId = mainWindow.webContents.id;
  studioRendererGenerations.set(mainWebContentsId, { generation: 0, acceptsIpc: false });
  personalBrowserHost?.attachWindow(mainWindow);

  // Popups (including ones a framed page opens with no click) go to the
  // default browser, and only when they are web URLs; see externalUrls.ts.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const external = externalBrowserUrl(url);
    if (external) void shell.openExternal(external);
    return { action: "deny" };
  });

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedUrl) => {
      desktopLog("error", "[instafy-desktop] did-fail-load", {
        errorCode,
        errorDescription,
        url: validatedUrl,
      });
    },
  );

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    advanceStudioRendererGeneration(mainWebContentsId);
    releasePersonalBrowserForOwnerNavigation(mainWindow);
    desktopLog("error", "[instafy-desktop] render-process-gone", details);
  });

  mainWindow.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      advanceStudioRendererGeneration(mainWebContentsId);
      releasePersonalBrowserForOwnerNavigation(mainWindow);
    }
  });

  mainWindow.webContents.on("did-finish-load", () => {
    void applyMacWindowChromeDragRegion(mainWindow.webContents);
    desktopLog("info", "[instafy-desktop] did-finish-load", {
      url: mainWindow.webContents.getURL(),
    });
  });

  mainWindow.webContents.on("did-navigate", () => {
    acceptStudioRendererGeneration(mainWebContentsId);
  });

  mainWindow.webContents.on(
    "select-bluetooth-device",
    (event, deviceList: ElectronBluetoothDeviceDescriptor[], callback) => {
      event.preventDefault();
      appendBluetoothDebugLog("select-bluetooth-device.raw", {
        deviceCount: deviceList.length,
        devices: summarizeBluetoothDevices(deviceList),
      });
      bluetoothSelectionCoordinator.handleDeviceUpdate(deviceList, callback);
    },
  );

  mainWindow.on("closed", () => {
    studioRendererGenerations.delete(mainWebContentsId);
    bluetoothSelectionCoordinator.dispose();
    personalBrowserHost?.detachWindow(mainWindow);
  });

  mainWindow.on("close", (event) => {
    if (process.platform === "darwin" || desktopQuitApproved) {
      return;
    }
    event.preventDefault();
    void requestCoordinatedDesktopQuit({
      installUpdate: isDesktopUpdaterReadyToInstall(),
    });
  });

  mainWindow.webContents.on("will-navigate", (event, navigationUrl) => {
    const allowedOrigin = new URL(startUrl).origin;
    const targetOrigin = new URL(navigationUrl).origin;
    if (allowedOrigin !== targetOrigin) {
      event.preventDefault();
      const external = externalBrowserUrl(navigationUrl);
      if (external) void shell.openExternal(external);
    }
  });

  loadStudio(mainWindow, startUrl);
  return mainWindow;
}

type DesktopPersonalBrowserCredentials = {
  controlUrl: string;
  token: string;
  projectId: string;
};

// Launch grants stay out: a path that replays these options without going
// through instafy:startDesktopRuntime must start without a grant (4.3).
type DesktopRuntimeRestartOptions = Omit<
  StartDesktopRuntimeOptions,
  "runtimeId" | "personalBrowser" | "launchGrants"
>;

type DesktopRuntimeRecord = {
  handle: DesktopRuntimeHandle;
  projectId: string;
  controllerUrl: string;
  controllerCredentialProvenance: DesktopRuntimeControllerCredentialProvenance;
  logFilePath?: string;
  runtimeId?: string;
  personalBrowser?: DesktopPersonalBrowserCredentials;
  displacedWorkspace?: DesktopWorkspaceResume;
  restartOptions: DesktopRuntimeRestartOptions;
  /**
   * The user of the visible session the latest start was bound to, also in an
   * unpackaged build whose credential stays fixed; null when it was not bound.
   * Launch grants are resolved only for this user.
   */
  launchGrantUserId: string | null;
  /** What each launch grant contribution gave this runtime when it started. */
  launchGrants: readonly DesktopRuntimeResolvedLaunchGrant[];
};

function updateDesktopRuntimeControllerAccessToken(
  runtime: DesktopRuntimeRecord,
  accessToken: string,
): void {
  const nextAccessToken = accessToken.trim();
  if (!nextAccessToken) {
    throw new Error("Desktop runtime controller access is unavailable.");
  }
  if (runtime.restartOptions.controllerAccessToken === nextAccessToken) {
    return;
  }
  // Update the live workspace-presence heartbeat first. Only after that
  // succeeds should future restarts and controller disposition use the token.
  runtime.handle.updateControllerAccessToken(nextAccessToken);
  runtime.restartOptions.controllerAccessToken = nextAccessToken;
}

let desktopRuntime: DesktopRuntimeRecord | null = null;
let pendingRuntimeResume: DesktopRuntimeUpdateResume | undefined;
let reopenWorkspace: DesktopWorkspaceResume | undefined;
let pausedPersonalBrowserRuntime: {
  displacedWorkspace?: DesktopWorkspaceResume;
  handoffId?: string;
  projectId: string;
  controllerCredentialProvenance: DesktopRuntimeControllerCredentialProvenance;
  restartOptions: DesktopRuntimeRestartOptions;
} | null = null;
// Spaces whose runtime exited because the space was deleted. A deleted space
// stays deleted, so Desktop starts no runtime for them again.
const deletedDesktopRuntimeSpaces = new Set<string>();
// The space of the last runtime that stopped because its space was deleted,
// until another runtime starts.
let desktopRuntimeStoppedForDeletedSpace: string | null = null;
// The last runtime whose process ended by itself, as when it crashed or was
// killed from outside, until another runtime starts or the person asks for
// the space to stop. Studio starts the space again for a turn that waits only
// after such an exit (11.14).
let desktopRuntimeStoppedByItself: { projectId: string; runtimeId?: string } | null = null;
// The runtimes Desktop asked to stop. One whose stop could not be proven
// still exits later, and that exit is not one it made by itself.
const desktopRuntimeStopsAskedFor = new WeakSet<DesktopRuntimeHandle>();
let desktopRuntimeMutationTail: Promise<void> = Promise.resolve();
let personalBrowserMutationTail: Promise<void> = Promise.resolve();
let desktopVoiceHostSupervisor: ReturnType<typeof createDesktopVoiceHostSupervisor> | null = null;
let desktopSpeechTunnelSupervisor: ReturnType<typeof createDesktopSpeechTunnelSupervisor> | null = null;
let personalBrowserHost: PersonalBrowserHost | null = null;
let personalBrowserProfile: PersonalBrowserProfile | null = null;
let desktopQuitApproved = false;
let desktopQuitCoordination: Promise<boolean> | null = null;
let pendingDesktopUpdateInstall = false;
const desktopRuntimeDispositionPromises = new WeakMap<DesktopRuntimeHandle, Promise<void>>();
type DesktopQuitWaitControl = ReturnType<typeof createDesktopQuitWaitControl>;
let desktopQuitWaitState: {
  control: DesktopQuitWaitControl;
  installUpdate: boolean;
} | null = null;
let desktopQuitWaitPrompt: Promise<void> | null = null;

const DESKTOP_RUNTIME_DRAIN_POLL_MS = 1_000;
const DESKTOP_RUNTIME_STATUS_TIMEOUT_MS = 10_000;
const DESKTOP_RENDERER_SESSION_TIMEOUT_MS = 5_000;

function waitForDesktopQuitPoll(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, DESKTOP_RUNTIME_DRAIN_POLL_MS));
}

async function resolveDesktopRuntimeControllerCredentialProvenance(options: {
  event: Electron.IpcMainInvokeEvent;
  callerUrl: string;
  controllerUrl: string;
  controllerAccessToken: string;
  requestedMode: DesktopRuntimeControllerCredentialMode | undefined;
}): Promise<{
  controllerUrl: string;
  provenance: DesktopRuntimeControllerCredentialProvenance;
  /** The visible session's user when the start is bound to it; null for a fixed start. */
  boundUserId: string | null;
}> {
  const controllerUrl = resolveTrustedDesktopControllerForStart({
    appUrl: getStartUrl(),
    callerUrl: options.callerUrl,
    requestedControllerUrl: options.controllerUrl,
    isPackaged: app.isPackaged,
    startKind: "runtime",
    credentialMode: options.requestedMode === "ambient" ? "ambient" : "fixed",
  });
  // Only the packaged first-party app can ask native code to renew an ambient
  // credential. Development and self-hosted controller bindings remain fixed
  // until a native trust configuration exists for those origins, but an
  // ambient request must still match the exact visible session before launch.
  if (options.requestedMode !== "ambient") {
    return { controllerUrl, provenance: { kind: "fixed" }, boundUserId: null };
  }
  const visibleIdentity = normalizeVisibleInstafySession(
    await resolveVisibleSupabaseSession(options.event),
  );
  return {
    controllerUrl,
    provenance: resolveDesktopControllerStartCredentialProvenance({
      credentialMode: "ambient",
      controllerAccessToken: options.controllerAccessToken,
      visibleSession: visibleIdentity,
      allowAmbientRefresh: app.isPackaged,
    }),
    // Kept even where the credential stays fixed (unpackaged builds), so a
    // start bound to the visible session can be granted for its user (4.3).
    boundUserId: resolveDesktopControllerStartBoundUserId({
      credentialMode: "ambient",
      controllerAccessToken: options.controllerAccessToken,
      visibleSession: visibleIdentity,
    }),
  };
}

/**
 * The session the Studio window shows now, refreshed when it is about to
 * expire. Null without a Studio window or a session; throws when the read
 * fails or the session does not check out.
 */
async function readStudioWindowSession(): Promise<DesktopInstafySessionIdentity | null> {
  const window = getStudioWindow();
  if (!window) {
    return null;
  }
  const value = await withDesktopRuntimeTimeout(
    window.webContents.mainFrame.executeJavaScript(
      READ_VISIBLE_SUPABASE_SESSION_SCRIPT,
    ),
    DESKTOP_RENDERER_SESSION_TIMEOUT_MS,
    "Visible session refresh",
  );
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return normalizeVisibleInstafySession(value as DesktopCodexVisibleSession);
}

async function refreshDesktopRuntimeControllerAccess(
  runtime: DesktopRuntimeRecord,
): Promise<boolean> {
  if (runtime.controllerCredentialProvenance.kind !== "ambient") {
    return false;
  }
  try {
    const visibleIdentity = await readStudioWindowSession();
    if (!visibleIdentity) {
      return false;
    }
    const accessToken = resolveRefreshedDesktopRuntimeAccessToken(
      runtime.controllerCredentialProvenance,
      visibleIdentity,
    );
    if (accessToken) {
      updateDesktopRuntimeControllerAccessToken(runtime, accessToken);
      return true;
    }
  } catch (error) {
    desktopLog("warn", "[instafy-desktop] failed to refresh controller access before quit", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return false;
}

async function fetchDesktopRuntimeJson(
  runtime: DesktopRuntimeRecord,
  url: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<unknown> {
  return await withRefreshedDesktopRuntimeAccess({
    credentialProvenance: runtime.controllerCredentialProvenance,
    getAccessToken: () => runtime.restartOptions.controllerAccessToken,
    refreshAccessToken: async () => { await refreshDesktopRuntimeControllerAccess(runtime); },
    request: async (accessToken) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DESKTOP_RUNTIME_STATUS_TIMEOUT_MS);
      timeout.unref();
      try {
        const headers: Record<string, string> = {
          accept: "application/json",
          authorization: `Bearer ${accessToken}`,
        };
        if (body !== undefined) {
          headers["content-type"] = "application/json";
        }
        const response = await net.fetch(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new DesktopRuntimeHttpError(response.status);
        }
        return await response.json();
      } finally {
        clearTimeout(timeout);
      }
    },
  });
}

async function fenceDesktopRuntimeForDrain(runtime: DesktopRuntimeRecord, idleOnly = false): Promise<number> {
  if (!runtime.runtimeId) {
    throw new Error("Desktop runtime identity is unavailable.");
  }
  const payload = await fetchDesktopRuntimeJson(
    runtime,
    buildDesktopRuntimeDrainUrl(runtime.controllerUrl, runtime.projectId, runtime.runtimeId, idleOnly),
    "POST",
  );
  return readDesktopRuntimeActiveJobCount(payload, runtime.runtimeId);
}

async function resumeDesktopRuntimeAfterDrain(runtime: DesktopRuntimeRecord): Promise<void> {
  if (!runtime.runtimeId) {
    return;
  }
  const payload = await fetchDesktopRuntimeJson(
    runtime,
    buildDesktopRuntimeResumeUrl(runtime.controllerUrl, runtime.projectId, runtime.runtimeId),
    "POST",
  );
  assertDesktopRuntimeResumed(payload, runtime.runtimeId);
}

async function dispositionDesktopRuntime(
  runtime: DesktopRuntimeRecord,
  reason: string,
): Promise<void> {
  if (!runtime.runtimeId) {
    return;
  }
  await fetchDesktopRuntimeJson(
    runtime,
    buildDesktopRuntimeStopUrl(runtime.controllerUrl),
    "POST",
    {
      runtime_id: runtime.runtimeId,
      reason,
      skip_if_active_jobs: false,
      require_provider_release: false,
      expected_project_id: runtime.projectId,
    },
  );
}

async function stopAndDispositionDesktopRuntime(
  runtime: DesktopRuntimeRecord,
  reason: string,
): Promise<void> {
  if (reason !== DESKTOP_RUNTIME_PROCESS_EXIT_REASON) {
    desktopRuntimeStopsAskedFor.add(runtime.handle);
  }
  const existing = desktopRuntimeDispositionPromises.get(runtime.handle);
  if (existing) {
    return await existing;
  }
  const operation = (async () => {
    // Tree proof must precede controller disposition; otherwise an interrupted
    // job can be requeued while a surviving local Codex process still writes.
    await stopDesktopRuntime(runtime.handle);
    await dispositionDesktopRuntime(runtime, reason).catch((error) => {
      // The process-tree proof is the safety boundary. If the controller is
      // temporarily unreachable, lease expiry still recovers the stopped job;
      // do not strand a quit after local execution is conclusively gone.
      desktopLog("warn", "[instafy-desktop] controller runtime disposition failed", {
        reason,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  })();
  desktopRuntimeDispositionPromises.set(runtime.handle, operation);
  try {
    await operation;
  } finally {
    if (desktopRuntimeDispositionPromises.get(runtime.handle) === operation) {
      desktopRuntimeDispositionPromises.delete(runtime.handle);
    }
  }
}

function logDesktopRuntimeLaunchGrantError(grantId: string, error: unknown): void {
  desktopLog("warn", "[instafy-desktop] runtime launch grant could not be resolved", {
    grantId,
    message: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Ask each launch grant contribution for a start. Only a start bound to the
 * visible session names a user; any other start is granted nothing, though
 * every declared key is still stripped from it.
 */
function resolveDesktopRuntimeLaunchGrants(request: {
  projectId: string;
  controllerOrigin: string;
  instafyUserId: string | null;
}): Promise<readonly DesktopRuntimeResolvedLaunchGrant[]> {
  return CURRENT_DESKTOP_EXTENSION_REGISTRY.resolveLaunchGrants({
    ...request,
    consents: desktopExtensionConsents,
    onError: logDesktopRuntimeLaunchGrantError,
  });
}

async function askToStopDesktopRuntimeWork(activeJobCount: number | null): Promise<boolean> {
  const buttons = ["Keep working", "Stop it and continue"];
  const result = await showDesktopQuitMessageBox(
    activeJobCount === null
      ? {
          type: "warning",
          buttons,
          defaultId: 0,
          cancelId: 0,
          title: "Could not verify local agent activity",
          message: "Instafy could not confirm whether it is still working on this computer. Stop it and continue?",
          detail: "Keep working to protect work in progress, or stop it and continue anyway.",
          noLink: true,
        }
      : {
          type: "warning",
          buttons,
          defaultId: 0,
          cancelId: 0,
          title: "Local agent work is still running",
          message: "Instafy is still working on this computer. Stop it and continue?",
          detail:
            activeJobCount === 1
              ? "A local agent job is still running. Stopping it may interrupt the run."
              : `${activeJobCount} local agent jobs are still running. Stopping them may interrupt the runs.`,
          noLink: true,
        },
  );
  return result.response === 1;
}

/**
 * Before a runtime started with a launch grant is replaced, or one is
 * replaced because a consent change altered its grant, fence it and ask the
 * person when it is busy or its count cannot be read (4.4). Any other
 * replacement goes ahead as before.
 */
async function confirmReplacingDesktopRuntime(
  runtime: DesktopRuntimeRecord,
  reason: { consentChange: boolean },
): Promise<DesktopRuntimeReplacementDecision> {
  return await confirmDesktopRuntimeReplacement({
    previousHeldLaunchGrant: desktopRuntimeLaunchGrantsHeld(runtime.launchGrants),
    consentChange: reason.consentChange,
    fence: () => fenceDesktopRuntimeForDrain(runtime),
    ask: askToStopDesktopRuntimeWork,
    resume: () => resumeDesktopRuntimeAfterDrain(runtime),
    onError: (stage, error) => {
      desktopLog("warn", "[instafy-desktop] runtime replacement check failed", {
        stage,
        runtimeId: runtime.runtimeId,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });
}

async function stopReplacedDesktopRuntime(previous: DesktopRuntimeRecord): Promise<void> {
  await stopAndDispositionDesktopRuntime(previous, "desktop_runtime_replaced");
  if (desktopRuntime?.handle === previous.handle) {
    desktopRuntime = null;
  }
  revokePersonalBrowserRuntimeBinding(previous);
  if (!previous.personalBrowser && previous.runtimeId) {
    personalBrowserHost?.setRuntimeId(previous.projectId, null);
  }
}

/**
 * A consent change altered the running runtime's grant: replace it from its
 * own start options, as instafy:startDesktopRuntime would, with the grant
 * resolved again for the same bound user (4.3). The session is read again
 * just before the start: the consent sheet, the fence and the ask can
 * outlast a token read when the call began.
 */
async function replaceDesktopRuntimeForConsentChange(
  previous: DesktopRuntimeRecord,
): Promise<"replaced" | "kept"> {
  if ((await confirmReplacingDesktopRuntime(previous, { consentChange: true })) === "keep") {
    return "kept";
  }
  await stopReplacedDesktopRuntime(previous);
  const launchGrants = await resolveDesktopRuntimeLaunchGrants({
    projectId: previous.projectId,
    controllerOrigin: previous.controllerUrl,
    instafyUserId: previous.launchGrantUserId,
  });
  const currentSession = await readStudioWindowSession().catch((error: unknown) => {
    desktopLog("warn", "[instafy-desktop] could not read the session for a runtime replacement", {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  const restartOptions = buildConsentChangeRestartOptions({
    restartOptions: previous.restartOptions,
    launchGrantUserId: previous.launchGrantUserId,
    currentSession,
  });
  const handle = await startDesktopRuntime({
    ...restartOptions,
    launchGrants: desktopRuntimeLaunchGrantsForStart(launchGrants),
  });
  const runtimeId = handle.runtimeId;
  if (!runtimeId) {
    await stopDesktopRuntime(handle).catch(() => undefined);
    throw new Error("Controller did not assign a desktop runtime id.");
  }
  registerDesktopRuntime(handle, {
    projectId: previous.projectId,
    controllerUrl: previous.controllerUrl,
    controllerCredentialProvenance: previous.controllerCredentialProvenance,
    logFilePath: previous.logFilePath,
    runtimeId,
    restartOptions,
    launchGrantUserId: previous.launchGrantUserId,
    launchGrants,
  });
  desktopLog("info", "[instafy-desktop] runtime replaced after a launch grant changed", {
    previousRuntimeId: previous.runtimeId,
    runtimeId,
  });
  return "replaced";
}

async function waitForDesktopRuntimeJobsToFinish(
  runtime: DesktopRuntimeRecord,
  control: DesktopQuitWaitControl,
): Promise<"finished" | "force" | "cancel"> {
  let consecutiveFailures = 0;
  for (;;) {
    try {
      const activeJobCount = await fenceDesktopRuntimeForDrain(runtime);
      if (activeJobCount === 0) {
        return "finished";
      }
      consecutiveFailures = 0;
      if (
        runtime.handle.process.exitCode !== null ||
        runtime.handle.process.signalCode !== null
      ) {
        throw new Error("The local runtime exited before its active job finished.");
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "The local runtime exited before its active job finished."
      ) {
        throw error;
      }
      consecutiveFailures += 1;
      desktopLog("warn", "[instafy-desktop] runtime drain status check failed", {
        consecutiveFailures,
        message: error instanceof Error ? error.message : String(error),
      });
      if (consecutiveFailures >= 5) {
        throw new Error("Instafy could not verify that the active job finished.");
      }
    }
    const waitAction = await Promise.race([
      waitForDesktopQuitPoll(),
      runtime.handle.exited.then(() => undefined, () => undefined),
      control.promise,
    ]);
    if (waitAction === "force" || waitAction === "cancel") {
      return waitAction;
    }
  }
}

async function showDesktopQuitMessageBox(
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  const window = getStudioWindow();
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

async function confirmDesktopRuntimeQuit(
  activeJobCount: number | null,
  installUpdate: boolean,
): Promise<"drain" | "force" | "cancel"> {
  const action = installUpdate ? "restart and install the update" : "quit Instafy";
  const actionLabel = installUpdate ? "Restart" : "Quit";
  if (activeJobCount === null) {
    const result = await showDesktopQuitMessageBox({
      type: "warning",
      buttons: ["Keep app open", `${actionLabel} anyway`],
      defaultId: 0,
      cancelId: 0,
      title: "Could not verify local agent activity",
      message: `Instafy could not confirm whether a local agent job is still running.`,
      detail: `Keep the app open to protect in-progress work, or explicitly ${action}.`,
      noLink: true,
    });
    return result.response === 1 ? "force" : "cancel";
  }
  if (activeJobCount === 0) {
    return "drain";
  }

  const jobLabel = activeJobCount === 1 ? "A local agent job is" : `${activeJobCount} local agent jobs are`;
  const result = await showDesktopQuitMessageBox({
    type: "warning",
    buttons: [`Wait, then ${actionLabel.toLowerCase()}`, `${actionLabel} anyway`, "Keep working"],
    defaultId: 0,
    cancelId: 2,
    title: "Local agent work is still running",
    message: `${jobLabel} still running on this computer.`,
    detail: `Wait lets the current work finish safely and prevents another job from starting. ${actionLabel} anyway may interrupt the run.`,
    noLink: true,
  });
  if (result.response === 0) {
    return "drain";
  }
  return result.response === 1 ? "force" : "cancel";
}

async function promptForPendingDesktopQuit(
  state: NonNullable<typeof desktopQuitWaitState>,
): Promise<void> {
  if (state.control.isSettled()) {
    return;
  }
  const installUpdate = pendingDesktopUpdateInstall || state.installUpdate;
  const actionLabel = installUpdate ? "Restart anyway" : "Quit anyway";
  try {
    const result = await showDesktopQuitMessageBox({
      type: "warning",
      buttons: ["Keep waiting", actionLabel, "Cancel quit"],
      defaultId: 0,
      cancelId: 2,
      title: "Still waiting for local agent work",
      message: "Instafy is still waiting for the current local job to finish.",
      detail: `${actionLabel} interrupts the run. Cancel quit keeps the app and runtime available.`,
      noLink: true,
    });
    if (result.response === 1) {
      state.control.choose("force");
    } else if (result.response === 2) {
      state.control.choose("cancel");
    }
  } catch (error) {
    desktopLog("warn", "[instafy-desktop] pending quit prompt failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function resumeDesktopRuntimeAfterCanceledQuit(
  runtime: DesktopRuntimeRecord | null,
  runtimeDrainAttempted: boolean,
  silent = false,
): Promise<boolean> {
  if (!runtime || !runtimeDrainAttempted) {
    return true;
  }
  if (
    runtime.handle.process.exitCode !== null ||
    runtime.handle.process.signalCode !== null
  ) {
    desktopLog("warn", "[instafy-desktop] canceled quit kept an exited runtime fenced", {
      runtimeId: runtime.runtimeId,
    });
    if (silent) return false;
    await showDesktopQuitMessageBox({
      type: "warning",
      buttons: ["Keep app open"],
      defaultId: 0,
      cancelId: 0,
      title: "Local runtime stopped",
      message: "The local runtime exited while quit was being canceled.",
      detail: "Instafy kept its controller fence in place while the complete process tree is verified and cleaned up.",
      noLink: true,
    }).catch(() => undefined);
    return false;
  }
  try {
    await resumeDesktopRuntimeAfterDrain(runtime);
    return true;
  } catch (resumeError) {
    desktopLog("warn", "[instafy-desktop] failed to resume runtime after canceled quit", {
      message: resumeError instanceof Error ? resumeError.message : String(resumeError),
    });
    if (silent) return false;
    await showDesktopQuitMessageBox({
      type: "warning",
      buttons: ["Keep app open"],
      defaultId: 0,
      cancelId: 0,
      title: "Runtime resume is still pending",
      message: "Instafy could not confirm that the local runtime resumed.",
      detail: "The app will stay open. The renewable safety fence expires automatically if the controller cannot be reached.",
      noLink: true,
    }).catch(() => undefined);
    return false;
  }
}

async function stopDesktopServicesForQuit(
  runtime: DesktopRuntimeRecord | null,
  mode: "drain" | "force",
  installUpdate: boolean,
): Promise<void> {
  stopSmokeParentWatchdog();
  // Pause already stopped the browser worker. Keep only the ordinary
  // workspace it displaced. An explicit Stop clears the paused record.
  const pausedWorkspace = pausedPersonalBrowserRuntime?.displacedWorkspace;
  pausedPersonalBrowserRuntime = null;
  if (runtime) {
    try {
      // The controller may only requeue an interrupted job after the complete
      // local process tree is gone. Reversing this order can run the same job
      // twice while a surviving Codex child is still writing to the workspace.
      await stopAndDispositionDesktopRuntime(
        runtime,
        installUpdate ? "desktop_update_restart" : "desktop_app_quit",
      );
    } catch (error) {
      desktopLog("warn", "[instafy-desktop] runtime process did not stop cleanly during quit", {
        mode,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (desktopRuntime?.handle === runtime.handle) {
      desktopRuntime = null;
    }
    revokePersonalBrowserRuntimeBinding(runtime);
    if (!runtime.personalBrowser && runtime.runtimeId) {
      personalBrowserHost?.setRuntimeId(runtime.projectId, null);
    }
  }
  // Only a clean, ordinary quit, after the process tree has stopped.
  if (!installUpdate && mode === "drain" && (!runtime || !desktopRuntimeLaunchGrantsHeld(runtime.launchGrants))) {
    const hint = runtime ? workspaceResumeHint(runtime, app.getVersion()) : pausedWorkspace;
    if (hint) {
      try {
        writeConfig({ ...readConfig(), reopenWorkspace: hint });
      } catch {
        desktopLog("warn", "[instafy-desktop] could not save workspace for reopen");
      }
    }
  }

  const browserHost = personalBrowserHost;
  personalBrowserHost = null;
  const supervisor = desktopVoiceHostSupervisor;
  desktopVoiceHostSupervisor = null;
  const speechTunnelSupervisor = desktopSpeechTunnelSupervisor;
  desktopSpeechTunnelSupervisor = null;
  await Promise.allSettled([
    browserHost?.stop(),
    supervisor?.stop(),
    speechTunnelSupervisor?.stop(),
    CURRENT_DESKTOP_EXTENSION_REGISTRY.shutdownAll(),
  ]);
}

function canRestartDesktopAutomatically(): boolean {
  if (!desktopUpdaterStatus.automaticUpdates || !isDesktopUpdaterReadyToInstall()) return false;
  // A fixed login or a Personal Browser capability cannot be replayed after
  // a relaunch. Leave those runtimes running until an explicit restart.
  if (desktopRuntime && (desktopRuntime.personalBrowser ||
      desktopRuntime.controllerCredentialProvenance.kind !== "ambient")) return false;
  try {
    const idleSeconds = powerMonitor.getSystemIdleTime();
    if (!Number.isFinite(idleSeconds) || idleSeconds < 5 * 60) return false;
    if (personalBrowserHost?.getStatus().sharing) return false;
    return getStudioWindows().every(({ webContents }) => {
      const state = studioRendererGenerations.get(webContents.id);
      if (!state?.acceptsIpc || webContents.isLoadingMainFrame() ||
          webContents.isCurrentlyAudible() || webContents.isBeingCaptured()) return false;
      const url = new URL(webContents.getURL());
      // Only a mounted Studio knows if a restart would discard a draft.
      // A navigation invalidates the previous document's answer.
      const inStudio = /^\/studio(?:\/|$)/i.test(decodeURIComponent(url.pathname));
      return url.origin === getAllowedOrigin() && (!inStudio || state.restartBlocked === false);
    });
  } catch {
    return false;
  }
}

async function coordinateDesktopQuit(installUpdate: boolean, automatic = false): Promise<boolean> {
  return serializeDesktopRuntimeMutation(async () => {
    if (automatic && !canRestartDesktopAutomatically()) return false;
    const runtime = desktopRuntime;
    let activeJobCount: number | null = 0;
    let runtimeDrainAttempted = false;
    let localStopAttempted = false;
    if (runtime) {
      // A cached token might still work after an account switch, but the
      // runtime could not resume for that owner on the next launch.
      const ownerPresent = await refreshDesktopRuntimeControllerAccess(runtime);
      if (automatic && (!ownerPresent || !canRestartDesktopAutomatically())) return false;
      try {
        runtimeDrainAttempted = true;
        activeJobCount = await fenceDesktopRuntimeForDrain(runtime, automatic);
      } catch (error) {
        // A busy or older controller hasn't granted this update a fence.
        // Never resume someone else's drain or fall back to a manual drain.
        if (automatic) return false;
        activeJobCount = null;
        desktopLog("warn", "[instafy-desktop] active job check failed before quit", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Activity and the setting can change while the controller is answering.
    // An unattended attempt never waits under a fence or offers to force quit.
    let mode: "drain" | "force" | "cancel";
    if (automatic) {
      mode = activeJobCount === 0 && canRestartDesktopAutomatically() ? "drain" : "cancel";
    } else {
      mode = await confirmDesktopRuntimeQuit(activeJobCount, installUpdate);
    }
    if (mode === "cancel") {
      await resumeDesktopRuntimeAfterCanceledQuit(runtime, runtimeDrainAttempted, automatic);
      return false;
    }
    // Persist the one-launch hint before stopping any service. A full disk
    // must not take the local runtime offline.
    if (automatic && runtime?.controllerCredentialProvenance.kind === "ambient") {
      try {
        const version = desktopUpdaterStatus.availableVersion;
        if (!version) throw new Error("Missing update version.");
        writeConfig({
          ...readConfig(),
          resumeAfterUpdate: {
            projectId: runtime.projectId,
            userId: runtime.controllerCredentialProvenance.userId,
            version, createdAt: Date.now(),
          },
        });
      } catch {
        desktopLog("warn", "[instafy-desktop] could not save the runtime resume request");
        await resumeDesktopRuntimeAfterCanceledQuit(runtime, runtimeDrainAttempted, true);
        return false;
      }
    }
    if (mode === "drain" && (activeJobCount ?? 0) > 0 && Notification.isSupported()) {
      new Notification({
        title: "Finishing local agent work",
        body: installUpdate
          ? "Instafy will restart and install the update when the current job finishes."
          : "Instafy will quit when the current job finishes.",
      }).show();
    }

    try {
      if (mode === "drain" && runtime && (activeJobCount ?? 0) > 0) {
        const control = createDesktopQuitWaitControl();
        desktopQuitWaitState = { control, installUpdate };
        let waitOutcome: "finished" | "force" | "cancel";
        try {
          waitOutcome = await waitForDesktopRuntimeJobsToFinish(runtime, control);
        } finally {
          if (desktopQuitWaitState?.control === control) {
            desktopQuitWaitState = null;
          }
        }
        if (waitOutcome === "cancel") {
          await resumeDesktopRuntimeAfterCanceledQuit(runtime, runtimeDrainAttempted);
          return false;
        }
        if (waitOutcome === "force") {
          mode = "force";
        }
      }
      localStopAttempted = true;
      await stopDesktopServicesForQuit(runtime, mode, installUpdate);
    } catch (error) {
      desktopLog("warn", "[instafy-desktop] coordinated shutdown failed", {
        mode,
        message: error instanceof Error ? error.message : String(error),
      });
      if (automatic || mode === "force") {
        throw error;
      }
      const runtimeRootAlive =
        !runtime ||
        (runtime.handle.process.exitCode === null &&
          runtime.handle.process.signalCode === null);
      const mayResume = canResumeDesktopRuntimeAfterFailedQuit({
        localStopAttempted,
        runtimeRootAlive,
      });
      const result = await showDesktopQuitMessageBox({
        type: "warning",
        buttons: ["Keep app open", installUpdate ? "Restart anyway" : "Quit anyway"],
        defaultId: 0,
        cancelId: 0,
        title: "Could not finish the safe shutdown",
        message: "Instafy could not verify a clean stop for the local runtime.",
        detail: mayResume
          ? "Keep the app open to resume local work, or explicitly continue anyway."
          : "Keep the app open and the runtime will remain fenced until its complete process tree is proven stopped, or explicitly retry the shutdown.",
        noLink: true,
      });
      if (result.response !== 1) {
        if (mayResume) {
          await resumeDesktopRuntimeAfterCanceledQuit(runtime, runtimeDrainAttempted);
        }
        return false;
      }
      localStopAttempted = true;
      await stopDesktopServicesForQuit(runtime, "force", installUpdate);
    }

    desktopQuitApproved = true;
    if (pendingDesktopUpdateInstall) {
      try {
        if (await performDesktopUpdaterInstallAfterQuitApproved(automatic)) {
          return true;
        }
      } catch (error) {
        desktopLog("error", "[instafy-desktop] updater installer handoff failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (automatic || process.platform === "darwin") {
        // Only this shutdown was approved. A new job after a failed handoff
        // must still pass through the normal drain and quit checks.
        desktopQuitApproved = false;
        await showDesktopQuitMessageBox({
          type: "warning",
          buttons: ["OK"],
          title: "Update did not restart Instafy",
          message: "Instafy could not restart to install the update.",
          detail: "Local services stopped for the restart. Quit and reopen Instafy, then retry or use the installer.",
        }).catch(() => undefined);
        return false;
      }
    }
    app.quit();
    return true;
  });
}

function requestCoordinatedDesktopQuit(options: { installUpdate: boolean; automatic?: boolean }): Promise<boolean> {
  if (options.automatic && (desktopQuitCoordination || desktopQuitApproved || !canRestartDesktopAutomatically())) {
    return Promise.resolve(false);
  }
  pendingDesktopUpdateInstall ||= options.installUpdate;
  if (desktopQuitCoordination && desktopQuitWaitState && !desktopQuitWaitPrompt) {
    const state = desktopQuitWaitState;
    desktopQuitWaitPrompt = promptForPendingDesktopQuit(state).finally(() => {
      desktopQuitWaitPrompt = null;
    });
    void desktopQuitWaitPrompt;
  }
  if (!desktopQuitCoordination) {
    desktopQuitCoordination = coordinateDesktopQuit(pendingDesktopUpdateInstall, options.automatic)
      .catch(async (error) => {
        desktopLog("error", "[instafy-desktop] quit coordination failed closed", {
          message: error instanceof Error ? error.message : String(error),
        });
        await showDesktopQuitMessageBox({
          type: "error",
          buttons: ["Keep app open"],
          defaultId: 0,
          cancelId: 0,
          title: "Instafy stayed open",
          message: "Instafy could not safely stop its local runtime.",
          detail: "Your app was kept open so in-progress work is not silently interrupted.",
          noLink: true,
        }).catch(() => undefined);
        return false;
      })
      .then((approved) => {
        if (!approved && !options.automatic) {
          focusMainWindow(getStudioWindow(), app.isReady() ? createMainWindow : undefined);
        }
        return approved;
      })
      .finally(() => {
        if (!desktopQuitApproved) {
          pendingDesktopUpdateInstall = false;
          if (options.automatic) {
            const config = readConfig();
            if (config.resumeAfterUpdate) {
              try {
                writeConfig({ ...config, resumeAfterUpdate: undefined });
              } catch {
                desktopLog("warn", "[instafy-desktop] could not clear the runtime resume request");
              }
            }
          }
        }
        desktopQuitCoordination = null;
      });
  }
  return desktopQuitCoordination;
}

async function serializeDesktopRuntimeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = desktopRuntimeMutationTail;
  let release!: () => void;
  desktopRuntimeMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function serializePersonalBrowserMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = personalBrowserMutationTail;
  let release!: () => void;
  personalBrowserMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function requirePersonalBrowserOwnerId(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Personal Browser requires ownerId.");
  }
  const ownerId = value.trim();
  if (!ownerId || ownerId.length > 256) {
    throw new Error("Personal Browser ownerId is empty or too long.");
  }
  return ownerId;
}

function revokePersonalBrowserRuntimeBinding(record: DesktopRuntimeRecord) {
  if (!record.personalBrowser) {
    return;
  }
  const host = personalBrowserHost;
  if (!host || host.getStatus().projectId !== record.projectId) {
    return;
  }
  // A Personal Browser capability is scoped to one runtime process. Any
  // process exit, replacement, or explicit stop revokes it synchronously.
  host.pauseAgentControl();
  host.setRuntimeId(record.projectId, null);
}

function registerDesktopRuntime(
  handle: DesktopRuntimeHandle,
  options: Omit<DesktopRuntimeRecord, "handle">,
): DesktopRuntimeRecord {
  const record: DesktopRuntimeRecord = { handle, ...options };
  desktopRuntime = record;
  desktopRuntimeStoppedForDeletedSpace = null;
  desktopRuntimeStoppedByItself = null;
  if (record.runtimeId) {
    personalBrowserHost?.setRuntimeId(record.projectId, record.runtimeId);
  }
  void runDesktopRuntimeExitCleanup(handle.exited, (exitError, exit) =>
    serializeDesktopRuntimeMutation(async () => {
        if (desktopRuntime?.handle !== handle) {
          return;
        }
        if (exitError) {
          desktopLog("warn", "[instafy-desktop] runtime exit observation rejected", {
            message: exitError instanceof Error ? exitError.message : String(exitError),
            runtimeId: record.runtimeId,
          });
        }
        const spaceDeleted = desktopRuntimeExitedForDeletedSpace(exit);
        try {
          // Root exit is not process-tree exit. Sweep a stubborn descendant
          // before clearing the only record that retains the process-group ID.
          // The delete already stopped a deleted space's runtime in the
          // controller, so only its process tree is left to prove gone.
          await (spaceDeleted
            ? stopDesktopRuntime(handle)
            : stopAndDispositionDesktopRuntime(record, DESKTOP_RUNTIME_PROCESS_EXIT_REASON));
        } catch (error) {
          desktopLog("error", "[instafy-desktop] failed to prove exited runtime tree is gone", {
            message: error instanceof Error ? error.message : String(error),
            runtimeId: record.runtimeId,
          });
          if (Notification.isSupported()) {
            new Notification({
              title: "Local runtime needs attention",
              body: "Instafy kept the runtime fenced because its process tree could not be verified.",
            }).show();
          }
          return;
        }
        if (desktopRuntime?.handle === handle) {
          desktopRuntime = null;
        }
        revokePersonalBrowserRuntimeBinding(record);
        if (!record.personalBrowser && record.runtimeId) {
          personalBrowserHost?.setRuntimeId(record.projectId, null);
        }
        if (spaceDeleted) {
          noteDesktopRuntimeSpaceDeleted(record);
        }
        // Nobody stopped it: Studio learns that it exited, and which one.
        const stopAskedFor = desktopRuntimeStopsAskedFor.has(handle);
        if (desktopRuntimeExitedByItself({ spaceDeleted, stopAskedFor })) {
          desktopRuntimeStoppedByItself = { projectId: record.projectId, runtimeId: record.runtimeId };
        }
      }),
  )
    .catch((error) => {
      desktopLog("error", "[instafy-desktop] exited runtime cleanup failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  return record;
}

function desktopRuntimeSpaceKey(projectId: string): string {
  return projectId.trim().toLowerCase();
}

/**
 * The runtime stopped because the controller refused its deleted space. That
 * is the outcome of someone deleting the space, not a failure: tell the user
 * once, quietly, and never start a runtime for the space again.
 */
function noteDesktopRuntimeSpaceDeleted(record: DesktopRuntimeRecord): void {
  deletedDesktopRuntimeSpaces.add(desktopRuntimeSpaceKey(record.projectId));
  desktopRuntimeStoppedForDeletedSpace = record.projectId;
  forgetPausedPersonalBrowserRuntime(record.projectId);
  desktopLog("info", "[instafy-desktop] runtime stopped because its space was deleted", {
    projectId: record.projectId,
    runtimeId: record.runtimeId,
  });
  if (Notification.isSupported()) {
    new Notification({
      title: "This space was deleted",
      body: "Instafy stopped the local runtime that was working in it.",
      silent: true,
    }).show();
  }
}

async function suspendPersonalBrowserRuntime(projectId: string, handoffId?: string) {
  const runtime = desktopRuntime;
  if (!runtime?.personalBrowser || runtime.projectId !== projectId) {
    return;
  }
  pausedPersonalBrowserRuntime = {
    projectId,
    displacedWorkspace: runtime.displacedWorkspace,
    handoffId,
    controllerCredentialProvenance: runtime.controllerCredentialProvenance,
    restartOptions: runtime.restartOptions,
  };
  personalBrowserHost?.setRuntimeId(projectId, null);
  if (handoffId && personalBrowserHost?.hasPendingHandoff(projectId, handoffId)) {
    // The host already revoked control. Only wait for the turn to report the
    // handoff once the controller has blocked new leases on this worker.
    const control = createDesktopQuitWaitControl();
    try {
      const active = await withDesktopRuntimeTimeout(
        fenceDesktopRuntimeForDrain(runtime), 1_000, "Personal Browser drain",
      );
      if (active > 0) {
        // A confirmed fence has at least 15 seconds left, even if the next poll stalls.
        await withDesktopRuntimeTimeout(
          waitForDesktopRuntimeJobsToFinish(runtime, control), 14_000, "Personal Browser handoff",
        );
      }
    } catch {
      // Stop even if a status request stalls, and end polling when it returns.
      control.choose("force");
    }
  }
  await stopAndDispositionDesktopRuntime(runtime, "personal_browser_suspended");
  if (desktopRuntime?.handle === runtime.handle) {
    desktopRuntime = null;
  }
}

async function resumePersonalBrowserRuntime(projectId: string) {
  const paused = pausedPersonalBrowserRuntime;
  if (!paused || paused.projectId !== projectId) {
    return;
  }
  const personalBrowser = personalBrowserHost?.getControlCredentials(projectId);
  if (!personalBrowser) {
    throw new Error("Personal Browser control credentials are unavailable after resume.");
  }
  // This start replays saved options rather than a start bound to the visible
  // session, so it is granted nothing; the declared keys are still stripped.
  const launchGrants = CURRENT_DESKTOP_EXTENSION_REGISTRY.launchGrantsWithoutValues();
  const handle = await startDesktopRuntime({
    ...paused.restartOptions,
    personalBrowser,
    launchGrants: desktopRuntimeLaunchGrantsForStart(launchGrants),
  });
  const runtimeId = handle.runtimeId;
  if (!runtimeId) {
    await stopDesktopRuntime(handle).catch(() => undefined);
    throw new Error("Controller did not assign a Personal Browser runtime id.");
  }
  registerDesktopRuntime(handle, {
    projectId,
    controllerUrl: paused.restartOptions.controllerUrl ?? "",
    controllerCredentialProvenance: paused.controllerCredentialProvenance,
    logFilePath: paused.restartOptions.logging?.logFilePath,
    runtimeId,
    personalBrowser,
    displacedWorkspace: paused.displacedWorkspace,
    restartOptions: paused.restartOptions,
    launchGrantUserId: null,
    launchGrants,
  });
  pausedPersonalBrowserRuntime = null;
}

async function discardPersonalBrowserRuntime(projectId: string) {
  forgetPausedPersonalBrowserRuntime(projectId);
  const runtime = desktopRuntime;
  if (!runtime?.personalBrowser || runtime.projectId !== projectId) {
    return;
  }
  personalBrowserHost?.setRuntimeId(projectId, null);
  await stopAndDispositionDesktopRuntime(runtime, "personal_browser_discarded");
  if (desktopRuntime?.handle === runtime.handle) {
    desktopRuntime = null;
  }
}

function forgetPausedPersonalBrowserRuntime(projectId: string) {
  if (pausedPersonalBrowserRuntime?.projectId === projectId) {
    pausedPersonalBrowserRuntime = null;
  }
}

function expirePersonalBrowserRelease(lease: PersonalBrowserReleaseLease) {
  void serializePersonalBrowserMutation(async () => {
    const expiredProjectId = await personalBrowserHost?.expireRelease(lease);
    if (!expiredProjectId) {
      return;
    }
    personalBrowserProfile = null;
    // Release enqueues suspension before its grace timer starts. Enqueue
    // credential cleanup on that same FIFO, but do not hold the browser lane
    // while a child process shuts down. A later Resume queues behind cleanup.
    void serializeDesktopRuntimeMutation(async () => {
      forgetPausedPersonalBrowserRuntime(expiredProjectId);
    }).catch((error) => {
      desktopLog("warn", "[instafy-desktop] personal-browser-paused-runtime-cleanup-failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }).catch((error) => {
    desktopLog("warn", "[instafy-desktop] personal-browser-release-expiry-failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

function releasePersonalBrowserForOwnerNavigation(window: BrowserWindow) {
  const host = personalBrowserHost;
  if (!host) {
    return;
  }
  const before = host.getStatus();
  const released = host.releaseForOwnerNavigation(window);
  const projectId = before.projectId;
  if (!before.ownerId || !projectId || released.ownerId) {
    return;
  }
  void serializeDesktopRuntimeMutation(() =>
    suspendPersonalBrowserRuntime(projectId),
  );
}

async function rebuildDesktopVoiceInfrastructure() {
  const voiceHostEnabled = resolveDesktopVoiceHostOptIn();

  const existingTunnelSupervisor = desktopSpeechTunnelSupervisor;
  desktopSpeechTunnelSupervisor = null;
  if (existingTunnelSupervisor) {
    await existingTunnelSupervisor.stop().catch(() => undefined);
  }

  const existingVoiceHostSupervisor = desktopVoiceHostSupervisor;
  desktopVoiceHostSupervisor = null;
  if (existingVoiceHostSupervisor) {
    await existingVoiceHostSupervisor.stop().catch(() => undefined);
  }

  desktopVoiceHostSupervisor = createDesktopVoiceHostSupervisor({
    enabled: voiceHostEnabled,
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    currentDir: __dirname,
    userDataDir: app.getPath("userData"),
    logger(level, message, payload) {
      desktopLog(level, message, payload ?? {});
    },
  });
  desktopSpeechTunnelSupervisor = createDesktopSpeechTunnelSupervisor({
    enabled: voiceHostEnabled,
    logger(level, message, payload) {
      desktopLog(level, message, payload ?? {});
    },
    ensureVoiceHostRunning: async () => {
      if (!desktopVoiceHostSupervisor) {
        return;
      }
      const status = desktopVoiceHostSupervisor.peekStatus();
      if (status.speechService.reachable && status.providerHost.reachable) {
        return;
      }
      await desktopVoiceHostSupervisor.ensureRunning();
    },
  });

  if (voiceHostEnabled) {
    void desktopVoiceHostSupervisor.ensureRunning().catch((error) => {
      desktopLog("warn", "[instafy-desktop] desktop voice host startup failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

async function promptForPath(window: BrowserWindow | null, options: Electron.OpenDialogOptions) {
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

function promptForRuntimeBinary(window: BrowserWindow | null) {
  return promptForPath(window, {
    title: "Select runtime-agent binary",
    properties: ["openFile"],
  });
}

// Mirrors the origin server's workspace_dir_empty rules: these entries do not
// count as content when deciding whether a folder can be bound to a space.
const WORKSPACE_BINDING_IGNORED_ENTRIES = new Set([".instafy", ".git", ".DS_Store"]);

type ProjectWorkspaceFolderValidation =
  | { ok: true; state: "empty" | "linked" }
  | { ok: false; reason: string };

function readSpaceManifestId(folder: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(folder, ".instafy", "space.json"), "utf8");
    const parsed = JSON.parse(raw) as { spaceId?: unknown };
    return typeof parsed?.spaceId === "string" && parsed.spaceId.trim().length > 0
      ? parsed.spaceId.trim()
      : null;
  } catch {
    return null;
  }
}

function validateProjectWorkspaceFolder(
  folder: string,
  projectId: string,
): ProjectWorkspaceFolderValidation {
  const manifestSpaceId = readSpaceManifestId(folder);
  if (manifestSpaceId === projectId) {
    return { ok: true, state: "linked" };
  }
  if (manifestSpaceId) {
    return {
      ok: false,
      reason: "This folder is already linked to a different space. Choose another folder.",
    };
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(folder);
  } catch {
    return { ok: false, reason: "This folder could not be read." };
  }
  const meaningful = entries.filter((name) => !WORKSPACE_BINDING_IGNORED_ENTRIES.has(name));
  if (meaningful.length > 0) {
    return {
      ok: false,
      reason:
        "This folder already has files in it. Choose an empty folder, or a folder previously linked to this space, so nothing gets mixed or overwritten.",
    };
  }
  return { ok: true, state: "empty" };
}

function writeSpaceManifest(folder: string, projectId: string, controllerUrl?: string) {
  const manifestDir = path.join(folder, ".instafy");
  const manifestPath = path.join(manifestDir, "space.json");
  if (fs.existsSync(manifestPath)) {
    return;
  }
  fs.mkdirSync(manifestDir, { recursive: true });
  const manifest: Record<string, string> = {
    spaceId: projectId,
    createdAt: new Date().toISOString(),
  };
  if (controllerUrl && controllerUrl.trim().length > 0) {
    manifest.controllerUrl = controllerUrl.trim();
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function normalizeDesktopSessionEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const email = value.trim();
  if (email.length === 0 || email.length > 320 || !email.includes("@")) {
    return null;
  }
  for (let index = 0; index < email.length; index += 1) {
    const code = email.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }
  // An invisible format character, such as a text-direction mark, names no
  // account: a consent dialog naming this email would read as other words.
  if (hasNonJoinerFormatCharacter(email)) {
    return null;
  }
  return email;
}

/** Folders Desktop owns, which a program it is asked to run may not live in. */
function resolveDesktopOwnedPaths(config: DesktopAppConfig): string[] {
  const owned = new Set<string>([
    resolveDefaultWorkspaceDir(),
    path.join(os.homedir(), ".instafy"),
    app.getAppPath(),
    process.resourcesPath,
  ]);
  const workspaceDir = config.workspaceDir?.trim();
  if (workspaceDir) {
    owned.add(workspaceDir);
  }
  for (const folder of Object.values(config.projectWorkspaceDirs ?? {})) {
    if (typeof folder === "string" && folder.trim()) {
      owned.add(folder.trim());
    }
  }
  const appBundle = /^(.*?\.app)(?:\/|$)/.exec(process.execPath)?.[1];
  if (appBundle) {
    owned.add(appBundle);
  }
  return [...owned].filter((entry) => typeof entry === "string" && path.isAbsolute(entry));
}

function createDesktopExtensionDialogs(window: BrowserWindow | null): DesktopExtensionDialogs {
  const owner = () => (window && !window.isDestroyed() ? window : null);
  return Object.freeze({
    async showMessageBox(options) {
      const messageBoxOptions: Electron.MessageBoxOptions = {
        type: options.type ?? "none",
        title: options.title,
        message: options.message,
        detail: options.detail,
        buttons: [...options.buttons],
        defaultId: options.defaultId,
        cancelId: options.cancelId,
        noLink: true,
      };
      const parent = owner();
      const result = parent
        ? await dialog.showMessageBox(parent, messageBoxOptions)
        : await dialog.showMessageBox(messageBoxOptions);
      return result.response;
    },
    async pickFile(options) {
      const openDialogOptions: Electron.OpenDialogOptions = {
        title: options.title,
        buttonLabel: options.buttonLabel,
        defaultPath: options.defaultPath,
        // A chosen symlink comes back as itself, not its target, so an
        // update that moves the target keeps working.
        properties: ["openFile", "showHiddenFiles", "noResolveAliases"],
      };
      const parent = owner();
      const result = parent
        ? await dialog.showOpenDialog(parent, openDialogOptions)
        : await dialog.showOpenDialog(openDialogOptions);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async pickFolder(options) {
      const openDialogOptions: Electron.OpenDialogOptions = {
        title: options.title,
        message: options.message,
        buttonLabel: options.buttonLabel,
        defaultPath: options.defaultPath,
        // Configuration folders are usually hidden. A chosen symlink comes
        // back as itself, as a picked file does; the caller checks each
        // link on the way.
        properties: ["openDirectory", "showHiddenFiles", "noResolveAliases"],
      };
      const parent = owner();
      const result = parent
        ? await dialog.showOpenDialog(parent, openDialogOptions)
        : await dialog.showOpenDialog(openDialogOptions);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
  });
}

/**
 * What a desktop extension method may know about its call (4.1): the user of
 * the session read from the calling top-level frame, checked as a runtime
 * start checks it; the renderer's controller only once the trust policy
 * accepts it; Desktop's consent store; and native dialogs. A user id in the
 * payload is never a key.
 */
async function resolveDesktopExtensionHost(
  event: Electron.IpcMainInvokeEvent,
  callerUrl: string,
  request: DesktopExtensionInvokeRequest | undefined,
): Promise<DesktopExtensionHost> {
  let visibleSession: DesktopCodexVisibleSession | null = null;
  let visibleIdentity: DesktopInstafySessionIdentity | null = null;
  try {
    // Throws for a caller that is not the top-level app frame.
    visibleSession = await resolveVisibleSupabaseSession(event);
    visibleIdentity = normalizeVisibleInstafySession(visibleSession);
  } catch {
    // Signed out, expiring or not the top-level frame: the call has no
    // session, so nothing is keyed and nothing can be consented to.
    visibleIdentity = null;
  }
  const controllerOrigin = resolveTrustedDesktopControllerForExtension({
    appUrl: getStartUrl(),
    callerUrl,
    requestedControllerUrl:
      typeof request?.controllerUrl === "string" ? request.controllerUrl : null,
    runningRuntimeControllerUrl: desktopRuntime?.controllerUrl ?? null,
    isPackaged: app.isPackaged,
  });
  return Object.freeze({
    session: visibleIdentity
      ? {
          userId: visibleIdentity.userId.toLowerCase(),
          email: normalizeDesktopSessionEmail(visibleSession?.email),
        }
      : null,
    controllerOrigin,
    consents: desktopExtensionConsents,
    dialogs: createDesktopExtensionDialogs(BrowserWindow.fromWebContents(event.sender)),
    desktopOwnedPaths: resolveDesktopOwnedPaths(readConfig()),
  });
}

const allowMultipleInstances = shouldAllowMultipleInstances();
if (!allowMultipleInstances) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on("second-instance", (_event, commandLine) => {
      const deepLinkArg = findInstafyDesktopDeepLinkArg(commandLine);
      if (deepLinkArg && handleDesktopDeepLink(deepLinkArg)) {
        return;
      }
      // A fresh macOS launch (open -n) reaches the running app here even
      // when the user has closed its last window.
      if (desktopQuitApproved || !app.isReady()) return;
      focusMainWindow(getStudioWindow(), process.platform === "darwin" ? createMainWindow : undefined);
    });
  }
}

const initialDesktopDeepLinkArg = findInstafyDesktopDeepLinkArg(process.argv);
if (initialDesktopDeepLinkArg) {
  handleDesktopDeepLink(initialDesktopDeepLinkArg);
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleDesktopDeepLink(url);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (!desktopQuitApproved && !getStudioWindow()) {
    createMainWindow();
  }
});

// A way in and a visible way out even with a hosted Studio that predates
// the browser toolbar control. Only the native chooser can grant access.
let macStopItem: Tray | null = null;
function syncMacComputerUseMenu(state: PersonalBrowserStatus["macComputerUse"]) {
  const item = Menu.getApplicationMenu()?.getMenuItemById("mac-computer-use");
  if (item) item.label = state === "off" ? "Use a Mac App…" : "Stop Mac Computer Use";
  if (state === "active" && !macStopItem) {
    macStopItem = new Tray(nativeImage.createEmpty());
    macStopItem.setTitle("Stop Mac Access");
    macStopItem.setToolTip("Stop Mac computer use in Instafy");
    macStopItem.on("click", () => personalBrowserHost?.stopMacComputerUse());
  } else if (state !== "active" && macStopItem) {
    macStopItem.destroy();
    macStopItem = null;
  }
}

async function toggleMacAppFromMenu() {
  const host = personalBrowserHost;
  const status = host?.getStatus();
  if (status?.macComputerUse && status.macComputerUse !== "off") {
    host?.stopMacComputerUse();
    return;
  }
  const owner = getStudioWindow();
  if (host && owner && status?.ownerId && status.macComputerUse === "off") {
    try {
      await host.setMacComputerUse(status.ownerId, owner, true);
      return;
    } catch { /* Opening or changing the browser can invalidate the owner. */ }
  }
  await dialog.showMessageBox({
    message: "Open the browser on this device first",
    detail: "Choose This device in Browser and resume agent control. Stop tab sharing and wait for the agent to be ready, then choose Use a Mac App again.",
    buttons: ["OK"],
  });
}

function broadcastPersonalBrowserStatus(status: PersonalBrowserStatus) {
  if (status.macComputerUse) syncMacComputerUseMenu(status.macComputerUse);
  for (const window of getStudioWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send("instafy:personalBrowserStatus", status);
    }
  }
}

function watchForMacReopen() {
  if (
    process.platform !== "darwin" ||
    !app.isPackaged ||
    allowMultipleInstances ||
    desktopUserDataDir ||
    app.commandLine.hasSwitch("user-data-dir") ||
    smokeParentWatchdogConfig ||
    getStartUrl() !== DEFAULT_PROD_URL
  ) {
    return;
  }

  // A normal open during native shutdown targets this process, even after
  // Electron stops delivering activate. Only the default profile can be
  // reopened without replaying arguments or an updater handoff.
  const onQuit = () => {
    if (!desktopQuitApproved || pendingDesktopUpdateInstall) return;
    const helper = path.join(process.resourcesPath, "..", "Helpers", "instafy-reopen");
    app.hide();
    spawn(helper, [], { detached: true, stdio: "ignore" })
      .on("error", (error) => desktopLog("warn", "[instafy-desktop] reopen helper unavailable", {
        message: error.message,
      }))
      .unref();
  };
  app.once("will-quit", onQuit);
  powerMonitor.once("shutdown", () => app.removeListener("will-quit", onQuit));
}

app.whenReady().then(() => {
  // Consume the hint on the very next launch, even if the installer failed.
  const config = readConfig();
  if (config.resumeAfterUpdate || config.reopenWorkspace) {
    try {
      writeConfig({ ...config, resumeAfterUpdate: undefined, reopenWorkspace: undefined });
      if (!config.resumeAfterUpdate) reopenWorkspace = config.reopenWorkspace;
      if (config.resumeAfterUpdate && app.isPackaged && config.automaticUpdates === true &&
          config.resumeAfterUpdate.version === app.getVersion()) {
        pendingRuntimeResume = config.resumeAfterUpdate;
      }
    } catch {
      desktopLog("warn", "[instafy-desktop] could not clear the runtime resume request");
    }
  }
  watchForMacReopen();
  personalBrowserHost = new PersonalBrowserHost({
    createMacComputerUse: process.platform === "darwin" ? (changed) => new MacComputerUse(changed, undefined, undefined, undefined, getAllowedOrigin) : undefined,
    enabled: isPersonalBrowserFeatureEnabled(process.env.INSTAFY_DESKTOP_PERSONAL_BROWSER),
    onReleaseExpiry: expirePersonalBrowserRelease,
    onEmergencyPause: (projectId, handoffId) => {
      void serializeDesktopRuntimeMutation(() => suspendPersonalBrowserRuntime(projectId, handoffId)).catch(
        (error) => {
          desktopLog("warn", "[instafy-desktop] personal-browser-emergency-pause-failed", {
            projectId,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      );
    },
    onStatus: broadcastPersonalBrowserStatus,
    teammateActivity: createFileTeammateActivityStore(
      path.join(app.getPath("userData"), "personal-browser-teammate-activity.json"),
      (message) => desktopLog("warn", "[instafy-desktop] personal-browser-teammate-activity", { message }),
    ),
    logger(level, message, payload) {
      desktopLog(level, message, payload ?? {});
    },
  });

  void rebuildDesktopVoiceInfrastructure().catch((error) => {
    desktopLog("warn", "[instafy-desktop] desktop voice infrastructure startup failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  });

  const initialWindowUrl = pendingDesktopDeepLinkTargetUrl ?? getStartUrl();
  pendingDesktopDeepLinkTargetUrl = null;
  createMainWindow(initialWindowUrl);
  startDesktopUpdater({
    automaticUpdates: config.automaticUpdates,
    showDownloadProgress: showDesktopUpdateProgress,
    saveAutomaticUpdates: (enabled) => writeConfig({ ...readConfig(), automaticUpdates: enabled }),
    requestInstall: ({ source }) =>
      requestCoordinatedDesktopQuit({ installUpdate: true, automatic: source === "automatic" }),
  });
  installDesktopApplicationMenu();

  // Drained by the renderer on mount. assertAllowedCaller matters especially
  // here: this hands over session material, so only the app's own origin may
  // ask for it.
  ipcMain.handle("instafy:consumePendingAuthCallback", async (event) => {
    assertAllowedCaller(event);
    return heldDesktopAuthCallback.take();
  });

  ipcMain.handle("instafy:studioLinkReady", (event, ready: unknown) => {
    assertAllowedCaller(event);
    const state = studioRendererGenerations.get(event.sender.id);
    if (state?.acceptsIpc && event.senderFrame === event.sender.mainFrame) {
      state.listensForStudioLinks = ready === true;
    }
  });

  // The sanctioned way out to a browser. Restricted to http/https so a
  // compromised renderer cannot use it to launch arbitrary schemes, and
  // explicit so OAuth no longer depends on the will-navigate guard catching a
  // navigation by accident.
  ipcMain.handle("instafy:openExternalUrl", async (event, rawUrl: unknown) => {
    assertAllowedCaller(event);
    const external = externalBrowserUrl(rawUrl);
    if (!external) {
      throw new Error("openExternalUrl requires an absolute http(s) URL.");
    }
    await shell.openExternal(external);
    return true;
  });

  ipcMain.handle("instafy:personalBrowserStatus", async (event) => {
    assertAllowedCaller(event);
    return personalBrowserHost?.getStatus() ?? {
      supported: false,
      enabled: false,
      state: "closed",
      visible: false,
      url: "about:blank",
      canGoBack: false,
      canGoForward: false,
      agentControlEnabled: false,
    };
  });

  ipcMain.handle("instafy:personalBrowserOpen", async (event, payload) => {
    const callerUrl = assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    const nextProjectId = typeof payload?.projectId === "string" ? payload.projectId.trim() : "";
    const currentStatus = personalBrowserHost.getStatus();
    // Identity attestation performs a network request. Revoke agent control
    // before it starts so an auth change cannot leave the previous user's
    // partition controllable while a replacement open is queued.
    if (currentStatus.projectId && currentStatus.ownerId) {
      personalBrowserHost.revokeTabShare();
      personalBrowserHost.pauseAgentControl();
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      let profile: PersonalBrowserProfile;
      try {
        profile = await attestPersonalBrowserIdentity(
          {
            controllerUrl: payload?.controllerUrl,
            controllerAccessToken: payload?.controllerAccessToken,
          },
          {
            appUrl: getStartUrl(),
            callerUrl,
            fetch: (url, init) => net.fetch(url, init),
            resolveCurrentSession: () => resolveVisibleSupabaseSession(event),
          },
        );
      } catch (error) {
        // Without a fresh server attestation the main process cannot prove
        // that the mounted partition still belongs to the visible account.
        // Destroy the view (but retain its on-disk profile) instead of leaking
        // the previous user's signed-in page into a changed/offline session.
        const revokedProjectId = personalBrowserHost!.getStatus().projectId;
        await personalBrowserHost!.close();
        personalBrowserProfile = null;
        if (revokedProjectId) {
          await serializeDesktopRuntimeMutation(() =>
            discardPersonalBrowserRuntime(revokedProjectId),
          );
        }
        throw error;
      }
      assertStudioRendererGenerationCurrent(rendererLease);
      const previousStatus = personalBrowserHost!.getStatus();
      const previousProjectId = previousStatus.projectId;
      const previousOwnerWasAssigned = previousStatus.ownerId !== undefined;
      const authenticatedIdentityChanged = Boolean(
        previousProjectId &&
          personalBrowserProfile !== null &&
          (personalBrowserProfile.userId !== profile.userId || personalBrowserProfile.controllerOrigin !== profile.controllerOrigin),
      );
      const bindingChanged = Boolean(
        previousProjectId &&
          nextProjectId &&
          (previousProjectId !== nextProjectId ||
            (previousStatus.ownerId !== undefined && previousStatus.ownerId !== ownerId) ||
            authenticatedIdentityChanged),
      );
      if (authenticatedIdentityChanged && previousProjectId) {
        await serializeDesktopRuntimeMutation(() =>
          discardPersonalBrowserRuntime(previousProjectId),
        );
        await personalBrowserHost!.close();
        personalBrowserProfile = null;
      } else if (bindingChanged && previousProjectId && previousOwnerWasAssigned) {
        personalBrowserHost!.pauseAgentControl();
        await serializeDesktopRuntimeMutation(() =>
          discardPersonalBrowserRuntime(previousProjectId),
        );
      }
      assertStudioRendererGenerationCurrent(rendererLease);
      const status = await personalBrowserHost!.open({
        projectId: payload?.projectId,
        profileKey: `instafy-user:${profile.userId}`,
        ownerId,
        url: payload?.url,
      });
      if (
        bindingChanged &&
        !authenticatedIdentityChanged &&
        previousProjectId &&
        !previousOwnerWasAssigned
      ) {
        // A released view still has a live expiry lease. Validate and switch
        // the host first so a malformed replacement cannot strand that lease,
        // then clear the old paused runtime on the desktop FIFO.
        void serializeDesktopRuntimeMutation(() =>
          discardPersonalBrowserRuntime(previousProjectId),
        ).catch((error) => {
          desktopLog("warn", "[instafy-desktop] personal-browser-replaced-runtime-cleanup-failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (!studioRendererGenerationIsCurrent(rendererLease)) {
        personalBrowserHost!.release(ownerId);
        throw new Error("Studio renderer changed while Personal Browser was opening.");
      }
      personalBrowserProfile = profile;
      return status;
    });
  });

  ipcMain.handle("instafy:personalBrowserSetPrivateEntry", async (event, payload) => {
    assertAllowedCaller(event);
    const lease = captureStudioRendererGeneration(event);
    assertStudioRendererGenerationCurrent(lease);
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    const host = personalBrowserHost;
    if (!host) throw new Error("Personal Browser host is unavailable.");
    // The host revokes control synchronously. As with Pause, workspace
    // restoration waits for the private browser worker to be suspended.
    const status = await host.setPrivateEntry(ownerId, payload?.url, (projectId) =>
      serializeDesktopRuntimeMutation(() => suspendPersonalBrowserRuntime(projectId)));
    assertStudioRendererGenerationCurrent(lease);
    return status;
  });

  ipcMain.handle("instafy:personalBrowserSavePrivateKey", async (event, payload: unknown): Promise<PrivateKeySaveResult> => {
    try {
      const callerUrl = assertAllowedCaller(event);
      const lease = captureStudioRendererGeneration(event);
      const profile = personalBrowserProfile;
      const host = personalBrowserHost;
      if (!host || !profile || !isPrivateKeyRequest(payload)) return "unavailable";
      const inScope = () => studioRendererGenerationIsCurrent(lease) && event.senderFrame?.url === callerUrl &&
        host === personalBrowserHost && personalBrowserProfile === profile &&
        host.isOwnedBy(payload.ownerId) && host.getStatus().projectId === payload.projectId;
      if (!inScope()) return "unavailable";
      // Do not queue behind a navigation or block a close while resolving
      // the session. Both the exact private page and its owner must remain.
      return await host.savePrivateKey(payload, (value, isCurrent) => createPrivateKey(payload, value, {
        appUrl: getStartUrl(),
        callerUrl,
        profile,
        isCurrent: () => inScope() && isCurrent(),
        resolveCurrentSession: () => withDesktopRuntimeTimeout(
          resolveVisibleSupabaseSession(event), DESKTOP_RENDERER_SESSION_TIMEOUT_MS, "Studio session",
        ),
        fetch: (url, init) => net.fetch(url, init),
      }));
    } catch {
      return "unavailable";
    }
  });

  ipcMain.handle("instafy:personalBrowserSetBounds", async (event, payload) => {
    assertAllowedCaller(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    const wasOccluded = personalBrowserHost.occluded;
    const status = personalBrowserHost.setBounds(payload);
    const previewDataUrl = !wasOccluded && personalBrowserHost.occluded
      ? await personalBrowserHost.captureOverlayPreview(ownerId) : undefined;
    return { ...status, ...(previewDataUrl ? { previewDataUrl } : {}) };
  });

  ipcMain.handle("instafy:personalBrowserRelease", async (event, payload) => {
    assertAllowedCaller(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    const projectId = personalBrowserHost.getStatus().projectId;
    // Release is an ownership and control-revocation boundary. Revoke the
    // broker synchronously, while retaining the hidden view for a short
    // same-identity remount grace period.
    const released = personalBrowserHost.release(ownerId);
    if (projectId) {
      void serializeDesktopRuntimeMutation(() =>
        suspendPersonalBrowserRuntime(projectId),
      );
    }
    return released;
  });

  ipcMain.handle("instafy:personalBrowserShow", async (event, payload) => {
    assertAllowedCaller(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    return personalBrowserHost.show(payload?.visible);
  });

  for (const operation of ["open", "answer", "sync", "viewport", "close", "stats"] as const) {
    ipcMain.handle(`instafy:browserTabVideo:${operation}`, async (event, payload) => {
      assertAllowedCaller(event);
      const lease=captureStudioRendererGeneration(event);
      assertStudioRendererGenerationCurrent(lease);
      const ownerId=requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost || typeof payload?.captureId!=="string") throw new Error("Tab sharing ended.");
      const value=await personalBrowserHost.videoSharedTab(ownerId,payload.captureId,operation,payload.value);
      assertStudioRendererGenerationCurrent(lease);
      return value;
    });
  }
  ipcMain.handle("instafy:browserTabShareStart", async (event, payload) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost) throw new Error("Browser unavailable.");
    return personalBrowserHost.startTabShare(ownerId);
  });
  ipcMain.handle("instafy:browserTabShareFrame", async (event, payload) => {
    assertAllowedCaller(event);
    const lease = captureStudioRendererGeneration(event);
    assertStudioRendererGenerationCurrent(lease);
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost || typeof payload?.captureId !== "string") throw new Error("Tab sharing ended.");
    const bytes = await personalBrowserHost.captureSharedTab(ownerId, payload.captureId);
    assertStudioRendererGenerationCurrent(lease);
    return bytes;
  });
  ipcMain.handle("instafy:browserTabShareStop", async (event, payload) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (typeof payload?.captureId !== "string") throw new Error("Tab sharing ended.");
    personalBrowserHost?.stopTabShare(ownerId, payload.captureId);
  });

  for (const operation of ["Control", "Renew", "Input"] as const) {
    ipcMain.handle(`instafy:browserTabShare${operation}`, async (event, payload) => {
      assertAllowedCaller(event);
      assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost || typeof payload?.captureId !== "string" || (typeof payload?.grantId !== "string" && !(operation === "Control" && payload?.grantId === null))) throw new Error("Tab control ended.");
      if (operation === "Control") return personalBrowserHost.controlSharedTab(ownerId,payload.captureId,payload.grantId);
      if (operation === "Renew") return personalBrowserHost.renewSharedTabControl(ownerId,payload.captureId,payload.grantId);
      return personalBrowserHost.inputSharedTab(ownerId,payload.captureId,payload.grantId,payload.input);
    });
  }

  ipcMain.handle("instafy:browserTabExploreOpen", (event, payload) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost || typeof payload?.captureId !== "string") throw new Error("Tab sharing ended.");
    return personalBrowserHost.openTabExplore(ownerId, payload.captureId, payload.viewport);
  });
  for (const operation of ["renew", "frame", "resize", "input", "navigate", "close"] as const) {
    ipcMain.handle(`instafy:browserTabExplore:${operation}`, async (event, payload) => {
      assertAllowedCaller(event);
      const lease = captureStudioRendererGeneration(event);
      assertStudioRendererGenerationCurrent(lease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost || typeof payload?.captureId !== "string" || typeof payload?.viewId !== "string") throw new Error("Explore ended.");
      const result = await personalBrowserHost.operateTabExplore(ownerId, payload.captureId, payload.viewId, operation, payload.value);
      assertStudioRendererGenerationCurrent(lease);
      return result;
    });
  }

  ipcMain.handle("instafy:personalBrowserNavigate", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      return personalBrowserHost!.navigate(payload?.url);
    });
  });

  // Address-bar search: words that are not an address open a search on the
  // engine the person picked, like navigating to the search's address. The
  // engines and their links are the skill's bundled list; Studio sends only the
  // words and an engine id from that list.
  ipcMain.handle("instafy:personalBrowserSearchEngines", (event) => {
    assertAllowedCaller(event);
    return searchChoice(PERSONAL_BROWSER_SEARCH_ENGINES, readConfig().personalBrowserSearchEngine);
  });

  ipcMain.handle("instafy:personalBrowserSetSearchEngine", (event, payload) => {
    assertAllowedCaller(event);
    const engineId = payload?.engineId;
    if (!PERSONAL_BROWSER_SEARCH_ENGINES?.engines.some((engine) => engine.id === engineId)) {
      throw new Error("That search engine is not available.");
    }
    writeConfig({ ...readConfig(), personalBrowserSearchEngine: engineId });
    return searchChoice(PERSONAL_BROWSER_SEARCH_ENGINES, engineId);
  });

  ipcMain.handle("instafy:personalBrowserSearch", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const engine = selectedSearchEngine(PERSONAL_BROWSER_SEARCH_ENGINES, readConfig().personalBrowserSearchEngine);
    if (!engine) {
      throw new Error("Search is not available in this Desktop build. Enter an address.");
    }
    const address = searchAddress(engine, payload?.query);
    if (!address) {
      throw new Error("Enter words to search for.");
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      return personalBrowserHost!.navigate(address);
    });
  });

  // Send page to Octo: one masked read of the owner's page. It is not a
  // mutation and grants no agent authority, so it does not queue behind them.
  ipcMain.handle("instafy:personalBrowserReadPage", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    assertStudioRendererGenerationCurrent(rendererLease);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    const page = await personalBrowserHost.readPageForOwner(ownerId);
    assertStudioRendererGenerationCurrent(rendererLease);
    return page;
  });

  // The person shows or closes a tab. Both are refused while the agent has
  // control, like the other browser-bar controls.
  for (const [channel, operation] of [
    ["instafy:personalBrowserSelectTab", "select"],
    ["instafy:personalBrowserCloseTab", "close"],
  ] as const) {
    ipcMain.handle(channel, async (event, payload) => {
      assertAllowedCaller(event);
      const rendererLease = captureStudioRendererGeneration(event);
      if (!personalBrowserHost) {
        throw new Error("Personal Browser host is unavailable.");
      }
      return serializePersonalBrowserMutation(async () => {
        assertStudioRendererGenerationCurrent(rendererLease);
        const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
        return operation === "select"
          ? personalBrowserHost!.selectTab(ownerId, payload?.tabId)
          : personalBrowserHost!.closeTab(ownerId, payload?.tabId);
      });
    });
  }

  ipcMain.handle("instafy:personalBrowserGoBack", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      return personalBrowserHost!.goBack();
    });
  });

  ipcMain.handle("instafy:personalBrowserGoForward", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      return personalBrowserHost!.goForward();
    });
  });

  ipcMain.handle("instafy:personalBrowserReload", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      return personalBrowserHost!.reload();
    });
  });

  if (process.platform === "darwin") {
    powerMonitor.on("lock-screen", () => personalBrowserHost?.stopMacComputerUse());
    powerMonitor.on("suspend", () => personalBrowserHost?.stopMacComputerUse());
    ipcMain.handle("instafy:personalBrowserSetMacComputerUse", (event, payload) => {
      assertAllowedCaller(event);
      assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
      const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!personalBrowserHost || !window || typeof payload?.enabled !== "boolean") {
        throw new Error("Mac computer use requires an active Studio window.");
      }
      // Only a native sheet can select and approve a window. Stop must run
      // immediately even while the chooser or an action sheet is waiting.
      return personalBrowserHost.setMacComputerUse(ownerId, window, payload.enabled);
    });
  }

  ipcMain.handle("instafy:personalBrowserSetAgentControlEnabled", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    const enabled = payload?.enabled;
    if (typeof enabled !== "boolean") {
      throw new Error("Personal Browser agent control setting must be a boolean.");
    }
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    // Pause is a revocation boundary. Clear the broker synchronously before
    // waiting for any queued navigation/runtime work to finish.
    if (!enabled) {
      personalBrowserHost.pauseAgentControl();
    }
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      const projectId = personalBrowserHost!.getStatus().projectId;
      if (!projectId) {
        throw new Error("Personal Browser has no active project.");
      }
      if (!enabled) {
        return serializeDesktopRuntimeMutation(async () => {
          await suspendPersonalBrowserRuntime(projectId);
          return personalBrowserHost!.getStatus();
        });
      }
      return serializeDesktopRuntimeMutation(async () => {
        if (!personalBrowserHost!.isOwnedBy(ownerId)) {
          return personalBrowserHost!.getStatus();
        }
        const preparedEpoch = await personalBrowserHost!.prepareAgentControl(
          payload?.approvalMode,
          payload?.knownHosts,
          payload?.handoffId,
          payload?.guidedSetupUrl,
          payload?.afterSignIn,
        );
        if (preparedEpoch === null) return personalBrowserHost!.getStatus();
        try {
          await resumePersonalBrowserRuntime(projectId);
          if (payload?.afterSignIn === true) {
            await personalBrowserHost!.recheckPreparedSignIn(preparedEpoch);
          }
        } catch (error) {
          if (personalBrowserHost!.isOwnedBy(ownerId)) {
            personalBrowserHost!.pauseAgentControl();
          }
          throw error;
        }
        if (
          !studioRendererGenerationIsCurrent(rendererLease) ||
          !personalBrowserHost!.isOwnedBy(ownerId) ||
          !personalBrowserHost!.isControlEpoch(preparedEpoch)
        ) {
          await discardPersonalBrowserRuntime(projectId);
          return personalBrowserHost!.getStatus();
        }
        return personalBrowserHost!.enablePreparedAgentControl(preparedEpoch);
      });
    });
  });

  ipcMain.handle("instafy:personalBrowserConfirmSignIn", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      if (!personalBrowserHost?.isOwnedBy(ownerId) || !desktopRuntime?.personalBrowser ||
          desktopRuntime.runtimeId !== payload?.runtimeId) return false;
      return personalBrowserHost.confirmSignIn(payload?.handoffId, payload?.runtimeId);
    });
  });

  ipcMain.handle("instafy:personalBrowserClearData", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    personalBrowserHost.pauseAgentControl();
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      const projectId = personalBrowserHost!.getStatus().projectId;
      await personalBrowserHost!.clearData();
      return serializeDesktopRuntimeMutation(async () => {
        if (projectId) {
          await suspendPersonalBrowserRuntime(projectId);
        }
        return personalBrowserHost!.getStatus();
      });
    });
  });

  ipcMain.handle("instafy:personalBrowserClose", async (event, payload) => {
    assertAllowedCaller(event);
    const rendererLease = captureStudioRendererGeneration(event);
    if (!personalBrowserHost) {
      throw new Error("Personal Browser host is unavailable.");
    }
    const ownerId = requirePersonalBrowserOwnerId(payload?.ownerId);
    if (!personalBrowserHost.isOwnedBy(ownerId)) {
      return personalBrowserHost.getStatus();
    }
    personalBrowserHost.pauseAgentControl();
    return serializePersonalBrowserMutation(async () => {
      assertStudioRendererGenerationCurrent(rendererLease);
      if (!personalBrowserHost!.isOwnedBy(ownerId)) {
        return personalBrowserHost!.getStatus();
      }
      const projectId = personalBrowserHost!.getStatus().projectId;
      const status = await personalBrowserHost!.close(ownerId);
      personalBrowserProfile = null;
      return serializeDesktopRuntimeMutation(async () => {
        if (projectId) {
          await discardPersonalBrowserRuntime(projectId);
        }
        return status;
      });
    });
  });

  const presentNotification = createDesktopNotificationPresenter({
    native: Notification,
    getWindows: getStudioWindows,
    getStartUrl,
    focus: focusMainWindow,
    openLegacyTarget: openUrlInMainWindow,
    visibleSessionScript: READ_VISIBLE_SUPABASE_SESSION_SCRIPT,
  });
  ipcMain.handle("instafy:notify", (event, payload: DesktopNotificationPayload) => {
    assertAllowedCaller(event);
    return presentNotification(event, payload);
  });

  ipcMain.handle("instafy:codexAuthJsonStatus", async (event) => {
    assertAllowedCaller(event);
    return getDefaultCodexAuthJsonStatus();
  });

  ipcMain.handle(
    "instafy:connectDefaultCodexAuthJson",
    async (event, payload: DesktopCodexCredentialConnectRequest) => {
      const callerUrl = assertAllowedCaller(event);
      const rendererLease = captureStudioRendererGeneration(event);
      const result = await connectDefaultCodexCredential(payload ?? {}, {
        appUrl: getStartUrl(),
        callerUrl,
        fetch: (url, init) => net.fetch(url, init),
        resolveCurrentSession: () => resolveVisibleSupabaseSession(event),
      });
      assertStudioRendererGenerationCurrent(rendererLease);
      return result;
    },
  );

  ipcMain.handle("instafy:selectWorkspaceDir", async (event) => {
    assertAllowedCaller(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    const selected = await promptForPath(window, {
      title: "Select workspace directory",
      properties: ["openDirectory", "createDirectory"],
    });
    if (!selected) {
      return null;
    }
    const config = readConfig();
    const next: DesktopAppConfig = { ...config, workspaceDir: selected };
    writeConfig(next);
    return { workspaceDir: selected };
  });

  ipcMain.handle(
    "instafy:selectProjectWorkspaceFolder",
    async (event, payload: { projectId?: string; controllerUrl?: string }) => {
      assertAllowedCaller(event);
      const projectId = typeof payload?.projectId === "string" ? payload.projectId.trim() : "";
      if (!projectId) {
        throw new Error("selectProjectWorkspaceFolder requires projectId.");
      }
      const window = BrowserWindow.fromWebContents(event.sender);
      const selected = await promptForPath(window, {
        title: "Choose a folder for this space",
        buttonLabel: "Use this folder",
        properties: ["openDirectory", "createDirectory"],
      });
      if (selected === null) return null;
      const validation = validateProjectWorkspaceFolder(selected, projectId);
      if (!validation.ok) {
        return { ok: false as const, path: selected, reason: validation.reason };
      }
      const config = readConfig();
      const next: DesktopAppConfig = {
        ...config,
        projectWorkspaceDirs: {
          ...(config.projectWorkspaceDirs ?? {}),
          [projectId]: selected,
        },
      };
      writeConfig(next);
      try {
        writeSpaceManifest(
          selected,
          projectId,
          typeof payload?.controllerUrl === "string" ? payload.controllerUrl : undefined,
        );
      } catch (error) {
        console.warn(`[desktop] failed to write space manifest: ${String(error)}`);
      }
      const runtimeForProject =
        desktopRuntime && desktopRuntime.projectId === projectId ? desktopRuntime : null;
      return {
        ok: true as const,
        path: selected,
        state: validation.state,
        runtimeRestartRequired: Boolean(runtimeForProject),
      };
    },
  );

  ipcMain.handle(
    "instafy:getProjectWorkspaceBinding",
    async (event, payload: { projectId?: string }) => {
      assertAllowedCaller(event);
      const projectId = typeof payload?.projectId === "string" ? payload.projectId.trim() : "";
      if (!projectId) {
        throw new Error("getProjectWorkspaceBinding requires projectId.");
      }
      const config = readConfig();
      const bound = config.projectWorkspaceDirs?.[projectId]?.trim() || null;
      const root = config.workspaceDir?.trim() || resolveDefaultWorkspaceDir();
      return {
        path: bound,
        defaultPath: path.join(root, projectId),
      };
    },
  );

  ipcMain.handle(
    "instafy:clearProjectWorkspaceBinding",
    async (event, payload: { projectId?: string }) => {
      assertAllowedCaller(event);
      const projectId = typeof payload?.projectId === "string" ? payload.projectId.trim() : "";
      if (!projectId) {
        throw new Error("clearProjectWorkspaceBinding requires projectId.");
      }
      const config = readConfig();
      if (!config.projectWorkspaceDirs?.[projectId]) {
        return { ok: true as const };
      }
      const nextDirs = { ...config.projectWorkspaceDirs };
      delete nextDirs[projectId];
      writeConfig({ ...config, projectWorkspaceDirs: nextDirs });
      return { ok: true as const };
    },
  );

  ipcMain.handle("instafy:selectRuntimeBinary", async (event) => {
    assertAllowedCaller(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    const selected = await promptForRuntimeBinary(window);
    if (!selected) {
      return null;
    }
    const config = readConfig();
    const next: DesktopAppConfig = { ...config, runtimeBinaryPath: selected };
    writeConfig(next);
    return { runtimeBinaryPath: selected };
  });

  ipcMain.handle("instafy:desktopRuntimeStatus", async (event) => {
    assertAllowedCaller(event);
    if (!desktopRuntime) {
      if (desktopRuntimeStoppedByItself) {
        return { running: false, ...desktopRuntimeStoppedByItself, stoppedReason: "exited" };
      }
      return desktopRuntimeStoppedForDeletedSpace
        ? {
            running: false,
            projectId: desktopRuntimeStoppedForDeletedSpace,
            stoppedReason: "space_deleted",
          }
        : { running: false };
    }
    return {
      running: true,
      pid: desktopRuntime.handle.pid,
      runtimeId: desktopRuntime.runtimeId,
      projectId: desktopRuntime.projectId,
      controllerUrl: desktopRuntime.controllerUrl,
      logFilePath: desktopRuntime.logFilePath,
    };
  });

  ipcMain.handle("instafy:localHardwareHostStatus", async (event): Promise<DesktopLocalHardwareHostStatus> => {
    assertAllowedCaller(event);
    return getDesktopLocalHardwareHostStatus();
  });

  ipcMain.handle("instafy:localHardwareSerialList", async (event): Promise<SerialPortListResult> => {
    assertAllowedCaller(event);
    return listHardwareSerialPorts();
  });

  ipcMain.handle(
    "instafy:localHardwareIoOpportunities",
    async (event): Promise<LocalHardwareIoOpportunityListResult> => {
      assertAllowedCaller(event);
      return listHardwareIoOpportunities();
    },
  );

  ipcMain.handle(
    "instafy:localHardwareIoRunAction",
    async (
      event,
      payload: LocalHardwareIoActionRunRequest,
    ): Promise<LocalHardwareIoActionRunResult> => {
      assertAllowedCaller(event);
      return runHardwareIoAction(payload);
    },
  );

  ipcMain.handle(
    "instafy:localHardwareSerialProbe",
    async (event, payload: { path?: string } | null): Promise<SerialPortProbeResult> => {
      assertAllowedCaller(event);
      const devicePath = typeof payload?.path === "string" ? payload.path : "";
      return probeHardwareSerialPort(devicePath);
    },
  );

  // Studio's settings can show and reset the remembered location answer. There
  // is deliberately no IPC to grant it: only the native question can.
  ipcMain.handle("instafy:locationPermissionStatus", async (event) => {
    assertAllowedCaller(event);
    return { state: studioPermissionHandlers.locationPermissionState() };
  });

  ipcMain.handle("instafy:locationPermissionReset", async (event) => {
    assertAllowedCaller(event);
    return { state: studioPermissionHandlers.resetLocationPermission() };
  });

  ipcMain.handle("instafy:desktopUpdaterStatus", async (event) => {
    assertAllowedCaller(event);
    return desktopUpdaterStatus;
  });

  ipcMain.handle("instafy:desktopUpdaterSetAutomatic", (event, enabled: unknown) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    if (typeof enabled !== "boolean") throw new Error("Expected an automatic update preference.");
    return setAutomaticDesktopUpdates(enabled);
  });

  ipcMain.handle("instafy:desktopUpdaterOfferAutomatic", (event) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    return offerAutomaticDesktopUpdates();
  });

  ipcMain.handle("instafy:desktopUpdaterSetRestartBlocked", (event, blocked: unknown) => {
    assertAllowedCaller(event);
    assertStudioRendererGenerationCurrent(captureStudioRendererGeneration(event));
    const state = studioRendererGenerations.get(event.sender.id);
    if (state) state.restartBlocked = blocked !== false;
  });

  ipcMain.handle("instafy:desktopUpdaterCheck", async (event) => {
    assertAllowedCaller(event);
    return await triggerDesktopUpdaterCheck();
  });

  ipcMain.handle("instafy:desktopUpdaterDownload", async (event) => {
    assertAllowedCaller(event);
    return await triggerDesktopUpdaterDownload();
  });

  ipcMain.handle("instafy:desktopUpdaterInstall", async (event) => {
    assertAllowedCaller(event);
    return triggerDesktopUpdaterInstall();
  });

  ipcMain.handle("instafy:desktopVoiceHostStatus", async (event) => {
    assertAllowedCaller(event);
    if (!desktopVoiceHostSupervisor) {
      return { enabled: false };
    }
    return await desktopVoiceHostSupervisor.getStatus();
  });

  ipcMain.handle("instafy:desktopVoiceHostRestart", async (event) => {
    assertAllowedCaller(event);
    if (!desktopVoiceHostSupervisor) {
      return { enabled: false };
    }
    return await desktopVoiceHostSupervisor.restart();
  });

  ipcMain.handle("instafy:desktopVoiceHostBootstrap", async (event, payload: DesktopVoiceHostBootstrapRequest) => {
    assertAllowedCaller(event);
    if (!desktopVoiceHostSupervisor) {
      return {
        ok: false,
        action: payload?.action ?? "check",
        dryRun: payload?.dryRun === true,
        error: "Desktop voice host supervisor is unavailable.",
        status: null,
        hostStatus: { enabled: false },
      };
    }
    return await desktopVoiceHostSupervisor.bootstrap(
      payload?.action === "install_transcription"
        ? "install_transcription"
        : payload?.action === "remove_transcription"
          ? "remove_transcription"
          : "check",
      payload?.dryRun === true,
    );
  });

  ipcMain.handle("instafy:desktopVoiceHostSetEnabled", async (event, payload: DesktopVoiceHostSetEnabledRequest) => {
    assertAllowedCaller(event);
    const enabled = payload?.enabled === true;
    const config = readConfig();
    writeConfig({
      ...config,
      desktopVoiceHostEnabled: enabled,
    });
    await rebuildDesktopVoiceInfrastructure();
    if (!desktopVoiceHostSupervisor) {
      return { enabled: false };
    }
    return await desktopVoiceHostSupervisor.getStatus();
  });

  ipcMain.handle("instafy:desktopSpeechTunnelStatus", async (event) => {
    assertAllowedCaller(event);
    if (!desktopSpeechTunnelSupervisor) {
      return { enabled: false, state: "idle", managed: false, localPort: 8796, readyPath: "/health" };
    }
    return await desktopSpeechTunnelSupervisor.getStatus();
  });

  ipcMain.handle(
    "instafy:desktopSpeechTunnelStart",
    async (event, payload: DesktopSpeechTunnelStartRequest) => {
      const callerUrl = assertAllowedCaller(event);
      if (!desktopSpeechTunnelSupervisor) {
        return {
          enabled: false,
          state: "idle",
          managed: false,
          localPort: 8796,
          readyPath: "/health",
        };
      }
      const controllerCredentialMode =
        payload?.controllerCredentialMode === "ambient" ? "ambient" : "fixed";
      const requestedControllerUrl =
        typeof payload?.controllerUrl === "string" ? payload.controllerUrl.trim() : "";
      const controllerUrl = resolveTrustedDesktopControllerForStart({
        appUrl: getStartUrl(),
        callerUrl,
        requestedControllerUrl,
        isPackaged: app.isPackaged,
        startKind: "speech_tunnel",
        credentialMode: controllerCredentialMode,
      });
      const controllerAccessToken =
        typeof payload?.controllerAccessToken === "string"
          ? payload.controllerAccessToken.trim()
          : "";
      const visibleIdentity =
        controllerCredentialMode === "ambient"
          ? normalizeVisibleInstafySession(await resolveVisibleSupabaseSession(event))
          : null;
      assertDesktopControllerStartSessionBinding({
        credentialMode: controllerCredentialMode,
        controllerAccessToken,
        visibleSession: visibleIdentity,
      });
      const options: DesktopSpeechTunnelStartOptions = {
        projectId: typeof payload?.projectId === "string" ? payload.projectId.trim() : "",
        controllerUrl,
        controllerAccessToken,
        controllerCredentialMode,
        forceRestart: payload?.forceRestart === true,
      };
      if (payload?.waitForReady === false) {
        return desktopSpeechTunnelSupervisor.startInBackground(options);
      }
      return await desktopSpeechTunnelSupervisor.ensureRunning(options);
    },
  );

  ipcMain.handle("instafy:desktopSpeechTunnelStop", async (event) => {
    assertAllowedCaller(event);
    if (!desktopSpeechTunnelSupervisor) {
      return { enabled: false, state: "idle", managed: false, localPort: 8796, readyPath: "/health" };
    }
    await desktopSpeechTunnelSupervisor.stop();
    return await desktopSpeechTunnelSupervisor.getStatus();
  });

  ipcMain.handle(
    "instafy:desktopExtensionInvoke",
    async (event, request: DesktopExtensionInvokeRequest) => {
      const callerUrl = assertAllowedCaller(event);
      const host = await resolveDesktopExtensionHost(event, callerUrl, request);
      return await invokeDesktopExtensionWithLaunchGrants({
        registry: CURRENT_DESKTOP_EXTENSION_REGISTRY,
        extensionId: typeof request?.extensionId === "string" ? request.extensionId : "",
        methodId: typeof request?.method === "string" ? request.method : "",
        payload: request?.payload,
        host,
        withRuntimeLock: serializeDesktopRuntimeMutation,
        runningRuntime: () => {
          const runtime = desktopRuntime;
          return runtime
            ? {
                handle: runtime,
                projectId: runtime.projectId,
                controllerOrigin: runtime.controllerUrl,
                instafyUserId: runtime.launchGrantUserId,
                launchGrants: runtime.launchGrants,
              }
            : null;
        },
        replaceRuntime: (runtime) => replaceDesktopRuntimeForConsentChange(runtime.handle),
        onGrantError: logDesktopRuntimeLaunchGrantError,
        // The change was made: Studio shows it, and the runtime as stopped
        // when its replacement did not start.
        onReplaceError: (error) => {
          desktopLog("warn", "[instafy-desktop] runtime replacement after a launch grant change failed", {
            message: error instanceof Error ? error.message : String(error),
          });
        },
      });
    },
  );

  ipcMain.handle(
    "instafy:startDesktopRuntime",
    async (event, request: DesktopRuntimeStartRequest | DesktopRuntimeResumeRequest): Promise<DesktopRuntimeStartResponse | null> => {
      const callerUrl = assertAllowedCaller(event);
      const restore = "restoreWorkspace" in request;
      const resume = restore || "resumeAfterUpdate" in request;
      const resumeLease = resume ? captureStudioRendererGeneration(event) : null;
      const handoffCurrent = () => !restore || !request.handoffId ||
        personalBrowserHost?.hasPendingHandoff(request.projectId, request.handoffId);
      const personalBrowserRendererLease = !resume && request.enablePersonalBrowser === true
        ? captureStudioRendererGeneration(event)
        : null;
      const launchRuntime = () => serializeDesktopRuntimeMutation(async () => {
        let payload: DesktopRuntimeStartRequest;
        if (resume) {
          let hint: DesktopRuntimeUpdateResume | DesktopWorkspaceResume | undefined;
          if (restore) {
            if (desktopRuntime || desktopQuitCoordination) return null;
            if (pausedPersonalBrowserRuntime) {
              // Manual takeover has no handoff id. It cannot consume a
              // sign-in handoff or start anything with browser authority.
              if (pausedPersonalBrowserRuntime.projectId !== request.projectId ||
                  pausedPersonalBrowserRuntime.handoffId !== request.handoffId ||
                  personalBrowserHost?.getStatus().agentControlEnabled || !handoffCurrent()) return null;
              hint = pausedPersonalBrowserRuntime.displacedWorkspace;
              pausedPersonalBrowserRuntime.displacedWorkspace = undefined;
            } else {
              if (request.handoffId) return null;
              hint = reopenWorkspace;
              reopenWorkspace = undefined;
            }
            if (!hint) return null;
          } else {
            hint = pendingRuntimeResume;
            pendingRuntimeResume = undefined;
            if (!hint || desktopRuntime || pausedPersonalBrowserRuntime ||
                !desktopUpdaterStatus.automaticUpdates) return null;
          }
          const session = normalizeVisibleInstafySession(await withDesktopRuntimeTimeout(
            resolveVisibleSupabaseSession(event), DESKTOP_RENDERER_SESSION_TIMEOUT_MS, "Workspace session",
          ));
          if (!resumeLease || !studioRendererGenerationIsCurrent(resumeLease)) return null;
          if (!session) return null;
          const projectId = projectToResume(hint, session.userId, app.getVersion(), restore ? request : undefined);
          if (!projectId) return null;
          payload = {
            projectId, displayName: "Instafy Desktop", controllerUrl: request.controllerUrl,
            controllerCredentialMode: "ambient", controllerAccessToken: session.accessToken,
          };
        } else {
          pendingRuntimeResume = undefined;
          reopenWorkspace = undefined;
          payload = request;
        }
        if (personalBrowserRendererLease) {
          assertStudioRendererGenerationCurrent(personalBrowserRendererLease);
        }
        const window = BrowserWindow.fromWebContents(event.sender);

      const requestedProjectId =
        typeof payload?.projectId === "string" ? payload.projectId.trim() : "";
      if (!requestedProjectId) {
        throw new Error("startDesktopRuntime requires projectId.");
      }
      if (deletedDesktopRuntimeSpaces.has(desktopRuntimeSpaceKey(requestedProjectId))) {
        throw new Error("This space was deleted.");
      }
      const enablePersonalBrowser = payload?.enablePersonalBrowser === true;
      const personalBrowserOwnerId = enablePersonalBrowser
        ? requirePersonalBrowserOwnerId(payload?.personalBrowserOwnerId)
        : null;
      if (
        personalBrowserOwnerId &&
        !personalBrowserHost?.isOwnedBy(personalBrowserOwnerId)
      ) {
        throw new Error("Personal Browser ownership changed before its desktop runtime started.");
      }
      const personalBrowserCredentials = enablePersonalBrowser
        ? personalBrowserHost?.getControlCredentials(requestedProjectId) ?? null
        : null;
      if (enablePersonalBrowser && !personalBrowserCredentials) {
        throw new Error(
          "Personal Browser must be open for this project before starting its desktop runtime.",
        );
      }
      let personalBrowserRuntimeConnection: Awaited<
        ReturnType<typeof resolvePersonalBrowserRuntimeConnection>
      > | null = null;
      if (enablePersonalBrowser) {
        try {
          personalBrowserRuntimeConnection = await resolvePersonalBrowserRuntimeConnection(
            {
              controllerUrl: payload?.controllerUrl,
              controllerAccessToken: payload?.controllerAccessToken,
              proxyBaseUrl: payload?.proxyBaseUrl,
              ambientProxyBaseUrl: process.env.PROXY_BASE_URL,
            },
            {
              appUrl: getStartUrl(),
              callerUrl,
              packaged: app.isPackaged,
              attestedProfileUserId: personalBrowserProfile?.userId ?? null,
              resolveCurrentSession: () => resolveVisibleSupabaseSession(event),
            },
          );
          if (personalBrowserRendererLease) {
            assertStudioRendererGenerationCurrent(personalBrowserRendererLease);
          }
        } catch (error) {
          const activeRuntime = desktopRuntime;
          personalBrowserHost?.pauseAgentControl();
          personalBrowserHost?.setRuntimeId(requestedProjectId, null);
          pausedPersonalBrowserRuntime = null;
          if (
            activeRuntime?.personalBrowser &&
            activeRuntime.projectId === requestedProjectId
          ) {
            await stopAndDispositionDesktopRuntime(
              activeRuntime,
              "personal_browser_connection_failed",
            );
            if (desktopRuntime?.handle === activeRuntime.handle) {
              desktopRuntime = null;
            }
          }
          throw error;
        }
      }

      const projectId = requestedProjectId;
      const requestedControllerUrl =
        personalBrowserRuntimeConnection?.controllerUrl ??
        (typeof payload?.controllerUrl === "string" ? payload.controllerUrl.trim() : "");
      const controllerAccessToken =
        personalBrowserRuntimeConnection?.controllerAccessToken ??
        (typeof payload?.controllerAccessToken === "string"
          ? payload.controllerAccessToken.trim()
          : "");
      if (!requestedControllerUrl) {
        throw new Error("startDesktopRuntime requires controllerUrl.");
      }
      if (!controllerAccessToken) {
        throw new Error("startDesktopRuntime requires controllerAccessToken.");
      }
      const trustedControllerBinding =
        await resolveDesktopRuntimeControllerCredentialProvenance({
          event,
          callerUrl,
          controllerUrl: requestedControllerUrl,
          controllerAccessToken,
          requestedMode: payload?.controllerCredentialMode,
        });
      const controllerUrl = trustedControllerBinding.controllerUrl;
      const controllerCredentialProvenance = trustedControllerBinding.provenance;
      // Launch grants go only to a start bound to the visible session, for
      // that session's user (4.3). A Personal Browser runtime never offers a
      // local engine, so its starts are granted nothing.
      const launchGrantUserId = resolveDesktopRuntimeLaunchGrantUserId({
        enablePersonalBrowser,
        boundUserId: trustedControllerBinding.boundUserId,
      });
      const launchGrants = await resolveDesktopRuntimeLaunchGrants({
        projectId: requestedProjectId,
        controllerOrigin: controllerUrl,
        instafyUserId: launchGrantUserId,
      });

      // New consent may have been given since quit. Only an explicit start
      // or the owning feature may start a workspace with a launch grant.
      if (restore && desktopRuntimeLaunchGrantsHeld(launchGrants)) return null;
      let displacedWorkspace: DesktopWorkspaceResume | undefined;
      if (desktopRuntime) {
        const sameProject = desktopRuntime.projectId === requestedProjectId;
        const samePersonalBrowser = personalBrowserCredentials
          ? desktopRuntime.personalBrowser?.controlUrl === personalBrowserCredentials.controlUrl &&
            desktopRuntime.personalBrowser.token === personalBrowserCredentials.token &&
            desktopRuntime.personalBrowser.projectId === personalBrowserCredentials.projectId
          : !desktopRuntime.personalBrowser;
        const sameLaunchGrants = desktopRuntimeLaunchGrantsEqual(
          desktopRuntime.launchGrants,
          launchGrants,
        );
        const controllerCredentialAction =
          resolveDesktopRuntimeControllerCredentialAction({
            currentControllerUrl: desktopRuntime.controllerUrl,
            currentCredentialProvenance:
              desktopRuntime.controllerCredentialProvenance,
            currentAccessToken:
              desktopRuntime.restartOptions.controllerAccessToken ?? "",
            requestedControllerUrl: controllerUrl,
            requestedCredentialProvenance: controllerCredentialProvenance,
            requestedAccessToken: controllerAccessToken,
          });
        if (
          sameProject &&
          samePersonalBrowser &&
          sameLaunchGrants &&
          controllerCredentialAction !== "replace"
        ) {
          if (controllerCredentialAction === "rotate") {
            updateDesktopRuntimeControllerAccessToken(
              desktopRuntime,
              controllerAccessToken,
            );
          }
          // The runtime now serves this start: a later consent change is
          // resolved for the user it is bound to.
          desktopRuntime.launchGrantUserId = launchGrantUserId;
          return {
            pid: desktopRuntime.handle.pid,
            logFilePath: desktopRuntime.logFilePath,
            runtimeId: desktopRuntime.runtimeId,
          };
        }
        // One desktop runtime at a time: switching projects replaces the
        // running runtime instead of silently handing back the wrong one.
        const previous = desktopRuntime;
        if (
          (await confirmReplacingDesktopRuntime(previous, { consentChange: false })) === "keep"
        ) {
          throw new Error(
            "Instafy kept the work on this computer running, so it did not start again.",
          );
        }
        await stopReplacedDesktopRuntime(previous);
        displacedWorkspace = enablePersonalBrowser && sameProject &&
          previous.controllerUrl === controllerUrl && previous.launchGrantUserId === trustedControllerBinding.boundUserId &&
          !desktopRuntimeLaunchGrantsHeld(previous.launchGrants)
          ? workspaceResumeHint(previous, app.getVersion()) : undefined;
      }

      const config = readConfig();
      const workspaceDir =
        (typeof payload.workspaceDir === "string" && payload.workspaceDir.trim().length > 0
          ? payload.workspaceDir.trim()
          : config.workspaceDir?.trim()) ?? resolveDefaultWorkspaceDir();
      fs.mkdirSync(workspaceDir, { recursive: true });
      const workspaceProjectDir = config.projectWorkspaceDirs?.[projectId]?.trim() || undefined;

      const logFilePath = resolveLogFilePath(projectId);
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });

      const controllerHost = (() => {
        try {
          return new URL(controllerUrl).hostname;
        } catch {
          return "";
        }
      })();
      const computedProxyOverride =
        controllerHost === "127.0.0.1" ||
        controllerHost === "localhost" ||
        controllerHost === "::1" ||
        controllerHost === ""
          ? "http://127.0.0.1:8789"
          : "";
      const requestedProxy =
        typeof payload.proxyBaseUrl === "string" ? payload.proxyBaseUrl.trim() : "";
      const effectiveProxy =
        personalBrowserRuntimeConnection?.proxyBaseUrl ??
        (enablePersonalBrowser
          ? ""
          : requestedProxy ||
            (typeof process.env.PROXY_BASE_URL === "string"
              ? process.env.PROXY_BASE_URL.trim()
              : "") ||
            computedProxyOverride);

      let runtimeBinaryPath = "";
      if (app.isPackaged) {
        // A packaged runtime can receive the short-lived Personal Browser
        // capability. Never hand that capability to an executable selected by
        // renderer payload, mutable config, or process environment.
        runtimeBinaryPath = await resolveVerifiedBundledRuntimeAgent({
          resourcesPath: process.resourcesPath,
        });
      } else {
        runtimeBinaryPath =
          (typeof payload.runtimeBinaryPath === "string"
            ? payload.runtimeBinaryPath.trim()
            : "") ||
          (config.runtimeBinaryPath?.trim() ?? "") ||
          (typeof process.env.INSTAFY_RUNTIME_AGENT_BIN === "string"
            ? process.env.INSTAFY_RUNTIME_AGENT_BIN.trim()
            : "");
      }

      const displayName =
        (typeof payload.displayName === "string" && payload.displayName.trim().length > 0
          ? payload.displayName.trim()
          : null) ?? os.hostname();
      if (resumeLease && (!studioRendererGenerationIsCurrent(resumeLease) || !handoffCurrent())) return null;
      // An explicit start supersedes any suspended Personal Browser launch.
      pausedPersonalBrowserRuntime = null;

      const startAttempt = async (binaryPathOverride?: string) => {
        const restartOptions: DesktopRuntimeRestartOptions = {
          projectId,
          controllerUrl,
          controllerAccessToken,
          runtimeBinaryPath: binaryPathOverride ?? (runtimeBinaryPath || undefined),
          workspaceDir,
          workspaceProjectDir,
          displayName,
          parentDispositionsRuntimeOnShutdown: true,
          env: effectiveProxy ? { PROXY_BASE_URL: effectiveProxy } : undefined,
          logging: { logFilePath, teeToStdout: false },
        };
        const handle = await startDesktopRuntime({
          ...restartOptions,
          personalBrowser: personalBrowserCredentials ?? undefined,
          launchGrants: desktopRuntimeLaunchGrantsForStart(launchGrants),
        });
        const runtimeId = handle.runtimeId;
        if (!runtimeId) {
          await stopDesktopRuntime(handle).catch(() => undefined);
          throw new Error("Controller did not assign a desktop runtime id.");
        }
        if (personalBrowserCredentials && personalBrowserOwnerId) {
          const currentStatus = personalBrowserHost?.getStatus();
          const currentCredentials = personalBrowserHost?.getControlCredentials(projectId);
          const bindingStillCurrent = Boolean(
            (!personalBrowserRendererLease ||
              studioRendererGenerationIsCurrent(personalBrowserRendererLease)) &&
            personalBrowserHost?.isOwnedBy(personalBrowserOwnerId) &&
              currentStatus?.agentControlEnabled &&
              currentCredentials?.controlUrl === personalBrowserCredentials.controlUrl &&
              currentCredentials?.token === personalBrowserCredentials.token &&
              currentCredentials?.projectId === personalBrowserCredentials.projectId,
          );
          if (!bindingStillCurrent) {
            await stopAndDispositionDesktopRuntime(
              {
                handle,
                projectId,
                controllerUrl,
                controllerCredentialProvenance,
                logFilePath,
                runtimeId,
                personalBrowser: personalBrowserCredentials ?? undefined,
                restartOptions,
                launchGrantUserId,
                launchGrants,
              },
              "desktop_runtime_start_aborted",
            );
            throw new Error(
              "Personal Browser control changed before its desktop runtime finished starting.",
            );
          }
        }
        registerDesktopRuntime(handle, {
          projectId,
          displacedWorkspace,
          controllerUrl,
          controllerCredentialProvenance,
          logFilePath,
          runtimeId,
          personalBrowser: personalBrowserCredentials ?? undefined,
          restartOptions,
          launchGrantUserId,
          launchGrants,
        });
        return handle;
      };

      try {
        const handle = await startAttempt();
        return { pid: handle.pid, logFilePath, runtimeId: handle.runtimeId };
      } catch (error) {
        let finalError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!resume && !app.isPackaged && message.includes("Unable to locate runtime-agent binary")) {
          const selected = await promptForRuntimeBinary(window);
          if (selected) {
            const nextConfig: DesktopAppConfig = { ...config, runtimeBinaryPath: selected };
            writeConfig(nextConfig);
            try {
              const handle = await startAttempt(selected);
              return { pid: handle.pid, logFilePath, runtimeId: handle.runtimeId };
            } catch (selectedError) {
              finalError = selectedError;
            }
          }
        }
        if (personalBrowserCredentials) {
          const currentStatus = personalBrowserHost?.getStatus();
          if (currentStatus?.projectId === projectId) {
            personalBrowserHost?.pauseAgentControl();
            personalBrowserHost?.setRuntimeId(projectId, null);
          }
        }
        throw finalError;
      }
      });
      if (personalBrowserRendererLease) {
        return serializePersonalBrowserMutation(launchRuntime);
      }
      return launchRuntime();
    },
  );

  ipcMain.handle("instafy:stopDesktopRuntime", async (event) => {
    assertAllowedCaller(event);
    await serializeDesktopRuntimeMutation(async () => {
      pendingRuntimeResume = undefined;
      reopenWorkspace = undefined;
      const runtime = desktopRuntime;
      pausedPersonalBrowserRuntime = null;
      // The person wants nothing running here, also when the runtime had
      // already exited by itself: that exit starts nothing again.
      desktopRuntimeStoppedByItself = null;
      if (!runtime) {
        return;
      }
      await stopAndDispositionDesktopRuntime(runtime, "desktop_runtime_stopped_by_user");
      if (desktopRuntime?.handle === runtime.handle) {
        desktopRuntime = null;
      }
      revokePersonalBrowserRuntimeBinding(runtime);
      if (!runtime.personalBrowser && runtime.runtimeId) {
        personalBrowserHost?.setRuntimeId(runtime.projectId, null);
      }
    });
  });
});

app.on("before-quit", (event) => {
  if (desktopQuitApproved) {
    return;
  }
  event.preventDefault();
  void requestCoordinatedDesktopQuit({
    installUpdate: isDesktopUpdaterReadyToInstall(),
  });
});


// The shell hides the macOS title bar, which also removes the OS drag handle,
// so it must supply one. A fixed strip across the top carries
// -webkit-app-region: drag (making the window movable there), and a matching
// document inset keeps app content clear of the floating traffic lights. This
// is injected by the shell rather than the frontend on purpose: the packaged
// app loads a remotely hosted frontend that versions independently, and an
// undraggable window is not an acceptable failure mode for a frontend that
// happens to be older or newer than this release.
const MAC_WINDOW_CHROME_INSET_PX = 38;
// The traffic lights are three 12px dots on a 20px pitch starting at x=13, so
// they end at x=65. 80 clears them with room to spare and still stops short of
// the integrated layout's first tab (the 64px rail plus a 24px offset = 88).
const MAC_WINDOW_CHROME_DRAG_CORNER_WIDTH_PX = 80;
async function applyMacWindowChromeDragRegion(webContents: Electron.WebContents): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  try {
    await webContents.insertCSS(
      // Feed the app's own safe-area variable rather than padding the
      // document. The frontend already routes that variable through every
      // surface that must clear a notch -- the workspace header, dialogs,
      // toasts, floating menus -- so the header absorbs the inset and the
      // traffic lights sit INSIDE it. Padding <html> instead stacked an empty
      // strip above the app's header: two bars where the design wants one.
      `:root { --safe-area-inset-top: ${MAC_WINDOW_CHROME_INSET_PX}px; }` +
        // The drag strip stays regardless, and stays transparent: it is the
        // only thing guaranteeing the window can be moved, for any frontend
        // version, including one that ignores the variable entirely.
        //
        // It is a CORNER, not a full-width bar. It used to span the window,
        // which made the top row unusable for anything interactive: at
        // z-index max, a tab raised into it receives a window drag instead of
        // a click. Confining it beside the traffic lights lets the frontend
        // own the rest of that row (see `titleBarFree` in the preload) while
        // still guaranteeing a drag handle exists no matter what the frontend
        // does. The width covers the buttons with margin to spare and stops
        // well short of the first tab, which the integrated layout starts at
        // the rail's edge plus its own offset.
        `#instafy-mac-drag-region { position: fixed; top: 0; left: 0; ` +
        `width: ${MAC_WINDOW_CHROME_DRAG_CORNER_WIDTH_PX}px; ` +
        `height: ${MAC_WINDOW_CHROME_INSET_PX}px; z-index: 2147483647; -webkit-app-region: drag; }` +
        // Anything interactive that reaches into the strip must stay
        // clickable; only the bare strip drags.
        `#instafy-mac-drag-region * { -webkit-app-region: no-drag; }`,
    );
    // A real element, not a pseudo-element: -webkit-app-region on pseudo-
    // elements is unreliable in Chromium. Idempotent so repeated loads and
    // in-app navigations do not stack copies.
    await webContents.executeJavaScript(
      `(() => { if (!document.getElementById("instafy-mac-drag-region")) {` +
        `const el = document.createElement("div"); el.id = "instafy-mac-drag-region";` +
        `el.setAttribute("aria-hidden", "true"); document.body.prepend(el); } })();`,
      true,
    );
  } catch (error) {
    desktopLog("warn", "[instafy-desktop] failed to apply macOS window chrome", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// Updates must be reachable from the application menu, not only via
// background prompts. Electron's default menu has every standard role but no
// update item, so both desktop platforms rebuild it with that one addition:
// macOS in its app-menu idiom below, Windows via a File menu -- the stock
// default it would otherwise keep has devtools accelerators and no way to
// check for updates.
function installDesktopApplicationMenu() {
  if (process.platform === "win32") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "File",
          submenu: [
            {
              label: "Check for Updates…",
              click: () => {
                void checkForDesktopUpdatesInteractively();
              },
            },
            {
              label: "Location Permission…",
              click: () => {
                void showStudioLocationPermissionDialog();
              },
            },
            { type: "separator" },
            { role: "quit" },
          ],
        },
        { role: "editMenu" },
        { role: "viewMenu" },
        { role: "windowMenu" },
      ]),
    );
    return;
  }
  if (process.platform !== "darwin") {
    return;
  }
  // The app's name is spelled out here: these roles' own labels use Electron's
  // name for the app, the package's "@instafy/desktop-app". That name stays, as
  // the folder with the app's data goes by it.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "Instafy",
        submenu: [
          { role: "about", label: "About Instafy" },
          {
            id: "mac-computer-use",
            label: "Use a Mac App…",
            click: () => { void toggleMacAppFromMenu(); },
          },
          {
            label: "Check for Updates\u2026",
            click: () => {
              void checkForDesktopUpdatesInteractively();
            },
          },
          {
            label: "Location Permission\u2026",
            click: () => {
              void showStudioLocationPermissionDialog();
            },
          },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide", label: "Hide Instafy" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: "Quit Instafy" },
        ],
      },
      { role: "fileMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );
}
