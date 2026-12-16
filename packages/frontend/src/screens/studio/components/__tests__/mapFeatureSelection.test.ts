import { beforeEach, describe, expect, it, vi } from "vitest";
import { controllerClient } from "../../../../sdk/instafy";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { parseMapFeatureProof, verifyMapFeature, type MapFeatureProof } from "../mapFeatureSelection";

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { listAt: vi.fn(), readAt: vi.fn() } } },
}));

const list = vi.mocked(controllerClient.workspace.files.listAt);
const read = vi.mocked(controllerClient.workspace.files.readAt);
const scope = { projectId: "space", originId: "saved", path: "sites/port/map.config.json", kind: "map" as const };
const origin = { projectId: scope.projectId, originId: scope.originId, routing: "default" };
const rev = "a".repeat(40);
const layerPath = "sites/port/data/stops.geojson";
const feature = (id: unknown, name: unknown = "Café do Porto") => ({
  type: "Feature", geometry: { type: "Point", coordinates: [-8.615, 41.148] }, properties: { id, name, note: "private" },
});
const collection = (...features: unknown[]) => ({ type: "FeatureCollection", features });
const stops = { type: "points", id: "stops", data: "./data/stops.geojson" };
const config = { version: 2, layers: [stops, { ...stops, id: "cafes", data: "data/cafes.json" }] };
const proof = { layerId: "stops", featureId: "7", configBlobOid: "b".repeat(40), layerBlobOid: "c".repeat(40) };
const verify = (claim: MapFeatureProof, signal = new AbortController().signal) => verifyMapFeature(scope, claim, signal);

async function saved(path: string, value: unknown, revision: string) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const bytes = new TextEncoder().encode(text);
  return {
    path, rev: revision, originId: scope.originId, blobOid: (await gitBlobOid(bytes))!, size: bytes.length,
    encoding: "base64", contentBase64: Buffer.from(bytes).toString("base64"), contentText: text,
    mimeType: "application/json", isText: true,
  };
}

async function serve(map: unknown = config, layer: unknown = collection(feature(7)), revision = rev, other = "Pier") {
  const file = await saved(scope.path, map, revision);
  const data = await saved(layerPath, layer, revision);
  const neighbor = await saved("sites/port/data/cafes.json", collection(feature(7, other)), revision);
  const listing = {
    ok: true as const, originId: scope.originId, originMode: "hosted", rev: revision,
    entries: [{ path: scope.path, name: "map.config.json", kind: "file" as const, blobOid: file.blobOid }],
  };
  list.mockResolvedValue(listing);
  read.mockImplementation(async ({ path }) => {
    const current = [file, data, neighbor].find(item => item.path === path);
    return current ? { ok: true, file: current } : null;
  });
  return { listing, claim: { ...proof, configBlobOid: file.blobOid, layerBlobOid: data.blobOid } };
}

beforeEach(() => vi.resetAllMocks());

describe("the map's feature proof", () => {
  it("accepts only two bounded identifiers and two full Git blob IDs", () => {
    expect(parseMapFeatureProof(proof)).toStrictEqual(proof);
    expect(parseMapFeatureProof({ ...proof, layerId: "a_1.b-c", featureId: "x".repeat(96) })).not.toBeNull();
    for (const value of [
      null, [], {}, { ...proof, label: "site text" }, { ...proof, path: layerPath }, { ...proof, coordinates: [0, 0] },
      { ...proof, layerId: "" }, { ...proof, layerId: ".hidden" }, { ...proof, featureId: "7/8" },
      { ...proof, featureId: 7 }, { ...proof, featureId: "x".repeat(97) }, { ...proof, configBlobOid: rev.slice(1) },
      { ...proof, layerBlobOid: rev.toUpperCase() },
    ]) expect(parseMapFeatureProof(value)).toBeNull();
  });
});

