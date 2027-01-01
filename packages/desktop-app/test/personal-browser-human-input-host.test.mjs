import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const security = require(path.join(packageRoot, "dist/personalBrowserSecurity.js"));
const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const pageBridge = require(path.join(packageRoot, "dist/personalBrowserPageBridge.js"));
const humanInput = require(path.join(packageRoot, "dist/personalBrowserHumanInput.js"));
const control = require(path.join(packageRoot, "dist/personalBrowserControlServer.js"));
const hostCode = ts.transpileModule(
  fs.readFileSync(path.join(packageRoot, "src/personalBrowserHost.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

async function waitForStart(started) {
  for (let attempt = 0; attempt < 100 && !started(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(started(), "The inert native operation did not start");
}

async function fixture(highlight = async () => true, options = {}) {
  const pauses = [];
  const dialogs = [];
  const highlights = [];
  const shieldStates = [];
  const timers = [];
  let clears = 0;
  class ControlServer {
    credentials = null;
    getCredentials() { return this.credentials; }
    async bindProject(projectId) { this.credentials = { projectId }; }
    clearBinding() { this.credentials = null; }
  }
  const descriptor = { found: true, disabled: false, identity: "fixture-document:1", tag: "input", type: "password", name: "Verification code", ...options.field };
  const module = { exports: {} };
  const dependencies = {
    electron: { WebContentsView: class {}, dialog: { showMessageBox: async (_owner, options) => { dialogs.push(options); return { response: 1 }; } } },
    "./browserTabCapture": require(path.join(packageRoot, "dist/browserTabCapture.js")),
    "./browserTabInput": require(path.join(packageRoot, "dist/browserTabInput.js")),
    "./browserTabExplorePage": { createBrowserTabExplorePage() { throw new Error("Unexpected native Explore page"); } },
    // Agent navigation resolves its host: here every fixture name is public, and nothing reaches the network.
    "./personalBrowserSecurity": { ...security, checkPersonalBrowserAgentTabUrl: (url) => security.checkPersonalBrowserAgentTabUrl(url, publicLookup) },
    "./personalBrowserLinkOnly": require(path.join(packageRoot, "dist/personalBrowserLinkOnly.js")),
    "./personalBrowserRequestGuard": require(path.join(packageRoot, "dist/personalBrowserRequestGuard.js")),
    "./personalBrowserRedaction": require(path.join(packageRoot, "dist/personalBrowserRedaction.js")),
    "./personalBrowserActionPolicy": require(path.join(packageRoot, "dist/personalBrowserActionPolicy.js")),
    "./personalBrowserTeammateActivity": require(path.join(packageRoot, "dist/personalBrowserTeammateActivity.js")),
    "./personalBrowserPageBridge": {
      ...pageBridge,
      signInDestinationReady: async () => options.ready === true,
      snapshotPersonalBrowserPage: async page => ({
        url: page.getURL(), title: "Disposable fixture", text: "Verification code", documentToken: "fixture-document", capturedAt: new Date().toISOString(),
        interactive: [{ index: 0, tag: "input", type: "password", name: "Verification code", disabled: false, identity: descriptor.identity, descriptor }],
      }),
      clearPersonalBrowserHumanInput: async () => { clears += 1; },
      highlightPersonalBrowserHumanInput: async (_contents, targets) => { highlights.push(targets); return highlight(); },
      scrollPersonalBrowserPage: options.scroll ?? (async () => ({ x: 0, y: 0 })),
    },
    "./personalBrowserHumanInput": humanInput,
    "./personalBrowserInputShield": { PersonalBrowserInputShield: class { sync(locked) { shieldStates.push(locked); } } },
    "./personalBrowserControlServer": { ...control, PersonalBrowserControlServer: ControlServer },
  };
  const hostSetTimeout = options.fakeTimers ? (callback, delay) => {
    const timer = { callback, delay, canceled: false, unref() {} };
    timers.push(timer);
    return timer;
  } : setTimeout;
  const hostClearTimeout = options.fakeTimers ? (timer) => { timer.canceled = true; } : clearTimeout;
  vm.runInNewContext(hostCode, { module, exports: module.exports, URL, setTimeout: hostSetTimeout, clearTimeout: hostClearTimeout,
    require: (specifier) => dependencies[specifier] ?? require(specifier) });
  const host = new module.exports.PersonalBrowserHost({ enabled: true, onReleaseExpiry() {}, onEmergencyPause(projectId, handoffId) {
    pauses.push({ projectId, handoffId, paused: !host.getStatus().agentControlEnabled, credentials: host.getControlCredentials(projectId) });
  } });
  host.ownerWindow = { isDestroyed: () => false, isVisible: () => true, webContents: { focus() {} }, getContentBounds: () => ({ width: 800, height: 600 }) };
  host.view = { setVisible() {}, webContents: { isDestroyed: () => false, getURL: () => "https://example.test/", getTitle: () => "Disposable fixture", isLoading: () => false, stop() {},
    navigationHistory: { canGoBack: () => false, canGoForward: () => false } } };
  host.currentState = "ready";
  host.currentProjectId = "project-fixture";
  host.currentPartition = security.derivePersonalBrowserPartition("fixture-profile");
  host.currentOwnerId = "owner-fixture";
  host.enablePreparedAgentControl(await host.prepareAgentControl(options.mode, options.knownHosts, undefined, options.destination));
  await host.handleControlOperation("snapshot", {});
  return { host, dialogs, highlights, pauses, shieldStates, timers, getClears: () => clears };
}

test("Personal host handoff revokes credentials before requesting runtime stop and clears guidance on Resume", async () => {
  const { host, highlights, pauses, getClears } = await fixture();
  const result = await host.handleControlOperation("request_human_input", { indices: [0] });
  assert.equal(result.humanInputRequired, true);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0][0].expectation.identity, "fixture-document:1");
  const status = host.getStatus();
  assert.deepEqual(pauses, [{ projectId: "project-fixture", handoffId: status.humanInputRequest.handoffId, paused: true, credentials: null }]);
  assert.equal(status.agentControlEnabled, false);
  assert.equal(status.humanControlReady, true);
  assert.equal(status.humanInputRequest.origin, "https://example.test");
  assert.equal(status.humanInputRequest.fields[0].label, "Highlighted field 1");
  assert.equal(JSON.stringify(status.humanInputRequest).includes("Verification code"), false);
  assert.equal(status.humanInputRequest.expiresAtMs - status.humanInputRequest.createdAtMs, 600_000);
  await assert.rejects(host.handleControlOperation("snapshot", {}), /paused/);
  const previousClears = getClears();
  host.enablePreparedAgentControl(await host.prepareAgentControl());
  assert.equal(getClears(), previousClears + 1);
  assert.equal(host.getStatus().humanInputRequest, undefined);
  await assert.rejects(host.handleControlOperation("request_human_input", { indices: [0] }), /fresh Personal Browser snapshot/);
});

test("only a live human input handoff lets the revoked browser turn finish before stopping its worker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const main = ts.createSourceFile("main.ts", fs.readFileSync(path.join(packageRoot, "src/main.ts"), "utf8"), ts.ScriptTarget.ES2022);
  const functions = main.statements.filter(node => ts.isFunctionDeclaration(node) &&
    ["suspendPersonalBrowserRuntime", "waitForDesktopRuntimeJobsToFinish"].includes(node.name?.text));
  const code = ts.transpileModule(functions.map(node => node.getText(main)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { createDesktopQuitWaitControl, withDesktopRuntimeTimeout } = require("../dist/desktopRuntimeActivity.js");
  for (const [mode, expected] of [
    ["finish", ["drain", "drain", "stop"]],
    ["idle", ["drain", "stop"]],
    ["rejected", ["drain", "stop"]],
    ["stall", ["drain", "stop"]],
    ["busy", ["drain", "drain", "stop"]],
    ["revoked", ["stop"]],
    ["pause", ["stop"]],
  ]) {
    const { host, pauses } = await fixture();
    const projectId = "project-fixture";
    host.setRuntimeId(projectId, "worker");
    if (mode !== "pause") await host.handleControlOperation("request_human_input", { indices: [0] });
    if (mode === "pause" || mode === "revoked") host.pauseAgentControl();
    const calls = [];
    const activeJobs = [1, 0];
    const never = new Promise(() => {});
    const shell = {
      personalBrowserHost: host, pausedPersonalBrowserRuntime: null,
      desktopRuntime: { projectId, personalBrowser: {}, handle: { exited: never, process: { exitCode: null, signalCode: null } } },
      createDesktopQuitWaitControl, withDesktopRuntimeTimeout, waitForDesktopQuitPoll: async () => {}, desktopLog() {},
      fenceDesktopRuntimeForDrain() {
        calls.push(host.getStatus().runtimeId ? "still bound" : "drain");
        if (mode === "rejected") throw new Error("could not drain");
        if (mode === "stall" || (mode === "busy" && calls.length === 2)) return never;
        return Promise.resolve(mode === "idle" ? 0 : activeJobs.shift());
      },
      stopAndDispositionDesktopRuntime() { calls.push("stop"); },
    };
    vm.runInNewContext(code, shell);
    const stopping = shell.suspendPersonalBrowserRuntime(projectId, pauses[0]?.handoffId);
    if (mode === "stall" || mode === "busy") {
      await new Promise(resolve => setImmediate(resolve));
      if (mode === "busy") {
        t.mock.timers.tick(13_000);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls, ["drain", "drain"]);
      }
      t.mock.timers.tick(1_000);
    }
    await stopping;
    assert.deepEqual(calls, expected, mode);
    assert.equal(shell.desktopRuntime, null);
  }
});

test("Personal host never publishes guidance after concurrent revocation during field resolution", async () => {
  let finish;
  const { host, pauses } = await fixture(() => new Promise((resolve) => { finish = resolve; }));
  const pending = host.handleControlOperation("request_human_input", { indices: [0] });
  await waitForStart(() => Boolean(finish));
  host.pauseAgentControl();
  finish(true);
  await assert.rejects(pending, /control was rotated/);
  assert.equal(host.getStatus().humanInputRequest, undefined);
  assert.equal(host.getControlCredentials("project-fixture"), null);
  assert.equal(pauses.length, 0);
});

test("Personal Pause keeps native input locked through drain timeout until in-flight work actually settles", async () => {
  let finish;
  const { host, shieldStates, timers } = await fixture(() => new Promise((resolve) => { finish = resolve; }), { fakeTimers: true });
  const pending = host.handleControlOperation("request_human_input", { indices: [0] });
  await waitForStart(() => Boolean(finish));
  host.pauseAgentControl();
  assert.equal(host.getStatus().agentControlEnabled, false, "future capability is revoked immediately");
  assert.equal(host.getStatus().humanControlReady, false, "revocation alone must not unlock the native page");
  assert.equal(shieldStates.at(-1), true);
  await assert.rejects(host.prepareAgentControl(), /still stopping/);
  await assert.rejects(host.navigate("https://example.test/next"), /active operations to stop/);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 15_000);
  timers[0].callback();
  assert.equal(host.getStatus().humanControlReady, false);
  assert.match(host.getStatus().error, /Input remains locked/);
  assert.equal(shieldStates.at(-1), true);
  finish(true);
  await assert.rejects(pending, /control was rotated/);
  assert.equal(host.getStatus().humanControlReady, true);
  assert.equal(shieldStates.at(-1), false);
  assert.equal(host.getStatus().error, undefined);
  assert.equal(timers[0].canceled, true);
});

test("Personal handoff returns its acknowledgement without waiting on itself but shields other in-flight operations", async () => {
  let finishScroll;
  const { host, shieldStates } = await fixture(async () => true, { scroll: () => new Promise((resolve) => { finishScroll = resolve; }) });
  const scrolling = host.handleControlOperation("scroll", { y: 100 });
  await waitForStart(() => Boolean(finishScroll));
  await host.handleControlOperation("snapshot", {});
  const handoff = await host.handleControlOperation("request_human_input", { indices: [0] });
  assert.equal(handoff.humanInputRequired, true);
  assert.equal(host.getStatus().humanControlReady, false);
  assert.equal(shieldStates.at(-1), true);
  finishScroll({ x: 0, y: 100 });
  await assert.rejects(scrolling, /control was rotated/);
  assert.equal(host.getStatus().humanControlReady, true);
  assert.equal(shieldStates.at(-1), false);
});

test("Personal host rejects changed fields without publishing a handoff or replaying the snapshot", async () => {
  const { host, pauses, highlights } = await fixture(async () => false);
  await assert.rejects(host.handleControlOperation("request_human_input", { indices: [0] }), /fields changed/);
  assert.equal(host.getStatus().humanInputRequest, undefined);
  assert.equal(host.getStatus().agentControlEnabled, true);
  assert.equal(pauses.length, 0);
  await assert.rejects(host.handleControlOperation("request_human_input", { indices: [0] }), /fresh Personal Browser snapshot/);
  assert.equal(highlights.length, 1);
});

test("Personal release and same-profile reclaim preserve the page but never inherit handoff guidance", async () => {
  const { host, getClears } = await fixture();
  await host.handleControlOperation("request_human_input", { indices: [0] });
  const view = host.view;
  const partition = host.currentPartition;
  const priorRequest = host.getStatus().humanInputRequest;
  assert.ok(priorRequest);
  const previousClears = getClears();
  const released = host.release("owner-fixture");
  assert.equal(released.humanInputRequest, undefined);
  assert.equal(getClears(), previousClears + 1);
  assert.equal(host.view, view);
  assert.equal(host.currentPartition, partition);
  // Reclaim independently rejects leftover guidance even from an older host's
  // release state; it cannot bind a prior request to a new renderer owner.
  host.humanInputRequest = priorRequest;
  const reclaimed = await host.open({ projectId: "project-fixture", profileKey: "fixture-profile", ownerId: "replacement-owner" });
  assert.equal(reclaimed.ownerId, "replacement-owner");
  assert.equal(reclaimed.humanInputRequest, undefined);
  assert.equal(reclaimed.agentControlEnabled, false);
  assert.equal(reclaimed.url, "https://example.test/");
  assert.equal(host.view, view);
  assert.equal(host.currentPartition, partition);
  assert.equal(getClears(), previousClears + 2);
  host.humanInputRequest = { ...priorRequest, handoffId: "new-owner-request" };
  host.release("owner-fixture");
  assert.equal(host.getStatus().humanInputRequest.handoffId, "new-owner-request", "a stale release cannot clear a newer owner's guidance");
});


test("shared tab control waits for paused agent operations and blocks Resume until takeover ends", async () => {
  let finishScroll;
  const { host, shieldStates } = await fixture(async () => true, { scroll: () => new Promise((resolve) => { finishScroll = resolve; }) });
  host.currentVisible = true;
  const { captureId } = host.startTabShare("owner-fixture");
  const grantId = "11111111-1111-4111-8111-111111111111";
  const scrolling = host.handleControlOperation("scroll", { y: 100 });
  await waitForStart(() => Boolean(finishScroll));
  host.pauseAgentControl();
  assert.throws(() => host.controlSharedTab("owner-fixture", captureId, grantId), /Pause agent control/);
  assert.equal(host.getStatus().humanControlReady, false);
  finishScroll({ x: 0, y: 100 });
  await assert.rejects(scrolling, /control was rotated/);
  host.controlSharedTab("owner-fixture", captureId, grantId);
  try {
    assert.equal(host.getStatus().tabControlActive, true);
    assert.equal(host.getStatus().humanControlReady, false);
    assert.equal(shieldStates.at(-1), true);
    await assert.rejects(host.prepareAgentControl(), /Take back/);
  } finally {
    host.stopTabShare("owner-fixture", captureId);
  }
  assert.equal(host.getStatus().humanControlReady, true);
  assert.equal(shieldStates.at(-1), false);
  host.enablePreparedAgentControl(await host.prepareAgentControl());
  assert.equal(host.getStatus().agentControlEnabled, true);
});

// --- A sign-in handoff keeps the run's approval mode ---

const settings = "https://example.test/keys";

async function guidedFixture(options) {
  const { host } = await fixture(undefined, options);
  host.currentVisible = true;
  const cookies = new EventEmitter();
  const tab = host.view.webContents = Object.assign(new EventEmitter(), host.view.webContents, {
    session: { cookies }, isLoadingMainFrame: () => false,
  });
  await host.handleControlOperation("request_human_input", { indices: [0] });
  const cookie = (overrides = {}) => cookies.emit("changed", {}, {
    httpOnly: true, secure: true, domain: "example.test", path: "/", ...overrides,
    get value() { throw new Error("Never inspect values"); },
  }, "inserted", false);
  function navigate(url) {
    tab.emit("did-start-navigation", { isMainFrame: true });
    tab.getURL = () => url;
    tab.emit("did-stop-loading");
  }
  const id = host.getStatus().humanInputRequest.handoffId;
  return { host, id, tab, cookies, cookie, navigate };
}

test("guided sign-in needs human input, server change and the exact clear return page, and resumes once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const options = { destination: settings, field: { type: "email" } };
  const { host, id, cookies, tab, cookie, navigate } = await guidedFixture(options);
  const settle = async () => {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    return host.getStatus().signInCompletedHandoffId;
  };
  cookie(); // No input from the person yet.
  tab.emit("before-input-event", {}, { type: "keyDown" });
  cookie({ domain: "different.test" });
  cookie({ httpOnly: false });
  cookie({ secure: false });
  navigate(settings);
  options.ready = true;
  assert.equal(await settle(), undefined);
  navigate(settings + "/other");
  cookie();
  assert.equal(await settle(), undefined);
  options.ready = false; // Another challenge.
  navigate(settings);
  assert.equal(await settle(), undefined);
  options.ready = true;
  assert.equal(await settle(), id);
  assert.equal(host.getStatus().agentControlEnabled, false);
  assert.equal(host.getBrokerStatus().signInCompletedHandoffId, undefined);
  await assert.rejects(host.prepareAgentControl("ask", [], "old", undefined, true), /changed/);
  await assert.rejects(host.prepareAgentControl("routine", [], id, undefined, true), /changed/);
  const epoch = await host.prepareAgentControl("ask", [], id, undefined, true);
  await host.recheckPreparedSignIn(epoch);
  host.enablePreparedAgentControl(epoch);
  assert.equal(cookies.listenerCount("changed"), 0);
  assert.equal(host.getStatus().signInCompletedHandoffId, undefined);
  host.setRuntimeId("project-fixture", "worker");
  assert.equal(await host.confirmSignIn("old", "worker"), false);
  assert.equal(await host.confirmSignIn(id, "old"), false);
  await assert.rejects(host.handleControlOperation("snapshot", {}), /Waiting for sign-in/);
  await assert.rejects(host.prepareAgentControl(), /Waiting for sign-in/);
  assert.equal(await host.confirmSignIn(id, "worker"), true);
  assert.equal(await host.confirmSignIn(id, "worker"), false);
  await host.handleControlOperation("snapshot", {});
  await assert.rejects(host.prepareAgentControl("ask", [], id, undefined, true), /changed/);
});

test("a late challenge, navigation or missing worker confirmation revokes the conditional grant", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const reason of ["challenge", "navigation", "timeout"]) {
    const options = { destination: settings, ready: true };
    const { host, id, tab, cookie, navigate } = await guidedFixture(options);
    tab.emit("before-input-event", {}, { type: "keyDown" });
    cookie();
    navigate(settings);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    const epoch = await host.prepareAgentControl("ask", [], id, undefined, true);
    await host.recheckPreparedSignIn(epoch);
    host.enablePreparedAgentControl(epoch);
    host.setRuntimeId("project-fixture", "worker");
    if (reason === "challenge") options.ready = false; // Same URL, new OTP form.
    if (reason === "navigation") navigate(settings);
    if (reason === "timeout") t.mock.timers.tick(35_000);
    assert.equal(await host.confirmSignIn(id, "worker"), false);
    assert.equal(host.getControlCredentials("project-fixture"), null);
    assert.equal(host.getStatus().humanControlReady, true);
  }
});

