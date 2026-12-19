#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const oid = value => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);

function check(condition) {
  if (!condition) throw new Error("Cannot verify merge readiness.");
}

function inspect({ base, head, repo = process.cwd() }, scratch) {
  check(oid(base) && oid(head) && typeof repo === "string" && repo.length > 0);
  const env = {
    PATH: process.env.PATH.split(delimiter).filter(isAbsolute).join(delimiter),
    HOME: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  // An empty PATH could run a checkout-local executable from cwd.
  check(env.PATH.length > 0);
  function git(args, cwd = scratch) {
    const { error, status, signal, stdout, stderr } = spawnSync("git", [
      "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1024 * 1024, timeout: 30_000, killSignal: "SIGKILL",
    });
    check(!error && !signal && stderr === "");
    if (args[0] === "merge-tree" && status === 1) {
      // Conflict status is authoritative even for directory conflicts
      // with no unmerged paths. Require the complete tree record.
      check(oid(stdout.slice(0, 40)) && stdout[40] === "\0" && stdout.endsWith("\0"));
      return null;
    }
    check(status === 0);
    return stdout;
  }

  // Ask the checkout only for its object store. Compute in a fresh bare
  // repository so refs, grafts, the index, custom drivers, local attributes
  // and dirty files cannot affect the result. New objects die with scratch.
  const source = git(["rev-parse", "--show-prefix", "--path-format=absolute",
    "--git-path", "objects", "--is-shallow-repository", "--show-object-format"], realpathSync(repo));
  const [, objects] = source.match(/^\n([^\r\n]+)\nfalse\nsha1\n$/u) ?? [];
  check(objects && isAbsolute(objects));
  git(["init", "--quiet", "--bare", "--template=", "--initial-branch=main", "--object-format=sha1", "."]);
  writeFileSync(join(scratch, "objects/info/alternates"), objects + "\n", { flag: "wx" });

  for (const id of [base, head]) check(git(["cat-file", "-t", id]) === "commit\n");
  const common = git(["merge-base", base, head]).trimEnd();
  check(oid(common));
  const result = git(["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", base, head]);
  if (result === null) return { version: 1, base, head, status: "conflict", tree: null };
  const tree = result.slice(0, 40);
  check(oid(tree) && result === tree + "\0" && git(["cat-file", "-t", tree]) === "tree\n");
  const status = common === head ? "merged" : common === base ? "current" : "clean";
  return { version: 1, base, head, status, tree };
}

// Advisory only. Recheck both immutable tips before using this result.
// Keep paths, conflict text and raw Git diagnostics out of the report.
export function mergeReadiness(input) {
  try {
    const scratch = mkdtempSync(join(tmpdir(), "merge-readiness-"));
    try {
      return inspect(input, scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } catch {
    throw new Error("Cannot verify merge readiness.");
  }
}

// Node resolves the main module's symlinks but preserves the invocation path in argv.
function isMain() {
  if (import.meta.main !== undefined) return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const { values, tokens } = parseArgs({
      options: { base: { type: "string" }, head: { type: "string" }, repo: { type: "string" } },
      tokens: true,
    });
    check(tokens.length === Object.keys(values).length);
    process.stdout.write(JSON.stringify(mergeReadiness(values)) + "\n");
  } catch {
    console.error("Cannot verify merge readiness.");
    process.exitCode = 1;
  }
}
