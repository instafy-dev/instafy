import { Matrix4, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { projectScreen, type Eye } from "../perspectiveProjection";
import { projectorPlane, type Corners, type Point } from "../projectorPlane";

const viewport: Corners = [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 600 }, { x: 0, y: 600 }];

// Independent pinhole projector aimed at the origin from one side.
// The physical plane uses Y up, while the output framebuffer uses Y down.
const lens = new Vector3(150, -105, 450);
const forward = lens.clone().negate().normalize();
const right = new Vector3(-forward.z, 0, forward.x).normalize();
const down = forward.clone().cross(right);

function pinhole(point: Vector3): Point {
  const ray = point.clone().sub(lens);
  const scale = 1200 / ray.dot(forward);
  return { x: 380 + scale * ray.dot(right), y: 275 + scale * ray.dot(down) };
}

function cssMatrix(transform: string) {
  expect(transform).toMatch(/^matrix3d\(.+\)$/);
  const values = transform.slice(9, -1).split(",").map(Number);
  expect(values).toHaveLength(16);
  return new Matrix4().fromArray(values);
}

describe("projector surface calibration", () => {
  it("preserves a straight projection and both physical limits", () => {
    const plane = projectorPlane(viewport, 800, 600, 50, 3000)!;
    expect(plane).toMatchObject({ widthMm: 50, heightMm: 3000 });
    expect(cssMatrix(plane.transform).equals(new Matrix4())).toBe(true);
  });

  it("matches pinhole rays over the plane and on either side of it as the eye moves", () => {
    const tl = new Vector3(-100, 70, 0), tr = new Vector3(100, 70, 0);
    const br = new Vector3(100, -70, 0), bl = new Vector3(-100, -70, 0);
    const plane = projectorPlane([pinhole(tl), pinhole(tr), pinhole(br), pinhole(bl)], 800, 600, 200, 140)!;
    const warp = cssMatrix(plane.transform);
    const camera = new PerspectiveCamera();
    const eyes: Eye[] = [
      { x: 0, y: 0, z: 600 }, { x: 120, y: -60, z: 600 },
      { x: -120, y: 60, z: 600 }, { x: 0, y: 0, z: 500 },
    ];
    const points = [tl, tr, br, bl, new Vector3(), new Vector3(47, -13, 0),
      new Vector3(20, 5, 45), new Vector3(20, 5, -45)];
    for (const eye of eyes) {
      projectScreen(camera, eye, plane.widthMm, plane.heightMm, 90);
      const start = new Vector3(eye.x, eye.y, eye.z);
      for (const point of points) {
        const hit = start.clone().lerp(point, eye.z / (eye.z - point.z));
        const expected = pinhole(hit);
        const ndc = point.clone().project(camera);
        const pixel = new Vector3((1 + ndc.x) * 400, (1 - ndc.y) * 300, 0).applyMatrix4(warp);
        expect(pixel.x).toBeCloseTo(expected.x, 8);
        expect(pixel.y).toBeCloseTo(expected.y, 8);
      }
    }
  });

  it("rejects mirrored, rotated, crossing, concave and nearly flat corners", () => {
    const [tl, tr, br, bl] = viewport;
    for (const corners of [
      [tr, tl, bl, br], [br, bl, tl, tr], [tl, br, tr, bl],
      [tl, tr, { x: 200, y: 100 }, bl], [tl, tr, { x: 400, y: 300 }, bl],
      [tl, tr, { x: 410, y: 320 }, bl],
    ] satisfies Corners[]) {
      expect(projectorPlane(corners, 800, 600, 200, 140)).toBeNull();
    }
  });

  it("rejects short edges, extreme perspective and points outside the viewport", () => {
    const [tl, tr, br, bl] = viewport;
    const project = (corners: Corners) => projectorPlane(corners, 800, 600, 200, 140);
    expect(project([tl, { x: 39, y: 0 }, { x: 39, y: 600 }, bl])).toBeNull();
    expect(project([{ x: 320, y: 0 }, { x: 480, y: 0 }, br, bl])).toBeNull();
    expect(project([{ x: -1, y: 0 }, tr, br, bl])).toBeNull();
    expect(project([tl, tr, { x: 740, y: 601 }, bl])).toBeNull();
    expect(project([tl, tr, br, { x: NaN, y: 600 }])).toBeNull();
  });

  it("requires finite dimensions and a usable scale on each axis", () => {
    for (const n of [0, -1, NaN, Infinity, 49.9, 3001]) {
      expect(projectorPlane(viewport, 800, 600, n, 140)).toBeNull();
      expect(projectorPlane(viewport, 800, 600, 200, n)).toBeNull();
    }
    expect(projectorPlane(viewport, Infinity, 600, 200, 140)).toBeNull();
    expect(projectorPlane(viewport, 800, 0, 200, 140)).toBeNull();
  });
});
