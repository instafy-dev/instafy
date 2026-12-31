// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatSwipeBack } from "../useChatSwipeBack";

describe("chat reference swipe back", () => {
  const ref = createRef<HTMLDivElement>();
  const back = vi.fn();
  let host: HTMLDivElement;
  let root: Root;

  function Transcript({ visit, onBack }: { visit: string; onBack?: () => void }) {
    useChatSwipeBack(ref, onBack, visit);
    return <div ref={ref}>
      <p>Message text</p>
      <button><span>Open source</span></button>
      <div style={{ overflowX: "auto" }}><strong>Long table</strong></div>
    </div>;
  }
  function render(visit: string, onBack?: () => void) {
    act(() => root.render(<Transcript visit={visit} onBack={onBack} />));
  }
  function touch(type: string, clientX: number, clientY = 150, target: Element = host.querySelector("p")!) {
    const point = { identifier: 1, clientX, clientY };
    const event = new TouchEvent(type, {
      bubbles: true, cancelable: true, changedTouches: [point as Touch],
      touches: type === "touchend" || type === "touchcancel" ? [] : [point as Touch],
    });
    expect(target.dispatchEvent(event)).toBe(true);
  }
  function finish() {
    touch("touchmove", 175);
    touch("touchend", 180);
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    back.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    render("linked", back);
    ref.current!.getBoundingClientRect = () => new DOMRect(0, 0, 390, 600);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("only commits a deliberate right swipe on release and clears its feedback", () => {
    touch("touchstart", 70);
    touch("touchmove", 180);
    expect(back).not.toHaveBeenCalled();
    expect(ref.current!.style.translate).toBe("16px");
    touch("touchend", 180);
    touch("touchend", 180);
    expect(back).toHaveBeenCalledOnce();
    expect(ref.current!.style.translate).toBe("");
  });

  it("keeps the shortcut without motion and uses the latest action within the visit", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    render("reduced", back);
    touch("touchstart", 70);
    touch("touchmove", 180);
    expect(ref.current!.style.translate).toBe("");
    const updated = vi.fn();
    render("reduced", updated);
    touch("touchend", 180);
    expect(updated).toHaveBeenCalledOnce();
  });

  it("leaves controls, horizontal scrollers, system edges and vertical movement alone", () => {
    const table = host.querySelector("strong")!;
    Object.defineProperty(table.parentElement, "scrollWidth", { value: 500 });
    for (const target of [table, host.querySelector("span")!]) {
      touch("touchstart", 70, 150, target);
      finish();
    }
    touch("touchstart", 10);
    finish();
    for (const [x, y] of [[45, 150], [78, 180], [150, 210]]) {
      touch("touchstart", 70);
      touch("touchmove", x, y);
      finish();
    }
    touch("touchstart", 70);
    touch("touchmove", 180);
    touch("touchend", 130);
    expect(back).not.toHaveBeenCalled();
  });

  it("abandons a pending swipe on cancellation, multi-touch, scroll, selection or overlay", () => {
    for (const cancel of [
      () => touch("touchcancel", 170),
      () => document.body.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [{}, {}] as Touch[] })),
      () => ref.current!.dispatchEvent(new Event("scroll")),
      () => ref.current!.dispatchEvent(new Event("contextmenu")),
      () => document.getSelection()!.selectAllChildren(host.querySelector("p")!),
      () => host.setAttribute("aria-modal", "true"),
    ]) {
      touch("touchstart", 70);
      touch("touchmove", 170);
      cancel();
      finish();
      document.getSelection()?.removeAllRanges();
      host.removeAttribute("aria-modal");
      expect(back).not.toHaveBeenCalled();
    }
  });

  it("does not navigate on a different visit or without a guarded return", () => {
    touch("touchstart", 70);
    touch("touchmove", 170);
    render("other", back);
    finish();
    render("other");
    touch("touchstart", 70);
    finish();
    expect(back).not.toHaveBeenCalled();
    expect(ref.current!.style.translate).toBe("");
  });
});
