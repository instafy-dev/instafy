import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  focusMainWindow,
  getStudioWindow,
  getStudioWindows,
  loadStudioDocument,
  registerStudioWindow,
  sendStudioLink,
} from "../dist/desktopWindows.js";
function window(focused = false) {
  return Object.assign(new EventEmitter(), {
    focused,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    isFocused() {
      return this.focused;
    },
  });
}
test("only explicitly registered Studio windows receive shell actions, even if another window is focused", () => {
  const hiddenPage = window(true),
    first = window(),
    second = window(true);
  assert.equal(getStudioWindow(), null);
  registerStudioWindow(first);
  registerStudioWindow(second);
  assert.equal(getStudioWindow(), second);
  assert.equal(getStudioWindows().includes(hiddenPage), false);
  second.destroyed = true;
  assert.equal(getStudioWindow(), first);
  first.emit("closed");
  second.emit("closed");
  assert.equal(getStudioWindow(), null);
});

test("reopening Studio after closing its last window creates one window and restores it on the next launch", () => {
  const calls = [];
  const studio = Object.assign(window(), {
    isMinimized: () => true,
    restore: () => calls.push("restore"),
    focus: () => calls.push("focus"),
  });
  const open = () => {
    calls.push("open");
    registerStudioWindow(studio);
  };
  focusMainWindow(getStudioWindow(), open);
  focusMainWindow(getStudioWindow(), open);
  assert.deepEqual(calls, ["open", "restore", "focus"]);
  studio.emit("closed");
  focusMainWindow(getStudioWindow());
  assert.equal(getStudioWindow(), null);
});

test("only warm Studio frames receive relative Studio links", () => {
  const origin = "https://studio.example.test";
  const events = [];
  const mainFrame = { url: origin + "/studio?panel=home", send: (...args) => events.push(args) };
  const studio = { webContents: { isLoadingMainFrame: () => false, mainFrame } };
  const target = origin + "/studio?projectId=123&panel=files";
  assert.equal(sendStudioLink(studio, target, origin), true);
  for (const other of [origin + "/login", origin + "/invite", "https://example.test/studio", target + "#fragment"]) {
    assert.equal(sendStudioLink(studio, other, origin), false);
  }
  for (const frame of ["about:blank", "https://example.test/studio", origin + "/login"]) {
    mainFrame.url = frame;
    assert.equal(sendStudioLink(studio, target, origin), false);
  }
  mainFrame.url = origin + "/studio";
  studio.webContents.isLoadingMainFrame = () => true;
  assert.equal(sendStudioLink(studio, target, origin), false);
  assert.deepEqual(events, [["instafy:studioLink", "/studio?projectId=123&panel=files"]]);
});

test("a failed launch can retry the same destination without retrying a cancelled navigation", async () => {
  const requests = [];
  const studio = {
    isDestroyed: () => false,
    // At did-fail-load, Chromium may still be loading its error document.
    webContents: { getURL: () => "", isLoadingMainFrame: () => true },
    loadURL: async url => {
      requests.push(url);
      if (requests.length === 1) throw new Error("offline");
      if (requests.length === 3) throw Object.assign(new Error("cancelled"), { code: "ERR_ABORTED" });
    },
  };
  let prompts = 0;
  const askRetry = async () => { prompts++; return true; };
  await loadStudioDocument(studio, "first", askRetry);
  await loadStudioDocument(studio, "cancelled", askRetry);
  assert.deepEqual(requests, ["first", "first", "cancelled"]);
  assert.equal(prompts, 1);
});

test("a stale retry cannot overwrite a newer deep link", async () => {
  const requests = [];
  const studio = {
    isDestroyed: () => false,
    webContents: { getURL: () => "", isLoadingMainFrame: () => false },
    loadURL: async url => {
      requests.push(url);
      if (url === "first" && requests.length === 1) throw new Error("offline");
    },
  };
  await loadStudioDocument(studio, "first", async () => {
    await loadStudioDocument(studio, "second", async () => false);
    return true;
  });
  assert.deepEqual(requests, ["first", "second"]);
});
