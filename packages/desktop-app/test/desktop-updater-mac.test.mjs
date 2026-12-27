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
const coordinator = main.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "coordinateDesktopQuit");
const quitCode = ts.transpileModule(coordinator.getText(main), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

// Use the pinned MacUpdater's own event wiring and quitAndInstall. Only the ZIP
// transfer, Electron native side, runtime, and dialogs are stand-ins.
function fixture(t, { platform = "darwin", restartNow = false, quit: quits = true } = {}) {
  const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "1.0.0" });
  const calls = [];
  const prompts = [];
  const native = Object.assign(new EventEmitter(), {
    setFeedURL: ({ url }) => { native.feed = url; },
    getFeedURL: () => native.feed,
    ready: (feed = native.feed) => native.emit("update-downloaded", {}, "", "", new Date(), feed + "/bundle.zip"),
    checkForUpdates: () => calls.push("native-check"),
    quitAndInstall: () => {
      calls.push("install");
      if (quits) app.emit("will-quit");
    },
  });
  const electron = {
    app, autoUpdater: native,
    dialog: { async showMessageBox(...args) {
      prompts.push(args.at(-1).title);
      return { response: restartNow ? 0 : 1 };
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
    setInterval: () => ({ unref() {} }),
    setTimeout: (callback) => { timeout = callback; return { unref() {} }; },
    clearTimeout: () => { timeout = undefined; },
  });
  const quit = {
    app, process: { platform }, desktopRuntime: null,
    pendingDesktopUpdateInstall: true, desktopQuitApproved: false,
    serializeDesktopRuntimeMutation: (operation) => operation(),
    refreshDesktopRuntimeControllerAccess: async () => {},
    fenceDesktopRuntimeForDrain: async (runtime) => runtime.jobs,
    confirmDesktopRuntimeQuit: async (jobs) => jobs ? "cancel" : "drain",
    resumeDesktopRuntimeAfterCanceledQuit: async () => {},
    stopDesktopServicesForQuit: async () => {},
    showDesktopQuitMessageBox: electron.dialog.showMessageBox,
    performDesktopUpdaterInstallAfterQuitApproved: shell.performDesktopUpdaterInstallAfterQuitApproved,
  };
  vm.runInNewContext(quitCode, quit);
  shell.startDesktopUpdater({ requestInstall: ({ source }) => {
    calls.push("drain-" + source);
    return quit.coordinateDesktopQuit(true);
  } });
  return {
    shell, calls, prompts, native, wrapper, quit,
    setJobs: (jobs) => { quit.desktopRuntime = { jobs }; },
    expire: () => timeout(),
  };
}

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
