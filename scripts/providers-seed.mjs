#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  readLocalSupabaseStatusEnv,
  resolveLocalOnlyDbUrl,
  resolveLocalSupabaseDbUrl,
  withoutPostgresVariables,
} from "./lib/localSupabaseEnv.mjs";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  const code = result.status ?? result.code ?? 1;
  if (code !== 0) {
    const detail = result.error ? ` (${result.error.message})` : "";
    // Not the arguments: they hold the database URL with its password.
    throw new Error(`${command} failed with exit code ${code}${detail}`);
  }
}

function commandExists(command) {
  const result = spawnSync(command, ["--version"], { stdio: "ignore" });
  return !result.error && (result.status ?? 1) === 0;
}

function escapeSqlLiteral(value) {
  return value.replace(/'/g, "''");
}

function resolveDbUrl(resolve) {
  const dbUrl = resolve({
    env: process.env,
    statusEnv: readLocalSupabaseStatusEnv({ required: true }),
  });
  if (!dbUrl) {
    throw new Error("supabase status output did not include DB_URL");
  }
  return dbUrl;
}

function runSql(dbUrl, sql, env = process.env) {
  if (commandExists("psql")) {
    run("psql", ["-d", dbUrl, "-v", "ON_ERROR_STOP=1", "-c", sql], { env });
    return;
  }

  const container = (process.env.SUPABASE_DB_CONTAINER || "supabase_db_supabase").trim();
  run("docker", [
    "exec",
    "-i",
    container,
    "psql",
    "-U",
    "postgres",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    sql,
  ]);
}

function buildDefaultProviderSql() {
  const endpoint = (process.env.DEV_PROVIDER_ENDPOINT || "").trim();
  const token = (process.env.DEV_PROVIDER_AUTH_TOKEN || "dev-provider-token").trim();

  if (endpoint) {
    const endpointSql = escapeSqlLiteral(endpoint);
    const tokenSql = escapeSqlLiteral(token);
    return [
      `insert into runtime_providers (id, display_name, kind, endpoint, auth_token) values ('runtime','Local Provider','external_http','${endpointSql}','${tokenSql}') on conflict (id) do update set endpoint = excluded.endpoint, auth_token = excluded.auth_token, kind = excluded.kind;`,
      `insert into runtime_providers (id, display_name, kind, endpoint, auth_token) values ('instafy-cloud','Instafy Cloud (local)','external_http','${endpointSql}','${tokenSql}') on conflict (id) do update set endpoint = excluded.endpoint, auth_token = excluded.auth_token, kind = excluded.kind;`,
      `insert into runtime_providers (id, display_name, kind, endpoint, auth_token) values ('self-hosted','Self-hosted Provider','external_http','${endpointSql}','${tokenSql}') on conflict (id) do update set endpoint = excluded.endpoint, auth_token = excluded.auth_token, kind = excluded.kind;`,
    ].join("\n");
  }

  return [
    "insert into runtime_providers (id, display_name, kind) values ('runtime','Local Docker','docker') on conflict (id) do nothing;",
    "insert into runtime_providers (id, display_name, kind) values ('instafy-cloud','Instafy Cloud (local)','docker') on conflict (id) do nothing;",
    "insert into runtime_providers (id, display_name, kind) values ('self-hosted','Self-hosted Docker','docker') on conflict (id) do nothing;",
  ].join("\n");
}

function buildHetznerProviderSql() {
  const raw = (process.env.HETZNER_PROVIDER_METADATA || "{}").trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `HETZNER_PROVIDER_METADATA must be valid JSON (got ${raw.slice(0, 200)}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const normalized = JSON.stringify(parsed);
  const normalizedSql = escapeSqlLiteral(normalized);

  const endpoint = (process.env.HETZNER_PROVIDER_ENDPOINT || "").trim();
  const authToken = (process.env.HETZNER_PROVIDER_AUTH_TOKEN || "").trim();

  const endpointSql = endpoint ? `'${escapeSqlLiteral(endpoint)}'` : "null";
  const authTokenSql = authToken ? `'${escapeSqlLiteral(authToken)}'` : "null";

  return `insert into runtime_providers (id, display_name, kind, endpoint, auth_token, metadata)
values ('hetzner','Hetzner Cloud','hetzner', ${endpointSql}, ${authTokenSql}, coalesce(nullif('${normalizedSql}',''), '{}')::jsonb)
on conflict (id) do update set
  display_name = excluded.display_name,
  kind = excluded.kind,
  endpoint = coalesce(excluded.endpoint, runtime_providers.endpoint),
  auth_token = coalesce(excluded.auth_token, runtime_providers.auth_token),
  metadata = excluded.metadata;`;
}

function printUsage() {
  console.log("Usage: node scripts/providers-seed.mjs <default|hetzner>");
}

async function main() {
  const [command] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printUsage();
    process.exitCode = command ? 0 : 1;
    return;
  }

  if (command === "default") {
    // Providers of a local stack, which replace the ones a database has: only in the database its
    // controller uses (DATABASE_URL or the stack's own), and never in a hosted one.
    const { DATABASE_URL } = process.env;
    const dbUrl = resolveDbUrl(({ statusEnv }) => resolveLocalOnlyDbUrl({ env: { DATABASE_URL }, statusEnv }));
    runSql(dbUrl, buildDefaultProviderSql(), withoutPostgresVariables());
    return;
  }
  if (command === "hetzner") {
    runSql(resolveDbUrl(resolveLocalSupabaseDbUrl), buildHetznerProviderSql());
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[providers-seed] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
