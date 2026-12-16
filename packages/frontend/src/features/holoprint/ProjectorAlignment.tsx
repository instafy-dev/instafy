import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button } from "../../components/Button";
import { InlineNotice } from "../../components/InlineNotice";
import { projectorPlane, projectorTransform, type Corners, type Point, type ProjectorPlane } from "./projectorPlane";

const labels = ["Top left", "Top right", "Bottom right", "Bottom left"];
const muted = "text-xs leading-relaxed text-slate-600 dark:text-slate-300";

function frame(element: HTMLElement) {
  const { left, top, width, height } = element.getBoundingClientRect();
  const { screenX, screenY, devicePixelRatio, visualViewport } = window;
  const key = [left, top, width, height, screenX, screenY, devicePixelRatio,
    window.screen?.orientation?.angle, !!document.fullscreenElement,
    visualViewport?.scale, visualViewport?.offsetLeft, visualViewport?.offsetTop].join("/");
  return { width, height, key };
}

type Setup = { frame: ReturnType<typeof frame>; corners: Corners; width: string; height: string };
type Aligned = Setup & { plane: ProjectorPlane };

function initial({ width, height }: Setup["frame"]): Corners {
  const x = width * 0.12, y = height * 0.14;
  return [{ x, y }, { x: width - x, y }, { x: width - x, y: height - y }, { x, y: height - y }];
}

type Edit = { draft: Setup; change: (next: Setup) => void };

function Targets({ draft, change }: Edit) {
  const { frame: { width, height }, corners } = draft;
  const grid = projectorTransform(corners, width, height);
  const drag = useRef<{ id: number; offset: Point } | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { first.current?.focus({ preventScroll: true }); }, []);
  const move = (index: number, x: number, y: number) => {
    const next: Corners = [...corners];
    next[index] = {
      x: Math.max(14, Math.min(width - 14, x)),
      y: Math.max(14, Math.min(height - 14, y)),
    };
    change({ ...draft, corners: next });
  };

  return <div className="absolute inset-0 bg-slate-950">
    {grid && <svg aria-hidden className="absolute inset-0 h-full w-full text-sky-300"
      style={{ transform: grid, transformOrigin: "0 0" }} viewBox="0 0 100 100" preserveAspectRatio="none">
      <path d="M25 0V100M75 0V100M0 25H100M0 75H100" fill="none" stroke="currentColor"
        vectorEffect="non-scaling-stroke" strokeDasharray="4 4" />
      <path d="M50 0V100M0 50H100" fill="none" stroke="white" vectorEffect="non-scaling-stroke" />
    </svg>}
    <svg aria-hidden className="absolute inset-0 h-full w-full">
      <polygon points={corners.map(p => p.x + "," + p.y).join(" ")} fill="none"
        className={grid ? "stroke-sky-300" : "stroke-amber-400"} strokeWidth={2} />
    </svg>
    {corners.map((point, i) => <button type="button" key={i} ref={i === 0 ? first : null}
      aria-label={labels[i] + " corner"} aria-describedby="projector-corners"
      className="absolute grid size-11 -translate-x-1/2 -translate-y-1/2 cursor-grab touch-none place-items-center rounded-full text-white focus-visible:outline-2 focus-visible:outline-white active:cursor-grabbing"
      style={{ left: point.x, top: point.y }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, offset: { x: event.clientX - point.x, y: event.clientY - point.y } };
      }}
      onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}
      onPointerMove={event => {
        const grip = drag.current;
        if (grip?.id === event.pointerId) move(i, event.clientX - grip.offset.x, event.clientY - grip.offset.y);
      }}
      onKeyDown={event => {
        const step = event.shiftKey ? 10 : 1;
        const x = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
        const y = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
        if (!x && !y) return;
        event.preventDefault();
        move(i, point.x + x, point.y + y);
      }}>
      <svg aria-hidden width="30" height="30" viewBox="0 0 30 30">
        <circle cx="15" cy="15" r="11" fill="#082f49" stroke="currentColor" strokeWidth="2" />
        <path d="M1 15H29M15 1V29" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </button>)}
  </div>;
}

