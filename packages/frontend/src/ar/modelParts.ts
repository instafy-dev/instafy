import {
  DoubleSide, Group, Mesh, Raycaster, ShaderMaterial, Vector2,
  type Object3D, type PerspectiveCamera,
} from "three";
import type { GLTFParser } from "three/addons/loaders/GLTFLoader.js";
import type { parseGlb } from "./glb";

export type ModelPart = { nodeIndex: number; label: string };
export type PartPick = ModelPart | "reselect" | null;
/** A restored part-bound draft cannot switch to the whole model. */
export type PartFocus = { prompt?: "checking" | "reselect"; required: boolean };

type Nodes = ReturnType<typeof parseGlb>["doc"]["nodes"];

function partLabel(node: Nodes[number], index: number) {
  const name = typeof node.name === "string" && node.name.trim().replace(/ +/g, " ");
  return name && name.length <= 48 && /\p{L}/u.test(name) && !/[a-z0-9_-]{20,}/i.test(name) &&
    /^[\p{L}\p{M}\p{N} _.,’'&()—–-]+$/u.test(name)
    ? name : "Part " + (index + 1);
}

// A GLB node can expand into a group of primitive meshes, reuse another
// node's mesh, or have children with meshes of their own. Use the closest
// associated node, never a mesh index, generated object name or draw order.
export function collectParts(model: Group, nodes: Nodes, associations: GLTFParser["associations"]) {
  const byMesh = new Map<Mesh, ModelPart>();
  const byIndex = new Map<number, ModelPart>();
  model.traverseVisible(mesh => {
    if (!(mesh instanceof Mesh)) return;
    for (let parent: Object3D | null = mesh; parent; parent = parent.parent) {
      const nodeIndex = associations.get(parent)?.nodes;
      if (nodeIndex === undefined) continue;
      if (nodes[nodeIndex]?.mesh === undefined) return;
      const part = byIndex.get(nodeIndex) ?? { nodeIndex, label: partLabel(nodes[nodeIndex], nodeIndex) };
      byIndex.set(nodeIndex, part);
      byMesh.set(mesh, part);
      return;
    }
  });
  const choices = [...byIndex.values()].sort((a, b) => a.nodeIndex - b.nodeIndex);
  const counts = new Map([["Whole model", 1], ["Select again", 1], ["Clear selection", 1]]);
  for (const { label } of choices) counts.set(label, (counts.get(label) ?? 0) + 1);
  for (const part of choices) {
    if (counts.get(part.label)! > 1) part.label += " · " + (part.nodeIndex + 1);
  }
  return { byMesh, choices };
}

function listenForTap(canvas: HTMLCanvasElement, onTap: (event: PointerEvent) => void) {
  let start: PointerEvent | null = null;
  function cancel() { start = null; }
  function down(event: PointerEvent) {
    start = !start && event.isPrimary && event.button === 0 ? event : null;
  }
  function move(event: PointerEvent) {
    if (start && (event.pointerId !== start.pointerId ||
        Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 4)) cancel();
  }
  function up(event: PointerEvent) {
    move(event);
    if (!start) return;
    cancel();
    onTap(event);
  }
  // OrbitControls owns pointer capture. Ignore an entire drag or pinch,
  // even when the last pointer returns to its starting point.
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("lostpointercapture", cancel);
  return () => {
    canvas.removeEventListener("pointerdown", down);
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    canvas.removeEventListener("pointercancel", cancel);
    canvas.removeEventListener("lostpointercapture", cancel);
  };
}

export function mountPartPicker(
  canvas: HTMLCanvasElement, camera: PerspectiveCamera, model: Group,
  parts: ReturnType<typeof collectParts>, onPick: (part: PartPick) => void,
) {
  const stop = listenForTap(canvas, event => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const point = new Vector2(
      2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height,
    );
    const ray = new Raycaster();
    ray.setFromCamera(point, camera);
    const hit = ray.intersectObject(model)[0];
    if (!hit) return onPick(null);
    const part = hit.object instanceof Mesh && parts.byMesh.get(hit.object);
    onPick(part || "reselect");
  });

  // Screen-space hatching leaves the actual color visible at every zoom.
  // Keep the overlay outside the exported model and share its geometry.
  const overlay = new Group();
  const material = new ShaderMaterial({
    uniforms: { pixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) } },
    vertexShader: `void main() {
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
    fragmentShader: `uniform float pixelRatio;
      void main() {
        float stripe = mod((gl_FragCoord.x - gl_FragCoord.y) / pixelRatio, 13.0);
        float light = 1.0 - smoothstep(0.35, 1.45, abs(stripe - 2.0));
        float dark = 1.0 - smoothstep(0.35, 1.45, abs(stripe - 3.8));
        gl_FragColor = vec4(mix(vec3(0.06, 0.22, 0.4), vec3(1.0), light), 0.8 * light + 0.6 * dark);
      }`,
    transparent: true, depthWrite: false, side: DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  const highlights = new Map<Mesh, Mesh>();
  function sync() {
    if (!highlights.size) return;
    model.updateWorldMatrix(true, true);
    for (const [mesh, tint] of highlights) tint.matrix.copy(mesh.matrixWorld);
  }
  return {
    overlay,
    sync,
    select(index: number | null) {
      overlay.clear();
      highlights.clear();
      if (index === null) return;
      for (const [mesh, part] of parts.byMesh) {
        if (part.nodeIndex !== index) continue;
        const tint = new Mesh(mesh.geometry, material);
        tint.matrixAutoUpdate = false;
        highlights.set(mesh, tint);
        overlay.add(tint);
      }
      sync();
    },
    dispose() {
      stop();
      material.dispose();
      overlay.removeFromParent();
    },
  };
}
