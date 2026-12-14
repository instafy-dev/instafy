// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { gitBlobOid } from "../../utils/gitBlobOid";
import ARWorkspace from "../ARWorkspace";
import { mountView } from "../modelScene";
import { triangle } from "./triangle";

vi.mock("../modelFile", async importOriginal => ({
  ...await importOriginal<typeof import("../modelFile")>(),
  readModel: async () => triangle(),
}));
vi.mock("../modelScene", async importOriginal => ({
  ...await importOriginal<typeof import("../modelScene")>(),
  mountView: vi.fn(() => ({
    update: () => "2000 × 1000 × 0", setPartPicker: vi.fn(), selectPart: vi.fn(), dispose: vi.fn(), reset: vi.fn(),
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

it("protects local notes, adjustments and pending copies without requiring a source hash", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const protect = vi.fn();
  const editor = vi.fn();
  let finish!: (path: string) => void;
  const save = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  async function change(label: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(
      <ARWorkspace source={{ format: "glb", url: "model.glb" }} saveCopy={save}
        onEditorState={editor} onViewProtectionChange={protect} />,
    ));
    expect(protect.mock.calls).toEqual([[false]]);
    expect(container.querySelector("select")).toBeNull();
    await change("Model note", "local note");
    expect(protect).toHaveBeenLastCalledWith(true);
    await change("Model note", "");
    expect(protect).toHaveBeenLastCalledWith(false);
    const buttons = Array.from(container.querySelectorAll("button"));
    await act(async () => buttons.find(button => button.textContent === "Save copy")!.click());
    expect(save).toHaveBeenCalledOnce();
    expect(protect).toHaveBeenLastCalledWith(true);
    await act(async () => finish("copy.glb"));
    expect(protect).toHaveBeenLastCalledWith(false);
    await change("Scale", "120");
    expect(protect).toHaveBeenLastCalledWith(true);
    expect(editor).not.toHaveBeenCalledWith(expect.anything());
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
  expect(protect.mock.calls).toEqual([[false], [true], [false], [true], [false], [true], [false]]);
});
