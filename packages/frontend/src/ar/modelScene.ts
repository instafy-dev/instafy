import {
  Box3, Color, DirectionalLight, GridHelper, Group, HemisphereLight, LoadingManager,
  Material, Mesh, PerspectiveCamera, Scene, Texture, Vector3, WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { parseGlb, type Edit } from "./glb";
import { checkSize, SILHOUETTE_VIEWS } from "./modelFile";
import { collectParts, mountPartPicker, type PartPick } from "./modelParts";
import type { ModelCameraLink } from "./useModelCameraLink";

// Only indexed vertices participate in an indexed draw. Unused positions
// must not affect framing, scale readouts or the floor plane.
export function modelBounds(model: Group) {
  const box = new Box3();
  const point = new Vector3();
  model.updateMatrixWorld(true);
  model.traverseVisible(mesh => {
    if (!(mesh instanceof Mesh)) return;
    const { index, attributes: { position } } = mesh.geometry;
    const count = index?.count ?? position.count;
    for (let i = 0; i < count; i++) {
      const vertex = index ? index.getX(i) : i;
      if (!Number.isInteger(vertex) || vertex < 0 || vertex >= position.count) {
        throw new Error("Invalid triangle index.");
      }
      point.fromBufferAttribute(position, vertex).applyMatrix4(mesh.matrixWorld);
      box.expandByPoint(point);
    }
  });
  return box;
}

export async function loadScene(bytes: Uint8Array<ArrayBuffer>) {
  const { doc } = parseGlb(bytes);
  const manager = new LoadingManager();
  manager.setURLModifier(url => {
    if (!url.startsWith("blob:")) throw new Error("External assets are disabled.");
    return url;
  });
  const { scene, parser } = await new GLTFLoader(manager).parseAsync(bytes.buffer, "");
  const model = new Group();
  model.add(scene);
  let radius: number;
  let heightMm: number;
  try {
    const size = modelBounds(model).getSize(new Vector3());
    radius = size.length() / 2;
    heightMm = size.y * 1000;
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("This model has no measurable geometry.");
  } catch (error) {
    disposeModel(model);
    throw error;
  }
  const notes = doc.nodes.flatMap(node => typeof node.extras?.note === "string" ? [node.extras.note] : []);
  const parts = collectParts(model, doc.nodes, parser.associations);
  const fromPhotos = doc.nodes.some(node => node.extras?.silhouetteViews === SILHOUETTE_VIEWS);
  const fromObjectCapture = doc.nodes.some(node => node.extras?.objectCapture === true);
  return { model, radius, notes, parts, fromPhotos, fromObjectCapture, heightMm };
}

export type ModelScene = Awaited<ReturnType<typeof loadScene>>;

export function disposeModel(model: Group) {
  model.traverse(object => {
    if (!(object instanceof Mesh)) return;
    object.geometry.dispose();
    const materials: Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      for (const item of Object.values(material)) {
        if (item instanceof Texture) {
          item.image?.close?.();
          item.dispose();
        }
      }
      material.dispose();
    }
  });
}

function transform(model: Group, edit: Edit) {
  model.scale.setScalar(edit.percent / 100);
  model.rotation.y = edit.yaw * Math.PI / 180;
  model.updateMatrixWorld(true);
}

export async function exportUsdz(scene: ModelScene, edit: Edit) {
  const { USDZExporter } = await import("three/addons/exporters/USDZExporter.js");
  const model = scene.model.clone();
  transform(model, edit);
  const bytes = await new USDZExporter().parseAsync(model, { quickLookCompatible: true });
  checkSize(bytes.length);
  return bytes;
}

/** Pan in framing radii, and the orbit vector in multiples of the fitted distance. */
export type ModelCameraView = {
  target: readonly [number, number, number];
  offset: readonly [number, number, number];
};

