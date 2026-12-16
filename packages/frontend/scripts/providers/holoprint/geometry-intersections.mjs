// The same edge may bound two faces, and several faces can meet at a vertex.
// All other contact, including coplanar overlap, prevents a print review.
const intersection = "Model surfaces intersect. Repair the mesh before preparing a print.";
const dense = "Too many overlapping face bounds to verify. Simplify the mesh and try again.";

// A fixed tolerance on distance would erase a real gap on a small object.
// Use a fast determinant when its sign is clear. Near cancellation, convert
// the original binary64 values (not rounded differences) to exact integers
// with a common scale. Only the sign, never the magnitude, is used.
const bits = new DataView(new ArrayBuffer(8));
function inSubnormalUnits(value) {
  if (!value) return 0n;
  bits.setFloat64(0, Math.abs(value));
  const raw = bits.getBigUint64(0);
  const exponent = raw >> 52n;
  const mantissa = (raw & ((1n << 52n) - 1n)) | (1n << 52n);
  const n = exponent ? mantissa << (exponent - 1n) : raw;
  return value < 0 ? -n : n;
}

// Coplanar meshes trigger the exact path frequently. Prefer smaller integers
// when every coordinate is a multiple of 2^-80. Otherwise one integer unit
// represents 2^-1074, the smallest representable positive binary64 number.
const scale = 2 ** 80;
function coordinates(values) {
  const compact = values.every(value => Number.isInteger(value * scale));
  return { values, exact: compact ? value => BigInt(value * scale) : inSubnormalUnits };
}

function sign(n) {
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}

// Points are triples in a flat array. The geometry reader bounds all inputs
// by 10^7 mm. Allow 32 epsilons on the absolute sum of determinant terms
// for subtraction, products and summation, plus a floor for underflow.
const roundoff = 32 * Number.EPSILON;

function orient2({ values: p, exact }, a, b, c, x, y) {
  const pos = (p[b + x] - p[a + x]) * (p[c + y] - p[a + y]);
  const neg = (p[b + y] - p[a + y]) * (p[c + x] - p[a + x]);
  if (Math.abs(pos - neg) > roundoff * (Math.abs(pos) + Math.abs(neg)) + 1e-280) return sign(pos - neg);
  if ((p[b + x] === p[a + x] && p[c + x] === p[a + x]) || (p[b + y] === p[a + y] && p[c + y] === p[a + y])) return 0;
  const ax = exact(p[a + x]), ay = exact(p[a + y]);
  return sign((exact(p[b + x]) - ax) * (exact(p[c + y]) - ay) -
    (exact(p[b + y]) - ay) * (exact(p[c + x]) - ax));
}

function orient3({ values: p, exact }, a, b, c, d) {
  const bx = p[b] - p[a], by = p[b + 1] - p[a + 1], bz = p[b + 2] - p[a + 2];
  const cx = p[c] - p[a], cy = p[c + 1] - p[a + 1], cz = p[c + 2] - p[a + 2];
  const dx = p[d] - p[a], dy = p[d + 1] - p[a + 1], dz = p[d + 2] - p[a + 2];
  if ((!bx && !cx && !dx) || (!by && !cy && !dy) || (!bz && !cz && !dz)) return 0;
  const u = cy * dz, v = cz * dy, w = cz * dx, x = cx * dz, y = cx * dy, z = cy * dx;
  const det = bx * (u - v) + by * (w - x) + bz * (y - z);
  const magnitude = Math.abs(bx) * (Math.abs(u) + Math.abs(v)) + Math.abs(by) * (Math.abs(w) + Math.abs(x)) +
    Math.abs(bz) * (Math.abs(y) + Math.abs(z));
  if (Math.abs(det) > roundoff * magnitude + 1e-280) return sign(det);
  const ax = exact(p[a]), ay = exact(p[a + 1]), az = exact(p[a + 2]);
  const i = exact(p[c]) - ax, j = exact(p[c + 1]) - ay, k = exact(p[c + 2]) - az;
  const l = exact(p[d]) - ax, m = exact(p[d + 1]) - ay, n = exact(p[d + 2]) - az;
  return sign((exact(p[b]) - ax) * (j * n - k * m) +
    (exact(p[b + 1]) - ay) * (k * l - i * n) + (exact(p[b + 2]) - az) * (i * m - j * l));
}

// In the common plane, a separating axis must be normal to a triangle
// edge or to the segment. Project onto any non-degenerate coordinate plane.
function coplanar(p, a, b, c, s, t) {
  for (let x = 0; x < 3; x++) {
    const y = (x + 1) % 3;
    const winding = orient2(p, a, b, c, x, y);
    if (!winding) continue;
    const outside = (i, j) => orient2(p, i, j, s, x, y) === -winding && orient2(p, i, j, t, x, y) === -winding;
    if (outside(a, b) || outside(b, c) || outside(c, a)) return false;
    const side = i => orient2(p, s, t, i, x, y);
    return Math.abs(side(a) + side(b) + side(c)) !== 3;
  }
  throw new Error("Degenerate triangle with no printable area.");
}

function hits(p, s, t, a, b, c) {
  const u = orient3(p, a, b, c, s), v = orient3(p, a, b, c, t);
  if (u && u === v) return false;
  if (!u && !v) return coplanar(p, a, b, c, s, t);
  // The segment reaches the plane. Its line must also pass inside all
  // three edges (or exactly through one of them).
  const i = orient3(p, s, t, a, b), j = orient3(p, s, t, b, c);
  if (i * j < 0) return false;
  const k = orient3(p, s, t, c, a);
  return i * k >= 0 && j * k >= 0;
}

