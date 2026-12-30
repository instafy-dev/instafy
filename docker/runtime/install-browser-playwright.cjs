// Image build only. Keep the global Playwright used by workspace tools intact.
// The controller needs the in-process API on every step. Playwright 1.61.1
// also initializes its CLI and constructs a separate MCP SDK's schemas on import.
// Defer those two entry points and their shared schema block until accessed.
"use strict";
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [globalRoot, root] = process.argv.slice(2);
assert.ok(path.isAbsolute(globalRoot) && path.isAbsolute(root));
const pkg = path.join(root, "playwright");
fs.mkdirSync(root, { recursive: true });
assert.equal(fs.realpathSync(root), root);
for (const name of ["playwright", "playwright-core"]) {
  const source = path.join(globalRoot, name);
  if (fs.existsSync(source)) {
    fs.cpSync(fs.realpathSync(source), path.join(root, name), {
      recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
    });
  }
}

function privateModule(name, from) {
  const resolved = fs.realpathSync(require.resolve(name, { paths: [from] }));
  if (!resolved.startsWith(root + "/")) throw new Error("Playwright resolved outside the browser host: " + resolved);
  return resolved;
}

const playwright = privateModule("playwright", root);
privateModule("playwright-core", pkg);
function bundle(name, digest) {
  const file = privateModule("playwright-core/lib/" + name, pkg);
  const source = fs.readFileSync(file, "utf8");
  assert.equal(createHash("sha256").update(source).digest("hex"), digest, "Unexpected Playwright " + name);
  return { file, source };
}

function deferTools() {
  // Review both exact inputs together. Never rewrite a new upstream layout
  // by guessing from variable names or an install-time version string.
  const main = bundle("coreBundle", "6be5c2ea035554e9b184b1dbc7aa5e7f1fb428dd1b5c202022858dcfae9bee27");
  const utils = bundle("utilsBundle", "1295945f0054d2504c9b751945b15aa3c672530ad5a340f3f9636e5e238f304a");
  const notice = "// Modified by Instafy to initialize Playwright CLI and MCP tools on first use.\n";

  // These are already idempotent esbuild initializers. Leave the entire
  // browser, protocol validation and transport initialization path eager.
  // Keep the CLI's Node version check and optional diagnostics at startup.
  const mainSource = main.source
    .replace("    init_program2();", "    init_bootstrap();")
    .replace("    init_tools2();", "")
    .replace("libCli: () => program_exports", "libCli: () => (init_program2(), program_exports)")
    .replace("tools: () => tools_exports", "tools: () => (init_tools2(), tools_exports)");

  // All Zod and MCP SDK definitions are contiguous in this release. Keep
  // their source together in the same module, with a single shared instance
  // for every getter, including direct SDK consumers.
  const start = utils.source.indexOf("// node_modules/zod/index.js");
  const end = utils.source.indexOf("// packages/playwright-core/src/utilsBundle.ts", start);
  const bindings = [
    "CallToolRequestSchema", "Client", "ListRootsRequestSchema", "ListToolsRequestSchema",
    "PingRequestSchema", "ProgressNotificationSchema", "SSEClientTransport", "SSEServerTransport",
    "Server", "StdioClientTransport", "StdioServerTransport", "StreamableHTTPClientTransport",
    "StreamableHTTPServerTransport", "zod_exports", "zodToJsonSchema",
  ];
  let prefix = utils.source.slice(0, start);
  for (const binding of bindings) {
    const key = binding === "zod_exports" ? "z" : binding;
    prefix = prefix.replace(`${key}: () => ${binding}`, `${key}: () => instafyMcp().${binding}`);
  }
  const utilsSource = `${prefix}
let instafyMcpExports;
function instafyMcp() {
  return instafyMcpExports ??= instafyInitMcp();
}
function instafyInitMcp() {
${utils.source.slice(start, end)}
  return { ${bindings.join(", ")} };
}
${utils.source.slice(end)}`;
  fs.writeFileSync(main.file, notice + mainSource);
  fs.writeFileSync(utils.file, notice + utilsSource);
}

// An upgrade can still ship the stock package until its layout is reviewed.
if (require(privateModule("playwright-core/package.json", pkg)).version === "1.61.1") {
  deferTools();
} else {
  console.warn("Using stock Playwright for this version");
}
assert.equal(typeof require(playwright).chromium.connectOverCDP, "function");
