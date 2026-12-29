// Run the real sandboxed Studio preload against disposable local markup. No
// account, OS permission, live app, or model is involved. The helper lists
// no external apps and a test callback answers each approval.
const { app, BrowserWindow, systemPreferences } = require("electron");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-mac-studio-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

const toggle = '<button type="button" data-testid="sidebar-drawer-toggle" aria-label="Collapse sidebar" aria-expanded="true">Collapse sidebar</button>';
const page = `<!doctype html>
<title>Private fixture title</title>
<div class="studio-context-layout" data-wide="true" data-search-open="false">
  <nav data-testid="sidebar-context-navigation" aria-label="Personal navigation">
    <div data-testid="sidebar-navigation-footer" style="position:relative">
      ${toggle}
      <div id="cover" hidden style="position:absolute;inset:0;background:white"></div>
    </div>
  </nav>
  <div data-testid="personal-browser-surface">
    <button type="button" data-testid="personal-browser-fullscreen-toggle" aria-label="Expand browser" aria-expanded="false">Expand browser</button>
    <button type="button" aria-label="Resume agent control">Resume agent control</button>
    <button type="button" aria-label="Use a Mac app">Use a Mac app</button>
  </div>
  <div role="log">Private fixture conversation</div>
  <div data-testid="chat-composer-overlay" hidden>
    <button type="button" data-testid="chat-new-messages" aria-label="Jump to latest">Latest</button>
  </div>
  <input type="password" value="Private fixture password">
  <textarea aria-label="Ask Octo">Private fixture draft</textarea>
  <button type="button" aria-label="Send message">Send message</button>
  <button type="button" aria-label="Allow Once">Allow Once</button>
  <iframe srcdoc='<nav data-testid="sidebar-context-navigation">${toggle}</nav>'></iframe>
</div>
<script>
  window.presses = 0;
  window.sidebar = () => document.querySelector("nav button");
  document.addEventListener("click", event => {
    window.presses++;
    if (event.target === sidebar()) {
      const wasOpen = event.target.getAttribute("aria-expanded") === "true";
      event.target.setAttribute("aria-expanded", String(!wasOpen));
      event.target.textContent = wasOpen ? "Expand sidebar" : "Collapse sidebar";
      event.target.setAttribute("aria-label", event.target.textContent);
    }
  });
</script>`;

const server = http.createServer((request, response) => {
  if (request.url !== "/studio") return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(page);
});
let owner, mac;
function finish(code) {
  clearTimeout(deadline);
  mac?.stop();
  owner?.destroy();
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  app.exit(code);
}
const deadline = setTimeout(() => {
  console.error("Studio control smoke timed out.");
  finish(1);
}, 30_000);

