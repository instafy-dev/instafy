// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import ARWorkspace from "../ARWorkspace";
import { triangle } from "./triangle";

vi.mock("../modelFile", async importOriginal => ({
  ...await importOriginal<typeof import("../modelFile")>(),
  readModel: async () => triangle(),
}));
vi.mock("../modelScene", async importOriginal => ({
  ...await importOriginal<typeof import("../modelScene")>(),
  mountView: () => ({ update: () => "2000 × 1000 × 0", dispose: vi.fn(), reset: vi.fn(), captureCamera: () => null }),
}));
vi.mock("../../utils/gitBlobOid", () => ({ gitBlobOid: async () => null }));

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
