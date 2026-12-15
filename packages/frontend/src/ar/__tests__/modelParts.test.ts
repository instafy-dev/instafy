// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Mesh, Vector3, type PerspectiveCamera, type Scene } from "three";
import { initialEdit } from "../glb";
import { disposeModel, loadScene, mountView } from "../modelScene";
import { triangle } from "./triangle";

// Preserve GLTFLoader, projection, orbit controls and raycasting. Stand in
// for the GPU, including the world-matrix refresh WebGLRenderer performs.
const draw = vi.hoisted(() => vi.fn((scene: Scene, camera: PerspectiveCamera) => {
  scene.updateMatrixWorld();
  camera.updateMatrixWorld();
}));
vi.mock("three", async importOriginal => ({
  ...await importOriginal<typeof import("three")>(),
  WebGLRenderer: class {
    render = draw;
    setPixelRatio() {}
    setSize() {}
    dispose() {}
  },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  draw.mockClear();
});

async function preview(bytes = triangle()) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const scene = await loadScene(bytes);
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  const rect = new DOMRect(80, 110, 480, 320);
  Object.defineProperties(canvas, { clientWidth: { value: rect.width }, clientHeight: { value: rect.height } });
  canvas.getBoundingClientRect = () => rect;
  canvas.setPointerCapture = vi.fn();
  canvas.releasePointerCapture = vi.fn();
  const pick = vi.fn();
  const view = mountView(canvas, scene);
  view.setPartPicker(pick);
  view.update(initialEdit);
  const [stage, camera] = draw.mock.lastCall!;
  function point(mesh: Mesh) {
    const p = mesh.localToWorld(new Vector3(0.35, 0.25, 0)).project(camera);
    return { x: rect.left + rect.width * (1 + p.x) / 2, y: rect.top + rect.height * (1 - p.y) / 2 };
  }
  function pointer(type: string, { x, y }: { x: number; y: number }, id = 1) {
    canvas.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }), {
      isPrimary: id === 1, pointerId: id, pointerType: "touch",
    }));
  }
  function tap(position: { x: number; y: number }) {
    pointer("pointerdown", position);
    pointer("pointerup", position);
  }
  function cleanup() {
    view.dispose();
    disposeModel(scene.model);
    canvas.remove();
  }
  return { scene, stage, camera, view, pick, point, pointer, tap, cleanup };
}

it("picks the nearest original node through nested groups and reused multi-primitive meshes", async () => {
  const primitive = { attributes: { POSITION: 0 } };
  const { scene, stage, camera, view, pick, point, tap, cleanup } = await preview(triangle({
    scenes: [{ nodes: [1] }],
    nodes: [
      { name: "Leg", mesh: 0, translation: [3, 0, 0] },
      { name: "Frame", children: [2] },
      { name: "Leg", mesh: 0, children: [0] },
    ],
    meshes: [{ primitives: [primitive, primitive] }],
  }));
  try {
    const { choices, byMesh } = scene.parts;
    expect(choices).toEqual([{ nodeIndex: 0, label: "Leg · 1" }, { nodeIndex: 2, label: "Leg · 3" }]);
    expect([...byMesh.values()].map(part => part.nodeIndex)).toEqual([2, 2, 0, 0]);
    const [parent, , child] = [...byMesh.keys()];
    tap(point(parent));
    expect(pick).toHaveBeenLastCalledWith(choices[1]);
    tap(point(child));
    expect(pick).toHaveBeenLastCalledWith(choices[0]);

    const position = camera.position.clone();
    const material = child.material;
    const highlights = () => stage.getObjectsByProperty("isMesh", true)
      .filter((obj): obj is Mesh => obj instanceof Mesh && !byMesh.has(obj));
    view.selectPart(0);
    expect(camera.position).toEqual(position);
    expect(highlights()).toHaveLength(2);
    expect(highlights()[0].material).not.toBe(material);
    view.update({ ...initialEdit, yaw: 35, percent: 125 });
    expect(highlights()[0].matrixWorld).toEqual(child.matrixWorld);
    expect(child.material).toBe(material);
    expect(scene.model.getObjectsByProperty("isMesh", true)).toHaveLength(4);
    tap(point(child));
    expect(pick).toHaveBeenCalledTimes(3);
    expect(pick).toHaveBeenLastCalledWith(choices[0]);
    view.selectPart(null);
    expect(highlights()).toHaveLength(0);
    tap({ x: 90, y: 380 });
    expect(pick).toHaveBeenLastCalledWith(null);
    view.selectPart(0);
    view.setPartPicker(undefined);
    expect(highlights()).toHaveLength(0);
    tap(point(child));
    expect(pick).toHaveBeenCalledTimes(4);
  } finally {
    cleanup();
  }
});

it("keeps local names short and distinct from the part menu controls", async () => {
  const scene = await loadScene(triangle({
    scenes: [{ nodes: [0, 1, 2, 3, 4] }],
    nodes: ["Whole model", "https://private/view", "Top", "Select again", "Clear selection"].map(name => ({ name, mesh: 0 })),
  }));
  try {
    expect(scene.parts.choices.map(part => part.label)).toEqual([
      "Whole model · 1", "Part 2", "Top", "Select again · 4", "Clear selection · 5",
    ]);
  } finally {
    disposeModel(scene.model);
  }
});

it("ignores orbit drags, pinch gestures, cancellation and taps after disposal", async () => {
  const { scene, pick, point, pointer, tap, cleanup } = await preview();
  const p = point([...scene.parts.byMesh.keys()][0]);
  const other = { x: p.x + 45, y: p.y };
  try {
    pointer("pointerdown", p);
    pointer("pointermove", other);
    pointer("pointerup", p);
    pointer("pointerdown", p);
    pointer("pointerdown", other, 2);
    pointer("pointerup", other, 2);
    pointer("pointerup", p);
    pointer("pointerdown", p);
    pointer("pointercancel", p);
    pointer("pointerup", p);
    expect(pick).not.toHaveBeenCalled();
    tap(point([...scene.parts.byMesh.keys()][0]));
    expect(pick).toHaveBeenCalledExactlyOnceWith({ nodeIndex: 0, label: "Part 1" });
  } finally {
    cleanup();
  }
  tap(p);
  expect(pick).toHaveBeenCalledTimes(1);
});
