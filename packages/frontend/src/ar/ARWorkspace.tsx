import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CubeScan } from "iconoir-react";
import { Button } from "../components/Button";
import { Input } from "../components/Input";
import { Select } from "../components/Select";
import { gitBlobOid } from "../utils/gitBlobOid";
import { LoadingStatus } from "../components/LoadingStatus";
import { initialEdit, type Edit } from "./glb";
import { checkSize, modelFormat, readModel, type ModelFile, type ModelFormat } from "./modelFile";
import type { ModelPart, PartFocus, PartPick } from "./modelParts";
import { disposeModel, mountView, type ModelCameraView, type ModelScene } from "./modelScene";
import { useModelRefresh, type ModelRefresh } from "./useModelRefresh";
import { modelCopy, prepare, previewAsset, type Asset } from "./modelPreview";
import { capabilities, measure, NO_AR, objectScanError, previewFormat, scan } from "./nativeAR";
import { buildModel } from "./photoScan/build";
import type { PhotoScanRequest } from "./photoScan/types";

// Viewing a saved model does not need the camera or photo decoder.
const PhotoScan = lazy(() => import("./photoScan/PhotoScan").then(module => ({ default: module.PhotoScan })));

// Only a fresh eight-view preview owns the outlines. Never infer them from
// file metadata or attach them to a saved copy, AR export or chat context.
type TurnOrder = { request: PhotoScanRequest; reversed: boolean };

export type ModelEditorState = { blobOid: string; byteLength?: number; dirty: boolean; busy: boolean };
export type { ModelRefresh };
export type { ModelPart } from "./modelParts";

export interface ARWorkspaceProps {
  /** Enter the photo flow directly from a chat and return there on cancel. */
  onExitPhotoScan?: () => void;
  /** Stop the scan camera while the dialog confirms whether to discard edits. */
  confirmingClose?: boolean;
  source?: { format: ModelFormat; url: string };
  refresh?: ModelRefresh;
  comparing?: boolean;
  selectedPart?: ModelPart | null;
  selectedPartBlobOid?: string;
  partFocus?: PartFocus;
  /** Labels are local. Only the original GLB node index and loaded blob identify the part. */
  onPickPart?: (part: PartPick, blobOid: string | null) => void;
  /** Local save guard. Never publish notes or editor state to the chat. */
  onEditorState?: (state: ModelEditorState | null) => void;
  onViewProtectionChange?: (protectedView: boolean) => void;
  /** The conversation may reference the viewed transform, never notes or model bytes. */
  onTransform?: (transform: { scalePercent: number; yaw: number; blobOid?: string } | null) => void;
  onUseSavedCopy?: (path: string) => void;
  saveCopy?: (format: ModelFormat | "json", bytes: Uint8Array) => Promise<string | { localPath: string }>;
}

function ScanScale({ heightMm, percent, busy, onScale }: {
  heightMm: number;
  percent: number;
  busy: boolean;
  onScale: (percent: number) => void;
}) {
  const [height, setHeight] = useState("");
  const mm = /^\d+(?:[.,]\d+)?$/.test(height.trim()) ? Number(height.replace(",", ".")) : NaN;
  const scale = mm * 100 / heightMm;
  const valid = scale >= 10 && scale <= 300;
  const display = (value: number) => Math.round(heightMm * value / 10) / 10;
  const matched = Math.abs(scale - percent) < 0.000001;
  return <details className="rounded-xl bg-slate-100 p-3 dark:bg-white/5">
    <summary className="cursor-pointer">Check scale · estimated height {display(percent)} mm</summary>
    <p className="my-2 text-xs">Measure the real object from base to top. Applying its height scales the width
      and depth in proportion. Check another dimension before relying on the fit.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-32 flex-1">Measured height (mm)
        <Input size="sm" inputMode="decimal" value={height} disabled={busy}
          aria-invalid={Boolean(height) && !valid} onChange={event => setHeight(event.target.value)} />
      </label>
      <Button size="sm" variant="outline" isDisabled={busy || !valid || matched}
        onPress={() => onScale(scale)}>Apply scale</Button>
    </div>
    {height && (valid ? <p className="mt-2 text-xs" role="status">
      {matched ? "Applied height" : "Proposed height"} {display(scale)} mm at {Math.round(scale * 100) / 100}%.
    </p> : <p className="mt-2 text-xs" role="alert">Enter a height between {display(10)} and {display(300)} mm.
      Check the units or try another scan.</p>)}
  </details>;
}

