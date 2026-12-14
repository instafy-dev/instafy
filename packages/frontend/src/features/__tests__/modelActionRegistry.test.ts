import { INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import { describe, expect, it } from "vitest";
import {
  createFrontendFeatureComposition,
  type FrontendFeatureModule,
  type SavedModelActionProps,
} from "../frontendFeatureModule";
import { getModelActions } from "../modelActionRegistry";
import { APPLICATION_FRONTEND_FEATURE_MODULES } from "../publicFrontendFeatureManifest";

function Action({ blockedReason }: SavedModelActionProps) {
  return blockedReason;
}

function fixture(id: string, actionId: string): FrontendFeatureModule {
  return { apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION, id, modelActions: [{ id: actionId, Action }] };
}

describe("saved model actions", () => {
  it("collects optional actions in module order without registering them globally", () => {
    expect(createFrontendFeatureComposition([]).modelActions).toEqual([]);
    const composition = createFrontendFeatureComposition([
      fixture("fixture.one", "measure"), fixture("fixture.two", "export"),
    ]);
    expect(composition.modelActions).toEqual([{ id: "measure", Action }, { id: "export", Action }]);
  });

  it("rejects invalid and duplicate action IDs", () => {
    expect(() => createFrontendFeatureComposition([fixture("fixture.one", "bad id")]))
      .toThrow(/model action contribution has invalid id/);
    expect(() => createFrontendFeatureComposition([
      fixture("fixture.one", "measure"), fixture("fixture.two", "measure"),
    ])).toThrow(/Duplicate frontend feature model action contribution id "measure"/);
  });

  it("includes the independent perspective and print review actions in the public build", () => {
    const { modelActions } = createFrontendFeatureComposition(APPLICATION_FRONTEND_FEATURE_MODULES);
    expect(modelActions.map((action) => action.id)).toEqual(["holoprint.perspective", "holoprint.placement", "holoprint.review"]);
  });

  it("starts empty and exposes the actions registered by this build", async () => {
    expect(getModelActions()).toEqual([]);
    const { APPLICATION_FRONTEND_FEATURES } = await import("../applicationFrontendFeatureComposition");
    expect(getModelActions()).toEqual(APPLICATION_FRONTEND_FEATURES.modelActions);
    expect(Object.isFrozen(getModelActions())).toBe(true);
  });
});
