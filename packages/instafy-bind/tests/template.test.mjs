import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateTemplate } from "../src/template.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const receipt = ".template.json", journal = ".template-update/plan.json";
const files = ["a.js", "b/data.bin", "page.html"];
function baseline(data) {
  const hashes = Object.fromEntries(files.map((name) => [name, hash(data[name])]));
  return { schema: 1, generator: "test", hashes, version: hash(JSON.stringify(hashes)) };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "site-update-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const site = "sites/example", dir = path.join(root, site), source = path.join(root, "generator");
  const old = { "a.js": "start\r\n", "b/data.bin": Buffer.from([255, 0, 10]), "page.html": "original" };
  const next = { ...old, "a.js": "end", "b/data.bin": Buffer.from([0, 1, 128, 13, 10]) };
  for (const [folder, data] of [[dir, old], [source, next]]) {
    fs.mkdirSync(path.join(folder, "b"), { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(folder, f), data[f]);
  }
  const file = (name) => path.join(dir, name);
  const put = (name, data) => fs.writeFileSync(file(name), data);
  const get = (name) => fs.readFileSync(file(name));
  const saved = JSON.stringify(baseline(old));
  put(receipt, saved);
  const versions = [baseline(old).version, baseline(next).version];
  const options = { root, site, source, generator: "test", files: [...files].reverse(), versions };
  const run = (action = "plan", planId) => updateTemplate({ ...options, action, planId });
  return { ...options, options, old, next, saved, dir, file, put, get, run };
}

test("a review binds the site, exact bytes and installed version, keeping edits outside the update", (t) => {
  const { dir, put, get, run, next, options } = fixture(t);
  put("page.html", "personal layout");
  put("asset.bin", Buffer.from([0, 255, 1]));
  const plan = run();
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.update, ["a.js", "b/data.bin"]);
  assert.deepEqual(plan.keep, ["page.html"]);
  const other = path.join(options.root, "other");
  fs.cpSync(dir, other, { recursive: true });
  assert.throws(() => updateTemplate({ ...options, site: other, action: "apply", planId: plan.planId }), /new plan/);
  assert.equal(run("apply", plan.planId).status, "applied");
  for (const f of plan.update) assert.deepEqual(get(f), Buffer.from(next[f]));
  assert.equal(get("page.html").toString(), "personal layout");
  assert.deepEqual(get("asset.bin"), Buffer.from([0, 255, 1]));
  assert.deepEqual(JSON.parse(get(receipt)), baseline(next));
  assert.equal(run().status, "current");
  assert.throws(() => run("apply", plan.planId), /new plan/);
  assert.ok(!fs.existsSync(path.join(dir, journal)));
});

test("unknown, edited and missing files always require review", (t) => {
  const { saved, file, put, get, run } = fixture(t);
  const prior = JSON.parse(saved);
  for (const unknown of [null, "{", JSON.stringify({ ...prior, generator: "other" }),
    JSON.stringify({ ...prior, hashes: { ...prior.hashes, "a.js": hash("new") } }),
    JSON.stringify({ ...prior, version: "f".repeat(64) })]) {
    if (unknown) put(receipt, unknown);
    else fs.unlinkSync(file(receipt));
    const plan = run();
    assert.equal(plan.status, "conflict");
    assert.ok(plan.conflicts.includes(receipt));
    assert.throws(() => run("apply"), /new plan/);
  }
  put(receipt, saved);
  put("a.js", "my edits");
  fs.unlinkSync(file("b/data.bin"));
  assert.deepEqual(run().conflicts, ["a.js", "b/data.bin"]);
  assert.equal(get("a.js").toString(), "my edits");
  assert.equal(get(receipt).toString(), saved);
});

test("reject a changed receipt, source or destination after review, including a kept file", (t) => {
  const { run, source, put, get, saved } = fixture(t);
  const { planId } = run();
  put(receipt, saved + "\n");
  assert.throws(() => run("apply", planId), /new plan/);
  put(receipt, saved);
  put("page.html", "new");
  assert.throws(() => run("apply", planId), /new plan/);
  put("page.html", "original");
  fs.writeFileSync(path.join(source, "a.js"), "NEW");
  assert.throws(() => run("apply", planId), /source changed/);
  assert.equal(get("a.js").toString(), "start\r\n");
});

test("reject links, paths outside the workspace and untrusted manifest paths", (t) => {
  const { options, file, run, root, source, get } = fixture(t);
  for (const site of [".", "../elsewhere", ".agents/page", os.tmpdir()]) {
    assert.throws(() => updateTemplate({ ...options, action: "plan", site }), /workspace/);
  }
  assert.throws(() => updateTemplate({ ...options, action: "plan", files: ["../x"] }), /list/);
  fs.linkSync(file("a.js"), path.join(root, "linked"));
  assert.deepEqual(run().conflicts, ["a.js"]);
  fs.unlinkSync(path.join(root, "linked"));
  fs.renameSync(file("b"), file("renamed"));
  fs.symlinkSync(file("renamed"), file("b"), "junction");
  assert.deepEqual(run().conflicts, ["b/data.bin"]);
  fs.symlinkSync(source, path.join(root, "link"), "junction");
  assert.throws(() => updateTemplate({ ...options, action: "plan", site: "link" }), /links/);
  assert.equal(get("a.js").toString(), "start\r\n");
});

test("check the page owner again before applying a plan", (t) => {
  const { root, run, site, get } = fixture(t);
  const { planId } = run();
  const pages = path.join(root, ".instafy/pages");
  fs.mkdirSync(pages, { recursive: true });
  fs.writeFileSync(path.join(pages, "pages.json"), JSON.stringify({ pages: [{ folder: site, conversationId: "other" }] }));
  assert.throws(() => run("apply", planId), /original chat/);
  assert.equal(get("a.js").toString(), "start\r\n");
});