test("manual walks do not watch cookies and navigation during restart revokes the conditional grant", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const options of [{}, { destination: settings + "?code=x" }, { destination: "https://other.test/" },
    { destination: "https://example.test:8443/keys" }, { destination: "https://name@example.test/keys" },
    { destination: settings, field: { type: "text", name: "City" } }]) {
    const { cookies } = await guidedFixture(options);
    assert.equal(cookies.listenerCount("changed"), 0);
  }
  const { host, id, cookies, tab, cookie, navigate } = await guidedFixture({ destination: settings, ready: true });
  tab.emit("before-mouse-event", {}, { type: "mouseDown" });
  cookie();
  navigate(settings);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  const epoch = await host.prepareAgentControl("ask", [], id, undefined, true);
  navigate(settings + "/other");
  navigate(settings); // Even a return to the same URL is a new document.
  await host.recheckPreparedSignIn(epoch);
  assert.equal(host.isControlEpoch(epoch), false);
  assert.equal(host.getControlCredentials("project-fixture"), null);
  assert.equal(cookies.listenerCount("changed"), 0);
});

test("Escape, hiding the page and Pause each disarm an outstanding guide", async () => {
  for (const cancel of [
    ({ tab }) => tab.emit("before-input-event", {}, { type: "keyDown", code: "Escape" }),
    ({ host }) => host.show(false),
    ({ host }) => host.pauseAgentControl(),
  ]) {
    const guide = await guidedFixture({ destination: settings });
    assert.equal(guide.cookies.listenerCount("changed"), 1);
    cancel(guide);
    assert.equal(guide.cookies.listenerCount("changed"), 0);
    await assert.rejects(guide.host.prepareAgentControl("ask", [], guide.id, undefined, true), /changed/);
  }
});

