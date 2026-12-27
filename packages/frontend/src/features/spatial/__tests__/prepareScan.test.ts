import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createFrontendFeatureComposition as compose } from "../../frontendFeatureModule";
import { PUBLIC_CORE_FRONTEND_FEATURE_MODULE as core } from "../../publicCoreFrontendFeatureModule";
import { APPLICATION_FRONTEND_FEATURE_MODULES as defaults } from "../../publicFrontendFeatureManifest";
import { SPATIAL_SCAN_MODULE } from "../spatialFeatureModule";
import { prepareScan } from "../prepareScan";

function sample() {
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  [1.2, -4.2, 0.2, 1.52, 0.033, 0.007].forEach((value, i) => view.setFloat32(i * 4, value, true));
  bytes.set([34, 98, 27, 17, 200, 104, 161, 75], 24);
  return bytes;
}

describe("optional local scan preparation", () => {
  it("supports builds with no file preparation and requires a single owner per extension", () => {
    expect(compose([core]).filePreparations).toEqual([]);
    expect(compose(defaults).filePreparations).toEqual(SPATIAL_SCAN_MODULE.filePreparations);
    expect(() => compose([...defaults, { ...SPATIAL_SCAN_MODULE, id: "fixture.other" }])).toThrow(/Duplicate.*splat/);
  });

  it("packs a known point as SPZ v3, retaining axes, appearance and rotation", async () => {
    const source = new File([sample()], "My room.SPLAT");
    const file = await prepareScan(source, vi.fn());
    expect(file.name).toBe("My room.spz");
    const point = gunzipSync(new Uint8Array(await file.arrayBuffer()));
    expect(point.toString("ascii", 0, 4)).toBe("NGSP");
    expect(point.readUInt32LE(4)).toBe(3);
    expect(point.readUInt32LE(8)).toBe(1);
    expect([...point.slice(12, 16)]).toEqual([0, 12, 0, 0]);
    expect([16, 19, 22].map(i => point.readIntLE(i, 3))).toEqual([4915, -17203, 819]);
    // Cross-checked with Spark's SPLAT to SPZ v3 encoder.
    expect([...point.slice(25, 32)]).toEqual([17, 78, 112, 74, 167, 105, 81]);
    expect(point.readUInt32LE(32)).toBe(0xeb03cf86);
    expect(point.length).toBe(36);
    expect(new Uint8Array(await source.arrayBuffer())).toEqual(sample());
  });

  it("reduces a scan without dropping the important point at the end of the file", async () => {
    const point = sample();
    const chunk = new Uint8Array(32 * 10_000);
    for (let i = 0; i < chunk.byteLength; i += 32) chunk.set(point, i);
    const block = new Blob([chunk]);
    point[27] = 255;
    const source = new File([...Array<Blob>(100).fill(block), point], "room.splat");
    const progress: number[] = [];
    const file = await prepareScan(source, value => progress.push(value));
    expect(file.size).toBeLessThan(20 * 1024 * 1024);
    expect(progress.length).toBeGreaterThan(30);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    const spz = gunzipSync(new Uint8Array(await file.arrayBuffer()));
    expect(spz.readUInt32LE(8)).toBe(1_000_000);
    expect(spz.byteLength).toBe(20_000_016);
    expect(spz[16 + 10_000_000 - 1]).toBe(255);
  }, 15_000);

  it("explains missing compression support before reading any records", async () => {
    const source = new File([sample()], "room.splat");
    const read = vi.spyOn(source, "slice");
    vi.stubGlobal("CompressionStream", undefined);
    try {
      await expect(prepareScan(source, vi.fn())).rejects.toThrow(/browser.*SPZ export/);
      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects oversized or incomplete records before reading", async () => {
    for (const size of [0, 31, 64 * 1024 * 1024 + 32]) {
      const slice = vi.fn();
      await expect(prepareScan({ size, slice } as unknown as File, vi.fn())).rejects.toThrow(/classic/);
      expect(slice).not.toHaveBeenCalled();
    }
  });

  it("rejects invalid records and unrepresentable positions instead of wrapping them", async () => {
    for (const [offset, value] of [[0, NaN], [4, -2049], [8, 2048], [12, 0], [16, -1], [20, Infinity]]) {
      const point = sample();
      new DataView(point.buffer).setFloat32(offset, value, true);
      await expect(prepareScan(new File([point], "room.splat"), vi.fn())).rejects.toThrow(/Invalid|rescaled/);
    }
    const point = sample();
    point.fill(128, 28);
    await expect(prepareScan(new File([point], "room.splat"), vi.fn())).rejects.toThrow(/rotation/);
    await expect(prepareScan(new File([sample().fill(0, 27, 28)], "room.splat"), vi.fn())).rejects.toThrow(/transparent/);
  });
});
