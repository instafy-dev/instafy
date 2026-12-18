import { lazy } from "react";
import type { FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";
import { isMapConfigPath, mapConfigFor } from "../../screens/studio/components/mapVersionPaths";

export const mapChangeReview: FrontendArtifactChangeReviewContribution = {
  id: "map",
  resolve(files) {
    const candidates = files.filter(file => mapConfigFor(file.path));
    const direct = candidates.find(file => isMapConfigPath(file.path));
    const primary = direct ?? candidates[0];
    if (!primary || primary.changeType !== "changed") return null;
    if (!direct && candidates.some(file => file.changeType !== "changed")) return null;
    const config = mapConfigFor(primary.path);
    if (candidates.some(file => mapConfigFor(file.path) !== config)) return null;
    const label = primary.path === config ? "Map" : "Map data";
    return {
      label,
      primaryPath: primary.path,
      paths: candidates.map(file => file.path),
    };
  },
  Comparison: lazy(() => import("./MapChangeComparison")),
};