function routineStarts(dialogs) {
  return dialogs.filter((options) => options.buttons?.length === 3).length;
}

test("Let Octo continue after a routine handoff keeps routine without a second start dialog", async () => {
  const { host, dialogs } = await fixture(undefined, { mode: "routine", knownHosts: ["example.test"] });
  assert.equal(routineStarts(dialogs), 1);
  await host.handleControlOperation("request_human_input", { indices: [0] });
  assert.equal(host.getStatus().agentControlEnabled, false);
  host.enablePreparedAgentControl(await host.prepareAgentControl("routine"));
  assert.equal(routineStarts(dialogs), 1, "no second start dialog");
  assert.equal(host.getStatus().approvalMode, "routine");
  assert.equal(host.runKnownHosts.join(","), "example.test", "the card's hosts carry over");
  // The kept mode is used once.
  host.pauseAgentControl();
  host.enablePreparedAgentControl(await host.prepareAgentControl("routine"));
  assert.equal(routineStarts(dialogs), 2);
});

test("a changed mode after a handoff shows the start dialog", async () => {
  const fromAsk = await fixture();
  await fromAsk.host.handleControlOperation("request_human_input", { indices: [0] });
  fromAsk.host.enablePreparedAgentControl(await fromAsk.host.prepareAgentControl("routine"));
  assert.equal(routineStarts(fromAsk.dialogs), 1, "an Ask run that continues as routine asks once");

  const fromRoutine = await fixture(undefined, { mode: "routine" });
  await fromRoutine.host.handleControlOperation("request_human_input", { indices: [0] });
  fromRoutine.host.enablePreparedAgentControl(await fromRoutine.host.prepareAgentControl("ask"));
  assert.equal(fromRoutine.host.getStatus().approvalMode, "ask");
  fromRoutine.host.pauseAgentControl();
  fromRoutine.host.enablePreparedAgentControl(await fromRoutine.host.prepareAgentControl("routine"));
  assert.equal(routineStarts(fromRoutine.dialogs), 2, "switching modes used up the kept mode");
});

