import { APPLICATION_FRONTEND_FEATURE_MODULES } from "virtual:instafy/frontend-feature-manifest";
import { registerArtifactChangeReviews } from "./artifactChangeReviewRegistry";
import { registerFilePreparations } from "./filePreparation";
import { createFrontendApplicationComposition } from "./frontendApplicationComposition";
import { registerModelActions, registerPhotoScanner } from "./modelActionRegistry";
import { registerTurnEngines } from "./turnEngineRegistry";

export const APPLICATION_FRONTEND_FEATURE_COMPOSITION =
  createFrontendApplicationComposition(
    APPLICATION_FRONTEND_FEATURE_MODULES,
  );

export const APPLICATION_FRONTEND_FEATURES =
  APPLICATION_FRONTEND_FEATURE_COMPOSITION.features;

// Core components can read these registries even in standalone builds where
// Vite does not supply an application manifest.
registerTurnEngines(APPLICATION_FRONTEND_FEATURES.turnEngines);
registerModelActions(APPLICATION_FRONTEND_FEATURES.modelActions);
registerArtifactChangeReviews(APPLICATION_FRONTEND_FEATURES.artifactChangeReviews);
registerPhotoScanner(APPLICATION_FRONTEND_FEATURES.photoScanner);
registerFilePreparations(APPLICATION_FRONTEND_FEATURES.filePreparations);

export const APPLICATION_FRONTEND_REGISTRATION_INPUTS =
  APPLICATION_FRONTEND_FEATURE_COMPOSITION.registrations;
