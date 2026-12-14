// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Box3, LineSegments, Mesh, Vector3, type PerspectiveCamera, type Scene } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { afterEach, expect, it, vi } from "vitest";
import { triangle } from "../../../ar/__tests__/triangle";
import BedPreview from "../BedPreview";

// Keep GLTFLoader, projection, scene transforms and OrbitControls real.
const draw = vi.hoisted(() => vi.fn<(scene: Scene, camera: PerspectiveCamera) => void>());
const release = vi.hoisted(() => vi.fn());
vi.mock("three", async original => ({
  ...await original<typeof import("three")>(),
  WebGLRenderer: class {
    render = draw;
    dispose = release;
    setPixelRatio() {}
    setSize() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function setup(initialWidth = 360) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let width = initialWidth;
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(224);
  const disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(element: Element) { if (element instanceof HTMLCanvasElement) resize = this.callback; }
    disconnect = disconnect;
  });
  const updates = vi.spyOn(OrbitControls.prototype, "update");
  const dispose = vi.spyOn(OrbitControls.prototype, "dispose");
  const element = document.createElement("div");
  const root = createRoot(element);
  const onSize = vi.fn();
  draw.mockImplementation((scene, camera) => {
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
  });
  // Off-center, scaled hierarchy. Last point is (0, 1, 1) so Y and Z differ.
  const bytes = triangle({
    nodes: [{ children: [1], translation: [0.35, -0.5, 0.125], scale: [0.0501234, 0.07, 0.02083] },
      { mesh: 0, name: "asymmetric" }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3, min: [0,0,0], max: [2,1,1] }],
  });
  new DataView(bytes.buffer).setFloat32(bytes.length - 4, 1, true);
  const render = (scalePermille: number, orientation: "upright" | "on-back") => act(async () => {
    root.render(<BedPreview bytes={bytes} scalePermille={scalePermille} orientation={orientation} onSize={onSize} />);
  });
  return {
    render, element, onSize, disconnect, dispose,
    controls: () => updates.mock.contexts.at(-1) as OrbitControls,
    show: () => act(() => { width = 270; resize(); }),
    unmount: () => act(() => root.unmount()),
  };
}

it("centers and grounds the saved scene in bed XYZ, preserving orbit and zoom on placement changes", async () => {
  const view = setup();
  try {
    await view.render(1000, "upright");
    const [scene, camera] = draw.mock.lastCall!;
    const object = scene.getObjectByName("asymmetric")!;
    expect(view.onSize).toHaveBeenCalledOnce();
    expect(view.onSize.mock.calls[0][0]).toEqual([expect.closeTo(100.2468, 6), expect.closeTo(20.83), expect.closeTo(70)]);
    expect(view.element.textContent).toContain("X 100.2 · Y 20.8 · Z 70.0 mm");
    expect(object.localToWorld(new Vector3(0, 1, 1)).toArray()).toEqual([
      expect.closeTo(-50.1234), expect.closeTo(-10.415), expect.closeTo(70),
    ]);
    const grid = scene.getObjectByProperty("type", "LineSegments") as LineSegments;
    expect(new Box3().setFromObject(grid).getSize(new Vector3()).toArray()).toEqual([240, 200, 0]);
    const plate = grid.parent!.children.find(child => child instanceof Mesh)!;
    expect(new Box3().setFromObject(plate).getSize(new Vector3()).toArray().slice(0, 2)).toEqual([250, 210]);
    for (const x of [-125, 125]) for (const y of [-105, 105]) {
      const p = new Vector3(x, y, 0).project(camera);
      expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThan(1);
    }

    const controls = view.controls();
    controls.rotateLeft(0.7);
    controls.dollyIn(1.3);
    const position = camera.position.clone();
    const target = controls.target.clone();
    await view.render(1250, "on-back");
    expect(draw.mock.lastCall![1]).toBe(camera);
    expect(camera.position.equals(position)).toBe(true);
    expect(controls.target.equals(target)).toBe(true);
    expect(view.onSize).toHaveBeenLastCalledWith([
      expect.closeTo(125.3085, 6), expect.closeTo(87.5), expect.closeTo(26.0375, 6),
    ]);
    expect(object.localToWorld(new Vector3(0, 1, 1)).toArray()).toEqual([
      expect.closeTo(-62.65425), expect.closeTo(43.75), expect.closeTo(26.0375),
    ]);
    expect(new Box3().setFromObject(object).min.z).toBeCloseTo(0);
  } finally { view.unmount(); }
  expect(view.onSize).toHaveBeenLastCalledWith(null);
  expect(view.dispose).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(view.disconnect).toHaveBeenCalled();
});

it("waits for visible layout, then clears the dimensions and releases resources on context loss", async () => {
  const view = setup(0);
  try {
    await view.render(1000, "upright");
    expect(draw).not.toHaveBeenCalled();
    expect(view.onSize).not.toHaveBeenCalled();
    view.show();
    const [scene] = draw.mock.lastCall!;
    const disposed = vi.spyOn((scene.getObjectByName("asymmetric") as Mesh).geometry, "dispose");
    expect(draw.mock.invocationCallOrder[0]).toBeLessThan(view.onSize.mock.invocationCallOrder[0]);
    act(() => { view.element.querySelector("canvas")!.dispatchEvent(new Event("webglcontextlost")); });
    expect(view.onSize).toHaveBeenLastCalledWith(null);
    expect(view.element.querySelector('[role="alert"]')).toBeTruthy();
    expect(disposed).toHaveBeenCalledOnce();
  } finally { view.unmount(); }
  expect(release).toHaveBeenCalledOnce();
});

it("does not report successful dimensions if WebGL drawing fails", async () => {
  const view = setup();
  draw.mockImplementationOnce(() => { throw new Error("GPU unavailable"); });
  try {
    await view.render(1000, "upright");
    expect(view.onSize).toHaveBeenCalledExactlyOnceWith(null);
    expect(view.element.querySelector('[role="alert"]')).toBeTruthy();
  } finally { view.unmount(); }
});
