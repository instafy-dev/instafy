import { Vector3 } from "three";
import { USDLoader } from "three/addons/loaders/USDLoader.js";
import { unzipSync } from "three/addons/libs/fflate.module.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { triangle } from "../../../ar/__tests__/triangle";
import { parseGlb } from "../../../ar/glb";
import { MAX_MODEL_BYTES } from "../../../ar/modelFile";
import * as scenes from "../../../ar/modelScene";
import { placementAsset } from "../placementAsset";

// A 50 mm tetrahedron becomes 100 × 80 × 20 mm under two nonuniform scales.
// An extra unreferenced vertex must not contribute to any measurement.
function model() {
  const size = 5 * 12 + 12 * 2;
  const source = triangle({
    scenes: [{ nodes: [1] }],
    nodes: [
      { mesh: 0, scale: [4, 0.8, 0.4], extras: { note: "Keep the original annotation" } },
      { children: [0], scale: [0.5, 2, 1], translation: [0.012, 0.019, -0.032] },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: size }],
    bufferViews: [{ buffer: 0, byteLength: 60 }, { buffer: 0, byteOffset: 60, byteLength: 24 }],
    accessors: [
      { bufferView: 0, type: "VEC3", componentType: 5126, count: 5, min: [0, 0, 0], max: [5, 6, 7] },
      { bufferView: 1, type: "SCALAR", componentType: 5123, count: 12 },
    ],
  });
  const start = 28 + new DataView(source.buffer).getUint32(12, true);
  const bytes = new Uint8Array(start + size);
  bytes.set(source.subarray(0, start));
  const header = new DataView(bytes.buffer);
  header.setUint32(8, bytes.length, true);
  header.setUint32(start - 8, size, true);
  new Float32Array(bytes.buffer, start, 15).set([
    0, 0, 0, 0.05, 0, 0, 0, 0.05, 0, 0, 0, 0.05, 5, 6, 7,
  ]);
  new Uint16Array(bytes.buffer, start + 60).set([0,2,1, 0,1,3, 0,3,2, 1,2,3]);
  return bytes;
}

const upright = { scalePermille: 1000, orientation: "upright" } as const;

afterEach(() => { vi.restoreAllMocks(); });

describe("AR placement in physical units", () => {
  for (const format of ["glb", "usdz"] as const) {
    for (const orientation of ["upright", "on-back"] as const) {
      it(`round trips ${format} ${orientation} with one physical scale and indexed bounds`, async () => {
        const disposed = vi.spyOn(scenes, "disposeModel");
        const input = model();
        const original = input.slice();
        const { file, sizeMm } = await placementAsset(input, { scalePermille: 1250, orientation }, format,
          new AbortController().signal);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(input).toEqual(original);
        expect(file.format).toBe(format);
        const expected = orientation === "upright" ? [125, 25, 100] : [125, 100, 25];
        sizeMm.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 4));
        if (format === "glb") {
          const { doc, binary } = parseGlb(file.bytes);
          expect(binary).toEqual(parseGlb(original).binary);
          expect(doc.nodes.slice(0, -1)).toEqual(parseGlb(original).doc.nodes);
        } else {
          const archive = unzipSync(file.bytes);
          const stage = new TextDecoder().decode(archive["model.usda"]);
          expect(stage).toContain("metersPerUnit = 1");
          expect(stage).toContain('upAxis = "Y"');
        }
        // Read the actual export with each format's loader. The negative Z
        // offset distinguishes lying on the back from lying on the front.
        const loaded = format === "glb" ? (await scenes.loadScene(file.bytes)).model
          : new USDLoader().parse(file.bytes.buffer);
        try {
          const box = scenes.modelBounds(loaded);
          const span = box.getSize(new Vector3()).multiplyScalar(1000);
          [span.x, span.z, span.y].forEach((value, i) => expect(value).toBeCloseTo(expected[i], 4));
          expect(box.min.x).toBeCloseTo(0.015, 6);
          expect(box.min.y).toBeCloseTo(orientation === "upright" ? 0.02375 : -0.040, 6);
          expect(box.min.z).toBeCloseTo(orientation === "upright" ? -0.040 : -0.12375, 6);
        } finally {
          scenes.disposeModel(loaded);
        }
      });
    }
  }

  it("isolates a subarray even at 100%, without changing its bytes or adding a node", async () => {
    const source = model();
    const padded = new Uint8Array(source.length + 14).fill(0xff);
    padded.set(source, 7);
    const result = await placementAsset(padded.subarray(7, -7), upright, "glb", new AbortController().signal);
    padded.fill(0);
    expect(result.file.bytes).toEqual(source);
    expect(result.file.bytes.buffer.byteLength).toBe(source.length);
  });

  it("keeps fractional percentages and both endpoint scales", async () => {
    for (const scalePermille of [100, 1234, 3000]) {
      const result = await placementAsset(model(), { ...upright, scalePermille }, "glb", new AbortController().signal);
      expect(result.sizeMm[0]).toBeCloseTo(scalePermille / 10, 4);
    }
  });

  it("rejects out-of-range settings, unsupported geometry and oversize inputs", async () => {
    const { signal } = new AbortController();
    for (const scalePermille of [99, 3001, 100.5, NaN]) {
      await expect(placementAsset(model(), { ...upright, scalePermille }, "glb", signal)).rejects.toThrow();
    }
    await expect(placementAsset(triangle({ images: [{ uri: "remote.png" }] }), upright, "usdz", signal)).rejects.toThrow();
    await expect(placementAsset(new Uint8Array(MAX_MODEL_BYTES + 1), upright, "glb", signal)).rejects.toThrow(/12 MiB/);
  });

  it("refuses a placement that would push an otherwise valid GLB over the bridge limit", async () => {
    const bytes = new Uint8Array(MAX_MODEL_BYTES);
    const header = new DataView(bytes.buffer);
    // Keep the JSON field width stable while calculating the padded BIN size.
    bytes.set(triangle({ buffers: [{ byteLength: bytes.length }] }));
    const start = 28 + header.getUint32(12, true);
    bytes.set(triangle({ buffers: [{ byteLength: bytes.length - start }] }));
    header.setUint32(8, bytes.length, true);
    header.setUint32(start - 8, bytes.length - start, true);
    expect(parseGlb(bytes).binary.length).toBe(bytes.length - start + 8);
    await expect(placementAsset(bytes, { ...upright, scalePermille: 500 }, "glb", new AbortController().signal))
      .rejects.toThrow(/12 MiB/);
  });

  it("honors cancellation before load and disposes a model that finishes after cancellation", async () => {
    const disposed = vi.spyOn(scenes, "disposeModel");
    const controller = new AbortController();
    const pending = placementAsset(model(), upright, "usdz", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(disposed).toHaveBeenCalledTimes(1);
    await expect(placementAsset(new Uint8Array(), upright, "glb", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disposed).toHaveBeenCalledTimes(1);
  });

  it("discards a late USDZ export if cancelled during conversion", async () => {
    const disposed = vi.spyOn(scenes, "disposeModel");
    const controller = new AbortController();
    const convert = scenes.exportUsdz;
    vi.spyOn(scenes, "exportUsdz").mockImplementation(async (scene, edit) => {
      const file = await convert(scene, edit);
      controller.abort();
      return file;
    });
    await expect(placementAsset(model(), upright, "usdz", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});
