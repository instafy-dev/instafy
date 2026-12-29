import { BrowserWindow, shell, systemPreferences } from "electron";
import path from "node:path";

export type AccessCheck = "missing" | "failed" | "ready";
export type SetupStatus = AccessCheck | "denied" | "settings-error";

const settingsUrl = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

// A private sheet. No Studio preload, app data, or connection to the agent.
// Nothing in this window authorizes access to another app.
export function showMacAccessSetup(
  owner: BrowserWindow,
  signal: AbortSignal,
  check: (refresh: boolean) => Promise<AccessCheck>,
): Promise<boolean> {
  if (signal.aborted || owner.isDestroyed()) return Promise.resolve(false);
  const win = new BrowserWindow({
    parent: owner, modal: true, show: false, title: "Mac computer use",
    width: 496, height: 408, useContentSize: true, resizable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, "macComputerUseSetupPreload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, partition: "mac-accessibility-setup",
    },
  });
  const contents = win.webContents;
  contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  const appName = path.basename(path.resolve(process.execPath, "../../.."), ".app");

  return new Promise<boolean>((resolve) => {
    let closed = false;
    let requested = false;
    let checking = false;
    let pending: "focus" | "manual" | undefined;
    let status: SetupStatus = "missing";
    let poll: NodeJS.Timeout | undefined;
    let advance: NodeJS.Timeout | undefined;

    function finish(ready: boolean) {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      clearTimeout(advance);
      signal.removeEventListener("abort", cancel);
      if (!win.isDestroyed()) win.destroy();
      resolve(ready);
    }
    const cancel = () => finish(false);
    function render(next: SetupStatus) {
      if (closed) return;
      status = next;
      contents.send("mac-setup:status", { status, requested, appName });
    }

    // Only one helper request can be pending. Poll without prompting and
    // verify with an actual read of Instafy's own app role before continuing.
    async function verify(source: "poll" | "focus" | "manual") {
      if (closed || (source === "poll" && (status === "ready" || status === "failed"))) return;
      if (checking) {
        if (source !== "poll" && pending !== "manual") pending = source;
        return;
      }
      clearTimeout(advance);
      checking = true;
      try {
        const result = await check(source !== "poll");
        if (closed) return;
        if (result === "ready") {
          render("ready");
          // Don't start the window consent countdown behind System Settings.
          advance = setTimeout(() => {
            if (!closed && status === "ready" && win.isFocused()) finish(true);
          }, 1600);
        } else if (result === "failed") {
          render("failed");
        } else if (source === "manual" || (requested && status === "missing")) {
          render("denied");
        } else if (status === "ready" || status === "failed") {
          render("missing");
        }
      } catch {
        if (!closed) render("failed");
      } finally {
        checking = false;
        if (pending) {
          const next = pending;
          pending = undefined;
          void verify(next);
        }
      }
    }

    contents.ipc.on("mac-setup:action", (event, action: unknown) => {
      if (closed || event.senderFrame !== contents.mainFrame) return;
      if (action === "cancel") return cancel();
      if (action === "test") return void verify("manual");
      if (status === "ready") return;
      if (action === "request" && !requested) {
        requested = true;
        render("missing");
        // The macOS question is asynchronous. Never interpret its immediate
        // return value as the user's answer, or ask again on a timer.
        try { systemPreferences.isTrustedAccessibilityClient(true); }
        catch { render("settings-error"); }
      } else if (action === "settings") {
        requested = true;
        render("missing");
        void shell.openExternal(settingsUrl).catch(() => {
          if (status !== "ready") render("settings-error");
        });
      }
    });
    signal.addEventListener("abort", cancel, { once: true });
    win.once("closed", cancel);
    contents.once("render-process-gone", cancel);
    void win.loadFile(path.join(__dirname, "../assets/mac-computer-use-setup.html")).then(() => {
      if (closed) return;
      render("missing");
      win.show();
      win.on("focus", () => void verify("focus"));
      poll = setInterval(() => void verify("poll"), 1000);
    }).catch(cancel);
  });
}
