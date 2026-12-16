import { useEffect, useMemo, useRef, useState } from "react";
import { Camera, MediaImage } from "iconoir-react";
import { Button } from "../../components/Button";
import { Checkbox } from "../../components/Checkbox";
import { Input } from "../../components/Input";
import { LoadingStatus } from "../../components/LoadingStatus";
import { ScanCamera, useScanCamera } from "./ScanCamera";
import { buildModel } from "./build";
import { turnsToCheck } from "./coverage";
import { readPhoto } from "./photo";
import { MAX_HEIGHT_MM, MIN_HEIGHT_MM, VIEW_COUNT, type PhotoScanRequest, type ScanPhoto } from "./types";

const accept = "image/jpeg,image/png,image/webp";
const directions = ["Front", "45°", "Right", "135°", "Back", "225°", "Left", "315°"];

function Outline({ photo }: { photo: ScanPhoto }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(photo.width, photo.height);
    for (let i = 0; i < photo.mask.length; i++) {
      if (photo.mask[i]) image.data.set([32, 103, 137, 255], i * 4);
    }
    ctx.putImageData(image, 0, 0);
  }, [photo]);
  return <canvas aria-hidden="true" ref={ref} width={photo.width} height={photo.height}
    className="h-full w-full object-contain" />;
}

function millimetres(value: string) {
  return /^\d+(?:[.,]\d+)?$/.test(value.trim()) ? Number(value.replace(",", ".")) : NaN;
}

