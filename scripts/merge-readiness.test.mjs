import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mergeReadiness } from "./merge-readiness.mjs";

const script = fileURLToPath(new URL("./merge-readiness.mjs", import.meta.url));
const failure = "Cannot verify merge readiness.";

function repository(t) {
  const repo = mkdtempSync(join(tmpdir(), "merge readiness "));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  const write = (file, content) => writeFileSync(join(repo, file), content);
  const commit = (file, content) => {
    write(file, content);
    git("add", "--", file);
    git("commit", "-q", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  const cli = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], {
    cwd: repo, env: { ...env, ...extra }, encoding: "utf8", timeout: 15_000,
  });
  git("init", "--quiet", "--template=", "--initial-branch=main", "--object-format=sha1");
  const start = commit("one", "original\n");
  return { repo, git, write, commit, cli, start };
}

test("reports the exact current or already merged tree, including equal commits", t => {
  const { repo, start, git, commit, cli } = repository(t);
  const head = commit("two", "next\n");
  const tree = git("rev-parse", "HEAD^{tree}");
  for (const [left, right, status] of [[start, head, "current"], [head, start, "merged"], [head, head, "merged"]]) {
    const expected = { version: 1, base: left, head: right, status, tree };
    assert.deepEqual(mergeReadiness({ repo, base: left, head: right }), expected);
    const result = cli(["--head", right, "--base", left]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, JSON.stringify(expected) + "\n");
  }
});

test("a symlink invocation still checks the requested commits and fails on invalid arguments", t => {
  const { repo, start } = repository(t);
  const link = join(repo, "preview.mjs");
  symlinkSync(script, link);
  const run = (...args) => spawnSync(process.execPath, [link, ...args], { cwd: repo, encoding: "utf8" });
  const result = run("--base", start, "--head", start);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "merged");
  assert.equal(run("--bogus").status, 1);
});

test("reconciles independent edits without updating refs, index, working files or the source object store", t => {
  const { repo, git, write, commit, cli, start } = repository(t);
  const base = commit("one", "new base\n");
  git("switch", "-q", "-c", "topic", start);
  const head = commit("two", "topic\n");
  write("one", "staged change\n");
  git("add", "one");
  write("one", "unstaged change\n");
  write("private", "untracked\n");
  const snapshot = () => [
    git("symbolic-ref", "HEAD"), git("show-ref"), git("ls-files", "--stage"),
    readFileSync(join(repo, ".git/index")), git("count-objects"),
    ...["one", "two", "private"].map(name => readFileSync(join(repo, name))),
  ];
  const initial = snapshot();
  const result = cli(["--repo", repo, "--base", base, "--head", head], {
    GIT_DIR: "/inert", GIT_INDEX_FILE: "/inert", GIT_OBJECT_DIRECTORY: "/inert",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "invalid",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(), initial);
  // Independently construct the expected result in the fixture after the check.
  write("one", "new base\n");
  git("add", "one");
  const tree = git("write-tree");
  assert.deepEqual(JSON.parse(result.stdout), { version: 1, base, head, status: "clean", tree });
});

test("conflicts return no paths or markers and cannot invoke local merge drivers or follow replace refs", t => {
  const { repo, git, write, commit, cli } = repository(t);
  commit(".gitattributes", "* merge=external\n");
  const start = commit("private-sentinel", "original\n");
  const base = commit("private-sentinel", "a\n");
  git("switch", "-q", "-c", "topic", start);
  const head = commit("private-sentinel", "b\n");
  git("config", "merge.external.driver", "touch driver-ran");
  const expected = { version: 1, base, head, status: "conflict", tree: null };
  assert.deepEqual(mergeReadiness({ repo, base, head }), expected);
  assert.equal(existsSync(join(repo, "driver-ran")), false);
  git("replace", head, base);
  mkdirSync(join(repo, ".git/info"), { recursive: true });
  write(".git/info/attributes", "* merge=union\n");
  const result = cli(["--repo", repo, "--base", base, "--head", head]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, JSON.stringify(expected) + "\n");
});

test("requires local commit objects, complete related history and exact CLI arguments", t => {
  const { repo, git, write, commit, cli, start } = repository(t);
  git("tag", "-a", "fixture", "-m", "annotated");
  const tag = git("rev-parse", "refs/tags/fixture");
  const tree = git("rev-parse", "HEAD^{tree}");
  const blob = git("rev-parse", "HEAD:one");
  git("switch", "-q", "--orphan", "other");
  const unrelated = commit("other", "unrelated");
  for (const head of [tag, tree, blob, unrelated, "0".repeat(40), "HEAD", start.slice(0, 10), start + "\n", [start]]) {
    assert.throws(() => mergeReadiness({ repo, base: start, head }), { message: failure });
  }
  const both = ["--base", start, "--head", start];
  for (const args of [
    [], ["--base", start], ["--head", "private-sentinel", "--base", start],
    [...both, "--base", start], [...both, "--repo", repo, "--repo", repo],
    [...both, "--other"], [...both, "extra"], [...both, "--repo", join(repo, "private-sentinel")],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, failure + "\n");
  }
  writeFileSync(join(repo, "git"), "#!/bin/sh\n: > git-ran\n", { mode: 0o755 });
  assert.equal(cli(both, { PATH: "." }).status, 1);
  assert.equal(existsSync(join(repo, "git-ran")), false);
  write(".git/shallow", start + "\n");
  assert.throws(() => mergeReadiness({ repo, base: start, head: start }), { message: failure });
});
