// @vitest-environment jsdom
import { act, useCallback, useLayoutEffect, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PerspectivePreview } from "../PerspectivePreview";
import { PerspectiveScene } from "../PerspectiveScene";

vi.mock("../PerspectiveScene", () => ({
  PerspectiveScene: vi.fn(function Scene({ onSize }: ComponentProps<typeof PerspectiveScene>) {
    useLayoutEffect(() => {
      onSize({ width: 125, height: 25, depth: 100, clipped: false });
    }, [onSize]);
    return <canvas />;
  }),
}));

const marker = { frameWidth: 640, frameHeight: 480, x: 320, y: 240, width: 60 };
vi.mock("../useTargetCamera", () => ({
  useTargetCamera() {
    const [live, setLive] = useState(false);
    const stop = useCallback(() => setLive(false), []);
    return { state: live ? "live" : "idle", target: live ? marker : null, start: () => setLive(true), stop };
  },
}));

const capture = vi.fn();
const host = document.createElement("div");
let root: Root;
let viewport: HTMLElement;
const view = () => vi.mocked(PerspectiveScene).mock.calls.at(-1)![0];
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(el => el.textContent === label)!;
const press = (label: string) => act(() => button(label).click());
const corner = () => host.querySelector<HTMLButtonElement>('[aria-label="Top left corner"]')!;
const arrow = (el: HTMLElement, key: string, shiftKey = false) => act(() => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
});

function enter(field: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function measure(width = "280", height = "200") {
  const fields = host.querySelectorAll<HTMLInputElement>('input[type="number"]');
  enter(fields[0], width);
  enter(fields[1], height);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<PerspectivePreview bytes={new Uint8Array([1])} onCapture={capture}
    placement={{ scalePermille: 1250, orientation: "on-back" }} />));
  viewport = host.querySelector<HTMLElement>('[aria-label="Perspective viewport"]')!;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 40, 200, 160));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the ruler on cancel and replaces it only on a valid keyboard alignment", () => {
  enter(host.querySelector<HTMLInputElement>('input[type="number"]')!, "45");
  press("Apply");
  press("Align projector");
  expect(document.activeElement).toBe(corner());
  expect(button("Use alignment").disabled).toBe(true);
  measure("49");
  expect(button("Use alignment").disabled).toBe(true);
  measure();
  expect(host.textContent).toContain("70 × 50 mm");
  const x = parseFloat(corner().style.left);
  arrow(corner(), "ArrowRight");
  arrow(corner(), "ArrowRight", true);
  expect(parseFloat(corner().style.left)).toBe(x + 11);
  expect(view().eye.x).toBe(0);
  for (let i = 0; i < 13; i++) arrow(corner(), "ArrowRight", true);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("corners");
  expect(button("Use alignment").disabled).toBe(true);
  press("Reset corners");
  expect(button("Use alignment").disabled).toBe(false);
  press("Cancel");
  expect(document.activeElement).toBe(viewport);
  expect(view().mmPerPixel).toBe(0.25);
  press("Align projector");
  measure();
  arrow(corner(), "ArrowRight");
  const grid = viewport.querySelector<SVGElement>("svg[viewBox]")!.style.transform;
  expect(grid).toMatch(/^matrix3d/);
  press("Use alignment");
  expect(document.activeElement).toBe(viewport);
  expect(view()).toMatchObject({
    orientation: "on-back", scalePermille: 1250, mmPerPixel: null,
    plane: { widthMm: 280, heightMm: 200, transform: grid },
  });
  press("Adjust corners");
  arrow(corner(), "ArrowDown");
  press("Cancel");
  expect(view().plane?.transform).toBe(grid);
  press("Reset alignment");
  expect(view().plane).toBeUndefined();
  expect(view().mmPerPixel).toBeNull();
});

it("rejects a stale grid even before the next animation frame and preserves its dimensions", () => {
  press("Align projector");
  measure();
  const original = corner().style.left;
  arrow(corner(), "ArrowRight");
  vi.mocked(viewport.getBoundingClientRect).mockReturnValue(new DOMRect(110, 40, 200, 160));
  press("Use alignment");
  expect(view().plane).toBeUndefined();
  act(() => { vi.advanceTimersToNextFrame(); });
  expect(host.textContent).toContain("View moved");
  expect(host.textContent).toContain("70 × 50 mm");
  expect(corner().style.left).toBe(original);
});

it("stops a live camera before editing and never resumes it on cancel", () => {
  press("Start camera");
  press("Set center");
  press("Align projector");
  expect(capture).toHaveBeenLastCalledWith(false);
  press("Cancel");
  expect(host.textContent).toContain("Manual");
  expect(capture.mock.calls).toEqual([[false], [true], [false]]);
});

it.each(["move", "hide", "rotate"])("stops tracking and clears alignment on %s without restarting", reason => {
  arrow(viewport, "ArrowRight");
  expect(view().eye.x).toBeGreaterThan(0);
  press("Align projector");
  expect(view().eye.x).toBe(0);
  measure();
  press("Use alignment");
  press("Start camera");
  press("Set center");
  expect(host.textContent).toContain("Tracking");
  expect(capture).toHaveBeenLastCalledWith(true);
  act(() => { vi.advanceTimersToNextFrame(); });
  expect(view().plane).toBeDefined();
  if (reason === "hide") {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  } else if (reason === "rotate") {
    vi.stubGlobal("screen", { orientation: { angle: 180 } });
    act(() => { vi.advanceTimersToNextFrame(); });
  } else {
    vi.mocked(viewport.getBoundingClientRect).mockReturnValue(new DOMRect(100, 41, 200, 160));
    act(() => { vi.advanceTimersToNextFrame(); });
  }
  expect(view().plane).toBeUndefined();
  expect(host.textContent).toContain("Projector alignment cleared");
  expect(host.textContent).toContain("Manual");
  expect(capture.mock.calls).toEqual([[false], [true], [false]]);
  arrow(viewport, "ArrowRight");
  expect(view().eye.x).toBeGreaterThan(0);
});
