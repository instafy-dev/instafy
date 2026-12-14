import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BoxGeometry, BufferGeometry, Color, DirectionalLight, Group, HemisphereLight,
  LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, PerspectiveCamera,
  PlaneGeometry, Scene, Vector3, WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { disposeModel, loadScene, modelBounds } from "../../ar/modelScene";
import { Button } from "../../components/Button";
import { LoadingStatus } from "../../components/LoadingStatus";
import { profile, type Settings } from "./station";

type Placement = Pick<Settings, "scalePermille" | "orientation">;
type Size = readonly [number, number, number];
type Props = Placement & { bytes: Uint8Array<ArrayBuffer>; onSize: (size: Size | null) => void };

const [width, depth] = profile.bedMm;
const inset = profile.edgeClearanceMm;

// All scene coordinates are printer millimetres. Keep the 5 mm clearance
// visible as a rim and the 10 mm grid just below the model's lowest face.
function printBed() {
  const bed = new Group();
  const base = new Mesh(new BoxGeometry(width, depth, 3), new MeshBasicMaterial({ color: 0x94a3b8 }));
  base.position.z = -2;
  const x = width / 2 - inset, y = depth / 2 - inset;
  const surface = new Mesh(new PlaneGeometry(2 * x, 2 * y), new MeshBasicMaterial({ color: 0xfafcff }));
  surface.position.z = -0.3;
  const lines: Vector3[] = [];
  for (let i = -x; i <= x; i += 10) lines.push(new Vector3(i, -y, -0.1), new Vector3(i, y, -0.1));
  for (let j = -y; j <= y; j += 10) lines.push(new Vector3(-x, j, -0.1), new Vector3(x, j, -0.1));
  const grid = new LineSegments(new BufferGeometry().setFromPoints(lines), new LineBasicMaterial({ color: 0xd5dee9 }));
  bed.add(base, surface, grid);
  return { bed, grid };
}

function mount(canvas: HTMLCanvasElement, model: Group, notify: Props["onSize"], failed: () => void) {
  // The station converts GLB metres to mm, then maps (x,y,z) to (x,-z,y)
  // upright or leaves it as (x,y,z) on its back. Both placements preserve
  // axis-aligned bounds, so measure the indexed geometry just once.
  const box = modelBounds(model);
  const center = box.getCenter(new Vector3());
  const span = box.getSize(new Vector3());
  const renderer = new WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new Scene();
  scene.background = new Color(0xeef2f6);
  const { bed, grid } = printBed();
  const light = new DirectionalLight(0xfff5e8, 2.1);
  light.position.set(-2, -3, 5);
  const ambient = new HemisphereLight(0xffffff, 0xdbeafe, 2.2);
  ambient.position.set(0, 0, 1);
  scene.add(bed, model, light, ambient);
  const camera = new PerspectiveCamera(35, 1, 1, 12000);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = 10;
  controls.maxDistance = 5000;
  controls.maxPolarAngle = Math.PI * 0.49;
  let placed: Size | null = null;
  let reported: Size | null = null;
  let visible = false;
  function render() {
    if (!visible || !placed) return;
    try {
      renderer.render(scene, camera);
      if (reported !== placed) {
        reported = placed;
        notify(placed);
      }
    } catch { failed(); }
  }

  // Fit every corner of the bed and model with a margin on either side of
  // the perspective frustum. Only first layout and explicit reset frame it.
  function fit() {
    if (!visible || !placed) return;
    const eye = new Vector3(0.48, -1, 0.94).normalize();
    const right = new Vector3().crossVectors(camera.up, eye).normalize();
    const up = new Vector3().crossVectors(eye, right);
    const corners: Vector3[] = [];
    for (const [w, d, h] of [[width, depth, 0], placed]) {
      for (const x of [-w / 2, w / 2]) for (const y of [-d / 2, d / 2]) for (const z of [0, h]) {
        corners.push(new Vector3(x, y, z));
      }
    }
    // Balance opposite edges so a short object doesn't leave the top half empty.
    const tangent = Math.tan(camera.fov * Math.PI / 360) / 1.18;
    controls.target.set(0, 0, 0);
    const frame = (axis: Vector3, slope: number) => {
      const high = Math.max(...corners.map(p => p.dot(eye) + p.dot(axis) / slope));
      const low = Math.max(...corners.map(p => p.dot(eye) - p.dot(axis) / slope));
      controls.target.addScaledVector(axis, (high - low) * slope / 2);
      return (high + low) / 2;
    };
    const distance = Math.max(frame(right, tangent * camera.aspect), frame(up, tangent));
    camera.position.copy(eye).multiplyScalar(distance).add(controls.target);
    if (!controls.update()) render();
  }

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) {
      visible = false;
      return;
    }
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    visible = true;
    if (!reported) fit();
    else render();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  controls.addEventListener("change", render);
  return {
    fit,
    update({ scalePermille: s, orientation }: Placement) {
      const upright = orientation === "upright";
      model.scale.setScalar(s);
      model.rotation.x = upright ? Math.PI / 2 : 0;
      model.position.set(-center.x, upright ? center.z : -center.y, upright ? -box.min.y : -box.min.z).multiplyScalar(s);
      placed = upright ? [span.x * s, span.z * s, span.y * s] : [span.x * s, span.y * s, span.z * s];
      if (!visible) resize();
      else render();
    },
    dispose() {
      visible = false;
      placed = null;
      observer.disconnect();
      controls.removeEventListener("change", render);
      controls.dispose();
      grid.geometry.dispose();
      grid.material.dispose();
      disposeModel(bed);
      renderer.dispose();
    },
  };
}

