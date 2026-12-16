import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { Camera, CenterAlign, Download, Ruler } from "iconoir-react";
import { Button } from "../../components/Button";
import { InlineNotice } from "../../components/InlineNotice";
import { PerspectiveScene } from "./PerspectiveScene";
import { useProjectorAlignment } from "./ProjectorAlignment";
import type { Settings } from "./station";
import { targetSvg } from "./trackingTarget";
import { useTargetCamera } from "./useTargetCamera";
import { centered, manualPose, viewerPose, type Eye, type Sample } from "./viewerPose";

type Size = { width: number; height: number; depth: number; clipped: boolean };
type Props = {
  bytes: Uint8Array<ArrayBuffer>;
  onCapture: (active: boolean) => void;
  placement?: Pick<Settings, "orientation" | "scalePermille">;
};
const muted = "text-xs leading-relaxed text-slate-600 dark:text-slate-300";
const targetLink = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(targetSvg);
const rule = 180;

export function PerspectivePreview({ bytes, placement, onCapture }: Props) {
  const { scalePermille, orientation } = placement ?? { scalePermille: 1000, orientation: "upright" };
  const [size, setSize] = useState<Size | null>(null);
  const [distance, setDistance] = useState(600);
  const [manual, setManual] = useState(centered(distance));
  const [reference, setReference] = useState<Sample | null>(null);
  const [tracked, setTracked] = useState<Eye | null>(null);
  const [measurement, setMeasurement] = useState("");
  const [mmPerPixel, setScale] = useState<number | null>(null);
  const camera = useTargetCamera();
  const { target, state, stop } = camera;
  const live = state === "live";
  const running = live || state === "starting";
  const eye = live && reference && target && tracked ? tracked : null;

  useEffect(() => { onCapture(running); }, [onCapture, running]);

  useEffect(() => {
    if (!live || !size) setReference(null);
    if (!size && running) stop();
  }, [live, size, running, stop]);

  useEffect(() => {
    const next = reference && target && viewerPose(reference, target, distance);
    // Drop the pose on loss. Never ease from a previously seen position
    // through the scene when the marker comes back.
    setTracked(last => next && last ? {
      x: (last.x + next.x) / 2, y: (last.y + next.y) / 2, z: (last.z + next.z) / 2,
    } : next);
  }, [reference, target, distance]);

  useEffect(() => {
    // Recenter after a resize. A soft keyboard changes the viewport height
    // while entering a measurement, without changing its physical scale.
    const display = () => [window.innerWidth, window.devicePixelRatio, window.visualViewport?.scale].join("/");
    let previous = display();
    const reset = () => {
      setReference(null);
      const current = display();
      if (current === previous) return;
      previous = current;
      setScale(null);
      setMeasurement("");
    };
    window.addEventListener("resize", reset);
    window.visualViewport?.addEventListener("resize", reset);
    return () => {
      window.removeEventListener("resize", reset);
      window.visualViewport?.removeEventListener("resize", reset);
    };
  }, []);

  const drag = useRef<{ id: number; x: number; y: number; start: Eye } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const recenter = useCallback(() => {
    stop();
    drag.current = null;
    setReference(null);
    setTracked(null);
    setManual(centered(distance));
  }, [distance, stop]);
  const projector = useProjectorAlignment(viewport, !!size, recenter, () => {
    setMeasurement("");
    setScale(null);
  });
  const editing = !!projector.editor;
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (editing || eye || !start || start.id !== event.pointerId) return;
    const gain = distance / Math.max(100, event.currentTarget.clientWidth);
    setManual(manualPose(start.start.x + (event.clientX - start.x) * gain,
      start.start.y - (event.clientY - start.y) * gain, distance));
  };
  const length = Number(measurement);
  const status = !running ? "Manual" : !live ? "Starting camera…" :
    !target ? reference ? "Marker lost · Manual" : "Looking for marker" :
    !reference ? "Marker found" : eye ? "Tracking" : "Out of range · Manual";

  return <div className="grid h-full min-h-[22rem] min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-5 text-sm md:grid-cols-[minmax(0,1fr)_16rem] md:grid-rows-1">
    <div className="flex min-w-0 flex-col gap-3">
      <div className="relative h-[clamp(8rem,34dvh,26rem)] touch-none select-none overflow-hidden rounded-xl bg-slate-100 outline-primary-500 focus-visible:outline-2 md:h-auto md:flex-1"
        ref={viewport} role="group" aria-label="Perspective viewport" tabIndex={editing ? -1 : 0}
        style={{ cursor: eye || editing ? "default" : "grab", background: projector.plane ? "black" : undefined }}
        onPointerDown={event => {
          if (editing || eye || !event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: manual };
        }} onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={event => {
          if (editing || eye || event.altKey || event.ctrlKey || event.metaKey) return;
          const step = distance / 12;
          const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
          const dy = event.key === "ArrowDown" ? -step : event.key === "ArrowUp" ? step : 0;
          if (!dx && !dy && event.key !== "Home") return;
          event.preventDefault();
          setManual(dx || dy ? manualPose(manual.x + dx, manual.y + dy, distance) : centered(distance));
        }}>
        <PerspectiveScene bytes={bytes} orientation={orientation} scalePermille={scalePermille}
          eye={eye ?? manual} plane={projector.plane} mmPerPixel={mmPerPixel} onSize={setSize} />
        {projector.overlay ?? <>
          <span role="status" className="pointer-events-none absolute top-3 left-3 flex items-center gap-2 rounded-full bg-white/90 px-3 py-1.5 text-xs font-medium text-slate-800 shadow-xs">
            <span className={eye ? "size-2 rounded-full bg-emerald-600" : "size-2 rounded-full bg-slate-400"} />
            {status}
          </span>
          {eye && <span className="pointer-events-none absolute top-3 right-3 rounded-full bg-white/90 px-3 py-1.5 text-xs font-medium text-slate-800 tabular-nums shadow-xs">
            ≈ {Math.round(eye.z / 10) * 10} mm
          </span>}
          {size?.clipped && <span role="status" className="pointer-events-none absolute inset-x-3 bottom-3 mx-auto w-fit rounded-lg bg-amber-50/95 px-3 py-2 text-xs text-amber-950">
            Part of the model may be outside the view. {projector.plane
              ? "Reset alignment to see it all." : "Reset the screen scale to see it all."}
          </span>}
        </>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {size && <p className="font-medium tabular-nums">
            {[size.width, size.depth, size.height].map(n => Number(n.toFixed(2))).join(" × ")} mm
          </p>}
          <p className={muted}>Width × depth × height · {scalePermille / 10}% · {orientation === "on-back" ? "On back" : "Upright"}</p>
        </div>
        <span className={muted}>{editing ? "Aligning projector" : projector.plane
          ? "Aligned projector · estimate" : mmPerPixel ? "Calibrated screen · estimate" : "Fit to view"}</span>
      </div>
    </div>

    <div className="min-w-0 space-y-4 divide-y divide-slate-200 overflow-y-auto overscroll-contain px-1 pb-1 dark:divide-white/10">
      {projector.editor ?? <>
        <section className="space-y-2 pb-4">
          <div className="flex items-center justify-between">
            <h3 className="font-medium">Viewpoint</h3>
            <Button size="xs" variant="ghost" onPress={() => {
              if (eye && target) setReference(target);
              setManual(centered(distance));
            }}><CenterAlign aria-hidden className="size-4" />{eye ? "Recenter" : "Center"}</Button>
          </div>
          <p className={muted}>{eye ? "Move your head while facing the display. Keep the marker parallel to the screen."
            : "Drag the view or use the arrow keys to move left, right, up or down."}</p>
          <label className="block space-y-1">
            <span className="flex justify-between text-xs">{live ? "Distance at center" : "Viewing distance"} <span className="tabular-nums">{distance} mm</span></span>
            <input type="range" min={300} max={1400} step={10} value={distance} className="w-full accent-primary-600"
              aria-label={live ? "Distance at center" : "Viewing distance"} aria-valuetext={distance + " mm"} onChange={event => {
                const value = event.currentTarget.valueAsNumber;
                setDistance(value);
                setManual(centered(value));
                setReference(null);
              }} />
          </label>
        </section>
        <section className="space-y-2 pb-4">
          <h3 className="flex items-center gap-2 font-medium"><Ruler aria-hidden className="size-4" />Screen scale</h3>
          {!projector.plane && <>
            <p className={muted}>Measure this line on your display with a ruler. Recheck after moving screens or zooming.</p>
            <div className="flex h-4 items-center border-x border-current" style={{ width: rule }}><div className="h-px w-full bg-current" /></div>
            <div className="flex items-center gap-2">
              <input className="w-20 rounded-lg border border-slate-300 px-2 py-1 text-sm dark:border-slate-600"
                aria-label="Measured line length in mm" type="number" step="any" min={5} max={500}
                value={measurement} onChange={event => {
                  setMeasurement(event.currentTarget.value);
                  setScale(null);
                }} />
              <span className={muted}>mm</span>
              {mmPerPixel
                ? <Button variant="outline" size="sm" onPress={() => setScale(null)}>Reset scale</Button>
                : <Button variant="outline" size="sm" isDisabled={!(length >= 5 && length <= 500)}
                    onPress={() => setScale(length / rule)}>Apply</Button>}
            </div>
          </>}
          {projector.actions}
        </section>
        <section className="space-y-2">
          <h3 className="flex items-center gap-2 font-medium"><Camera aria-hidden className="size-4" />Head tracking</h3>
          {projector.plane && <p className={muted}>Keep the camera level and square to the surface.
            Face the center of the measured rectangle.</p>}
          <p className={muted}>For one viewer. Print at actual size and wear the 60 mm square above your eyes. Video and tracking data stay on this device.</p>
          <a href={targetLink} download="perspective-marker.svg" className="inline-flex items-center gap-1.5 text-xs font-medium text-primary-700 underline underline-offset-2 dark:text-primary-300">
            <Download aria-hidden className="size-4" />Download marker
          </a>
          {camera.error && <InlineNotice role="alert" tone="warning">{camera.error}</InlineNotice>}
          {live && !eye && <p className={muted}>Face a fixed camera. Set your distance, look straight at the center of the model and hold still.</p>}
          <div className="flex flex-wrap gap-2">
            {live && !eye && <Button variant="primary" size="sm" isDisabled={!target} onPress={() => {
              setManual(centered(distance));
              setReference(target);
            }}>Set center</Button>}
            {running ? <Button variant="outline" size="sm" onPress={stop}>Stop camera</Button>
              : <Button variant="outline" size="sm" isDisabled={!size} onPress={camera.start}>Start camera</Button>}
          </div>
        </section>
      </>}
    </div>
  </div>;
}
