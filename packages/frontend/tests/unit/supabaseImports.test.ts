import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The lint rule in .eslintrc.cjs that keeps Studio's use of Supabase to a list
// of files. CI lints Studio; this shows what the rule refuses and allows.
const frontend = fileURLToPath(new URL("../../", import.meta.url));
const repository = path.resolve(frontend, "../..");
const require = createRequire(import.meta.url);
const { ESLint } = require("eslint");
// ESLint looks for the parser and the plugins next to .eslintrc.cjs, where only
// a start through pnpm makes them visible. Named here, they are always found.
const eslint = new ESLint({
  cwd: frontend,
  resolvePluginsRelativeTo: frontend,
  overrideConfig: { parser: require.resolve("@typescript-eslint/parser") },
});

const { overrides }: { overrides: { rules: object; excludedFiles: string[] }[] } =
  require(path.join(repository, ".eslintrc.cjs"));
const listed = overrides
  .filter(({ rules }) => "@typescript-eslint/no-restricted-imports" in rules)
  .flatMap(({ excludedFiles }) => excludedFiles)
  .filter((file) => file.startsWith("packages/frontend/src/"));

async function refusals(file: string, code: string): Promise<string[]> {
  const [{ messages }] = await eslint.lintText(code, { filePath: path.join(repository, file) });
  return messages
    .filter(({ severity }: { severity: number }) => severity === 2)
    .map(({ message }: { message: string }) => message)
    .filter((message: string) => message.includes("through the controller"));
}

const NEW_FILES = ["screens/newFeature.ts", "features/NewFeature.tsx"].map((file) => `packages/frontend/src/${file}`);

// The first check also loads ESLint and its parser.
describe("Studio's use of Supabase", { timeout: 30_000 }, () => {
  it.each([
    ["the client", 'export { supabase } from "../lib/supabaseClient";'],
    ["the client by its file name", 'export { supabase } from "../lib/supabaseClient.js";'],
    ["the whole client module", 'import * as client from "../lib/supabaseClient"; export default client;'],
    ["everything the client module has", 'export * from "../lib/supabaseClient";'],
    ["the client, loaded later", 'export const load = () => import("../lib/supabaseClient");'],
    ["the service's address", 'export { supabaseUrl } from "../lib/supabaseClient";'],
    ["the service's key", 'export { supabaseAnonKey } from "../lib/supabaseClient";'],
    ["the service's key from the settings", "export const key = import.meta.env.VITE_SUPABASE_ANON_KEY;"],
    ["anything new from the client module", 'export { profilesTable } from "../lib/supabaseClient";'],
    ["the client on window", "export const client = window.__INSTAFY_SUPABASE__;"],
    ["a client of its own", 'export { createClient } from "@supabase/supabase-js";'],
    ["a part of the Supabase package", 'export { AuthClient } from "@supabase/auth-js";'],
    ["a client of its own, loaded later", 'export const load = () => import("@supabase/supabase-js");'],
  ])("refuses a new file %s", async (_what, code) => {
    for (const file of NEW_FILES) {
      await expect(refusals(file, code), file).resolves.not.toEqual([]);
    }
  });

  it.each([
    ["the session", 'export { currentSession } from "../auth/session";'],
    ["whether there is a sign-in", 'export { hasSupabaseConfig } from "../lib/supabaseClient";'],
    ["a type", 'import type { User } from "@supabase/supabase-js"; export type Person = User;'],
  ])("leaves a new file %s", async (_what, code) => {
    for (const file of NEW_FILES) {
      await expect(refusals(file, code), file).resolves.toEqual([]);
    }
  });

  it("lists only files that the rule would refuse", async () => {
    expect(listed.length).toBeGreaterThan(0);
    for (const file of listed) {
      const source = readFileSync(path.join(repository, file), "utf8");
      await expect(refusals(file, source), file).resolves.toEqual([]);
      const unlisted = file.replace(/(?=\.tsx?$)/u, "Unlisted");
      const why =
        `The rule refuses nothing in ${file}. If it no longer imports the Supabase client, ` +
        "take it off the list in .eslintrc.cjs; if it still does, the rule misses it";
      await expect(refusals(unlisted, source), why).resolves.not.toEqual([]);
    }
  });
});