// Render on input, resize and resume only. Keep the studio grid and camera outside
// the export hierarchy so they never become part of a saved or placed model.
export function mountView(
  canvas: HTMLCanvasElement, { model, radius, parts }: ModelScene,
  initialCamera?: ModelCameraView | null, cameraLink?: ModelCameraLink,
) {
  const renderer = new WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new Scene();
  scene.background = new Color(0xeef2f6);
  const camera = new PerspectiveCamera(38, 1, radius / 100, radius * 100);
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = radius * 0.1;
  controls.maxDistance = radius * 50;
  const light = new DirectionalLight(0xfff5e8, 2.1);
  light.position.set(3, 5, 2);
  const grid = new GridHelper(radius * 6, 24, 0x94a3b8, 0xcbd5e1);
  const pivot = new Group();
  pivot.add(model);
  scene.add(pivot, grid, light, new HemisphereLight(0xffffff, 0xdbeafe, 2.2));
  let picker: ReturnType<typeof mountPartPicker> | undefined;
  let sized = false;
  let pendingCamera = initialCamera ?? null;
  const render = () => { if (sized) renderer.render(scene, camera); };
  let framing = 1;
  let framingRadius = radius;
  let applyingCamera = false;
  const fittedDistance = (aspect = camera.aspect) => 3.6 * framing * framingRadius / Math.min(1, aspect);
  const captureCamera = (): ModelCameraView | null => {
    // A hidden tab can receive several revisions before its first layout.
    if (!sized) return pendingCamera;
    // Each model's pivot is centered at the origin. A shared framing radius
    // makes the same pan move both by the same distance, even at different sizes.
    const target = controls.target.clone().divideScalar(framingRadius);
    const offset = camera.position.clone().sub(controls.target).divideScalar(fittedDistance());
    return { target: [target.x, target.y, target.z], offset: [offset.x, offset.y, offset.z] };
  };
  const setCamera = (view: ModelCameraView | null) => {
    if (!sized) {
      pendingCamera = view;
      return;
    }
    if (view) {
      controls.target.fromArray(view.target).multiplyScalar(framingRadius);
      camera.position.fromArray(view.offset).multiplyScalar(fittedDistance()).add(controls.target);
    } else {
      controls.target.set(0, 0, 0);
      camera.position.set(1, 0.72, 1.6).normalize().multiplyScalar(fittedDistance());
    }
    // OrbitControls can synchronously emit "change" during update. A resize
    // or a mirrored camera must never report a gesture back to the other pane.
    applyingCamera = true;
    try {
      controls.update();
    } finally {
      applyingCamera = false;
    }
    render();
  };
  const pane = { captureCamera, setCamera };
  const onChange = () => {
    if (applyingCamera) return;
    render();
    cameraLink?.changed(pane);
  };
  controls.addEventListener("change", onChange);
  const reset = () => {
    setCamera(null);
    cameraLink?.changed(pane);
  };
  const resize = () => {
    const { clientWidth: width, clientHeight: height } = canvas;
    // A collapsing pane can briefly measure only a few pixels wide. Fitting it
    // would clamp the orbit and save that clamp as a user zoom on the next resize.
    if (!width || !height || fittedDistance(width / height) > controls.maxDistance) return;
    renderer.setSize(width, height, false);
    if (sized && camera.aspect === width / height) {
      render();
      return;
    }
    const previous = captureCamera();
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    sized = true;
    pendingCamera = null;
    setCamera(previous);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  const detach = cameraLink?.attach(pane);
  // Paint once when the native preview returns or Three restores the GPU
  // context. Keep the existing camera, selection and model transform.
  let frame: number | undefined;
  const redraw = () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      render();
    });
  };
  canvas.addEventListener("webglcontextrestored", redraw);
  return {
    redraw,
    reset,
    captureCamera,
    setPartPicker(onPick?: (part: PartPick) => void) {
      if (!picker && !onPick) return;
      picker?.dispose();
      picker = onPick && mountPartPicker(canvas, camera, model, parts, onPick);
      if (picker) scene.add(picker.overlay);
      else render();
    },
    selectPart(index: number | null) {
      picker?.select(index);
      render();
    },
    // History frames both versions against the larger one. Only the camera
    // and grid change, so the geometry and measurements stay in model units.
    setFramingRadius(value: number) {
      const next = Number.isFinite(value) ? Math.max(value, radius) : radius;
      if (next === framingRadius) return;
      const previous = captureCamera();
      framingRadius = next;
      grid.scale.setScalar(next / radius);
      camera.near = next / 100;
      camera.far = next * 100;
      camera.updateProjectionMatrix();
      controls.minDistance = next * 0.1;
      controls.maxDistance = next * 50;
      setCamera(previous);
    },
    update(edit: Edit, calibrating = false) {
      // When establishing a scan's units, keep the same framing even if
      // the object turns out to be much smaller than the initial estimate.
      const fit = calibrating ? edit.percent / 100 : Math.max(1, edit.percent / 100);
      if (fit !== framing) {
        const ratio = fit / framing;
        if (calibrating) {
          camera.position.multiplyScalar(ratio);
          controls.target.multiplyScalar(ratio);
          controls.minDistance = radius * fit * 0.1;
          controls.maxDistance = radius * fit * 50;
          camera.near = radius * fit / 100;
          camera.far = radius * fit * 100;
          camera.updateProjectionMatrix();
          grid.scale.setScalar(fit);
        } else {
          camera.position.sub(controls.target).multiplyScalar(ratio).add(controls.target);
        }
        framing = fit;
        controls.update();
      }
      pivot.position.set(0, 0, 0);
      pivot.updateMatrixWorld();
      transform(model, edit);
      const box = modelBounds(model);
      box.getCenter(pivot.position).negate();
      const size = box.getSize(new Vector3());
      grid.position.y = -size.y / 2;
      picker?.sync();
      render();
      return size.toArray().map(value => Math.round(value * 10000) / 10).join(" × ");
    },
    dispose() {
      canvas.removeEventListener("webglcontextrestored", redraw);
      if (frame !== undefined) cancelAnimationFrame(frame);
      picker?.dispose();
      detach?.();
      controls.removeEventListener("change", onChange);
      controls.dispose();
      observer.disconnect();
      pivot.remove(model);
      grid.dispose();
      renderer.dispose();
    },
  };
}
