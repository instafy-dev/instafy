import { Capacitor } from "@capacitor/core";

/** A mouse click enters the chat. Keep keyboard navigation on the controls,
 * and leave the software keyboard closed on touch devices. */
export function focusChatAfterClick() {
  if (!window.matchMedia?.("(pointer: fine)").matches || Capacitor.isNativePlatform()) return;
  const control = document.activeElement;
  if (control?.matches(":focus-visible")) return;
  requestAnimationFrame(() => {
    if (document.activeElement === control || document.activeElement === document.body) {
      window.dispatchEvent(new CustomEvent("instafy:focus-composer"));
    }
  });
}
