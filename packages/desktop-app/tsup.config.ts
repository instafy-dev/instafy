import { defineConfig } from "tsup";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_FEATURE_MANIFEST_ENV,
  resolveDesktopFeatureManifest,
} from "./desktopFeatureManifestSelector.js";

const require = createRequire(import.meta.url);
const desktopPackageRoot = fileURLToPath(new URL(".", import.meta.url));
const sdkFeatureModulesPath = require.resolve(
  "@instafy/sdk/feature-modules",
);
const desktopFeatureManifestPath = resolveDesktopFeatureManifest({
  packageRoot: desktopPackageRoot,
  configuredManifestPath: process.env[DESKTOP_FEATURE_MANIFEST_ENV],
});
// The web-research skill owns its link-only list; runtime-agent embeds the
// same file. Desktop bundles it from there rather than keeping a copy.
const linkOnlySitesPath = fileURLToPath(new URL(
  "../runtime-agent/assets/instafy/.agents/skills/instafy-web-research/references/link-only-sites.json",
  import.meta.url,
));
// The same skill's address-bar search engines, for the Personal Browser.
const searchEnginesPath = fileURLToPath(new URL(
  "../runtime-agent/assets/instafy/.agents/skills/instafy-web-research/references/search-engines.json",
  import.meta.url,
));

export default defineConfig({
  entry: {
    main: "src/main.ts",
    preload: "src/preload.ts",
    desktopUpdatePreload: "src/desktopUpdatePreload.ts",
    logging: "src/logging.ts",
    deepLinks: "src/deepLinks.ts",
    desktopNotifications: "src/desktopNotifications.ts",
    bluetoothSelection: "src/bluetoothSelection.ts",
    desktopFeatureManifestSelector: "desktopFeatureManifestSelector.ts",
    desktopExtensionRegistry: "src/desktopExtensionRegistry.ts",
    speechHostSupervisor: "src/speechHostSupervisor.ts",
    speechLanAdvertiser: "src/speechLanAdvertiser.ts",
    speechTunnelSupervisor: "src/speechTunnelSupervisor.ts",
    smokeParentWatchdog: "src/smokeParentWatchdog.ts",
    codexCredentialBridge: "src/codexCredentialBridge.ts",
    personalBrowserIdentity: "src/personalBrowserIdentity.ts",
    privateKeySave: "src/privateKeySave.ts",
    personalBrowserSecurity: "src/personalBrowserSecurity.ts",
    personalBrowserLinkOnly: "src/personalBrowserLinkOnly.ts",
    personalBrowserSearch: "src/personalBrowserSearch.ts",
    personalBrowserRequestGuard: "src/personalBrowserRequestGuard.ts",
    personalBrowserRedaction: "src/personalBrowserRedaction.ts",
    personalBrowserActionPolicy: "src/personalBrowserActionPolicy.ts",
    personalBrowserPageBridge: "src/personalBrowserPageBridge.ts",
    personalBrowserHumanInput: "src/personalBrowserHumanInput.ts",
    personalBrowserInputShield: "src/personalBrowserInputShield.ts",
    personalBrowserTeammateActivity: "src/personalBrowserTeammateActivity.ts",
    browserTabVideo: "src/browserTabVideo.ts",
    browserTabVideoWorker: "src/browserTabVideoWorker.ts",
    browserTabCapture: "src/browserTabCapture.ts",
    desktopWindows: "src/desktopWindows.ts",
    studioPermissions: "src/studioPermissions.ts",
    externalUrls: "src/externalUrls.ts",
    browserTabExplore: "src/browserTabExplore.ts",
    browserTabExplorePage: "src/browserTabExplorePage.ts",
    browserTabInput: "src/browserTabInput.ts",
    personalBrowserControlServer: "src/personalBrowserControlServer.ts",
    personalBrowserHost: "src/personalBrowserHost.ts",
    macComputerUse: "src/macComputerUse.ts",
    macComputerUseSetupPreload: "src/macComputerUseSetupPreload.ts",
    bundledRuntimeAgent: "src/bundledRuntimeAgent.ts",
    desktopRuntimeActivity: "src/desktopRuntimeActivity.ts",
    desktopControllerTrust: "src/desktopControllerTrust.ts",
    desktopUpdaterDownload: "src/desktopUpdaterDownload.ts",
    desktopUpdaterProgress: "src/desktopUpdaterProgress.ts",
    desktopUpdaterPromptPolicy: "src/desktopUpdaterPromptPolicy.ts"
  },
  outDir: "dist",
  format: ["cjs"],
  target: "node20",
  external: ["electron"],
  noExternal: ["@instafy/sdk", "@instafy/browser-action-policy", /^@instafy\/bind\/net$/, "electron-updater", "fs-extra"],
  esbuildOptions(options) {
    options.alias = {
      ...(options.alias ?? {}),
      "@instafy/sdk/feature-modules": sdkFeatureModulesPath,
      "virtual:instafy/desktop-feature-manifest":
        desktopFeatureManifestPath,
      "virtual:instafy/link-only-sites": linkOnlySitesPath,
      "virtual:instafy/search-engines": searchEnginesPath,
    };
  },
  sourcemap: true,
  clean: true,
  splitting: false,
  // Pinned rather than inherited: tsup 8 defaults `removeNodeProtocol` to true
  // and plans to flip it in tsup 9. tsup 7 stripped the prefix from this CJS
  // bundle — its node-protocol rewrite applied to cjs output only, which is why
  // the ESM cli and runtime-agent bundles kept theirs — so true is what keeps
  // the Electron main and preload output comparable across the upgrade.
  // Flipping it to false (`require("node:fs")`) is fine on Electron's Node, but
  // it belongs in its own change, not in a dependency bump.
  removeNodeProtocol: true,
  dts: false
});
