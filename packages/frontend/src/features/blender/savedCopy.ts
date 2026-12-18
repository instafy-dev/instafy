import { isArtifactPath } from "../../workspace/artifactPath";
import { modelChangeReview } from "../artifactReviews/modelChangeReview";
import type { FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";

// The launcher publishes three new files at the root. Derive every path from
// the changed GLB or the saved tree, never follow a path supplied by JSON.
export function trio(path: string) {
  if (!isArtifactPath(path) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.glb$/.test(path)) return null;
  const stem = path.slice(0, -4);
  return [path, stem + ".blend", stem + ".scene.json"];
}

export const blenderChangeReview: FrontendArtifactChangeReviewContribution = {
  id: "blender.saved-copy",
  Comparison: modelChangeReview.Comparison,
  download: modelChangeReview.download,

  resolve(files) {
    const available = new Set(files.filter(file => file.changeType !== "deleted").map(file => file.path));
    const groups = [...available].map(trio).filter(paths => paths?.every(path => available.has(path)));
    const paths = groups[0];
    if (groups.length !== 1 || !paths) return null;
    // Only fold fresh, same-stem Blender inputs into this turn's result.
    const stem = paths[0].slice(0, -4);
    for (const file of files) {
      if (file.changeType === "created" &&
          (file.path === stem + "-recipe.json" || file.path === stem + "-change.json")) paths.push(file.path);
    }
    return { label: paths[0], primaryPath: paths[0], paths };
  },

  async findBeforePath(request) {
    const { resolveBlenderSource } = await import("./resolveBlenderSource");
    return resolveBlenderSource(request);
  },
};
