import { createHash } from "node:crypto";

// Opaque synthetic input and output for tests injecting prepareJob. Neither is
// actual geometry or printer instructions.
export function request(bytes = Buffer.from("synthetic model")) {
  const blobOid = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  return {
    source: { originId: "origin-01", path: "models/arch.glb", revision: "a".repeat(40), blobOid },
    printerId: "bench-01",
    settings: {
      scalePermille: 1000, orientation: "upright", layerMicrons: 200,
      infillPercent: 15, supports: false, quantity: 1,
    },
    glbBase64: bytes.toString("base64"),
  };
}

export async function prepareJob() {
  const hash = value => createHash("sha256").update(value).digest("hex");
  const bytes = Buffer.from("synthetic slice");
  return {
    bytes,
    mesh: { sizeMm: [100, 20, 80], triangles: 12, components: 1, volumeMm3: 160000, stlSha256: hash("mesh") },
    report: {
      engine: "Synthetic slicer", profileSha256: hash("profile"), sha256: hash(bytes),
      bytes: bytes.length, layers: 400, estimatedGrams: 55, estimatedTime: "1h 2m",
    },
  };
}

export const vertices = [[0, 0, 0], [0.1, 0, 0], [0, 0.08, 0], [0, 0, 0.02]];
export const faces = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];

// An asymmetric tetrahedron, known volume 100 * 80 * 20 / 6 cubic millimetres.
export function fixture({ points = vertices, triangles = faces, indexed = true, indexBytes = 1, change } = {}) {
  const ids = triangles.flat();
  const positions = indexed ? points : ids.map(id => points[id]);
  const stride = indexed ? 16 : 12;
  const length = positions.length * stride;
  const bin = Buffer.alloc(length + (indexed ? ids.length * indexBytes : 0));
  positions.forEach((point, i) => point.forEach((v, j) => bin.writeFloatLE(v, i * stride + j * 4)));
  const doc = {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: length, byteStride: stride }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.length, type: "VEC3" }],
  };
  if (indexed) {
    ids.forEach((value, i) => bin.writeUIntLE(value, length + i * indexBytes, indexBytes));
    const componentType = { 1: 5121, 2: 5123, 4: 5125 }[indexBytes];
    doc.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: ids.length * indexBytes });
    doc.accessors.push({ bufferView: 1, componentType, count: ids.length, type: "SCALAR" });
    doc.meshes[0].primitives[0].indices = 1;
  }
  change?.(doc, bin);
  const json = Buffer.from(JSON.stringify(doc));
  const size = Math.ceil(json.length / 4) * 4;
  const file = Buffer.alloc(28 + size + Math.ceil(bin.length / 4) * 4);
  file.write("glTF");
  file.writeUInt32LE(2, 4);
  file.writeUInt32LE(file.length, 8);
  file.writeUInt32LE(size, 12);
  file.write("JSON", 16);
  file.fill(32, 20, 20 + size);
  json.copy(file, 20);
  file.writeUInt32LE(file.length - size - 28, size + 20);
  file.write("BIN\0", size + 24);
  bin.copy(file, size + 28);
  return file;
}
