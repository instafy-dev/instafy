import { lazy } from "react";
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