test("a resume that names a host the owner has not seen shows the start dialog", async () => {
  const subset = await fixture(undefined, { mode: "routine", knownHosts: ["example.test", "docs.example.test"] });
  await subset.host.handleControlOperation("request_human_input", { indices: [0] });
  subset.host.enablePreparedAgentControl(await subset.host.prepareAgentControl("routine", ["example.test"]));
  assert.equal(routineStarts(subset.dialogs), 1, "hosts the owner already saw keep the mode");
  assert.equal(subset.host.runKnownHosts.join(","), "example.test,docs.example.test");

  const { host, dialogs } = await fixture(undefined, { mode: "routine", knownHosts: ["example.test"] });
  await host.handleControlOperation("request_human_input", { indices: [0] });
  host.enablePreparedAgentControl(await host.prepareAgentControl("routine", ["example.test", "unseen-a.test", "unseen-b.test"]));
  assert.equal(routineStarts(dialogs), 2);
  const start = dialogs.filter((options) => options.buttons?.length === 3).at(-1);
  assert.match(start.detail, /unseen-a\.test, unseen-b\.test/);
  assert.equal(host.runKnownHosts.join(","), "example.test,unseen-a.test,unseen-b.test");
});

test("a Studio that names the handoff binds the kept mode to it", async () => {
  const mismatch = await fixture(undefined, { mode: "routine" });
  await mismatch.host.handleControlOperation("request_human_input", { indices: [0] });
  mismatch.host.enablePreparedAgentControl(await mismatch.host.prepareAgentControl("routine", [], "another-handoff"));
  assert.equal(routineStarts(mismatch.dialogs), 2);

  const { host, dialogs } = await fixture(undefined, { mode: "routine" });
  await host.handleControlOperation("request_human_input", { indices: [0] });
  const handoffId = host.getStatus().humanInputRequest.handoffId;
  // A sign-in redirect clears the old page's guidance while the ordinary
  // workspace is starting. Both startup checks must leave the handoff intact.
  assert.equal(host.hasPendingHandoff("project-fixture", handoffId), true);
  host.clearHumanInputGuidance();
  assert.equal(host.getStatus().humanInputRequest, undefined);
  assert.equal(host.hasPendingHandoff("other-project", handoffId), false);
  assert.equal(host.hasPendingHandoff("project-fixture", "other-handoff"), false);
  assert.equal(host.hasPendingHandoff("project-fixture", handoffId), true);
  assert.equal(host.getControlCredentials("project-fixture"), null);
  host.enablePreparedAgentControl(await host.prepareAgentControl("routine", [], handoffId));
  assert.equal(host.hasPendingHandoff("project-fixture", handoffId), false);
  assert.equal(routineStarts(dialogs), 1);
});

