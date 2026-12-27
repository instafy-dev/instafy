import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// main.ts runs only in Electron, which these tests do not start, so what it
// keeps of a runtime that exited by itself, and what it tells Studio of it
// (docs/Local-Engine-Turns.md 11.14, D44), is asserted on its source, as
// desktop-runtime-launch-grant-wiring.test.mjs does for launch grants. The
// decision it calls is tested in desktop-runtime-activity.test.mjs.

const packageRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const mainSource = readFileSync(path.join(packageRoot, "src", "main.ts"), "utf8");
const preloadSource = readFileSync(path.join(packageRoot, "src", "preload.ts"), "utf8");
// What Studio reads of Desktop's answers is declared in the frontend.
const studioSource = readFileSync(path.join(packageRoot, "..", "frontend", "src", "vite-env.d.ts"), "utf8");

// From an opening brace or parenthesis to its matching closing one, skipping
// string and template literals and comments.
function balanced(source, openIndex) {
  const open = source[openIndex];
  assert.ok(open === "{" || open === "(", "a block starts with a brace or a parenthesis");
  const close = open === "{" ? "}" : ")";
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"' || char === "'" || char === "`") {
      for (index += 1; index < source.length && source[index] !== char; index += 1) {
        if (source[index] === "\\") {
          index += 1;
        }
      }
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index);
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index) + 1;
      continue;
    }
    if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex, index + 1);
      }
    }
  }
  throw new Error("unbalanced block");
}

// The body of a function of main.ts, past its parameters, whose types have
// braces of their own.
function functionBody(name) {
  const start = mainSource.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main.ts has ${name}`);
  const parametersAt = mainSource.indexOf("(", start);
  const parameters = balanced(mainSource, parametersAt);
  return balanced(mainSource, mainSource.indexOf("{", parametersAt + parameters.length));
}

// What main.ts answers on an IPC channel.
function handlerBody(channel) {
  const start = mainSource.indexOf(`ipcMain.handle("${channel}"`);
  assert.ok(start >= 0, `main.ts answers ${channel}`);
  return balanced(mainSource, mainSource.indexOf("{", start));
}

// Where each appears in `block`, in the order given.
function inOrder(block, ...parts) {
  let from = 0;
  for (const part of parts) {
    const at = block.indexOf(part, from);
    assert.ok(at >= 0, `${JSON.stringify(part)} comes next`);
    from = at + part.length;
  }
}

test("Desktop keeps a runtime that exited by itself only once its process tree is proven gone", () => {
  const register = functionBody("registerDesktopRuntime");
  inOrder(
    register,
    // A tree that can't be proven gone stays fenced: Desktop still runs it.
    "failed to prove exited runtime tree is gone",
    "return;",
    "desktopRuntime = null;",
    "const stopAskedFor = desktopRuntimeStopsAskedFor.has(handle);",
    "if (desktopRuntimeExitedByItself({ spaceDeleted, stopAskedFor })) {",
    "desktopRuntimeStoppedByItself = { projectId: record.projectId, runtimeId: record.runtimeId };",
  );
  assert.equal(
    [...mainSource.matchAll(/desktopRuntimeStoppedByItself = \{/g)].length,
    1,
    "only the exit cleanup says a runtime exited by itself",
  );
});

test("every stop Desktop makes is one it asked for, and only the exit cleanup's own is not", () => {
  // Before anything can return: a stop that joins one under way was asked for too.
  inOrder(
    functionBody("stopAndDispositionDesktopRuntime"),
    "if (reason !== DESKTOP_RUNTIME_PROCESS_EXIT_REASON) {",
    "desktopRuntimeStopsAskedFor.add(runtime.handle);",
    "desktopRuntimeDispositionPromises.get(runtime.handle)",
  );
  const stopsNobodyAskedFor = [...mainSource.matchAll(/\bstopAndDispositionDesktopRuntime\(([^()]*)\)/g)]
    .map((match) => match[1].replace(/\s+/g, " ").trim())
    .filter((args) => args.includes("DESKTOP_RUNTIME_PROCESS_EXIT_REASON"));
  assert.deepEqual(stopsNobodyAskedFor, ["record, DESKTOP_RUNTIME_PROCESS_EXIT_REASON"]);
  assert.ok(
    functionBody("registerDesktopRuntime").includes(
      "stopAndDispositionDesktopRuntime(record, DESKTOP_RUNTIME_PROCESS_EXIT_REASON)",
    ),
    "the one stop nobody asked for is the exit cleanup's",
  );
  assert.ok(!mainSource.includes('"desktop_runtime_process_exit"'), "no other stop gives the exit's reason");
});

test("a new runtime, and the person's Stop while nothing runs, forget the exit", () => {
  inOrder(
    functionBody("registerDesktopRuntime"),
    "desktopRuntime = record;",
    "desktopRuntimeStoppedByItself = null;",
    "runDesktopRuntimeExitCleanup(",
  );
  inOrder(
    handlerBody("instafy:stopDesktopRuntime"),
    "desktopRuntimeStoppedByItself = null;",
    "if (!runtime) {",
    'stopAndDispositionDesktopRuntime(runtime, "desktop_runtime_stopped_by_user")',
  );
});

test("Desktop tells Studio which runtime exited by itself only while it runs nothing", () => {
  const status = handlerBody("instafy:desktopRuntimeStatus");
  const notRunning = balanced(status, status.indexOf("{", status.indexOf("if (!desktopRuntime)")));
  assert.match(
    notRunning,
    /if \(desktopRuntimeStoppedByItself\) \{\s*return \{ running: false, \.\.\.desktopRuntimeStoppedByItself, stoppedReason: "exited" \};\s*\}/,
  );
  // After a stop Desktop made it says no more than that nothing runs.
  assert.match(notRunning, /: \{ running: false \};/);
});

test("Desktop and Studio, which ship on different schedules, name the reason alike", () => {
  const reason = /\bstoppedReason\?: "space_deleted" \| "exited";/;
  assert.match(preloadSource, reason);
  assert.match(studioSource, reason);
});