function partInstruction(prompt: PartFocus["prompt"], edit: Edit, groupedScan: boolean, failed: boolean) {
  if (prompt === "checking") return "Checking this part against the saved model…";
  const adjusted = edit.percent !== initialEdit.percent || edit.yaw !== initialEdit.yaw;
  if (adjusted && edit.note) return "Reset the view and clear your new note to select a part.";
  if (adjusted) return "Reset the view to select a part.";
  if (edit.note) return "Clear your new note to select a part.";
  if (failed) return "Choose a part again for chat.";
  return groupedScan ? "Tap a surface again for chat." : "Tap a part again for chat.";
}

function ModelEditor({ scene, edit, onEdit, busy, selectedPart, partFocus, onPick, updateStatus, calibrate, turnControl }: {
  scene: ModelScene;
  edit: Edit;
  onEdit: (value: Edit) => void;
  busy: boolean;
  selectedPart?: ModelPart | null;
  partFocus?: PartFocus;
  onPick?: (part: PartPick) => void;
  updateStatus: ReactNode;
  calibrate: boolean;
  turnControl?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof mountView> | null>(null);
  const camera = useRef<ModelCameraView | null>(null);
  const [dimensions, setDimensions] = useState("");
  const [failed, setFailed] = useState(false);
  const pickable = !!onPick && scene.parts.choices.length > 0;
  const scan = scene.fromPhotos || scene.fromObjectCapture;
  const groupedScan = scan && scene.parts.choices.length > 1;
  const pickHint = !scan ? "Tap a part to select it. " : groupedScan ? "Tap a surface to select it. " : "";
  const required = partFocus?.required;
  const prompt = partFocus?.prompt ?? (required && !selectedPart ? "reselect" : undefined);
  const hintId = useId();
  const pick = useRef({ scene, onPick, prompt });
  useLayoutEffect(() => {
    pick.current = { scene, onPick: busy ? undefined : onPick, prompt };
  }, [scene, busy, onPick, prompt]);
  useEffect(() => {
    try {
      view.current = mountView(canvas.current!, scene, camera.current);
      setFailed(false);
      return () => {
        camera.current = view.current?.captureCamera() ?? null;
        view.current?.dispose();
        view.current = null;
      };
    } catch {
      setFailed(true);
    }
  }, [scene]);
  useEffect(() => {
    view.current?.setPartPicker(pickable ? part => {
      // A missed tap while reselecting must not widen the request to every part.
      if (part === null && pick.current.prompt) return;
      if (pick.current.scene === scene) pick.current.onPick?.(part);
    } : undefined);
  }, [scene, pickable]);
  const partIndex = prompt === "reselect" ? null : selectedPart?.nodeIndex ?? null;
  // Keep the keyboard position while verifying the highlighted part.
  const placeholder = partIndex === null && prompt;
  useEffect(() => {
    if (pickable) view.current?.selectPart(partIndex);
  }, [partIndex, scene, pickable]);
  const { percent, yaw } = edit;
  useEffect(() => {
    if (view.current) setDimensions(view.current.update({ percent, yaw, note: "" }, calibrate));
  }, [percent, yaw, scene, calibrate]);

  return <>
    <div className="relative overflow-hidden rounded-xl bg-slate-100">
      <canvas className="block h-[min(42dvh,26rem)] min-h-44 w-full touch-none cursor-grab active:cursor-grabbing"
        aria-label="3D model" ref={canvas} />
      {failed ? <p className="absolute inset-4 text-slate-700" role="alert">3D preview requires WebGL 2.</p> :
        <span className="pointer-events-none absolute bottom-3 left-3 rounded-lg bg-white/90 px-2 py-1 text-xs tabular-nums text-slate-700">
          {dimensions} mm
        </span>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      {updateStatus || <span id={hintId} role="status" className="min-w-36 flex-1">
        {pickable && prompt ? partInstruction(prompt, edit, groupedScan, failed)
          : <>{pickable && !failed && pickHint}Drag to orbit. Pinch or scroll to zoom.</>}
      </span>}
      <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => {
        view.current?.reset();
        onEdit({ ...initialEdit, note: edit.note });
      }}>Reset view</Button>
    </div>
    {turnControl}
    {pickable && <div className="flex items-center gap-3">
      <span className="w-16 shrink-0">Part</span>
      <Select native size="sm" aria-label="Model part" aria-describedby={updateStatus ? undefined : hintId}
        value={partIndex ?? prompt ?? ""} disabled={busy}
        onChange={event => {
          const value = event.target.value;
          const part = scene.parts.choices.find(item => String(item.nodeIndex) === value);
          onPick?.(value === "" ? null : part ?? "reselect");
        }}>
        {placeholder && <option value={prompt} disabled>{prompt === "checking" ? "Checking part…" : "Select again"}</option>}
        {(!required || partIndex !== null) && <option value="">{required ? "Clear selection" : "Whole model"}</option>}
        {scene.parts.choices.map(part => <option key={part.nodeIndex} value={part.nodeIndex}>{part.label}</option>)}
      </Select>
    </div>}
    {(["percent", "yaw"] as const).map(key => {
      const scale = key === "percent";
      return <label className="flex items-center gap-3 tabular-nums" key={key}>
        <span className="w-16">{scale ? "Scale" : "Rotation"}</span>
        <input className="min-w-0 flex-1 accent-primary-600" type="range" min={scale ? 10 : -180}
          max={scale ? 300 : 180} value={edit[key]} disabled={busy} aria-label={scale ? "Scale" : "Rotation"}
          onChange={event => onEdit({ ...edit, [key]: event.target.valueAsNumber })} />
        <span className="min-w-12 text-right">{Math.round(edit[key] * 100) / 100}{scale ? "%" : "°"}</span>
      </label>;
    })}
    {scan && !groupedScan && <p className="text-xs">This scan has one part. Color changes apply to the whole object.</p>}
    {groupedScan && <p className="text-xs">{pickable
      ? "Surface boundaries are estimates. Check the highlighted area before asking for a change."
      : `This scan has ${scene.parts.choices.length} surfaces. Open the saved copy in chat to select one.`}</p>}
    {scene.fromPhotos && <p className="text-xs">Estimated from eight outlines. Check hidden surfaces and scale before use.</p>}
    {scene.fromObjectCapture && !calibrate &&
      <p className="text-xs">Object Capture estimate. Check the dimensions against the real object.</p>}
    {calibrate && scene.heightMm > 0 && <ScanScale key={scene.model.uuid}
      heightMm={scene.heightMm} percent={edit.percent} busy={busy} onScale={percent => onEdit({ ...edit, percent })} />}
    {scene.notes.length > 0 && <div className="rounded-xl bg-slate-100 p-3 dark:bg-white/5">
      <p className="mb-1 text-xs font-medium">Saved notes · Dimensions in notes may be outdated</p>
      {scene.notes.map((note, i) => <p key={i} className="break-words">{note}</p>)}
    </div>}
    <Input size="sm" aria-label="Model note" placeholder="Add a note to this copy" value={edit.note}
      maxLength={240} disabled={busy} onChange={event => onEdit({ ...edit, note: event.target.value })} />
  </>;
}

function download(file: ModelFile) {
  const url = URL.createObjectURL(new Blob([file.bytes], {
    type: file.format === "glb" ? "model/gltf-binary" : "model/vnd.usdz+zip",
  }));
  const link = document.createElement("a");
  link.download = `model.${file.format}`;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export default function ARWorkspace({
  source, refresh, comparing, saveCopy, onTransform, onUseSavedCopy, onEditorState, onViewProtectionChange,
  selectedPart, selectedPartBlobOid, partFocus, onPickPart, onExitPhotoScan, confirmingClose,
}: ARWorkspaceProps) {
  const [status, setStatus] = useState(NO_AR);
  const [asset, setAsset] = useState<Asset & { turns?: TurnOrder }>();
  const [photos, setPhotos] = useState(!!onExitPhotoScan);
  const [hasViews, setHasViews] = useState(false);
  const [distance, setDistance] = useState<number>();
  const [unsavedMeasurement, setUnsavedMeasurement] = useState(false);
  const [nativeScan, setNativeScan] = useState(false);
  const [edit, setEdit] = useState(initialEdit);
  const [busy, setBusy] = useState(Boolean(source));
  const [saved, setSaved] = useState<string | { localPath: string }>("");
  const savedPath = typeof saved === "string" ? saved : "";
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const format = source?.format;
  const url = source?.url;
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    void capabilities().then(next => { if (!signal.aborted) setStatus(next); });
    if (url && format) {
      void readModel(url, signal)
        .then(bytes => prepare({ format, bytes }))
        .then(next => {
          if (!signal.aborted) setAsset(next);
          else if (next.scene) disposeModel(next.scene.model);
        })
        .catch(() => {
          if (!signal.aborted) setError("Could not open this model. Check access, format and the 12 MiB limit.");
        })
        .finally(() => { if (!signal.aborted) setBusy(false); });
    }
    return () => controller.abort();
  }, [url, format]);
  useEffect(() => () => { if (asset?.scene) disposeModel(asset.scene.model); }, [asset]);

  // Hash exactly what was opened. A later directory listing can name a different
  // revision, and adjustments to the preview do not change the source bytes.
  const [hash, setHash] = useState<{ asset: Asset; oid: string | null }>();
  const canPick = format === "glb" && !!url && !!onPickPart;
  const trackSource = Boolean(onTransform || onEditorState || refresh || canPick);
  const loadedOid = asset && hash?.asset === asset ? hash.oid : null;
  // A refresh replaces the scene before the parent sees the new editor hash.
  // Never apply the old index to a different model during that render.
  const replaced = selectedPartBlobOid !== undefined && selectedPartBlobOid !== loadedOid;
  useEffect(() => {
    if (!asset || !trackSource || hash?.asset === asset) return;
    let active = true;
    void gitBlobOid(asset.file.bytes).then(oid => { if (active) setHash({ asset, oid }); });
    return () => { active = false; };
  }, [asset, hash, trackSource]);
  const { percent, yaw } = edit;
  const dirty = percent !== initialEdit.percent || yaw !== initialEdit.yaw || edit.note !== initialEdit.note;
  // Notes and adjustments live here, even before a hash is available or if
  // this device has no WebCrypto. Loading the initial source is safe to leave.
  const protectedView = hasViews || unsavedMeasurement ||
    (!!asset && (busy || (source ? dirty : (photos || nativeScan || dirty) && !saved)));
  const applyRefresh = useCallback((next: Asset, oid: string | null) => {
    setAsset(next);
    setHash({ asset: next, oid });
    setSaved("");
    setError("");
  }, []);
  const update = useModelRefresh(format === "glb" ? refresh : undefined,
    busy || dirty || !!comparing || (!!asset && hash?.asset !== asset), hash?.oid, applyRefresh);
  useLayoutEffect(() => () => onViewProtectionChange?.(false), [onViewProtectionChange]);
  useLayoutEffect(() => {
    onViewProtectionChange?.(protectedView);
  }, [onViewProtectionChange, protectedView]);
  useLayoutEffect(() => {
    onEditorState?.(asset && hash?.asset === asset && hash.oid
      ? { blobOid: hash.oid, byteLength: asset.file.bytes.byteLength, dirty, busy } : null);
    return () => onEditorState?.(null);
  }, [asset, busy, dirty, hash, onEditorState]);
  useLayoutEffect(() => {
    onTransform?.(asset && hash?.asset === asset
      ? { scalePercent: percent, yaw, blobOid: hash.oid ?? undefined } : null);
  }, [asset, hash, onTransform, percent, yaw]);

  async function run(task: () => Promise<void>, failure: string) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await task();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function open(file: ModelFile, signal?: AbortSignal, turns?: TurnOrder) {
    const next = await prepare(file);
    if (signal?.aborted || lifetime.current?.signal.aborted) {
      if (next.scene) disposeModel(next.scene.model);
      return;
    }
    setAsset({ ...next, turns });
    setSaved("");
    if (!turns || !asset?.turns) setEdit(initialEdit);
  }

  const turns = !source && asset?.turns;
  function reverseTurns() {
    const signal = lifetime.current?.signal;
    if (!turns || !signal || confirmingClose) return;
    void run(async () => {
      // Reversing the cycle keeps Front and the same adjacent pairs. Rebuild
      // the surfaces in their corrected positions. Keep the original for undo.
      const { request, reversed } = turns;
      const [front, ...other] = request.views;
      const bytes = await buildModel(reversed ? request : { ...request, views: [front, ...other.reverse()] }, signal);
      if (!signal.aborted) await open({ format: "glb", bytes }, signal, { request, reversed: !reversed });
    }, "Couldn’t change the turn order. Your previous model is still open.");
  }

  async function save(file: { format: ModelFormat | "json"; bytes: Uint8Array }) {
    if (!saveCopy) return;
    setSaved("");
    const signal = lifetime.current?.signal;
    const path = await saveCopy(file.format, file.bytes);
    if (!signal?.aborted) {
      setSaved(path);
      if (file.format === "json") setUnsavedMeasurement(false);
    }
  }

  const saveError = "Could not save this copy. Check space access and available storage.";
  const canPreview = asset && status.preview && (asset.scene || asset.file.format === previewFormat());
  const depthAvailable = status.scanObject && status.editableObject;
  const originalOnly = photos && asset?.file.format === "usdz";
  const updateStatus = update.waiting && !comparing && !busy && (
    dirty ? <p role="status" className="min-w-[12rem] flex-1 rounded-lg bg-amber-500/10 px-2 py-1">
      {refresh?.blobOid ? <>
        A newer version is available.{saveCopy ? " Save a copy to keep your adjustments." : ""}
        {" "}Reset the view and clear the note to load it.
      </> : "Studio will check for updates after you finish editing."}
    </p> : update.failed ? <div role="alert" className="flex items-center gap-2">
      <span>Couldn’t update the model.{asset && " Your view is unchanged."}</span>
      <Button size="sm" variant="outline" onPress={update.retry}>Try again</Button>
    </div> : <LoadingStatus>Updating model…</LoadingStatus>
  );
  return <div className="h-full overflow-y-auto overscroll-contain text-sm text-slate-700 dark:text-slate-200">
    <div className="mx-auto flex max-w-3xl flex-col gap-3 p-4">
      {!source && !asset && photos && (
        <Suspense fallback={<LoadingStatus>Loading scanner…</LoadingStatus>}>
          <PhotoScan closing={confirmingClose} onHasViews={setHasViews}
            onDepthScan={depthAvailable ? async signal => {
              setHasViews(true);
              try {
                const file = await scan("editableObject");
                if (!file || signal.aborted) return;
                // Grouping is optional. If the device cannot start a worker the
                // original native scan is still editable and can be saved.
                if (file.format === "glb") {
                  const bytes = await buildModel({ capture: file.bytes }, signal).catch(() => file.bytes);
                  if (!signal.aborted) await open({ ...file, bytes }, signal);
                } else await open(file, signal);
              } catch (error) {
                throw new Error(objectScanError(error));
              } finally {
                if (!signal.aborted) setHasViews(false);
              }
            } : undefined}
            onOpen={async (bytes, signal, request) => {
              await open({ format: "glb", bytes }, signal, { request, reversed: false });
              if (!signal.aborted) setHasViews(false);
            }}
            onCancel={() => {
              setHasViews(false);
              if (onExitPhotoScan) onExitPhotoScan();
              else setPhotos(false);
            }} />
        </Suspense>
      )}
      {!source && !asset && !photos && <>
        <div className="flex flex-col items-center gap-3 rounded-xl bg-slate-100 p-6 text-center dark:bg-white/5">
          <CubeScan className="h-10 w-10" aria-hidden="true" />
          <p>Inspect a GLB in 3D or open a USDZ on iOS. Choose a self-contained model up to 12 MiB.</p>
          <input type="file" ref={input} hidden accept=".glb,.usdz" aria-label="3D model file"
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              void run(async () => {
                const format = modelFormat(file.name);
                if (!format) throw new Error();
                checkSize(file.size);
                await open({ format, bytes: new Uint8Array(await file.arrayBuffer()) });
              }, "Choose a valid, self-contained GLB or USDZ up to 12 MiB. GLB models must be static.");
            }} />
          <Button size="sm" isDisabled={busy} onPress={() => input.current?.click()}>Import model</Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" isDisabled={busy} onPress={() => {
            setError("");
            setSaved("");
            setPhotos(true);
          }}>Scan from photos</Button>
          {(["scanObject", "scanRoom"] as const).map(method => status[method] && (
            <Button key={method} size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
              const file = await scan(method);
              if (file) {
                await open(file);
                setNativeScan(true);
              }
            }, "Scan failed. Check camera access and try a smaller scan (up to 12 MiB).")}>
              {method === "scanObject" ? (depthAvailable ? "Scan as USDZ" : "Scan object") : "Scan room"}
            </Button>
          ))}
          {status.measure && <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
            const metres = await measure();
            if (metres !== null) {
              setSaved("");
              setDistance(metres);
              setUnsavedMeasurement(true);
            }
          }, "Measurement failed. Check camera access and tracking.")}>Measure</Button>}
        </div>
        {depthAvailable && <p className="text-xs">For an editable model, choose Scan from photos → Scan with depth.</p>}
        {distance !== undefined && <div className="flex flex-wrap items-center gap-2">
          <span>Approx. {(distance * 1000).toFixed(1)} mm</span>
          {saveCopy && <Button size="sm" variant="outline" isDisabled={busy || !!saved} onPress={() => void run(() =>
            save({ format: "json", bytes: new TextEncoder().encode(JSON.stringify({ metres: distance, approximate: true })) }),
          saveError)}>Save measurement</Button>}
        </div>}
        <p>Scans and measurements stay on your device until you save them to this space.</p>
      </>}
      {!asset && updateStatus}
      {asset && <>
        {originalOnly && <p role="alert">Couldn’t create an editable shape. You can preview or save the original
          USDZ, which may include photo textures. Try eight photos for an editable model.</p>}
        {asset.scene ? <ModelEditor scene={asset.scene} edit={edit} onEdit={next => { setSaved(""); setEdit(next); }}
          busy={busy} updateStatus={updateStatus} selectedPart={replaced ? null : selectedPart}
          partFocus={replaced ? { required: !!partFocus?.required, prompt: "reselect" } : partFocus}
          calibrate={photos && !source && asset.scene.fromObjectCapture}
          turnControl={turns && <div className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-100 p-2 dark:bg-white/5">
            <p role="status" className="min-w-36 flex-1 text-xs">{turns.reversed
              ? "Turn order reversed. The first view is still the front."
              : "If the front moved right on your first turn, reverse the order."}</p>
            <Button size="sm" variant="outline" className="min-w-36" isDisabled={busy || confirmingClose} onPress={reverseTurns}>
              {turns.reversed ? "Undo reversal" : "Reverse turn order"}
            </Button>
          </div>}
          onPick={canPick ? part => onPickPart(part, loadedOid) : undefined} /> :
          <p>USDZ model · {(asset.file.bytes.length / 1048576).toFixed(2)} MiB. Preview it in the iOS app.</p>}
        <div className="flex flex-wrap gap-2">
          {canPreview && <Button size="sm" isDisabled={busy} onPress={() => void run(async () => {
            if (lifetime.current) await previewAsset(asset, edit, lifetime.current.signal);
          }, "Could not open AR. Check camera access and use a simpler model up to 12 MiB.")}>View in AR</Button>}
          {saveCopy && <Button size="sm" variant={canPreview ? "outline" : "primary"} isDisabled={busy || typeof saved !== "string"}
            onPress={() => void run(() => save(modelCopy(asset, edit)), saveError)}>{originalOnly ? "Save USDZ copy" : "Save copy"}</Button>}
          <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
            download(modelCopy(asset, edit));
          }, "Could not export this model.")}>Download {asset.file.format.toUpperCase()}</Button>
          {!source && <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => {
            setAsset(undefined);
            setHash(undefined);
            setPhotos(!!onExitPhotoScan);
            setNativeScan(false);
            setSaved("");
            setError("");
          }}>Discard</Button>}
        </div>
        <p>{saveCopy ? "Save copy adds a new file to this space." : "Saving to this space is unavailable."}</p>
      </>}
      {!status.preview && (!photos || asset) && <p>AR placement requires a supported phone running the Instafy app.</p>}
      {busy && <LoadingStatus>Working…</LoadingStatus>}
      {savedPath && <p className="break-all" role="status">Saved {savedPath}</p>}
      {typeof saved !== "string" && <p className="break-all" role="alert">
        Saved {saved.localPath} on the desktop. Sync failed. Check Files before making another copy.
      </p>}
      {savedPath && onUseSavedCopy && !originalOnly && modelFormat(savedPath) &&
        <Button size="sm" variant="primary" isDisabled={busy} onPress={() => onUseSavedCopy(savedPath)}>
          Use saved copy in chat
        </Button>}
      {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
      {source && !asset && error && (
        <a href={source.url} target="_blank" rel="noreferrer" className="underline">Open original in new tab</a>
      )}
    </div>
  </div>;
}
