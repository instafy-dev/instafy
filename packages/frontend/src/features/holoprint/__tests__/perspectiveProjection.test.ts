import { describe, expect, it } from "vitest";
import { BufferGeometry, Float32BufferAttribute, Group, Mesh, PerspectiveCamera, Vector3 } from "three";
import { disposeModel, modelBounds } from "../../../ar/modelScene";
import { clipped, depthOffset, dimensions, fitScale, projectScreen } from "../perspectiveProjection";

const eyes = [
  { x: 0, y: 0, z: 600 },
  { x: 180, y: -120, z: 300 },
  { x: -840, y: 560, z: 1400 },
];

describe("off-axis perspective", () => {
  it.each(eyes)("anchors physical screen points at eye %j", eye => {
    const camera = new PerspectiveCamera();
    const pitch = 0.25;
    projectScreen(camera, eye, 800 * pitch, 400 * pitch, 100);
    for (const [x, y] of [[0, 0], [100, 50], [-100, -50], [17, -22]]) {
      const point = new Vector3(x, y, 0);
      const screen = point.clone().project(camera);
      expect(screen.x * 400).toBeCloseTo(x / pitch, 8);
      expect(screen.y * 200).toBeCloseTo(y / pitch, 8);
      expect(screen.unproject(camera).distanceTo(point)).toBeLessThan(1e-8);
    }
  });

  it("shifts foreground and background in opposite directions without turning the camera", () => {
    const camera = new PerspectiveCamera();
    projectScreen(camera, { x: 120, y: -60, z: 600 }, 200, 100, 200);
    expect(camera.getWorldDirection(new Vector3()).distanceTo(new Vector3(0, 0, -1))).toBeLessThan(1e-8);
    const front = new Vector3(0, 0, 100).project(camera);
    const back = new Vector3(0, 0, -100).project(camera);
    expect(front.x).toBeCloseTo(-0.24);
    expect(front.y).toBeCloseTo(0.24);
    expect(back.x).toBeCloseTo(1.2 / 7);
    expect(back.y).toBeCloseTo(-1.2 / 7);
  });

  it("keeps a single fit within the tracking envelope, even on a narrow screen", () => {
    const camera = new PerspectiveCamera();
    for (const [w, h] of [[360, 180], [180, 320]]) {
      for (const span of [new Vector3(1, 2, 0.1), new Vector3(90, 60, 800)]) {
        const half = span.clone().multiplyScalar(fitScale(span, w, h) / 2);
        for (const eye of eyes) {
          projectScreen(camera, eye, w, h, half.z * 2);
          for (const x of [-half.x, half.x]) for (const y of [-half.y, half.y]) for (const z of [-half.z, half.z]) {
            const point = new Vector3(x, y, z).project(camera);
            expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThan(0.900001);
            expect(Math.abs(point.z)).toBeLessThan(1);
          }
        }
      }
    }
  });

  it("keeps a very deep calibrated model between near and far without resizing", () => {
    const camera = new PerspectiveCamera();
    projectScreen(camera, eyes[1], 200, 100, 2000);
    expect(depthOffset(120)).toBe(0);
    const center = depthOffset(2000);
    for (const z of [center + 1000, center - 1000]) {
      expect(Math.abs(new Vector3(0, 0, z).project(camera).z)).toBeLessThan(1);
    }
  });

  it("reports printer dimensions before the decorative viewing angle", () => {
    const span = new Vector3(0.1, 0.08, 0.02);
    expect(dimensions(span, "upright", 1000)).toEqual({ width: 100, height: 80, depth: 20 });
    expect(dimensions(span, "on-back", 1250)).toEqual({ width: 125, height: 25, depth: 100 });
  });

  it("tests actual drawn vertices at the edge and bounds work for large scans", () => {
    const camera = new PerspectiveCamera();
    const geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute([
      90, 0, -100, 0, 0, 100, -40, 15, 0, 500, 500, 500,
    ], 3)).setIndex([0, 1, 2]);
    const model = new Group().add(new Mesh(geometry));
    const bounds = modelBounds(model);
    projectScreen(camera, eyes[0], 200, 100, 200);
    // The undrawn corner (90, 0, 100) and the unused last vertex lie outside.
    expect(clipped(camera, model, bounds)).toBe(false);
    projectScreen(camera, { x: 180, y: 0, z: 600 }, 200, 100, 200);
    expect(clipped(camera, model, bounds)).toBe(true);
    geometry.setIndex(Array.from({ length: 33_000 }, (_, i) => i % 3));
    projectScreen(camera, eyes[0], 200, 100, 200);
    expect(clipped(camera, model, bounds)).toBe(true);
    projectScreen(camera, eyes[0], 400, 200, 200);
    expect(clipped(camera, model, bounds)).toBe(false);
    disposeModel(model);
  });
});