for (const { name, cancel } of [
  { name: "expiry", cancel: (host) => { host.handoffResume.expiresAtMs = Date.now() - 1; } },
  { name: "Pause", cancel: (host) => host.pauseAgentControl() },
  { name: "the emergency pause", cancel: (host) => host.emergencyPauseAgentControl() },
  { name: "an owner change", cancel: (host) => { host.currentOwnerId = "another-owner"; } },
  { name: "a profile change", cancel: (host) => { host.currentPartition = security.derivePersonalBrowserPartition("other-profile"); } },
  { name: "Clear data", cancel: async (host) => {
    Object.assign(host.view.webContents, {
      loadURL: async () => {},
      navigationHistory: { ...host.view.webContents.navigationHistory, clear() {} },
      session: { clearStorageData: async () => {}, clearCache: async () => {}, clearAuthCache: async () => {}, flushStorageData() {} },
    });
    await host.clearData();
  } },
]) {
  test(`${name} cancels the kept mode of a handoff`, async () => {
    const { host, dialogs } = await fixture(undefined, { mode: "routine" });
    await host.handleControlOperation("request_human_input", { indices: [0] });
    const handoffId = host.getStatus().humanInputRequest.handoffId;
    await cancel(host);
    assert.equal(host.hasPendingHandoff("project-fixture", handoffId), false);
    host.enablePreparedAgentControl(await host.prepareAgentControl("routine"));
    assert.equal(routineStarts(dialogs), 2);
  });
}
