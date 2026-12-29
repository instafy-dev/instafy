import { getStudioWindow, getStudioWindows } from "./desktopWindows";
import { app, autoUpdater as nativeUpdater, dialog } from "electron";
import { autoUpdater } from "electron-updater";
import { desktopLog } from "./logging";
import { settleDesktopUpdaterDownload } from "./desktopUpdaterDownload";
import { nextDeclinedVersion, shouldPromptForUpdate } from "./desktopUpdaterPromptPolicy";
import {
  applyDesktopUpdaterDownloadProgress,
  clearDesktopUpdaterDownloadProgress,
  type DesktopUpdaterDownloadProgress,
} from "./desktopUpdaterProgress";

export type DesktopUpdaterPhase =
  | "idle"
  | "checking"
  | "update_available"
  | "downloading"
  | "downloaded"
  | "up_to_date"
  | "error";

export type DesktopUpdaterStatus = {
  isEnabled: boolean;
  automaticUpdates: boolean;
  channel: string;
  currentVersion: string;
  feedUrl: string;
  phase: DesktopUpdaterPhase;
  availableVersion?: string;
  lastCheckedAt?: string;
  lastDownloadedAt?: string;
  lastError?: string;
  lastInstallRequestAccepted?: boolean;
  downloadProgress?: DesktopUpdaterDownloadProgress;
};

export type DesktopUpdaterInstallRequest = {
  source: "native_prompt" | "renderer" | "automatic";
  availableVersion?: string;
};

export type DesktopUpdaterInstallRequestHandler = (
  request: DesktopUpdaterInstallRequest,
) => Promise<boolean> | boolean;

export type StartDesktopUpdaterOptions = {
  requestInstall?: DesktopUpdaterInstallRequestHandler;
  automaticUpdates?: boolean;
  saveAutomaticUpdates?: (enabled: boolean) => void;
  showDownloadProgress?: (onClose: () => void) => DownloadProgressWindow;
};

type DownloadProgressWindow = {
  update: (progress: DesktopUpdaterDownloadProgress) => void;
  close: () => void;
};

let saveAutomaticUpdates: StartDesktopUpdaterOptions["saveAutomaticUpdates"];
let preferenceChosen = false;
let showDownloadProgress: StartDesktopUpdaterOptions["showDownloadProgress"];
let progressWindow: DownloadProgressWindow | undefined;
const AUTOMATIC_RESTART_POLL_MS = 60_000;

const DEFAULT_DESKTOP_UPDATE_FEED_BASE_URL = "https://downloads.instafy.dev/desktop-app";
const DEFAULT_DESKTOP_UPDATE_CHANNEL = "stable";
// Six hours meant a release could sit unnoticed most of a working day. A
// check is one ~500-byte manifest fetch, so the interval was never paying for
// anything -- what actually costs the user is the PROMPT, and that is now
// bounded separately (see declinedVersion). Check often, interrupt rarely.
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
// Returning to the app is the moment an update is least disruptive to learn
// about, so focus triggers a check -- throttled, because focus fires whenever
// a window is clicked, alt-tabbed to, or restored.
const FOCUS_CHECK_THROTTLE_MS = 5 * 60 * 1000;
let lastCheckStartedAtMs = 0;
// A declined version stays declined. Without this, shortening the interval
// converts one polite prompt into a nag every interval forever.
let declinedVersion: string | null = null;

let promptInFlight = false;
let nativeUpdateInFlight = false;
let pendingDownloadedPromptVersion: string | null = null;
let suppressAvailablePrompt = false;
let installRequestHandler: DesktopUpdaterInstallRequestHandler | null = null;
let installRequestInFlight: Promise<boolean> | null = null;

function resolveDesktopUpdateChannel(): string {
  const explicit = process.env.INSTAFY_DESKTOP_UPDATE_CHANNEL?.trim();
  return explicit || DEFAULT_DESKTOP_UPDATE_CHANNEL;
}

