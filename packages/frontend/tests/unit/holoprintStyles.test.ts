// @vitest-environment node
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRONTEND_FEATURE_MANIFEST_ENV } from "../../featureManifestSelector.js";

const exclusion = "!./src/features/holoprint/**";

async function sources(path?: string) {
  vi.stubEnv(FRONTEND_FEATURE_MANIFEST_ENV, path && fileURLToPath(new URL(path, import.meta.url)));
  vi.resetModules();
  return (await import("../../tailwind.config.js")).default.content;
}

describe("workshop styles", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "../../src/features/publicFrontendFeatureManifest.ts", "../../hosted/hostedFrontendFeatureManifest.ts"])(
    "keeps workshop-only utilities out of the bundled manifest %s",
    async path => {
      expect(await sources(path)).toContain(exclusion);
    },
  );

  it("keeps the optional UI styled when the workshop manifest is selected", async () => {
    expect(await sources("../../src/features/holoprint/holoprintFrontendFeatureManifest.ts")).not.toContain(exclusion);
  });
});
