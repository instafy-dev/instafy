import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { startSharedBrowser } from "./start-shared-browser.mjs";

const env = {
  CI: "true", GITHUB_ACTIONS: "true", SHARED_BROWSER_RUNNER: "github-hosted", RUNNER_ENVIRONMENT: "github-hosted",
  SUPABASE_BROWSER_TEST: "1", CARGO_TARGET_DIR: "/fixture/target", CARGO_BUILD_JOBS: "2",
  TEST_DATABASE_URL: "local-only", GITHUB_TOKEN: "inert", HTTP_PROXY: "inert",
};
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function launch(lane, portsFree = true, receiptRoot) {
  const events = new EventEmitter();
  const children = new Map();
  let reserved = false;
  const reserve = options => {
    assert.equal(options.env, env);
    assert.equal(children.size, 0);
    reserved = true;
    return portsFree;
  };
  const run = (command, args, options) => new Promise((resolve, reject) => {
    assert.ok(reserved);
    children.set(command, { args, ...options, resolve, reject });
  });
  const logs = [];
  const result = startSharedBrowser(lane, { env, run, reserve, events, receiptRoot, log: text => logs.push(text) });
  return { events, children, result, logs };
}

test("if ports could not be reserved, leave the compile to the ordinary lifecycle", async () => {
  const { children, result, logs } = launch("studio", false);
  await nextTurn();
  assert.deepEqual([...children.keys()], ["pnpm"]);
  children.get("pnpm").resolve("SERVICE_ROLE_KEY: inert\n[supabase-stack] GHCR mirror unavailable for inert\n");
  await result;
  assert.match(logs.join(" "), /GHCR fallback/);
  assert.doesNotMatch(logs.join(" "), /SERVICE_ROLE_KEY|inert/);
});

for (const [lane, first, last] of [["profile", "pnpm", "cargo"], ["studio", "cargo", "pnpm"]]) {
  test(lane + " overlaps startup with its exact locked compile and waits for both", async () => {
    const { children, events, result } = launch(lane);
    await nextTurn();
    assert.equal(children.size, 2);
    const stack = children.get("pnpm"), build = children.get("cargo");
    assert.deepEqual(stack.args, ["supabase:up"]);
    assert.equal(stack.env.SUPABASE_BROWSER_TEST, "1");
    assert.equal(stack.signal, build.signal);
    assert.deepEqual(build.env, { CARGO_TARGET_DIR: env.CARGO_TARGET_DIR, CARGO_BUILD_JOBS: "2",
      ...(process.platform === "linux" && { RUSTFLAGS: "-C link-arg=-fuse-ld=lld" }) });
    const fixture = lane === "profile" ? "browser-profile-e2e" : "shared-browser-studio-e2e";
    const source = fs.readFileSync(new URL("./" + fixture + ".mjs", import.meta.url), "utf8");
    const lock = ["--locked", "--manifest-path", "packages/runtime-agent/Cargo.toml"];
    const expected = lane === "profile"
      ? ["test", ...lock, "--test", "browser_profile_e2e", "--no-run", "--message-format=json"]
      : ["build", ...lock, "--bin", "runtime-agent", "--message-format=json"];
    assert.deepEqual(build.args, expected);
    assert.ok(source.includes('run("cargo", [' + expected.map(arg => JSON.stringify(arg)).join(", ") + '], { env: cargoEnv,'));
    let settled = false;
    result.then(() => { settled = true; });
    children.get(first).resolve();
    await nextTurn();
    assert.equal(settled, false);
    children.get(last).resolve();
    await result;
    assert.deepEqual(events.eventNames(), []);
  });
}

function output(t, lane) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "shared-setup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const frontend = path.join(root, "packages/frontend");
  fs.mkdirSync(frontend, { recursive: true });
  const file = path.join(frontend, "test-results/browser-ci/shared-" + lane, "result.json");
  return { root, frontend, file };
}

for (const [stop, lane, stage] of [
  ["cargo", "profile", "setup-runtime"], ["cargo", "studio", "setup-runtime"],
  ["pnpm", "profile", "setup-supabase"], ["SIGINT", "studio", "setup-cancelled"], ["SIGTERM", "profile", "setup-cancelled"],
]) {
  test(lane + " " + stop + " aborts setup and writes only a failed receipt after cleanup", async t => {
    const { root, file } = output(t, lane);
    const { children, events, result } = launch(lane, true, root);
    let settled = false;
    const rejected = assert.rejects(result, stop.startsWith("SIG") ? /abort/i : /failed/);
    rejected.then(() => { settled = true; });
    await nextTurn();
    if (children.has(stop)) children.get(stop).reject(new Error(stop + " failed with private fixture details"));
    else events.emit(stop);
    await nextTurn();
    assert.equal(settled, false);
    assert.equal(fs.existsSync(file), false);
    for (const child of children.values()) {
      assert.equal(child.signal.aborted, true);
      // Even if both processes race cancellation and exit successfully, fail the step.
      child.resolve();
    }
    await rejected;
    assert.deepEqual(events.eventNames(), []);
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(Number.isSafeInteger(receipt.durationMs) && receipt.durationMs >= 0);
    assert.deepEqual(receipt, { schemaVersion: 1, lane: lane === "profile" ? "shared-profile-runtime-lifecycle" : "shared-studio",
      status: "failed", stage, durationMs: receipt.durationMs, proof: [] });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["result.json"]);
  });
}

test("successful setup leaves receipts to the browser fixture", async t => {
  const { root, file } = output(t, "studio");
  const { children, result } = launch("studio", true, root);
  for (const child of children.values()) child.resolve();
  await result;
  assert.equal(fs.existsSync(file), false);
});

for (const obstacle of ["existing receipt", "symlink"]) {
  test(obstacle + " cannot redirect a write or mask the original failure", async t => {
    const { root, frontend, file } = output(t, "profile");
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    if (obstacle === "symlink") fs.symlinkSync(other, path.join(frontend, "test-results"), "dir");
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "original");
    }
    const { result, children, logs } = launch("profile", false, root);
    const original = new Error("failed with private fixture details");
    children.get("pnpm").reject(original);
    await assert.rejects(result, error => error === original);
    assert.deepEqual(fs.readdirSync(other), []);
    if (obstacle === "existing receipt") assert.equal(fs.readFileSync(file, "utf8"), "original");
    assert.equal(logs.at(-1), "[shared-browser] setup failure receipt unavailable");
  });
}

test("refuse unexpected lane, runner, stack profile or proxy before starting a process", async () => {
  let calls = 0;
  for (const override of [{ CI: "false" }, { GITHUB_ACTIONS: "" }, { SHARED_BROWSER_RUNNER: "self-hosted" },
    { RUNNER_ENVIRONMENT: "self-hosted" }, { RUNNER_ENVIRONMENT: "" },
    { SUPABASE_BROWSER_TEST: "0" }, { SUPABASE_DATABASE_ONLY: "1" }, { SUPABASE_AUTH_ONLY: "1" },
    { INSTAFY_SHARED_BROWSER_COMPILER_PROXY: "1" }]) {
    await assert.rejects(startSharedBrowser("studio", { env: { ...env, ...override }, reserve() { calls++; }, run() { calls++; } }));
  }
  await assert.rejects(startSharedBrowser("other", { env, reserve() { calls++; }, run() { calls++; } }));
  assert.equal(calls, 0);
});
