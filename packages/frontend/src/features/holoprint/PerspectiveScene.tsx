import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Box3, Color, DirectionalLight, Group, HemisphereLight, PerspectiveCamera, Scene, Vector3, WebGLRenderer,
} from "three";
import { disposeModel, loadScene, modelBounds } from "../../ar/modelScene";
import { LoadingStatus } from "../../components/LoadingStatus";
import {
  clipped, depthOffset, dimensions, fitScale, projectScreen,
  type Dimensions, type Eye, type Orientation,
} from "./perspectiveProjection";
import type { ProjectorPlane } from "./projectorPlane";

type View = {
  orientation: Orientation; scalePermille: number; eye: Eye; mmPerPixel: number | null; plane?: ProjectorPlane;
};
type Size = Dimensions & { clipped: boolean };
type Props = View & { bytes: Uint8Array<ArrayBuffer>; onSize: (size: Size | null) => void };

function mount(canvas: HTMLCanvasElement, model: Group, notify: Props["onSize"], failed: () => void) {
  const nativeSpan = modelBounds(model).getSize(new Vector3());
  const display = new Group().add(model);
  display.rotation.set(0.26, -0.36, 0);
  const scene = new Scene();
  scene.background = new Color(0xeef2f6);
  const key = new DirectionalLight(0xfff4e3, 2.2);
  key.position.set(-2, 4, 3);
  const rim = new DirectionalLight(0xc8e1ff, 1.4);
  rim.position.set(1, 2, -3);
  scene.add(display, key, rim, new HemisphereLight(0xffffff, 0xdbeafe, 2));
  const camera = new PerspectiveCamera();
  const renderer = new WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  let state: View | undefined;
  let previous: Size | null = null;
  let width = 0, height = 0;
  const bounds = new Box3();
  const span = new Vector3(), center = new Vector3();
  function draw(view: View) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) {
      if (previous) notify(null);
      previous = null;
      state = view;
      width = height = 0;
      return;
    }
    const resized = w !== width || h !== height;
    if (resized) renderer.setSize(w, h, false);
    // Without a physical calibration use a fixed virtual short edge. The
    // object stays still as the eye moves, including changes in distance.
    const pitch = view.mmPerPixel ?? 180 / Math.min(w, h);
    // Keep the eye and the frustum in the physical plane's coordinate system.
    // The final canvas warp corrects the projector after depth testing.
    const calibrated = view.mmPerPixel !== null || !!view.plane;
    const changed = !previous || state?.orientation !== view.orientation;
    if (changed) {
      // loadScene wraps the original glTF scene in an identity Group.
      model.rotation.x = view.orientation === "upright" ? 0 : -Math.PI / 2;
      display.position.set(0, 0, 0);
      display.scale.setScalar(1);
      const box = modelBounds(display);
      box.getSize(span);
      box.getCenter(center);
    }
    if (changed || resized || state?.plane !== view.plane ||
        state?.mmPerPixel !== view.mmPerPixel || state?.scalePermille !== view.scalePermille) {
      const scale = calibrated ? view.scalePermille : fitScale(span, w * pitch, h * pitch);
      const origin = new Vector3(0, 0, depthOffset(span.z * scale));
      display.scale.setScalar(scale);
      display.position.copy(center).multiplyScalar(-scale).add(origin);
      display.updateMatrixWorld(true);
      bounds.setFromCenterAndSize(origin, span.clone().multiplyScalar(scale));
    }
    state = view;
    width = w;
    height = h;
    projectScreen(camera, view.eye, view.plane?.widthMm ?? w * pitch,
      view.plane?.heightMm ?? h * pitch, span.z * display.scale.z);
    const size = dimensions(nativeSpan, view.orientation, view.scalePermille);
    const cut = calibrated && clipped(camera, display, bounds);
    renderer.render(scene, camera);
    if (!previous || previous.clipped !== cut || previous.width !== size.width ||
      previous.height !== size.height || previous.depth !== size.depth) {
      previous = { ...size, clipped: cut };
      notify(previous);
    }
  }
  function update(view: View) {
    try { draw(view); } catch { failed(); }
  }
  const observer = new ResizeObserver(() => { if (state) update(state); });
  observer.observe(canvas);
  return {
    update,
    dispose() {
      state = undefined;
      observer.disconnect();
      renderer.dispose();
    },
  };
}

export function PerspectiveScene({ bytes, orientation, scalePermille, eye, plane, mmPerPixel, onSize }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof mount> | null>(null);
  const latest = useRef({ orientation, scalePermille, eye, plane, mmPerPixel });
  const report = useRef(onSize);
  const [status, setStatus] = useState<"opening" | "ready" | "failed">("opening");

  useLayoutEffect(() => { report.current = onSize; }, [onSize]);
  useLayoutEffect(() => {
    latest.current = { orientation, scalePermille, eye, plane, mmPerPixel };
    view.current?.update(latest.current);
  }, [orientation, scalePermille, eye, plane, mmPerPixel]);

  useEffect(() => {
    const element = canvas.current!;
    let active = true;
    let model: Group | undefined;
    function release() {
      if (!active) return;
      active = false;
      element.removeEventListener("webglcontextlost", fail);
      view.current?.dispose();
      view.current = null;
      if (model) disposeModel(model);
      report.current(null);
    }
    function fail() {
      if (!active) return;
      setStatus("failed");
      release();
    }
    element.addEventListener("webglcontextlost", fail);
    setStatus("opening");
    const input = bytes.length === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes);
    void loadScene(input).then(loaded => {
      if (!active) return disposeModel(loaded.model);
      model = loaded.model;
      view.current = mount(element, model, size => {
        setStatus(size ? "ready" : "opening");
        report.current(size);
      }, fail);
      view.current.update(latest.current);
    }).catch(fail);
    return release;
  }, [bytes]);

  return <>
    <canvas ref={canvas} aria-label="Perspective preview"
      style={plane && { transformOrigin: "0 0", transform: plane.transform }}
      className="pointer-events-none absolute inset-0 block h-full w-full" />
    {status !== "ready" && <div className="pointer-events-none absolute inset-0 grid place-items-center bg-slate-100 p-4 text-sm text-slate-700">
      {status === "opening" ? <LoadingStatus>Opening model…</LoadingStatus> :
        <span role="alert">Couldn’t render the preview. Check the model and WebGL 2 support.</span>}
    </div>}
  </>;
}
