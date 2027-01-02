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
  let lastFrame = 0;
  let hidden = 0;
  let start = 0;
  let shownAt = 0;
  let missedLayout = false;
  let timing = "";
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
    if (start && !shownAt) {
      shownAt = performance.now();
      // A late viewport update makes this attempt inconclusive even when
      // both keyboard events arrived. Require a wide view at both ends.
      if (innerWidth <= portraitWidth) missedLayout = true;
    }
  });
  window.addEventListener("keyboardDidHide", () => {
    if (closing.length) hidden = performance.now();
    else if (!returns) return;
    else if (!start) {
      start = performance.now();
      shownAt = 0;
      missedLayout = false;
      timing = "";
    } else if (!timing) {
      // UIKit can take longer to rotate on CI. Capacitor delays the resize
      // by 200 ms after the keyboard animation, so time the reversal from there.
      const now = performance.now();
      const elapsed = now - shownAt;
      if (!shownAt) {
        timing = "Missing landscape keyboard";
        failure ||= timing;
        return;
      }
      const quick = wide && !missedLayout && innerWidth > portraitWidth && innerHeight === portraitWidth && elapsed <= 200;
      timing = `${quick ? "Quick return" : "Missed window"} ${Math.round(now - start)} ms at ${innerWidth}x${innerHeight}, ${Math.round(elapsed)} ms after show`;
    }
  });

  function sample(now: number) {
    const gap = Math.round(now - lastFrame);
    lastFrame = now;
    const send = find("chat-send-button")?.getBoundingClientRect();
    const dock = find("mobile-chat-dock")?.getBoundingClientRect().height ?? 0;
    if (innerWidth > portraitWidth) {
      wide = true;
      if (shownAt && !timing && innerHeight < portraitWidth) missedLayout = true;
    }
    if ((send || wide || returns) && !closing.length) {
      if (dock > 0) failure ||= `navigation flashed (${dock}px, ${returns} completed turns, ${innerWidth}x${innerHeight}, ${gap} ms frame gap)`;
      // WebKit can report portrait innerWidth while laying out the wide panel.
      // Compare both rectangles in that layout. XCTest checks the screen after each turn.
      const panel = find("chat-panel-root")?.getBoundingClientRect();
      if (!send?.height || !panel || send.left < panel.left || send.right > panel.right) {
        failure ||= `Send clipped on rotation (${send?.left}–${send?.right} in ${panel?.left}–${panel?.right})`;
      }
      // Wait past the square transition frame before reporting portrait.
      // If WebKit skipped every wide frame, the keyboard events can still
      // report a missed window so XCTest can try another turn.
      if ((wide || (start && timing)) && innerWidth === portraitWidth && innerHeight > portraitWidth && innerHeight < portraitHeight) {
        wide = false;
        result.textContent = returns ? `Turn ${returns} ${timing}` : "Portrait keyboard";
        returns++;
        start = 0;
      } else if (innerWidth > portraitWidth && innerHeight < portraitWidth && !returns) {
        result.textContent = "Landscape keyboard";
      }
    }
    if (closing.length) {
      if (!send?.height || send.left < 0 || send.right > innerWidth || send.bottom > innerHeight + 1) {
        failure ||= `Send clipped during dismissal (${send?.left}–${send?.right}, bottom ${send?.bottom} in ${innerWidth}x${innerHeight}, ${gap} ms frame gap)`;
      }
      closing.push(send?.bottom ?? 0);
      if (hidden && performance.now() - hidden > 300) {
        const end = closing[closing.length - 1];
        if (!timing.startsWith("Quick return")) failure ||= "no rapid turn";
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
