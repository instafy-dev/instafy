import { lazy } from "react";
import type { FrontendArtifactChangeReviewContribution } from "../frontendFeatureModule";
import { isMapConfigPath, localLayerPath } from "../../screens/studio/components/mapVersionPaths";

export function configFor(path: string) {
  if (isMapConfigPath(path)) return path;
  const root = path.split("/", 2).join("/") + "/";
  const relative = path.slice(root.length);
  const config = root + "map.config.json";
  return isMapConfigPath(config) && localLayerPath(relative) === relative ? config : null;
}

export const mapChangeReview: FrontendArtifactChangeReviewContribution = {
  id: "map",
  resolve(files) {
    const candidates = files.filter(file => configFor(file.path));
    const direct = candidates.find(file => isMapConfigPath(file.path));
    const primary = direct ?? candidates[0];
    if (!primary || primary.changeType !== "changed") return null;
    if (!direct && candidates.some(file => file.changeType !== "changed")) return null;
    const config = configFor(primary.path);
    if (candidates.some(file => configFor(file.path) !== config)) return null;
    const label = primary.path === config ? "Map" : "Map data";
    return {
      label,
      primaryPath: primary.path,
      paths: candidates.map(file => file.path),
    };
  },
  Comparison: lazy(() => import("./MapChangeComparison")),
};
