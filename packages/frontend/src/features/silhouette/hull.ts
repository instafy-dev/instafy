import { consistentScale, MAX_EDGE, MAX_HEIGHT_MM, MIN_HEIGHT_MM, VIEW_COUNT, type ScanMesh, type Silhouette } from "../../ar/photoScan/types";
import { contour } from "./hullSurface";

const RETAKE = "The outlines don’t agree. Turn the object 45° clockwise each time and keep the camera level and still.";
const DETAIL = "Move closer so the whole object fills more of each photo, with space around it.";

function measure(view: Silhouette, index: number) {
  const { width, height, mask } = view ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || !(mask instanceof Uint8Array) || mask.length !== width * height) {
    throw new Error("Retake photo " + (index + 1) + ". Its outline could not be read.");
  }
  let left = width, right = -1, top = height, bottom = -1, area = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = mask[x + y * width];
      if (!value) continue;
      if (value !== 1) throw new Error("Retake photo " + (index + 1) + " against a plain background.");
      area++;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (!area) throw new Error("No object found in photo " + (index + 1) + ". Use a contrasting background.");
  if (!left || !top || right === width - 1 || bottom === height - 1) {
    throw new Error("The object touches the edge of photo " + (index + 1) + ". Leave a margin on all sides.");
  }
  const h = bottom - top + 1, w = right - left + 1;
  if (h < 24 || w < 5 || area < h * 3) throw new Error(DETAIL);
  return {
    mask, left, bottom, stride: width, h, w,
    scale: h / Math.max(width, height), span: w / h, center: (left + w / 2 - width / 2) / h,
  };
}

type Frame = ReturnType<typeof measure>;

// A level orthographic camera sees the same silhouette mirrored half a
// revolution later. Register top, bottom and horizontal bounds before
// intersecting both observations. Work in units of measured object height.
function pair(a: Frame, b: Frame, rows: number) {
  if (Math.max(a.span, b.span) > 1.2 * Math.min(a.span, b.span)) throw new Error(RETAKE);
  const width = Math.round(rows * (a.span + b.span) / 2);
  if (width < 5) throw new Error(DETAIL);
  const mask = new Uint8Array(width * rows);
  let union = 0, overlap = 0;
  for (let y = 0; y < rows; y++) {
    const rowA = (a.bottom - Math.floor((y + 0.5) * a.h / rows)) * a.stride + a.left;
    const rowB = (b.bottom - Math.floor((y + 0.5) * b.h / rows)) * b.stride + b.left;
    for (let x = 0; x < width; x++) {
      const first = a.mask[rowA + Math.floor((x + 0.5) * a.w / width)];
      const back = b.mask[rowB + Math.floor((width - x - 0.5) * b.w / width)];
      mask[y * width + x] = first | (back << 1);
      if (first || back) union++;
      if (first && back) overlap++;
    }
  }
  if (!union || overlap < 0.68 * union) throw new Error(RETAKE);
  return { width, mask, center: rows * (a.center - b.center) / 2, projected: new Uint8Array(mask.length) };
}

// A short separable [1 2 1] filter rounds sampling steps without closing
// large openings. A layer of air around the object keeps the contour closed.
function smooth(field: Uint8Array, sizes: number[]) {
  let stride = 1;
  for (const size of sizes) {
    for (let base = 0; base < field.length; base += size * stride) {
      for (let offset = 0; offset < stride; offset++) {
        let previous = 0;
        for (let j = 0, i = base + offset; j < size; j++, i += stride) {
          const value = field[i];
          field[i] = previous + 2 * value + (j + 1 < size ? field[i + stride] : 0);
          previous = value;
        }
      }
    }
    stride *= size;
  }
}

// Keep one connected solid. Dropping tiny specks protects the measured
// dimensions. Two substantial pieces mean the capture needs another pass.
function keepObject(field: Uint8Array, width: number, rows: number) {
  const neighbors = [1, -1, width, -width, width * rows, -width * rows];
  const queue = new Uint32Array(field.length);
  let end = 0, best = 0, start = 0;
  for (let i = 0; i < field.length; i++) {
    if (field[i] < 32 || field[i] >= 128) continue;
    const first = end;
    queue[end++] = i;
    field[i] |= 128;
    for (let j = first; j < end; j++) {
      for (const step of neighbors) {
        const next = queue[j] + step;
        if (field[next] >= 32 && field[next] < 128) {
          field[next] |= 128;
          queue[end++] = next;
        }
      }
    }
    if (end - first > best) {
      best = end - first;
      start = first;
    }
  }
  if (best < 64 || best < 0.94 * end) throw new Error("Capture one connected object against a plain background.");
  for (let j = 0; j < end; j++) {
    field[queue[j]] = j >= start && j < start + best ? field[queue[j]] & 127 : 0;
  }
}