function folded(p, a, b, c, d) {
  // Adjacent triangles intersect beyond edge AB only when coplanar on
  // the same side of that edge. Opposite sides form a valid flat surface.
  if (orient3(p, a, b, c, d)) return false;
  for (let x = 0; x < 3; x++) {
    const y = (x + 1) % 3;
    const side = orient2(p, a, b, c, x, y);
    if (side) return side === orient2(p, a, b, d, x, y);
  }
  throw new Error("Degenerate triangle with no printable area.");
}

function incident(p, a, b, c, d, e, f) {
  const u = d === a ? e : d, v = f === a ? e : f;
  if (b === u || b === v) return folded(p, a, b, c, b === u ? v : u);
  if (c === u || c === v) return folded(p, a, c, b, c === u ? v : u);
  // With only A shared, any further overlap reaches at least one of the
  // two opposite edges. Checking the incident edges would count A itself.
  return hits(p, b, c, a, u, v) || hits(p, u, v, a, b, c);
}

function intersects(p, a, b, c, d, e, f) {
  if (a === d || a === e || a === f) return incident(p, a, b, c, d, e, f);
  if (b === d || b === e || b === f) return incident(p, b, c, a, d, e, f);
  if (c === d || c === e || c === f) return incident(p, c, a, b, d, e, f);
  return hits(p, a, b, d, e, f) || hits(p, b, c, d, e, f) || hits(p, c, a, d, e, f) ||
    hits(p, d, e, a, b, c) || hits(p, e, f, a, b, c) || hits(p, f, d, a, b, c);
}

// A balanced bounding-volume tree keeps distant triangles apart without
// materializing pairs. Each leaf holds at most eight consecutive face IDs
// in the spatial ordering, not necessarily in original file order.
function tree(boxes, order, start, end) {
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = start; i < end; i++) {
    const k = order[i] * 6;
    for (let j = 0; j < 3; j++) {
      box[j] = Math.min(box[j], boxes[k + j]);
      box[j + 3] = Math.max(box[j + 3], boxes[k + j + 3]);
    }
  }
  if (end - start <= 8) return { box, start, end };
  let axis = 0;
  for (let j = 1; j < 3; j++) if (box[j + 3] - box[j] > box[axis + 3] - box[axis]) axis = j;
  const center = i => boxes[6 * i + axis] + boxes[6 * i + axis + 3];
  order.subarray(start, end).sort((a, b) => center(a) - center(b));
  const mid = (start + end) >> 1;
  return { box, start, end, left: tree(boxes, order, start, mid), right: tree(boxes, order, mid, end) };
}

function disjoint(a, i, b, j) {
  return a[i] > b[j + 3] || a[i + 3] < b[j] || a[i + 1] > b[j + 4] || a[i + 4] < b[j + 1] ||
    a[i + 2] > b[j + 5] || a[i + 5] < b[j + 2];
}

export function checkIntersections(points, stl, ids) {
  const count = ids.length / 3;
  const output = new Float64Array(points.length);
  const boxes = new Float32Array(count * 6);
  const order = new Uint32Array(count);
  // Subtracting a common offset and rounding to float32 are monotone on
  // each axis. Disjoint output boxes imply disjoint source boxes as well.
  for (let i = 0; i < count; i++) {
    order[i] = i;
    for (let j = 0; j < 3; j++) {
      const o = 96 + 50 * i + 4 * j;
      const a = stl.readFloatLE(o), b = stl.readFloatLE(o + 12), c = stl.readFloatLE(o + 24);
      output[9 * i + j] = a;
      output[9 * i + j + 3] = b;
      output[9 * i + j + 6] = c;
      boxes[6 * i + j] = Math.min(a, b, c);
      boxes[6 * i + j + 3] = Math.max(a, b, c);
    }
  }

  const source = coordinates(points);
  const rounded = coordinates(output);
  // Very dense overlapping boxes can still generate quadratic work. Fail
  // closed rather than skipping candidates or retaining a huge pair list.
  let candidates = 8_000_000;
  function visit(a, b) {
    if (a !== b && disjoint(a.box, 0, b.box, 0)) return;
    if (a === b && a.left) {
      visit(a.left, a.left);
      visit(a.left, a.right);
      visit(a.right, a.right);
    } else if (a.left && a.end - a.start >= b.end - b.start) {
      visit(a.left, b);
      visit(a.right, b);
    } else if (b.left) {
      visit(a, b.left);
      visit(a, b.right);
    } else {
      for (let i = a.start; i < a.end; i++) {
        for (let j = a === b ? i + 1 : b.start; j < b.end; j++) {
          const s = 3 * order[i], t = 3 * order[j];
          if (disjoint(boxes, 2 * s, boxes, 2 * t)) continue;
          if (--candidates < 0) throw new Error(dense);
          const u = 3 * ids[s], v = 3 * ids[s + 1], w = 3 * ids[s + 2];
          const x = 3 * ids[t], y = 3 * ids[t + 1], z = 3 * ids[t + 2];
          if (intersects(source, u, v, w, x, y, z) || intersects(rounded, u, v, w, x, y, z)) {
            throw new Error(intersection);
          }
        }
      }
    }
  }
  const root = tree(boxes, order, 0, count);
  visit(root, root);
}
