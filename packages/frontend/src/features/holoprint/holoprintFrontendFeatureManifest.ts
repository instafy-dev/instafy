import { APPLICATION_FRONTEND_FEATURE_MODULES as defaults } from "../publicFrontendFeatureManifest";
import { HOLOPRINT_FRONTEND_FEATURE_MODULE } from "./holoprintFeatureModule";

export const APPLICATION_FRONTEND_FEATURE_MODULES = Object.freeze([
  ...defaults,
  HOLOPRINT_FRONTEND_FEATURE_MODULE,
]);