export default function BedPreview({ bytes, scalePermille, orientation, onSize }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof mount> | null>(null);
  const placement = useRef({ scalePermille, orientation });
  const [dimensions, setDimensions] = useState<Size | null>(null);
  const [error, setError] = useState(false);

  useLayoutEffect(() => {
    placement.current = { scalePermille, orientation };
    view.current?.update(placement.current);
  }, [scalePermille, orientation]);

  useEffect(() => {
    const element = canvas.current!;
    let active = true;
    let model: Group | undefined;
    function release() {
      if (!active) return;
      active = false;
      element.removeEventListener("webglcontextlost", failed);
      view.current?.dispose();
      view.current = null;
      if (model) disposeModel(model);
      onSize(null);
    }
    function failed() {
      if (!active) return;
      setError(true);
      release();
    }
    setError(false);
    setDimensions(null);
    element.addEventListener("webglcontextlost", failed);
    const input = bytes.length === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes);
    void loadScene(input).then(loaded => {
      if (!active) return disposeModel(loaded.model);
      model = loaded.model;
      view.current = mount(element, model, size => {
        setDimensions(size);
        onSize(size);
      }, failed);
      view.current.update(placement.current);
    }).catch(failed);
    return release;
  }, [bytes, onSize]);

  return (
    <div className="relative overflow-hidden rounded-xl bg-slate-100">
      <canvas ref={canvas} aria-label="Print bed with a 10 mm grid. Drag to orbit, scroll or pinch to zoom."
        className="block h-56 w-full touch-none cursor-grab active:cursor-grabbing" />
      {error ? (
        <p role="alert" className="absolute inset-0 grid place-items-center p-4 text-sm text-slate-700">
          Couldn’t render the print preview. Check the model and WebGL 2 support.
        </p>
      ) : dimensions ? (
        <>
          <span className="pointer-events-none absolute bottom-2 left-2 rounded-md bg-white/95 px-2 py-1 text-xs font-medium tabular-nums text-slate-800 shadow-sm">
            {dimensions.map((v, i) => "XYZ"[i] + " " + v.toFixed(1)).join(" · ")} mm
          </span>
          <div className="absolute right-2 top-2">
            <Button size="xs" variant="secondary" onPress={() => view.current?.fit()}>Fit bed</Button>
          </div>
        </>
      ) : (
        <div className="absolute inset-0 grid place-items-center">
          <LoadingStatus>Opening model…</LoadingStatus>
        </div>
      )}
    </div>
  );
}
