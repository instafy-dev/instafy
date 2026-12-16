import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Include the Linux host's real socket and archive tests in the existing pack contract suite.
test("hosted tool store contract", { skip: process.platform !== "linux" && "Linux worker host only" }, () => {
  execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", import.meta.dirname], { timeout: 30_000 });
});

const version = "1.2.3-beta+4";
const sha256 = "ab".repeat(32);
const entry = "bin/demo";
const reply = { sha256, entry, cache: "miss" };
const line = (value) => JSON.stringify(value) + "\n";

// Substitute a private mount in a copy. Production has no endpoint or cache overrides.
async function fixture(t, { timeout = 180_000 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tools-")));
  const server = net.createServer();
  t.after(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const source = fs.readFileSync(new URL("./client.mjs", import.meta.url), "utf8");
  const file = path.join(root, "client.mjs");
  fs.writeFileSync(file, source.replace('"/usr/local/share/instafy-tools"', JSON.stringify(root))
    .replace("180_000", String(timeout)));
  const { resolvePackTool } = await import(pathToFileURL(file));
  const manifest = path.join(root, ".instafy-pack.json");
  const declare = (value) => fs.writeFileSync(manifest, JSON.stringify(value));
  declare({ schema: 1, tools: { demo: version } });
  const executable = path.join(root, "objects", sha256, entry);
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "never executed", { mode: 0o755 });
  const requests = [];
  const listen = async (respond) => {
    server.on("connection", (socket) => {
      socket.on("error", () => {}); // The client may abort a pending request.
      socket.once("data", (bytes) => {
        requests.push(bytes.toString());
        respond(socket);
      });
    });
    server.listen(path.join(root, "request.sock"));
    await once(server, "listening");
  };
  return { root, manifest, declare, executable, requests, listen, resolvePackTool };
}

test("a declared tool requests only its version and platform and resolves a mounted executable", async (t) => {
  const { root, requests, executable, listen, resolvePackTool } = await fixture(t);
  let cache;
  await listen((socket) => {
    socket.write(JSON.stringify({ ...reply, cache }));
    setImmediate(() => socket.write("\n")); // A reply ends at newline, before peer close.
  });
  for (cache of ["hit", "miss", "joined"]) {
    const pack = cache === "hit" ? root : pathToFileURL(root);
    assert.deepEqual(await resolvePackTool(pack, "demo"), { executable, cache, version, sha256 });
    assert.equal(requests.at(-1), `demo ${version} ${process.platform}-${process.arch}\n`);
  }
  assert.equal(requests.length, 3);
});

test("bad requests fail before contacting the service", async (t) => {
  const { root, manifest, declare, requests, listen, resolvePackTool } = await fixture(t);
  await listen((s) => s.end(line(reply)));
  for (const name of ["", "A", "tool/path", "a\n", "a".repeat(64), ["demo"]]) {
    await assert.rejects(resolvePackTool(root, name), /name/);
  }
  await assert.rejects(resolvePackTool(".", "demo"), /absolute/);
  await assert.rejects(resolvePackTool(new URL("https://example.invalid"), "demo"));
  for (const value of ["", "v2", "2\n", "2 arm64", "2/3", "2".repeat(65), [version], null]) {
    declare({ schema: 1, tools: { demo: value } });
    await assert.rejects(resolvePackTool(root, "demo"), /declare/);
  }
  declare({ schema: 2, tools: { demo: version } });
  await assert.rejects(resolvePackTool(root, "demo"), /declare/);
  declare({ schema: 1, tools: {} });
  await assert.rejects(resolvePackTool(root, "demo"), /declare/);
  fs.writeFileSync(manifest, "{");
  await assert.rejects(resolvePackTool(root, "demo"), /manifest/);
  fs.unlinkSync(manifest);
  await assert.rejects(resolvePackTool(root, "demo"), /manifest/);
  fs.symlinkSync(path.join(root, "other.json"), manifest);
  declare({ schema: 1, tools: { demo: version } });
  await assert.rejects(resolvePackTool(root, "demo"), /manifest/);
  assert.deepEqual(requests, []);
});

test("rejects malformed, oversized or incomplete replies and unsafe paths", async (t) => {
  const { root, listen, resolvePackTool } = await fixture(t);
  let body;
  await listen((s) => s.end(body));
  for (body of [
    "", "oops\n", "null\n", JSON.stringify(reply), line(reply) + "extra\n", " ".repeat(1024) + line(reply),
    line({ error: "unknown" }), line({ ...reply, error: "busy" }), line({ ...reply, sha256: "../" }),
    line({ ...reply, cache: "unknown" }), line({ ...reply, entry: [entry] }),
    ...["", "..", "bin/../demo", "/bin/demo", "bin//demo", "bin\\demo", "a".repeat(241)]
      .map((entry) => line({ ...reply, entry })),
  ]) {
    await assert.rejects(resolvePackTool(root, "demo"), /Invalid skill tool service reply/);
  }
});

test("requires a real executable in this object, without symlink redirection", async (t) => {
  const { root, executable, listen, resolvePackTool } = await fixture(t);
  await listen((s) => s.end(line(reply)));
  const check = () => assert.rejects(resolvePackTool(root, "demo"), /Missing or unsafe executable/);
  fs.chmodSync(executable, 0o644);
  await check();
  fs.chmodSync(executable, 0o755);
  fs.truncateSync(executable);
  await check();
  fs.unlinkSync(executable);
  await check();
  fs.mkdirSync(executable);
  await check();
  fs.rmdirSync(executable);
  fs.symlinkSync(process.execPath, executable);
  await check();
  fs.unlinkSync(executable);
  fs.rmdirSync(path.dirname(executable));
  fs.writeFileSync(path.join(root, "demo"), "outside", { mode: 0o755 });
  fs.symlinkSync(root, path.dirname(executable));
  await check();
});

test("reports the missing local service and recognized tool errors", async (t) => {
  const { root, listen, resolvePackTool } = await fixture(t);
  await assert.rejects(resolvePackTool(root, "demo"), /service unavailable/);
  let error;
  await listen((s) => s.end(line({ error })));
  for (error of ["busy", "unavailable", "failed", "invalid"]) {
    await assert.rejects(resolvePackTool(root, "demo"), new RegExp(`demo .* on .*\\(${error}\\)`));
  }
});

test("supports cancellation and a wall-clock deadline while waiting", async (t) => {
  const { root, requests, listen, resolvePackTool } = await fixture(t, { timeout: 200 });
  const controller = new AbortController();
  await listen(() => controller.abort());
  const run = () => resolvePackTool(root, "demo", { signal: controller.signal });
  await assert.rejects(run(), { name: "AbortError" });
  await assert.rejects(run(), { name: "AbortError" });
  await assert.rejects(resolvePackTool(root, "demo"), /Timed out/);
  assert.equal(requests.length, 2);
});
