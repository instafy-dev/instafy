import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { primeProcessEnvFromLocalSupabase } from "./lib/localSupabaseEnv.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function normalizeArgs(rawArgs) {
  if (rawArgs.length > 0 && rawArgs[0] === "--") {
    return rawArgs.slice(1);
  }
  return rawArgs;
}

function printHelp() {
  console.log(
    [
      "Usage:",
      "  node scripts/test-e2e-supabase.mjs [-- <playwright args...>]",
      "",
      "Behavior:",
      "  - resets the local Supabase database",
      "  - primes local Supabase env for frontend Playwright runs",
      "  - delegates to node scripts/test-e2e.mjs run -- <args>",
    ].join("\n"),
  );
}

function runCommand(command, args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env,
      stdio: "inherit",
    });
    child.on("exit", (code) => resolve(typeof code === "number" ? code : 1));
    child.on("error", () => resolve(1));
  });
}

async function main() {
  const args = normalizeArgs(process.argv.slice(2));
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  // Not a raw `supabase db reset`: the CLI's copy of the migrations may be stale.
  const resetArgs = ["supabase:reset"];
  let resetCode = await runCommand("pnpm", resetArgs);
  if (resetCode === 3) {
    // The migrations could not be copied. `supabase:up` could not copy them either, so recycling
    // the stack would only stop it.
    process.exit(resetCode);
  }
  if (resetCode !== 0) {
    console.warn("[test:e2e:supabase] Local Supabase reset failed; recycling the local stack and retrying once.");
    await runCommand("pnpm", ["supabase:down"]);
    const upCode = await runCommand("pnpm", ["supabase:up"]);
    if (upCode !== 0) {
      process.exit(upCode);
    }
    resetCode = await runCommand("pnpm", resetArgs);
    if (resetCode !== 0) {
      process.exit(resetCode);
    }
  }

  // The local stack's values replace the shell's, which may be a hosted project's.
  const local = {};
  primeProcessEnvFromLocalSupabase(local, {
    cwd: repoRoot,
    fillApiUrl: true,
    fillAnonKey: true,
    fillServiceRole: true,
    required: true,
  });
  if (!local.VITE_SUPABASE_URL || !local.VITE_SUPABASE_ANON_KEY || !local.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      "The local Supabase stack does not report its URL and keys. Restart it with 'pnpm supabase:down' and 'pnpm supabase:up'.",
    );
  }
  Object.assign(process.env, local);

  const delegateCode = await runCommand(process.execPath, [
    path.join(repoRoot, "scripts", "test-e2e.mjs"),
    "run",
    "--",
    ...args,
  ]);
  process.exit(delegateCode);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
