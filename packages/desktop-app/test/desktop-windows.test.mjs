import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  focusMainWindow,
  getStudioWindow,
  getStudioWindows,
  registerStudioWindow,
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