function resolveDesktopUpdateFeedUrl(channel: string): string {
  const explicit = process.env.INSTAFY_DESKTOP_UPDATE_FEED_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  return `${DEFAULT_DESKTOP_UPDATE_FEED_BASE_URL}/${channel}`;
}

function buildDesktopUpdaterStatus(): DesktopUpdaterStatus {
  const channel = resolveDesktopUpdateChannel();
  return {
    isEnabled: app.isPackaged,
    automaticUpdates: false,
    channel,
    currentVersion: app.getVersion(),
    feedUrl: resolveDesktopUpdateFeedUrl(channel),
    phase: "idle",
  };
}

function showUpdaterMessageBox(options: Electron.MessageBoxOptions) {
  const window = getStudioWindow();
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

export function setAutomaticDesktopUpdates(enabled: boolean) {
  if (!app.isPackaged || !saveAutomaticUpdates) {
    throw new Error("Automatic updates are unavailable.");
  }
  saveAutomaticUpdates(enabled);
  preferenceChosen = true;
  desktopUpdaterStatus.automaticUpdates = enabled;
  if (enabled && desktopUpdaterStatus.phase === "update_available" && !promptInFlight) {
    void downloadDesktopUpdateNow();
  }
  return desktopUpdaterStatus;
}

function finishUpdaterPrompt() {
  promptInFlight = false;
  const pendingVersion = pendingDownloadedPromptVersion;
  pendingDownloadedPromptVersion = null;
  if (pendingVersion && !desktopUpdaterStatus.automaticUpdates) {
    void showDownloadedDesktopUpdatePrompt(pendingVersion);
  }
}

// Only ask on a version change, and remember either answer on this computer.
export async function offerAutomaticDesktopUpdates() {
  if (!app.isPackaged || preferenceChosen || promptInFlight || !saveAutomaticUpdates) return;
  promptInFlight = true;
  try {
    const result = await showUpdaterMessageBox({
      type: "question",
      buttons: ["Turn on automatic updates", "Keep asking"],
      defaultId: 1,
      cancelId: 1,
      title: "Instafy updated",
      message: "Install future updates automatically?",
      detail: "Instafy will download updates in the background and restart after 5 minutes without input, once local jobs finish. You can change this in App updates.",
    });
    if (!preferenceChosen) setAutomaticDesktopUpdates(result.response === 0);
  } finally {
    finishUpdaterPrompt();
    if (desktopUpdaterStatus.automaticUpdates && desktopUpdaterStatus.phase === "update_available") {
      void downloadDesktopUpdateNow();
    }
  }
}

async function runDesktopUpdateCheck(options: { suppressPrompts?: boolean; throttleMs?: number } = {}) {
  if (desktopUpdaterStatus.phase === "downloading" || desktopUpdaterStatus.phase === "downloaded") {
    return desktopUpdaterStatus;
  }
  if (options.throttleMs && Date.now() - lastCheckStartedAtMs < options.throttleMs) {
    return desktopUpdaterStatus;
  }
  lastCheckStartedAtMs = Date.now();
  if (!app.isPackaged) {
    desktopUpdaterStatus.isEnabled = false;
    desktopUpdaterStatus.lastError = "Desktop updates are only available in packaged builds.";
    return desktopUpdaterStatus;
  }
  if (options.suppressPrompts) {
    suppressAvailablePrompt = true;
  }
  try {
    desktopUpdaterStatus.phase = "checking";
    desktopUpdaterStatus.lastCheckedAt = new Date().toISOString();
    desktopUpdaterStatus.lastError = undefined;
    await autoUpdater.checkForUpdates();
    if (desktopUpdaterStatus.phase === "checking") {
      desktopUpdaterStatus.phase = "up_to_date";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    desktopUpdaterStatus.phase = "error";
    desktopUpdaterStatus.lastError = message;
    desktopLog("warn", "[instafy-desktop] updater check failed", {
      feedUrl: desktopUpdaterStatus.feedUrl,
      message,
    });
  } finally {
    if (
      desktopUpdaterStatus.phase === "up_to_date" ||
      desktopUpdaterStatus.phase === "error"
    ) {
      suppressAvailablePrompt = false;
    }
  }
  return desktopUpdaterStatus;
}

function showCurrentDownload() {
  try {
    progressWindow ??= showDownloadProgress?.(() => { progressWindow = undefined; });
    if (desktopUpdaterStatus.downloadProgress) progressWindow?.update(desktopUpdaterStatus.downloadProgress);
  } catch {
    desktopLog("warn", "[instafy-desktop] unable to open update progress");
  }
}

function finishDownloadProgress() {
  progressWindow?.close();
  progressWindow = undefined;
  setWindowDownloadIndicator(clearDesktopUpdaterDownloadProgress(desktopUpdaterStatus));
}

async function downloadDesktopUpdateNow(interactive = false) {
  if (desktopUpdaterStatus.phase === "downloading" || desktopUpdaterStatus.phase === "downloaded") {
    return desktopUpdaterStatus;
  }
  if (!app.isPackaged) {
    desktopUpdaterStatus.isEnabled = false;
    desktopUpdaterStatus.lastError = "Desktop updates are only available in packaged builds.";
    return desktopUpdaterStatus;
  }
  // Show activity before the first byte arrives, including cached downloads
  // that never emit a progress event. Values above 1 are indeterminate.
  setWindowDownloadIndicator(2);
  if (interactive) showCurrentDownload();
  await settleDesktopUpdaterDownload(
    desktopUpdaterStatus,
    () => autoUpdater.downloadUpdate(),
    (message) => {
      finishDownloadProgress();
      if (interactive) {
        void showUpdaterMessageBox({
          type: "warning", buttons: ["OK"], title: "Download failed",
          message: "Instafy couldn’t download the update. Try again in App updates.",
        }).catch(() => undefined);
      }
      desktopLog("warn", "[instafy-desktop] updater download failed", {
        feedUrl: desktopUpdaterStatus.feedUrl,
        message,
      });
    },
  );
  return desktopUpdaterStatus;
}

// With autoInstallOnAppQuit disabled, MacUpdater's "update-downloaded" only
// means its authenticated loopback feed is listening. Normally quitAndInstall
// would start Squirrel's asynchronous staging after we already stopped the
// runtime and approved quit. Finish that work before offering a restart.
function runNativeUpdateStep(step: "stage" | "install"): Promise<boolean> {
  return new Promise((resolve) => {
    const mac = process.platform === "darwin";
    const installer = mac ? nativeUpdater : autoUpdater;
    let feed = "";
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      app.removeListener("will-quit", onReady);
      if (step === "stage") {
        nativeUpdater.removeListener("update-downloaded", onStaged);
        nativeUpdater.removeListener("update-not-available", onFailure);
      }
      installer.removeListener("error", onFailure);
      nativeUpdateInFlight = false;
      resolve(ready);
    };
    const onReady = () => finish(true);
    // A timed-out Squirrel download can finish during a later attempt. Only
    // accept a ZIP from this download's local MacUpdater proxy.
    const onStaged = (_event: unknown, _notes: string, _name: string, _date: Date, url: string) => {
      if (typeof url === "string" && url.startsWith(`${feed}/`)) onReady();
    };
    const onFailure = () => finish(false);
    const timer = setTimeout(onFailure, step === "stage" ? 120_000 : 30_000);
    timer.unref();
    nativeUpdateInFlight = true;
    installer.once("error", onFailure);
    try {
      if (step === "stage") {
        feed = nativeUpdater.getFeedURL().replace(/\/+$/, "");
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(feed)) return onFailure();
        nativeUpdater.on("update-downloaded", onStaged);
        nativeUpdater.once("update-not-available", onFailure);
        nativeUpdater.checkForUpdates();
      } else {
        // quitAndInstall returns void even if the native restart stalls.
        app.once("will-quit", onReady);
        if (mac) autoUpdater.quitAndInstall();
        else autoUpdater.quitAndInstall(true, true); // Silent installer, then relaunch.
      }
    } catch {
      onFailure();
    }
  });
}

