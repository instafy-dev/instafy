import { describe, expect, it } from "vitest";
import { reconstruct } from "../hull";
import { scanGlb } from "../../../ar/photoScan/model";
import { MAX_EDGE, VIEW_COUNT, type ScanMesh, type Silhouette } from "../../../ar/photoScan/types";

// Orthographic photographs of solids defined in mm. Each horizontal
// section is a set of rectangles [left, right, back, front] in XZ.
type Section = [number, number, number, number][];
function views(section: (y: number) => Section, scale = 2, sideError = 0): Silhouette[] {
  return Array.from({ length: VIEW_COUNT }, (_, i) => {
    const width = 240, height = 220;
    const mask = new Uint8Array(width * height);
    const a = i * Math.PI / 4 + (i % 4 === 2 ? sideError : 0), c = Math.cos(a), s = Math.sin(a);
    for (let row = 0; row < height; row++) {
      const y = 40 + (height / 2 + i % 3 - row - 0.5) / scale;
      if (y < 0 || y > 80) continue;
      for (const [left, right, back, front] of section(y)) {
        const center = (left + right) * c / 2 - (back + front) * s / 2;
        const radius = (right - left) * Math.abs(c) / 2 + (front - back) * Math.abs(s) / 2;
        for (let x = 0; x < width; x++) {
          const u = (x + 0.5 - width / 2 - i % 4) / scale;
          if (Math.abs(u - center) <= radius) mask[row * width + x] = 1;
        }
      }
    }
    return { width, height, mask };
  });
}

function arch(y: number): Section {
  const offset = Math.max(0, y - 30);
  const x = Math.sqrt(50 ** 2 - offset ** 2);
  const gap = Math.sqrt(Math.max(0, 20 ** 2 - offset ** 2));
  return [[-x, -gap, -10, 10], [gap, x, -10, 10]];
}

function bounds({ positions }: ScanMesh, minY = 0) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    if (positions[i + 1] < minY) continue;
    for (let j = 0; j < 3; j++) {
      min[j] = Math.min(min[j], positions[i + j]);
      max[j] = Math.max(max[j], positions[i + j]);
    }
  }
  return { min, max, size: min.map((v, j) => max[j] - v) };
}

function checkSolid({ positions, indices }: ScanMesh) {
  const count = positions.length / 3;
  expect(count).toBeLessThanOrEqual(200_000);
  expect(indices.length / 3).toBeLessThanOrEqual(400_000);
  expect(2 * positions.byteLength + indices.byteLength).toBeLessThan(12 * 1024 ** 2);
  expect(positions.every(Number.isFinite)).toBe(true);
  expect(indices.every(i => i < count)).toBe(true);
  // Every edge must be shared exactly twice and in opposite directions.
  const edges = new Map<number, number>();
  function visit(a: number, b: number) {
    const key = Math.min(a, b) * count + Math.max(a, b);
    const direction = a < b ? 1 : -1;
    const previous = edges.get(key);
    if (previous !== undefined && previous !== -direction) throw new Error("Non-manifold edge or inconsistent winding");
    edges.set(key, previous === undefined ? direction : 0);
  }
  let volume = 0, minArea = Infinity;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    visit(a, b);
    visit(b, c);
    visit(c, a);
    const i = a * 3, j = b * 3, k = c * 3;
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const ux = positions[j] - x, uy = positions[j + 1] - y, uz = positions[j + 2] - z;
    const vx = positions[k] - x, vy = positions[k + 1] - y, vz = positions[k + 2] - z;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    minArea = Math.min(minArea, Math.hypot(nx, ny, nz) / 2);
    volume += (nx * x + ny * y + nz * z) / 6;
  }
  expect(minArea).toBeGreaterThan(0);
  expect(volume).toBeGreaterThan(0);
  expect(edges.size * 2).toBe(indices.length);
  return volume;
}

