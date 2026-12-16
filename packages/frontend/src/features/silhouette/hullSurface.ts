import type { ScanMesh } from "../../ar/photoScan/types";

const MAX_VERTICES = 200_000;
const MAX_TRIANGLES = 400_000;

// Alternating five-tetrahedron decomposition. Each shared square face is
// cut between the same two even corners in both cubes. A half-integer
// isovalue never lands on a sample, so even saddle faces have one consistent
// contour. Reuse the vertex of each crossing edge throughout the mesh.
export function contour(field: Uint8Array, nx: number, ny: number, nz: number, metres: number): ScanMesh | null {
  const vertices = new Float32Array(3 * MAX_VERTICES);
  const indices = new Uint32Array(3 * MAX_TRIANGLES);
  const edges = new Map<number, number>();
  const layer = nx * ny;
  let count = 0, index = 0;

  function crossing(a: number, b: number) {
    const key = Math.min(a, b) * field.length + Math.max(a, b);
    const found = edges.get(key);
    if (found !== undefined) return found;
    // Keep triangles away from zero area at a near-threshold corner.
    const t = Math.max(0.08, Math.min(0.92, (31.5 - field[a]) / (field[b] - field[a])));
    const u = 1 - t;
    vertices[count * 3] = u * (a % nx) + t * (b % nx);
    vertices[count * 3 + 1] = u * (Math.floor(a / nx) % ny) + t * (Math.floor(b / nx) % ny);
    vertices[count * 3 + 2] = u * Math.floor(a / layer) + t * Math.floor(b / layer);
    edges.set(key, count);
    return count++;
  }

  // Orient the face toward its known air endpoint, independent of the
  // parity of the cube or whether one, two or three corners are solid.
  function triangle(a: number, b: number, c: number, air: number) {
    const i = a * 3, j = b * 3, k = c * 3;
    const ax = vertices[i], ay = vertices[i + 1], az = vertices[i + 2];
    const ux = vertices[j] - ax, uy = vertices[j + 1] - ay, uz = vertices[j + 2] - az;
    const vx = vertices[k] - ax, vy = vertices[k + 1] - ay, vz = vertices[k + 2] - az;
    const outward = (uy * vz - uz * vy) * (air % nx - ax) +
      (uz * vx - ux * vz) * (Math.floor(air / nx) % ny - ay) +
      (ux * vy - uy * vx) * (Math.floor(air / layer) - az) > 0;
    indices[index++] = a;
    indices[index++] = outward ? b : c;
    indices[index++] = outward ? c : b;
  }

  const inside = new Int32Array(4), outside = new Int32Array(4);
  function cut(a: number, b: number, c: number, d: number) {
    let n = 0, m = 0;
    if (field[a] >= 32) inside[n++] = a; else outside[m++] = a;
    if (field[b] >= 32) inside[n++] = b; else outside[m++] = b;
    if (field[c] >= 32) inside[n++] = c; else outside[m++] = c;
    if (field[d] >= 32) inside[n++] = d; else outside[m++] = d;
    if (!n || !m) return;
    if (n === 2) {
      const p = crossing(inside[0], outside[0]), q = crossing(inside[1], outside[0]);
      const r = crossing(inside[1], outside[1]), s = crossing(inside[0], outside[1]);
      triangle(p, q, r, outside[0]);
      triangle(p, r, s, outside[0]);
    } else {
      const one = n === 1 ? inside[0] : outside[0];
      const rest = n === 1 ? outside : inside;
      triangle(crossing(one, rest[0]), crossing(one, rest[1]), crossing(one, rest[2]), outside[0]);
    }
  }

  const offsets = [0, 1, nx, nx + 1, layer, layer + 1, layer + nx, layer + nx + 1];
  const parity = [[0, 3, 5, 6], [1, 2, 4, 7]];
  for (let z = 0; z < nz - 1; z++) {
    for (let y = 0; y < ny - 1; y++) {
      for (let x = 0, i = nx * y + layer * z; x < nx - 1; x++, i++) {
        const first = field[i] >= 32;
        let j = 1;
        while (j < 8 && (field[i + offsets[j]] >= 32) === first) j++;
        if (j === 8) continue;
        // Reserve room for a full cube before touching the output buffers.
        if (count + 18 > MAX_VERTICES || index + 30 > indices.length) return null;
        const odd = (x + y + z) & 1;
        const center = parity[odd];
        cut(i + offsets[center[0]], i + offsets[center[1]], i + offsets[center[2]], i + offsets[center[3]]);
        for (const k of parity[1 - odd]) {
          cut(i + offsets[k], i + offsets[k ^ 1], i + offsets[k ^ 2], i + offsets[k ^ 4]);
        }
      }
    }
  }
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count * 3; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], vertices[i]);
    max[axis] = Math.max(max[axis], vertices[i]);
  }
  const height = max[1] - min[1];
  if (height < (ny - 2) * 0.9) throw new Error("The top or bottom is missing. Keep the whole object visible in every photo.");
  const origin = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2];
  for (let i = 0; i < count * 3; i++) vertices[i] = (vertices[i] - origin[i % 3]) * metres / height;
  return { positions: vertices.slice(0, count * 3), indices: indices.slice(0, index) };
}
