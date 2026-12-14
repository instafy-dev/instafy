// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import MapVersionPreview from "../MapVersionPreview";
import type { FileVersionMap, MapCoordinate, MapFeature } from "../mapVersionHistory";

const point = (at: MapCoordinate, name = "Lighthouse"): MapFeature =>
  ({ id: name, name, layer: "Walk", kind: "point", paths: [[at]] });

function version(patch: Partial<FileVersionMap>): FileVersionMap {
  return {
    rev: "a".repeat(40), blobOid: "b".repeat(40), title: "Harbor walk", attribution: ["Survey team"],
    features: [], notes: [], warnings: [], files: [], ...patch,
  };
}

function render(map: FileVersionMap, opposite: FileVersionMap | null = null) {
  const html = renderToStaticMarkup(<MapVersionPreview version={map} opposite={opposite} label="Earlier version" />);
  return new DOMParser().parseFromString(html, "text/html").body;
}

afterEach(() => vi.unstubAllGlobals());

describe("Map version preview", () => {
  it("uses the same bounds and aspect for both sides, including a moved stop across the date line", () => {
    const earlier = version({ features: [point([179, 2]), point([180, 1], "Quay")] });
    const later = version({ features: [point([-179, 0]), point([180, 1], "Quay")] });
    const left = render(earlier, later);
    const right = render(later, earlier);
    expect(left.querySelector("svg")?.getAttribute("viewBox")).toEqual(right.querySelector("svg")?.getAttribute("viewBox"));
    const xy = (root: HTMLElement) => Array.from(root.querySelectorAll("circle"), circle =>
      [Number(circle.getAttribute("cx")), Number(circle.getAttribute("cy"))]);
    const [first, quay] = xy(left);
    const [last, otherQuay] = xy(right);
    expect(quay).toEqual(otherQuay);
    expect(first[0]).toBeLessThan(quay[0]);
    expect(first[1]).toBeLessThan(quay[1]);
    expect(last[0]).toBeGreaterThan(quay[0]);
    expect(last[1]).toBeGreaterThan(quay[1]);
    expect(last[0] - first[0]).toBeCloseTo(last[1] - first[1]);
  });

  it("preserves polygon holes, paths, notes, attribution, labels and warnings as readable text", () => {
    const pane = render(version({
      features: [
        { ...point([0, 0], "Park"), kind: "area", paths: [
          [[0, 0], [3, 0], [3, 3], [0, 0]], [[1, 1], [2, 1], [2, 2], [1, 1]],
        ] },
        { ...point([0, 0], "Route"), kind: "line", paths: [[[0, 0], [2, 3]]] },
        point([0, 0]),
      ],
      notes: [{ at: [3, 3], text: "Meet here" }], warnings: ["Some stops have no coordinates."],
    }));
    expect(pane.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toContain("Earlier version · Harbor walk");
    expect(pane.querySelector('path[fill-rule="evenodd"]')?.getAttribute("d")).toMatch(/^M.*ZM.*Z$/);
    expect(pane.querySelector('path[fill="none"]')?.getAttribute("d")).toMatch(/^M.*L/);
    expect(pane.querySelectorAll("li")).toHaveLength(4);
    expect(pane.querySelector('ul[aria-label="Earlier version map details"]')?.textContent).toContain("Meet here");
    expect(pane.querySelector("figcaption")?.textContent).toContain("Survey team");
    expect(pane.querySelector('[role="status"]')?.textContent).toContain("Some stops");
    expect(pane.innerHTML).not.toMatch(/NaN|Infinity/);
  });

  it("shows note-only edits beside the same stop without interpreting feature HTML", () => {
    const pin = { ...point([1, 2]), description: "<img src='tiles'>" };
    const earlier = version({ features: [{ ...pin, note: "Meet at noon" }] });
    const later = version({ features: [{ ...pin, note: "Meet at one" }] });
    const left = render(earlier, later);
    const right = render(later, earlier);
    expect(left.querySelector("svg")?.outerHTML).toEqual(right.querySelector("svg")?.outerHTML);
    expect(left.querySelector("li")?.textContent).toContain("Meet at noon");
    expect(right.querySelector("li")?.textContent).toContain("Meet at one");
    expect(right.querySelector("li")?.textContent).toContain(pin.description);
    expect(right.querySelector("img")).toBeNull();
  });

  it("displays saved strings as text and never loads resources from the site", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const name = '<image href="https://example.invalid/map" />';
    const pane = render(version({ features: [point([0, 0], name)], title: "<script>preview()</script>",
      attribution: ['<img src="tiles">'], notes: [{ at: [0, 0], text: "<style>*{display:none}</style>" }] }));
    expect(pane.querySelector("image,img,script,style,iframe,a,foreignObject")).toBeNull();
    expect(pane.querySelector("li")?.textContent).toContain(name);
    expect(pane.textContent).toContain("<script>preview()</script>");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("limits overlay labels and retains the complete accessible list for coincident markers", () => {
    const pane = render(version({ features: Array.from({ length: 60 }, (_, i) => point([1, 2], "Stop " + i)) }));
    expect(pane.querySelectorAll("svg text").length).toBeLessThanOrEqual(13);
    expect(pane.querySelectorAll("li")).toHaveLength(60);
    expect(pane.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(render(version({})).textContent).toContain("No saved geometry");
  });
});