describe("metric silhouette hull", () => {
  it("reconstructs the arch opening, centers and grounds a closed outward mesh in metres", () => {
    const frames = views(arch);
    // At a finite distance, the farther foot appears slightly higher in
    // each diagonal photo. Intersecting both feet strictly loses the base.
    for (const i of [1, 3, 5, 7]) {
      const { width, mask } = frames[i];
      const bottom = Math.floor(mask.lastIndexOf(1) / width);
      for (let y = bottom - 3; y <= bottom; y++) mask.fill(0, y * width, y * width + width / 2);
    }
    const mesh = reconstruct(frames, 80);
    const { min, max, size } = bounds(mesh);
    expect(min[1]).toBe(0);
    expect(max[1]).toBeCloseTo(0.08, 7);
    expect(min[0] + max[0]).toBeCloseTo(0, 7);
    expect(min[2] + max[2]).toBeCloseTo(0, 7);
    expect(size[0]).toBeCloseTo(0.1, 3);
    expect(size[2]).toBeCloseTo(0.02, 3);
    let halfGap = Infinity, rise = Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = Math.abs(mesh.positions[i]), y = mesh.positions[i + 1];
      if (y < 0.02) halfGap = Math.min(halfGap, x);
      if (x < 0.001) rise = Math.min(rise, y);
    }
    expect(2 * halfGap).toBeCloseTo(0.04, 2);
    expect(rise).toBeCloseTo(0.05, 2);
    const volumeMm3 = checkSolid(mesh) * 1e9;
    expect(volumeMm3).toBeGreaterThan(95_000);
    expect(volumeMm3).toBeLessThan(110_000);
  });

  it("keeps a raised corner on positive X and Z through clockwise views and uniform rescaling", () => {
    const frames = views(y => y < 45 ? [[-40, 40, -25, 25]] : [[8, 28, 4, 20]]);
    const { min, max } = bounds(reconstruct(frames, 160), 0.12);
    expect(min[0]).toBeCloseTo(0.016, 2);
    expect(max[0]).toBeCloseTo(0.056, 2);
    expect(min[2]).toBeCloseTo(0.008, 2);
    expect(max[2]).toBeCloseTo(0.04, 2);
  });

  it("accepts rotational symmetry without requiring eight different outlines", () => {
    const circle = views(y => {
      const x = Math.sqrt(40 ** 2 - (y - 40) ** 2);
      return [[-x, x, 0, 0]];
    })[0];
    const mesh = reconstruct(Array(8).fill(circle), 10);
    expect(bounds(mesh).size[1]).toBeCloseTo(0.01, 7);
    checkSolid(mesh);
  });

  it("keeps a deep comb within the mobile mesh budget without truncating its surface", () => {
    const teeth: Section = Array.from({ length: 8 }, (_, i) => [-40 + i * 10, -35 + i * 10, -25, 25]);
    const frames = views(y => y < 68 ? teeth : [[-40, 40, -25, 25]]);
    const mesh = reconstruct(frames, 2000);
    expect(bounds(mesh).size[1]).toBe(2);
    checkSolid(mesh);
  });
});

describe("capture validation", () => {
  it("catches matched side views five degrees late even when the height and front width match", () => {
    const mesh = reconstruct(views(arch, 2, 5 * Math.PI / 180), 80);
    expect(bounds(mesh).size[2] * 1000).toBeGreaterThan(27);
    expect(() => scanGlb(mesh, 80, 100)).not.toThrow();
    expect(() => scanGlb(mesh, 80, 100, 20)).toThrow(/depth.*Right.*Left/i);
    const retaken = reconstruct(views(arch), 80);
    expect(() => scanGlb(retaken, 80, 100, 20)).not.toThrow();
  });

  const frames = views(arch);
  const first = frames[0];
  const replace = (value: Silhouette) => [value, ...frames.slice(1)];
  it.each([NaN, Infinity, 0, 9.9, 2001])("rejects unmeasurable height %s", height => {
    expect(() => reconstruct(frames, height)).toThrow(/height/);
  });

  it("rejects missing views, malformed arrays, empty masks and clipped objects", () => {
    expect(() => reconstruct(frames.slice(1), 80)).toThrow(/eight/);
    expect(() => reconstruct(Array(8), 80)).toThrow(/photo 1/);
    for (const view of [
      { ...first, width: MAX_EDGE + 1 }, { ...first, height: 1.1 },
      { ...first, mask: first.mask.slice(1) }, { ...first, mask: first.mask.map(() => 2) },
      { ...first, mask: first.mask.map(() => 0) }, { ...first, mask: first.mask.map(() => 1) },
    ]) expect(() => reconstruct(replace(view), 80)).toThrow(/photo 1/);
    expect(() => reconstruct(views(arch, 0.25), 80)).toThrow(/closer/);
  });

  it("rejects zoom changes and opposing outlines that cannot describe the same object", () => {
    expect(() => reconstruct(replace(views(arch, 1.5)[0]), 80)).toThrow(/height changed/);
    const full = views(() => [[-50, 50, -10, 10]]);
    expect(() => reconstruct(replace(full[0]), 80)).toThrow(/45°/);
  });

  it("rejects paired views that agree with each other but not with the reconstructed projections", () => {
    const bad = views(() => [[-50, 50, -10, 10]]);
    bad[1] = bad[2];
    bad[5] = bad[6];
    expect(() => reconstruct(bad, 80)).toThrow(/45°/);
  });

  it("rejects disconnected solids instead of silently picking one", () => {
    const pieces = views(() => [[-40, -15, -20, 20], [15, 40, -20, 20]]);
    expect(() => reconstruct(pieces, 80)).toThrow(/connected object/);
  });
});
