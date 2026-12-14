import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { controllerClient } from "../../../../sdk/instafy";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { isMapConfigPath, readMapVersion } from "../mapVersionHistory";

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { readAt: vi.fn() } } },
}));

const read = vi.mocked(controllerClient.workspace.files.readAt);
const path = "sites/waterfront-3/map.config.json";
const stops = "sites/waterfront-3/data/stops.geojson";
const scope = { projectId: "space", originId: "origin", path };
const rev = "a".repeat(40);
const load = () => readMapVersion(scope, rev, new AbortController().signal);
const feature = (type: string, coordinates: unknown) => ({
  type: "Feature", properties: { id: 3, name: "Belém" }, geometry: { type, coordinates },
});
const collection = (...features: unknown[]) => ({ type: "FeatureCollection", features });
const layer = (data: unknown, id = "stops") => ({ type: "points", id, data });

function serve(config: unknown, extra: Record<string, unknown> = {}, version = rev) {
  const sources: Record<string, unknown> = { [path]: config, ...extra };
  read.mockImplementation(async request => {
    const source = sources[request.path];
    if (!source) return null;
    const text = typeof source === "string" ? source : JSON.stringify(source);
    const bytes = new TextEncoder().encode(text);
    return { ok: true, file: {
      path: request.path, originId: scope.originId, rev: version, blobOid: await gitBlobOid(bytes), size: bytes.length,
      contentText: text, contentBase64: Buffer.from(bytes).toString("base64"), encoding: "base64",
      mimeType: "application/json", isText: true,
    } };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe("saved map data", () => {
  it("pins and coalesces local reads, keeping the exact source for each unique file", async () => {
    const config = "\uFEFF" + JSON.stringify({
      version: 2, title: "Lisbon", attribution: ["City records"], custom: "custom.js",
      layers: [layer("data/stops.geojson"), layer("./data/stops.geojson", "lodging")],
      notes: [{ at: { layer: "stops", id: "3" }, text: "Meet here" }, { at: [0, 0], text: "Origin" }],
    }) + "\r\n";
    const pins = collection(feature("Point", [-9, 38]));
    serve(config, { [stops]: pins });
    const map = await load();
    expect(read.mock.calls.map(([request]) => request)).toEqual([path, stops].map(file => ({
      ...scope, routing: "default", rev, path: file,
    })));
    expect(map.files).toEqual([
      { path, text: config, blobOid: await gitBlobOid(config), rev },
      { path: stops, text: JSON.stringify(pins), blobOid: await gitBlobOid(JSON.stringify(pins)), rev },
    ]);
    expect(map).toMatchObject({
      rev, blobOid: map.files[0].blobOid, title: "Lisbon", attribution: ["City records"], warnings: [],
      notes: [{ at: [-9, 38], text: "Meet here" }, { at: [0, 0], text: "Origin" }],
    });
    expect(map.features[0]).toEqual({ layer: "stops", id: "3", name: "Belém", kind: "point", paths: [[[-9, 38]]] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exposes note-only changes without changing the saved geometry or config", async () => {
    const config = { version: 2, layers: [layer("data/stops.geojson")] };
    const stop = feature("Point", [-9, 38]);
    async function withNote(version: string, note: string) {
      const properties = { ...stop.properties, note, description: "Waterfront tower" };
      serve(config, { [stops]: collection({ ...stop, properties }) }, version);
      return readMapVersion(scope, version, new AbortController().signal);
    }
    const before = await withNote(rev, "Meet at noon");
    const after = await withNote("b".repeat(40), "Meet at one");
    expect(before.blobOid).toBe(after.blobOid);
    expect(before.files[1].blobOid).not.toBe(after.files[1].blobOid);
    expect(before.features[0]).toMatchObject({ note: "Meet at noon", description: "Waterfront tower" });
    expect(after.features[0]).toEqual({ ...before.features[0], note: "Meet at one" });
  });

  it("bounds feature details and shows them only once per multi-geometry", async () => {
    const stop = feature("MultiPoint", [[1, 2], [3, 4]]);
    const properties = { note: "A".repeat(501), description: "A".repeat(501) };
    serve({ version: 2, layers: [layer(collection({ ...stop, properties }))] });
    const map = await load();
    expect(map.features[0].note).toBe("A".repeat(499) + "…");
    expect(map.features[0].description).toBeUndefined();
    expect(map.features[1].note).toBeUndefined();
    expect(map.files[0].text).toContain(properties.note);
  });

  it("reads inline version 1 geometries, including polygon holes and separate multi-geometries", async () => {
    const line = [[1, 2], [3, 4]];
    const rings = [[[0, 0], [4, 0], [4, 4], [0, 0]], [[2, 1], [3, 1], [3, 2], [2, 1]]];
    serve({ version: 1, layers: [layer(collection(
      feature("MultiPoint", line), feature("LineString", line), feature("MultiPolygon", [rings, rings]),
    ))] });
    const map = await load();
    expect(map.features.map(f => f.kind)).toEqual(["point", "point", "line", "area", "area"]);
    expect(map.features[2].paths).toEqual([line]);
    expect(map.features[3].paths).toEqual(rings);
    expect(map.warnings).toEqual([]);
  });

  it("never resolves URLs, sibling paths, traversal, reload stamps or scripts as layers", async () => {
    const bad = ["https://example.invalid/data.json", "data/../secret.json", "/data/x.json", "data/%2e%2e/x.json",
      "data/x.json?token=private", "data/version.json", "data/x.js", "data/..\\x.json", "sites/other/data/x.json"];
    serve({ version: 2, layers: bad.map((data, i) => layer(data, String(i))) });
    const map = await load();
    expect(map.features).toEqual([]);
    expect(map.warnings.length).toBeGreaterThan(0);
    expect(map.warnings.join(" ")).not.toContain("private");
    expect(read).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("flags unsupported layers, ambiguous notes and malformed geometry instead of drawing false locations", async () => {
    const point = feature("Point", [1, 2]);
    serve({ version: 2, layers: [
      layer(collection(point, point, feature("Point", [0, 91]), feature("Point", [-181, 30]),
        feature("Point", ["3", 3]), feature("Polygon", [[[1, 2]]]), feature("GeometryCollection", []))),
      { type: "custom", id: "other", data: "data/stops.geojson" },
    ], notes: [{ at: { layer: "stops", id: 3 }, text: "Which pin?" }] });
    const map = await load();
    expect(map.features).toHaveLength(2);
    expect(map.notes).toEqual([]);
    expect(map.warnings).toHaveLength(3);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("rejects aliases and paths outside a single map folder", async () => {
    expect(isMapConfigPath(path)).toBe(true);
    for (const other of ["map.config.json", "/sites/site/map.config.json", "sites/../map.config.json",
      "sites/site/sub/map.config.json", "sites/site/index.html", "sites/%2e/map.config.json"]) {
      expect(isMapConfigPath(other)).toBe(false);
      await expect(readMapVersion({ ...scope, path: other }, rev, new AbortController().signal)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("does not substitute the live layer when its saved version is unavailable", async () => {
    serve({ version: 2, layers: [layer("data/stops.geojson")] });
    await expect(load()).rejects.toThrow("verify");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops scheduling layer reads after a selection change", async () => {
    serve({ version: 2, layers: [layer("data/stops.geojson")] });
    const controller = new AbortController();
    const pending = readMapVersion(scope, rev, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("bounds the layer, feature, vertex and note counts", async () => {
    for (const config of [
      { layers: Array(25).fill(layer("data/stops.geojson")) },
      { layers: [layer(collection(...Array(1001).fill(feature("Point", [0, 0]))))] },
      { layers: [layer(collection(feature("LineString", Array(25001).fill([0, 0]))))] },
      { layers: [], notes: Array(101).fill({}) },
    ]) {
      serve({ version: 2, ...config });
      await expect(load()).rejects.toThrow("too much data");
    }
  });
});
