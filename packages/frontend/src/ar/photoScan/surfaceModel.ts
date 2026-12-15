import { parseGlb } from "../glb";
import { MAX_MODEL_BYTES } from "../modelFile";
import { packScan } from "./model";
import { scanSurfaces } from "./surfaces";
import { VIEW_COUNT } from "./types";

// Only the two fresh capture paths feed this worker. The photo builder and
// the native Object Capture converter both emit tightly packed XYZ vectors,
// normals and uint32 indices. Leave unfamiliar layouts and existing files alone.
export function groupScanSurfaces(bytes: Uint8Array<ArrayBuffer>) {
  const { doc, binary } = parseGlb(bytes);
  const node = doc.nodes[0];
  const primitive = doc.meshes[0]?.primitives[0];
  if (doc.asset.generator !== "Instafy" || doc.nodes.length !== 1 || node.mesh !== 0 ||
      !(node.extras?.silhouetteViews === VIEW_COUNT || node.extras?.objectCapture) ||
      doc.meshes.length !== 1 || doc.meshes[0].primitives.length !== 1 ||
      primitive.attributes.POSITION !== 0 || primitive.attributes.NORMAL !== 1 || primitive.indices !== 2 ||
      Object.keys(primitive.attributes).length !== 2 || doc.accessors.length !== 3 ||
      doc.bufferViews.length !== 3 || doc.accessors[0].count !== doc.accessors[1].count) return bytes;
  const start = binary.byteOffset + 8;
  let length = 0;
  for (const [i, accessor] of doc.accessors.entries()) {
    const view = doc.bufferViews[i];
    if (accessor.bufferView !== i || accessor.byteOffset || accessor.normalized || view.byteStride ||
        (view.byteOffset ?? 0) !== length || accessor.type !== (i === 2 ? "SCALAR" : "VEC3") ||
        accessor.componentType !== (i === 2 ? 5125 : 5126) ||
        view.byteLength !== accessor.count * (i === 2 ? 4 : 12)) return bytes;
    length += view.byteLength;
  }
  if (start % 4 || length !== binary.byteLength - 8) return bytes;
  const count = doc.accessors[0].count;
  const positions = new Float32Array(bytes.buffer, start, count * 3);
  const normals = new Float32Array(bytes.buffer, start + positions.byteLength, count * 3);
  const indices = new Uint32Array(bytes.buffer, start + positions.byteLength * 2, doc.accessors[2].count);
  const surfaces = scanSurfaces(positions, normals, indices);
  if (!surfaces) return bytes;

  // A shared full-size vertex buffer gets duplicated for every mesh in USDZ.
  // Copy only referenced vertices, keeping seam coordinates and normals exact.
  const chunks: ArrayBufferView[] = [];
  const bufferViews = [];
  const accessors = [];
  const meshes = [];
  const nodes = [];
  const local = new Int32Array(count);
  const source = new Uint32Array(count);
  let byteLength = 0;
  for (const surface of surfaces) {
    local.fill(-1);
    let used = 0;
    const remapped = surface.indices;
    for (let i = 0; i < remapped.length; i++) {
      const index = remapped[i];
      if (local[index] === -1) {
        source[used] = index;
        local[index] = used++;
      }
      remapped[i] = local[index];
    }
    if (byteLength + used * 24 + remapped.byteLength > MAX_MODEL_BYTES) return bytes;
    const xyz = new Float32Array(used * 3);
    const normal = new Float32Array(used * 3);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < used; i++) {
      for (let d = 0; d < 3; d++) {
        const offset = source[i] * 3 + d;
        const value = positions[offset];
        xyz[i * 3 + d] = value;
        normal[i * 3 + d] = normals[offset];
        min[d] = Math.min(min[d], value);
        max[d] = Math.max(max[d], value);
      }
    }
    const first = chunks.length;
    for (const [i, chunk] of [xyz, normal, remapped].entries()) {
      chunks.push(chunk);
      bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: chunk.byteLength, target: i === 2 ? 34963 : 34962 });
      byteLength += chunk.byteLength;
      accessors.push({
        bufferView: first + i, componentType: i === 2 ? 5125 : 5126, count: i === 2 ? remapped.length : used,
        type: i === 2 ? "SCALAR" : "VEC3", ...(i === 0 && { min, max }),
      });
    }
    nodes.push({ name: surface.name, mesh: meshes.length });
    meshes.push({ primitives: [{ ...primitive, attributes: { POSITION: first, NORMAL: first + 1 }, indices: first + 2 }] });
  }
  const parent = { ...node, mesh: undefined, children: nodes.map((_, i) => i + 1) };
  const grouped = { ...doc, nodes: [parent, ...nodes], meshes, accessors, bufferViews, buffers: [{ byteLength }] };
  // The original capture is still usable even when the extra metadata or
  // duplicated seam vertices would exceed the model limit.
  return packScan(grouped, chunks, bytes);
}
