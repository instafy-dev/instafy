// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { gitBlobOid } from "../../utils/gitBlobOid";
import { registerPhotoScanner } from "../../features/modelActionRegistry";
import { SILHOUETTE_SCAN_MODULE } from "../../features/silhouette/silhouetteFeatureModule";
import ARWorkspace from "../ARWorkspace";
import { mountView } from "../modelScene";
import * as nativeAR from "../nativeAR";
import * as modelPreview from "../modelPreview";
import { buildModel } from "../photoScan/build";
import { readPhoto } from "../photoScan/photo";
import { triangle } from "./triangle";

vi.mock("../photoScan/build", () => ({ buildModel: vi.fn() }));
vi.mock("../photoScan/photo", () => ({ readPhoto: vi.fn() }));
vi.mock("../modelFile", async importOriginal => ({
  ...await importOriginal<typeof import("../modelFile")>(),
  readModel: async () => triangle(),
}));
vi.mock("../modelScene", async importOriginal => ({
  ...await importOriginal<typeof import("../modelScene")>(),
  mountView: vi.fn(() => ({
    update: () => "2000 × 1000 × 0", setPartPicker: vi.fn(), selectPart: vi.fn(), dispose: vi.fn(), reset: vi.fn(), redraw: vi.fn(),
    captureCamera: () => null,
  })),
}));
vi.mock("../../utils/gitBlobOid", () => ({ gitBlobOid: vi.fn(async () => null) }));

