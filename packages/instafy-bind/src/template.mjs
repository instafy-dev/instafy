// A generator owns a fixed set of files. Site metadata never supplies paths or code.
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

const receipt = ".template.json";
const reservation = ".template-update";
const journal = reservation + "/plan.json";
const maxJournal = 12 * 1024 * 1024;
const limit = 2 * 1024 * 1024;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (value) => hash(JSON.stringify(value));
const sortedMap = (names, read) => Object.fromEntries(names.map((name) => [name, read(name)]));
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const hex = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
function check(ok, message) {
  if (!ok) throw new Error(message);
}

function directory(root, relative) {
  let dir = root;
  for (const part of relative.split(path.sep)) {
    dir = path.join(dir, part);
    check(stat(dir)?.isDirectory(), "Expected an existing folder without links.");
  }
  return dir;
}

function read(root, name, max = limit) {
  const file = path.join(directory(root, path.dirname(name)), path.basename(name));
  const info = stat(file);
  if (!info) return null;
  check(info.isFile() && info.nlink === 1 && info.size <= max, "Expected a small regular file without links: " + name);
  return fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
}

function pageOwner(root, folder) {
  // The runtime's held-page check remains authoritative. Never take over another chat's page.
  const chat = process.env.INSTAFY_CONVERSATION_ID;
  if (!chat && !stat(path.join(root, ".instafy", "pages", "pages.json"))) return null;
  const pages = JSON.parse(read(root, ".instafy/pages/pages.json"))?.pages;
  check(Array.isArray(pages), "Reopen the saved page in its original chat.");
  const found = pages.filter((p) => p?.folder === folder);
  check(found.length === 1 && (!found[0].conversationId || found[0].conversationId === chat),
    "Reopen the saved page in its original chat.");
  return found[0].conversationId ?? null;
}

function parseReceipt(bytes, generator, files, versions) {
  try {
    const saved = JSON.parse(bytes);
    if (Object.keys(saved).length !== 4 || saved.schema !== 1 || saved.generator !== generator || !versions.includes(saved.version)) return null;
    const hashes = sortedMap(files, (f) => saved.hashes[f]);
    if (Object.keys(saved.hashes).length !== files.length || !Object.values(hashes).every(hex) ||
        digest(hashes) !== saved.version) return null;
    return hashes;
  } catch {
    return null;
  }
}

