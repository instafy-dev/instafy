// Explicit Mac test. Exercise the real Electron host, loopback MCP and Swift
// Accessibility helper. Only the test drives the chooser and approvals, and
// only for a newly opened, uniquely named disposable TextEdit document.
const { app, BrowserWindow, systemPreferences } = require("electron");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-mac-test-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});
const filename = `Instafy ${randomUUID().slice(0, 8)}.txt`;
const before = "Instafy Mac test before";
const after = "Instafy Mac test after";
let host, owner, launcher, launcherDone, testProcess;
let finishing = false;

async function finish(code) {
  if (finishing) return;
  finishing = true;
  clearTimeout(deadline);
  testProcess?.kill();
  if (launcher) {
    launcher.stdin.end();
    if (await launcherDone !== 0) code = 1;
  }
  await host?.stop();
  owner?.destroy();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  app.exit(code);
}
const deadline = setTimeout(() => {
  console.error("Mac computer use timed out.");
  void finish(1);
}, 120_000);

async function run() {
  assert.equal(process.platform, "darwin", "Requires macOS.");
  assert.ok(systemPreferences.isTrustedAccessibilityClient(false), "Accessibility permission required.");
  const { MacComputerUse, launchMacHelper } = require("../dist/macComputerUse.js");
  const { PersonalBrowserHost } = require("../dist/personalBrowserHost.js");
  const probe = launchMacHelper(() => {});
  try {
    assert.deepEqual(await probe.request({ op: "accessibility" }), { ok: true, trusted: true });
    assert.deepEqual(await probe.request({ op: "test" }), { ok: true });
    assert.deepEqual(await probe.request({ op: "test", pid: process.pid }), { ok: false, code: "invalid_request" });
  } finally { probe.close(); }
  const file = path.join(profile, filename);
  fs.writeFileSync(file, before);
  // Only probe the instance created by this test, even if the person
  // happens to open another app or TextEdit document at the same time.
  launcher = spawn("/usr/bin/xcrun", ["swift", path.join(__dirname, "mac-computer-use-textedit.swift"), file],
    { stdio: ["pipe", "pipe", "inherit"] });
  launcherDone = new Promise((resolve) => {
    launcher.once("close", resolve);
    launcher.once("error", () => resolve(1));
  });
  const lines = createInterface({ input: launcher.stdout });
  const textEdit = Number((await lines[Symbol.asyncIterator]().next()).value);
  lines.close();
  assert.ok(Number.isSafeInteger(textEdit) && textEdit > 1, "Could not launch a new TextEdit instance.");
  let targetName;
  for (let i = 0; i < 40 && !targetName; i++) {
    await delay(200);
    const check = launchMacHelper(() => {});
    try {
      const bound = await check.request({ op: "bind", pid: textEdit });
      if (bound.ok && bound.window === filename) targetName = bound.app;
    } finally { check.close(); }
  }
  assert.ok(targetName, "Could not bind the new TextEdit window.");
  const projectId = randomUUID(), ownerId = randomUUID();
  let actions = 0;
  // Filter the chooser to the disposable PID, even if other TextEdit
  // processes were open. The production helper still enforces window identity.
  const launch = (exit) => {
    const native = launchMacHelper(exit);
    return {
      close: native.close,
      async request(command) {
        const result = await native.request(command);
        if (result.apps) result.apps = result.apps.filter((entry) => entry.pid === textEdit);
        return result;
      },
    };
  };
  async function approve(_window, prompt) {
    assert.equal(prompt.defaultId, 0);
    if (prompt.buttons[1] === targetName) return { response: 1 };
    assert.ok(prompt.detail.includes(filename), "Refusing an unexpected window.");
    if (prompt.buttons[1] === "Allow for 5 Minutes") return { response: 1 };
    assert.equal(prompt.buttons[1], "Allow Once");
    assert.ok(prompt.detail.includes(before) && prompt.detail.includes(after));
    assert.equal(++actions, 1);
    return { response: 1 };
  }

  owner = new BrowserWindow({ width: 640, height: 360, title: "Instafy Mac computer use test" });
  await owner.loadURL("about:blank");
  host = new PersonalBrowserHost({
    enabled: true, onReleaseExpiry() {},
    createMacComputerUse: (changed) => new MacComputerUse(changed, launch, approve),
  });
  host.attachWindow(owner);
  await host.open({ projectId, ownerId, profileKey: randomUUID() });
  host.setBounds({ x: 0, y: 0, width: 600, height: 300, visible: true });
  await host.setAgentControlEnabled(true);
  host.setRuntimeId(projectId, randomUUID());
  const { controlUrl: url, token } = host.getControlCredentials(projectId);
  async function rpc(method, name, args) {
    const response = await fetch(url + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-Instafy-Project-Id": projectId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name, arguments: args } }),
    });
    if (response.status === 401) return { revoked: true };
    assert.equal(response.status, 200);
    return response.json();
  }
  const names = async () => (await rpc("tools/list")).result.tools.map((tool) => tool.name);
  const call = (name, args = {}) => rpc("tools/call", name, args);
  assert.ok(!(await names()).includes("mac_snapshot"));
  assert.ok((await call("mac_snapshot")).error);
  await assert.rejects(host.setMacComputerUse(randomUUID(), owner, true));
  const start = () => host.setMacComputerUse(ownerId, owner, true);
  assert.equal((await start()).macComputerUse, "active");
  assert.deepEqual(await names(), ["mac_snapshot", "mac_act"]);
  assert.ok((await call("navigate", { url: "https://example.test" })).error);
  async function read(expected) {
    const { result } = await call("mac_snapshot");
    assert.equal(result.isError, false, result.content[0].text);
    const { snapshotId, elements, window } = result.structuredContent;
    assert.equal(window, filename);
    const edit = elements.find((entry) => entry.actions.includes("set_value") && entry.value === expected);
    assert.ok(edit, "Expected text was not present in the editable TextEdit field.");
    return { snapshotId, index: edit.index, action: "set_value", text: after };
  }
  const action = await read(before);
  const binary = process.env.INSTAFY_MAC_SMOKE_TEST_BIN;
  if (binary) {
    testProcess = spawn(binary, ["--ignored", "--exact", "mac_window_smoke", "--nocapture"], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    testProcess.stdin.end(JSON.stringify({ url, token, projectId }));
    const exit = await new Promise((resolve, reject) => {
      testProcess.once("error", reject);
      testProcess.once("exit", resolve);
    });
    testProcess = null;
    assert.equal(exit, 0);
  } else {
    assert.equal((await call("mac_act", action)).result.isError, false);
  }
  assert.equal(actions, 1);
  assert.equal((await call("mac_act", action)).result.isError, true);
  await read(after);
  console.log("Verified TextEdit edit and fresh readback. A replay was refused.");
  assert.equal((await host.setMacComputerUse(ownerId, owner, false)).macComputerUse, "off");
  assert.ok((await call("mac_snapshot")).error);
  assert.ok((await names()).includes("navigate"));
  await start();
  host.pauseAgentControl();
  assert.equal(host.getStatus().macComputerUse, "off");
  assert.ok((await call("mac_snapshot")).revoked);
  console.log("Stop hid the tools. Pause revoked the previous runtime’s access.");
}

app.whenReady().then(run).then(() => finish(0), (error) => {
  console.error(error);
  return finish(1);
});
