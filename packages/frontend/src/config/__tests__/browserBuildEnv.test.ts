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
      "import.meta.env.VITE_DOWNLOADS_BASE_URL": JSON.stringify("https://downloads.example.test"),
      "import.meta.env.VITE_INSTAFY_SPEECH_BASE_URL": JSON.stringify("https://speech.example.test"),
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
  expect(code.includes("https://downloads.example.test")).toBe(true);
  expect(code.includes("https://speech.example.test")).toBe(true);
  expect(code.includes("unused-browser-setting")).toBe(false);
  expect(code.includes("VITE_UNUSED_SETTING")).toBe(false);
});
