import { randomUUID } from "node:crypto";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContentsDidStartNavigationEventParams } from "electron";
import type { MacHelper } from "./macComputerUse";
import { studioControlLabels, studioControlRequest } from "./macStudioControls";

export function isStudioWindow(owner: BrowserWindow, origin: string) {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
  try {
    const url = new URL(owner.webContents.getURL());
    return url.origin === origin && origin !== "null" && /^\/studio\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

export const studioTarget = { app: "Instafy", window: "Studio" };

// Only the window already holding the Personal Browser lease can be bound.
// Keep the Swift system-app allowlist intact and never walk Electron's AX
// tree, which can include unrelated guests, sign-in forms and approval sheets.
export function bindStudio(owner: BrowserWindow, origin: string, grantDeadline: () => number, stop: () => void): MacHelper {
  const contents = owner.webContents;
  const frame = contents.mainFrame;
  const url = contents.getURL();
  const ipc = contents.ipc;
  let previous: { id: string; keys: number[] } | undefined;
  let cancel: (() => void) | undefined;
  let closed = false;
  const current = () => !closed && Date.now() < grantDeadline() && isStudioWindow(owner, origin) &&
    contents.getURL() === url && !frame.isDestroyed() && !frame.detached && frame === contents.mainFrame;
  function navigation(details: WebContentsDidStartNavigationEventParams) {
    if (details.isMainFrame && (!details.isSameDocument || details.url !== url)) stop();
  }
  contents.on("did-start-navigation", navigation);
  contents.once("render-process-gone", stop);
  contents.once("destroyed", stop);

  return {
    close() {
      closed = true;
      cancel?.();
      contents.off("did-start-navigation", navigation);
      contents.off("render-process-gone", stop);
      contents.off("destroyed", stop);
    },
    async request(command) {
      const saved = previous;
      previous = undefined;
      const key = command.op === "act" ? saved?.keys[command.index - 1] : undefined;
      if (!current() || cancel || (command.op !== "snapshot" &&
          !(command.op === "act" && command.action === "press" && command.text === undefined && key !== undefined))) {
        return { ok: false, code: "stale_snapshot" };
      }
      const id = randomUUID();
      const deadline = Date.now() + 3000;
      const response = await new Promise<unknown>((resolve) => {
        let claimed = false;
        const valid = (event: IpcMainEvent | IpcMainInvokeEvent) =>
          Date.now() < deadline && current() && event.sender === contents && event.senderFrame === frame;
        const finish = (result: unknown) => {
          clearTimeout(timer);
          cancel = undefined;
          ipc.off(id, reply);
          ipc.removeHandler(id + ":claim");
          resolve(result);
        };
        const reply = (event: IpcMainEvent, result: unknown) => {
          if (valid(event) && (key === undefined || result !== true || claimed)) finish(result);
        };
        const timer = setTimeout(() => finish(null), 3000);
        cancel = () => finish(null);
        ipc.on(id, reply);
        if (key !== undefined) ipc.handle(id + ":claim", (event) => {
          if (claimed || !valid(event)) return false;
          claimed = true;
          // Bound the final hop too if the renderer suspends after claiming.
          return Math.min(deadline, grantDeadline(), Date.now() + 500);
        });
        try { contents.send(studioControlRequest, id, key === undefined ? undefined : saved?.id, key); }
        catch { finish(null); }
      });
      if (!current() || response === null) return { ok: false, code: "window_unavailable" };
      if (command.op === "act") return response === true ? { ok: true } : { ok: false, code: "stale_snapshot" };
      if (!Array.isArray(response) || response.length > studioControlLabels.length ||
          new Set(response).size !== response.length ||
          !response.every(n => Number.isInteger(n) && n >= 0 && n < studioControlLabels.length)) {
        return { ok: false, code: "window_unavailable" };
      }
      previous = { id, keys: response };
      return { ok: true, ...studioTarget, truncated: false, elements: response.map((n, i) => ({
        index: i + 1, role: "AXButton", label: studioControlLabels[n], actions: ["press" as const],
      })) };
    },
  };
}