it.each(["a".repeat(40), null])("binds keyboard and canvas picks to the loaded blob (%s) without resetting the camera", async oid => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  vi.mocked(gitBlobOid).mockResolvedValueOnce(oid);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const source = { format: "glb" as const, url: "model.glb" };
  const part = { nodeIndex: 0, label: "Part 1" };
  const pick = vi.fn();
  const next = vi.fn();
  try {
    await act(async () => root.render(<ARWorkspace source={source} onPickPart={pick} />));
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Model part"]')!;
    expect([...select.options].map(option => option.label)).toEqual(["Whole model", part.label]);
    expect(select.value).toBe("");
    expect(container.querySelector('[aria-label="Clear selected part"]')).toBeNull();
    expect(gitBlobOid).toHaveBeenCalledExactlyOnceWith(triangle());
    await act(async () => {
      select.value = "0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(pick).toHaveBeenCalledExactlyOnceWith(part, oid);
    await act(async () => root.render(<ARWorkspace source={source} selectedPart={part} onPickPart={next} />));
    expect(select.value).toBe("0");
    expect(mountView).toHaveBeenCalledOnce();
    const view = vi.mocked(mountView).mock.results[0].value;
    expect(view.selectPart).toHaveBeenLastCalledWith(0);
    expect(view.reset).not.toHaveBeenCalled();
    vi.mocked(view.setPartPicker).mock.calls[0][0]!(part);
    expect(next).toHaveBeenCalledExactlyOnceWith(part, oid);
    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(next).toHaveBeenLastCalledWith(null, oid);
    next.mockClear();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Clear selected part"]')!.click());
    expect(next).toHaveBeenCalledExactlyOnceWith(null, oid);
    expect(mountView).toHaveBeenCalledOnce();
    await act(async () => root.render(<ARWorkspace source={source} />));
    expect(container.querySelector("select")).toBeNull();
    expect(view.setPartPicker).toHaveBeenLastCalledWith(undefined);
    expect(mountView).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps imported device models out of part selection until opened as a saved file", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ARWorkspace onPickPart={vi.fn()} />));
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const bytes = triangle();
    const file = { name: "local.glb", size: bytes.length, arrayBuffer: async () => bytes.buffer };
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(gitBlobOid).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("protects local notes and pending copies without requiring a source hash", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const protect = vi.fn();
  const editor = vi.fn();
  let finish!: (path: string) => void;
  const save = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  async function changeNote(value: string) {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Model note"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(
      <ARWorkspace source={{ format: "glb", url: "model.glb" }} saveCopy={save} fileDetails={<button>Details</button>}
        onEditorState={editor} onViewProtectionChange={protect} />,
    ));
    expect(protect.mock.calls).toEqual([[false]]);
    expect(container.querySelector("select")).toBeNull();
    const options = container.querySelector<HTMLButtonElement>('button[aria-label="More model options"]')!;
    const panel = document.getElementById(options.getAttribute("aria-controls")!)!;
    expect(panel.hidden).toBe(true);
    expect(panel.textContent).toContain("Details");
    expect(container.querySelector('input[type="range"]')).toBeNull();
    expect(container.textContent).toContain("2000 × 1000 × 0 mm");
    await act(async () => options.click());
    expect(panel.hidden).toBe(false);
    await changeNote("local note");
    expect(protect).toHaveBeenLastCalledWith(true);
    await act(async () => [...panel.querySelectorAll("button")].find(button => button.textContent === "Clear note")!.click());
    expect(protect).toHaveBeenLastCalledWith(false);
    const buttons = Array.from(container.querySelectorAll("button"));
    await act(async () => buttons.find(button => button.textContent === "Save copy")!.click());
    expect(save).toHaveBeenCalledOnce();
    expect(protect).toHaveBeenLastCalledWith(true);
    await act(async () => finish("copy.glb"));
    expect(protect).toHaveBeenLastCalledWith(false);
    await changeNote("local note");
    await act(async () => options.click());
    expect(panel.hidden).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Reset view"]')!.click());
    expect(vi.mocked(mountView).mock.results.at(-1)!.value.reset).toHaveBeenCalledOnce();
    await act(async () => options.click());
    expect(panel.querySelector<HTMLInputElement>('[aria-label="Model note"]')?.value).toBe("local note");
    expect(protect).toHaveBeenLastCalledWith(true);
    expect(editor).not.toHaveBeenCalledWith(expect.anything());
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
  expect(protect.mock.calls).toEqual([[false], [true], [false], [true], [false], [true], [false]]);
});

it("reveals the desktop copy in a short pane without assuming how sync ended or offering a duplicate", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const save = vi.fn(async () => ({ localPath: "designs/room 2/part.glb" }));
  const bounds = vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLDivElement) {
    if (this === container.firstElementChild) return new DOMRect(0, 100, 390, 370);
    if (this.firstElementChild?.getAttribute("role") === "alert") return new DOMRect(0, 466, 390, 76);
    return new DOMRect();
  });
  try {
    await act(async () => root.render(
      <ARWorkspace source={{ format: "glb", url: "model.glb" }} saveCopy={save} onUseSavedCopy={vi.fn()} />,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More model options"]')!.click());
    const copy = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Save copy")!;
    await act(async () => copy.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Saved designs/room 2/part.glb on the desktop. Couldn't confirm sync. Check Files and History before making another copy.",
    );
    expect(container.textContent).not.toContain("Use saved copy in chat");
    expect(container.firstElementChild?.scrollTop).toBe(72);
    expect(container.scrollTop).toBe(0);
    expect(copy.disabled).toBe(true);
    await act(async () => copy.click());
    expect(save).toHaveBeenCalledOnce();
  } finally {
    bounds.mockRestore();
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("rebuilds only a fresh scan, retaining the previous model and saved handoff if reversal fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const save = vi.fn(async () => "first.glb"), protect = vi.fn();
  const button = (text: string) => [...container.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === text);
  const click = (text: string) => act(async () => button(text)!.click());
  const views = Array.from({ length: 8 }, (_, i) => ({
    width: 40, height: 40, mask: new Uint8Array(1600).fill(1, 0, (5 + 3 * i) * 40),
  }));
  vi.mocked(readPhoto).mockImplementation(async file => ({ ...views[Number(file.name)], fingerprint: file.name }));
  const build = vi.mocked(buildModel);
  build.mockResolvedValueOnce(triangle());
  registerPhotoScanner(SILHOUETTE_SCAN_MODULE.photoScanners?.[0]);
  try {
    await act(async () => root.render(<ARWorkspace onExitPhotoScan={vi.fn()} onUseSavedCopy={vi.fn()}
      saveCopy={save} onViewProtectionChange={protect} />));
    await act(async () => { await import("../photoScan/ScanWorkspace"); });
    const input = container.querySelector<HTMLInputElement>('[aria-label="Choose scan photos"]')!;
    Object.defineProperty(input, "files", { value: views.map((_, i) => new File([""], String(i))) });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    const [height, width] = container.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => {
      for (const [field, value] of [[height, "80"], [width, "60"]] as const) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await click("Build 3D model");
    await click("Save copy");
    expect(protect).toHaveBeenLastCalledWith(false);
    let fail!: () => void;
    build.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error("worker")); }));
    await click("Reverse turn order");
    const reversed = { views: [0, 7, 6, 5, 4, 3, 2, 1].map(i => views[i]), heightMm: 80, widthMm: 60 };
    expect(build.mock.calls[1][0]).toEqual(reversed);
    for (const name of ["Reverse turn order", "Save copy", "Download GLB", "Use saved copy in chat", "Discard"]) {
      expect(button(name)?.disabled).toBe(true);
    }
    await act(async () => fail());
    expect(container.textContent).toContain("Your previous model is still open");
    expect(button("Use saved copy in chat")?.disabled).toBe(false);
    expect(protect).toHaveBeenLastCalledWith(false);
    build.mockResolvedValueOnce(triangle());
    await click("Reverse turn order");
    expect(build.mock.calls[2][0]).toEqual(reversed);
    expect(button("Use saved copy in chat")).toBeUndefined();
    expect(protect).toHaveBeenLastCalledWith(true);
    build.mockResolvedValueOnce(triangle());
    await click("Undo reversal");
    expect(build.mock.calls[3][0]).toEqual({ views, heightMm: 80, widthMm: 60 });
    expect(save).toHaveBeenCalledOnce();
    build.mockImplementationOnce((_, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    await click("Reverse turn order");
  } finally {
    registerPhotoScanner(undefined);
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  expect(build.mock.calls[4][1].aborted).toBe(true);
});

it("repaints the same view when the native AR preview closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  let dismiss!: () => void;
  const preview = vi.spyOn(modelPreview, "previewAsset").mockImplementation(() =>
    new Promise<void>(resolve => { dismiss = resolve; }));
  const status = vi.spyOn(nativeAR, "capabilities").mockResolvedValue({ ...nativeAR.NO_AR, preview: true });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ARWorkspace source={{ format: "glb", url: "car.glb" }} />));
    const view = vi.mocked(mountView).mock.results[0].value;
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="View in AR"]')!;
    await act(async () => button.click());
    expect(preview).toHaveBeenCalledOnce();
    expect(view.redraw).not.toHaveBeenCalled();
    await act(async () => dismiss());
    expect(view.redraw).toHaveBeenCalledOnce();
    expect(view.reset).not.toHaveBeenCalled();
    expect(mountView).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    status.mockRestore();
    preview.mockRestore();
    vi.unstubAllGlobals();
  }
});
