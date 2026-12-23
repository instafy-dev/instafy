import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Refresh } from "iconoir-react";
import { ModelViewButton } from "./ModelViewButton";
import { LoadingStatus } from "../components/LoadingStatus";
import { initialEdit } from "./glb";
import { disposeModel, loadScene, mountView, type ModelScene } from "./modelScene";
import type { ModelCameraLink } from "./useModelCameraLink";

interface ModelVersionPreviewProps {
  bytes: Uint8Array<ArrayBuffer>;
  label: string;
  framingRadius: number;
  cameraLink?: ModelCameraLink;
  onReady: (radius: number | null) => void;
}

// Each pane owns its camera. Linking views never alters the saved models.
export default function ModelVersionPreview({ bytes, label, framingRadius, cameraLink, onReady }: ModelVersionPreviewProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof mountView> | null>(null);
  const [dimensions, setDimensions] = useState("");
  const [error, setError] = useState("");
  const frame = useRef(framingRadius);

  // The other pane may finish parsing before or after this one.
  useLayoutEffect(() => {
    frame.current = framingRadius;
    view.current?.setFramingRadius(framingRadius);
  }, [framingRadius]);

  useEffect(() => {
    const element = canvas.current!;
    let active = true;
    let scene: ModelScene | undefined;
    function release() {
      element.removeEventListener("webglcontextlost", failed);
      view.current?.dispose();
      view.current = null;
      if (scene) disposeModel(scene.model);
      scene = undefined;
    }
    function failed() {
      if (!active) return;
      active = false;
      onReady(null);
      setError(scene ? "Couldn’t render this version. Check WebGL 2 support." : "Couldn’t open this GLB version.");
      release();
    }

    setDimensions("");
    setError("");
    element.addEventListener("webglcontextlost", failed);
    // GLTFLoader consumes the entire buffer, including bytes outside a subarray.
    const input = bytes.length === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes);
    void loadScene(input).then(loaded => {
      if (!active) {
        disposeModel(loaded.model);
        return;
      }
      scene = loaded;
      view.current = mountView(element, scene, null, cameraLink);
      view.current.setFramingRadius(frame.current);
      setDimensions(view.current.update(initialEdit));
      onReady(scene.radius);
    }).catch(failed);
    return () => {
      active = false;
      onReady(null);
      release();
    };
  }, [bytes, cameraLink, onReady]);

  return (
    <div className="min-w-0 space-y-1">
      <div className="relative overflow-hidden rounded-xl bg-slate-100">
        <canvas aria-label={label} aria-description="Drag to orbit. Shift-drag or drag with two fingers to pan. Pinch or scroll to zoom." ref={canvas}
          className="block h-[26dvh] min-h-44 w-full touch-none cursor-grab active:cursor-grabbing sm:h-[var(--model-preview-height,min(42dvh,26rem))]" />
        {error ? (
          <p className="absolute inset-0 overflow-auto bg-slate-100 p-2 text-sm text-slate-700 sm:p-4" role="alert">{error}</p>
        ) : dimensions ? (
          <span className="pointer-events-none block bg-slate-100 px-1 py-1 text-center text-xs font-medium tabular-nums text-slate-700 sm:absolute sm:bottom-3 sm:left-3 sm:rounded-lg sm:bg-white/90 sm:px-2 sm:text-sm">
            {dimensions} mm
          </span>
        ) : (
          <div className="absolute inset-0 grid place-items-center bg-slate-100">
            <LoadingStatus>Opening model…</LoadingStatus>
          </div>
        )}
        {!error && dimensions && <div className="absolute right-3 top-3">
          <ModelViewButton label={`Reset view of ${label}`} onPress={() => view.current?.reset()}>
            <Refresh aria-hidden="true" />
          </ModelViewButton>
        </div>}
      </div>
    </div>
  );
}