async function requestDownloadedDesktopUpdateInstall(
  source: DesktopUpdaterInstallRequest["source"],
) {
  if (!app.isPackaged || desktopUpdaterStatus.phase !== "downloaded") {
    desktopUpdaterStatus.lastInstallRequestAccepted = false;
    return desktopUpdaterStatus;
  }

  if (!installRequestHandler) {
    desktopUpdaterStatus.lastError = "Desktop update restart coordination is unavailable.";
    desktopUpdaterStatus.lastInstallRequestAccepted = false;
    desktopLog("warn", "[instafy-desktop] updater install request ignored", {
      reason: "install-request-handler-unavailable",
      source,
    });
    return desktopUpdaterStatus;
  }

  if (!installRequestInFlight) {
    const handler = installRequestHandler;
    const request: DesktopUpdaterInstallRequest = {
      source,
      availableVersion: desktopUpdaterStatus.availableVersion,
    };
    installRequestInFlight = Promise.resolve()
      .then(() => handler(request))
      .finally(() => {
        installRequestInFlight = null;
      });
  }

  const activeInstallRequest = installRequestInFlight;
  try {
    desktopUpdaterStatus.lastInstallRequestAccepted = await activeInstallRequest;
    if (desktopUpdaterStatus.lastInstallRequestAccepted) desktopUpdaterStatus.lastError = undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    desktopUpdaterStatus.lastError = message;
    desktopUpdaterStatus.lastInstallRequestAccepted = false;
    desktopLog("warn", "[instafy-desktop] updater install coordination failed", {
      message,
      source,
    });
  }
  return desktopUpdaterStatus;
}

