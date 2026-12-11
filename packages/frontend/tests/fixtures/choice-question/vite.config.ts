import path from "node:path";
import { defineConfig, type UserConfig } from "vite";
import browserUiConfig from "../../../vite.ci-ui.config";
import { choiceQuestionBoundaries } from "./boundaries";

export default defineConfig({
  ...(browserUiConfig as UserConfig),
  plugins: [...((browserUiConfig as UserConfig).plugins ?? []), {
    name: "choice-question-data-boundaries",
    enforce: "pre",
    resolveId(source, importer) {
      const resolved = source.startsWith(".") && importer ? path.resolve(path.dirname(importer), source) : source;
      for (const suffix of Object.keys(choiceQuestionBoundaries)) {
        if (resolved.endsWith(suffix) || resolved.endsWith(suffix.replace(/\.(tsx?|jsx?)$/, ""))) {
          return `\0choice-question:${suffix}`;
        }
      }
    },
    load(id) {
      const prefix = "\0choice-question:";
      return id.startsWith(prefix) ? choiceQuestionBoundaries[id.slice(prefix.length)] : null;
    },
  }],
});
