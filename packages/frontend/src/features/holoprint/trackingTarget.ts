export type Target = { x: number; y: number; width: number };
export const TARGET_MM = 60;

// One black border cell and a one-cell white quiet zone surround this code.
// Its rotations and reflections all differ by at least eight of the 16 bits.
const code = ["0011", "0110", "1000", "0111"];
const whites = code.flatMap((row, y) => [...row].map((cell, x) =>
  cell === "1" ? `M${x + 2} ${y + 2}h1v1h-1z` : "")).join("");
export const targetSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="80mm" height="80mm" viewBox="0 0 8 8">
<rect width="8" height="8" fill="white"/>
<rect x="1" y="1" width="6" height="6" fill="black"/>
<path d="${whites}" fill="white"/>
</svg>`;

const patterns = new Set<number>();
let rows = code;
for (let i = 0; i < 4; i++) {
  patterns.add(parseInt(rows.join(""), 2));
  rows = rows.map((_, x) => rows.map(row => row[x]).reverse().join(""));
}

const MIN_WIDTH = 30;
type Frame = Pick<ImageData, "width" | "height" | "data">;

// Look for the dark side of local contrast edges. A fixed whole-frame
// threshold loses a dim target against a brighter background.
function edges({ width, height, data }: Frame, gray: Uint8Array) {
  const mask = new Uint8Array(gray.length);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    gray[i] = (77 * data[j] + 150 * data[j+1] + 29 * data[j+2]) >> 8;
  }
  // Stay within the white margin even on a small, slightly blurred target.
  const radius = 3;
  for (let y = radius; y < height - radius; y++) {
    for (let i = y * width + radius, end = (y + 1) * width - radius; i < end; i++) {
      const high = Math.max(gray[i-radius], gray[i+radius], gray[i-radius*width], gray[i+radius*width]);
      if (gray[i] + 20 < high && 3 * gray[i] <= 2 * high) mask[i] = 1;
    }
  }
  return mask;
}

// Project a component onto the two diagonals to estimate its four corners.
// Coordinates denote pixel centers. The edge mask has an empty outer rim,
// so each of the four adjacent array indices is in bounds.
function candidate(gray: Uint8Array, mask: Uint8Array, queue: Int32Array, start: number, stride: number): Target | null {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  let tl = 0, tr = 0, br = 0, bl = 0;
  let count = 1;
  queue[0] = start;
  mask[start] = 0;
  for (let k = 0; k < count; k++) {
    const p = queue[k], x = p % stride, y = (p - x) / stride;
    if (x + y < top) { top = x + y; tl = p; }
    if (x + y > bottom) { bottom = x + y; br = p; }
    if (x - y < left) { left = x - y; bl = p; }
    if (x - y > right) { right = x - y; tr = p; }
    if (mask[p-1]) { mask[p-1] = 0; queue[count++] = p-1; }
    if (mask[p+1]) { mask[p+1] = 0; queue[count++] = p+1; }
    if (mask[p-stride]) { mask[p-stride] = 0; queue[count++] = p-stride; }
    if (mask[p+stride]) { mask[p+stride] = 0; queue[count++] = p+stride; }
  }
  if (count < MIN_WIDTH * 3 || bottom - top < MIN_WIDTH || right - left < MIN_WIDTH) return null;
  const [ax, bx, cx, dx] = [tl, tr, br, bl].map(p => p % stride + 0.5);
  const [ay, by, cy, dy] = [tl, tr, br, bl].map(p => Math.floor(p / stride) + 0.5);
  const x = (ax + bx + cx + dx) / 4, y = (ay + by + cy + dy) / 4;
  const ux = (bx + cx - ax - dx) / 2, uy = (by + cy - ay - dy) / 2;
  const vx = (cx + dx - ax - bx) / 2, vy = (cy + dy - ay - by) / 2;
  const u = Math.hypot(ux, uy), v = Math.hypot(vx, vy);
  const width = (u + v) / 2 + 1;
  if (width < MIN_WIDTH - 1 || Math.abs(u - v) > 0.14 * width ||
      Math.abs(ux * vx + uy * vy) > 0.14 * u * v ||
      Math.hypot(ax + cx - bx - dx, ay + cy - by - dy) > 0.18 * width) return null;

  // Sample an inset patch of every cell, including the complete quiet ring.
  // Never extrapolate missing pixels from a clipped marker.
  const sx = ux * (u + 1) / (6 * u), sy = uy * (u + 1) / (6 * u);
  const tx = vx * (v + 1) / (6 * v), ty = vy * (v + 1) / (6 * v);
  const samples = new Float32Array(64);
  let dark = 0, light = 0;
  for (let j = 0; j < 8; j++) {
    for (let i = 0; i < 8; i++) {
      const px = x + (i - 3.5)*sx + (j - 3.5)*tx, py = y + (i - 3.5)*sy + (j - 3.5)*ty;
      let sum = 0;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          const col = Math.floor(px + 0.2 * (a*sx + b*tx)), row = Math.floor(py + 0.2 * (a*sy + b*ty));
          if (col < 0 || col >= stride || row < 0 || row * stride >= gray.length) return null;
          sum += gray[row * stride + col];
        }
      }
      samples[j * 8 + i] = sum / 9;
      const inset = Math.min(i, j, 7 - i, 7 - j);
      if (inset === 0) light += sum / (9 * 28);
      if (inset === 1) dark += sum / (9 * 20);
    }
  }
  if (light - dark < 36) return null;
  const mid = (light + dark) / 2;
  let bits = 0;
  for (let i = 0; i < 64; i++) {
    const row = i >> 3, col = i % 8;
    const inset = Math.min(row, col, 7 - row, 7 - col);
    if (Math.abs(samples[i] - mid) < 0.14 * (light - dark)) return null;
    const white = samples[i] > mid;
    if (inset < 2) {
      if (white !== (inset === 0)) return null;
    } else bits = (bits << 1) | Number(white);
  }
  return patterns.has(bits) ? { x, y, width } : null;
}

export function detectTarget(frame: Frame): Target | null {
  const { width, height, data } = frame;
  const pixels = width * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < MIN_WIDTH ||
      pixels > 4096 * 2160 || data.length !== pixels * 4) return null;
  const gray = new Uint8Array(pixels);
  const mask = edges(frame, gray);
  const queue = new Int32Array(pixels);
  let found: Target | null = null;
  for (let i = 0; i < pixels; i++) {
    if (!mask[i]) continue;
    const target = candidate(gray, mask, queue, i, width);
    if (!target) continue;
    if (found) return null;
    found = target;
  }
  return found;
}
