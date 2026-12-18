// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileVersion } from "../../../screens/studio/components/fileVersionHistory";
import { mapChangeReview } from "../mapChangeReview";
import Comparison from "../MapChangeComparison";

vi.mock("../../../screens/studio/components/fileVersionHistory", () => ({ readFileVersion: vi.fn() }));
const read = vi.mocked(readFileVersion);
const config = "sites/walk/map.config.json";
const layer = "sites/walk/data/stops.geojson";
const scope = { projectId: "space", originId: "origin", base: "a".repeat(40), head: "b".repeat(40) };
const changed = (path: string) => ({ path, changeType: "changed" as const });
const pin = (id: string, coordinates: number[][], note = "") => ({
  type: "Feature", properties: { id, name: id, note }, geometry: { type: "MultiPoint", coordinates },
});

describe("map change review", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    root = createRoot(host);
    read.mockImplementation(async ({ path }, rev) => {
      const before = rev === scope.base;
      const data = path === config ? {
        version: 2, title: "Harbor walk", attribution: ["City records"], layers: [
          { type: "points", id: "stops", data: "data/stops.geojson" },
          { type: "points", id: "remote", data: "https://example.invalid/data.json" },
        ],
      } : {
        type: "FeatureCollection", features: [
          pin("Pier", [[0, 0]]),
          pin("Market", [[1, 1], [before ? 2 : 3, 2]]),
          pin("Square", [[2, 1]], before ? "Noon" : "Evening"),
          pin(before ? "Park" : "Tower", [[2, 3]]),
        ],
      };
      return { text: JSON.stringify(data), rev, blobOid: "c".repeat(40) };
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function render(path: string) {
    const group = mapChangeReview.resolve([changed(path)])!;
    await act(async () => root.render(<Comparison {...scope} group={group} beforePath={path} />));
    // The pinned reader loads first. Only the resulting pair mounts the lazy preview.
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
  }

  it("recognizes one plugin map and groups only local layer candidates without reads", () => {
    const files = [layer, config, "sites/walk/data/version.json", "sites/walk/index.html", "notes.md"];
    expect(mapChangeReview.resolve(files.map(changed))).toEqual({
      label: "Map", primaryPath: config, paths: [layer, config],
    });
    expect(mapChangeReview.resolve([changed(layer)])?.label).toBe("Map data");
    expect(mapChangeReview.resolve([changed(config), changed("sites/else/map.config.json")])).toBeNull();
    expect(mapChangeReview.resolve([{ path: config, changeType: "created" }])).toBeNull();
    expect(mapChangeReview.resolve([{ path: layer, changeType: "deleted" }])).toBeNull();
    expect(mapChangeReview.resolve(["map.config.json", "sites/walk/data/../stops.json",
      "sites/walk/data/version.json", "sites/walk/data/custom.js"].map(changed))).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([config, layer])("compares %s at the exact pair and keeps layer warnings and credits", async path => {
    await render(path);
    expect(read).toHaveBeenCalledTimes(4);
    for (const rev of [scope.base, scope.head]) {
      for (const file of [config, layer]) {
        expect(read).toHaveBeenCalledWith(expect.objectContaining({
          path: file, projectId: scope.projectId, originId: scope.originId,
        }), rev);
      }
    }
    expect(host.textContent).toContain("1 added");
    expect(host.textContent).toContain("1 removed");
    expect(host.textContent).toContain("2 changed");
    for (const [label, marker, note] of [["Before", "− Park", "Noon"], ["After", "+ Tower", "Evening"]]) {
      const details = host.querySelector(`ul[aria-label="${label} map details"]`);
      expect(details?.textContent).toContain(marker);
      expect(details?.textContent).toContain("Δ Market");
      expect(details?.textContent).toContain("Δ Square");
      expect(details?.textContent).toContain(note);
      expect(details?.textContent).not.toContain("Δ Pier");
      const figure = details?.closest("figure");
      expect(figure?.textContent).toContain("City records");
      expect(figure?.querySelector('[role="status"]')?.textContent).toContain("Only embedded layers");
    }
  });

  it("withholds the map if a file in its data folder is unused", async () => {
    await render("sites/walk/data/spare.geojson");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Both saved maps");
    expect(host.querySelector("figure")).toBeNull();
    expect(read.mock.calls.some(([{ path }]) => path.endsWith("spare.geojson"))).toBe(false);
  });

  it("requires the changed layer in the earlier version too", async () => {
    read.mockResolvedValueOnce({
      rev: scope.base, blobOid: "d".repeat(40), text: JSON.stringify({ version: 2, layers: [] }),
    });
    await render(layer);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Both saved maps");
    expect(host.querySelector("figure")).toBeNull();
  });

  it("counts coincident anonymous pins independently when one disappears", async () => {
    read.mockImplementation(async (_, rev) => {
      const features = Array(rev === scope.base ? 2 : 1).fill(pin("", [[0, 0]]));
      const data = { type: "FeatureCollection", features };
      const text = JSON.stringify({ version: 2, layers: [{ type: "points", id: "stops", data }] });
      return { text, rev, blobOid: "c".repeat(40) };
    });
    await render(config);
    expect(host.textContent).toContain("1 removed");
    expect(host.textContent).toContain("0 changed");
  });
});
