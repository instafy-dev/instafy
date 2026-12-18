import { useEffect, useState, type ReactNode } from "react";
import { Button } from "../../components/Button";
import { InlineNotice } from "../../components/InlineNotice";
import { LoadingStatus } from "../../components/LoadingStatus";
import type { FileHistoryScope } from "../../screens/studio/components/fileVersionHistory";
import type { ArtifactChangeReviewProps } from "../frontendFeatureModule";

type PairProps<T> = ArtifactChangeReviewProps & {
  read: (scope: FileHistoryScope, commit: string, signal: AbortSignal) => Promise<T>;
  children: (before: T, after: T) => ReactNode;
};

// A dialog owns the pair. Changing turns or retrying discards both versions
// together, even when the previous origin answers after the switch.
export function VersionPair<T>(props: PairProps<T>) {
  const { projectId, originId, base, head, group, beforePath } = props;
  const [attempt, retry] = useState(0);
  return <ReadPair key={JSON.stringify([projectId, originId, base, head, beforePath, group.primaryPath, attempt])}
    {...props} retry={() => retry(n => n + 1)} />;
}

function ReadPair<T>({ projectId, originId, base, head, group: { primaryPath }, beforePath, read, children, retry }:
  PairProps<T> & { retry: () => void }) {
  const [result, setResult] = useState<{ before: T; after: T } | "failed">();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // Desktop locks its checkout during a historical read.
    async function load() {
      const before = await read({ projectId, originId, path: beforePath }, base, signal);
      signal.throwIfAborted();
      const after = await read({ projectId, originId, path: primaryPath }, head, signal);
      if (!signal.aborted) setResult({ before, after });
    }
    void load().catch(() => { if (!signal.aborted) setResult("failed"); });
    return () => controller.abort();
  }, [projectId, originId, base, head, beforePath, primaryPath, read]);

  if (!result) return <LoadingStatus>Opening saved versions…</LoadingStatus>;
  if (result === "failed") {
    return <InlineNotice role="alert" tone="danger" actions={<Button variant="ghost" size="sm" onPress={retry}>Try again</Button>}>
      Couldn’t verify both saved versions. You can still view the technical changes.
    </InlineNotice>;
  }
  return children(result.before, result.after);
}
