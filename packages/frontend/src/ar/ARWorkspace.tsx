import { Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { CubeScan, Download, MoreHoriz, Refresh, Xmark } from "iconoir-react";
import { ModelViewButton } from "./ModelViewButton";
import { Button } from "../components/Button";
import { Input } from "../components/Input";
import { Select } from "../components/Select";
import { gitBlobOid } from "../utils/gitBlobOid";
import { LoadingStatus } from "../components/LoadingStatus";
import { initialEdit, type Edit } from "./glb";
import { checkSize, modelDownloadName, modelFormat, readModel, type ModelFile, type ModelFormat } from "./modelFile";
import type { ModelPart, PartFocus, PartPick } from "./modelParts";
import { disposeModel, mountView, type ModelCameraView, type ModelScene } from "./modelScene";
import { useModelRefresh, type ModelRefresh } from "./useModelRefresh";
import { modelCopy, prepare, previewAsset, type Asset } from "./modelPreview";
import { capabilities, measure, NO_AR, previewFormat, scan } from "./nativeAR";
import { getPhotoScanner } from "../features/modelActionRegistry";

// Only a locally created preview may add tools. They are never inferred from
// file metadata or passed to the saved copy, AR export or chat context.
type BuildPreview = (signal: AbortSignal) => Promise<{ file: ModelFile; tools: PreviewTools }>;
export interface PreviewTools {
  correction?: (props: { disabled: boolean; rebuild: (build: BuildPreview, failure: string) => void }) => ReactNode;
  calibration?: ComponentType<{ heightMm: number; percent: number; busy: boolean; onScale: (percent: number) => void }>;
  warning?: string;
}

export type ModelEditorState = { blobOid: string; byteLength?: number; dirty: boolean; busy: boolean };
export type { ModelRefresh };
export type { ModelPart } from "./modelParts";

export interface ARWorkspaceProps {
  /** Enter the photo flow directly from a chat and return there on cancel. */
  onExitPhotoScan?: () => void;
  /** Stop the scan camera while the dialog confirms whether to discard edits. */
  confirmingClose?: boolean;
  source?: { format: ModelFormat; url: string; path?: string };
  /** File metadata stays with Files. Show its action on demand. */
  fileDetails?: ReactNode;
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

function partInstruction(prompt: PartFocus["prompt"], edit: Edit, groupedScan: boolean, failed: boolean) {
  if (prompt === "checking") return "Checking this part against the saved model…";
  if (edit.note) return "Clear your note in More model options to select a part.";
  if (failed) return "Choose a part again for chat.";
  return groupedScan ? "Tap a surface again for chat." : "Tap a part again for chat.";
}

function ModelEditor({ scene, edit, onEdit, busy, selectedPart, partFocus, onPick, updateStatus, calibration: Calibration, correction,
  onPreview, onDownload, savedModel, copyAction, fileDetails }: {
  scene: ModelScene;
  edit: Edit;
  onEdit: (value: Edit) => void;
  busy: boolean;
  selectedPart?: ModelPart | null;
  partFocus?: PartFocus;
  onPick?: (part: PartPick) => void;
  updateStatus: ReactNode;
  onPreview?: () => Promise<void>;
  onDownload: () => void;
  savedModel: boolean;
  copyAction: ReactNode;
  fileDetails?: ReactNode;
  calibration?: PreviewTools["calibration"];
  correction?: ReactNode;
}) {
  const calibrate = !!Calibration;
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
  const optionsId = useId();
  const [optionsOpen, setOptionsOpen] = useState(false);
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
    <div className={`relative overflow-hidden bg-slate-100 ${savedModel ? "saved-model-stage min-h-64 flex-1" : "h-[min(42dvh,26rem)] min-h-64 rounded-xl"}`}>
      <canvas className="absolute inset-0 block h-full w-full touch-none cursor-grab active:cursor-grabbing"
        aria-label="3D model" aria-describedby={hintId} ref={canvas} />
      {failed ? <p className="absolute inset-x-4 top-1/2 mr-14 text-slate-700" role="alert">3D preview requires WebGL 2.</p> :
        <span className="pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-5rem)] rounded-full bg-white/90 px-3 py-1.5 text-xs tabular-nums text-slate-700 shadow-sm">
          {dimensions} mm
        </span>}
      {pickable && <div className="absolute left-3 top-3 flex max-w-[calc(100%-5rem)] items-center gap-1.5">
        <Select native size="sm" radius="full" fullWidth={false}
          className="max-w-full" selectClassName="truncate shadow-sm" aria-label="Model part" aria-describedby={updateStatus ? undefined : hintId}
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
        {partIndex !== null && !prompt && <ModelViewButton label="Clear selected part"
          isDisabled={busy} onPress={() => onPick?.(null)}>
          <Xmark aria-hidden="true" />
        </ModelViewButton>}
      </div>}
      <div role="group" aria-label="Model tools" className="absolute right-3 top-3 flex flex-col gap-2.5">
        <ModelViewButton label="Reset view" isDisabled={busy || failed} onPress={() => view.current?.reset()}>
          <Refresh aria-hidden="true" />
        </ModelViewButton>
        <ModelViewButton label="Download GLB" isDisabled={busy} onPress={onDownload}>
          <Download aria-hidden="true" />
        </ModelViewButton>
        {onPreview && <ModelViewButton label="View in AR" isDisabled={busy} onPress={() => {
          // Quick Look can discard the canvas contents without a resize or context loss.
          void onPreview().finally(() => view.current?.redraw());
        }}>
          <CubeScan aria-hidden="true" />
        </ModelViewButton>}
        <ModelViewButton label="More model options" aria-expanded={optionsOpen} aria-controls={optionsId}
          variant={optionsOpen ? "primary" : "outline"} onPress={() => setOptionsOpen(open => !open)}>
          <MoreHoriz aria-hidden="true" />
          {!optionsOpen && edit.note && <span className="absolute right-0.5 top-0.5 size-2.5 rounded-full bg-primary-600 ring-2 ring-white">
            <span className="sr-only">Unsaved note</span>
          </span>}
        </ModelViewButton>
      </div>
    </div>
    <div id={hintId} role="status" className={pickable && prompt && !updateStatus ? "px-3 py-2 text-xs" : "sr-only"}>
      {pickable && prompt ? partInstruction(prompt, edit, groupedScan, failed)
        : <>{pickable && !failed && pickHint}Drag to orbit. Pinch or scroll to zoom.</>}
    </div>
    {updateStatus && <div className="px-3 py-2 text-xs">{updateStatus}</div>}
    <div id={optionsId} className="model-options" hidden={!optionsOpen}>
      <div className={`mx-auto flex max-w-xl flex-col gap-3 ${savedModel ? "p-4" : ""}`}>
        <Input size="sm" aria-label="Model note" placeholder="Add a note to this copy" value={edit.note}
          maxLength={240} disabled={busy} onChange={event => onEdit({ ...edit, note: event.target.value })} />
        <div className="flex flex-wrap items-center gap-2">
          {fileDetails}
          {edit.note && <Button size="sm" variant="ghost" isDisabled={busy}
            onPress={() => onEdit({ ...edit, note: "" })}>Clear note</Button>}
          {savedModel && <div className="ml-auto">{copyAction || <span className="text-xs">Download GLB to keep your note.</span>}</div>}
        </div>
        {scene.notes.length > 0 && <div className="rounded-xl bg-slate-100 p-3 dark:bg-white/5">
          <p className="mb-1 text-xs font-medium">Saved notes · Dimensions in notes may be outdated</p>
          {scene.notes.map((note, i) => <p key={i} className="break-words">{note}</p>)}
        </div>}
      </div>
    </div>
    {correction}
    {scan && !groupedScan && <p className="text-xs">This scan has one part. Color changes apply to the whole object.</p>}
    {groupedScan && <p className="text-xs">{pickable
      ? "Surface boundaries are estimates. Check the highlighted area before asking for a change."
      : `This scan has ${scene.parts.choices.length} surfaces. Open the saved copy in chat to select one.`}</p>}
    {scene.fromPhotos && <p className="text-xs">Estimated from eight outlines. Check hidden surfaces and scale before use.</p>}
    {scene.fromObjectCapture && !calibrate &&
      <p className="text-xs">Object Capture estimate. Check the dimensions against the real object.</p>}
    {Calibration && scene.heightMm > 0 && <Calibration key={scene.model.uuid}
      heightMm={scene.heightMm} percent={edit.percent} busy={busy} onScale={percent => onEdit({ ...edit, percent })} />}
  </>;
}

function download(file: ModelFile, path?: string) {
  const url = URL.createObjectURL(new Blob([file.bytes], {
    type: file.format === "glb" ? "model/gltf-binary" : "model/vnd.usdz+zip",
  }));
  const link = document.createElement("a");
  link.download = modelDownloadName(file.format, path);
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export default function ARWorkspace({
  source, fileDetails, refresh, comparing, saveCopy, onTransform, onUseSavedCopy, onEditorState, onViewProtectionChange,
  selectedPart, selectedPartBlobOid, partFocus, onPickPart, onExitPhotoScan, confirmingClose,
}: ARWorkspaceProps) {
  const [status, setStatus] = useState(NO_AR);
  const [asset, setAsset] = useState<Asset & { tools?: PreviewTools }>();
  const ScanWorkspace = getPhotoScanner()?.Workspace;
  const [photos, setPhotos] = useState(!!ScanWorkspace && !!onExitPhotoScan);
  const [hasViews, setHasViews] = useState(false);
  const [distance, setDistance] = useState<number>();
  const [unsavedMeasurement, setUnsavedMeasurement] = useState(false);
  const [nativeScan, setNativeScan] = useState(false);
  const [edit, setEdit] = useState(initialEdit);
  const [busy, setBusy] = useState(Boolean(source));
  const [saved, setSaved] = useState<string | { localPath: string }>("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const saveResult = useRef<HTMLDivElement>(null);
  const format = source?.format;
  const url = source?.url;
  const lifetime = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    const pane = viewport.current;
    if (!saved || !pane || !saveResult.current) return;
    // Reveal the result once, without scrolling the surrounding chat or skipping the start of a long path.
    const frame = pane.getBoundingClientRect();
    const result = saveResult.current.getBoundingClientRect();
    const overflow = Math.min(result.bottom - frame.bottom, result.top - frame.top);
    if (overflow > 0) pane.scrollTop += Math.ceil(overflow);
  }, [saved]);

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

  async function open(file: ModelFile, signal?: AbortSignal, tools?: PreviewTools) {
    const next = await prepare(file);
    if (signal?.aborted || lifetime.current?.signal.aborted) {
      if (next.scene) disposeModel(next.scene.model);
      return;
    }
    setAsset({ ...next, tools });
    setSaved("");
    // A rebuild replaces the geometry while keeping the current edits.
    if (!asset) setEdit(initialEdit);
  }

  function rebuild(build: BuildPreview, failure: string) {
    const signal = lifetime.current?.signal;
    if (!signal || confirmingClose) return;
    void run(async () => {
      const next = await build(signal);
      if (!signal.aborted) await open(next.file, signal, next.tools);
    }, failure);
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
  const depthAvailable = Boolean(ScanWorkspace && status.scanObject && status.editableObject);
  const tools = source ? undefined : asset?.tools;
  const originalOnly = photos && asset?.file.format === "usdz";
  const updateStatus = update.waiting && !comparing && !busy && (
    dirty ? <p role="status" className="min-w-[12rem] flex-1 rounded-lg bg-amber-500/10 px-2 py-1">
      {refresh?.blobOid ? <>
        A newer version is available.{saveCopy ? " Save a copy to keep your note." : ""}
        {" "}Clear your note in More model options to load it.
      </> : "Studio will check for updates after you finish editing."}
    </p> : update.failed ? <div role="alert" className="flex items-center gap-2">
      <span>Couldn’t update the model.{asset && " Your view is unchanged."}</span>
      <Button size="sm" variant="outline" onPress={update.retry}>Try again</Button>
    </div> : <LoadingStatus>Updating model…</LoadingStatus>
  );
  const savedModel = !!(source && asset?.scene);
  const preview = canPreview ? () => run(async () => {
    if (lifetime.current) await previewAsset(asset, edit, lifetime.current.signal);
  }, "Could not open AR. Check camera access and use a simpler model up to 12 MiB.") : undefined;
  const exportCopy = () => {
    // A synchronous download leaves the verified source and part selection intact.
    if (!asset) return;
    try {
      download(modelCopy(asset, edit), source?.path);
      setError("");
    } catch {
      setError("Could not export this model.");
    }
  };
  const copyAction = asset && saveCopy && <Button size="sm" variant={canPreview && !asset.scene ? "outline" : "primary"}
    isDisabled={busy || typeof saved !== "string"} onPress={() => void run(() => save(modelCopy(asset, edit)), saveError)}>
    {originalOnly ? "Save USDZ copy" : "Save copy"}
  </Button>;
  return <div ref={viewport} className="h-full overflow-y-auto overscroll-contain text-sm text-slate-700 dark:text-slate-200">
    <div className={savedModel ? "flex min-h-full flex-col [&>p]:px-3 [&>p]:py-2" : "mx-auto flex max-w-3xl flex-col gap-3 p-4"}>
      {!source && !asset && photos && ScanWorkspace && (
        <Suspense fallback={<LoadingStatus>Loading scanner…</LoadingStatus>}>
          <ScanWorkspace closing={confirmingClose} onHasViews={setHasViews} depthAvailable={depthAvailable}
            onOpen={open}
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
          {ScanWorkspace && <Button size="sm" variant="outline" isDisabled={busy} onPress={() => {
            setError("");
            setSaved("");
            setPhotos(true);
          }}>Scan from photos</Button>}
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
        {tools?.warning && <p role="alert">{tools.warning}</p>}
        {asset.scene ? <ModelEditor scene={asset.scene} edit={edit} onEdit={next => { setSaved(""); setEdit(next); }}
          busy={busy} updateStatus={updateStatus} savedModel={savedModel} copyAction={copyAction} fileDetails={fileDetails}
          onPreview={preview} onDownload={exportCopy} selectedPart={replaced ? null : selectedPart}
          partFocus={replaced ? { required: !!partFocus?.required, prompt: "reselect" } : partFocus}
          calibration={asset.scene.fromObjectCapture ? tools?.calibration : undefined}
          correction={tools?.correction?.({ disabled: busy || !!confirmingClose, rebuild })}
          onPick={canPick ? part => onPickPart(part, loadedOid) : undefined} /> :
          <p>Preview this USDZ model in the iOS app.</p>}
        {!savedModel && <div className="flex flex-wrap gap-2">
          {!asset.scene && preview && <Button size="sm" isDisabled={busy} onPress={preview}>View in AR</Button>}
          {copyAction}
          {!asset.scene && <Button size="sm" variant="outline" isDisabled={busy} onPress={exportCopy}>Download USDZ</Button>}
          {!source && <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => {
            setAsset(undefined);
            setHash(undefined);
            setPhotos(!!ScanWorkspace && !!onExitPhotoScan);
            setNativeScan(false);
            setSaved("");
            setError("");
          }}>Discard</Button>}
        </div>}
        {!savedModel && <p>{saveCopy ? "Save copy adds a new file to this space." : "Saving to this space is unavailable."}</p>}
      </>}
      {!asset?.scene && !status.preview && (!photos || asset) && <p>AR placement requires a supported phone running the Instafy app.</p>}
      {busy && <LoadingStatus>Working…</LoadingStatus>}
      {saved && <div ref={saveResult} className={savedModel ? "flex flex-col [&>p]:px-3 [&>p]:py-2" : "flex flex-col gap-3"}>
        {typeof saved === "string" ? <>
          <p className="break-all" role="status">Saved {saved}</p>
          {onUseSavedCopy && !originalOnly && modelFormat(saved) &&
            <Button size="sm" variant="primary" isDisabled={busy} onPress={() => onUseSavedCopy(saved)}>
              Use saved copy in chat
            </Button>}
        </> : <p className="break-all" role="alert">
          Saved {saved.localPath} on the desktop. Couldn't confirm sync. Check Files and History before making another copy.
        </p>}
      </div>}
      {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
      {source && !asset?.scene && (asset || error) && fileDetails}
      {source && !asset && error && (
        <a href={source.url} target="_blank" rel="noreferrer" className="underline">Open original in new tab</a>
      )}
    </div>
  </div>;
}
