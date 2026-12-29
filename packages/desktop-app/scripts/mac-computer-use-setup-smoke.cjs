// Exercise the real sandboxed sheet and IPC with no OS prompts, settings
// changes, user apps or AX grants. The native helper has its own Mac smoke.
const { app, BrowserWindow, shell, systemPreferences } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { MacComputerUse } = require("../dist/macComputerUse.js");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-setup-test-"));
app.setPath("userData", profile);
let owner, mac;
function finish(code) {
  mac?.stop();
  owner?.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  app.exit(code);
}
setTimeout(() => {
  console.error("Mac setup smoke timed out.");
  finish(1);
}, 30_000).unref();

async function until(read, reason) {
  for (let i = 0; i < 100; i++) {
    if (await read()) return;
    await delay(50);
  }
  throw Error(reason);
}

async function run() {
  assert.equal(process.platform, "darwin");
  const requests = [], settings = [], prompts = [];
  let trusted = false, testWorks = false;
  systemPreferences.isTrustedAccessibilityClient = (prompt) => { requests.push(prompt); return false; };
  shell.openExternal = async (url) => { settings.push(url); throw Error("Settings unavailable"); };
  owner = new BrowserWindow({ width: 680, height: 550 });
  await owner.loadURL("about:blank");
  mac = new MacComputerUse(() => {}, () => ({
    close() {},
    async request({ op, pid }) {
      switch (op) {
        case "list": return { ok: true, apps: [{ name: "TextEdit", pid: 42 }] };
        case "bind":
          assert.equal(pid, 42);
          return trusted ? { ok: true, app: "TextEdit", window: "Example.txt" }
            : { ok: false, code: "accessibility_required" };
        case "accessibility": return { ok: true, trusted };
        case "test": return testWorks ? { ok: true } : { ok: false, code: "test_failed" };
        default: throw Error("Unexpected native request");
      }
    },
  }), async (_, options) => {
    prompts.push(options);
    // Pick the fictional app, decline every window.
    return { response: options.buttons[1] === "TextEdit" ? 1 : 0 };
  });

  async function begin() {
    const done = mac.start(owner);
    const sheet = () => owner.getChildWindows()[0];
    await until(() => sheet()?.isVisible(), "Missing permission sheet");
    const contents = sheet().webContents;
    const evaluate = (source) => contents.executeJavaScript(source);
    const status = (name) => until(async () => await evaluate("document.body.dataset.status") === name,
      "Missing setup state " + name);
    await status("missing");
    assert.equal(await evaluate("typeof window.instafyDesktop"), "undefined");
    assert.equal(await evaluate("document.body.scrollHeight <= innerHeight"), true);
    assert.equal(mac.identity, undefined);
    const click = (id) => evaluate('document.getElementById("' + id + '").click()');
    return { click, done, status };
  }

  const first = await begin();
  assert.deepEqual(requests, []);
  await first.click("primary");
  await first.status("denied");
  await first.click("primary");
  await first.status("settings-error");
  assert.deepEqual(settings, ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
  await first.click("test");
  await first.status("denied");
  assert.deepEqual(requests, [true]);
  assert.equal(mac.identity, undefined);
  await first.click("cancel");
  await first.done;
  assert.equal(mac.state, "off");
  assert.equal(prompts.length, 1);

  const retry = await begin();
  trusted = true;
  await retry.status("failed");
  assert.equal(mac.identity, undefined);
  testWorks = true;
  await retry.click("test");
  await retry.status("ready");
  assert.equal(await owner.getChildWindows()[0].webContents.executeJavaScript(
    'document.body.innerText.includes("Turn on ")'), false);
  assert.equal(mac.identity, undefined);
  await retry.done;
  assert.equal(prompts.length, 3);
  assert.match(prompts.at(-1).detail, /Example\.txt/);
  assert.equal(mac.state, "off");
  assert.deepEqual(requests, [true]);
  assert.equal(owner.getChildWindows().length, 0);
  console.log("Verified denial, Settings fallback, cancellation, automatic recheck, safe test and separate window review.");
}
app.whenReady().then(run).then(() => finish(0), (error) => {
  console.error(error);
  finish(1);
});
