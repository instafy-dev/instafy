import { lazy, useState } from "react";
import type { FileVersionModel } from "../../screens/studio/components/modelVersionHistory";
import type { FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";

export const modelChangeReview: FrontendArtifactChangeReviewContribution = {
  id: "model.glb",
  resolve(files) {
    const models = files.filter(({ path }) => /\.glb$/i.test(path));
    if (models.length !== 1) return null;
    const { path } = models[0];
    return { label: path.split("/").pop()!, primaryPath: path, paths: [path] };
  },
  async download({ projectId, originId, head, group, signal }) {
    const { downloadModel } = await import("./ModelChangeComparison");
    await downloadModel({ projectId, originId, path: group.primaryPath }, head, signal);
  },
  Comparison: lazy(() => import("./ModelChangeComparison")),
};

// A readiness result belongs to one verified version, never to the slot
// it used to occupy. History also uses this to guard restore and chat.
type ReadyModel = { version: FileVersionModel; radius: number };

export function useModelComparisonState() {
  const [left, setLeft] = useState<ReadyModel | null>(null);
  const [right, setRight] = useState<ReadyModel | null>(null);
  const [linked, setLinked] = useState(true);
  return { left, right, setLeft, setRight, linked, setLinked };
}
