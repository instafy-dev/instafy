import { checkIntersections } from "./geometry-intersections.mjs";
import { readGeometry } from "./geometry-glb.mjs";

function check(value, message) {
  if (!value) throw new Error(message);
}

// One vertex ID per exact position, even for GLBs with separate face normals.
// Key by emitted Float32 coordinates and reject precision loss that would close
// a real gap or merge two formerly distinct vertices.
function place(points, min, max, stl) {
  const offset = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, min[2]];
  const sizeMm = max.map((value, i) => Math.fround(value - min[i]));
  check(sizeMm.every(value => value > 0 && value <= 10_000), "Expected a solid up to 10,000 mm per side.");
  const ids = new Uint32Array(points.length / 3);
  const vertices = new Map();
  for (let i = 0; i < ids.length; i++) {
    const at = 84 + 50 * Math.floor(i / 3) + 12 + 12 * (i % 3);
    for (let j = 0; j < 3; j++) stl.writeFloatLE(Math.fround(points[3*i+j] - offset[j]) || 0, at + 4*j);
    const key = stl.toString("latin1", at, at + 12);
    const first = vertices.get(key);
    if (first === undefined) {
      // A closed triangular surface has at most as many vertices as faces.
      check(vertices.size < ids.length / 3, "Too many distinct vertices for a closed mesh. Check for open edges.");
      vertices.set(key, i);
      ids[i] = i;
    } else {
      for (let j = 0; j < 3; j++) {
        check(points[3*i+j] === points[3*first+j], "Distinct vertices collide at STL precision.");
      }
      ids[i] = first;
    }
  }
  return { ids, sizeMm };
}

function next(edge) {
  return edge % 3 === 2 ? edge - 2 : edge + 1;
}

// Every edge must have exactly two faces, traversed in opposite directions.
// At each vertex, walking around those faces must form a single fan.
function adjacency(ids) {
  const twins = new Int32Array(ids.length).fill(-1);
  const edges = new Map();
  for (let i = 0; i < ids.length; i++) {
    const a = ids[i], b = ids[next(i)];
    check(a !== b, "Degenerate triangle with a repeated vertex.");
    const key = Math.min(a, b) * ids.length + Math.max(a, b);
    const other = edges.get(key);
    if (other === undefined) {
      check(edges.size < ids.length / 2, "Open mesh. Close every boundary edge before printing.");
      edges.set(key, i);
    } else {
      check(twins[other] === -1, "Non-manifold edge shared by more than two faces.");
      check(ids[other] === b, "Inconsistent winding between adjacent faces.");
      twins[i] = other;
      twins[other] = i;
    }
  }
  check(!twins.includes(-1), "Open mesh. Close every boundary edge before printing.");
  const seen = new Uint8Array(ids.length), fans = new Uint8Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    if (seen[i]) continue;
    check(!fans[ids[i]], "Non-manifold vertex. Separate shells that touch at one point.");
    fans[ids[i]] = 1;
    for (let j = i; !seen[j]; j = next(twins[j])) seen[j] = 1;
  }
  return twins;
}

function facet(x, y, z, bx, by, bz, cx, cy, cz, ox, oy, oz) {
  const u = bx - x, v = by - y, w = bz - z;
  const a = cx - x, b = cy - y, c = cz - z;
  const nx = v*c - w*b, ny = w*a - u*c, nz = u*b - v*a;
  const length = Math.hypot(nx, ny, nz);
  check(length > 1e-10, "Degenerate triangle with no printable area.");
  return { nx, ny, nz, length, volume: (x - ox)*nx + (y - oy)*ny + (z - oz)*nz };
}

// Validate both the unrounded geometry and the actual output bytes. Rounding
// can collapse a thin face, flip its winding or give a flat one phantom volume.
// Use a local origin per shell so a large solid cannot hide an inverted one.
function measure(stl, twins, points) {
  const seen = new Uint8Array(twins.length / 3);
  let components = 0, volumeMm3 = 0;
  for (let face = 0; face < seen.length; face++) {
    if (seen[face]) continue;
    components++;
    let sixVolume = 0, original = 0, magnitude = 0;
    const origin = 84 + 50 * face + 12;
    const ox = stl.readFloatLE(origin), oy = stl.readFloatLE(origin + 4), oz = stl.readFloatLE(origin + 8);
    const stack = [face];
    seen[face] = 1;
    while (stack.length) {
      const current = stack.pop();
      const p = 84 + 50 * current + 12;
      const i = current * 9;
      const source = facet(
        points[i], points[i+1], points[i+2], points[i+3], points[i+4], points[i+5],
        points[i+6], points[i+7], points[i+8], points[9*face], points[9*face+1], points[9*face+2],
      );
      const { nx, ny, nz, length, volume } = facet(
        stl.readFloatLE(p), stl.readFloatLE(p + 4), stl.readFloatLE(p + 8),
        stl.readFloatLE(p + 12), stl.readFloatLE(p + 16), stl.readFloatLE(p + 20),
        stl.readFloatLE(p + 24), stl.readFloatLE(p + 28), stl.readFloatLE(p + 32), ox, oy, oz,
      );
      check(nx*source.nx + ny*source.ny + nz*source.nz > 0, "Triangle winding changes at STL precision.");
      stl.writeFloatLE(nx / length, p - 12);
      stl.writeFloatLE(ny / length, p - 8);
      stl.writeFloatLE(nz / length, p - 4);
      sixVolume += volume;
      original += source.volume;
      magnitude += Math.abs(source.volume);
      for (let j = 0; j < 3; j++) {
        const neighbor = Math.floor(twins[3*current+j] / 3);
        if (!seen[neighbor]) {
          seen[neighbor] = 1;
          stack.push(neighbor);
        }
      }
    }
    check(sixVolume > 0 && original > Math.max(1e-10, magnitude * 1e-12),
      "Inverted winding or zero volume. Orient each closed shell outward.");
    volumeMm3 += sixVolume / 6;
  }
  return { volumeMm3, components };
}

export function prepareGeometry(glbBytes, { scalePermille, orientation }) {
  check(Number.isInteger(scalePermille) && scalePermille >= 100 && scalePermille <= 3000,
    "Use an integer scale between 100 and 3000 permille.");
  check(orientation === "upright" || orientation === "on-back", "Choose upright or on-back orientation.");
  const { points, min, max } = readGeometry(glbBytes, scalePermille, orientation);
  const triangles = points.length / 9;
  const stl = Buffer.alloc(84 + 50 * triangles);
  stl.writeUInt32LE(triangles, 80);
  const { ids, sizeMm } = place(points, min, max, stl);
  const measurements = measure(stl, adjacency(ids), points);
  checkIntersections(points, stl, ids);
  return { stl, sizeMm, triangles, ...measurements };
}