async function run() {
  assert.equal(process.platform, "darwin", "Requires macOS.");
  const { MacComputerUse } = require("../dist/macComputerUse.js");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const url = origin + "/studio";
  owner = new BrowserWindow({
    width: 1100, height: 600,
    webPreferences: {
      preload: path.resolve(__dirname, "../dist/preload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  const js = (source) => owner.webContents.executeJavaScript(source);
  await owner.loadURL(url);
  assert.equal(await js("typeof window.instafyDesktop"), "object");
  assert.equal(await js("typeof require"), "undefined");
  assert.equal(await js("!!document.querySelector('iframe').contentDocument.querySelector('button')"), true);

  const nativeCalls = [];
  systemPreferences.isTrustedAccessibilityClient = () => { nativeCalls.push("accessibility"); return false; };
  const launch = () => ({
    close() {},
    async request({ op }) {
      if (op === "list") return { ok: true, apps: [] };
      nativeCalls.push(op);
      throw new Error("Studio must not use the external Mac helper.");
    },
  });
  const decisions = [];
  const ask = async (window, prompt) => {
    assert.equal(window, owner);
    assert.equal(prompt.defaultId, 0);
    assert.equal(prompt.cancelId, 0);
    const [button, decide] = decisions.shift();
    assert.equal(prompt.buttons[1], button);
    return { response: decide ? await decide(prompt) : 1 };
  };
  mac = new MacComputerUse(() => {}, launch, ask, undefined, () => origin);
  async function start() {
    decisions.push(["Instafy"], ["Allow for 5 Minutes"]);
    await mac.start(owner);
    assert.equal(mac.state, "active");
    assert.equal(decisions.length, 0);
  }
  async function snapshot(...expected) {
    const result = await mac.perform("mac_snapshot", {});
    assert.equal(result.app, "Instafy");
    assert.equal(result.window, "Studio");
    assert.doesNotMatch(JSON.stringify(result), /Private fixture|Ask Octo|Send message|Allow Once|Resume agent control|Use a Mac app|127\.0\.0\.1/);
    assert.deepEqual(result.elements.map(item => item.label).sort(), ["Expand browser", ...expected].sort());
    for (const item of result.elements) {
      assert.equal(item.role, "AXButton");
      assert.deepEqual(item.actions, ["press"]);
      assert.equal(item.value, undefined);
    }
    const target = result.elements.find(item => item.label === expected[0]);
    if (target) return { snapshotId: result.snapshotId, index: target.index, action: "press" };
  }
  const act = request => mac.perform("mac_act", request);
  const refused = error => typeof error.code === "string" && error.code.startsWith("mac_");

  decisions.push(["Instafy"], ["Allow for 5 Minutes", () => 0]);
  await mac.start(owner);
  assert.equal(mac.state, "off");
  await assert.rejects(mac.perform("mac_snapshot", {}), refused);

  await start();
  const collapse = await snapshot("Collapse sidebar");
  decisions.push(["Allow Once", prompt => {
    assert.match(prompt.detail, /Collapse sidebar/);
    return 1;
  }]);
  assert.equal((await act(collapse)).applied, true);
  assert.equal(await js("window.presses"), 1);
  await assert.rejects(act(collapse), refused);
  const expand = await snapshot("Expand sidebar");
  decisions.push(["Allow Once"]);
  assert.equal((await act(expand)).applied, true);
  assert.equal(await js("window.presses"), 2);
  await snapshot("Collapse sidebar");

  // A look-alike in chat or even in a same-origin frame is not Studio chrome.
  await js(`
    document.querySelector('[role=log]').append(sidebar().cloneNode(true));
    sidebar().hidden = true;
  `);
  await snapshot();
  await js(`
    document.querySelector('[role=log] button').remove();
    sidebar().hidden = false;
    document.getElementById('cover').hidden = false;
  `);
  await snapshot();
  await js("document.getElementById('cover').hidden = true");

  // The same element can change its name while the approval sheet is open.
  await js(`window.latest = document.querySelector('[data-testid="chat-new-messages"]');
    latest.parentElement.hidden = false;`);
  const jump = await snapshot("Jump to latest", "Collapse sidebar");
  decisions.push(["Allow Once", async () => {
    await js('latest.setAttribute("aria-label", "Reply in progress, jump to latest")');
    return 1;
  }]);
  await assert.rejects(act(jump), refused);
  await snapshot("Collapse sidebar", "Reply in progress, jump to latest");
  await js('latest.setAttribute("aria-label", "New messages, jump to latest")');
  await snapshot("Collapse sidebar", "New messages, jump to latest");
  await js('latest.disabled = true');
  await snapshot("Collapse sidebar");
  await js('latest.disabled = false; latest.setAttribute("aria-label", "Private fixture message")');
  await snapshot("Collapse sidebar");

  // Replace the exact node while approval is pending, keeping all labels,
  // position and attributes identical. No click may reach its replacement.
  const stale = await snapshot("Collapse sidebar");
  decisions.push(["Allow Once", async () => {
    await js("sidebar().replaceWith(sidebar().cloneNode(true))");
    return 1;
  }]);
  await assert.rejects(act(stale), refused);
  assert.equal(decisions.length, 0);
  assert.equal(await js("window.presses"), 2);
  mac.stop();

  for (const scenario of ["deny", "stop", "navigate", "reload"]) {
    await start();
    const request = await snapshot("Collapse sidebar");
    decisions.push(["Allow Once", async () => {
      if (scenario === "deny") return 0;
      if (scenario === "stop") mac.stop();
      if (scenario === "navigate") await js('history.pushState(null, "", "?conversationId=other")');
      if (scenario === "reload") await owner.loadURL(url);
      return 1; // A late approval can never restore the old grant.
    }]);
    await assert.rejects(act(request), refused);
    assert.equal(mac.state, "off", scenario);
    assert.equal(decisions.length, 0, scenario);
    assert.equal(await js("window.presses"), scenario === "reload" ? 0 : 2, scenario);
    await assert.rejects(mac.perform("mac_snapshot", {}), refused);
  }
  assert.deepEqual(nativeCalls, []);
  console.log("Verified Studio controls, scoped snapshots, fresh approvals, stale targets, denial, Stop and reload.");
}

app.whenReady().then(run).then(() => finish(0), error => {
  console.error(error);
  finish(1);
});
