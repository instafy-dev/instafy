import { createRequire } from "node:module";
import { build, type ConfigEnv, type Plugin, type UserConfig } from "vite";
import { expect, it } from "vitest";
import viteConfig from "../../vite.config";

it("builds the code editor's styles into its script and publishes its notices", async () => {
  const resolve = viteConfig as unknown as (env: ConfigEnv) => UserConfig;
  const plugins = (resolve({ mode: "development", command: "serve" }).plugins as Plugin[])
    .filter((plugin) => plugin?.name?.startsWith("instafy:code-editor-"));

  const result = await build({
    configFile: false,
    envDir: false,
    logLevel: "silent",
    plugins,
    build: {
      write: false,
      // The editor's smallest part with styles, and the one with the icon font.
      rollupOptions: { input: createRequire(import.meta.url).resolve("monaco-editor/esm/vs/base/browser/ui/codicons/codiconStyles.js") },
    },
  });
  if (!("output" in result)) throw new Error("Expected a one-shot Vite build");

  const files = result.output.map((item) => item.fileName);
  expect(files.filter((file) => file.endsWith(".css"))).toEqual([]);
  const font = files.find((file) => file.endsWith(".ttf"));
  expect(font).toBeDefined();
  const script = result.output.map((item) => item.type === "chunk" ? item.code : "").join("");
  expect(script).toContain(".codicon[class*=codicon-]");
  expect(script).toContain(`url(/${font})`);
  const notices = result.output.find((item) => item.fileName.includes("monaco-editor-notices"));
  expect(notices?.type === "asset" && String(notices.source)).toContain("Microsoft Corporation");
});
