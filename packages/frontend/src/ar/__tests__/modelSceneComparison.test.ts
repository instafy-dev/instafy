// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Box3, GridHelper, Vector3, type PerspectiveCamera, type Scene } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { initialEdit } from "../glb";
import { disposeModel, loadScene, mountView } from "../modelScene";
import { ModelCameraLink } from "../useModelCameraLink";
import { triangle } from "./triangle";

// Keep the real scene, orbit controls and projection. Only GPU output is stubbed.
const draw = vi.hoisted(() => vi.fn<(scene: Scene, camera: PerspectiveCamera) => void>());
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a native object in frame when the measured height is a fifth of the estimate", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const scene = await loadScene(triangle({ nodes: [{ mesh: 0, extras: { objectCapture: true } }] }));
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 390 }, clientHeight: { value: 320 } });
  const view = mountView(canvas, scene);
  try {
    expect(scene.fromObjectCapture).toBe(true);
    expect(scene.heightMm).toBeCloseTo(1000);
    view.update(initialEdit, true);
    const [stage, camera] = draw.mock.lastCall!;
    const grid = stage.children.find(child => child instanceof GridHelper)!;
    const distance = camera.position.length();
    const near = camera.near;
    expect(view.update({ ...initialEdit, percent: 20 }, true)).toBe("400 × 200 × 0");
    expect(camera.position.length()).toBeCloseTo(distance / 5);
    expect(camera.near).toBeCloseTo(near / 5);
    expect(grid.scale.x).toBeCloseTo(0.2);
    view.update(initialEdit, true);
    expect(camera.position.length()).toBeCloseTo(distance);
    expect(grid.scale.x).toBe(1);
  } finally {
    view.dispose();
    disposeModel(scene.model);
  }
});

it("gives a taller and shorter version the same camera distance and grid spacing after reset", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  async function pane(height: number) {
    const scene = await loadScene(triangle({ nodes: [{ mesh: 0, scale: [1, height, 1] }] }));
    const canvas = document.createElement("canvas");
    Object.defineProperties(canvas, { clientWidth: { value: 480 }, clientHeight: { value: 320 } });
    const view = mountView(canvas, scene);
    const dimensions = view.update(initialEdit);
    const [stage, camera] = draw.mock.lastCall!;
    const grid = stage.children.find(child => child instanceof GridHelper)!;
    const gridWidth = () => new Box3().setFromObject(grid).getSize(new Vector3()).x;
    return { scene, view, dimensions, camera, gridWidth };
  }
  const short = await pane(1);
  const tall = await pane(4);
  try {
    expect(short.camera.position.length()).toBeLessThan(tall.camera.position.length());
    for (const pane of [short, tall]) {
      pane.view.setFramingRadius(tall.scene.radius);
      pane.view.reset();
      expect(pane.view.update(initialEdit)).toBe(pane.dimensions);
    }
    expect(short.dimensions).toBe("2000 × 1000 × 0");
    expect(tall.dimensions).toBe("2000 × 4000 × 0");
    expect(short.camera.position.toArray()).toEqual(tall.camera.position.toArray());
    expect(short.gridWidth()).toBeCloseTo(tall.gridWidth());
    short.view.setFramingRadius(0);
    expect(short.gridWidth()).toBeLessThan(tall.gridWidth());
    expect(short.camera.position.length()).toBeLessThan(tall.camera.position.length());
  } finally {
    for (const pane of [short, tall]) {
      pane.view.dispose();
      disposeModel(pane.scene.model);
    }
  }
});

it("links orbit, pan, zoom and reset from either pane without echoing or changing the models", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const updates = vi.spyOn(OrbitControls.prototype, "update");
  const link = new ModelCameraLink();
  link.setEnabled(true);
  const changes = vi.spyOn(link, "changed");
  async function pane(height: number, x: number) {
    const scene = await loadScene(triangle({ nodes: [{ mesh: 0, scale: [1, height, 1], translation: [x, 0, 0] }] }));
    const canvas = document.createElement("canvas");
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    Object.defineProperties(canvas, { clientWidth: { value: 160 }, clientHeight: { value: 320 } });
    const view = mountView(canvas, scene, null, link);
    const controls = updates.mock.contexts.at(-1) as OrbitControls;
    const dimensions = view.update(initialEdit);
    return { scene, view, controls, dimensions, canvas };
  }
  const left = await pane(1, -3);
  // The other version can arrive after the user starts orbiting.
  left.controls.rotateLeft(0.7);
  const angle = left.controls.getAzimuthalAngle();
  const right = await pane(4, 17);
  const aligned = () => {
    expect(left.controls.object.position.distanceTo(right.controls.object.position)).toBeCloseTo(0, 9);
    expect(left.controls.target.distanceTo(right.controls.target)).toBeCloseTo(0, 9);
  };
  try {
    left.view.setFramingRadius(right.scene.radius);
    right.view.setFramingRadius(right.scene.radius);
    aligned();
    expect(right.controls.getAzimuthalAngle()).toBeCloseTo(angle, 9);
    expect(changes).toHaveBeenCalledTimes(1);

    draw.mockClear();
    const touch = (type: string, pointerId: number, x: number, y: number) => {
      const event = Object.assign(new MouseEvent(type, { clientX: x, clientY: y }), { pointerType: "touch", pointerId });
      (type === "pointerdown" ? right.canvas : document).dispatchEvent(event);
    };
    touch("pointerdown", 1, 40, 80);
    touch("pointermove", 1, 50, 90);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(changes).toHaveBeenCalledTimes(2);
    aligned();
    right.controls.object.updateMatrixWorld();
    const distance = left.controls.getDistance();
    touch("pointerdown", 2, 100, 90);
    touch("pointermove", 2, 140, 90);
    touch("pointerup", 2, 140, 90);
    touch("pointerup", 1, 50, 90);
    expect(left.controls.target.length()).toBeGreaterThan(0);
    expect(left.controls.getDistance()).toBeLessThan(distance);
    aligned();
    left.controls.dollyIn(0.001);
    expect(left.controls.getDistance()).toBeCloseTo(right.scene.radius * 0.1);
    aligned();
    right.view.reset();
    expect(left.controls.target.length()).toBe(0);
    expect(left.controls.getDistance()).toBeCloseTo(7.2 * right.scene.radius);
    aligned();

    link.setEnabled(false);
    const home = left.controls.object.position.clone();
    right.controls.rotateLeft(0.4);
    expect(left.controls.object.position.equals(home)).toBe(true);
    const latest = right.controls.object.position.clone();
    link.setEnabled(true);
    aligned();
    expect(left.controls.object.position.distanceTo(latest)).toBeCloseTo(0, 9);
    for (const { view, dimensions } of [left, right]) expect(view.update(initialEdit)).toBe(dimensions);
  } finally {
    right.view.dispose();
    disposeModel(right.scene.model);
    draw.mockClear();
    left.view.reset();
    left.view.dispose();
    disposeModel(left.scene.model);
  }
  expect(draw).toHaveBeenCalledTimes(1);
});

