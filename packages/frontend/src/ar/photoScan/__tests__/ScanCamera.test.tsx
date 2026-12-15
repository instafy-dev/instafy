// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildModel } from "../build";
import { readPhoto } from "../photo";
import { PhotoScan } from "../PhotoScan";

vi.mock("../build", () => ({ buildModel: vi.fn() }));
vi.mock("../photo", () => ({ readPhoto: vi.fn() }));

function rearCamera(facingMode = "environment") {
  const track = Object.assign(new EventTarget(), {
    muted: false, readyState: "live", stop: vi.fn(), getSettings: () => ({ facingMode }),
  });
  const stream = Object.assign(new EventTarget(), { getTracks: () => [track], getVideoTracks: () => [track] });
  return { track, stream };
}

const width = 80, height = 100;
function image(value: number, rows = 60) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = (height - rows) / 2; y < (height + rows) / 2; y++) {
    for (let x = 14; x < 42; x++) data.set([value, value, value, 255], 4 * (y * width + x));
  }
  return { data, width, height };
}

let root: Root, source: ReturnType<typeof rearCamera>;
let nextFrame: (ms: number) => void, current: ReturnType<typeof image>;
let clock: number;
const host = document.createElement("div");
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const getUserMedia = vi.fn<() => Promise<typeof source.stream>>();
const started = vi.fn();
const render = (closing = false) => act(async () => root.render(
  <PhotoScan onOpen={vi.fn()} onCancel={vi.fn()} onHasViews={started} closing={closing} />,
));
const frame = (value: number, rows?: number) => act(() => {
  current = image(value, rows);
  nextFrame(clock += 150);
});

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  source = rearCamera();
  getUserMedia.mockResolvedValue(source.stream);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true, value: { getUserMedia, getSupportedConstraints: () => ({ facingMode: true }) },
  });
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
  clock = 0;
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function(this: HTMLVideoElement) {
    Object.defineProperties(this, {
      videoWidth: { value: width }, videoHeight: { value: height }, readyState: { value: 4 },
      requestVideoFrameCallback: { value: (fn: typeof nextFrame) => { nextFrame = fn; return 42; } },
      cancelVideoFrameCallback: { value: vi.fn() },
    });
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(), putImageData: vi.fn(), getImageData: () => current, createImageData: () => image(0),
  } as unknown as CanvasRenderingContext2D);
  document.body.appendChild(host);
  root = createRoot(host);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(navigator, "maxTouchPoints");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("checks each view locally and closes the rear camera after eight explicit captures", async () => {
  expect(getUserMedia).not.toHaveBeenCalled();
  await click("Start camera");
  expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
    audio: false, video: expect.objectContaining({ facingMode: { exact: "environment" } }),
  });
  frame(255);
  expect(host.textContent).toMatch(/contrast/);
  expect(button("Capture view 1").disabled).toBe(true);
  frame(20);
  expect(started).not.toHaveBeenCalled();
  await click("Capture view 1");
  frame(20);
  expect(button("Capture view 2").disabled).toBe(true);
  expect(host.textContent).toMatch(/Already captured/);
  frame(21, 40);
  expect(host.textContent).toMatch(/distance/);
  expect(button("Capture view 2").disabled).toBe(true);
  for (let i = 2; i <= 8; i++) {
    expect(source.track.stop).not.toHaveBeenCalled();
    frame(20 + i);
    expect(host.textContent).toContain("Check the 45° turn");
    await click("Capture view " + i);
  }
  expect(source.track.stop).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("8 of 8 views");
  expect(host.querySelector("canvas[aria-label]")).toBeNull();
  expect(buildModel).not.toHaveBeenCalled();
  const field = host.querySelector<HTMLInputElement>('input[inputmode=decimal]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "80");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.textContent).toContain("All eight outlines look alike");
  expect(button("Build 3D model").disabled).toBe(true);
  await click("Build 3D model");
  expect(buildModel).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await click("Build 3D model");
  const request = vi.mocked(buildModel).mock.calls[0][0];
  if (!("views" in request)) throw new Error("Missing outlines");
  expect(request.views).toHaveLength(8);
  for (const view of request.views) {
    expect(Object.keys(view).sort()).toEqual(["height", "mask", "width"]);
    expect(view.mask[50 * width + 15]).toBe(1);
    expect(view.mask[50 * width + 65]).toBe(0);
  }
});

it.each(["close", "pause", "stop", "timeout"])("keeps the first outline on %s and requires an explicit restart", async reason => {
  vi.useFakeTimers();
  await click("Start camera");
  frame(22);
  await click("Capture view 1");
  if (reason === "close") {
    await render(true);
    expect(button("Start camera").disabled).toBe(true);
    await render();
  } else if (reason === "pause") {
    act(() => { document.dispatchEvent(new Event("pause")); });
  } else if (reason === "timeout") {
    for (let i = 0; i < 100; i++) {
      frame(25);
      act(() => { vi.advanceTimersByTime(900); });
    }
  } else await click("Stop camera");
  expect(source.track.stop).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("1 of 8 views");
  expect(getUserMedia).toHaveBeenCalledOnce();
  const retry = rearCamera();
  getUserMedia.mockResolvedValueOnce(retry.stream);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="View 1,"]')!.click());
  await click("Start camera");
  frame(30);
  await click("Capture view 1");
  expect(retry.track.stop).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("1 of 8 views");
});

it("rejects front and unknown lenses on touch devices, then allows file fallback after denial", async () => {
  for (const mode of ["user", ""]) {
    const wrong = rearCamera(mode);
    getUserMedia.mockResolvedValueOnce(wrong.stream);
    await click("Start camera");
    expect(wrong.track.stop).toHaveBeenCalledOnce();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  }
  getUserMedia.mockRejectedValueOnce(new Error("private camera label"));
  await click("Start camera");
  expect(host.textContent).not.toContain("private");
  expect(host.textContent).toContain("Check camera access");
  const picker = host.querySelector<HTMLInputElement>('[aria-label="Choose scan photos"]')!;
  const files = [0, 1, 2, 3].map(i => new File([""], i + ".jpg"));
  vi.mocked(readPhoto).mockImplementation(async file => {
    const rows = Number(file.name[0]) < 2 ? 40 : 60;
    const mask = new Uint8Array(width * height);
    mask.fill(1, width * 20, width * (20 + rows));
    return { width, height, mask, fingerprint: file.name };
  });
  Object.defineProperty(picker, "files", { value: files });
  await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.textContent).not.toContain("Check camera access");
  expect(host.textContent).toContain("4 of 8 views");
  // Two imported outliers must not prevent correcting them one at a time.
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="View 1,"]')!.click());
  await click("Start camera");
  frame(40);
  expect(button("Capture view 1").disabled).toBe(false);
  await click("Capture view 1");
  expect(source.track.stop).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("4 of 8 views");
});
