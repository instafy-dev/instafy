import type { BrowserWindow } from "electron";

// Hidden page renderers are not Studio windows. Register the trusted shell
// explicitly so deep links, credentials and dialogs never target an Explore page.
const windows = new Set<BrowserWindow>();
export function registerStudioWindow(window: BrowserWindow) {
  windows.add(window);
  window.once("closed", () => windows.delete(window));
}
export function getStudioWindows(): BrowserWindow[] {
  return [...windows].filter((window) => !window.isDestroyed());
}
export function getStudioWindow(): BrowserWindow | null {
  const current = getStudioWindows();
  return current.find((window) => window.isFocused()) ?? current[0] ?? null;
}

export function focusMainWindow(mainWindow: BrowserWindow | null, openIfMissing?: () => void) {
  if (!mainWindow) {
    openIfMissing?.();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

/** Forward an already validated link only to a mounted Studio on its own origin.
 * The router owns the decision to stay when an editor has unfinished work. */
export function sendStudioLink(window: BrowserWindow, target: string, appOrigin: string): boolean {
  const contents = window.webContents;
  if (contents.isLoadingMainFrame()) return false;
  try {
    const frame = contents.mainFrame;
    const current = new URL(frame.url);
    const next = new URL(target);
    if (current.origin !== appOrigin || current.pathname !== "/studio" ||
        next.origin !== appOrigin || next.pathname !== "/studio" || next.hash) return false;
    frame.send("instafy:studioLink", next.pathname + next.search);
    return true;
  } catch {
    // The old frame can disappear between a click and delivery.
    return false;
  }
}

const opening = new WeakMap<BrowserWindow, symbol>();

/** A new link supersedes an offline retry. An aborted navigation (including
 * a draft blocking beforeunload) shouldn't prompt or retry around the user. */
export async function loadStudioDocument(window: BrowserWindow, target: string, askRetry: () => Promise<boolean>) {
  const attempt = Symbol();
  opening.set(window, attempt);
  const current = () => !window.isDestroyed() && opening.get(window) === attempt;
  while (current()) {
    try {
      await window.loadURL(target);
      return;
    } catch (error) {
      const failure = error as { code?: string; errno?: number };
      if (!current() || failure.code === "ERR_ABORTED" || failure.errno === -3) return;
      // Chromium can still be loading its error document when loadURL rejects.
      const previous = window.webContents.getURL();
      if (!await askRetry().catch(() => false) || !current() || previous !== window.webContents.getURL()) return;
    }
  }
}