it("keeps orbit, pan and relative zoom across taller saved bytes, hidden layout and resize until Reset", async () => {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  // Drive the same controls as the canvas, without simulating pointer capture in jsdom.
  const updates = vi.spyOn(OrbitControls.prototype, "update");
  const controls = () => updates.mock.contexts.at(-1) as OrbitControls;
  const first = await loadScene(triangle());
  const taller = await loadScene(triangle({ nodes: [{ mesh: 0, scale: [1, 4, 1] }] }));
  let width = 480;
  let height = 320;
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
  const original = mountView(canvas, first);
  let replacement: ReturnType<typeof mountView> | undefined;
  try {
    original.update(initialEdit);
    const orbit = controls();
    const camera = draw.mock.lastCall![1];
    orbit.rotateLeft(0.7);
    orbit.rotateUp(0.3);
    orbit.dollyIn(1.25);
    camera.updateMatrixWorld();
    orbit.pan(28, -12);
    const target = orbit.target.clone();
    const offset = camera.position.clone().sub(target);
    expect(target.length()).toBeGreaterThan(0);
    expect(offset.length()).not.toBeCloseTo(3.6 * first.radius);
    const saved = original.captureCamera();
    expect(saved).not.toBeNull();
    original.dispose();

    width = height = 0;
    replacement = mountView(canvas, taller, saved);
    expect(replacement.update(initialEdit)).toBe("2000 × 4000 × 0");
    expect(replacement.captureCamera()).toEqual(saved);
    width = 160;
    height = 320;
    resize();
    resize(); // A second observer notification must not restore the default camera.
    const next = controls();
    const nextCamera = draw.mock.lastCall![1];
    const ratio = taller.radius / first.radius;
    const expectedTarget = target.multiplyScalar(ratio);
    const distanceFrom = (scale: number) =>
      nextCamera.position.distanceTo(offset.clone().multiplyScalar(scale).add(expectedTarget));
    expect(next.target.distanceTo(expectedTarget)).toBeCloseTo(0, 9);
    expect(distanceFrom(2 * ratio)).toBeCloseTo(0, 9);
    width = 0;
    resize();
    // A collapsed panel can still have a nonzero layout during a transition.
    width = 1;
    resize();
    width = 480;
    resize();
    expect(next.target.distanceTo(expectedTarget)).toBeCloseTo(0, 9);
    expect(distanceFrom(ratio)).toBeCloseTo(0, 9);

    replacement.reset();
    resize();
    expect(next.target.length()).toBe(0);
    const home = new Vector3(1, 0.72, 1.6).normalize().multiplyScalar(3.6 * taller.radius);
    expect(nextCamera.position.distanceTo(home)).toBeCloseTo(0, 9);
  } finally {
    if (!replacement) original.dispose();
    replacement?.dispose();
    disposeModel(first.model);
    disposeModel(taller.model);
  }
});

it("repaints on the next frame after restoration and cancels pending paints on disposal", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const frame = vi.fn<typeof requestAnimationFrame>().mockReturnValue(42);
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", frame);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const scene = await loadScene(triangle());
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, { clientWidth: { value: 390 }, clientHeight: { value: 320 } });
  const view = mountView(canvas, scene);
  view.update(initialEdit);
  const camera = view.captureCamera();
  draw.mockClear();
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  view.redraw();
  expect(frame).toHaveBeenCalledOnce();
  expect(draw).not.toHaveBeenCalled();
  frame.mock.calls[0][0](0);
  expect(draw).toHaveBeenCalledOnce();
  expect(view.captureCamera()).toEqual(camera);
  view.redraw();
  view.dispose();
  expect(cancel).toHaveBeenCalledWith(42);
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  expect(frame).toHaveBeenCalledTimes(2);
  disposeModel(scene.model);
});
