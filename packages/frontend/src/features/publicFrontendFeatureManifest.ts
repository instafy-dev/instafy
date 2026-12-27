import { PUBLIC_CORE_FRONTEND_FEATURE_MODULE } from "./publicCoreFrontendFeatureModule";
import { SILHOUETTE_SCAN_MODULE } from "./silhouette/silhouetteFeatureModule";
import { SPATIAL_SCAN_MODULE } from "./spatial/spatialFeatureModule";
import { CLAUDE_CODE_FRONTEND_FEATURE_MODULE } from "./claudeCode/claudeCodeFeatureModule";

export const APPLICATION_FRONTEND_FEATURE_MODULES = Object.freeze([
  PUBLIC_CORE_FRONTEND_FEATURE_MODULE,
  CLAUDE_CODE_FRONTEND_FEATURE_MODULE,
  SILHOUETTE_SCAN_MODULE,
  SPATIAL_SCAN_MODULE,
]);
