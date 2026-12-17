import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

it("bundles the requested browser settings without copying the entire Vite environment", async () => {
  const entry = [
    "../desktopDownloads.ts",
    "../../voice/speechRoute.ts",
    "../../voice/runtimeTranscriptionClient.ts",
    "../../voice/runtimeSpeechSynthesisClient.ts",
    "../../voice/speechService.ts",
  ].map((file) => fileURLToPath(new URL(file, import.meta.url)));

  const result = await build({
    configFile: false,
    envDir: false,
    envPrefix: [],
    logLevel: "silent",
    define: {
      "import.meta.env.VITE_DESKTOP_DOWNLOADS_PREFIX": JSON.stringify("test-downloads-prefix"),
      "import.meta.env.VITE_INSTAFY_TRANSCRIPTION_MODEL": JSON.stringify("test-speech-model"),
      "import.meta.env.VITE_UNUSED_SETTING": JSON.stringify("unused-browser-setting"),
    },
    build: {
      write: false,
      lib: { entry, formats: ["es"] },
      // Exercise Vite's production replacement without building the rest of Studio.
      rollupOptions: { external: (_id, importer) => importer !== undefined },
    },
  });
  const chunks: string[] = [];
  for (const bundle of Array.isArray(result) ? result : [result]) {
    if (!("output" in bundle)) throw new Error("Expected a one-shot Vite build");
    for (const item of bundle.output) {
      if (item.type === "chunk") chunks.push(item.code);
    }
  }
  const code = chunks.join("\n");
  expect(code.includes("test-downloads-prefix")).toBe(true);
  expect(code.includes("test-speech-model")).toBe(true);
  expect(code.includes("unused-browser-setting")).toBe(false);
  expect(code.includes("VITE_UNUSED_SETTING")).toBe(false);
});
