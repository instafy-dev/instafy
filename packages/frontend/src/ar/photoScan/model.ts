import { BufferAttribute, BufferGeometry } from "three";
import { checkSize, MAX_MODEL_BYTES } from "../modelFile";
import { MAX_HEIGHT_MM, MIN_HEIGHT_MM, VIEW_COUNT, type ScanMesh } from "./types";

// Height sets the scale. Other measurements check the reconstructed geometry
// without stretching individual axes to fit an inconsistent capture.
function mismatch(actual: number, measured?: number) {
  return measured !== undefined && (!Number.isFinite(measured) || measured <= 0 ||
    Math.abs(actual - measured) > Math.max(2, measured * 0.1));
}

/** Create a self-contained, untextured GLB. No camera data or source photos
 * cross the boundary to the GLB editor, workspace or AR viewer. */
export function scanGlb({ positions, indices }: ScanMesh, heightMm: number, widthMm?: number, depthMm?: number) {
  const invalid = "Couldn’t build a solid shape. Check the outlines and try again.";
  if (!(positions instanceof Float32Array) || !(indices instanceof Uint32Array)) throw new Error(invalid);
  const count = positions.length / 3;
  if (!Number.isInteger(count) || count < 4 || indices.length < 12 || indices.length % 3 ||
      indices.some(i => i >= count) || !positions.every(Number.isFinite)) throw new Error(invalid);
  const length = positions.byteLength * 2 + indices.byteLength;
  checkSize(28 + length);
  // Bounding boxes include all positions. The viewer only draws indexed
  // triangles, so an unused outlier could otherwise pass a measurement check.
  const used = new Uint8Array(count);
  for (const index of indices) used[index] = 1;
  if (used.includes(0)) throw new Error(invalid);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const size = box.max.clone().sub(box.min).multiplyScalar(1000);
  if (size.x <= 0 || size.z <= 0 || !Number.isFinite(heightMm) || heightMm < MIN_HEIGHT_MM ||
      heightMm > MAX_HEIGHT_MM || Math.abs(size.y - heightMm) > 0.1) throw new Error(invalid);
  if (mismatch(size.x, widthMm)) {
    throw new Error("The scan looks " + Math.round(size.x) + " mm wide. Check the front view, height and width.");
  }
  if (mismatch(size.z, depthMm)) {
    throw new Error("Estimated depth is " + Math.round(size.z * 100) / 100 +
      " mm. Check the measurements or retake Right (3) and Left (7) straight on.");
  }
  geometry.computeVertexNormals();
  const normals = geometry.getAttribute("normal").array;
  if (!normals.every(Number.isFinite)) throw new Error(invalid);
  const doc = {
    asset: { version: "2.0", generator: "Instafy" },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Scanned object", mesh: 0, extras: { silhouetteViews: VIEW_COUNT } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.09, 0.36, 0.46, 1], metallicFactor: 0, roughnessFactor: 0.68 } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: "VEC3", min: box.min.toArray(), max: box.max.toArray() },
      { bufferView: 1, componentType: 5126, count, type: "VEC3" },
      { bufferView: 2, componentType: 5125, count: indices.length, type: "SCALAR" },
    ],
    buffers: [{ byteLength: length }],
    bufferViews: [
      { buffer: 0, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength * 2, byteLength: indices.byteLength, target: 34963 },
    ],
  };
  return packScan(doc, [positions, normals, indices]);
}

export function packScan(doc: object, arrays: ArrayBufferView[], fallback?: Uint8Array<ArrayBuffer>) {
  const length = arrays.reduce((sum, array) => sum + array.byteLength, 0);
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const padded = Math.ceil(json.byteLength / 4) * 4;
  const start = padded + 28;
  if (fallback && start + length > MAX_MODEL_BYTES) return fallback;
  checkSize(start + length);
  const bytes = new Uint8Array(start + length);
  const header = new DataView(bytes.buffer);
  const uint = (offset: number, value: number) => header.setUint32(offset, value, true);
  uint(0, 0x46546c67);
  uint(4, 2);
  uint(8, bytes.byteLength);
  uint(12, padded);
  uint(16, 0x4e4f534a);
  bytes.set(json, 20);
  bytes.fill(32, 20 + json.byteLength, 20 + padded);
  uint(start - 8, length);
  uint(start - 4, 0x004e4942);
  let offset = start;
  for (const array of arrays) {
    bytes.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
    offset += array.byteLength;
  }
  return bytes;
}
