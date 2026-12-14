import { describe, expect, it } from "vitest";
import { detectTarget, targetSvg, TARGET_MM } from "../trackingTarget";

const pattern = ["000000", "000110", "001100", "010000", "001110", "000000"];

function frame(width = 320, height = 240) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    // Background divided between shadow and bright light.
    const level = i % width < width / 2 ? 18 : 232;
    data[4*i] = data[4*i+1] = data[4*i+2] = level;
    data[4*i+3] = 255;
  }
  return { width, height, data };
}

type Frame = ReturnType<typeof frame>;
function draw(image: Frame, {
  x = 160, y = 120, size = 60, degrees = 0, dark = 0, white = 255, rows = pattern, stretch = 1,
} = {}) {
  const angle = degrees * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  for (let j = 0; j < image.height; j++) {
    for (let i = 0; i < image.width; i++) {
      const px = i + 0.5 - x, py = j + 0.5 - y;
      const col = Math.floor((c * px + s * py) * 6 / size + 3);
      const row = Math.floor((c * py - s * px) * 6 / (size * stretch) + 3);
      if (row < -1 || col < -1 || row > 6 || col > 6) continue;
      const value = rows[row]?.[col] === "0" ? dark : white;
      const index = 4 * (j * image.width + i);
      image.data[index] = image.data[index+1] = image.data[index+2] = value;
    }
  }
  return image;
}

function blurred({ width, height, data }: Frame) {
  const output = frame(width, height);
  for (let j = 1; j < height - 1; j++) {
    for (let i = 1; i < width - 1; i++) {
      let sum = 0;
      for (let y = -1; y <= 1; y++) {
        for (let x = -1; x <= 1; x++) sum += data[4 * ((j + y)*width + i + x)];
      }
      const p = 4 * (j * width + i);
      const noise = ((i * 3 + j * 7) % 9) - 4;
      output.data[p] = output.data[p+1] = output.data[p+2] = sum / 9 + noise;
    }
  }
  return output;
}

describe("printable tracking target", () => {
  it("defines 10 mm modules with a white margin and the intended asymmetric code", () => {
    expect(TARGET_MM).toBe(60);
    expect(targetSvg).toContain('width="80mm" height="80mm" viewBox="0 0 8 8"');
    expect(targetSvg).toContain('<rect x="1" y="1" width="6" height="6" fill="black"/>');
    const printed = Array.from({ length: 6 }, () => Array(6).fill("0"));
    for (const [, x, y] of targetSvg.matchAll(/M(\d) (\d)h1v1h-1z/g)) printed[Number(y) - 1][Number(x) - 1] = "1";
    expect(printed.map(row => row.join(""))).toEqual(pattern);
  });

  it("reports the black square in unmirrored frame pixels and leaves the input alone", () => {
    const input = draw(frame(640, 480), { x: 452, y: 198, size: 120 });
    const copy = input.data.slice();
    expect(detectTarget(input)).toEqual({ x: 452, y: 198, width: 120 });
    expect(input.data.every((byte, i) => byte === copy[i])).toBe(true);
  });

  it("measures physical width independently of the rotated bounding box", () => {
    for (const degrees of [-23, 0, 9, 18, 30, 90, 180, 270]) {
      const result = detectTarget(draw(frame(), { x: 115.25, y: 154.5, size: 72, degrees }));
      expect(result, String(degrees)).not.toBeNull();
      expect(Math.abs(result!.x - 115.25)).toBeLessThan(1.2);
      expect(Math.abs(result!.y - 154.5)).toBeLessThan(1.2);
      expect(Math.abs(result!.width - 72)).toBeLessThan(1.5);
    }
  });

  it("tolerates dim light, blur, noise and moderate roll with a bright background", () => {
    for (const [x, size] of [[160, 48], [220.75, 36]]) {
      for (const degrees of [-14, 0, 17]) {
        const image = blurred(draw(frame(), { x, dark: 21, white: 92, degrees, size }));
        const result = detectTarget(image);
        expect(result, String(degrees)).not.toBeNull();
        expect(Math.abs(result!.x - x)).toBeLessThan(1.5);
        expect(Math.abs(result!.y - 120)).toBeLessThan(1.5);
        expect(Math.abs(result!.width - size)).toBeLessThan(2);
      }
    }
  });

  it("declines to pick between two markers, even when their apparent sizes differ", () => {
    const image = draw(frame(), { x: 76, size: 92 });
    draw(image, { x: 243, size: 36, degrees: 8 });
    expect(detectTarget(image)).toBeNull();
  });

  it("rejects clipped, undersized, severely tilted and low contrast markers", () => {
    for (const placement of [
      { x: 27 }, { y: 216 }, { x: 310 }, { y: 33, degrees: 19 }, { size: 24 },
      { dark: 70, white: 90 }, { stretch: 0.7 }, { stretch: 1.4 },
    ]) expect(detectTarget(draw(frame(), placement)), JSON.stringify(placement)).toBeNull();
  });

  it("rejects wrong or reflected codes, missing borders and background clutter", () => {
    const broken = [...pattern];
    broken[2] = "001000";
    for (const rows of [
      broken, pattern.map(row => [...row].reverse().join("")), pattern.map(() => "000000"),
      ["001100", ...pattern.slice(1)], ["000000", ...Array(4).fill("011110"), "000000"],
    ]) expect(detectTarget(draw(frame(), { rows }))).toBeNull();
    expect(detectTarget(frame())).toBeNull();
    expect(detectTarget({ ...frame(), data: new Uint8ClampedArray(0) })).toBeNull();
  });
});
