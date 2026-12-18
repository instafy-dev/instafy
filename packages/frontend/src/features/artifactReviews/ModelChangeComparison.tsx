import type { FileHistoryScope } from "../../screens/studio/components/fileVersionHistory";
import { lazy, useState } from "react";
import { Download, Link } from "iconoir-react";
import { IconButton } from "../../components/Button";
import { useModelCameraLink } from "../../ar/useModelCameraLink";
import { readModelVersion, type FileVersionModel } from "../../screens/studio/components/modelVersionHistory";
import type { ArtifactChangeReviewProps } from "../frontendFeatureModule";
import { VersionPair } from "./VersionPair";

const ModelVersionPreview = lazy(() => import("../../ar/ModelVersionPreview"));

export async function downloadModel(scope: FileHistoryScope, revision: string, signal: AbortSignal) {
  const version = await readModelVersion(scope, revision, signal);
  signal.throwIfAborted();
  downloadVersion(scope.path, version);
}

function downloadVersion(path: string, version: FileVersionModel) {
  const url = URL.createObjectURL(new Blob([version.bytes], { type: "model/gltf-binary" }));
  const link = document.createElement("a");
  link.download = path.split("/").pop()!;
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export default function ModelChangeComparison(props: ArtifactChangeReviewProps) {
  const [linked, setLinked] = useState(true);
  const link = useModelCameraLink(linked);
  const [left, setLeft] = useState<number | null>(null);
  const [right, setRight] = useState<number | null>(null);
  const radius = Math.max(left ?? 0, right ?? 0);
  function pane(label: string, path: string, model: FileVersionModel, ready: typeof setLeft) {
    return <section aria-label={label} className="min-w-0">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2">
        <h3 className="text-sm font-semibold">{label}</h3>
        <span className="order-last w-full truncate text-xs text-slate-500 sm:order-none sm:w-auto sm:flex-1 dark:text-slate-400"
          title={path}>{path.split("/").pop()}</span>
        <IconButton aria-label={`Download ${label.toLowerCase()} model`} variant="ghost" size="xs" tone="muted"
          className="ml-auto" onPress={() => downloadVersion(path, model)}>
          <Download className="size-4" aria-hidden />
        </IconButton>
      </div>
      <ModelVersionPreview label={`${label} · ${path}`} bytes={model.bytes} framingRadius={radius}
        onReady={ready} cameraLink={link} />
    </section>;
  }
  return <VersionPair {...props} read={readModelVersion}>{(before, after) => <>
    <div className="grid grid-cols-2 gap-2 sm:gap-4">
      {pane("Before", props.beforePath, before, setLeft)}
      {pane("After", props.group.primaryPath, after, setRight)}
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" aria-pressed={linked} onClick={() => setLinked(value => !value)}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-primary-300 aria-pressed:bg-primary-50 aria-pressed:text-primary-800 dark:border-white/15 dark:aria-pressed:border-primary-400/40 dark:aria-pressed:bg-primary-400/10 dark:aria-pressed:text-primary-200">
        <Link className="size-3.5" aria-hidden /> Link views
      </button>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {before.blobOid === after.blobOid ? "The model files are identical." :
          linked ? "Drag either model to rotate both." : "Rotate and zoom each model separately."}
      </p>
    </div>
  </>}</VersionPair>;
}
