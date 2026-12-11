import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildBeforeLaunch, resolveRustBinaryLaunch } from "./prebuiltRustBinary.mjs";

test("falls back to the declared Cargo command when no override exists", () => {
  assert.deepEqual(
    resolveRustBinaryLaunch({
      env: {},
      envKey: "TEST_BIN",
      repoRoot: "/repo",
      cargoArgs: ["run", "--bin", "test"],
      label: "test",
    }),
    { command: "cargo", args: ["run", "--bin", "test"], source: "cargo" },
  );
});

test("resolves and validates a configured executable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-prebuilt-bin-"));
  const binary = path.join(root, "runtime-controller");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const launch = resolveRustBinaryLaunch({
    env: { TEST_BIN: "runtime-controller" },
    envKey: "TEST_BIN",
    repoRoot: root,
    cargoArgs: ["run"],
    label: "controller",
  });
  assert.deepEqual(launch, { command: binary, args: [], source: "prebuilt" });
});

test("configured overrides fail closed when missing, non-regular, or non-executable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-prebuilt-bin-"));
  const directory = path.join(root, "directory");
  const nonExecutable = path.join(root, "not-executable");
  fs.mkdirSync(directory);
  fs.writeFileSync(nonExecutable, "binary", { mode: 0o644 });

  for (const configured of ["missing", "directory", "not-executable"]) {
    assert.throws(
      () =>
        resolveRustBinaryLaunch({
          env: { TEST_BIN: configured },
          envKey: "TEST_BIN",
          repoRoot: root,
          cargoArgs: ["run"],
          label: "controller",
        }),
      /prebuilt binary/,
    );
  }
});

test("a Cargo launch is built before its timed start, and a failed build stops with its reason and log", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cargo-build-"));
  const logPath = path.join(root, "controller.log");
  const log = fs.openSync(logPath, "a");
  t.after(() => {
    fs.closeSync(log);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cargo = '#!/bin/sh\necho "cargo $*"\nexit "$BUILD_EXIT"\n';
  fs.writeFileSync(path.join(root, "cargo"), cargo, { mode: 0o755 });
  const launch = { command: "cargo", args: ["run", "--bin", "test"], source: "cargo" };
  const build = (launched, env) =>
    buildBeforeLaunch(launched, {
      label: "controller",
      logPath,
      cwd: root,
      env,
      stdio: ["ignore", log, log],
    });

  await build(launch, { PATH: root, BUILD_EXIT: "0" });
  assert.equal(fs.readFileSync(logPath, "utf8"), "cargo build --bin test\n");
  await assert.rejects(build(launch, { PATH: root, BUILD_EXIT: "101" }), {
    message: `The controller did not build (exit code 101). Check logs at: ${logPath}`,
  });
  await assert.rejects(build(launch, { PATH: path.join(root, "none") }), {
    message: `The controller did not build (spawn cargo ENOENT). Check logs at: ${logPath}`,
  });
  await build({ command: "/missing", args: [], source: "prebuilt" }, {});

  const launcher = fs.readFileSync(new URL("../run-e2e-dev.mjs", import.meta.url), "utf8");
  for (const name of ["startControllerIfNeeded", "startProviderService"]) {
    const start = launcher.indexOf(`async function ${name}(`);
    const body = launcher.slice(start, launcher.indexOf("\n}\n", start));
    const built = body.indexOf("await buildBeforeLaunch(launch, {");
    assert.ok(built > 0 && built < body.indexOf(" = spawn("), name);
  }
});
