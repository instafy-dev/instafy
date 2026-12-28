import type { IpcRenderer } from "electron";

// This list is shared by the main process and the isolated Studio preload.
// Neither selectors nor any text from Studio (including the window title,
// messages and drafts) travels over the agent connection.
const sidebar = ':is(header[aria-label="Working context"], nav[data-testid="sidebar-context-navigation"]) button[data-testid="sidebar-drawer-toggle"]';
const views = '[data-testid="conversation-subtabs"] > button';
const expand = '[data-testid="personal-browser-surface"] button[data-testid="personal-browser-fullscreen-toggle"]';
const newMessages = '[data-testid="chat-composer-overlay"] button[data-testid="chat-new-messages"]';
const actions = [
  ["Collapse sidebar", sidebar + '[aria-expanded="true"]'],
  ["Expand sidebar", sidebar + '[aria-expanded="false"]'],
  ["Show side by side", views + '[aria-pressed="false"]'],
  ["Show one view", views + '[aria-pressed="true"]'],
  ["Expand browser", expand + '[aria-expanded="false"]'],
  ["Exit expanded browser", expand + '[aria-expanded="true"]'],
  ["Jump to latest", ':is([aria-label="Chat"] button[data-testid="chat-message-return-latest"], ' + newMessages + ')'],
  ["New messages, jump to latest", newMessages],
  ["Reply in progress, jump to latest", newMessages],
  ["Open composer actions", '[data-testid="chat-composer-surface"] button[data-testid="composer-action-menu-trigger"]'],
] as const;

export const studioControlLabels = actions.map(([label]) => label);
export const studioControlRequest = "instafy:mac-studio-controls";

function visible(button: HTMLButtonElement) {
  if ((button.form && button.type !== "button") || button.matches(":disabled") ||
      button.closest('[hidden],[inert],[aria-disabled="true"],[aria-hidden="true"],[contenteditable],[role="log"],[role="alertdialog"]') ||
      !button.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const dialog = button.closest('[role="dialog"],dialog,[aria-modal="true"]');
  if (dialog && !dialog.closest('[data-testid="personal-browser-expanded"]')) return false;
  const { x, y, width, height } = button.getBoundingClientRect();
  return width > 0 && height > 0 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}

export function studioButtons() {
  const found = new Map<number, HTMLButtonElement>();
  // Don't traverse frames, webviews, the Personal Browser guest or other windows.
  if (document.visibilityState !== "visible" || !/^\/studio\/?$/.test(location.pathname)) return found;
  for (const [index, [label, selector]] of actions.entries()) {
    const matches = Array.from(document.querySelectorAll<HTMLButtonElement>(selector + '[aria-label="' + label + '"]'));
    if (matches.length === 1 && visible(matches[0])) found.set(index, matches[0]);
  }
  return found;
}

// Private to the sandboxed preload. There is deliberately no contextBridge API
// for requesting, approving or executing a Studio press.
export function listenForStudioControls(ipc: IpcRenderer) {
  let snapshot: { id: string; url: string; buttons: Map<number, HTMLButtonElement> } | undefined;
  ipc.on(studioControlRequest, async (_event, id: string, previous?: string, key?: number) => {
    const saved = snapshot;
    snapshot = undefined;
    if (!previous) {
      const buttons = studioButtons();
      snapshot = { id, url: location.href, buttons };
      ipc.send(id, Array.from(buttons.keys()));
      return;
    }
    const button = saved?.id === previous && key !== undefined ? saved.buttons.get(key) : undefined;
    // A renderer that was suspended must not run a queued click after Stop.
    // Ask main to consume the pending native approval, then check the exact
    // element, label and state again in the same task as the press.
    const expires = button?.isConnected ? await ipc.invoke(id + ":claim").catch(() => null) : null;
    if (button && key !== undefined && typeof expires === "number" && saved?.url === location.href &&
        button === studioButtons().get(key) && Date.now() < expires) {
      button.click();
      ipc.send(id, true);
    } else {
      ipc.send(id, false);
    }
  });
}
