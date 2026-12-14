// A deliberately small GLB subset for the local print provider. No network,
// external resources, client-supplied bounding boxes or renderer required.
const MAX_CORNERS = 400_000 * 3;
const indexBytes = new Map([[5121, 1], [5123, 2], [5125, 4]]);
const unsupported = new Set([
  "uri", "extensions", "extensionsUsed", "extensionsRequired", "sparse", "animations",
  "skins", "skin", "targets", "weights", "images", "textures", "__proto__", "prototype", "constructor",
]);

function check(value, message = "Expected a self-contained, static triangle GLB.") {
  if (!value) throw new Error(message);
}

function decode(file) {
  check(Buffer.isBuffer(file) && file.length >= 32 && file.length <= 12 * 1024 * 1024 &&
    file.readUInt32LE(0) === 0x46546c67 && file.readUInt32LE(4) === 2 &&
    file.readUInt32LE(8) === file.length && file.length % 4 === 0,
    "Choose a binary glTF 2.0 file up to 12 MiB.");
  const length = file.readUInt32LE(12);
  const start = length + 28;
  check(length % 4 === 0 && length <= 1024 * 1024 && start < file.length &&
    file.readUInt32LE(16) === 0x4e4f534a && file.readUInt32LE(start - 4) === 0x004e4942 &&
    file.readUInt32LE(start - 8) === file.length - start, "Invalid or oversized GLB chunks.");

  let doc;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(file.subarray(20, start - 8));
    doc = JSON.parse(json, (key, value) => {
      check(!unsupported.has(key) && (typeof value !== "number" || Number.isFinite(value)));
      return value;
    });
  } catch {
    throw new Error("Invalid GLB metadata or unsupported external, animated or compressed content.");
  }

  const size = doc?.buffers?.[0]?.byteLength;
  const bin = file.subarray(start);
  check(doc?.asset?.version === "2.0" && Array.isArray(doc.buffers) && doc.buffers.length === 1 &&
    Number.isInteger(size) && size > 0 && size <= bin.length && bin.length - size <= 3 &&
    Array.isArray(doc.scenes) && doc.scenes.length === 1 && (doc.scene === undefined || doc.scene === 0) &&
    Array.isArray(doc.nodes) && doc.nodes.length <= 2048 &&
    Array.isArray(doc.bufferViews) && Array.isArray(doc.accessors));
  for (const { buffer, byteOffset = 0, byteLength } of doc.bufferViews) {
    check(buffer === 0 && Number.isInteger(byteOffset) && byteOffset >= 0 &&
      Number.isInteger(byteLength) && byteLength > 0 && byteOffset + byteLength <= size,
    "Invalid GLB buffer range.");
  }
  return { doc, bin };
}

function get(list, index) {
  check(Array.isArray(list) && Number.isInteger(index) && index >= 0 && index < list.length &&
    list[index] && typeof list[index] === "object", "Invalid GLB reference.");
  return list[index];
}

// Validate each attribute once, including unused positions and normals. Bound
// overlapping accessor ranges as well as the physical file size.
function streams(doc, bin) {
  let total = 0;
  return doc.accessors.map(({ bufferView, componentType, type, count, byteOffset = 0, normalized = false }) => {
    const view = get(doc.bufferViews, bufferView);
    const indices = type === "SCALAR";
    const width = indices ? indexBytes.get(componentType) : 12;
    check(normalized === false && (indices ? width : type === "VEC3" && componentType === 5126),
      "Use floating-point positions and unsigned triangle indices.");
    const { byteOffset: base = 0, byteStride: stride = width } = view;
    const alignment = indices ? width : 4;
    check(Number.isInteger(count) && count > 0 && count <= MAX_CORNERS &&
      Number.isInteger(byteOffset) && byteOffset >= 0 && byteOffset % alignment === 0 && base % alignment === 0 &&
      Number.isInteger(stride) && stride >= width && stride <= 252 && (indices ? stride === width : stride % 4 === 0) &&
      byteOffset + (count - 1) * stride + width <= view.byteLength, "Invalid GLB attribute or index range.");
    total += count * width;
    check(total <= 32 * 1024 * 1024, "Too much overlapping GLB data.");
    const offset = base + byteOffset;
    if (!indices) {
      for (let i = 0; i < count; i++) {
        const p = offset + i * stride;
        check(Number.isFinite(bin.readFloatLE(p)) && Number.isFinite(bin.readFloatLE(p + 4)) &&
          Number.isFinite(bin.readFloatLE(p + 8)), "Non-finite model coordinates or normals.");
      }
    }
    return { offset, stride, count, indices };
  });
}

function vector(values, size) {
  check(Array.isArray(values) && values.length === size && values.every(Number.isFinite), "Invalid GLB transform.");
  return values;
}

