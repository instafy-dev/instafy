// Warm only the runtime build. The fixture still builds and resolves its own
// artifact, runs every assertion and owns its normal cleanup.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureCargoEnvironment, installCancellationSignalHandlers,
  reportCargoCompilerErrors, runOwnedProcess } from "./browser-profile-e2e.mjs";
import { reserveSupabasePorts, resolveSupabaseStartMode } from "./lib/supabaseStartMode.mjs";

// A setup failure skips the fixture that normally writes the uploaded result.
// Never persist child output, touch an earlier receipt or claim a browser proof.
function saveFailure(root, lane, stage, durationMs) {
  let directory = root;
  for (const part of ["packages", "frontend", "test-results", "browser-ci", "shared-" + lane]) {
    directory = path.join(directory, part);
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    assert.ok(fs.lstatSync(directory).isDirectory());
  }
  const receipt = { schemaVersion: 1, lane: lane === "profile" ? "shared-profile-runtime-lifecycle" : "shared-studio",
    status: "failed", stage, durationMs, proof: [] };
  fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
}

export async function startSharedBrowser(lane, {
  env = process.env, events = process, run = runOwnedProcess, reserve = reserveSupabasePorts, log = console.log, receiptRoot,
} = {}) {
  assert.ok(lane === "profile" || lane === "studio");
  assert.equal(env.CI, "true");
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.SHARED_BROWSER_RUNNER, "github-hosted");
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.ok(!env.INSTAFY_SHARED_BROWSER_COMPILER_PROXY || env.INSTAFY_SHARED_BROWSER_COMPILER_PROXY === "0");
  assert.equal(resolveSupabaseStartMode(env.SUPABASE_DATABASE_ONLY, env.SUPABASE_AUTH_ONLY, env.SUPABASE_BROWSER_TEST), "browser-test");

  const manifest = ["--locked", "--manifest-path", "packages/runtime-agent/Cargo.toml"];
  const args = lane === "profile"
    ? ["test", ...manifest, "--test", "browser_profile_e2e", "--no-run", "--message-format=json"]
    : ["build", ...manifest, "--bin", "runtime-agent", "--message-format=json"];
  const compiler = fixtureCargoEnvironment(env);
  // An outbound Cargo connection can occupy a stack port before the CLI
  // starts. Retain the serial path if the runner cannot reserve them.
  const overlap = reserve({ env });
  if (!overlap) log("[shared-browser] compile deferred to fixture");
  // Stack stdout can include local credentials. Emit only fixed diagnostics.
  function summarize(output = "") {
    if (output.includes("[supabase-stack] GHCR mirror unavailable")) log("[shared-browser] GHCR fallback");
    if (output.includes("[supabase-stack] Docker preparation failed")) log("[shared-browser] Docker preparation failed");
    if (output.includes("[supabase-stack] Image mirror budget spent")) log("[shared-browser] image mirror budget spent");
    const summary = output.match(/\[supabase-stack\] Image mirror preparation complete \(\d{1,3} images: \d{1,3} present, \d{1,3} from GHCR, \d{1,3} from ECR Public, \d{1,3} left to the CLI\)\./u);
    if (summary) log(summary[0]);
  }
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const remove = installCancellationSignalHandlers(cancellation, events);
  const started = performance.now();
  let failedStage;
  async function prepare(command, args, options) {
    let output;
    try {
      output = await run(command, args, { ...options, signal });
    } catch (error) {
      if (!signal.aborted) failedStage ??= command === "cargo" ? "setup-runtime" : "setup-supabase";
      throw error;
    }
    if (command === "pnpm") summarize(output);
    log("[shared-browser] " + lane + " " + command + " finished in " + Math.round(performance.now() - started) + " ms");
  }

  const children = [prepare("pnpm", ["supabase:up"], { env, onFailure: summarize })];
  if (overlap) children.push(prepare("cargo", args, {
    env: compiler, onFailure: output => reportCargoCompilerErrors(output, "packages/runtime-agent"),
  }));
  try {
    await Promise.all(children);
    signal.throwIfAborted();
  } catch (error) {
    const stage = failedStage ?? (signal.aborted ? "setup-cancelled" : "setup");
    cancellation.abort();
    await Promise.allSettled(children);
    if (receiptRoot) {
      try { saveFailure(receiptRoot, lane, stage, Math.round(performance.now() - started)); }
      catch { log("[shared-browser] setup failure receipt unavailable"); }
    }
    throw error;
  } finally {
    remove();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3);
  await startSharedBrowser(process.argv[2], { receiptRoot: fileURLToPath(new URL("../", import.meta.url)) });
}
