import { lazy } from "react";
import { defineInstafyFeatureModule, INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import type { FrontendFeatureModule } from "../frontendFeatureModule";

export const HOLOPRINT_FRONTEND_FEATURE_MODULE: FrontendFeatureModule = defineInstafyFeatureModule({
  id: "instafy.holoprint",
  apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION,
  modelActions: [
    { id: "holoprint.perspective", Action: lazy(() => import("./PerspectiveAction")) },
    {
      id: "holoprint.placement",
      Action: lazy(() => import("./PlacementAction")),
      Receiver: lazy(() => import("./PlacementReceiver")),
    },
    { id: "holoprint.review", Action: lazy(() => import("./PrintReviewAction")) },
  ],
});
