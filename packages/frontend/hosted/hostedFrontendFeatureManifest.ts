import { PUBLIC_CORE_FRONTEND_FEATURE_MODULE } from "../src/features/publicCoreFrontendFeatureModule";
import { SILHOUETTE_SCAN_MODULE } from "../src/features/silhouette/silhouetteFeatureModule";
import { SPATIAL_SCAN_MODULE } from "../src/features/spatial/spatialFeatureModule";
import { CLAUDE_CODE_FRONTEND_FEATURE_MODULE } from "../src/features/claudeCode/claudeCodeFeatureModule";
import { STUDIO_PERFORMANCE_FEATURE_MODULE } from "./performance/featureModule";

export const APPLICATION_FRONTEND_FEATURE_MODULES = Object.freeze([
  PUBLIC_CORE_FRONTEND_FEATURE_MODULE,
  CLAUDE_CODE_FRONTEND_FEATURE_MODULE,
  SILHOUETTE_SCAN_MODULE,
  SPATIAL_SCAN_MODULE,
  STUDIO_PERFORMANCE_FEATURE_MODULE,
]);
