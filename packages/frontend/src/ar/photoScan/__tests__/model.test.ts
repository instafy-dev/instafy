import { expect, it } from "vitest";
import { Vector3 } from "three";
import { editedGlb, initialEdit, parseGlb } from "../../glb";
import { disposeModel, exportUsdz, loadScene, modelBounds } from "../../modelScene";
import { scanGlb } from "../model";
import type { ScanMesh } from "../types";

const mesh: ScanMesh = {
  positions: new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 0.08, 0, 0, 0, 0.02]),
  indices: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
};

it("keeps a measured, standalone mesh through an edit, reload and native preview export", async () => {
  const bytes = scanGlb(mesh, 80, 100);
  const { doc, binary } = parseGlb(bytes);
  expect(doc.nodes).toEqual([{ name: "Scanned object", mesh: 0, extras: { silhouetteViews: 8 } }]);
  expect(doc).not.toHaveProperty("images");
  expect(doc).not.toHaveProperty("textures");
  expect(doc).not.toHaveProperty("cameras");
  expect(doc.buffers[0].byteLength).toBe(mesh.positions.byteLength * 2 + mesh.indices.byteLength);
  const resized = editedGlb(bytes, { ...initialEdit, percent: 125, note: "Check fit" });
  expect(parseGlb(resized).binary).toEqual(binary);
  const scene = await loadScene(resized);
  try {
    expect(scene.notes).toEqual(["Check fit"]);
    expect(scene.fromPhotos).toBe(true);
    expect(scene.parts.choices).toEqual([{ label: "Scanned object", nodeIndex: 0 }]);
    const size = modelBounds(scene.model).getSize(new Vector3()).multiplyScalar(1000);
    expect(size.toArray().map(Math.round)).toEqual([125, 100, 25]);
    const archive = await exportUsdz(scene, initialEdit);
    expect([...archive.slice(0, 4)]).toEqual([80, 75, 3, 4]);
  } finally { disposeModel(scene.model); }
});

it("checks independent measurements without stretching the object to fit them", () => {
  expect(scanGlb(mesh, 80, 101)).toEqual(scanGlb(mesh, 80));
  expect(scanGlb(mesh, 80, undefined, 21)).toEqual(scanGlb(mesh, 80));
  expect(scanGlb(mesh, 80, 101, 18)).toEqual(scanGlb(mesh, 80));
  for (const depth of [17.9, 23, 0, -1, NaN, Infinity]) {
    expect(() => scanGlb(mesh, 80, 100, depth)).toThrow(/depth/i);
  }
  expect(() => scanGlb(mesh, 80, 60)).toThrow(/100 mm wide/);
  expect(() => scanGlb(mesh, 80, Number.NaN)).toThrow();
  expect(() => scanGlb(mesh, 90)).toThrow();
  expect(() => scanGlb({ ...mesh, indices: Uint32Array.of(0, 1, 2, 0, 2, 3, 4, 3, 0, 1, 0, 3) }, 80)).toThrow();
});

it("rejects unused vertices that would make a shorter mesh appear to match the measured height", () => {
  const positions = new Float32Array([...mesh.positions, 0, 0.1, 0]);
  expect(() => scanGlb({ ...mesh, positions }, 100)).toThrow(/solid shape/);
});
