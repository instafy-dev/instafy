import { useEffect, useRef, useState } from "react";
import { CubeScan } from "iconoir-react";
import { Button } from "../components/Button";
import { Input } from "../components/Input";
import { LoadingStatus } from "../components/LoadingStatus";
import { editedGlb, initialEdit, type Edit } from "./glb";
import { checkSize, modelFormat, readModel, type ModelFile, type ModelFormat } from "./modelFile";
import { disposeModel, exportUsdz, loadScene, mountView, type ModelScene } from "./modelScene";
import { capabilities, measure, NO_AR, previewFormat, previewModel, scan } from "./nativeAR";

export interface ARWorkspaceProps {
  source?: { format: ModelFormat; url: string };
  saveCopy?: (format: ModelFormat | "json", bytes: Uint8Array) => Promise<string>;
}

type Asset = { file: ModelFile; scene?: ModelScene };

async function prepare(file: ModelFile): Promise<Asset> {
  if (file.format === "glb") return { file, scene: await loadScene(file.bytes) };
  // USDZ is opaque here. Only the native viewer validates and opens the archive.
  if (new DataView(file.bytes.buffer).getUint32(0, true) !== 0x04034b50) throw new Error("Invalid USDZ.");
  return { file };
}

function ModelEditor({ scene, edit, onEdit, busy }: {
  scene: ModelScene;
  edit: Edit;
  onEdit: (value: Edit) => void;
  busy: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof mountView> | null>(null);
  const [dimensions, setDimensions] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    try {
      view.current = mountView(canvas.current!, scene);
      return () => {
        view.current?.dispose();
        view.current = null;
      };
    } catch {
      setFailed(true);
    }
  }, [scene]);
  const { percent, yaw } = edit;
  useEffect(() => {
    if (view.current) setDimensions(view.current.update({ percent, yaw, note: "" }));
  }, [percent, yaw, scene]);

  return <>
    <div className="relative overflow-hidden rounded-xl bg-slate-100">
      <canvas className="block h-[min(42dvh,26rem)] min-h-44 w-full touch-none cursor-grab active:cursor-grabbing"
        aria-label="3D model" ref={canvas} />
      {failed ? <p className="absolute inset-4 text-slate-700" role="alert">3D preview requires WebGL 2.</p> :
        <span className="absolute bottom-3 left-3 rounded-lg bg-white/90 px-2 py-1 text-xs tabular-nums text-slate-700">
          {dimensions} mm
        </span>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span>Drag to orbit. Pinch or scroll to zoom.</span>
      <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => {
        view.current?.reset();
        onEdit({ ...initialEdit, note: edit.note });
      }}>Reset view</Button>
    </div>
    {(["percent", "yaw"] as const).map(key => {
      const scale = key === "percent";
      return <label className="flex items-center gap-3 tabular-nums" key={key}>
        <span className="w-16">{scale ? "Scale" : "Rotation"}</span>
        <input className="min-w-0 flex-1 accent-primary-600" type="range" min={scale ? 10 : -180}
          max={scale ? 300 : 180} value={edit[key]} disabled={busy} aria-label={scale ? "Scale" : "Rotation"}
          onChange={event => onEdit({ ...edit, [key]: event.target.valueAsNumber })} />
        <span className="w-12 text-right">{edit[key]}{scale ? "%" : "°"}</span>
      </label>;
    })}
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

export default function ARWorkspace({ source, saveCopy }: ARWorkspaceProps) {
  const [status, setStatus] = useState(NO_AR);
  const [asset, setAsset] = useState<Asset>();
  const [distance, setDistance] = useState<number>();
  const [edit, setEdit] = useState(initialEdit);
  const [busy, setBusy] = useState(Boolean(source));
  const [message, setMessage] = useState("");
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

  async function run(task: () => Promise<void>, failure: string) {
    if (busy) return;
    setError("");
    setMessage("");
    setBusy(true);
    try {
      await task();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function open(file: ModelFile) {
    const next = await prepare(file);
    if (lifetime.current?.signal.aborted) {
      if (next.scene) disposeModel(next.scene.model);
      return;
    }
    setAsset(next);
    setEdit(initialEdit);
  }

  function copy({ file }: Asset): ModelFile {
    return file.format === "glb" ? { format: "glb", bytes: editedGlb(file.bytes, edit) } : file;
  }

  async function save(file: { format: ModelFormat | "json"; bytes: Uint8Array }) {
    if (saveCopy) setMessage(`Saved ${await saveCopy(file.format, file.bytes)}`);
  }

  const saveError = "Could not save this copy. Check space access and available storage.";
  const canPreview = asset && status.preview && (asset.scene || asset.file.format === previewFormat());
  return <div className="h-full overflow-y-auto overscroll-contain text-sm text-slate-700 dark:text-slate-200">
    <div className="mx-auto flex max-w-3xl flex-col gap-3 p-4">
      {!source && !asset && <>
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
          {(["scanObject", "scanRoom"] as const).map(method => status[method] && (
            <Button key={method} size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
              const file = await scan(method);
              if (file) await open(file);
            }, "Scan failed. Check camera access and try a smaller scan (up to 12 MiB).")}>
              {method === "scanObject" ? "Scan object" : "Scan room"}
            </Button>
          ))}
          {status.measure && <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
            const metres = await measure();
            if (metres !== null) setDistance(metres);
          }, "Measurement failed. Check camera access and tracking.")}>Measure</Button>}
        </div>
        {distance !== undefined && <div className="flex flex-wrap items-center gap-2">
          <span>Approx. {(distance * 1000).toFixed(1)} mm</span>
          {saveCopy && <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void run(() =>
            save({ format: "json", bytes: new TextEncoder().encode(JSON.stringify({ metres: distance, approximate: true })) }),
          saveError)}>Save measurement</Button>}
        </div>}
        <p>Scans and measurements stay on your device until you save them to this space.</p>
      </>}
      {asset && <>
        {asset.scene ? <ModelEditor scene={asset.scene} edit={edit} onEdit={setEdit} busy={busy} /> :
          <p>USDZ model · {(asset.file.bytes.length / 1048576).toFixed(2)} MiB. Preview it in the iOS app.</p>}
        <div className="flex flex-wrap gap-2">
          {canPreview && <Button size="sm" isDisabled={busy} onPress={() => void run(async () => {
            const file = previewFormat() === "usdz" && asset.scene
              ? { format: "usdz" as const, bytes: await exportUsdz(asset.scene, edit) } : copy(asset);
            if (!lifetime.current?.signal.aborted) await previewModel(file);
          }, "Could not open AR. Check camera access and use a simpler model up to 12 MiB.")}>View in AR</Button>}
          {saveCopy && <Button size="sm" variant={canPreview ? "outline" : "primary"} isDisabled={busy}
            onPress={() => void run(() => save(copy(asset)), saveError)}>Save copy</Button>}
          <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void run(async () => {
            download(copy(asset));
          }, "Could not export this model.")}>Download {asset.file.format.toUpperCase()}</Button>
          {!source && <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => {
            setAsset(undefined);
            setMessage("");
            setError("");
          }}>Discard</Button>}
        </div>
        <p>{saveCopy ? "Save copy adds a new file to this space." : "Saving to this space is unavailable."}</p>
      </>}
      {!status.preview && <p>AR placement requires a supported phone running the Instafy app.</p>}
      {busy && <LoadingStatus>Working…</LoadingStatus>}
      {message && <p className="break-all" role="status">{message}</p>}
      {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
      {source && !asset && error && (
        <a href={source.url} target="_blank" rel="noreferrer" className="underline">Open original in new tab</a>
      )}
    </div>
  </div>;
}
