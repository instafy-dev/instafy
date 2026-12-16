import { BufferAttribute, BufferGeometry } from "three";
import { expect, it } from "vitest";
import { editedGlb, initialEdit, parseGlb } from "../../glb";
import { disposeModel, exportUsdz, loadScene, type ModelScene } from "../../modelScene";
import { packScan, scanGlb } from "../model";
import { groupScanSurfaces } from "../surfaceModel";
import { contour } from "../../../features/silhouette/hullSurface";
import { scanSurfaces } from "../surfaces";

const cube = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1,
  -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
]);
const normals = cube.map(value => value / Math.sqrt(3));
const faces = new Uint32Array([
  4, 5, 6, 4, 6, 7, 0, 3, 2, 0, 2, 1,
  1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3,
  3, 7, 6, 3, 6, 2, 0, 1, 5, 0, 5, 4,
]);

function triangles(indices: Uint32Array) {
  const result = [];
  for (let i = 0; i < indices.length; i += 3) result.push(indices.subarray(i, i + 3).join(","));
  return result.sort();
}

function isConnected(indices: Uint32Array) {
  const owners = new Map<string, number>();
  const links = Array.from({ length: indices.length / 3 }, () => new Set<number>());
  for (let face = 0; face < links.length; face++) {
    for (let corner = 0; corner < 3; corner++) {
      const a = indices[face * 3 + corner], b = indices[face * 3 + (corner + 1) % 3];
      const key = [a, b].sort().join(",");
      const other = owners.get(key);
      if (other !== undefined) {
        links[other].add(face);
        links[face].add(other);
      }
      owners.set(key, face);
    }
  }
  const seen = new Set([0]);
  for (const face of seen) for (const next of links[face]) seen.add(next);
  return seen.size === links.length;
}

it("labels surfaces in the scan's Y-up frame with +Z facing the front camera", () => {
  const result = scanSurfaces(cube, normals, faces)!;
  expect(result).toHaveLength(6);
  ["Front", "Back", "Right", "Left", "Top", "Bottom"].forEach((side, i) => {
    const region = result.find(group => group.name === side + " surface");
    expect(region?.indices).toEqual(faces.slice(6 * i, 6 * (i + 1)));
  });
});

function arch(closedBase = false) {
  const field = new Uint8Array(14 * 14 * 6);
  for (let z = 1; z <= 4; z++) {
    for (let y = 1; y <= 12; y++) {
      for (let x = 1; x <= 12; x++) {
        if (y >= 10 || x <= 3 || x >= 11 || (closedBase && y <= 4)) field[x + 14 * (y + 14 * z)] = 64;
      }
    }
  }
  const { positions, indices } = contour(field, 14, 14, 6, 0.08)!;
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  return { positions, indices, smooth: new Float32Array(geometry.getAttribute("normal").array) };
}

it("keeps the inside and outside of a reconstructed arch independently selectable", () => {
  const { positions, indices, smooth } = arch();
  const original = triangles(indices);
  const groups = scanSurfaces(positions, smooth, indices)!;
  const names = groups.map(group => group.name);
  expect(names).toContain("Front surface");
  expect(names.filter(name => name.startsWith("Left surface"))).toHaveLength(2);
  expect(new Set(names).size).toBe(names.length);
  expect(groups.every(group => isConnected(group.indices))).toBe(true);
  expect(groups.flatMap(group => triangles(group.indices)).sort()).toEqual(original);
  expect(triangles(indices)).toEqual(original);
  expect(scanSurfaces(positions, smooth, indices)).toEqual(groups);
});

it("declines a second closed shell even when each shell is independently selectable", () => {
  const { positions, indices, smooth } = arch(true);
  expect(scanSurfaces(positions, smooth, indices)).not.toBeNull();
  const separateCube = cube.map(value => value + 3);
  expect(scanSurfaces(
    new Float32Array([...positions, ...separateCube]),
    new Float32Array([...smooth, ...normals]),
    new Uint32Array([...indices, ...faces.map(i => i + positions.length / 3)]),
  )).toBeNull();
});

