import { describe, expect, it } from "vitest";
import { checkPhotoSize, photoHeader } from "../photoHeaders";
import { extractSilhouette } from "../photoMask";

const width = 128, height = 100;
type Color = number | [number, number, number];
function frame(pixel: (x: number, y: number) => Color) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const color = pixel(i % width, Math.floor(i / width));
    const rgb = typeof color === "number" ? [color, color, color] : color;
    data.set([...rgb, 255], i * 4);
  }
  return { data, width, height };
}

describe("photo silhouettes", () => {
  it.each([true, false])("preserves an arch, narrow gaps and enclosed holes with light background = %s", light => {
    const arch = (x: number, y: number) =>
      x >= 18 && x < 110 && y >= 12 && y < 88 &&
      !(y >= 40 && x >= 46 && x < 82) &&
      !(y >= 60 && x === 25) &&
      !(Math.hypot(x - 64, y - 25) < 6);
    const photo = frame((x, y) => {
      const noise = ((37 * x + 23 * y) % 17) - 8;
      const speck = x === 10 && y === 12;
      const shadow = x > 40 && x < 114 && y > 70 && y < 91;
      const value = (arch(x, y) || speck ? 34 : shadow ? 181 : 235) + noise;
      return light ? value : 255 - value;
    });
    const result = extractSilhouette(photo);
    expect(result).toEqual({ width, height, mask: Uint8Array.from({ length: width * height },
      (_, i) => Number(arch(i % width, Math.floor(i / width)))) });
  });

  it("uses color contrast and accepts a 24 pixel high object", () => {
    const { mask } = extractSilhouette(frame((x, y) =>
      x >= 52 && x < 76 && y >= 38 && y < 62 ? [180, 0, 0] : [0, 90, 0]));
    expect(mask.reduce((sum, p) => sum + p)).toBe(24 * 24);
  });

  it("keeps a thin side view in the full frame", () => {
    const data = new Uint8ClampedArray(384 * 320 * 4).fill(255);
    for (let y = 145; y < 175; y++) {
      for (let x = 189; x < 195; x++) data.set([40, 35, 44, 255], (y * 384 + x) * 4);
    }
    const { mask } = extractSilhouette({ width: 384, height: 320, data });
    expect(mask.reduce((sum, p) => sum + p)).toBe(30 * 6);
  });

  it("asks for another view for blanks, poor lighting, clipping, bad framing or clutter", () => {
    const check = (pixel: (x: number, y: number) => Color) => () => extractSilhouette(frame(pixel));
    expect(check(() => 200)).toThrow(/contrast/);
    expect(check((x, y) => x > 50 && x < 90 && y > 20 && y < 70 ? 170 : 202)).toThrow(/contrast/);
    expect(check(x => x * 2)).toThrow(/backdrop/);
    expect(check((x, y) => x < 65 && y >= 20 && y < 80 ? 0 : 255)).toThrow(/margin/);
    expect(check((x, y) => x >= 45 && x < 75 && y >= 35 && y < 56 ? 0 : 255)).toThrow(/closer/);
    expect(check((x, y) => x > 4 && x < 31 && y >= 20 && y < 80 ? 0 : 255)).toThrow(/Center/);
    expect(check((x, y) => Math.abs(x - 64) > 10 && Math.abs(x - 64) < 45 && y > 20 && y < 80 ? 0 : 255))
      .toThrow(/other objects/);
  });
});

// Only headers are needed to test the pre-decode limits. Leave pixel stream
// validation and EXIF rotation to the browser's raster decoder.
function jpeg(marker: number, w: number, h: number) {
  return Uint8Array.of(0xff, 0xd8, 0xff, 0xe1, 0, 8, 69, 120, 105, 102, 0, 0,
    0xff, marker, 0, 11, 8, h >> 8, h, w >> 8, w, 1, 1, 17, 0).buffer;
}

function png(chunk: string) {
  const bytes = new ArrayBuffer(45);
  const view = new DataView(bytes);
  view.setUint32(0, 0x89504e47);
  view.setUint32(4, 0x0d0a1a0a);
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, 512);
  view.setUint32(20, 320);
  new Uint8Array(bytes).set(new TextEncoder().encode(chunk), 37);
  return bytes;
}

function webp(flags: number, frameWidth: number) {
  const bytes = new ArrayBuffer(48);
  const view = new DataView(bytes);
  const chars = (offset: number, text: string) => new Uint8Array(bytes).set(new TextEncoder().encode(text), offset);
  chars(0, "RIFF");
  view.setUint32(4, 40, true);
  chars(8, "WEBPVP8X");
  view.setUint32(16, 10, true);
  view.setUint8(20, flags);
  view.setUint16(24, 511, true);
  view.setUint16(27, 319, true);
  chars(30, "VP8 ");
  view.setUint32(34, 10, true);
  view.setUint16(44, frameWidth, true);
  view.setUint16(46, 320, true);
  return bytes;
}

describe("compressed photo preflight", () => {
  it("reads mobile baseline and progressive JPEGs with APP1, PNGs and static WebPs", () => {
    for (const marker of [0xc0, 0xc2]) {
      expect(photoHeader(jpeg(marker, 5712, 4284))).toEqual({ width: 5712, height: 4284, type: "image/jpeg" });
    }
    expect(photoHeader(png("IDAT"))).toEqual({ width: 512, height: 320, type: "image/png" });
    expect(photoHeader(webp(0, 512))).toEqual({ width: 512, height: 320, type: "image/webp" });
    const lossless = webp(0, 512);
    const view = new DataView(lossless);
    view.setUint8(33, 0x4c);
    view.setUint8(38, 0x2f);
    view.setUint32(39, 511 | (319 << 14), true);
    expect(photoHeader(lossless)).toEqual({ width: 512, height: 320, type: "image/webp" });
  });

  it("rejects large, truncated, animated, mislabeled and inconsistent inputs before decode", () => {
    expect(() => checkPhotoSize(0)).toThrow(/16 MiB/);
    expect(() => checkPhotoSize(16 * 1024 * 1024 + 1)).toThrow(/16 MiB/);
    expect(() => photoHeader(jpeg(0xc0, 6000, 5000))).toThrow(/25 megapixels/);
    expect(() => photoHeader(jpeg(0xc0, 8193, 32))).toThrow(/8192/);
    for (const bytes of [jpeg(0xc2, 640, 480).slice(0, 16), jpeg(0xc0, 0, 640),
      png("acTL"), webp(2, 512), webp(0, 9999), new TextEncoder().encode("<svg><script/></svg>").buffer]) {
      expect(() => photoHeader(bytes)).toThrow(/still JPEG/);
    }
  });
});
