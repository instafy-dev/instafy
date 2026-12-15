import { expect, it } from "vitest";
import { looksUnchanged, turnsToCheck } from "../coverage";
import { extractSilhouette } from "../photoMask";

function shot(span: number, noise: number, zoom = 1, hole = false) {
  const width = 192 * zoom, height = 180 * zoom;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const left = (96 - span / 2 + noise % 3) * zoom;
  for (let y = 30 * zoom; y < 150 * zoom; y++) {
    for (let x = left; x < left + span * zoom; x++) {
      if (hole && x > left + 10 * zoom && x < left + 40 * zoom && y < height / 2) continue;
      data.set([noise, 40, 100, 255], 4 * (y * width + x));
    }
  }
  return extractSilhouette({ data, width, height });
}

it("flags a stationary outline despite exposure, small edge changes, translation and file resolution", () => {
  const views = Array.from({ length: 8 }, (_, i) => shot(80 + 2 * (i % 2), i, i === 4 ? 2 : 1));
  expect(turnsToCheck(views)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(turnsToCheck(views.slice(1))).toEqual([]);
  expect(looksUnchanged(views[0], shot(80, 1, 1, true))).toBe(false);
});

it("allows repeated opposite views of a box and identifies just the missed turn", () => {
  const views = [150, 128, 30, 128, 150, 128, 30, 128].map((span, i) => shot(span, i));
  expect(turnsToCheck(views)).toEqual([]);
  views[1] = shot(150, 4);
  expect(turnsToCheck(views)).toEqual([0]);
});

it("does not mistake one pixel of edge noise on a narrow object for a turn", () => {
  const views = Array.from({ length: 8 }, (_, i) => {
    const width = 240, height = 220;
    const mask = new Uint8Array(width * height);
    for (let y = 30; y < 190; y++) mask.fill(1, y * width + 100, y * width + 141 + i % 2);
    return { width, height, mask };
  });
  expect(turnsToCheck(views)).toHaveLength(8);
});