export function PhotoScan({ onOpen, onCancel, onHasViews, onDepthScan, closing = false }: {
  closing?: boolean;
  onOpen: (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal, request: PhotoScanRequest) => Promise<void>;
  onCancel: () => void;
  onHasViews: (hasViews: boolean) => void;
  onDepthScan?: (signal: AbortSignal) => Promise<void>;
}) {
  const [photos, setPhotos] = useState<ScanPhoto[]>([]);
  const [checked, setChecked] = useState(false);
  const turns = useMemo(() => turnsToCheck(photos), [photos]);
  const [active, setActive] = useState(0);
  const [height, setHeight] = useState("");
  const [width, setWidth] = useState("");
  const [depth, setDepth] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const operation = useRef<AbortController | null>(null);
  const camera = useRef<HTMLInputElement>(null);
  const live = useScanCamera(closing);
  const canStart = typeof navigator.mediaDevices?.getUserMedia === "function";
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => () => operation.current?.abort(), []);

  const complete = photos.length === VIEW_COUNT;
  const replacing = active < photos.length;
  const busy = Boolean(progress);
  const heightMm = millimetres(height);
  const widthMm = width.trim() ? millimetres(width) : undefined;
  const depthMm = depth.trim() ? millimetres(depth) : undefined;
  const validHeight = heightMm >= MIN_HEIGHT_MM && heightMm <= MAX_HEIGHT_MM;
  const validWidth = widthMm === undefined || (Number.isFinite(widthMm) && widthMm > 0);
  const validDepth = depthMm === undefined || (Number.isFinite(depthMm) && depthMm > 0);

  const canBuild = complete && validHeight && validWidth && validDepth && (!turns.length || checked);

  function updatePhotos(next: ScanPhoto[]) {
    setChecked(false);
    setPhotos(next);
  }

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError("");
    try {
      await action(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Couldn’t create a scan. Try again.");
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (!controller.signal.aborted) setProgress("");
      }
    }
  }

  function choose(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!files.length) return;
    live.stop();
    const slots = replacing ? 1 : VIEW_COUNT - photos.length;
    if (files.length > slots) {
      setError(replacing ? "Choose one replacement for this view." : "Choose up to " + slots + " more photos.");
      return;
    }
    void run(async signal => {
      const next = photos.slice();
      for (let i = 0; i < files.length; i++) {
        const index = active + i;
        setProgress("Checking view " + (index + 1) + "…");
        const photo = await readPhoto(files[i]);
        if (signal.aborted) return;
        if (next.some((item, j) => j !== index && item.fingerprint === photo.fingerprint)) {
          throw new Error("That photo is already in this scan. Choose a different angle.");
        }
        next[index] = photo;
        onHasViews(true);
        updatePhotos(next.slice());
        setActive(next.length);
      }
    });
  }

  function move(offset: number) {
    const next = photos.slice();
    const to = active + offset;
    [next[active], next[to]] = [next[to], next[active]];
    updatePhotos(next);
    setActive(to);
    setError("");
  }

  function build() {
    if (!canBuild) return;
    void run(async signal => {
      setProgress("Building the model on this device…");
      const views = photos.map(({ width, height, mask }) => ({ width, height, mask }));
      const request = { views, heightMm, widthMm, depthMm };
      const bytes = await buildModel(request, signal);
      if (!signal.aborted) await onOpen(bytes, signal, request);
    });
  }

  if (live.state === "starting" || live.state === "live") {
    return <ScanCamera camera={live} photos={photos} active={active} direction={directions[active]}
      onCapture={photo => {
        const next = photos.slice();
        next[active] = photo;
        if (replacing || next.length === VIEW_COUNT) live.stop();
        onHasViews(true);
        updatePhotos(next);
        setActive(next.length);
      }} />;
  }

  return <div className="flex flex-col gap-3" data-testid="photo-scan">
    {onDepthScan && !photos.length && <div className="flex flex-col items-start gap-2 rounded-xl bg-slate-100 p-3 dark:bg-white/5">
      <h3 className="font-semibold">Guided object capture</h3>
      <p>Keep the object still and walk around it. The camera and depth sensor build an editable shape on this device.
        Only the model is shared when you save.</p>
      <Button size="sm" isDisabled={busy} onPress={() => void run(async signal => {
        setProgress("Scanning on this device…");
        await onDepthScan(signal);
      })}>Scan with depth</Button>
    </div>}
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-semibold">{complete ? "Check the outlines" : onDepthScan ? "Use eight photos" : "Capture every side"}</h3>
      <span className="text-xs tabular-nums" role="status">{photos.length} of {VIEW_COUNT} views</span>
    </div>
    {complete ? <p>Check that all eight outlines match the object in order. Select a view to move or replace it.</p> :
      <p>Center an opaque object against a plain, contrasting background. Keep the camera fixed, level with the middle.
        Leave a margin all around. Start at the front and turn the object 45° clockwise between photos, as seen from above.</p>}
    <div role="group" aria-label="Views in clockwise order" className="grid grid-cols-4 gap-2 sm:grid-cols-8">
      {directions.map((label, index) => {
        const selected = index === active;
        return <button key={label} type="button" disabled={busy || index > photos.length}
          aria-label={`View ${index + 1}, ${label}, ${photos[index] ? "captured" : "empty"}`}
          aria-pressed={selected} onClick={() => { setActive(selected ? photos.length : index); setError(""); }}
          className={`min-w-0 rounded-xl border p-1 text-xs focus-visible:outline-2 focus-visible:outline-offset-2
            ${selected ? "border-sky-600 bg-sky-50 text-sky-900 dark:bg-sky-950 dark:text-sky-200"
              : "border-slate-200 dark:border-white/15"} disabled:opacity-70`}>
          <span className={`mb-1 flex h-12 items-center justify-center rounded-lg
            ${photos[index] ? "bg-slate-50" : "bg-slate-100 dark:bg-white/5"}`}>
            {photos[index] ? <Outline photo={photos[index]} /> : index + 1}
          </span>
          {label}
        </button>;
      })}
    </div>
    <input ref={camera} aria-label="Take a scan photo" type="file" capture="environment" accept={accept}
      hidden disabled={busy} onChange={event => choose(event.currentTarget)} />
    <input ref={picker} aria-label="Choose scan photos" type="file" multiple={!replacing} accept={accept}
      hidden disabled={busy} onChange={event => choose(event.currentTarget)} />
    {replacing && <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" variant="outline" isDisabled={busy || active === 0} onPress={() => move(-1)}>Move earlier</Button>
      <Button size="sm" variant="outline" isDisabled={busy || active === photos.length - 1} onPress={() => move(1)}>Move later</Button>
      <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => { setActive(photos.length); setError(""); }}>Done</Button>
    </div>}
    {(!complete || replacing) && <>
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        {canStart && <Button className="col-span-2" size="sm" variant="primary" icon={<Camera className="size-4" />}
          isDisabled={busy || closing} onPress={() => { setError(""); live.start(); }}>Start camera</Button>}
        <Button size="sm" variant={canStart ? "outline" : "primary"} isDisabled={busy} onPress={() => camera.current?.click()}>
          {canStart ? "Single photo" : (replacing ? "Retake view " : "Take photo ") + (active + 1)}
        </Button>
        <Button size="sm" variant="outline" icon={<MediaImage className="size-4" />}
          isDisabled={busy} onPress={() => picker.current?.click()}>{replacing ? "Replace photo" : "Choose photos"}</Button>
      </div>
      {live.error && <p role="alert" className="text-rose-700 dark:text-rose-300">{live.error}</p>}
      <div className="space-y-1 text-xs">
        {canStart && <p>Start camera keeps the preview open between shots. Stop anytime to review your outlines.</p>}
        <p>Photos stay on this device. Choose files in turn order. JPEG, PNG or WebP up to 16 MiB and 25 MP each.</p>
      </div>
    </>}
    {complete && <>
      {turns.length > 0 && <div className="rounded-xl bg-amber-50 px-3 py-2 text-amber-950 dark:bg-amber-950/40 dark:text-amber-100">
        <p role="status" className="font-medium">{turns.length === VIEW_COUNT ? "All eight outlines look alike." :
          turns.length === 1 ? directions[turns[0]] + " and " + directions[(turns[0] + 1) % VIEW_COUNT] + " look alike." :
          "Several neighboring outlines look alike."}</p>
        {turns.length > 1 && turns.length < VIEW_COUNT && <p className="text-sm">
          {turns.map(i => directions[i] + " / " + directions[(i + 1) % VIEW_COUNT]).join(", ")}
        </p>}
        <p className="mt-1 text-sm">A missed turn can distort depth. Retake any repeats. Symmetric objects can look the same after a turn.</p>
        <Checkbox className="mt-1" isDisabled={busy} isSelected={checked} onChange={setChecked}
          label="I checked the 45° turns" />
      </div>}
      <p>Height sets the scale. Width across the front and depth from front to back are optional checks.</p>
      <div className="grid grid-cols-3 items-end gap-2 text-xs">
        <label className="min-w-0">Height (mm)
          <Input className="mt-1 placeholder:text-xs" size="sm" inputMode="decimal" disabled={busy} value={height} placeholder="10–2000"
            aria-invalid={Boolean(height) && !validHeight} onChange={event => { setHeight(event.target.value); setError(""); }} />
        </label>
        <label className="min-w-0">Width (mm)
          <Input className="mt-1 placeholder:text-xs" size="sm" inputMode="decimal" disabled={busy} value={width} placeholder="Optional"
            aria-invalid={!validWidth} onChange={event => { setWidth(event.target.value); setError(""); }} />
        </label>
        <label className="min-w-0">Depth (mm)
          <Input className="mt-1 placeholder:text-xs" size="sm" inputMode="decimal" disabled={busy} value={depth} placeholder="Optional"
            aria-invalid={!validDepth} onChange={event => { setDepth(event.target.value); setError(""); }} />
        </label>
      </div>
      {height && !validHeight && <p role="alert">Enter a height between 10 and 2000 mm.</p>}
      {!validWidth && <p role="alert">Enter a positive width or leave it blank.</p>}
      {!validDepth && <p role="alert">Enter a positive depth or leave it blank.</p>}
      <p className="text-xs">This estimates the outer shape. Recesses hidden in all views can fill in.</p>
    </>}
    {progress && <LoadingStatus>{progress}</LoadingStatus>}
    {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
    <div className="flex flex-wrap gap-2">
      {complete && <Button size="sm" variant="primary" isDisabled={busy || !canBuild} onPress={build}>Build 3D model</Button>}
      <Button size="sm" variant="ghost" onPress={() => {
        operation.current?.abort();
        onCancel();
      }}>{photos.length ? "Discard scan" : "Cancel"}</Button>
    </div>
  </div>;
}
