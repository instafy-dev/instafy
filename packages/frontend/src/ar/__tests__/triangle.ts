export function triangle(overrides = {}) {
  const values = new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0]);
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: values.byteLength }], bufferViews: [{ buffer: 0, byteLength: values.byteLength }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3, min: [0,0,0], max: [2,1,0] }],
    ...overrides,
  }));
  const size = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(28 + size + values.byteLength);
  bytes.fill(32);
  new Uint32Array(bytes.buffer).set([0x46546c67, 2, bytes.length, size, 0x4e4f534a]);
  bytes.set(json, 20);
  new Uint32Array(bytes.buffer, 20 + size).set([values.byteLength, 0x004e4942]);
  new Float32Array(bytes.buffer, 28 + size).set(values);
  return bytes;
}
