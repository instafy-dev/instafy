import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./record.mjs", import.meta.url));
const scope = "a".repeat(64);
const episode = "b".repeat(64);
const learning = { scope, episode, advised: false };
const finding = 'private "evidence": 1';
const correct = { supported: ["choice", finding], wrong: [], missing: [], format: true, wallMs: 125 };
const mistake = { ...correct, supported: [finding], wrong: ["choice"] };
const runs = {
  codex: mistake, claude: correct, lead: mistake, helper: correct,
  review: { ...correct, wallMs: 430 }, self: mistake,
};
const sample = () => ({ learning, verified: true, time: Date.now(), runs });
const other = { ...learning, episode: "c".repeat(64) };

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "research-observation-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".instafy", "research", "observations");
  const directory = path.join(root, scope);
  return { home, root, directory, file: path.join(directory, episode + ".json") };
}

function invoke(home, data, command = "add", env = {}) {
  const input = typeof data === "string" ? data : JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, command], {
      env: { HOME: home, USERPROFILE: home, ...env }, cwd: home, timeout: 5000,
    });
    let text = "";
    child.stdout.on("data", chunk => { text += chunk; });
    child.stderr.on("data", chunk => { text += chunk; });
    child.on("error", reject);
    child.stdin.on("error", error => { if (error.code !== "EPIPE") reject(error); });
    child.on("close", code => {
      if (code !== 0 && code !== 1) return reject(new Error("Unexpected writer exit"));
      if (text.includes("private") && text.includes("evidence") || text.includes(home) || text.includes(scope)) {
        return reject(new Error("Writer echoed input"));
      }
      resolve(code);
    });
    child.stdin.end(input);
  });
}

test("a verified correction stores only the bounded summary in private files", async t => {
  const { home, root, directory, file } = setup(t);
  const input = sample();
  assert.equal(await invoke(home, input), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    scope, episode, time: input.time, soloMs: 125, pairMs: 430, outcome: "prevented",
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const dir of [directory, root, path.dirname(root), path.join(home, ".instafy")]) {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  assert.deepEqual(fs.readdirSync(root), [scope]);
  assert.deepEqual(fs.readdirSync(directory), [episode + ".json"]);
});

test("save the fastest qualifying solo, falling back to raw time only when neither qualifies", async t => {
  for (const [codex, claude, soloMs, outcome] of [
    [correct, { ...correct, wallMs: 80 }, 80, "neutral"],
    [{ ...mistake, wallMs: 60 }, correct, 125, "uncertain"],
    [correct, { ...mistake, wallMs: 60 }, 125, "uncertain"],
    [mistake, { ...mistake, wallMs: 60 }, 60, "uncertain"],
  ]) {
    const { home, file } = setup(t);
    const input = { ...sample(), runs: { ...runs, codex, claude, lead: correct } };
    assert.equal(await invoke(home, input), 0);
    const row = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(row.soloMs, soloMs);
    assert.equal(row.outcome, outcome);
  }
});

test("rejects malformed, unverified, misdirected and excessive requests before creating storage", async t => {
  const { home } = setup(t);
  const good = sample();
  const raw = JSON.stringify(good);
  const invalid = [
    null, "private evidence", raw + raw, " ".repeat(131_073) + raw,
    raw.replace('"verified":true', '"verified":false,"verified":true'),
    { ...good, verified: 1 }, { ...good, outcome: "neutral" }, { ...good, instruction: finding },
    { ...good, time: Date.now() + 60_000 }, { ...good, time: Date.now() - 30 * 86_400_000 },
    { ...good, time: 1.5 }, { ...good, time: "1" },
    { ...good, learning: { ...learning, scope: "../" + scope } },
    { ...good, learning: { ...learning, episode: episode.toUpperCase() } },
    { ...good, learning: { ...learning, advised: "yes" } },
    { ...good, learning: { ...learning, path: home } },
    { ...good, runs: { ...runs, self: null } },
    { ...good, runs: { ...runs, lead: { ...mistake, missing: ["choice"] } } },
    { ...good, runs: { ...runs, helper: { ...correct, wallMs: 1_800_001 } } },
  ];
  for (const entry of invalid) assert.equal(await invoke(home, entry), 1);
  assert.equal(await invoke(home, good, "add", { RUNTIME_ID: "agent-job" }), 1);
  assert.equal(await invoke(home, good, "clear"), 1);
  assert.equal(await invoke(home, { learning }, "forget"), 1);
  assert.deepEqual(fs.readdirSync(home), []);
});

test("concurrent writers publish a single complete result per episode", async t => {
  const { home, directory, file } = setup(t);
  const one = sample();
  const two = { ...one, runs: { ...runs, review: mistake } };
  const three = { ...one, learning: other };
  const codes = await Promise.all([one, two, three].map(data => invoke(home, data)));
  assert.equal(codes[0] + codes[1], 1);
  assert.equal(codes[2], 0);
  const original = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(original).outcome, codes[0] === 0 ? "prevented" : "uncertain");
  assert.equal(await invoke(home, sample()), 1);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(directory).sort(), [episode + ".json", other.episode + ".json"]);
});

