// Run only in the offline benchmark container. One browser and tab for both
// packages. Launch, fixture loading and the first approval are outside timing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const sides = ["baseline", "candidate"];
const rounds = 4;
const origin = "http://planner.test";
const canary = ["sk", "test", "INSTAFYCANARY0123456789abcdef"].join("_");
const root = (side) => `/deps/${side}/node_modules`;
const read = (file) => fs.readFileSync(file, "utf8");

export function usageMs(stat) {
  const usage = /^usage_usec (\d+)$/m.exec(stat);
  assert.ok(usage, "Expected cgroup v2 cpu.stat with usage_usec");
  return Number(usage[1]) / 1000;
}

const cpu = () => usageMs(read("/sys/fs/cgroup/cpu.stat"));

// Compare neighboring samples. Reverse the first mover each round to
// balance effects of page caches and machine load across the two packages.
export async function paired(sample) {
  const values = { baseline: [], candidate: [] };
  for (let round = 0; round < rounds; round++) {
    for (const side of round % 2 ? [...sides].reverse() : sides) values[side].push(await sample(side));
  }
  function summarize(samples) {
    return Object.fromEntries(["cpuMs", "wallMs", "rssMiB"].map(key => {
      const sorted = samples.map(sample => sample[key]).sort((a, b) => a - b);
      assert.ok(sorted.every(value => Number.isFinite(value) && value > 0), `Invalid ${key}`);
      const mid = sorted.length / 2;
      return [key, Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2))];
    }));
  }
  return { baseline: summarize(values.baseline), candidate: summarize(values.candidate) };
}

// A short form on both pages. The dense page adds 300 hidden links, 232
// visible links and buttons. A read lists at most 200 of the 535 controls.
export function fixture(kind) {
  const repeat = (size, html) => Array.from({ length: size }, (_, i) => html(i)).join("");
  const stations = repeat(80, i => `<option>Station ${i}</option>`);
  return `<!doctype html><title>Routes</title><h1>Journey planner</h1><p>Sample ${canary}</p>
    <label>Start <select>${stations}</select></label><label>End <select>${stations}</select></label>
    <button>Plan journey</button>` + (kind === "dense" ? `
    <nav hidden>${repeat(300, i => `<a href="/pages/${i}">Hidden ${i}</a>`)}</nav>
    ${repeat(116, i => `<p><a href="/lines/${i}">Line ${i}</a> <button>Share line ${i}</button></p>`)}` : "");
}

export function checkSnapshot(kind, result) {
  assert.ok(result.ok && !result.secretScreen && !result.stepTimedOut);
  assert.equal(result.url, `${origin}/${kind}`);
  assert.ok(!JSON.stringify(result).includes(canary), "Fixture token reached a step result");
  assert.match(result.visibleText, /Sample \[redacted secret\]/);
  assert.equal(result.interactiveElements.length, kind === "small" ? 3 : 200);
  assert.equal(result.interactiveElements[2].label, "Plan journey");
  if (kind === "dense") {
    assert.equal(result.omittedControls, 335);
    assert.equal(result.leftOut.hiddenByPage, 300);
    assert.equal(result.leftOut.listFull, 35);
  }
}

// Match runtime-agent's embedded_shared_browser_script. No package install,
// browser fixture dependencies or version-specific module paths in the source.
export const policyScriptNames = ["redaction.js", "actionPolicy.js", "pageCapture.js", "formSubmission.js", "humanInput.js", "linkOnly.js"];

function controller() {
  const packages = path.resolve(import.meta.dirname, "../packages");
  const asset = name => read(path.join(packages, "runtime-agent/assets", name));
  const sites = asset("instafy/.agents/skills/instafy-web-research/references/link-only-sites.json");
  const code = Buffer.from([
    ...policyScriptNames.map(name => `(function (module, require) {\n${read(path.join(packages, "browser-action-policy", name))}\n})(undefined, undefined);`),
    `globalThis.__instafyLinkOnlySites = ${sites};`,
    asset("shared-browser-approval.js"), asset("shared-browser-cli.js"),
  ].join("\n"));
  return { code, launcher: asset("shared-browser-launcher.js") };
}

