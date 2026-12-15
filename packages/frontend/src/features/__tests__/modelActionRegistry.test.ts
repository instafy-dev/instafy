import { INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import { describe, expect, it } from "vitest";
import {
  createFrontendFeatureComposition,
  type FrontendFeatureModule,
  type SavedModelActionProps,
} from "../frontendFeatureModule";
import { getModelActions, registerModelActions } from "../modelActionRegistry";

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

  it("starts empty and exposes the actions registered by this build", async () => {
    expect(getModelActions()).toEqual([]);
    // Bootstrap must replace earlier registrations, even for an empty build.
    registerModelActions([{ id: "measure", Action }]);
    expect(getModelActions()).toEqual([{ id: "measure", Action }]);
    const { APPLICATION_FRONTEND_FEATURES } = await import("../applicationFrontendFeatureComposition");
    expect(getModelActions()).toEqual(APPLICATION_FRONTEND_FEATURES.modelActions);
    expect(Object.isFrozen(getModelActions())).toBe(true);
  });
});
