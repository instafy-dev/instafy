import { MAX_EDGE, VIEW_COUNT, type Silhouette } from "./types";

// Compare the shapes after centering and uniformly resizing their bounds.
// Sensor noise can change the fingerprint even when the object never moved.
// Keep aspect ratio and holes, including for mixed camera and file input.
function outline({ mask, width, height }: Silhouette) {
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  const w = right - left + 1, h = bottom - top + 1;
  // Keep the full input resolution. Round each span once so a one-pixel
  // change cannot move both edges just because the centre is between pixels.
  const scale = MAX_EDGE / Math.max(w, h);
  const cols = Math.round(w * scale), rows = Math.round(h * scale);
  const dx = Math.floor((MAX_EDGE - cols) / 2), dy = Math.floor((MAX_EDGE - rows) / 2);
  const result = new Uint8Array(MAX_EDGE * MAX_EDGE);
  for (let y = 0; y < rows; y++) {
    const row = top + Math.floor((y + 0.5) * h / rows);
    for (let x = 0; x < cols; x++) {
      const col = left + Math.floor((x + 0.5) * w / cols);
      result[(dy + y) * MAX_EDGE + dx + x] = mask[row * width + col];
    }
  }
  return result;
}

// High overlap is a prompt to check the turn, never proof of a missed angle.
// Cylinders can look identical through an entire revolution.
function similar(a: Uint8Array, b: Uint8Array) {
  let both = 0, either = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] || b[i]) either++;
    if (a[i] && b[i]) both++;
  }
  return either > 0 && both >= 0.96 * either;
}

export function looksUnchanged(a: Silhouette, b: Silhouette) {
  return similar(outline(a), outline(b));
}

/** First index of each similar adjacent pair, including the final turn back to Front. */
export function turnsToCheck(views: readonly Silhouette[]) {
  if (views.length !== VIEW_COUNT) return [];
  const outlines = views.map(outline);
  return outlines.flatMap((view, i) => similar(view, outlines[(i + 1) % VIEW_COUNT]) ? [i] : []);
}