function environment(directory, side, pageId, port) {
  const home = path.join(directory, side);
  const marker = path.join(home, "marker.json");
  const approvals = path.join(home, "approvals");
  fs.mkdirSync(approvals, { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, JSON.stringify({
    version: 2, ownerId: randomUUID(), runId: randomUUID(), initiatorUserId: randomUUID(),
    browserPageId: pageId, displayName: "Fixture", expiresAtMs: Date.now() + 600_000,
  }), { mode: 0o600 });
  return {
    HOME: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin",
    INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: root(side) + "/playwright",
    INSTAFY_SHARED_BROWSER_TRUSTED_NODE_MODULES_ROOT: root(side),
    INSTAFY_SHARED_BROWSER_PAGE_ID: pageId,
    INSTAFY_PLAYWRIGHT_CDP_URL: `http://127.0.0.1:${port}`,
    INSTAFY_BROWSER_AGENT_CONTROL_FILE: marker,
    INSTAFY_SHARED_BROWSER_APPROVAL_DIR: approvals,
    INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS: "5000",
    INSTAFY_BROWSER_ACTIONS_FILE: path.join(home, "actions.jsonl"),
  };
}

// Only the first, unmeasured read of each package may ask, only for this site.
async function approve(env, step) {
  const directory = env.INSTAFY_SHARED_BROWSER_APPROVAL_DIR;
  const marker = JSON.parse(read(env.INSTAFY_BROWSER_AGENT_CONTROL_FILE));
  let approved = false;
  const timer = setInterval(() => {
    const file = path.join(directory, "request.json");
    if (approved || !fs.existsSync(file)) return;
    const request = JSON.parse(read(file));
    if (request.kind !== "origin" || request.sourceOrigin !== origin || request.browserPageId !== marker.browserPageId) return;
    const pending = path.join(directory, ".instafy-approval-answer");
    fs.writeFileSync(pending, JSON.stringify({
      version: 1, approvalId: request.approvalId, requestFingerprint: request.requestFingerprint,
      decision: "allow_origin", decidedByUserId: marker.initiatorUserId,
      decidedAtMs: Date.now(), expiresAtMs: request.expiresAtMs,
    }), { mode: 0o600 });
    fs.renameSync(pending, path.join(directory, "decision.json"));
    approved = true;
  }, 20);
  try {
    await step();
    assert.ok(approved, "Expected an initial origin approval");
  } finally {
    clearInterval(timer);
  }
}

// EOF after the embedded source exercises the production standby path up
// through require() and exits at the first request read, without attaching.
// On Linux maxRSS is in KiB. Snapshot timing includes the controller's full
// lifetime and cgroup CPU includes Chromium and the parent as well.
async function measure({ code, launcher }, env, kind) {
  const standby = kind === "standby";
  const rss = standby ? "process.memoryUsage.rss() / 1048576" : "process.resourceUsage().maxRSS / 1024";
  const script = `process.on("exit", () => require("node:fs").writeSync(2, "\\nRSS=" + (${rss}) + "\\n"));\n${launcher}`;
  const before = cpu();
  const started = performance.now();
  const run = execute(process.execPath, ["-e", script, String(code.length)], {
    env, timeout: 35_000, killSignal: "SIGKILL",
  });
  run.child.stdin.on("error", () => {}); // A rejected launch can close stdin first.
  run.child.stdin.write(code);
  run.child.stdin.end(standby ? "" : '{"method":"GET","path":"/v1/snapshot","body":null}');
  const { stdout, stderr } = await run;
  const wallMs = performance.now() - started;
  const cpuMs = cpu() - before;
  const rssMiB = Number(/\nRSS=([\d.]+)\n$/.exec(stderr)?.[1]);
  if (standby) {
    assert.equal(stdout, "");
    return { cpuMs, wallMs, rssMiB };
  }
  const result = JSON.parse(stdout);
  checkSnapshot(kind, result);
  const { visibleText, interactiveElements, omittedControls, leftOut } = result;
  return { cpuMs, wallMs, rssMiB, snapshot: { visibleText, interactiveElements, omittedControls, leftOut } };
}

function executable(chromium) {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || "/ms-playwright";
  const choices = [chromium.executablePath(), "/usr/bin/chromium"];
  if (fs.existsSync(base)) {
    for (const name of fs.readdirSync(base).sort()) {
      if (/^chromium-\d+$/.test(name)) choices.push(path.join(base, name, "chrome-linux/chrome"));
    }
  }
  const found = choices.find(file => fs.existsSync(file));
  assert.ok(found, "Set CHROMIUM_PATH to the pinned Chromium executable");
  return found;
}

async function main() {
  const { chromium } = createRequire(import.meta.url)(root("baseline") + "/playwright");
  const source = controller();
  const directory = fs.mkdtempSync("/tmp/browser-benchmark-");
  const profile = path.join(directory, "profile");
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: executable(chromium), headless: true,
      env: { HOME: directory, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
      args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    const page = context.pages()[0];
    const session = await context.newCDPSession(page);
    const { targetInfo } = await session.send("Target.getTargetInfo");
    await session.detach();
    const port = Number(read(path.join(profile, "DevToolsActivePort")).split("\n")[0]);
    assert.ok(Number.isInteger(port) && port > 0);
    const result = { version: 1, rounds };
    const env = {};
    for (const side of sides) {
      env[side] = environment(directory, side, targetInfo.targetId, port);
      result[side] = {
        version: JSON.parse(read(root(side) + "/playwright/package.json")).version,
        optimized: read(root(side) + "/playwright-core/lib/coreBundle.js").startsWith("// Modified by Instafy"),
      };
    }
    for (const kind of ["standby", "small", "dense"]) {
      if (kind !== "standby") {
        const url = `${origin}/${kind}`;
        await page.route(url, route => route.fulfill({ contentType: "text/html", body: fixture(kind) }));
        await page.goto(url);
      }
      let reference;
      const sample = async side => {
        const { snapshot, ...metrics } = await measure(source, env[side], kind);
        reference ??= snapshot;
        assert.deepEqual(snapshot, reference, "Controller output drifted from the baseline");
        return metrics;
      };
      for (const side of sides) {
        if (kind === "small") await approve(env[side], () => sample(side));
        else await sample(side);
      }
      const summaries = await paired(sample);
      for (const side of sides) result[side][kind] = summaries[side];
    }
    return result;
  } finally {
    await context?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await main()));
}