export function isDesktopUpdaterReadyToInstall(): boolean {
  return app.isPackaged && desktopUpdaterStatus.phase === "downloaded";
}

/**
 * Performs the native installer handoff after the main process has approved an
 * update restart. Callers must complete runtime/job shutdown coordination first.
 */
export async function performDesktopUpdaterInstallAfterQuitApproved(automatic = false): Promise<boolean> {
  if (!isDesktopUpdaterReadyToInstall()) {
    return false;
  }
  if (process.platform !== "darwin" && !automatic) {
    autoUpdater.quitAndInstall();
    return true;
  }
  if (await runNativeUpdateStep("install")) return true;
  desktopUpdaterStatus.phase = "error";
  desktopUpdaterStatus.lastError = "Instafy could not restart. Reopen the app or use the installer.";
  return false;
}

function setWindowDownloadIndicator(value: number) {
  for (const window of getStudioWindows()) {
    window.setProgressBar(value);
  }
}

// The menu item's contract differs from background checks: a person clicked
// it, so silence is not an acceptable outcome. Found updates reuse the normal
// prompt flow; "already current" and failures get told to the user's face.
export async function checkForDesktopUpdatesInteractively() {
  const status = await runDesktopUpdateCheck();
  if (status.phase === "downloaded" && status.availableVersion) {
    await showDownloadedDesktopUpdatePrompt(status.availableVersion);
  } else if (status.phase === "downloading") {
    showCurrentDownload();
  } else if (status.phase === "up_to_date") {
    await showUpdaterMessageBox({
      type: "info",
      buttons: ["OK"],
      title: "You're up to date",
      message: `Instafy ${status.currentVersion} is the latest version.`,
    });
  } else if (status.phase === "error") {
    await showUpdaterMessageBox({
      type: "warning",
      buttons: ["OK"],
      title: "Could not check for updates",
      message: status.lastError ?? "The update check failed.",
      detail: "Check your connection and try again.",
    });
  }
  return status;
}

export function triggerDesktopUpdaterCheck() {
  return runDesktopUpdateCheck({ suppressPrompts: true });
}

export function triggerDesktopUpdaterDownload() {
  return downloadDesktopUpdateNow();
}

export function triggerDesktopUpdaterInstall() {
  return requestDownloadedDesktopUpdateInstall("renderer");
}

