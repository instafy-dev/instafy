// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildModel } from "../build";
import { readPhoto } from "../photo";
import { PhotoScan } from "../PhotoScan";

vi.mock("../photo", () => ({ readPhoto: vi.fn() }));
vi.mock("../build", () => ({ buildModel: vi.fn() }));

const photos = Array.from({ length: 8 }, (_, i) => new File([String(i)], i + ".jpg"));
function outline(i: number) {
  const width = 64, height = 60;
  const mask = new Uint8Array(width * height);
  for (let y = 10; y < 50; y++) mask.fill(1, y * width + 5, y * width + 15 + i * 4);
  return { width, height, mask };
}
const dialog = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const cancel = vi.fn(), open = vi.fn(), started = vi.fn();
const button = (text: string) => [...dialog.querySelectorAll("button")].find(b => b.textContent === text);
const input = (label: string) => dialog.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;
const value = async (label: string, value: string) => {
  const field = [...dialog.querySelectorAll("label")].find(node => node.textContent === label)!.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function select(files: File[]) {
  await act(async () => {
    const picker = input("Choose scan photos");
    Object.defineProperty(picker, "files", { configurable: true, value: files });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.mocked(readPhoto).mockImplementation(async file => ({
    ...outline(Number(file.name[0])), fingerprint: file.name,
  }));
  document.body.appendChild(dialog);
  root = createRoot(dialog);
  await act(async () => root.render(<PhotoScan onCancel={cancel} onOpen={open} onHasViews={started} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dialog.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("waits for consent, preserves partial captures and rejects duplicates and excess files", async () => {
  expect(readPhoto).not.toHaveBeenCalled();
  expect(input("Take a scan photo").getAttribute("capture")).toBe("environment");
  expect(button("Build 3D model")).toBeUndefined();
  await select([photos[0], photos[0]]);
  expect(dialog.textContent).toContain("1 of 8 views");
  expect(dialog.textContent).toContain("already");
  await select(photos);
  expect(dialog.textContent).toContain("up to 7");
  expect(readPhoto).toHaveBeenCalledTimes(2);
  expect(started).toHaveBeenCalledWith(true);
  await act(async () => button("Discard scan")!.click());
  expect(cancel).toHaveBeenCalledOnce();
  expect(buildModel).not.toHaveBeenCalled();
});

it("keeps all eight aligned views on failure and sends only ordered masks and measurements to the worker", async () => {
  await select(photos);
  const build = button("Build 3D model")!;
  expect(build.disabled).toBe(true);
  await value("Height (mm)", "9");
  expect(build.disabled).toBe(true);
  await value("Height (mm)", "80,5");
  await value("Width (mm)", "-2");
  expect(build.disabled).toBe(true);
  await value("Width (mm)", "120");
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label^="View 2,"]')!.click());
  await act(async () => button("Move earlier")!.click());
  await select([new File(["new"], "9.jpg")]);
  expect(dialog.textContent).toContain("8 of 8 views");
  vi.mocked(buildModel).mockRejectedValueOnce(new Error("Check the measured width."));
  await act(async () => build.click());
  expect(dialog.textContent).toContain("Check the measured width.");
  expect(open).not.toHaveBeenCalled();
  const request = vi.mocked(buildModel).mock.calls[0][0];
  expect(request).toEqual({ heightMm: 80.5, widthMm: 120,
    views: [9, 0, 2, 3, 4, 5, 6, 7].map(outline),
  });
  await value("Width (mm)", "");
  const bytes = Uint8Array.of(1, 2);
  vi.mocked(buildModel).mockResolvedValueOnce(bytes);
  await act(async () => build.click());
  expect(open).toHaveBeenCalledWith(bytes, expect.any(AbortSignal), { ...request, widthMm: undefined });
});

it("checks depth without width and keeps both measurements and outlines for a side retake", async () => {
  await select(photos);
  const build = button("Build 3D model")!;
  await value("Height (mm)", "80");
  for (const bad of ["0", "-1", "3e2", "1.2.3"]) {
    await value("Depth (mm)", bad);
    expect(build.disabled).toBe(true);
    expect(dialog.textContent).toContain("positive depth");
  }
  await value("Depth (mm)", "20,5");
  vi.mocked(buildModel).mockRejectedValueOnce(new Error("Check depth."));
  await act(async () => build.click());
  expect(open).not.toHaveBeenCalled();
  expect(dialog.textContent).toContain("Check depth.");
  expect(buildModel).toHaveBeenCalledWith(
    { views: photos.map((_, i) => outline(i)), heightMm: 80, widthMm: undefined, depthMm: 20.5 }, expect.any(AbortSignal));
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label^="View 3,"]')!.click());
  await select([new File(["new"], "9.jpg")]);
  expect(dialog.textContent).not.toContain("Check depth.");
  vi.mocked(buildModel).mockResolvedValueOnce(Uint8Array.of(1, 2));
  await act(async () => build.click());
  expect(open).toHaveBeenCalledWith(expect.anything(), expect.any(AbortSignal),
    { heightMm: 80, widthMm: undefined, depthMm: 20.5, views: [0, 1, 9, 3, 4, 5, 6, 7].map(outline) });
});

it("aborts pending work on discard and ignores a late worker result", async () => {
  let resolve!: (bytes: Uint8Array<ArrayBuffer>) => void;
  vi.mocked(buildModel).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await select(photos);
  await value("Height (mm)", "80");
  await act(async () => button("Build 3D model")!.click());
  const signal = vi.mocked(buildModel).mock.calls[0][1];
  await act(async () => button("Discard scan")!.click());
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(Uint8Array.of(1)));
  expect(open).not.toHaveBeenCalled();
});

it("checks similar neighbors across the last turn, and clears confirmation on reorder or replacement", async () => {
  const check = () => dialog.querySelector<HTMLInputElement>('input[type=checkbox]');
  await select([...photos.slice(0, 7), new File(["new"], "0-side.jpg")]);
  await value("Height (mm)", "80");
  const build = button("Build 3D model")!;
  expect(dialog.textContent).toContain("315° and Front look alike");
  expect(build.disabled).toBe(true);
  await act(async () => check()!.click());
  expect(build.disabled).toBe(false);
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label^="View 4,"]')!.click());
  await act(async () => button("Move earlier")!.click());
  expect(check()!.checked).toBe(false);
  expect(build.disabled).toBe(true);
  await act(async () => check()!.click());
  await select([new File(["another"], "3-side.jpg")]);
  expect(check()!.checked).toBe(false);
  expect(build.disabled).toBe(true);
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label^="View 8,"]')!.click());
  await select([photos[7]]);
  expect(check()).toBeNull();
  expect(build.disabled).toBe(false);
  expect(buildModel).not.toHaveBeenCalled();
});
