import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const { MacUpdater } = require("electron-updater");
const { outputText } = ts.transpileModule(fs.readFileSync(new URL("../src/updater.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
// Exercise the real quit coordinator without starting the Electron main process.
const main = ts.createSourceFile("main.ts", fs.readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022);
const coordinator = main.statements.filter((node) => ts.isFunctionDeclaration(node) &&
  ["canRestartDesktopAutomatically", "coordinateDesktopQuit", "requestCoordinatedDesktopQuit"].includes(node.name?.text));
const quitCode = ts.transpileModule(coordinator.map(node => node.getText(main)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test("quitting with Personal Browser paused remembers only the workspace it displaced", async () => {
  const stop = main.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "stopDesktopServicesForQuit");
  const code = ts.transpileModule(stop.getText(main), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const workspace = {
    projectId: "11111111-2222-4333-8444-555555555555", controllerUrl: "https://controller.example.test",
    userId: "owner", version: "1.0.0",
  };
  for (const [mode, update, displacedWorkspace, expected] of [
    ["drain", false, workspace, workspace],
    ["drain", false, undefined, undefined],
    ["drain", true, workspace, undefined],
    ["force", false, workspace, undefined],
  ]) {
    let config = {};
    const quit = {
      pausedPersonalBrowserRuntime: { displacedWorkspace, restartOptions: { controllerAccessToken: "inert" } },
      stopSmokeParentWatchdog() {}, readConfig: () => config, writeConfig: next => { config = next; },
      personalBrowserHost: null, desktopVoiceHostSupervisor: null, desktopSpeechTunnelSupervisor: null,
      CURRENT_DESKTOP_EXTENSION_REGISTRY: { shutdownAll() {} },
    };
    vm.runInNewContext(code, quit);
    await quit.stopDesktopServicesForQuit(null, mode, update);
    assert.equal(quit.pausedPersonalBrowserRuntime, null);
    assert.deepEqual(config.reopenWorkspace, expected);
  }
});

// Use the pinned MacUpdater's own event wiring and quitAndInstall. Only the ZIP
// transfer, Electron native side, runtime, and dialogs are stand-ins.
function fixture(t, { platform = "darwin", restartNow = false, quit: quits = true,
  automaticUpdates, checkboxChecked = false, packaged = true } = {}) {
  const app = Object.assign(new EventEmitter(), { isPackaged: packaged, getVersion: () => "1.0.0" });
  const calls = [];
  const prompts = [];
  const dialogs = [];
  const preferences = [];
  let config = {};
  const progress = [];
  const timers = new Map();
  const native = Object.assign(new EventEmitter(), {
    setFeedURL: ({ url }) => { native.feed = url; },
    getFeedURL: () => native.feed,
    ready: (feed = native.feed) => native.emit("update-downloaded", {}, "", "", new Date(), feed + "/bundle.zip"),
    checkForUpdates: () => calls.push("native-check"),
    quitAndInstall: (...args) => {
      native.installArgs = args;
      calls.push("install");
      if (quits) app.emit("will-quit");
    },
  });
  const electron = {
    app, autoUpdater: native,
    dialog: { async showMessageBox(...args) {
      dialogs.push(args.at(-1));
      prompts.push(args.at(-1).title);
      return { response: restartNow ? 0 : 1, checkboxChecked };
    } },
  };
  const id = require.resolve("electron");
  const cached = require.cache[id];
  let wrapper;
  try {
    require.cache[id] = { exports: electron, loaded: true };
    wrapper = new MacUpdater(null, { version: app.getVersion() });
  } finally {
    if (cached) require.cache[id] = cached;
    else delete require.cache[id];
  }
  wrapper.logger = null;
  wrapper.checkForUpdates = async () => {};
  wrapper.downloadUpdate = async () => {
    calls.push("zip");
    const event = { version: "1.0.1" };
    if (platform !== "darwin") return wrapper.dispatchUpdateDownloaded(event);
    // Exercise MacUpdater's own one-shot loopback feed. Nothing fetches the
    // synthetic ZIP, and its original URL is never contacted.
    await wrapper.updateDownloaded({
      url: new URL("https://downloads.example.invalid/update.zip"), info: { size: 1 },
    }, event);
  };
  if (platform !== "darwin") wrapper.quitAndInstall = native.quitAndInstall;
  t.after(() => wrapper.closeServerIfExists());

  const shell = {};
  const deps = {
    electron, "electron-updater": { autoUpdater: wrapper },
    "./logging": { desktopLog: () => {} },
  };
  let timeout;
  vm.runInNewContext(outputText, {
    exports: shell,
    process: { env: {}, platform },
    require: (name) => deps[name] ?? require("../dist/" + name),
    setInterval: (callback, ms) => { timers.set(ms, callback); return { unref() {} }; },
    setTimeout: (callback) => { timeout = callback; return { unref() {} }; },
    clearTimeout: () => { timeout = undefined; },
  });
  const quit = {
    process: { platform }, desktopRuntime: null,
    readConfig: () => config, writeConfig: next => { config = next; },
    pendingDesktopUpdateInstall: false, desktopQuitApproved: false, desktopQuitCoordination: null,
    desktopQuitWaitState: null, desktopLog: () => {}, focusMainWindow: () => {},
    app: Object.assign(app, { isReady: () => false }), URL,
    getStudioWindow: () => null, getStudioWindows: () => [], personalBrowserHost: null,
    studioRendererGenerations: new Map(), getAllowedOrigin: () => "https://studio.example",
    powerMonitor: { getSystemIdleTime: () => 300 },
    isDesktopUpdaterReadyToInstall: shell.isDesktopUpdaterReadyToInstall,
    desktopUpdaterStatus: shell.desktopUpdaterStatus,
    serializeDesktopRuntimeMutation: (operation) => operation(),
    refreshDesktopRuntimeControllerAccess: async () => true,
    fenceDesktopRuntimeForDrain: async (runtime) => runtime.jobs,
    confirmDesktopRuntimeQuit: async (jobs) => jobs ? "cancel" : "drain",
    resumeDesktopRuntimeAfterCanceledQuit: async () => {},
    stopDesktopServicesForQuit: async () => {},
    showDesktopQuitMessageBox: electron.dialog.showMessageBox,
    performDesktopUpdaterInstallAfterQuitApproved: shell.performDesktopUpdaterInstallAfterQuitApproved,
  };
  vm.runInNewContext(quitCode, quit);
  shell.startDesktopUpdater({
    automaticUpdates,
    saveAutomaticUpdates: (enabled) => preferences.push(enabled),
    showDownloadProgress: () => {
      progress.push("opened");
      return { update: data => progress.push(data.percent), close: () => progress.push("closed") };
    },
    requestInstall: ({ source }) => {
      calls.push("drain-" + source);
      return quit.requestCoordinatedDesktopQuit({ installUpdate: true, automatic: source === "automatic" });
    },
  });
  return {
    shell, calls, prompts, dialogs, native, wrapper, quit, preferences, progress,
    poll: async () => { timers.get(60_000)?.(); await tick(); },
    setJobs: (jobs) => {
      quit.desktopRuntime = {
        jobs, projectId: "11111111-2222-4333-8444-555555555555",
        controllerCredentialProvenance: { kind: "ambient", userId: "owner" },
        restartOptions: { controllerAccessToken: "test-only" },
      };
    },
    expire: () => timeout(),
  };
}

test("manual updates offer an unchecked option even after choosing to keep updates manual", async t => {
  for (const automaticUpdates of [undefined, false]) {
    const { wrapper, dialogs, shell, preferences, calls } = fixture(t, { automaticUpdates, checkboxChecked: true });
    await tick();
    assert.equal(shell.desktopUpdaterStatus.automaticUpdates, false);
    assert.equal(dialogs.length, 0);
    wrapper.emit("update-available", { version: "1.0.1" });
    await tick();
    assert.deepEqual([...dialogs[0].buttons], ["Download update", "Later"]);
    assert.equal(dialogs[0].cancelId, 1);
    assert.equal(dialogs[0].checkboxLabel, "Turn on automatic updates");
    assert.equal(dialogs[0].checkboxChecked, false);
    assert.match(dialogs[0].detail, /5 minutes.*local jobs/);
    // Even a checked box is discarded on Later or Escape.
    assert.deepEqual(preferences, []);
    assert.deepEqual(calls, []);
    assert.equal(shell.desktopUpdaterStatus.automaticUpdates, false);
    wrapper.emit("update-available", { version: "1.0.1" });
    await tick();
    assert.equal(dialogs.length, 1);
    wrapper.emit("update-available", { version: "1.0.2" });
    await tick();
    assert.equal(dialogs.length, 2);
    assert.equal(dialogs[1].checkboxChecked, false);
  }
});

test("a newer settings choice wins over an open download prompt", async t => {
  const { wrapper, shell, preferences, calls } = fixture(t, { restartNow: true, checkboxChecked: true });
  await tick();
  wrapper.emit("update-available", { version: "1.0.1" });
  shell.setAutomaticDesktopUpdates(true);
  shell.setAutomaticDesktopUpdates(false);
  await tick();
  assert.deepEqual(preferences, [true, false]);
  assert.equal(shell.desktopUpdaterStatus.automaticUpdates, false);
  assert.deepEqual(calls, ["zip", "native-check"]);
});

test("development builds cannot enable automatic updates", t => {
  const dev = fixture(t, { automaticUpdates: true, packaged: false });
  assert.throws(() => dev.shell.setAutomaticDesktopUpdates(true));
  assert.equal(dev.shell.desktopUpdaterStatus.automaticUpdates, false);
});

test("the native Download button shows progress before bytes, through staging and until ready", async t => {
  const { wrapper, native, shell, prompts, progress, preferences } = fixture(t, { restartNow: true });
  await tick();
  let release;
  const download = wrapper.downloadUpdate;
  wrapper.downloadUpdate = () => new Promise(resolve => { release = resolve; }).then(download);
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  assert.deepEqual(progress, ["opened"]);
  assert.deepEqual(preferences, []);
  assert.equal(shell.desktopUpdaterStatus.automaticUpdates, false);
  wrapper.emit("download-progress", { percent: 45, transferred: 450, total: 1000 });
  assert.deepEqual(progress, ["opened", 45]);
  release();
  await tick();
  assert.equal(shell.desktopUpdaterStatus.downloadProgress.percent, 100);
  assert.deepEqual(progress, ["opened", 45, 100]);
  assert.deepEqual(prompts, ["Update available"]);
  native.ready();
  await tick();
  assert.equal(shell.desktopUpdaterStatus.downloadProgress, undefined);
  assert.deepEqual(progress, ["opened", 45, 100, "closed"]);
  assert.deepEqual(prompts, ["Update available", "Update ready"]);
});

test("a failed native download clears progress and gives an actionable error", async t => {
  const { wrapper, shell, prompts, progress } = fixture(t, { restartNow: true });
  await tick();
  wrapper.downloadUpdate = async () => { throw new Error("offline"); };
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  assert.deepEqual(progress, ["opened", "closed"]);
  assert.deepEqual(prompts, ["Update available", "Download failed"]);
  assert.equal(shell.desktopUpdaterStatus.phase, "error");
});

test("opting in on download shows progress and waits for an idle restart without another prompt", async t => {
  const { wrapper, native, preferences, poll, prompts, progress, calls } =
    fixture(t, { automaticUpdates: false, restartNow: true, checkboxChecked: true });
  await tick();
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  assert.deepEqual(preferences, [true]);
  await poll();
  assert.deepEqual(calls, ["zip", "native-check"]);
  native.ready();
  await tick();
  assert.deepEqual(progress, ["opened", 100, "closed"]);
  assert.deepEqual(prompts, ["Update available"]);
  await poll();
  assert.deepEqual(calls.slice(2), ["drain-automatic", "install"]);
});

test("unattended updates wait for every Studio, user input and a confirmed idle runtime", async t => {
  const { wrapper, native, quit, poll, prompts, progress, calls, setJobs } =
    fixture(t, { automaticUpdates: true });
  await tick();
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  native.ready();
  await tick();
  assert.deepEqual(progress, []);
  assert.deepEqual(prompts, []);
  const contents = { isLoadingMainFrame: () => false, isCurrentlyAudible: () => false,
    isBeingCaptured: () => false, getURL: () => "https://studio.example/studio" };
  quit.getStudioWindows = () => [1, 2].map(id => ({ webContents: { ...contents, id } }));
  quit.studioRendererGenerations.set(1, { acceptsIpc: true, restartBlocked: false });
  setJobs(1);
  let idle = 300, fenced = 0, resumed = 0;
  quit.powerMonitor.getSystemIdleTime = () => idle;
  quit.fenceDesktopRuntimeForDrain = async (runtime, idleOnly) => {
    assert.equal(idleOnly, true);
    fenced++;
    return runtime.jobs;
  };
  quit.resumeDesktopRuntimeAfterCanceledQuit = async (_runtime, attempted, silent) => {
    assert.ok(attempted && silent);
    resumed++;
  };
  await poll(); // Second window has not yet reported draft state.
  quit.studioRendererGenerations.set(2, { acceptsIpc: true, restartBlocked: true });
  await poll();
  quit.studioRendererGenerations.set(2, { acceptsIpc: true, restartBlocked: false });
  idle = 299;
  await poll();
  idle = NaN;
  await poll();
  assert.equal(fenced, 0);
  idle = 300;
  await poll();
  assert.equal(fenced, 1);
  assert.equal(resumed, 1);
  quit.fenceDesktopRuntimeForDrain = async () => { throw new Error("offline"); };
  await poll();
  assert.equal(resumed, 1); // No fence was granted, so don't try to resume.
  quit.fenceDesktopRuntimeForDrain = async () => { idle = 0; return 0; };
  await poll();
  assert.equal(resumed, 2);
  assert.equal(calls.includes("install"), false);
  assert.deepEqual(prompts, []);
  assert.equal(quit.readConfig().resumeAfterUpdate, undefined);
  idle = 300;
  quit.desktopRuntime.personalBrowser = {};
  assert.equal(quit.canRestartDesktopAutomatically(), false);
  delete quit.desktopRuntime.personalBrowser;
  quit.desktopRuntime.controllerCredentialProvenance = { kind: "fixed" };
  assert.equal(quit.canRestartDesktopAutomatically(), false);
  setJobs(0);
  quit.fenceDesktopRuntimeForDrain = async () => 0;
  await poll();
  assert.equal(calls.at(-1), "install");
  assert.deepEqual({ ...quit.readConfig().resumeAfterUpdate, createdAt: 0 }, {
    projectId: "11111111-2222-4333-8444-555555555555", userId: "owner", version: "1.0.1", createdAt: 0,
  });
});

test("leave the local runtime online if its owner is gone or its restart cannot be saved", async t => {
  const { wrapper, quit, setJobs, calls, poll } =
    fixture(t, { platform: "win32", automaticUpdates: true });
  await tick();
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  setJobs(0);
  quit.refreshDesktopRuntimeControllerAccess = async () => false;
  quit.fenceDesktopRuntimeForDrain = async () => { calls.push("fence"); return 0; };
  quit.stopDesktopServicesForQuit = async () => calls.push("stop");
  quit.resumeDesktopRuntimeAfterCanceledQuit = async () => calls.push("resume");
  await poll();
  assert.deepEqual(calls, ["zip", "drain-automatic"]);
  quit.refreshDesktopRuntimeControllerAccess = async () => true;
  quit.writeConfig = () => { throw new Error("disk full"); };
  await poll();
  assert.deepEqual(calls.slice(2), ["drain-automatic", "fence", "resume"]);
});

test("turning automatic updates off during the job check resumes work and cancels future attempts", async t => {
  const { wrapper, shell, poll, calls, setJobs, quit, native } =
    fixture(t, { platform: "win32", automaticUpdates: true });
  await tick();
  wrapper.emit("update-available", { version: "1.0.1" });
  await tick();
  setJobs(0);
  quit.fenceDesktopRuntimeForDrain = async () => { shell.setAutomaticDesktopUpdates(false); return 0; };
  quit.resumeDesktopRuntimeAfterCanceledQuit = async () => calls.push("resume");
  await poll();
  await poll();
  assert.deepEqual(calls, ["zip", "drain-automatic", "resume"]);
  assert.equal(shell.isDesktopUpdaterReadyToInstall(), true);
  quit.fenceDesktopRuntimeForDrain = async () => 0;
  shell.setAutomaticDesktopUpdates(true);
  await poll();
  assert.deepEqual(native.installArgs, [true, true], "silent install with relaunch");
});

test("macOS retries native staging after failure and honors a new job before installing", async (t) => {
  const { shell, calls, prompts, native, wrapper, setJobs } = fixture(t);
  const status = shell.desktopUpdaterStatus;
  await tick();
  assert.equal(wrapper.autoInstallOnAppQuit, false);
  await shell.triggerDesktopUpdaterDownload();
  assert.equal(status.phase, "downloading");
  assert.deepEqual(calls, ["zip", "native-check"]);
  assert.deepEqual(prompts, []);
  assert.equal(shell.isDesktopUpdaterReadyToInstall(), false);
  await shell.triggerDesktopUpdaterInstall();
  await shell.triggerDesktopUpdaterDownload();
  await shell.triggerDesktopUpdaterCheck();
  assert.deepEqual(calls, ["zip", "native-check"]);
  native.emit("error", new Error("Squirrel rejected the local update"));
  await tick();
  assert.equal(status.phase, "error");
  assert.match(status.lastError, /macOS/);
  assert.equal(status.lastDownloadedAt, undefined);
  assert.equal(await shell.performDesktopUpdaterInstallAfterQuitApproved(), false);
  assert.equal(native.listenerCount("update-downloaded"), 1, "only MacUpdater's listener remains");

  await shell.triggerDesktopUpdaterDownload();
  native.ready();
  await tick();
  assert.equal(status.phase, "downloaded");
  assert.equal(status.availableVersion, "1.0.1");
  assert.equal(status.lastError, undefined);
  assert.equal(prompts.at(-1), "Update ready");
  assert.deepEqual(calls, ["zip", "native-check", "zip", "native-check"]);

  setJobs(1);
  await shell.triggerDesktopUpdaterInstall();
  assert.equal(status.lastInstallRequestAccepted, false);
  assert.equal(calls.at(-1), "drain-renderer");
  setJobs(0);
  await shell.triggerDesktopUpdaterInstall();
  assert.equal(status.lastInstallRequestAccepted, true);
  assert.deepEqual(calls.slice(4), ["drain-renderer", "drain-renderer", "install"]);
});

test("native restart prompt waits for Squirrel and still coordinates shutdown", async (t) => {
  const { shell, native, calls } = fixture(t, { restartNow: true });
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  await tick();
  assert.deepEqual(calls, ["zip", "native-check"]);
  native.ready();
  await tick();
  assert.deepEqual(calls, ["zip", "native-check", "drain-native_prompt", "install"]);
});

test("a native staging timeout cannot leave a delayed quit or a false Ready prompt", async (t) => {
  const { shell, native, calls, expire, prompts } = fixture(t, { restartNow: true });
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  expire();
  await tick();
  native.ready();
  await tick();
  assert.equal(shell.desktopUpdaterStatus.phase, "error");
  assert.equal(prompts.includes("Update ready"), false);
  assert.deepEqual(calls, ["zip", "native-check"]);
});

test("non-Mac installers keep their existing downloaded event", async (t) => {
  const { shell, calls } = fixture(t, { platform: "win32", restartNow: true });
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  await tick();
  assert.deepEqual(calls, ["zip", "drain-native_prompt", "install"]);
});

test("a native install that never quits fails closed and retries through the job check", async (t) => {
  const { shell, native, calls, expire, setJobs, quit } = fixture(t, { quit: false });
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  native.ready();
  await tick();
  const result = shell.triggerDesktopUpdaterInstall();
  await tick();
  assert.equal(calls.at(-1), "install");
  assert.equal(quit.desktopQuitApproved, true);
  expire();
  const status = await result;
  assert.equal(quit.desktopQuitApproved, false);
  assert.equal(status.lastInstallRequestAccepted, false);
  assert.equal(shell.isDesktopUpdaterReadyToInstall(), false);
  assert.match(status.lastError, /restart/);

  await shell.triggerDesktopUpdaterDownload();
  native.ready();
  await tick();
  setJobs(1);
  await shell.triggerDesktopUpdaterInstall();
  assert.equal(calls.at(-1), "drain-renderer");
  assert.equal(calls.filter((call) => call === "install").length, 1);
});

test("an old delayed native download cannot approve a different retry feed", async (t) => {
  const { shell, native, calls, expire } = fixture(t, { restartNow: true });
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  const oldFeed = native.feed;
  expire();
  await tick();
  await shell.triggerDesktopUpdaterDownload();
  native.ready(oldFeed === native.feed ? "http://127.0.0.1:0" : oldFeed);
  await tick();
  assert.equal(shell.isDesktopUpdaterReadyToInstall(), false);
  assert.deepEqual(calls, ["zip", "native-check", "zip", "native-check"]);
  native.ready();
  await tick();
  assert.deepEqual(calls.slice(4), ["drain-native_prompt", "install"]);
});

test("only an approved normal Mac quit arms a single reopen helper for the default profile", () => {
  const watch = main.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "watchForMacReopen");
  const code = ts.transpileModule(watch.getText(main), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  function quit({ packaged = true, customProfile = false, shutdown = false, ...overrides } = {}) {
    const calls = [];
    const app = Object.assign(new EventEmitter(), {
      isPackaged: packaged, commandLine: { hasSwitch: () => customProfile }, hide: () => calls.push("hide"),
    });
    const powerMonitor = new EventEmitter();
    vm.runInNewContext(code + "\nwatchForMacReopen()", {
      app, powerMonitor, path, process: { platform: "darwin", resourcesPath: "/app/Contents/Resources" },
      allowMultipleInstances: false, desktopUserDataDir: null, smokeParentWatchdogConfig: null,
      getStartUrl: () => "studio", DEFAULT_PROD_URL: "studio",
      desktopQuitApproved: true, pendingDesktopUpdateInstall: false,
      spawn(file) {
        calls.push(path.basename(file));
        return Object.assign(new EventEmitter(), { unref: () => calls.push("unref") });
      },
      ...overrides,
    });
    if (shutdown) powerMonitor.emit("shutdown");
    app.emit("will-quit");
    app.emit("will-quit");
    return calls;
  }
  assert.deepEqual(quit(), ["hide", "instafy-reopen", "unref"]);
  for (const skip of [
    { process: { platform: "linux" } }, { packaged: false }, { shutdown: true }, { customProfile: true },
    { desktopQuitApproved: false }, { pendingDesktopUpdateInstall: true },
    { allowMultipleInstances: true }, { desktopUserDataDir: "/custom" },
    { smokeParentWatchdogConfig: {} }, { getStartUrl: () => "other" },
  ]) assert.deepEqual(quit(skip), []);
});
