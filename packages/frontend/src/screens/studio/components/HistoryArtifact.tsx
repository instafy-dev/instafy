import { lazy } from "react";
import { LazyBoundary } from "../../../components/LazyBoundary";
import { LoadingStatus } from "../../../components/LoadingStatus";
import type { historyArtifact } from "./savedArtifactReview";
import { useArtifactBeforePath } from "./useArtifactBeforePath";

const SavedVersionPreview = lazy(() => import("./SavedVersionPreview"));

export function HistoryArtifact({ artifact }: {
  artifact: NonNullable<ReturnType<typeof historyArtifact>>;
}) {
  const { comparison, head, scope, kind } = artifact;
  const { beforePath } = useArtifactBeforePath(comparison);
  const Comparison = comparison?.provider.Comparison;
  const loading = <LoadingStatus>Opening saved version…</LoadingStatus>;
  const unavailable = <p role="alert">Couldn’t open this preview. You can still view the technical changes.</p>;
  return (
    <div className="min-h-32 p-4 lg:[--model-preview-height:clamp(16rem,64dvh,48rem)]" data-testid="history-artifact">
      {kind === "document" && <h3 className="mb-2 truncate text-sm font-medium" title={scope.path}>
        {scope.path.split("/").pop()}
      </h3>}
      <LazyBoundary loading={loading} error={unavailable}>
        {beforePath === undefined ? loading : beforePath && comparison && Comparison ? (
          <Comparison {...comparison.scope} beforePath={beforePath} />
        ) : kind ? <SavedVersionPreview scope={scope} kind={kind} head={head} /> : unavailable}
      </LazyBoundary>
    </div>
  );
}