test("roll back an earlier replacement on a staged byte mismatch or changed source", (t) => {
  for (const fault of ["copy", "source"]) {
    const { source, run, file, get, old, saved } = fixture(t);
    const plan = run();
    const write = fs.writeFileSync;
    let staged = 0;
    let injected = false;
    const mock = t.mock.method(fs, "writeFileSync", (dest, data, opts) => {
      if (!injected && typeof dest === "number" && ++staged === 2) {
        injected = true;
        if (fault === "copy") return write(dest, data.subarray(0, 2), opts);
        write(path.join(source, "a.js"), "new source");
      }
      return write(dest, data, opts);
    });
    assert.throws(() => run("apply", plan.planId), /Staging failed|Template or site changed/);
    mock.mock.restore();
    assert.ok(injected);
    assert.deepEqual(get("b/data.bin"), old["b/data.bin"]);
    assert.equal(get("a.js").toString(), old["a.js"]);
    assert.equal(get(receipt).toString(), saved);
    assert.ok(!fs.existsSync(file(journal)));
  }
});

function interrupt(t, stopAt) {
  const fixtureState = fixture(t);
  const { options, run, file } = fixtureState;
  const { planId } = run();
  const script = `
    import fs from "node:fs";
    import { updateTemplate } from ${JSON.stringify(new URL("../src/template.mjs", import.meta.url).href)};
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (dest === ${JSON.stringify(file(stopAt))}) process.exit(91);
    };
    updateTemplate(${JSON.stringify({ ...options, action: "apply", planId })});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script]);
  assert.equal(child.status, 91, child.stderr.toString());
  assert.deepEqual(run(), { status: "interrupted", planId });
  return { ...fixtureState, planId };
}

test("recover a stopped update, including a stop just after advancing the receipt", (t) => {
  for (const stopAt of ["a.js", receipt]) {
    const { run, get, old, saved, planId } = interrupt(t, stopAt);
    assert.throws(() => run("recover", "stale"), /does not match/);
    assert.equal(run("recover", planId).status, "recovered");
    assert.equal(get(receipt).toString(), saved);
    for (const f of files) assert.deepEqual(get(f), Buffer.from(old[f]));
    assert.equal(run("apply", planId).status, "applied");
  }
});

test("recovery leaves later edits alone and refuses a corrupted backup", (t) => {
  const { run, put, get, planId } = interrupt(t, "b/data.bin");
  put("b/data.bin", "new work");
  assert.throws(() => run("recover", planId), /later edit/);
  assert.equal(get("a.js").toString(), "end");
  assert.equal(get("b/data.bin").toString(), "new work");
  const record = JSON.parse(get(journal));
  record.originals["a.js"] = Buffer.from("bogus").toString("base64");
  put(journal, JSON.stringify(record));
  assert.throws(() => run("recover", planId), /backup/);
  assert.equal(get("a.js").toString(), "end");
});

test("bind a local plan to one workspace, including identical sites with the same relative path", (t) => {
  const first = fixture(t), second = fixture(t);
  const { planId } = first.run();
  assert.throws(() => second.run("apply", planId), /new plan/);
  assert.equal(second.get(receipt).toString(), second.saved);
});

test("a known baseline can advance after a hand upgrade without recopying the files", (t) => {
  const { put, get, run, next } = fixture(t);
  for (const f of files) put(f, next[f]);
  const plan = run();
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.update, []);
  run("apply", plan.planId);
  assert.deepEqual(JSON.parse(get(receipt)), baseline(next));
  assert.equal(run().status, "current");
});

test("recover a complete reservation even before the first file changes", (t) => {
  const { run, get, saved, planId } = interrupt(t, ".template-update");
  assert.equal(run("recover", planId).status, "recovered");
  assert.equal(get(receipt).toString(), saved);
});

test("a competing update finishing just before reservation must never be undone", (t) => {
  const { run, file, put, get, next } = fixture(t);
  const { planId } = run();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (dest === file(".template-update")) {
      for (const f of files) put(f, next[f]);
      put(receipt, JSON.stringify(baseline(next)));
    }
    rename(src, dest);
  });
  assert.throws(() => run("apply", planId), /changed/);
  assert.equal(run().status, "current");
  assert.deepEqual(get("b/data.bin"), next["b/data.bin"]);
  assert.deepEqual(JSON.parse(get(receipt)), baseline(next));
});

test("verify all copied bytes after the receipt changes and keep later edits", (t) => {
  const { run, file, put, get } = fixture(t);
  const { planId } = run();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dest) => {
    rename(src, dest);
    if (dest === file(receipt)) put("a.js", "another edit");
  });
  assert.throws(() => run("apply", planId), /Recovery required/);
  assert.equal(run().status, "interrupted");
  assert.equal(get("a.js").toString(), "another edit");
});

test("failed cleanup after publication leaves a usable page and no active reservation", (t) => {
  const { run, file, get, next } = fixture(t);
  const { planId } = run();
  const unlink = fs.unlinkSync;
  let injected = false;
  t.mock.method(fs, "unlinkSync", (dest) => {
    if (path.basename(dest) === "plan.json") {
      injected = true;
      throw new Error("could not clean up");
    }
    unlink(dest);
  });
  assert.equal(run("apply", planId).status, "applied");
  assert.ok(injected);
  assert.equal(run().status, "current");
  assert.deepEqual(JSON.parse(get(receipt)), baseline(next));
  assert.ok(!fs.existsSync(file(".template-update")));
});