function carve(frames: Frame[], rows: number, metres: number) {
  const projections = frames.slice(0, 4).map((frame, i) => pair(frame, frames[i + 4], rows));
  const [front, rightDiagonal, side, leftDiagonal] = projections;
  const nx = front.width + 2, ny = rows + 2, nz = side.width + 2;
  const field = new Uint8Array(nx * ny * nz);
  // u = x cos(angle) - z sin(angle). Opposite-pair centers retain the
  // off-axis motion of an asymmetric object on a fixed turntable.
  const shift1 = (front.center + side.center) * Math.SQRT1_2 - rightDiagonal.center;
  const shift3 = (side.center - front.center) * Math.SQRT1_2 - leftDiagonal.center;
  // With a level camera the near edge of a flat base projects lower than
  // the far edge. At the two extremes allow support from either opposing
  // view in each pair. Require all eight elsewhere, including inside holes.
  const endBand = Math.ceil(rows * 0.03);
  const columns = new Int32Array(4);
  function project(check: boolean) {
    for (let z = 1; z < nz - 1; z++) {
      for (let x = 1; x < nx - 1; x++) {
        const dx = x - (nx - 1) / 2, dz = z - (nz - 1) / 2;
        columns[0] = x - 1;
        columns[1] = Math.floor((dx - dz) * Math.SQRT1_2 + shift1 + rightDiagonal.width / 2);
        columns[2] = nz - 2 - z;
        columns[3] = Math.floor((-dx - dz) * Math.SQRT1_2 + shift3 + leftDiagonal.width / 2);
        if (columns[1] < 0 || columns[1] >= rightDiagonal.width ||
            columns[3] < 0 || columns[3] >= leftDiagonal.width) continue;
        for (let y = 0, i = x + nx * (1 + z * ny); y < rows; y++, i += nx) {
          if (check) {
            if (field[i] < 32) continue;
            for (let p = 0; p < 4; p++) projections[p].projected[columns[p] + y * projections[p].width] = 1;
          } else {
            const required = y < endBand || y >= rows - endBand ? 1 : 3;
            if (front.mask[columns[0] + y * front.width] >= required &&
                side.mask[columns[2] + y * side.width] >= required &&
                rightDiagonal.mask[columns[1] + y * rightDiagonal.width] >= required &&
                leftDiagonal.mask[columns[3] + y * leftDiagonal.width] >= required) field[i] = 1;
          }
        }
      }
    }
  }
  project(false);
  smooth(field, [nx, ny, nz]);
  keepObject(field, nx, ny);
  project(true);
  for (const { mask, projected } of projections) {
    for (const bit of [1, 2]) {
      let matched = 0, total = 0;
      for (let i = 0; i < mask.length; i++) {
        const observed = mask[i] & bit;
        if (projected[i] || observed) total++;
        if (projected[i] && observed) matched++;
      }
      if (matched < total * 0.72) throw new Error(RETAKE);
    }
  }
  return contour(field, nx, ny, nz, metres);
}

export function reconstruct(views: readonly Silhouette[], heightMm: number): ScanMesh {
  if (!Number.isFinite(heightMm) || heightMm < MIN_HEIGHT_MM || heightMm > MAX_HEIGHT_MM) {
    throw new Error("Enter a measured height between " + MIN_HEIGHT_MM + " and " + MAX_HEIGHT_MM + " mm.");
  }
  if (!Array.isArray(views) || views.length !== VIEW_COUNT) throw new Error("Take all eight views at 45° intervals.");
  const frames = Array.from(views, measure);
  const scales = frames.map(frame => frame.scale);
  if (!consistentScale(scales)) {
    throw new Error("The object’s height changed between photos. Keep the camera distance and zoom fixed.");
  }
  // Bound memory independently of input image size or the physical scale.
  const span = Math.max(1, ...frames.map(frame => frame.span));
  for (const limit of [100, 68]) {
    const rows = Math.floor(limit / span);
    if (rows < 12) throw new Error(DETAIL);
    const mesh = carve(frames, rows, heightMm / 1000);
    if (mesh) return mesh;
  }
  throw new Error("This outline has too much detail. Try a simpler object against a plain background.");
}
