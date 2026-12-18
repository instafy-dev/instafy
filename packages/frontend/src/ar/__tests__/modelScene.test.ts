import { describe, expect, it, vi } from "vitest";
import { BufferGeometry, Float32BufferAttribute, Group, Mesh } from "three";
import { editedGlb, initialEdit, parseGlb } from "../glb";
import { MAX_MODEL_BYTES, modelDownloadName, readModel } from "../modelFile";
import { disposeModel, loadScene, modelBounds, exportUsdz } from "../modelScene";
import { triangle } from "./triangle";

describe("3D models", () => {
  it("uses only a safe workspace basename matching the downloaded format", () => {
    expect(modelDownloadName("usdz", "models/Étagère 2.USDZ")).toBe("Étagère 2.USDZ");
    expect(modelDownloadName("usdz")).toBe("model.usdz");
    for (const path of [
      undefined, ".glb", "../plinth.glb", "folder\\name.glb", "models/photo.usdz",
      "model.glb.exe", "wrong\u202e.glb", "a*b.glb", "COM1.glb", "é".repeat(126) + ".glb",
    ]) expect(modelDownloadName("glb", path)).toBe("model.glb");
  });

  it("preserves the mesh and wraps a copy with scale, rotation and note", async () => {
    const bytes = triangle();
    const next = editedGlb(bytes, { percent: 150, yaw: 90, note: "Check height" });
    expect(parseGlb(next).binary).toEqual(parseGlb(bytes).binary);
    expect(editedGlb(bytes, initialEdit)).toBe(bytes);
    const scene = await loadScene(next);
    expect(scene.notes).toEqual(["Check height"]);
    const bounds = modelBounds(scene.model);
    expect(bounds.max.y).toBeCloseTo(1.5);
    expect(bounds.min.z).toBeCloseTo(-3);
    const usdz = await exportUsdz(scene, initialEdit);
    expect(Array.from(usdz.slice(0, 4))).toEqual([80, 75, 3, 4]);
    disposeModel(scene.model);
  });

  it("excludes unreferenced vertices and rejects out-of-range indices", () => {
    const mesh = new BufferGeometry().setAttribute("position",
      new Float32BufferAttribute([0,0,0, 2,0,0, 0,1,0, 200,100,100], 3));
    mesh.setIndex([0,1,2]);
    const model = new Group().add(new Mesh(mesh));
    expect(modelBounds(model).max.toArray()).toEqual([2,1,0]);
    mesh.setIndex([0,1,4]);
    expect(() => modelBounds(model)).toThrow();
    disposeModel(model);
  });

  it("rejects links, cycles, unsupported features and invalid chunks before rendering", () => {
    for (const metadata of [
      { images: [{ uri: "https://example.invalid/texture.png" }] },
      { nodes: [{ children: [0] }] },
      { extensionsUsed: ["EXT_meshopt_compression"] },
      { accessors: [{ count: 4_000_000_000, bufferView: 0 }] },
    ]) expect(() => parseGlb(triangle(metadata))).toThrow();
    expect(() => parseGlb(triangle().slice(0, -4))).toThrow();
  });

  it("caps a streamed workspace response even without a size header", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(MAX_MODEL_BYTES + 1))));
    try {
      await expect(readModel("https://example.invalid/raw", new AbortController().signal)).rejects.toThrow("12 MiB");
      expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        credentials: "omit", referrerPolicy: "no-referrer",
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
