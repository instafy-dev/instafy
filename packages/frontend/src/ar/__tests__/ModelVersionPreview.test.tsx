// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ModelVersionPreview from "../ModelVersionPreview";
import { initialEdit } from "../glb";
import { disposeModel, loadScene, mountView, type ModelScene } from "../modelScene";
import { useModelCameraLink } from "../useModelCameraLink";
import { triangle } from "./triangle";

vi.mock("../modelScene", async importOriginal => {
  const scene = await importOriginal<typeof import("../modelScene")>();
  return { ...scene, loadScene: vi.fn(scene.loadScene), disposeModel: vi.fn(scene.disposeModel), mountView: vi.fn() };
});

describe("Model version preview", () => {
  let root: Root;
  let container: HTMLDivElement;
  const onReady = vi.fn();
  const radius = Math.sqrt(5) / 2;
  const view = {
    update: vi.fn(), redraw: vi.fn(), reset: vi.fn(), dispose: vi.fn(), setFramingRadius: vi.fn(), setPartPicker: vi.fn(), selectPart: vi.fn(),
    captureCamera: () => null,
  };
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    view.update.mockReturnValue("2000 × 1000 × 0");
    vi.mocked(mountView).mockReturnValue(view);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(bytes = triangle(), framingRadius = 0) {
    await act(async () => root.render(
      <ModelVersionPreview bytes={bytes} label="Earlier model" framingRadius={framingRadius} onReady={onReady} />,
    ));
  }

  it("renders the selected GLB bytes at saved scale, with a resettable camera and no edit controls", async () => {
    const bytes = triangle();
    const padded = new Uint8Array(bytes.length + 8);
    padded.set(bytes, 4);
    await render(padded.subarray(4, bytes.length + 4));
    expect(view.update).toHaveBeenCalledExactlyOnceWith(initialEdit);
    expect(onReady).toHaveBeenLastCalledWith(radius);
    expect(container.querySelector("canvas")?.getAttribute("aria-label")).toBe("Earlier model");
    expect(container.textContent).toContain("2000 × 1000 × 0 mm");
    expect(container.querySelector("input")).toBeNull();
    await act(async () => container.querySelector("button")!.click());
    expect(view.reset).toHaveBeenCalledTimes(1);
    expect(view.update).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    expect(onReady).toHaveBeenLastCalledWith(null);
    expect(view.dispose).toHaveBeenCalledTimes(1);
    expect(disposeModel).toHaveBeenCalledExactlyOnceWith(vi.mocked(mountView).mock.calls[0][1].model);
  });

  it("adopts the shared framing without remounting or reporting a different model size", async () => {
    const bytes = triangle();
    await render(bytes, 2);
    expect(view.setFramingRadius).toHaveBeenLastCalledWith(2);
    await render(bytes, 4);
    expect(view.setFramingRadius).toHaveBeenLastCalledWith(4);
    expect(mountView).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledExactlyOnceWith(radius);
    expect(container.textContent).toContain("2000 × 1000 × 0 mm");
  });

  it("can link and unlink a mounted comparison without reparsing the GLBs or recreating a canvas", async () => {
    const bytes = triangle();
    function Comparison({ linked }: { linked: boolean }) {
      const cameraLink = useModelCameraLink(linked);
      return <ModelVersionPreview bytes={bytes} label="Earlier model" framingRadius={2}
        cameraLink={cameraLink} onReady={onReady} />;
    }
    await act(async () => root.render(<Comparison linked={false} />));
    const link = vi.mocked(mountView).mock.calls[0][3]!;
    const source = { captureCamera: () => null, setCamera: vi.fn() };
    const target = { captureCamera: () => null, setCamera: vi.fn() };
    link.attach(source);
    link.attach(target);
    link.changed(source);
    expect(target.setCamera).not.toHaveBeenCalled();
    await act(async () => root.render(<Comparison linked />));
    expect(target.setCamera).toHaveBeenCalledOnce();
    await act(async () => root.render(<Comparison linked={false} />));
    link.changed(source);
    expect(target.setCamera).toHaveBeenCalledOnce();
    expect(loadScene).toHaveBeenCalledOnce();
    expect(mountView).toHaveBeenCalledOnce();
    expect(view.dispose).not.toHaveBeenCalled();
  });

  it("disposes a superseded parse without mounting it or clearing the newer view", async () => {
    const earlier = await loadScene(triangle());
    let finish!: (value: ModelScene) => void;
    vi.mocked(loadScene).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render();
    expect(onReady).not.toHaveBeenCalledWith(expect.any(Number));
    await render();
    await act(async () => finish(earlier));
    expect(mountView).toHaveBeenCalledTimes(1);
    expect(disposeModel).toHaveBeenCalledExactlyOnceWith(earlier.model);
    expect(view.dispose).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenLastCalledWith(radius);
  });

  it("does not enable restore for invalid or externally linked models", async () => {
    await render(triangle({ images: [{ uri: "https://example.invalid/texture.png" }] }));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("GLB");
    expect(mountView).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalledWith(expect.any(Number));
  });

  it.each(["mount", "render", "context loss"])("releases the scene and disables restore on %s failure", async stage => {
    const fail = () => { throw new Error("WebGL error"); };
    if (stage === "mount") vi.mocked(mountView).mockImplementationOnce(fail);
    if (stage === "render") view.update.mockImplementationOnce(fail);
    await render();
    if (stage === "context loss") {
      expect(onReady).toHaveBeenLastCalledWith(radius);
      await act(async () => { container.querySelector("canvas")!.dispatchEvent(new Event("webglcontextlost")); });
    } else {
      expect(onReady).not.toHaveBeenCalledWith(expect.any(Number));
    }
    expect(onReady).toHaveBeenLastCalledWith(null);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("WebGL");
    await act(async () => root.render(null));
    expect(disposeModel).toHaveBeenCalledTimes(1);
    expect(view.dispose).toHaveBeenCalledTimes(stage === "mount" ? 0 : 1);
  });
});
