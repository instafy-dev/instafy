import { lazy, useEffect, useState, type ReactNode } from "react";
import { Button } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { useModelComparisonState } from "../../../features/artifactReviews/modelChangeReview";
import { readModelVersion, type FileVersionModel } from "./modelVersionHistory";
import { readMapVersion, type FileVersionMap } from "./mapVersionHistory";
import { readFileVersion, type FileHistoryScope, type FileVersionText } from "./fileVersionHistory";

const ModelComparison = lazy(() => import("../../../features/artifactReviews/ModelChangeComparison")
  .then(module => ({ default: module.ModelComparison })));
const MapComparison = lazy(() => import("../../../features/artifactReviews/MapChangeComparison")
  .then(module => ({ default: module.MapComparison })));
const DocumentComparison = lazy(() => import("../../../features/artifactReviews/DocumentChangeComparison")
  .then(module => ({ default: module.DocumentComparison })));

type PreviewKind = "model" | "document" | "map";
type SavedVersion = FileVersionText | FileVersionModel | FileVersionMap;
type Comparison = { source: SavedVersion; other: SavedVersion | null; mapBase?: FileVersionMap };

export function useComparison(scope: FileHistoryScope, kind: PreviewKind, source?: string, other?: string, latest?: string) {
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    const { signal } = controller;
    const get = (commit: string) => {
      if (kind === "map") return readMapVersion(scope, commit, signal);
      if (kind === "model") return readModelVersion(scope, commit, signal);
      return readFileVersion(scope, commit);
    };
    setComparison(null);
    setFailure(null);
    async function read(commit: string) {
      const first = await get(commit);
      if (signal.aborted) return;
      const second = other ? await get(other) : null;
      if (signal.aborted) return;
      // Pin the latest map in this dialog, even when comparing two older
      // versions. Never substitute a newer, unseen base at confirmation.
      let mapBase: FileVersionMap | undefined;
      if (kind === "map" && latest) {
        if ("features" in first && first.rev === latest) mapBase = first;
        else if (second && "features" in second && second.rev === latest) mapBase = second;
        else mapBase = await readMapVersion(scope, latest, signal).catch(() => undefined);
      }
      if (!signal.aborted) setComparison({ source: first, other: second, mapBase });
    }
    void read(source).catch(error => {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : "Couldn’t open this version.");
    });
    return () => controller.abort();
  }, [scope, kind, source, other, latest, attempt]);
  // Never show or restore the previous response under a newly selected label.
  const current = comparison?.source.rev === source && comparison?.other?.rev === other ? comparison : null;
  return { current, failure, retry: () => setAttempt(n => n + 1) };
}

// History and the file dialog both render the very objects they verified.
// Only the file dialog can nominate another open model or offer restore.
export function SavedVersionComparison({ current, path, labels, models, copy, otherPath }: {
  current: Comparison | null;
  path: string;
  labels: readonly [string, string];
  models: ReturnType<typeof useModelComparisonState>;
  copy?: { file: FileVersionModel | null; placeholder?: ReactNode } | null;
  otherPath?: string | null;
}) {
  const before = current?.source;
  const after = current?.other;
  if ((before && "bytes" in before) || copy) {
    return <ModelComparison labels={labels} state={models}
      beforePath={path} before={before && "bytes" in before ? before : null}
      afterPath={otherPath ?? path} after={copy?.file ?? (after && "bytes" in after ? after : null)}
      placeholder={copy?.placeholder} />;
  }
  if (!before) return null;
  if ("features" in before) return <MapComparison labels={labels}
    before={before} after={after && "features" in after ? after : null} />;
  if ("text" in before) return <DocumentComparison labels={labels} path={path}
    before={before.text} after={after && "text" in after ? after.text : null} />;
  return null;
}

export default function SavedVersionPreview({ scope, kind, head }: {
  scope: FileHistoryScope; kind: PreviewKind; head: string;
}) {
  const models = useModelComparisonState();
  const { current, failure, retry } = useComparison(scope, kind, head);
  if (failure) return (
    <InlineNotice role="alert" tone="danger" actions={<Button variant="ghost" size="sm" onPress={retry}>Try again</Button>}>
      Couldn’t verify this saved version. You can still view the technical changes.
    </InlineNotice>
  );
  if (!current) return <LoadingStatus>Opening saved version…</LoadingStatus>;
  return <SavedVersionComparison path={scope.path} labels={[scope.path, "Compare with"]}
    current={current} models={models} />;
}
