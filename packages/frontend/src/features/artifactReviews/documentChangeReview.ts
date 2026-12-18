import { lazy } from "react";
import type { FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";
import { isArtifactPath } from "../../workspace/artifactPath";

export const documentChangeReview: FrontendArtifactChangeReviewContribution = {
  id: "document",
  resolve(files) {
    if (files.length !== 1) return null;
    const { path, changeType } = files[0];
    if (changeType !== "changed" && changeType !== "created") return null;
    if (!isArtifactPath(path) || !/\.(?:md|markdown|txt|csv|tsv)$/i.test(path)) return null;
    return { label: path.split("/").at(-1)!, primaryPath: path, paths: [path] };
  },
  Comparison: lazy(() => import("./DocumentChangeComparison")),
};
