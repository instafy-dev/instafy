#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  readLocalSupabaseStatusEnv,
  resolveLocalSupabaseAnonKey,
  resolveLocalSupabaseApiUrl,
  resolveLocalSupabaseServiceRoleKey,
} from "./lib/localSupabaseEnv.mjs";
import {
  resolvePrivateEnvPath,
  writePrivateEnvFileSync,
} from "./lib/privateEnvPaths.mjs";

const repoRoot = path.resolve(path.join(import.meta.url.replace("file://", ""), "..", ".."));
const outputPath = resolvePrivateEnvPath({
  repoRoot,
  relativePath: ".env.supabase.local",
});

function writeEnvFile(filePath, values) {
  const lines = [
    "# Auto-generated from `supabase status --output env` (local dev only).",
    "# This file is gitignored; do not commit.",
    "",
    `VITE_SUPABASE_URL=${values.apiUrl}`,
    `VITE_SUPABASE_ANON_KEY=${values.anonKey}`,
    "",
    `SUPABASE_PROJECT_URL=${values.apiUrl}`,
    `SUPABASE_SERVICE_ROLE_KEY=${values.serviceRoleKey}`,
    ...(values.jwtSecret ? [`SUPABASE_JWT_SECRET=${values.jwtSecret}`] : []),
    "",
    `SERVICE_ROLE_KEY=${values.serviceRoleKey}`,
    "",
  ];
  const writtenPath = writePrivateEnvFileSync({
    repoRoot,
    relativePath: ".env.supabase.local",
    data: `${lines.join("\n")}\n`,
    encoding: "utf-8",
  });
  if (writtenPath !== filePath) {
    throw new Error("private env path changed between resolution and write");
  }
}

try {
  const env = readLocalSupabaseStatusEnv({ cwd: repoRoot, required: true });
  // Only what this stack reports: the shell may hold a hosted project's URL and keys.
  const local = { env: {}, statusEnv: env };
  const apiUrl = resolveLocalSupabaseApiUrl(local);
  const anonKey = resolveLocalSupabaseAnonKey(local);
  const serviceRoleKey = resolveLocalSupabaseServiceRoleKey(local);
  const jwtSecret = (env.JWT_SECRET || "").trim();

  if (!apiUrl || !anonKey || !serviceRoleKey) {
    throw new Error(
      `Supabase status did not include required keys (API_URL/ANON_KEY/SERVICE_ROLE_KEY).`
    );
  }

  writeEnvFile(outputPath, { apiUrl, anonKey, serviceRoleKey, jwtSecret: jwtSecret || null });

  // set-local-frontend-env.mjs takes the shell's values before those in the file written above.
  spawnSync("node", ["scripts/set-local-frontend-env.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, VITE_SUPABASE_URL: apiUrl, VITE_SUPABASE_ANON_KEY: anonKey },
    stdio: "inherit",
  });

  console.log("[sync:supabase-local] wrote .env.supabase.local");
  console.log(`[sync:supabase-local] VITE_SUPABASE_URL=${apiUrl}`);
  console.log("[sync:supabase-local] VITE_SUPABASE_ANON_KEY=<hidden>");
  console.log("[sync:supabase-local] SUPABASE_SERVICE_ROLE_KEY=<hidden>");
} catch (error) {
  console.error(`[sync:supabase-local] ${error?.message || error}`);
  process.exit(1);
}
