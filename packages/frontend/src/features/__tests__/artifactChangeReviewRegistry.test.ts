import { INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ArtifactChangeFile,
  ArtifactChangeGroup,
  FrontendArtifactChangeReviewContribution,
  FrontendFeatureModule,
} from "../../feature-api";
import {
  getArtifactChangeReviews,
  registerArtifactChangeReviews,
  resolveArtifactChangeReview,
} from "../artifactChangeReviewRegistry";
import { createFrontendFeatureComposition } from "../frontendFeatureModule";

const files: ArtifactChangeFile[] = [
  { path: "poster.svg", changeType: "created" },
  { path: "poster.json", changeType: "changed" },
  { path: "notes.md", changeType: "changed" },
];
const group: ArtifactChangeGroup = {
  label: "Poster",
  primaryPath: "poster.svg",
  paths: ["poster.svg", "poster.json"],
};

function provider(id: string): FrontendArtifactChangeReviewContribution {
  return { id, resolve: () => group, Comparison: () => null };
}

function fixture(id: string, reviewId: string): FrontendFeatureModule {
  return { apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION, id, artifactChangeReviews: [provider(reviewId)] };
}

afterEach(() => registerArtifactChangeReviews([]));

describe("artifact change reviews", () => {
  it("collects optional reviews in module order without global side effects", () => {
    expect(createFrontendFeatureComposition([]).artifactChangeReviews).toEqual([]);
    const composition = createFrontendFeatureComposition([fixture("one", "poster"), fixture("two", "vector")]);
    expect(composition.artifactChangeReviews.map(({ id }) => id)).toEqual(["poster", "vector"]);
    expect(getArtifactChangeReviews()).toEqual([]);
    expect(resolveArtifactChangeReview(files)).toBeNull();
  });

  it("rejects malformed or duplicate provider IDs at composition", () => {
    expect(() => createFrontendFeatureComposition([fixture("one", "bad id")]))
      .toThrow(/artifact change review contribution has invalid id/);
    expect(() => createFrontendFeatureComposition([fixture("one", "poster"), fixture("two", "poster")]))
      .toThrow(/Duplicate frontend feature artifact change review contribution id "poster"/);
  });

  it("replaces existing registrations with the application's frozen list at startup", async () => {
    registerArtifactChangeReviews([provider("fixture")]);
    const { APPLICATION_FRONTEND_FEATURES } = await import("../applicationFrontendFeatureComposition");
    expect(getArtifactChangeReviews()).toEqual(APPLICATION_FRONTEND_FEATURES.artifactChangeReviews);
    expect(Object.isFrozen(getArtifactChangeReviews())).toBe(true);
  });

  it("picks one matching provider before defaults without loading either revision", () => {
    const first = { ...provider("poster"), findBeforePath: vi.fn(), Comparison: vi.fn(() => null) };
    const fallback = { ...provider("vector"), resolve: vi.fn(() => group) };
    registerArtifactChangeReviews([{ ...provider("chart"), resolve: () => null }, first, provider("later")]);
    expect(resolveArtifactChangeReview(files, [fallback])).toEqual({ provider: first, group });
    expect(first.findBeforePath).not.toHaveBeenCalled();
    expect(first.Comparison).not.toHaveBeenCalled();
    expect(fallback.resolve).not.toHaveBeenCalled();
  });

  it("falls back after an exception and leaves ordinary file review available without a match", () => {
    registerArtifactChangeReviews([{ ...provider("broken"), resolve() { throw new Error("unavailable"); } }]);
    const fallback = provider("vector");
    expect(resolveArtifactChangeReview(files, [fallback])).toEqual({ provider: fallback, group });
    expect(resolveArtifactChangeReview(files)).toBeNull();
  });

  it.each([
    { ...group, label: "   " },
    { ...group, paths: ["poster.json"] },
    { ...group, paths: ["poster.svg", "poster.svg"] },
    { ...group, paths: ["poster.svg", "other.json"] },
    { ...group, paths: ["poster.svg", "../other.json"] },
    { ...group, paths: ["poster.svg", ".env"] },
  ])("rejects an invalid or out-of-scope group %#", (invalid) => {
    registerArtifactChangeReviews([{ ...provider("fixture"), resolve: () => invalid }]);
    expect(resolveArtifactChangeReview([
      ...files, { path: "../other.json", changeType: "unknown" }, { path: ".env", changeType: "changed" },
    ])).toBeNull();
  });
});