// Column-major glTF transform. Apply local scale, rotation, then translation.
function localMatrix({ matrix, rotation, scale, translation }) {
  if (matrix !== undefined) {
    check(rotation === undefined && scale === undefined && translation === undefined);
    vector(matrix, 16);
    check(matrix[3] === 0 && matrix[7] === 0 && matrix[11] === 0 && matrix[15] === 1);
    return matrix;
  }
  const q = rotation === undefined ? [0, 0, 0, 1] : vector(rotation, 4);
  const length = Math.hypot(...q);
  check(Math.abs(length - 1) < 0.0001, "Invalid GLB rotation.");
  const [x, y, z, w] = q.map(value => value / length);
  const [a, b, c] = scale === undefined ? [1, 1, 1] : vector(scale, 3);
  const t = translation === undefined ? [0, 0, 0] : vector(translation, 3);
  return [
    a*(1-2*(y*y+z*z)), a*2*(x*y+w*z), a*2*(x*z-w*y), 0,
    b*2*(x*y-w*z), b*(1-2*(x*x+z*z)), b*2*(y*z+w*x), 0,
    c*2*(x*z+w*y), c*2*(y*z-w*x), c*(1-2*(x*x+y*y)), 0,
    ...t, 1,
  ];
}

function compose(parent, local) {
  const out = Array(16).fill(0);
  for (let i = 0; i < 16; i++) {
    const row = i % 4, columnStart = i - row;
    for (let j = 0; j < 4; j++) out[i] += parent[4*j + row] * local[columnStart + j];
  }
  // A collapsed transform can acquire phantom volume during STL rounding.
  const [a, b, c, , d, e, f, , g, h, k] = out;
  const det = a*(e*k - f*h) - d*(b*k - c*h) + g*(b*f - c*e);
  const norm = Math.hypot(a, b, c) * Math.hypot(d, e, f) * Math.hypot(g, h, k);
  check(Number.isFinite(det) && Math.abs(det) > norm * 1e-12, "Collapsed GLB transform.");
  return vector(out, 16);
}

// Bound the expanded scene before allocating or decoding triangle positions.
// One tiny mesh can be referenced by many nodes or many primitives.
function plan(doc, data, root) {
  const batches = [];
  const seen = new Set();
  let corners = 0;
  function visit(ids, parent, depth) {
    check(Array.isArray(ids) && depth <= 64, "Invalid or deeply nested GLB scene.");
    for (const id of ids) {
      check(!seen.has(id), "GLB scene contains a cycle or repeated node.");
      seen.add(id);
      const node = get(doc.nodes, id);
      const world = compose(parent, localMatrix(node));
      if (node.mesh !== undefined) {
        const { primitives } = get(doc.meshes, node.mesh);
        check(Array.isArray(primitives) && primitives.length > 0);
        for (const { mode = 4, attributes, indices, material } of primitives) {
          check(mode === 4 && attributes && Object.keys(attributes).every(k => k === "POSITION" || k === "NORMAL"));
          const pos = get(data, attributes.POSITION);
          const index = indices === undefined ? null : get(data, indices);
          check(!pos.indices && (!index || index.indices));
          if (attributes.NORMAL !== undefined) {
            const normal = get(data, attributes.NORMAL);
            check(!normal.indices && normal.count === pos.count);
          }
          if (material !== undefined) {
            const { alphaMode = "OPAQUE" } = get(doc.materials, material);
            check(alphaMode === "OPAQUE", "Choose an opaque model.");
          }
          const count = index?.count ?? pos.count;
          corners += count;
          check(count % 3 === 0 && corners <= MAX_CORNERS && batches.length < 8192,
            "Expected complete triangles, at most 400,000 faces and 8,192 mesh primitives.");
          batches.push({ world, pos, index, count });
        }
      }
      if (node.children !== undefined) visit(node.children, world, depth + 1);
    }
  }
  visit(doc.scenes[0].nodes, root, 1);
  check(corners > 0 && seen.size === doc.nodes.length, "Empty geometry or unreachable GLB nodes.");
  return { batches, corners };
}

export function readGeometry(file, scalePermille, orientation) {
  const { doc, bin } = decode(file);
  // mm per metre times scalePermille/1000. Rotate Y-up to Z-up without reflection.
  const s = scalePermille;
  const root = orientation === "upright"
    ? [s, 0, 0, 0, 0, 0, s, 0, 0, -s, 0, 0, 0, 0, 0, 1]
    : [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, 0, 0, 0, 1];
  const { batches, corners } = plan(doc, streams(doc, bin), root);
  const points = new Float64Array(corners * 3);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let cursor = 0;
  for (const { world: m, pos, index, count } of batches) {
    for (let i = 0; i < count; i++) {
      const id = index ? bin.readUIntLE(index.offset + i * index.stride, index.stride) : i;
      check(id < pos.count, "Triangle index outside the GLB positions.");
      const at = pos.offset + id * pos.stride;
      const x = bin.readFloatLE(at), y = bin.readFloatLE(at + 4), z = bin.readFloatLE(at + 8);
      for (let j = 0; j < 3; j++) {
        const value = m[j]*x + m[j+4]*y + m[j+8]*z + m[j+12];
        check(Math.abs(value) <= 10_000_000, "Invalid or out-of-range model coordinates.");
        min[j] = Math.min(min[j], value);
        max[j] = Math.max(max[j], value);
        points[cursor++] = value;
      }
    }
  }
  return { points, min, max };
}
