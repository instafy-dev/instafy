import { checkSize } from "./modelFile";

interface Node {
  name?: string;
  mesh?: number;
  children?: number[];
  scale?: number[];
  rotation?: number[];
  extras?: { note?: string; silhouetteViews?: number; objectCapture?: boolean };
}

interface Document {
  asset: { version: string; generator?: string };
  scenes: { nodes: number[] }[];
  scene?: number;
  nodes: Node[];
  meshes: { primitives: { attributes: { POSITION: number; NORMAL?: number }; indices?: number; mode?: number }[] }[];
  accessors: { count: number; bufferView: number; type: string; componentType: number; byteOffset?: number; normalized?: boolean }[];
  buffers: { byteLength: number }[];
  bufferViews: { byteOffset?: number; byteLength: number; buffer: number; byteStride?: number }[];
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error("Unsupported GLB. Choose a self-contained, static triangle model.");
}

// Restrict both the browser loader and the hand-off to native AR to one
// embedded scene. File size alone doesn't bound a cyclic or instanced graph.
export function parseGlb(bytes: Uint8Array) {
  checkSize(bytes.length);
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const uint = (offset: number) => header.getUint32(offset, true);
  requireValid(bytes.length >= 32 && uint(0) === 0x46546c67 && uint(4) === 2 && uint(8) === bytes.length);
  const length = uint(12);
  const bin = length + 28;
  requireValid(length <= 2 * 1024 * 1024 && bin < bytes.length && length % 4 === 0 &&
    uint(16) === 0x4e4f534a && uint(bin - 4) === 0x004e4942 && uint(bin - 8) === bytes.length - bin);
  const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, bin - 8));
  const unsupported = new Set(["uri", "extensions", "extensionsRequired", "extensionsUsed", "sparse", "animations",
    "skins", "targets", "__proto__", "constructor", "prototype"]);
  const doc: Document = JSON.parse(json, (key, value) => {
    requireValid(!unsupported.has(key) && (typeof value !== "number" || Number.isFinite(value)));
    return value;
  });
  const size = doc.buffers[0].byteLength;
  requireValid(doc.asset.version === "2.0" && doc.buffers.length === 1 && Number.isInteger(size) &&
    size <= bytes.length - bin && size >= bytes.length - bin - 3 &&
    doc.scenes.length === 1 && (doc.scene ?? 0) === 0 && doc.nodes.length <= 2048);
  let total = 0;
  for (const view of doc.bufferViews) {
    const start = view.byteOffset ?? 0;
    requireValid(view.buffer === 0 && Number.isInteger(start) && start >= 0 &&
      Number.isInteger(view.byteLength) && view.byteLength > 0 && start + view.byteLength <= size);
    total += view.byteLength;
  }
  requireValid(total <= 32 * 1024 * 1024);
  for (const a of doc.accessors) {
    requireValid(Number.isInteger(a.count) && a.count > 0 && Number.isInteger(a.bufferView) &&
      a.count <= doc.bufferViews[a.bufferView].byteLength);
  }
  const seen = new Set<number>();
  let triangles = 0;
  function visit(index: number, depth: number) {
    requireValid(depth <= 64 && Number.isInteger(index) && !seen.has(index));
    seen.add(index);
    const node = doc.nodes[index];
    if (node.mesh !== undefined) {
      for (const p of doc.meshes[node.mesh].primitives) {
        const vertices = doc.accessors[p.attributes.POSITION].count;
        const count = p.indices === undefined ? vertices : doc.accessors[p.indices].count;
        triangles += count / 3;
        requireValid((p.mode ?? 4) === 4 && count % 3 === 0 && triangles <= 1_000_000);
      }
    }
    node.children?.forEach(child => visit(child, depth + 1));
  }
  doc.scenes[0].nodes.forEach(root => visit(root, 0));
  requireValid(triangles > 0 && seen.size === doc.nodes.length);
  return { doc, binary: bytes.subarray(bin - 8) };
}

export interface Edit {
  percent: number;
  yaw: number;
  note: string;
}

export const initialEdit: Edit = { percent: 100, yaw: 0, note: "" };

export function editedGlb(bytes: Uint8Array<ArrayBuffer>, edit: Edit) {
  const half = edit.yaw * Math.PI / 360;
  return transformedGlb(bytes, edit.percent / 100, [0, Math.sin(half), 0, Math.cos(half)], edit.note.trim());
}

// One parent in metres preserves the original scene hierarchy, materials,
// annotations and binary chunk. A no-op still validates the input.
export function transformedGlb(
  bytes: Uint8Array<ArrayBuffer>, scale: number, rotation: [number, number, number, number], note = "",
) {
  const { doc, binary } = parseGlb(bytes);
  if (scale === 1 && !note && rotation.every((value, i) => value === (i === 3 ? 1 : 0))) return bytes;
  const roots = doc.scenes[0].nodes;
  doc.scenes[0].nodes = [doc.nodes.length];
  doc.nodes.push({
    children: roots,
    scale: [scale, scale, scale],
    rotation,
    ...(note && { extras: { note } }),
  });
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const length = Math.ceil(json.byteLength / 4) * 4;
  checkSize(20 + length + binary.length);
  const next = new Uint8Array(20 + length + binary.length);
  next.set(bytes.subarray(0, 20));
  const header = new DataView(next.buffer);
  header.setUint32(8, next.byteLength, true);
  header.setUint32(12, length, true);
  next.set(json, 20);
  next.fill(32, 20 + json.length, 20 + length);
  next.set(binary, 20 + length);
  parseGlb(next);
  return next;
}
