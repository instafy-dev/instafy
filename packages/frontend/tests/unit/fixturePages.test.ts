import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { it } from "vitest";

const frontend = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = path.join(frontend, "tests/fixtures");
const pages = readdirSync(fixtures).filter((page) => existsSync(path.join(fixtures, page, "vite.config.ts")));

// Without a stand-in, each of these keeps a page from opening: the first finds no
// application features, the second needs a package the page's server doesn't prepare.
const needStandIns = ["src/features/applicationFrontendFeatureComposition.ts", "src/lib/supabaseClient.ts"]
  .map((file) => path.join(frontend, file));

// Fixture pages swap app modules for stand-ins. Once a component imports a name
// that a stand-in lacks, the browser refuses the page and it stays blank. A
// build stops at the same import and names it, without opening the page.
it.each(pages)("the %s fixture page has every import it needs", async (page) => {
  await build({
    root: frontend,
    configFile: path.join(fixtures, page, "vite.config.ts"),
    logLevel: "silent",
    plugins: [{
      name: "fixture-page-imports",
      enforce: "pre",
      load(id) {
        if (needStandIns.includes(id)) throw new Error("fixture pages need a stand-in for this module");
        // Styles can't keep a page from opening, and would double the time.
        return id.endsWith(".css") ? "" : undefined;
      },
    }],
    build: {
      write: false,
      rollupOptions: {
        input: path.join(fixtures, page, "index.html"),
        // Look only at the app's own modules, not at packages.
        external: /^(?!virtual:)[@a-z]/i,
        // Like a browser, check also the names that a module only passes on.
        treeshake: false,
      },
    },
  });
}, 60_000);
