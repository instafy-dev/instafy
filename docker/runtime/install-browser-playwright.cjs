// Image build only. Keep the global Playwright used by workspace tools intact.
// The controller needs the in-process API on every step. Playwright 1.61.1
// also initializes its CLI and constructs a separate MCP SDK's schemas on import.
// Defer the two entry points and their shared schema block until accessed.
// Only the controller opts into the local transport and control selection changes.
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
  return {
    file, source,
    uniqueIndex(target) {
      const index = this.source.indexOf(target);
      if (index < 0 || this.source.indexOf(target, index + 1) !== -1) {
        const problem = index < 0 ? "missing" : "duplicate";
        throw new Error(`Playwright ${name} rewrite has a ${problem} target ${JSON.stringify(target)}`);
      }
      return index;
    },
    replaceOnce(target, replacement) {
      const index = this.uniqueIndex(target);
      this.source = this.source.slice(0, index) + replacement + this.source.slice(index + target.length);
      return this;
    },
  };
}

function configureController() {
  // Review both exact inputs together. Never rewrite a new upstream layout
  // by guessing from variable names or an install-time version string.
  const main = bundle("coreBundle", "6be5c2ea035554e9b184b1dbc7aa5e7f1fb428dd1b5c202022858dcfae9bee27");
  const utils = bundle("utilsBundle", "1295945f0054d2504c9b751945b15aa3c672530ad5a340f3f9636e5e238f304a");
  const notice = "// Modified by Instafy for private controller transport, handle previews and lazy CLI/MCP initialization.\n";

  // These are already idempotent esbuild initializers. Keep the CLI's Node
  // version check and optional diagnostics at startup.
  main
    .replaceOnce('    yaml = require("./utilsBundle").yaml;', "")
    .replaceOnce('    yaml2 = require("./utilsBundle").yaml;', "")
    .replaceOnce("parseAriaSnapshotUnsafe(yaml,", 'parseAriaSnapshotUnsafe(require("./utilsBundle").yaml,')
    .replaceOnce("parseAriaSnapshotUnsafe(yaml2,", 'parseAriaSnapshotUnsafe(require("./utilsBundle").yaml,')
    .replaceOnce('    chokidar = require("./utilsBundle").chokidar;', "")
    .replaceOnce("const watcher = chokidar.watch(", 'const watcher = require("./utilsBundle").chokidar.watch(')
    .replaceOnce("    init_program2();", "    init_bootstrap();")
    .replaceOnce("    init_tools2();", "")
    .replaceOnce("libCli: () => program_exports,", "libCli: () => (init_program2(), program_exports),")
    .replaceOnce("tools: () => tools_exports,", "tools: () => (init_tools2(), tools_exports),")
    // One controller process serves one step. Keep normal Playwright
    // behavior for other consumers of the private package and for debugging.
    .replaceOnce('"use strict";\nvar __create = Object.create;', `"use strict";
const instafyStep = !!process.env.INSTAFY_SHARED_BROWSER_PAGE_ID && !process.env.DEBUG && !process.env.PWDEBUG;
const instafySelection = instafyStep && new (require("node:async_hooks").AsyncLocalStorage)();
var __create = Object.create;`)
    // Give this one locator call a chance to narrow Playwright's own
    // isolated array before it creates and adopts individual element handles.
    // The callback stays in Node. No selectors or handles are saved for a
    // subsequent call, even if another query runs while this one awaits CDP.
    .replaceOnce("  return playwrightAPI;", `  if (instafyStep) {
    // These two reads need fresh CDP replies, but no additional attachment.
    // Keep ownership of the session in Playwright. No commands take arguments.
    playwrightAPI.chromium._instafyPageInfo = (page, method) => {
      if (method !== "Target.getTargetInfo" && method !== "Page.getFrameTree")
        throw new Error("Unexpected page info method");
      return CRPage.mainFrameSession(clientConnection.toImpl(page))._client.send(method);
    };
    playwrightAPI.chromium._instafyControlHandles = (page, selector, select) =>
      instafySelection.run({ selector, select }, () => page.locator(selector).elementHandles());
  }
  return playwrightAPI;`)
    .replaceOnce("const properties = await arrayHandle.internalGetProperties();\n        arrayHandle.dispose();",
      `const selection = instafyStep && instafySelection.getStore();
        let subset, properties;
        try {
          if (selection && !scope && selector === selection.selector && resolved.info.world === "utility")
            subset = await selection.select(arrayHandle);
          properties = await (subset || arrayHandle).internalGetProperties();
        } finally {
          subset?.dispose();
          arrayHandle.dispose();
        }`)
    // Playwright otherwise asks Chromium for a debug string on every
    // handle, both before and after adopting it into the page. The controller
    // uses the handles themselves and describes controls independently.
    .replaceOnce("this._initializePreview().catch", "if (!instafyStep) this._initializePreview().catch")
    // The local CDP socket carries many small messages per control. Leave
    // remote connections and the browser's own web traffic alone.
    .replaceOnce("perMessageDeflate: perMessageDeflate2\n",
      'perMessageDeflate: instafyStep && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url2).hostname) ? false : perMessageDeflate2\n');

  // All Zod and MCP SDK definitions are contiguous in this release. Keep
  // their source together in the same module, with a single shared instance
  // for every getter, including direct SDK consumers.
  const bindings = [
    "CallToolRequestSchema", "Client", "ListRootsRequestSchema", "ListToolsRequestSchema",
    "PingRequestSchema", "ProgressNotificationSchema", "SSEClientTransport", "SSEServerTransport",
    "Server", "StdioClientTransport", "StdioServerTransport", "StreamableHTTPClientTransport",
    "StreamableHTTPServerTransport", "zod_exports", "zodToJsonSchema",
  ];
  for (const binding of bindings) {
    const key = binding === "zod_exports" ? "z" : binding;
    const suffix = binding === "zodToJsonSchema" ? "\n" : ",";
    utils.replaceOnce(`${key}: () => ${binding}${suffix}`, `${key}: () => instafyMcp().${binding}${suffix}`);
  }
  // Both source comments recur. Match each with its adjacent declaration.
  const start = utils.uniqueIndex("// node_modules/zod/index.js\nvar zod_exports = {};");
  const end = utils.uniqueIndex("// packages/playwright-core/src/utilsBundle.ts\nvar colors = import_safe.default;");
  assert.ok(start < end, "Playwright utilsBundle rewrite has reversed MCP boundaries");
  utils.source = `${utils.source.slice(0, start)}
let instafyMcpExports;
function instafyMcp() {
  return instafyMcpExports ??= instafyInitMcp();
}
function instafyInitMcp() {
${utils.source.slice(start, end)}
  return { ${bindings.join(", ")} };
}
${utils.source.slice(end)}`;
  // These CommonJS factories are already memoized by the bundler. Load
  // optional developer tools through the original export getters on demand.
  for (const [name, binding, factory] of [
    ["yaml", "yaml", "dist4"],
    ["json5", "json5", "lib"],
    ["sourceMapSupport", "source_map_support", "source_map_support"],
    ["enquirer", "enquirer", "enquirer"],
    ["chokidar", "chokidar", "chokidar"],
  ]) {
    const load = `__toESM(require_${factory}())`;
    utils
      .replaceOnce(`var import_${binding} = ${load};`, "")
      .replaceOnce(`var ${name} = import_${binding}.default;`, "")
      .replaceOnce(`${name}: () => ${name},`, `${name}: () => ${load}.default,`);
  }
  fs.writeFileSync(main.file, notice + main.source);
  fs.writeFileSync(utils.file, notice + utils.source);
}

// An upgrade can still ship the stock package until its layout is reviewed.
if (require(privateModule("playwright-core/package.json", pkg)).version === "1.61.1") {
  configureController();
} else {
  console.warn("Using stock Playwright for this version");
}
assert.equal(typeof require(playwright).chromium.connectOverCDP, "function");
