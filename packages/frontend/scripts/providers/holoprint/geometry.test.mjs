import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareGeometry } from "./geometry.mjs";
import { fixture, vertices, faces } from "./fixtures.mjs";

const upright = { scalePermille: 1000, orientation: "upright" };
function readTriple(bytes, offset) {
  return [0, 4, 8].map(i => bytes.readFloatLE(offset + i));
}

test("binary STL in bed coordinates, centered XY, grounded Z, with outward unit normals", () => {
  for (const [orientation, size, firstNormal] of [
    ["on-back", [100, 80, 20], [0, 0, -1]],
    ["upright", [100, 20, 80], [0, 1, 0]],
  ]) {
    const options = { ...upright, orientation };
    const { stl, sizeMm, volumeMm3, triangles, components } = prepareGeometry(fixture(), options);
    assert.deepEqual(sizeMm, size);
    assert.equal(triangles, 4);
    assert.equal(components, 1);
    assert.ok(Math.abs(volumeMm3 - 160000 / 6) < 1e-6);
    assert.equal(stl.length, 84 + 50 * 4);
    assert.equal(stl.readUInt32LE(80), 4);
    assert.deepEqual(readTriple(stl, 84).map(n => n || 0), firstNormal);
    const points = [];
    for (let p = 84; p < stl.length; p += 50) {
      assert.ok(Math.abs(Math.hypot(...readTriple(stl, p)) - 1) < 1e-6);
      for (let i = 1; i <= 3; i++) points.push(readTriple(stl, p + i * 12));
      assert.equal(stl.readUInt16LE(p + 48), 0);
    }
    const min = size.map((_, i) => Math.min(...points.map(p => p[i])));
    const max = size.map((_, i) => Math.max(...points.map(p => p[i])));
    assert.deepEqual(min, [-size[0] / 2, -size[1] / 2, 0]);
    assert.deepEqual(max, [size[0] / 2, size[1] / 2, size[2]]);
    for (const variation of [{ indexed: false }, { indexBytes: 2 }, { indexBytes: 4 }]) {
      assert.deepEqual(stl, prepareGeometry(fixture(variation), options).stl);
    }
  }
});

test("compose nested matrix, rotation and scale, ignore accessor bounds, then apply print scale once", () => {
  const input = fixture({ change(doc) {
    doc.nodes[0].matrix = [2,0,0,0, 0,1,0,0, 0,0,1,0, 1,2,3,1];
    doc.nodes.push({ children: [0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], scale: [1, 3, 1] });
    doc.scenes[0].nodes = [1];
    doc.accessors[0].max = [1e9, 1e9, 1e9];
  } });
  const result = prepareGeometry(input, { ...upright, scalePermille: 1250 });
  assert.deepEqual(result.sizeMm, [300, 25, 250]);
  assert.ok(Math.abs(result.volumeMm3 - 312500) < 1e-4);
});

test("verify winding per shell even when net signed volume is positive", () => {
  const pair = scale => fixture({ change(doc) {
    doc.nodes.push({ mesh: 0, translation: [0.2, 0, 0], scale: [scale, 0.5, 0.5] });
    doc.scenes[0].nodes.push(1);
  } });
  const result = prepareGeometry(pair(0.5), upright);
  assert.equal(result.components, 2);
  assert.ok(Math.abs(result.volumeMm3 - 30000) < 0.01);
  assert.throws(() => prepareGeometry(pair(-0.5), upright), /inverted/i);
});

test("closed edges alone are insufficient when distinct shells touch at a single vertex", () => {
  const input = fixture({ change(doc) {
    doc.nodes.push({ mesh: 0, translation: [Math.fround(0.1), 0, 0] });
    doc.scenes[0].nodes.push(1);
  } });
  assert.throws(() => prepareGeometry(input, upright), /non-manifold vertex/i);
});

// Replace the bottom face of a 125 mm tetrahedron with three faces meeting
// at the tip of a dent. Every pair of faces shares at least one vertex.
const tetrahedron = [[0, 0, 0], [1/8, 0, 0], [0, 1/8, 0], [0, 0, 1/8]];
function dent(tip, indexed = true) {
  return fixture({
    points: [...tetrahedron, tip], indexed,
    triangles: [[0, 1, 3], [1, 2, 3], [2, 0, 3], [1, 0, 4], [2, 1, 4], [0, 2, 4]],
  });
}

test("a concave dent can share vertices but cannot pierce, touch or overlap a neighbor", () => {
  for (const [orientation, indexed] of [["upright", true], ["on-back", false]]) {
    const prepare = tip => prepareGeometry(dent(tip, indexed), { ...upright, orientation });
    assert.equal(prepare([1/32, 1/32, 1/32]).components, 1);
    // The opposite face lies on x + y + z = 1/8. Edge 0–4 crosses it, then just touches it.
    assert.throws(() => prepare([1/16, 1/32, 1/16]), /intersect/i);
    assert.throws(() => prepare([1/32, 1/32, 1/16]), /intersect/i);
    // Both triangles incident to edge 0–1 occupy the same side of it in the y = 0 plane.
    assert.throws(() => prepare([1/32, 0, 1/32]), /intersect/i);
  }
});

