import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "tailwindcss";
import {
  FRONTEND_FEATURE_MANIFEST_ENV,
  PUBLIC_FRONTEND_FEATURE_MANIFEST_RELATIVE_PATH,
  resolveFrontendFeatureManifest,
} from "./featureManifestSelector.js";

// Tailwind scans files even when Vite never imports them. Features absent
// from both bundled manifests can opt out of those scans. Custom manifests
// can compose any combination of features, so keep their existing coverage.
const packageRoot = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
const manifest = resolveFrontendFeatureManifest({
  packageRoot,
  configuredManifestPath: process.env[FRONTEND_FEATURE_MANIFEST_ENV],
});
const manifestPath = relative(packageRoot, realpathSync(manifest)).replaceAll("\\", "/");
const bundled = manifestPath === PUBLIC_FRONTEND_FEATURE_MANIFEST_RELATIVE_PATH ||
  manifestPath === "hosted/hostedFrontendFeatureManifest.ts";
const features = join(packageRoot, "src/features");
const exclusions = bundled
  ? readdirSync(features, { withFileTypes: true })
      .filter(dir => dir.isDirectory() && existsSync(join(features, dir.name, "tailwind.optional")))
      .map(dir => `!./src/features/${dir.name}/**`)
  : [];

const config: Config = {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}", ...exclusions],
  plugins: []
};

export default config;
