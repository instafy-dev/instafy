import type { FileHistoryScope } from "../../screens/studio/components/fileVersionHistory";
import { lazy, useCallback, type ReactNode } from "react";
import { useModelComparisonState } from "./modelChangeReview";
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
  const state = useModelComparisonState();
  return <VersionPair {...props} read={readModelVersion}>{(before, after) => (
    <ModelComparison before={before} after={after} beforePath={props.beforePath}
      afterPath={props.group.primaryPath} state={state} />
  )}</VersionPair>;
}

interface ModelComparisonProps {
  before: FileVersionModel | null;
  beforePath: string;
  after: FileVersionModel | null;
  afterPath: string;
  state: ReturnType<typeof useModelComparisonState>;
  labels?: readonly [string, string];
  placeholder?: ReactNode;
}

export function ModelComparison({ before, beforePath, after, afterPath, state, labels, placeholder }: ModelComparisonProps) {
  const { left, right, setLeft, setRight, linked, setLinked } = state;
  const link = useModelCameraLink(linked);
  const radius = Math.max(left?.version === before ? left.radius : 0, right?.version === after ? right.radius : 0);
  const firstReady = useCallback((radius: number | null) => {
    setLeft(before && radius ? { version: before, radius } : null);
  }, [before, setLeft]);
  const secondReady = useCallback((radius: number | null) => {
    setRight(after && radius ? { version: after, radius } : null);
  }, [after, setRight]);

  function pane(index: 0 | 1, path: string, model: FileVersionModel, ready: typeof firstReady) {
    const label = labels?.[index] ?? (index === 0 ? "Before" : "After");
    const downloadLabel = labels ? (index === 0 ? "Download selected model" : "Download comparison model")
      : `Download ${label.toLowerCase()} model`;
    return <section aria-label={label} className="min-w-0">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-x-2">
        {!labels && <h3 className="text-sm font-semibold">{label}</h3>}
        <span className={"min-w-0 truncate text-xs text-slate-500 dark:text-slate-400 " +
          (labels ? "flex-1" : "order-last w-full sm:order-none sm:w-auto sm:flex-1")} title={path}>
          {labels && beforePath !== afterPath ? path + " · " + model.rev.slice(0, 8) : path.split("/").pop()}
        </span>
        <IconButton aria-label={downloadLabel} variant="ghost" size="xs" tone="muted"
          className="ml-auto" onPress={() => downloadVersion(path, model)}>
          <Download className="size-4" aria-hidden />
        </IconButton>
      </div>
      <ModelVersionPreview key={path + model.rev} label={labels ? label : `${label} · ${path}`} bytes={model.bytes}
        framingRadius={radius} onReady={ready} cameraLink={link} />
    </section>;
  }
  return <>
    <div className={after || placeholder ? "grid grid-cols-2 gap-2 sm:gap-4" : ""}>
      {before ? pane(0, beforePath, before, firstReady) : <div />}
      {after ? pane(1, afterPath, after, secondReady) : placeholder}
    </div>
    {before && after && <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" aria-pressed={linked} onClick={() => setLinked(value => !value)}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-primary-300 aria-pressed:bg-primary-50 aria-pressed:text-primary-800 dark:border-white/15 dark:aria-pressed:border-primary-400/40 dark:aria-pressed:bg-primary-400/10 dark:aria-pressed:text-primary-200">
        <Link className="size-3.5" aria-hidden /> Link views
      </button>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        {before.blobOid === after.blobOid ? "The model files are identical." :
          linked ? "Drag either model to rotate both." : "Rotate and zoom each model separately."}
      </p>
    </div>}
  </>;
}
