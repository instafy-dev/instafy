// XCTest sees settled accessibility frames. Sample the intervening WebKit
// layouts too, from typing through both round trips and the tap on the transcript.
export function sampleKeyboard() {
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const portraitWidth = innerWidth;
  const portraitHeight = innerHeight;
  const result = document.createElement("div");
  result.style.cssText = "position:fixed;left:8px;top:68px;pointer-events:none";
  document.body.append(result);
  const closing: number[] = [];
  let hidden = 0;
  let start = 0;
  let wideShownAt = 0;
  let rapid = "";
  let wide = false;
  let returns = 0;
  let closingOnFocus = false;
  let failure = "";
  window.addEventListener("error", event => { failure ||= event.message; });
  window.addEventListener("pointerdown", event => {
    if (find("chat-message-scroll")?.contains(event.target as Node)) {
      closing.push(find("chat-send-button")!.getBoundingClientRect().bottom);
    }
  });
  window.addEventListener("focusin", event => {
    if (closing.length && event.target === find("chat-message-scroll")) {
      closingOnFocus = !!document.querySelector('[data-keyboard-moving="closing"]');
    }
  });
  window.addEventListener("keyboardDidShow", () => {
    if (start && innerWidth > portraitWidth) wideShownAt ||= performance.now();
  });
  window.addEventListener("keyboardDidHide", () => {
    if (closing.length) hidden = performance.now();
    else if (!start) start = performance.now();
    else if (!rapid && !returns) {
      // UIKit can take longer to rotate on CI. Capacitor delays the resize
      // by 200 ms after the keyboard animation, so time the reversal from there.
      const now = performance.now();
      const elapsed = now - wideShownAt;
      rapid = `${Math.round(now - start)} ms at ${innerWidth}x${innerHeight}, ${Math.round(elapsed)} ms after show`;
      if (!wideShownAt || elapsed > 200 || innerWidth <= portraitWidth || innerHeight !== portraitWidth) {
        failure ||= "missed rapid return " + rapid;
      }
    }
  });

  function sample() {
    const send = find("chat-send-button")?.getBoundingClientRect();
    const dock = find("mobile-chat-dock")?.getBoundingClientRect().height ?? 0;
    if (innerWidth > portraitWidth) {
      wide = true;
      if (wideShownAt && !rapid && innerHeight < portraitWidth) failure ||= "landscape resized before rapid return";
    }
    if ((send || wide || returns) && !closing.length) {
      if (dock > 0) failure ||= `navigation flashed (${dock}px, ${returns} completed turns)`;
      // WebKit can report portrait innerWidth while laying out the wide panel.
      // Compare both rectangles in that layout. XCTest checks the screen after each turn.
      const panel = find("chat-panel-root")?.getBoundingClientRect();
      if (!send?.height || !panel || send.left < panel.left || send.right > panel.right) {
        failure ||= `Send clipped on rotation (${send?.left}–${send?.right} in ${panel?.left}–${panel?.right})`;
      }
      // Wait past the square transition frame before reporting portrait.
      // For the second, require a resized keyboard in both orientations.
      if (wide && innerWidth === portraitWidth && innerHeight > portraitWidth && innerHeight < portraitHeight) {
        wide = false;
        returns++;
        result.textContent = returns === 1 ? "Quick return " + rapid : "Portrait keyboard";
      } else if (innerWidth > portraitWidth && innerHeight < portraitWidth && returns === 1) {
        result.textContent = "Landscape keyboard";
      }
    }
    if (closing.length) {
      if (!send?.height || send.left < 0 || send.right > innerWidth || send.bottom > innerHeight + 1) {
        failure ||= "Send clipped during dismissal";
      }
      closing.push(send?.bottom ?? 0);
      if (hidden && performance.now() - hidden > 300) {
        const end = closing[closing.length - 1];
        if (!rapid) failure ||= "no rapid turn";
        if (!closingOnFocus) failure ||= "late close on transcript focus";
        if ((find("chat-input")?.textContent?.length ?? 0) < 100) failure ||= "wrapped draft lost";
        if (dock < 44) failure ||= "dock restoration missing";
        if (!closing.some(y => y > closing[0] + 1 && y < end - 1)) failure ||= "instant dismissal";
        if (closing.some((y, i) => y < closing[i - 1] - 0.5 || y > end + 0.5)) failure ||= "Send reversed direction";
        result.textContent = `Keyboard check ${failure ? failure + " " + closing.map(Math.round).join(",") : "passed"}`;
        return;
      }
    }
    requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);
}