test("a near-coplanar fold retains its side even at very small coordinates", () => {
  // With Y up, this offset above the bed survives STL conversion. Its sign
  // decides whether the bottom of the dent folds through the y = 0 wall.
  const gap = 2 ** -120;
  assert.equal(prepareGeometry(dent([1/32, gap, 1/32]), upright).components, 1);
  assert.throws(() => prepareGeometry(dent([1/32, -gap, 1/32]), upright), /intersect/i);
});

test("a gap must exist both before and after rounding the STL vertices", () => {
  // Both tips lie inside the shell in the GLB. Centering in mm rounds the
  // closer tip onto the opposite face at [-54.6875, 0, 54.6875] in the STL.
  const prepare = gap => prepareGeometry(dent([1/128 - gap, 7/128, 1/16]), upright);
  assert.equal(prepare(2 ** -26).components, 1);
  assert.throws(() => prepare(2 ** -31), /intersect/i);
  // Moving along the face keeps the original tip on it but opens a gap in the STL.
  const step = 2 ** -27;
  assert.throws(() => prepareGeometry(dent([1/128 - step, 7/128, 1/16 + step]), upright), /intersect/i);
});

test("check for contact between faces with no common vertex IDs", () => {
  const pair = (translation, scale = [0.25, 0.25, 0.25]) => prepareGeometry(fixture({
    points: tetrahedron,
    change(doc) {
      doc.nodes.push({ mesh: 0, translation, scale });
      doc.scenes[0].nodes.push(1);
    },
  }), upright);
  assert.equal(pair([3/32, 1/32, 1/32]).components, 2);
  assert.throws(() => pair([3/64, 1/32, 1/32]), /intersect/i); // Piercing.
  assert.throws(() => pair([1/16, 1/32, 1/32]), /intersect/i); // A vertex on a face.
  assert.throws(() => pair([3/64, 0, 0], [0.25, -0.25, -0.25]), /intersect/i); // Collinear edges.
});

test("refuse gaps, non-manifold edges, flipped faces and degenerate triangles", () => {
  const check = (triangles, expected) => assert.throws(() => prepareGeometry(fixture({ triangles }), upright), expected);
  check(faces.slice(1), /open/i);
  check([...faces, faces[0]], /non-manifold edge/i);
  check([[0, 1, 2], ...faces.slice(1)], /inconsistent winding/i);
  check([[0, 0, 1], ...faces.slice(1)], /degenerate/i);
  // This face appears to have positive area after the rotation rounds to Float32.
  const flat = fixture({
    points: [vertices[0], [0.1, 0.08, 0], [0.05, 0.04, 0], vertices[3]],
    change(doc) { doc.nodes[0].rotation = [0, Math.sin(0.2), 0, Math.cos(0.2)]; },
  });
  assert.throws(() => prepareGeometry(flat, upright), /degenerate/i);
});

test("never weld an actual gap just because STL float precision would conceal it", () => {
  const input = fixture({ indexed: false, change(_, bin) { bin.writeFloatLE(1e-11, 0); } });
  assert.throws(() => prepareGeometry(input, upright), /precision/i);
});

test("reject malformed GLB, bad references, invalid positions and unsupported payloads", () => {
  assert.throws(() => prepareGeometry(fixture().subarray(0, -4), upright));
  assert.throws(() => prepareGeometry(Buffer.alloc(12 * 1024 * 1024 + 1), upright));
  for (const change of [
    d => d.buffers[0].uri = "remote.bin",
    d => d.animations = [{}],
    d => d.accessors[0].sparse = {},
    d => d.extensionsUsed = ["KHR_mesh_quantization"],
    d => d.meshes[0].primitives[0].mode = 5,
    d => d.nodes[0].children = [0],
    d => d.nodes[0].rotation = [2, 2, 2, 2],
    d => d.nodes[0].scale = [200, 1, 1],
    d => d.nodes[0].scale = [0, 1, 1],
    d => d.accessors[0].normalized = true,
    d => d.accessors[1].componentType = 5126,
    d => d.accessors[1].bufferView = 9,
    d => d.bufferViews[0].byteLength = 1000000,
    d => d.accessors[0].byteOffset = 16,
    d => d.accessors[1].count = 11,
    (_, bin) => bin.writeFloatLE(NaN),
    (_, bin) => bin.writeFloatLE(Infinity),
    (_, bin) => bin.writeUInt8(4, 64),
    d => {
      d.materials = [{ alphaMode: "BLEND" }];
      d.meshes[0].primitives[0].material = 0;
    },
  ]) assert.throws(() => prepareGeometry(fixture({ change }), upright), String(change));
});

test("bound instanced expansion before converting and reject invalid job settings", () => {
  const large = fixture({ triangles: Array(101).fill(faces).flat(), change(doc) {
    doc.nodes = Array.from({ length: 1000 }, () => ({ mesh: 0 }));
    doc.scenes[0].nodes = doc.nodes.map((_, i) => i);
  } });
  assert.throws(() => prepareGeometry(large, upright), /400,000/);
  const input = fixture();
  for (const scalePermille of [99, 3001, 100.1, "1000", NaN]) {
    assert.throws(() => prepareGeometry(input, { ...upright, scalePermille }), /scale/);
  }
  assert.throws(() => prepareGeometry(input, { ...upright, orientation: "sideways" }), /orientation/);
});