async function showDownloadedDesktopUpdatePrompt(version: string) {
  if (promptInFlight) {
    pendingDownloadedPromptVersion = version;
    return;
  }

  promptInFlight = true;
  try {
    const result = await showUpdaterMessageBox({
      type: "info",
      buttons: ["Restart and install", "Later"],
      defaultId: 0,
      cancelId: 1,
      title: "Update ready",
      message: `Instafy ${version} has been downloaded.`,
      detail: "Restart now to apply the update, or keep working and install it later.",
    });
    if (result.response === 0) {
      await requestDownloadedDesktopUpdateInstall("native_prompt");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    desktopLog("warn", "[instafy-desktop] updater restart prompt failed", { message });
  } finally {
    finishUpdaterPrompt();
  }
}

export function startDesktopUpdater(options: StartDesktopUpdaterOptions = {}) {
  desktopUpdaterStatus.isEnabled = app.isPackaged;
  installRequestHandler = options.requestInstall ?? null;
  saveAutomaticUpdates = options.saveAutomaticUpdates;
  preferenceChosen = typeof options.automaticUpdates === "boolean";
  desktopUpdaterStatus.automaticUpdates = app.isPackaged && options.automaticUpdates === true;
  showDownloadProgress = options.showDownloadProgress;
  if (!app.isPackaged) {
    return;
  }

  suppressAvailablePrompt = false;
  pendingDownloadedPromptVersion = null;
  desktopUpdaterStatus.channel = resolveDesktopUpdateChannel();
  desktopUpdaterStatus.currentVersion = app.getVersion();
  desktopUpdaterStatus.feedUrl = resolveDesktopUpdateFeedUrl(desktopUpdaterStatus.channel);
  const feedUrl = desktopUpdaterStatus.feedUrl;
  autoUpdater.autoDownload = false;
  // Runtime jobs must be drained or explicitly abandoned before the app exits.
  // Never let electron-updater bypass the main-process quit coordinator.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.setFeedURL({
    provider: "generic",
    url: feedUrl,
    // The downloads worker deliberately supports one RFC byte range per
    // request. Sequential ranges keep differential updates compatible with
    // R2 without requiring multipart/byteranges response assembly at the edge.
    useMultipleRangeRequest: false,
  });

  autoUpdater.on("error", (error) => {
    // MacUpdater re-emits Squirrel errors. The native step handles these
    // without passing native paths or the local feed URL to the renderer.
    if (nativeUpdateInFlight) return;
    const message = error instanceof Error ? error.message : String(error);
    if (desktopUpdaterStatus.phase !== "downloaded") {
      desktopUpdaterStatus.phase = "error";
    }
    desktopUpdaterStatus.lastError = message;
    finishDownloadProgress();
    desktopLog("warn", "[instafy-desktop] updater error", { feedUrl, message });
  });

  function reportProgress(event: Parameters<typeof applyDesktopUpdaterDownloadProgress>[1]) {
    setWindowDownloadIndicator(applyDesktopUpdaterDownloadProgress(desktopUpdaterStatus, event));
    if (desktopUpdaterStatus.downloadProgress) progressWindow?.update(desktopUpdaterStatus.downloadProgress);
  }
  autoUpdater.on("download-progress", (event) => {
    if (desktopUpdaterStatus.phase === "downloading" && !nativeUpdateInFlight) reportProgress(event);
  });

  autoUpdater.on("update-available", async (info) => {
    if (desktopUpdaterStatus.phase === "downloaded" || desktopUpdaterStatus.phase === "downloading") {
      suppressAvailablePrompt = false;
      return;
    }
    desktopUpdaterStatus.phase = "update_available";
    desktopUpdaterStatus.availableVersion = info.version;
    if (desktopUpdaterStatus.automaticUpdates) {
      suppressAvailablePrompt = false;
      void downloadDesktopUpdateNow();
      return;
    }
    // The status above still reports the update regardless, so the in-app
    // surface and the menu item can offer it whenever the user goes looking.
    const mayPrompt = shouldPromptForUpdate(info.version, {
      phase: desktopUpdaterStatus.phase,
      suppressAvailablePrompt,
      promptInFlight,
      declinedVersion,
    });
    if (suppressAvailablePrompt) {
      suppressAvailablePrompt = false;
    }
    if (!mayPrompt) {
      return;
    }
    promptInFlight = true;
    let shouldDownload = false;
    try {
      const result = await showUpdaterMessageBox({
        type: "info",
        buttons: ["Download update", "Later"],
        defaultId: 0,
        cancelId: 1,
        title: "Update available",
        message: `Instafy ${info.version} is available.`,
        detail: "Download it now, then choose when to restart and install it.",
        ...(!preferenceChosen && saveAutomaticUpdates ? {
          checkboxLabel: "Update automatically and restart after 5 minutes idle, once local jobs finish",
          checkboxChecked: false,
        } : {}),
      });
      shouldDownload = result.response === 0;
      declinedVersion = nextDeclinedVersion(info.version, shouldDownload, declinedVersion);
      if (shouldDownload && !preferenceChosen && saveAutomaticUpdates) {
        setAutomaticDesktopUpdates(result.checkboxChecked === true);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      desktopLog("warn", "[instafy-desktop] updater prompt failed", { message });
    } finally {
      finishUpdaterPrompt();
    }
    if (shouldDownload) {
      // EventEmitter does not observe rejected async-listener promises. The
      // download helper records failures into updater state and always settles.
      void downloadDesktopUpdateNow(true);
    }
  });

  autoUpdater.on("update-not-available", () => {
    setWindowDownloadIndicator(clearDesktopUpdaterDownloadProgress(desktopUpdaterStatus));
    if (desktopUpdaterStatus.phase === "downloaded") {
      suppressAvailablePrompt = false;
      return;
    }
    desktopUpdaterStatus.phase = "up_to_date";
    desktopUpdaterStatus.availableVersion = undefined;
    suppressAvailablePrompt = false;
  });

  autoUpdater.on("update-downloaded", async (info) => {
    if (process.platform === "darwin") {
      const total = desktopUpdaterStatus.downloadProgress?.totalBytes ?? 0;
      reportProgress({ percent: 100, transferred: total, total });
    }
    if (process.platform === "darwin" && !(await runNativeUpdateStep("stage"))) {
      finishDownloadProgress();
      const message = "macOS could not prepare the update. Try downloading it again or use the signed installer.";
      desktopUpdaterStatus.phase = "error";
      desktopUpdaterStatus.lastError = message;
      desktopLog("warn", "[instafy-desktop] macOS update staging failed");
      if (desktopUpdaterStatus.automaticUpdates) return;
      await showUpdaterMessageBox({
        type: "warning",
        buttons: ["OK"],
        title: "Could not prepare update",
        message,
      }).catch(() => undefined);
      return;
    }
    finishDownloadProgress();
    desktopUpdaterStatus.phase = "downloaded";
    desktopUpdaterStatus.availableVersion = info.version;
    desktopUpdaterStatus.lastDownloadedAt = new Date().toISOString();
    if (!desktopUpdaterStatus.automaticUpdates) await showDownloadedDesktopUpdatePrompt(info.version);
  });

  // Coming back to the app is when learning about an update costs least.
  app.on("browser-window-focus", () => {
    void runDesktopUpdateCheck({
      suppressPrompts: false,
      throttleMs: FOCUS_CHECK_THROTTLE_MS,
    });
  });

  void runDesktopUpdateCheck();
  setInterval(() => {
    void runDesktopUpdateCheck();
  }, UPDATE_CHECK_INTERVAL_MS).unref();
  setInterval(() => {
    if (desktopUpdaterStatus.automaticUpdates && isDesktopUpdaterReadyToInstall() &&
        !installRequestInFlight && !promptInFlight) {
      void requestDownloadedDesktopUpdateInstall("automatic");
    }
  }, AUTOMATIC_RESTART_POLL_MS).unref();
}

export const desktopUpdaterStatus = buildDesktopUpdaterStatus();
