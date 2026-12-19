// Run only after the owner or a trusted grader has checked the six answers.
// Pass a single JSON object via stdin. Never give a model write access here.
import { randomUUID } from "node:crypto";
import fs, { constants as flags } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { compare } from "./comparison.mjs";

const lifetime = 30 * 86_400_000;
const maxMs = 1_800_000;
const isDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validMs = value => Number.isSafeInteger(value) && value > 0 && value <= maxMs;
function stillOpen(fd, name) {
  const opened = fs.fstatSync(fd, { bigint: true });
  const entry = fs.lstatSync(name, { bigint: true });
  return opened.dev === entry.dev && opened.ino === entry.ino;
}

function removeOwnFile(fd, name) {
  try { if (stillOpen(fd, name)) fs.unlinkSync(name); }
  finally { fs.closeSync(fd); }
}

function check(ok) {
  if (!ok) throw new Error("Invalid observation or storage");
}

function fields(data, keys) {
  check(data && typeof data === "object" && !Array.isArray(data) &&
    Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key)));
}

function parse(text) {
  // JSON.parse collapses repeated keys. Count member separators outside
  // quoted strings so a duplicate verification flag cannot silently win.
  let members = 0;
  const data = JSON.parse(text, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) members += Object.keys(value).length;
    return value;
  });
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) if (token === ":") members--;
  check(members === 0);
  return data;
}

async function input(add) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 131_072);
    chunks.push(chunk);
  }
  const data = parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  fields(data, add ? ["learning", "verified", "time", "runs"] : ["learning"]);
  fields(data.learning, ["scope", "episode", "advised"]);
  const { scope, episode, advised } = data.learning;
  check(isDigest(scope) && isDigest(episode) && typeof advised === "boolean");
  if (!add) return { scope, episode };
  const { verified, time, runs } = data;
  const now = Date.now();
  check(verified === true && Number.isSafeInteger(time) && time > now - lifetime && time <= now);
  const { outcome, qualified, fastest } = compare(runs);
  check(Object.values(runs).every(run => validMs(run.wallMs)));
  return { scope, episode, time, soloMs: runs[qualified ?? fastest].wallMs, pairMs: runs.review.wallMs, outcome };
}

// This standalone process descends one component at a time. Pin the working
// directory to the inode checked before each descent. System aliases above
// HOME (e.g. the macOS temporary directory) need no string comparison.
function enter(name, create, privateDir) {
  if (create) {
    try { fs.mkdirSync(name, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const fd = fs.openSync(name, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.uid === process.getuid() && stat.isDirectory() && !(stat.mode & 0o022));
    if (privateDir) check((stat.mode & 0o777) === 0o700);
    process.chdir(name);
    check(stillOpen(fd, "."));
  } finally { fs.closeSync(fd); }
}

// Serialize the capacity check and removals. A stale or foreign lock stops
// the operation. Only its creator removes it.
async function lock(name) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.openSync(name, "wx", 0o600); }
    catch (error) {
      if (error.code !== "EEXIST" || attempt >= 50) throw error;
      await sleep(10);
    }
  }
}

function addRow(file, row) {
  const entries = fs.readdirSync(".").filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  check(entries.length < 64 && row.time > Date.now() - lifetime);
  const temp = "." + randomUUID() + ".tmp";
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(row) + "\n");
    fs.fsyncSync(fd);
    // Link a complete file exclusively. A duplicate episode cannot replace it.
    check(stillOpen(fd, temp));
    fs.linkSync(temp, file);
  } finally { removeOwnFile(fd, temp); }
}

function forgetRow(file, { scope, episode }) {
  const fd = fs.openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
      (stat.mode & 0o777) === 0o600 && stat.size <= 1024);
    const row = parse(fs.readFileSync(fd, "utf8"));
    fields(row, ["scope", "episode", "time", "soloMs", "pairMs", "outcome"]);
    // Expired rows can still be withdrawn.
    check(row.scope === scope && row.episode === episode && validMs(row.soloMs) && validMs(row.pairMs) &&
      Number.isSafeInteger(row.time) && row.time > 0 && row.time <= Date.now() &&
      ["neutral", "regressed", "prevented", "evidence", "uncertain"].includes(row.outcome));
    check(stillOpen(fd, file));
    fs.unlinkSync(file);
  } finally { fs.closeSync(fd); }
}

async function main() {
  const command = process.argv[2];
  check(process.argv.length === 3 && ["add", "forget"].includes(command) && !process.env.RUNTIME_ID);
  const add = command === "add";
  const row = await input(add);
  const home = os.homedir();
  check(path.isAbsolute(home) && flags.O_NOFOLLOW && flags.O_DIRECTORY);
  enter(path.resolve(home), false, false);
  enter(".instafy", add, false);
  enter("research", add, false);
  enter("observations", add, true);
  enter(row.scope, add, true);
  const file = row.episode + ".json";
  const name = "../" + row.scope + ".lock";
  const fd = await lock(name);
  try {
    if (add) addRow(file, row);
    else forgetRow(file, row);
  } finally { removeOwnFile(fd, name); }
  console.log(add ? "Observation recorded." : "Observation forgotten.");
}

try { await main(); }
catch {
  console.error("Observation request rejected. Check the command, verified grades and private storage.");
  process.exitCode = 1;
}
