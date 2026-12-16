export type Point = { x: number; y: number };
// Clockwise in CSS pixels, starting at the top left.
export type Corners = [Point, Point, Point, Point];
export type ProjectorPlane = { widthMm: number; heightMm: number; transform: string };

export function projectorPlane(
  corners: Corners, width: number, height: number, widthMm: number, heightMm: number,
): ProjectorPlane | null {
  if (![widthMm, heightMm].every(n => Number.isFinite(n) && n >= 50 && n <= 3000)) return null;
  const transform = projectorTransform(corners, width, height);
  return transform ? { widthMm, heightMm, transform } : null;
}

// Map a borderless canvas to a measured rectangle on a flat surface. The
// renderer uses the physical dimensions. CSS handles the projector's angle
// after rasterization, with transform-origin at the top left of the canvas.
export function projectorTransform(corners: Corners, width: number, height: number) {
  if (![width, height].every(Number.isFinite) ||
      !corners.every(p => p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height)) return null;

  const [tl, tr, br, bl] = corners;
  if (Math.max(tl.x, bl.x) >= Math.min(tr.x, br.x) || Math.max(tl.y, tr.y) >= Math.min(bl.y, br.y) ||
      Math.min(tr.x - tl.x, br.x - bl.x, bl.y - tl.y, br.y - tr.y) < 40) return null;

  // The homogeneous weight of a corner is proportional to the signed
  // double area of the opposite triangle. Require clockwise turns with
  // enough separation from a flat angle to keep the solve well conditioned.
  const weights = corners.map((_, i) => {
    const a = corners[(i + 1) % 4], b = corners[(i + 2) % 4], c = corners[(i + 3) % 4];
    const dx = b.x - a.x, dy = b.y - a.y, ex = c.x - b.x, ey = c.y - b.y;
    const area = dx * ey - dy * ex;
    return area >= 0.2 * Math.hypot(dx, dy) * Math.hypot(ex, ey) ? area : 0;
  });
  // The perspective divisor is linear over the canvas. Bounding its corner
  // values keeps the entire image in front of the lens with moderate skew.
  const min = Math.min(...weights), max = Math.max(...weights);
  if (!(min > 0 && max / min <= 4)) return null;

  // Opposite weighted corners sum to the same homogeneous vector. Set
  // top-left W to 1. The two edge vectors then also map bottom-right.
  const right = weights[1] / weights[0], down = weights[3] / weights[0];
  const matrix = [
    (right * tr.x - tl.x) / width, (right * tr.y - tl.y) / width, 0, (right - 1) / width,
    (down * bl.x - tl.x) / height, (down * bl.y - tl.y) / height, 0, (down - 1) / height,
    0, 0, 1, 0,
    tl.x, tl.y, 0, 1,
  ];
  if (!matrix.every(Number.isFinite)) return null;
  return `matrix3d(${matrix.join(",")})`;
}
