const SIDES = ["Right", "Left", "Top", "Bottom", "Front", "Back"];
const MAX_SURFACES = 12;

// Each corner starts an oriented edge. Bucket by its start vertex and walk
// one fan there, pairing incoming edges with the reverse outgoing edges.
// This needs fixed-size arrays even for a vertex with many incident faces.
function adjacency(vertices: number, indices: Uint32Array) {
  const head = new Int32Array(vertices).fill(-1);
  const sibling = new Int32Array(indices.length);
  const opposite = new Int32Array(vertices).fill(-1);
  const neighbor = new Uint32Array(indices.length);
  for (let edge = 0; edge < indices.length; edge++) {
    const vertex = indices[edge];
    if (vertex >= vertices) return null;
    sibling[edge] = head[vertex];
    head[vertex] = edge;
  }
  for (const first of head) {
    if (first < 0) return null;
    let remaining = 0;
    for (let edge = first; edge !== -1; edge = sibling[edge]) {
      const end = indices[edge % 3 === 2 ? edge - 2 : edge + 1];
      if (opposite[end] !== -1) return null;
      opposite[end] = edge;
      remaining++;
    }
    let edge = first;
    do {
      const incoming = edge % 3 === 0 ? edge + 2 : edge - 1;
      const start = indices[incoming];
      edge = opposite[start];
      if (edge === -1) return null;
      opposite[start] = -1;
      neighbor[incoming] = Math.floor(edge / 3);
      remaining--;
    } while (edge !== first);
    if (remaining) return null;
  }
  return neighbor;
}

// Use the smooth vertex normals for direction so individual steps in the
// sampled outline don't turn into alternating slivers of different colours.
function direction(normals: Float32Array, indices: Uint32Array, face: number) {
  const a = 3 * indices[3 * face], b = 3 * indices[3 * face + 1], c = 3 * indices[3 * face + 2];
  const x = normals[a] + normals[b] + normals[c];
  const y = normals[a + 1] + normals[b + 1] + normals[c + 1];
  const z = normals[a + 2] + normals[b + 2] + normals[c + 2];
  const largest = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (!Number.isFinite(largest) || !largest) return -1;
  if (Math.abs(x) === largest) return x > 0 ? 0 : 1;
  if (Math.abs(y) === largest) return y > 0 ? 2 : 3;
  return z > 0 ? 4 : 5;
}

function twiceArea(p: Float32Array, indices: Uint32Array, face: number) {
  const a = 3 * indices[3 * face], b = 3 * indices[3 * face + 1], c = 3 * indices[3 * face + 2];
  const x = p[b] - p[a], y = p[b + 1] - p[a + 1], z = p[b + 2] - p[a + 2];
  const u = p[c] - p[a], v = p[c + 1] - p[a + 1], w = p[c + 2] - p[a + 2];
  return Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u);
}

/** Split a single closed scan into selectable surface regions. Keep every
 * original triangle and its winding. On uncertainty keep the whole mesh. */
export function scanSurfaces(positions: Float32Array, normals: Float32Array, indices: Uint32Array) {
  const faces = indices.length / 3, vertices = positions.length / 3;
  // A closed connected triangular shell has at most faces / 2 + 2 vertices.
  if (indices.length % 3 || faces < 8 || faces > 400_000 || positions.length % 3 ||
      normals.length !== positions.length || vertices > faces / 2 + 2) return null;
  const neighbor = adjacency(vertices, indices);
  if (!neighbor) return null;
  const queue = new Uint32Array(faces);
  const axis = new Int8Array(faces).fill(-1);
  // A second shell or a disconnected fragment is not evidence that the
  // user intended two separate parts. Require one edge-connected surface.
  axis[0] = direction(normals, indices, 0);
  if (axis[0] === -1) return null;
  let end = 1;
  for (let cursor = 0; cursor < end; cursor++) {
    const face = queue[cursor];
    for (let edge = 3 * face; edge < 3 * face + 3; edge++) {
      const next = neighbor[edge];
      if (axis[next] !== -1) continue;
      const side = direction(normals, indices, next);
      if (side === -1) return null;
      axis[next] = side;
      queue[end++] = next;
    }
  }
  if (end !== faces) return null;

  // Measure connected patches by physical area, independent of how densely
  // the scanner triangulated each one. Keep only a small set of candidates.
  const labels = new Int32Array(faces).fill(-1);
  const largest: { first: number; side: number; area: number }[] = [];
  let total = 0;
  for (let first = 0; first < faces; first++) {
    if (labels[first] !== -1) continue;
    const side = axis[first];
    labels[first] = first;
    queue[0] = first;
    end = 1;
    let area = 0;
    for (let cursor = 0; cursor < end; cursor++) {
      const face = queue[cursor];
      const weight = twiceArea(positions, indices, face);
      if (!(weight > 0) || !Number.isFinite(weight)) return null;
      area += weight;
      for (let edge = 3 * face; edge < 3 * face + 3; edge++) {
        const next = neighbor[edge];
        if (labels[next] !== -1 || axis[next] !== side) continue;
        labels[next] = first;
        queue[end++] = next;
      }
    }
    total += area;
    if (largest.length === MAX_SURFACES && area <= largest[MAX_SURFACES - 1].area) continue;
    largest.push({ first, side, area });
    largest.sort((a, b) => b.area - a.area);
    if (largest.length > MAX_SURFACES) largest.pop();
  }
  const seeds = largest.filter(region => region.area >= total * 0.01);
  if (seeds.length < 2 || seeds.reduce((sum, region) => sum + region.area, 0) < total * 0.8) return null;

  // Grow all substantial regions together across small fragments. Every
  // assigned face shares an edge with the region that reached it first.
  const selected = new Map(seeds.map(({ first }, index) => [first, index]));
  const sizes = new Uint32Array(seeds.length);
  end = 0;
  for (let face = 0; face < faces; face++) {
    labels[face] = selected.get(labels[face]) ?? -1;
    if (labels[face] !== -1) queue[end++] = face;
  }
  for (let cursor = 0; cursor < end; cursor++) {
    const face = queue[cursor];
    sizes[labels[face]] += 3;
    for (let edge = 3 * face; edge < 3 * face + 3; edge++) {
      const next = neighbor[edge];
      if (labels[next] !== -1) continue;
      labels[next] = labels[face];
      queue[end++] = next;
    }
  }
  if (end !== faces) return null;
  const regions = seeds.map(({ side }, index) => {
    const same = seeds.filter(seed => seed.side === side);
    const suffix = same.length > 1 ? " " + (same.indexOf(seeds[index]) + 1) : "";
    return { name: SIDES[side] + " surface" + suffix, indices: new Uint32Array(sizes[index]) };
  });
  sizes.fill(0);
  for (let face = 0; face < faces; face++) {
    const label = labels[face], out = regions[label].indices;
    for (let k = 0; k < 3; k++) out[sizes[label]++] = indices[3 * face + k];
  }
  return regions;
}
