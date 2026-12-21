// @vitest-environment jsdom
import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MeasureSpaceDialog from "../MeasureSpaceDialog";
import { capabilities, measure, NO_AR } from "../nativeAR";
import { spaceWidth } from "../spaceWidth";

vi.mock("../nativeAR", () => ({ capabilities: vi.fn(), measure: vi.fn(), NO_AR: { measure: false } }));
vi.mock("../../components/aria/StudioModal", () => ({
  StudioDialogModal: ({ children, style, modalStyle }: { children: ReactNode; style: CSSProperties; modalStyle: CSSProperties }) =>
    <div style={style}><div style={modalStyle}>{children}</div></div>,
}));

let host: HTMLDivElement;
let root: Root;
const use = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function open(camera = false) {
  vi.mocked(capabilities).mockResolvedValue({ ...NO_AR, measure: camera });
  await act(async () => root.render(<MeasureSpaceDialog onClose={vi.fn()} onUse={use} />));
}
function button(name: string) {
  return [...host.querySelectorAll("button")].find(b => b.textContent?.includes(name));
}
async function enter(index: number, value: string) {
  const field = host.querySelectorAll("input")[index];
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("subtracts both clearances exactly once, with decimal keyboard input", () => {
  expect(spaceWidth("1000", "10")?.outer).toBe(980);
  expect(spaceWidth("600,3", "0.1")?.outer).toBe(600.1);
  expect(spaceWidth("500", "0")?.outer).toBe(500);
  for (const [gap, side] of [["5", "3"], ["20", "10"], ["-10", "0"], ["1,000", "0"], ["1e3", "0"],
    ["0", "0"], ["100", ""], ["100", "-1"], ["", "10"], ["NaN", "10"]]) {
    expect(spaceWidth(gap, side)).toBeNull();
  }
});

it("supports manual width without a camera and only adds the confirmed result", async () => {
  await open();
  expect(button("Measure with camera")).toBeUndefined();
  await enter(0, "20");
  expect(button("Add to draft")?.disabled).toBe(true);
  await enter(0, "1000");
  expect(host.textContent).toContain("980 mm");
  expect(use).not.toHaveBeenCalled();
  await act(async () => button("Add to draft")!.click());
  expect(use).toHaveBeenCalledExactlyOnceWith("Opening width 1000 mm. Allow 10 mm on each side for a finished outer width of 980 mm.");
  expect(measure).not.toHaveBeenCalled();
});

it("asks on tap, labels camera estimates, and allows corrections", async () => {
  await open(true);
  expect(measure).not.toHaveBeenCalled();
  vi.mocked(measure).mockResolvedValue(1.002);
  await act(async () => button("Measure with camera")!.click());
  expect(host.textContent).toContain("≈ 982 mm");
  expect(use).not.toHaveBeenCalled();
  await enter(0, "1000");
  await enter(1, "6");
  await act(async () => button("Add to draft")!.click());
  expect(use).toHaveBeenCalledExactlyOnceWith("Opening width 1000 mm. Allow 6 mm on each side for a finished outer width of 988 mm.");
});

it("keeps a measurement local until write access is available again", async () => {
  await open();
  await enter(0, "1000");
  await act(async () => root.render(<MeasureSpaceDialog onClose={vi.fn()} />));
  expect(button("Add to draft")?.disabled).toBe(true);
  expect(use).not.toHaveBeenCalled();
  await open();
  expect(host.textContent).toContain("980 mm");
  expect(button("Add to draft")?.disabled).toBe(false);
});

it("keeps the review and action inside the visible viewport when the keyboard opens", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 770, width: 355, offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("requestAnimationFrame", undefined);
  await open(true);
  await enter(0, "1000");
  await act(async () => {
    viewport.height = 478;
    viewport.offsetTop = 12;
    viewport.dispatchEvent(new Event("resize"));
  });
  const overlay = host.firstElementChild as HTMLElement;
  expect(overlay.style.top).toBe("12px");
  expect(overlay.style.height).toBe("478px");
  expect((overlay.firstElementChild as HTMLElement).style.maxHeight).toContain("478px");
  expect(overlay.textContent).toContain("980 mm");
  expect(button("Add to draft")?.disabled).toBe(false);
});

it("retains the manual measurement on cancellation or denial", async () => {
  await open(true);
  await enter(0, "1000");
  vi.mocked(measure).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("denied"));
  await act(async () => button("Measure with camera")!.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button("Measure with camera")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Enter the width");
  expect(host.textContent).toContain("980 mm");
  expect(use).not.toHaveBeenCalled();
});
