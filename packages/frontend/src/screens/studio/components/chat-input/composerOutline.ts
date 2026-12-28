import { Capacitor } from "@capacitor/core";
import { currentAccountSlot } from "../../../../auth/accountSlots";
import { isDesktopShell } from "../../../../lib/desktopShell";
import { CHAT_INPUT_CONTROL_HEIGHT_COARSE_POINTER_PX, resolveChatInputMaxHeightPx } from "./chatInputGrowth";

// Before sign-in only anonymous geometry is safe. Match the draft's lifetime
// and remember just the text row, excluding notices, attachments and toolbars.
// The slot stays fixed per document, including late resizes during an account switch.
const key = `instafy.composer-size.v1:${currentAccountSlot}`;
const storage = () => isDesktopShell() || Capacitor.isNativePlatform() ? localStorage : sessionStorage;

export function rememberComposerRow({ width, height }: DOMRectReadOnly) {
  if (!width || !height) return;
  try {
    if (height <= CHAT_INPUT_CONTROL_HEIGHT_COARSE_POINTER_PX) storage().removeItem(key);
    else storage().setItem(key, JSON.stringify([Math.round(width), height]));
  } catch { /* Storage is optional. */ }
}

export function sizeComposerOutline(row: HTMLDivElement | null) {
  if (!row) return;
  try {
    const [width, height] = JSON.parse(storage().getItem(key) ?? "[]");
    // The same text can wrap differently after a resize or rotation.
    if (Number.isFinite(height) && height > 0 &&
        height <= resolveChatInputMaxHeightPx({ compactViewport: false, coarsePointer: true }) &&
        width === row.clientWidth) row.style.height = `${height}px`;
  } catch { /* Keep the single-line outline. */ }
}
