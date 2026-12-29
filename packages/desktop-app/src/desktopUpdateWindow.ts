import { BrowserWindow } from "electron";
import path from "node:path";
import { getStudioWindow } from "./desktopWindows";
import type { DesktopUpdaterDownloadProgress } from "./desktopUpdaterProgress";
import { desktopLog } from "./logging";

// The native download prompt works even before Studio has loaded. Keep its
// progress window independent of the remote page, with no Studio privileges.
export function showDesktopUpdateProgress(onClose: () => void) {
  const win = new BrowserWindow({
    parent: getStudioWindow() ?? undefined,
    title: "Instafy update",
    width: 410, height: 172, useContentSize: true,
    show: false, resizable: false, fullscreenable: false, maximizable: false,
    autoHideMenuBar: true, skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "desktopUpdatePreload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, partition: "desktop-update-progress",
    },
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", event => event.preventDefault());
  win.once("closed", onClose);
  let latest: DesktopUpdaterDownloadProgress | undefined;
  let loaded = false;
  function update(progress: DesktopUpdaterDownloadProgress) {
    latest = progress;
    if (loaded && !win.isDestroyed()) win.webContents.send("instafy:updateProgress", progress);
  }
  function close() {
    if (!win.isDestroyed()) win.destroy();
  }
  void win.loadFile(path.join(__dirname, "../assets/desktop-update.html")).then(() => {
    if (win.isDestroyed()) return;
    loaded = true;
    if (latest) update(latest);
    win.show();
  }).catch(() => {
    if (win.isDestroyed()) return;
    desktopLog("warn", "[instafy-desktop] could not display download progress");
    close();
  });
  return { update, close };
}