it("uses area instead of triangle count and assigns tiny strips without losing faces", () => {
  const thin = cube.map((value, i) => i % 3 === 0 ? value / 1000 : value);
  const groups = scanSurfaces(thin, normals, faces)!;
  expect(groups.map(group => group.name).sort()).toEqual(["Left surface", "Right surface"]);
  expect(groups.every(group => isConnected(group.indices))).toBe(true);
  expect(groups.flatMap(group => triangles(group.indices)).sort()).toEqual(triangles(faces));
});

it("falls back to the original object for ambiguous, invalid or excessively large inputs", () => {
  expect(scanSurfaces(cube, new Float32Array(normals.length).fill(1), faces)).toBeNull();
  expect(scanSurfaces(cube, new Float32Array(normals.length), faces)).toBeNull();
  expect(scanSurfaces(cube, normals, faces.slice(0, -3))).toBeNull();
  expect(scanSurfaces(cube, normals, Uint32Array.of(...faces, ...faces.slice(0, 3)))).toBeNull();
  expect(scanSurfaces(cube, normals, faces.with(1, 99))).toBeNull();
  expect(scanSurfaces(cube, normals, faces.with(1, 6).with(2, 5))).toBeNull();
  expect(scanSurfaces(cube.with(0, NaN), normals, faces)).toBeNull();
  expect(scanSurfaces(cube, normals, new Uint32Array(400_001 * 3))).toBeNull();
});

// Compare oriented triangles, including the vertex normals at every seam.
// Ordering and vertex indices can change when a scan gains surface nodes.
function facets({ parts }: ModelScene) {
  const result = [];
  for (const { geometry } of parts.byMesh.keys()) {
    const { position, normal } = geometry.attributes;
    const indices = geometry.index!.array;
    expect(new Set(indices).size).toBe(position.count);
    expect(normal.count).toBe(position.count);
    for (let i = 0; i < indices.length; i += 3) {
      const corners = [];
      for (let j = i; j < i + 3; j++) {
        const index = indices[j];
        for (const attribute of [position, normal]) {
          corners.push(attribute.getX(index), attribute.getY(index), attribute.getZ(index));
        }
      }
      result.push(corners.join(","));
    }
  }
  return result.sort();
}

it.each(["photos", "native"])("preserves the %s scan through selection, calibration and export", async source => {
  const input = scanGlb(arch(), 80);
  const { doc, binary } = parseGlb(input);
  if (source === "native") doc.nodes[0].extras = { objectCapture: true };
  const bytes = packScan(doc, [binary.subarray(8)]);
  const backup = bytes.slice();
  const grouped = groupScanSurfaces(bytes);
  expect(bytes).toEqual(backup);
  expect(groupScanSurfaces(grouped)).toBe(grouped);
  const before = await loadScene(bytes);
  const after = await loadScene(editedGlb(grouped, { ...initialEdit, percent: 125, note: "Keep me" }));
  try {
    expect(after.fromObjectCapture).toBe(source === "native");
    expect(after.fromPhotos).toBe(source === "photos");
    expect(after.notes).toEqual(["Keep me"]);
    expect(after.heightMm).toBeCloseTo(100);
    const nodes = parseGlb(grouped).doc.nodes;
    expect(nodes[0].mesh).toBeUndefined();
    expect(after.parts.choices.length).toBeGreaterThan(1);
    for (const part of after.parts.choices) {
      expect(nodes[part.nodeIndex].name).toBe(part.label);
      expect(nodes[part.nodeIndex].mesh).toBeDefined();
    }
    expect(facets(after)).toEqual(facets(before));
    const usdz = await exportUsdz(after, initialEdit);
    expect([...usdz.slice(0, 4)]).toEqual([80, 75, 3, 4]);
  } finally {
    disposeModel(before.model);
    disposeModel(after.model);
  }
});

it("leaves an unrecognized layout or oversized partition on its original bytes", () => {
  const input = scanGlb(arch(), 80);
  const { doc, binary } = parseGlb(input);
  doc.accessors[0].normalized = true;
  const unfamiliar = packScan(doc, [binary.subarray(8)]);
  expect(groupScanSurfaces(unfamiliar)).toBe(unfamiliar);
  expect(packScan(doc, [new Uint8Array(12 * 1024 * 1024)], input)).toBe(input);
});
