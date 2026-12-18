import { blenderChangeReview } from "../blender/savedCopy";
import { mapChangeReview } from "./mapChangeReview";
import { modelChangeReview } from "./modelChangeReview";
import { documentChangeReview } from "./documentChangeReview";

// Prefer a plugin with evidence about a saved copy to a generic file viewer.
export const builtInReviews = [blenderChangeReview, modelChangeReview, mapChangeReview, documentChangeReview];