// Claim the site by renaming a complete, nonempty directory. A competing writer
// cannot replace it and a stopped writer never leaves a half-written journal.
function reserve(dir, record) {
  const temp = fs.mkdtempSync(path.join(dir, ".reserve-"));
  try {
    fs.writeFileSync(path.join(temp, "plan.json"), record, { flag: "wx", mode: 0o600 });
    check(read(temp, "plan.json", maxJournal)?.equals(record), "Could not verify the update record.");
    fs.renameSync(temp, path.join(dir, reservation));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function replace(dir, name, before, after) {
  const file = path.join(dir, name);
  const temp = path.join(directory(dir, path.dirname(name)), ".update-" + randomUUID());
  const mode = stat(file)?.mode & 0o777;
  const fd = fs.openSync(temp, "wx", mode);
  try {
    try {
      fs.writeFileSync(fd, after);
    } finally {
      fs.closeSync(fd);
    }
    check(read(dir, path.relative(dir, temp), after.length)?.equals(after), "Staging failed for " + name);
    check(read(dir, name)?.equals(before), "File changed during update: " + name);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  check(read(dir, name, after.length)?.equals(after), "Write failed verification: " + name);
}

function running({ pid, machine }) {
  if (machine !== hash(hostname())) return false;
  check(Number.isSafeInteger(pid) && pid > 0, "Invalid update record.");
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

/**
 * Only call from a trusted generator. It supplies the installed source directory, explicit
 * relative files, ID and known version digests (current last). A review ID binds the exact inputs
 * to one destination, including unchanged files. Saving a template never runs its scripts.
 */
export function updateTemplate({ root, site, source, generator, files, versions, action, planId }) {
  check(["plan", "apply", "recover"].includes(action), "Choose plan, apply or recover.");
  check(Array.isArray(files) && files.length && files.length <= 32 && Array.isArray(versions) &&
    files.every((name) => /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/.test(name)) &&
    new Set(files.map((f) => f.toLowerCase())).size === files.length, "Invalid generator file list.");
  const names = [...files].sort();
  root = path.resolve(root);
  const relative = path.relative(root, path.resolve(root, site));
  check(relative && !path.isAbsolute(relative) && relative.split(path.sep).every((p) => p && !p.startsWith(".")),
    "Choose a site folder inside the workspace.");
  const folder = relative.split(path.sep).join("/");
  const dir = directory(root, relative);
  const owner = pageOwner(root, folder);
  const checkLocation = () => {
    directory(root, relative);
    check(pageOwner(root, folder) === owner, "Page ownership changed.");
  };
  const reserved = stat(path.join(dir, reservation));
  const pending = reserved && read(dir, journal, maxJournal);
  check(!reserved || pending, "Review the existing update folder.");
  if (pending && action !== "recover") {
    const id = JSON.parse(pending).planId;
    check(hex(id), "Invalid update record.");
    return { status: "interrupted", planId: id };
  }

  const target = sortedMap(names, (f) => {
    const bytes = read(source, f);
    check(bytes, "Missing generator file: " + f);
    return bytes;
  });
  const hashes = sortedMap(names, (f) => hash(target[f]));
  const version = digest(hashes);
  check(version === versions.at(-1), "Template source changed. Review the installed generator.");
  const next = Buffer.from(JSON.stringify({ schema: 1, generator, version, hashes }, null, 2) + "\n");
  const workspace = process.env.INSTAFY_SPACE_ID || fs.realpathSync(root);
  const identify = (base, observed) => digest([workspace, generator, folder, owner, hash(base), version, observed]);

  // Recovery accepts only bytes from a known release. Reconstruct the write set
  // from that release's hashes, never from paths or instructions in the journal.
  function restore(record) {
    const saved = JSON.parse(record);
    const base = Buffer.from(saved.receipt, "base64");
    const prior = parseReceipt(base, generator, names, versions);
    const observed = sortedMap(names, (f) => saved.observed[f]);
    check(prior && saved.planId === planId && identify(base, observed) === planId, "Recovery does not match this plan.");
    const undo = [];
    for (const f of names) {
      if (hashes[f] === prior[f] || observed[f] === hashes[f]) continue;
      const bytes = Buffer.from(saved.originals[f], "base64");
      check(hash(bytes) === prior[f] && observed[f] === prior[f], "Invalid backup for " + f);
      undo.push([f, target[f], bytes]);
    }
    undo.push([receipt, next, base]);
    checkLocation();
    const pendingUndo = undo.filter(([f, written, original]) => {
      const now = read(dir, f);
      if (now?.equals(original)) return false;
      check(now?.equals(written), "Review a later edit before recovery: " + f);
      return true;
    });
    for (const [f, written, original] of pendingUndo) {
      checkLocation();
      replace(dir, f, written, original);
    }
    finish(record);
    return { status: "recovered", planId };
  }
  function finish(record) {
    checkLocation();
    check(read(dir, journal, maxJournal)?.equals(record), "Update record changed.");
    const folder = path.join(dir, reservation);
    check(fs.readdirSync(folder).length === 1, "Review additional files in the update folder.");
    // One rename releases the reservation. A stop during cleanup cannot block the next plan.
    const done = path.join(dir, ".finished-" + randomUUID());
    fs.renameSync(folder, done);
    try {
      fs.unlinkSync(path.join(done, "plan.json"));
      fs.rmdirSync(done);
    } catch { /* Leave unexpected additions alone after the commit point. */ }
  }
  if (action === "recover") {
    check(pending && !running(JSON.parse(pending)), "No abandoned update to recover.");
    return restore(pending);
  }

  const conflicts = [], update = [], keep = [], matches = [];
  function inspect(name) {
    try {
      return read(dir, name);
    } catch {
      return null;
    }
  }
  const base = inspect(receipt);
  const prior = parseReceipt(base, generator, names, versions);
  if (!prior) conflicts.push(receipt);
  const original = sortedMap(names, inspect);
  const observed = sortedMap(names, (f) => original[f] && hash(original[f]));
  for (const f of names) {
    if (observed[f] === hashes[f]) matches.push(f);
    else if (!prior || !observed[f]) conflicts.push(f);
    else if (observed[f] === prior[f]) update.push(f);
    else if (prior[f] === hashes[f]) keep.push(f);
    else conflicts.push(f);
  }
  const status = conflicts.length ? "conflict" : digest(prior) === version ? "current" : "ready";
  const plan = { status, update, keep, matches, conflicts, version };
  if (status === "ready") plan.planId = identify(base, observed);
  if (action === "plan") return plan;
  check(status === "ready" && planId === plan.planId, "Template or site changed. Review a new plan.");

  function verify(before = false) {
    checkLocation();
    for (const f of names) {
      check(read(source, f)?.equals(target[f]) && read(dir, f)?.equals(before || keep.includes(f) ? original[f] : target[f]),
        "Template or site changed: " + f);
    }
  }
  const record = Buffer.from(JSON.stringify({
    pid: process.pid, machine: hash(hostname()), planId, observed, receipt: base.toString("base64"),
    originals: sortedMap(update, (f) => original[f].toString("base64")),
  }));
  check(record.length <= maxJournal, "Update is too large.");
  checkLocation();
  reserve(dir, record);
  // A competing plan might have finished between the first read and our reservation.
  // Never roll back changes made by that earlier writer.
  try {
    verify(true);
    check(read(dir, receipt)?.equals(base), "Receipt changed. Review a new plan.");
  } catch (error) {
    finish(record);
    throw error;
  }
  try {
    for (const f of update) {
      checkLocation();
      check(read(source, f)?.equals(target[f]), "Template changed: " + f);
      replace(dir, f, original[f], target[f]);
    }
    verify();
    replace(dir, receipt, base, next);
    verify();
    finish(record);
    return { ...plan, status: "applied" };
  } catch (error) {
    try {
      restore(record);
    } catch (rollback) {
      throw new Error(error.message + " Recovery required for " + planId + ". " + rollback.message);
    }
    throw error;
  }
}
