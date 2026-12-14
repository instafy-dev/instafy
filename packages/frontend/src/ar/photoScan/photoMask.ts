import { MAX_EDGE, type Silhouette } from "./types";

type Frame = Pick<ImageData, "data" | "width" | "height">;
const marginError = "Use an evenly lit, plain backdrop. Leave a clear margin around every side of the object.";
const contrastError = "Increase contrast. Try a light object on a dark backdrop or a dark object on a light one.";

function percentile(histogram: Uint32Array, count: number, fraction: number) {
  let remaining = Math.ceil(count * fraction);
  for (let i = 0; i < histogram.length; i++) {
    remaining -= histogram[i];
    if (remaining <= 0) return i;
  }
  return 255;
}

// Use the outer band as a sample of the backdrop. Median RGB tolerates
// compression artifacts. Color distance also separates similar luminances.
function foreground({ data, width, height }: Frame, margin: number) {
  const border = (x: number, y: number) =>
    x < margin || x >= width - margin || y < margin || y >= height - margin;
  const channels = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!border(x, y)) continue;
      const start = 4 * (y * width + x);
      for (let c = 0; c < 3; c++) channels[c][data[start + c]]++;
      count++;
    }
  }
  const [r, g, b] = channels.map(channel => percentile(channel, count, 0.5));
  const mask = new Uint8Array(width * height);
  const edges = new Uint32Array(256);
  const scene = new Uint32Array(256);
  for (let i = 0; i < mask.length; i++) {
    const dr = data[4 * i] - r, dg = data[4 * i + 1] - g, db = data[4 * i + 2] - b;
    const distance = Math.round(Math.sqrt((dr * dr + dg * dg + db * db) / 3));
    mask[i] = distance;
    if (border(i % width, Math.floor(i / width))) edges[distance]++;
    scene[distance]++;
  }
  // Ignore isolated bright/dark pixels and keep soft shadows below the
  // cutoff. Require a clear gap between the object and backdrop variation.
  const variation = percentile(edges, count, 0.95);
  if (variation > 35) throw new Error(marginError);
  const minimum = Math.max(60, 2 * variation + 20);
  let contrast = percentile(scene, mask.length, 0.995);
  // A narrow side view can occupy less than 0.5% of the full frame.
  if (contrast < minimum && mask.length * 0.005 > 64) contrast = percentile(scene, mask.length, 1 - 64 / mask.length);
  if (contrast < minimum) throw new Error(contrastError);
  const threshold = Math.max(36, variation + 18, contrast * 0.45);
  for (let i = 0; i < mask.length; i++) mask[i] = Number(mask[i] >= threshold);
  return mask;
}

// Label connected foreground regions using a single pixel queue. Keep only
// the main region, without closing holes or bridging gaps in the outline.
function isolate(mask: Uint8Array, width: number, height: number, margin: number) {
  const pixels = new Uint32Array(mask.length);
  let end = 0, largest = 0, first = 0;
  function visit(index: number) {
    if (!mask[index]) return;
    mask[index] = 0;
    pixels[end++] = index;
  }
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const start = end;
    visit(i);
    for (let head = start; head < end; head++) {
      const p = pixels[head], x = p % width;
      if (x > 0) visit(p - 1);
      if (x + 1 < width) visit(p + 1);
      if (p >= width) visit(p - width);
      if (p + width < mask.length) visit(p + width);
    }
    if (end - start > largest) {
      largest = end - start;
      first = start;
    }
  }
  if (largest < end * 0.9) {
    throw new Error("Remove other objects and reduce shadows so only one clear outline is visible.");
  }
  let left = width, right = 0, top = height, bottom = 0;
  for (let j = first; j < first + largest; j++) {
    const p = pixels[j], x = p % width, y = Math.floor(p / width);
    mask[p] = 1;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (left < margin || right >= width - margin || top < margin || bottom >= height - margin) {
    throw new Error(marginError);
  }
  const objectHeight = bottom - top + 1;
  if (objectHeight < 24 || right - left + 1 < 5 || largest < objectHeight * 3) {
    throw new Error("Move closer so the full object fills about half the frame.");
  }
  if (Math.abs(left + right + 1 - width) > width / 2 || Math.abs(top + bottom + 1 - height) > height / 2) {
    throw new Error("Center the object in the frame and leave space on all sides.");
  }
}

export function extractSilhouette(frame: Frame): Silhouette {
  const { width, height, data } = frame;
  if (width < 16 || height < 32 || Math.max(width, height) > MAX_EDGE || data.length !== width * height * 4) {
    throw new Error("Retake the photo at normal resolution without cropping.");
  }
  const margin = Math.max(2, Math.round(Math.min(width, height) * 0.03));
  const mask = foreground(frame, margin);
  isolate(mask, width, height, margin);
  return { width, height, mask };
}
