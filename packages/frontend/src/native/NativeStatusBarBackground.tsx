import { Capacitor } from "@capacitor/core";
import { createPortal } from "react-dom";

/** Keep scrolled content out of the system status area on edge-to-edge screens. */
export function NativeStatusBarBackground() {
  const platform = Capacitor.getPlatform();
  if (platform !== "android" && platform !== "ios") return null;

  // Paint only: native safe-area padding and keyboard scroll ownership stay with
  // the page. A body portal escapes route stacking contexts, follows the canvas
  // theme, and sits above ordinary chrome (46) but below modal scrims (50+).
  // WebKit drops the top inset while the portrait clock is still fading.
  // Retract only the paint, and restore it immediately on the turn back.
  const retract = platform === "ios" ? "landscape:transition-[height] landscape:delay-100 landscape:duration-100 landscape:ease-in" : "";
  return createPortal(
    <div
      aria-hidden="true"
      data-testid="native-status-bar-background"
      className={`pointer-events-none fixed inset-x-0 top-0 z-[48] h-[var(--instafy-safe-area-inset-top,0px)] bg-inherit ${retract}`}
    />,
    document.body,
  );
}