describe("verifying the saved feature", () => {
  it("reads only the selected layer at a fresh pinned revision and keeps labels and coordinates off the wire", async () => {
    const { claim } = await serve();
    const details = await verify(claim);
    expect(list).toHaveBeenCalledExactlyOnceWith({ ...origin, path: scope.path, syncMode: "blocking" });
    expect(read.mock.calls.map(([request]) => request)).toEqual([scope.path, layerPath].map(path => ({ ...origin, path, rev })));
    expect(details).toStrictEqual({
      selection: { state: "verified", ...claim, revision: rev, mapConfigPath: scope.path },
      label: "Café do Porto", layerPath,
    });
  });

  it("checks a receipt ahead of the listing before keeping the same place ID", async () => {
    const { claim } = await serve();
    const receipt = "d".repeat(40);
    const replacement = await saved(layerPath, collection(feature(7, "Replacement")), receipt);
    const configAtSave = await saved(scope.path, config, receipt);
    read.mockResolvedValueOnce({ ok: true, file: configAtSave })
      .mockResolvedValueOnce({ ok: true, file: await saved(scope.path, config, rev) })
      .mockResolvedValueOnce({ ok: true, file: replacement });
    await expect(verifyMapFeature(scope, claim, new AbortController().signal, receipt)).rejects.toThrow();
    expect(read).toHaveBeenLastCalledWith({ ...origin, path: layerPath, rev: receipt });
  });

  it("keeps the selection if both revisions have the same config and selected layer", async () => {
    const { claim } = await serve();
    const receipt = "e".repeat(40);
    const files = await Promise.all([rev, receipt].flatMap(revision => [
      saved(scope.path, config, revision), saved(layerPath, collection(feature(7)), revision),
    ]));
    read.mockImplementation(async request => {
      const file = files.find(item => request.path === item.path && request.rev === item.rev);
      return file ? { ok: true, file } : null;
    });
    const details = await verifyMapFeature(scope, claim, new AbortController().signal, receipt);
    expect(details.selection).toMatchObject({ state: "verified", revision: rev });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("handles embedded data, including a BOM, using only the verified configuration", async () => {
    const map = { version: 1, layers: [{ ...stops, data: collection(feature("7", "South pier")) }] };
    const { claim } = await serve("\uFEFF" + JSON.stringify(map));
    const inline = { ...claim, layerBlobOid: claim.configBlobOid };
    await expect(verify(inline)).resolves.toStrictEqual({
      selection: { state: "verified", ...inline, revision: rev, mapConfigPath: scope.path },
      label: "South pier", layerPath: scope.path,
    });
    expect(read).toHaveBeenCalledTimes(1);
    await expect(verify(claim)).rejects.toThrow();
  });

  it("allows unrelated edits to advance HEAD but rejects a changed layer or configuration", async () => {
    const { claim } = await serve();
    const newer = "d".repeat(40);
    await serve(config, undefined, newer, "Other layer's new name");
    await expect(verify(claim)).resolves.toMatchObject({ selection: { revision: newer }, label: "Café do Porto" });
    await serve(config, collection(feature(7, "New name")), newer);
    await expect(verify(claim)).rejects.toThrow();
    await serve({ ...config, title: "Changed map" }, undefined, newer);
    await expect(verify(claim)).rejects.toThrow();
  });

  it("rejects ambiguous layers, invalid configs and data paths outside the map before a layer read", async () => {
    for (const map of [
      "{", { ...config, version: 3 }, { ...config, layers: [] }, { ...config, layers: [stops, stops] },
      { ...config, layers: [stops, ...Array.from({ length: 24 }, (_, i) => ({ id: String(i) }))] },
      ...["https://example.test/map.json", "data/version.json", "data/../elsewhere.json", "data/id_rsa/pins.json"]
        .map(data => ({ ...config, layers: [{ ...stops, data }] })),
    ]) {
      const { claim } = await serve(map);
      await expect(verify(claim)).rejects.toThrow();
    }
    expect(read.mock.calls.every(([request]) => request.path === scope.path)).toBe(true);
  });

  it("requires a unique, saved properties.id in the chosen layer, counting numeric and string IDs together", async () => {
    for (const data of [
      "{", { type: "Layer", features: [feature(7)] }, collection(), collection(feature(7), feature("7")),
      collection({ ...feature(undefined), id: "7" }), collection({ ...feature(7), type: "Other" }),
      collection(feature(8)), collection(feature(7.5)), collection(feature(["7"])),
    ]) {
      const { claim } = await serve(config, data);
      await expect(verify(claim)).rejects.toThrow();
    }
    const { claim } = await serve(config, collection(feature(2 ** 53)));
    await expect(verify({ ...claim, featureId: String(2 ** 53) })).rejects.toThrow();
  });

  it("falls back to the saved ID for unsuitable names", async () => {
    for (const name of ["https://private.example", "-8.613, 41.15", "p-aaaaaaaaaaaaaaaaaaaa--example", null]) {
      const { claim } = await serve(config, collection(feature(7, name)));
      await expect(verify(claim)).resolves.toMatchObject({ label: "7" });
    }
  });

  it("requires the exact config on the authorized origin", async () => {
    const { claim, listing } = await serve();
    const [entry] = listing.entries;
    for (const changed of [
      { originId: "other" }, { rev: null }, { entries: [entry, entry] },
      { entries: [{ ...entry, path: "sites/another/map.config.json" }] }, { entries: [{ ...entry, kind: "directory" as const }] },
    ]) {
      list.mockResolvedValueOnce({ ...listing, ...changed });
      await expect(verify(claim)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("does no work after cancellation, including when a listing returns late", async () => {
    const { claim, listing } = await serve();
    const canceled = new AbortController();
    canceled.abort();
    await expect(verify(claim, canceled.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(list).not.toHaveBeenCalled();
    const waiting = new AbortController();
    list.mockImplementationOnce(async () => { waiting.abort(); return listing; });
    await expect(verify(claim, waiting.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(read).not.toHaveBeenCalled();
  });
});
