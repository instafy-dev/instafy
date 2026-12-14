// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Box3, GridHelper, Vector3, type PerspectiveCamera, type Scene } from "three";
import { initialEdit } from "../glb";
import { disposeModel, loadScene, mountView } from "../modelScene";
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

afterEach(() => vi.unstubAllGlobals());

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
