import { isArtifactPath } from "../workspace/artifactPath";
import type {
  ArtifactChangeFile,
  ArtifactChangeGroup,
  FrontendArtifactChangeReviewContribution,
} from "./frontendFeatureModule";

// Standalone components have no virtual application manifest.
let reviews: readonly FrontendArtifactChangeReviewContribution[] = Object.freeze([]);

export function registerArtifactChangeReviews(contributions: readonly FrontendArtifactChangeReviewContribution[]): void {
  reviews = Object.freeze([...contributions]);
}

export function getArtifactChangeReviews(): readonly FrontendArtifactChangeReviewContribution[] {
  return reviews;
}

/** First valid match in manifest order, then Studio's built-in comparisons. */
export function resolveArtifactChangeReview(
  files: readonly ArtifactChangeFile[],
  fallbackProviders: readonly FrontendArtifactChangeReviewContribution[] = [],
): { provider: FrontendArtifactChangeReviewContribution; group: ArtifactChangeGroup } | null {
  if (!files.length) return null;
  const changedPaths = new Set(files.map((file) => file.path));
  for (const provider of [...reviews, ...fallbackProviders]) {
    try {
      const group = provider.resolve(files);
      if (!group || !group.label.trim() || !Array.isArray(group.paths)) continue;
      const paths = new Set(group.paths);
      if (paths.size !== group.paths.length || !paths.has(group.primaryPath)) continue;
      if (group.paths.every((path) => changedPaths.has(path) && isArtifactPath(path))) {
        return { provider, group };
      }
    } catch {
      // An optional resolver must never break the turn's ordinary file list.
    }
  }
  return null;
}
