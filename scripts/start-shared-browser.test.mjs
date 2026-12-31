import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import test from "node:test";
import { startSharedBrowser } from "./start-shared-browser.mjs";

const env = {
  CI: "true", GITHUB_ACTIONS: "true", SHARED_BROWSER_RUNNER: "github-hosted", RUNNER_ENVIRONMENT: "github-hosted",
  SUPABASE_BROWSER_TEST: "1", CARGO_TARGET_DIR: "/fixture/target", CARGO_BUILD_JOBS: "2",
  TEST_DATABASE_URL: "local-only", GITHUB_TOKEN: "inert", HTTP_PROXY: "inert",
};
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function launch(lane, portsFree = true) {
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
  const result = startSharedBrowser(lane, { env, run, reserve, events, log: text => logs.push(text) });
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

for (const stop of ["cargo", "pnpm", "SIGINT", "SIGTERM"]) {
  test(stop + " aborts unfinished startup and waits for cleanup", async () => {
    const { children, events, result } = launch("profile");
    let settled = false;
    const rejected = assert.rejects(result, stop.startsWith("SIG") ? /abort/i : /failed/);
    rejected.then(() => { settled = true; });
    await nextTurn();
    if (children.has(stop)) children.get(stop).reject(new Error(stop + " failed"));
    else events.emit(stop);
    await nextTurn();
    assert.equal(settled, false);
    for (const child of children.values()) {
      assert.equal(child.signal.aborted, true);
      // Even if both processes race cancellation and exit successfully, fail the step.
      child.resolve();
    }
    await rejected;
    assert.deepEqual(events.eventNames(), []);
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
