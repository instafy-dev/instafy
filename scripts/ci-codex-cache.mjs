// CI only. GitHub-hosted runners start with an empty target, and only main saves it.
// A fresh checkout otherwise makes Cargo rebuild identical path crates, including
// build scripts with rerun-if-changed on a whole directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { CARGO_TARGET_DIR: target, GITHUB_SHA, CODEX_CACHE_PREFIX, EXACT_HIT } = process.env;
const action = process.argv[2];
assert.equal(process.env.CI_CACHE_RUNNER, 'github-hosted');
assert.equal(fs.realpathSync(path.dirname(target)), process.cwd());
assert.equal(path.basename(target), '.cargo-target');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const restored = stat(target);
if (action === 'key') assert.ok(!restored, 'expected a fresh target before restore');
else if (restored) assert.ok(restored.isDirectory(), 'expected an isolated Cargo target');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), GITHUB_SHA);
assert.ok(stat('codex').isDirectory() && stat('codex/codex-rs').isDirectory());
const pin = git('-C', 'codex', 'rev-parse', 'HEAD');
assert.match(pin, /^[a-f0-9]{40}$/u);
assert.equal(git('ls-tree', 'HEAD', '--', 'codex'), '160000 commit ' + pin + '\tcodex');

// Include the helper, pin and actual working tree. Git alone omits empty
// directories, and a tracked file can change without moving the gitlink.
const digest = data => createHash('sha256').update(data).digest('hex');
const hash = createHash('sha256').update(digest(fs.readFileSync(import.meta.filename))).update(pin);
const runnerImage = [process.env.ImageOS, process.env.ImageVersion];
hash.update(JSON.stringify(runnerImage));
// Actions hashes packages/*/Cargo.lock before restore. Recheck the same
// inputs before touching source times and before recording a successful build.
assert.ok(stat('packages')?.isDirectory());
let hasRuntimeLock = false;
for (const name of fs.readdirSync('packages').sort()) {
  const dir = path.join('packages', name);
  const entry = fs.lstatSync(dir);
  assert.ok(!entry.isSymbolicLink(), 'unexpected package link');
  if (!entry.isDirectory()) continue;
  const lock = path.join(dir, 'Cargo.lock');
  const info = stat(lock);
  if (!info) continue;
  assert.ok(info.isFile(), 'expected a regular package lock');
  if (name === 'runtime-agent') hasRuntimeLock = true;
  hash.update(JSON.stringify([lock, digest(fs.readFileSync(lock))]));
}
assert.ok(hasRuntimeLock, 'missing runtime-agent lock');
const files = [];
function visit(file) {
  const info = fs.lstatSync(file);
  hash.update(JSON.stringify([file, info.mode]));
  if (info.isDirectory()) {
    for (const name of fs.readdirSync(file).sort()) {
      assert.ok(!name.includes('\uFFFD'), 'invalid source name');
      visit(path.join(file, name));
    }
  } else if (info.isFile()) {
    assert.equal(info.nlink, 1, 'unexpected hard link');
    hash.update(digest(fs.readFileSync(file)));
  } else {
    // The pinned tree has a sibling LICENSE -> COPYING link. Never touch links.
    assert.ok(info.isSymbolicLink(), 'unsupported source entry');
    const link = fs.readlinkSync(file);
    assert.ok(!link.includes('\uFFFD') && path.basename(link) === link);
    assert.ok(fs.lstatSync(path.join(path.dirname(file), link)).isFile());
    hash.update(JSON.stringify(link));
    return;
  }
  files.push(file); // Children before their directories.
}
visit('codex/codex-rs');
assert.ok(stat('codex/codex-rs/core')?.isDirectory() && stat('codex/codex-rs/core/Cargo.toml')?.isFile());
const prefix = 'codex-' + hash.digest('hex') + '-';
const marker = path.join(target, '.codex-sources');
if (action === 'key') {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, 'prefix=' + prefix + '\n');
} else {
  assert.ok(action === 'prepare' || action === 'record');
  assert.equal(prefix, CODEX_CACHE_PREFIX, 'Cargo cache inputs changed during CI');
  if (EXACT_HIT === 'true') {
    assert.ok(stat(marker)?.isFile(), 'missing successful build record');
    assert.equal(fs.readFileSync(marker, 'utf8'), prefix);
    if (action === 'prepare' && runnerImage.every(value => value?.trim())) {
      // Only a matching immutable cache entry can use the fixed old timestamp.
      for (const file of files) fs.utimesSync(file, 946684800, 946684800);
    }
  } else if (action === 'prepare') {
    assert.ok(!restored, 'unexpected partial Cargo cache');
  } else {
    fs.writeFileSync(marker, prefix, { flag: 'wx' });
  }
}