function SetupControls({ draft, change, apply, cancel }: Edit & {
  apply: (next: Aligned) => void; cancel: () => void;
}) {
  const { corners, frame, width, height } = draft;
  const shape = projectorTransform(corners, frame.width, frame.height);
  const plane = projectorPlane(corners, frame.width, frame.height, Number(width), Number(height));
  return <section className="space-y-3">
    <h3 className="font-medium">Align projector</h3>
    <p className={muted}>Place a flat rectangle inside the projected view. Measure its edges in millimeters.</p>
    <div className="grid grid-cols-2 gap-3">
      {(["width", "height"] as const).map(field => <label key={field} className="space-y-1 text-xs">
        <span>{field === "width" ? "Width" : "Height"} (mm)</span>
        <input type="number" step="any" min={50} max={3000} value={draft[field]} inputMode="decimal"
          className="w-full rounded-lg border border-slate-300 px-2 py-1 text-sm dark:border-slate-600"
          onChange={event => change({ ...draft, [field]: event.currentTarget.value })} />
      </label>)}
    </div>
    <p id="projector-corners" className={muted}>Drag the four targets onto the corners. Use arrow keys for fine adjustments.</p>
    {!shape ? <InlineNotice tone="warning" role="alert">Keep the corners in order and spread them farther apart.</InlineNotice>
      : width && height && !plane ? <InlineNotice tone="warning" role="alert">Use 50 to 3,000 mm for each edge.</InlineNotice>
      : <p className={muted}>Check that the white cross meets at the physical center.
        {plane && <span className="block font-medium tabular-nums">Grid cell · {plane.widthMm / 4} × {plane.heightMm / 4} mm</span>}
      </p>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="primary" isDisabled={!plane}
        onPress={() => { if (plane) apply({ ...draft, plane }); }}>Use alignment</Button>
      <Button size="sm" variant="outline" onPress={cancel}>Cancel</Button>
      <Button size="sm" variant="ghost" onPress={() => change({ ...draft, corners: initial(frame) })}>Reset corners</Button>
    </div>
  </section>;
}

export function useProjectorAlignment(
  viewport: RefObject<HTMLDivElement | null>, ready: boolean, recenter: () => void, clearScale: () => void,
) {
  const [aligned, setAligned] = useState<Aligned | null>(null);
  const [draft, setDraft] = useState<Setup | null>(null);
  const [moved, setMoved] = useState(false);
  const active = draft?.frame ?? aligned?.frame;

  // A scroll or moving the window onto another display may change the
  // projector registration without firing a resize event. Watch only while
  // using the projector. Always measure the untransformed parent.
  useLayoutEffect(() => {
    if (!active) return;
    let task: number;
    function check() {
      const current = viewport.current && frame(viewport.current);
      if (!ready || document.hidden || !current || current.key !== active?.key) {
        recenter();
        setAligned(null);
        setMoved(true);
        setDraft(old => old && ready && current && !document.hidden
          ? { ...old, frame: current, corners: initial(current) } : null);
        return;
      }
      task = requestAnimationFrame(check);
    }
    const hide = () => { if (document.hidden) check(); };
    document.addEventListener("visibilitychange", hide);
    check();
    return () => {
      cancelAnimationFrame(task);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [active, viewport, ready, recenter]);

  const start = () => {
    if (!ready || !viewport.current) return;
    recenter();
    setMoved(false);
    const current = frame(viewport.current);
    setDraft(aligned && current.key === aligned.frame.key ? aligned : {
      frame: current, corners: initial(current), width: "", height: "",
    });
  };

  const exit = () => {
    viewport.current?.focus({ preventScroll: true });
    setDraft(null);
  };

  return {
    plane: aligned?.plane,
    overlay: draft && <Targets draft={draft} change={setDraft} />,
    editor: draft && <>
      {moved && <InlineNotice tone="warning" role="status">View moved. Check the corners again.</InlineNotice>}
      <SetupControls draft={draft} change={setDraft} cancel={exit}
        apply={next => {
          if (!viewport.current || frame(viewport.current).key !== next.frame.key) return;
          clearScale();
          setAligned(next);
          setMoved(false);
          exit();
        }} />
    </>,
    actions: <>
      {aligned && <p className={muted}>Projector · {aligned.plane.widthMm} × {aligned.plane.heightMm} mm.
        Recheck if the projector or surface moves.</p>}
      {moved && <InlineNotice tone="warning" role="status">Projector alignment cleared. Realign to preview at scale.</InlineNotice>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" isDisabled={!ready} onPress={start}>
          {aligned ? "Adjust corners" : "Align projector"}
        </Button>
        {aligned && <Button size="sm" variant="ghost" onPress={() => {
          recenter();
          setAligned(null);
        }}>Reset alignment</Button>}
      </div>
    </>,
  };
}