test("forget removes only a matching observation and preserves other files", async t => {
  const { home, directory, file } = setup(t);
  assert.equal(await invoke(home, sample()), 0);
  assert.equal(await invoke(home, { ...sample(), learning: other }), 0);
  const keep = path.join(directory, "notes");
  fs.writeFileSync(keep, "keep");
  assert.equal(await invoke(home, { learning, all: true }, "forget"), 1);
  assert.equal(await invoke(home, { learning }, "forget"), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await invoke(home, { learning }, "forget"), 1);
  assert.equal(fs.readFileSync(keep, "utf8"), "keep");
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, other.episode + ".json"))).episode, other.episode);
});

test("neither command follows a redirected home or observation directory", async t => {
  const { home } = setup(t);
  const target = fs.mkdtempSync(path.join(home, "redirect-"));
  const alias = path.join(home, "alias");
  fs.symlinkSync(target, alias, "dir");
  assert.equal(await invoke(alias, sample()), 1);
  let current = home;
  for (const name of [".instafy", "research", "observations", scope]) {
    current = path.join(current, name);
    fs.symlinkSync(target, current, "dir");
    assert.equal(await invoke(home, sample()), 1);
    assert.equal(await invoke(home, { learning }, "forget"), 1);
    assert.deepEqual(fs.readdirSync(target), []);
    fs.unlinkSync(current);
    fs.mkdirSync(current, { mode: 0o700 });
  }
  fs.chmodSync(current, 0o755);
  assert.equal(await invoke(home, sample()), 1);
});

test("refuses symlinks, hard links and unrelated contents at the episode path", async t => {
  const { home, directory, file } = setup(t);
  assert.equal(await invoke(home, sample()), 0);
  const target = path.join(directory, "keep");
  fs.renameSync(file, target);
  const original = fs.readFileSync(target, "utf8");
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    link(target, file);
    assert.equal(await invoke(home, sample()), 1);
    assert.equal(await invoke(home, { learning }, "forget"), 1);
    assert.equal(fs.readFileSync(target, "utf8"), original);
    fs.unlinkSync(file);
  }
  const mismatch = JSON.stringify({ ...JSON.parse(original), episode: other.episode });
  fs.writeFileSync(file, mismatch, { mode: 0o600 });
  assert.equal(await invoke(home, { learning }, "forget"), 1);
  assert.equal(fs.readFileSync(file, "utf8"), mismatch);
});

test("competing additions cannot exceed the observation limit", async t => {
  const { home, directory } = setup(t);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 63; i++) {
    const key = i.toString(16).padStart(64, "0");
    fs.writeFileSync(path.join(directory, key + ".json"), JSON.stringify({
      scope, episode: key, time: Date.now(), soloMs: 1, pairMs: 2, outcome: "neutral",
    }), { mode: 0o600 });
  }
  const codes = await Promise.all([invoke(home, sample()), invoke(home, { ...sample(), learning: other })]);
  assert.deepEqual(codes.sort(), [0, 1]);
  assert.equal(fs.readdirSync(directory).length, 64);
});
