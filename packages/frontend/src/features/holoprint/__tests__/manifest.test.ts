import { describe, expect, it } from "vitest";
import { createFrontendFeatureComposition } from "../../frontendFeatureModule";
import { APPLICATION_FRONTEND_FEATURE_MODULES as defaults } from "../../publicFrontendFeatureManifest";
import { HOLOPRINT_FRONTEND_FEATURE_MODULE } from "../holoprintFeatureModule";
import { APPLICATION_FRONTEND_FEATURE_MODULES as withPrinter } from "../holoprintFrontendFeatureManifest";

describe("Holoprint build selection", () => {
  it("leaves printer actions and station discovery out of standard Studio", () => {
    expect(defaults).not.toContain(HOLOPRINT_FRONTEND_FEATURE_MODULE);
    expect(createFrontendFeatureComposition(defaults).modelActions.some(action => action.id.startsWith("holoprint."))).toBe(false);
  });

  it("adds the three model controls to the same application only when selected", () => {
    expect(withPrinter).toEqual([...defaults, HOLOPRINT_FRONTEND_FEATURE_MODULE]);
    const actions = (modules: typeof defaults) =>
      createFrontendFeatureComposition(modules).modelActions.map(action => action.id);
    expect(actions(withPrinter)).toEqual([
      ...actions(defaults), "holoprint.perspective", "holoprint.placement", "holoprint.review",
    ]);
  });
});
