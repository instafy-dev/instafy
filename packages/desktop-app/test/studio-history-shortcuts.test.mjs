import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";

const preload = readFileSync(new URL("../dist/preload.js", import.meta.url), "utf8");

function studio(t, platform = "darwin", isMainFrame = true) {
  const { window } = new JSDOM('<input><div contenteditable><span>D</span></div>', { url: "https://studio.example/studio" });
  t.after(() => window.close());
  const { document, location, Element } = window;
  const entries = [0, 1, 2].map(index => ({ index, sameDocument: true, url: location.href + "?visit=" + index }));
  const moves = [];
  let keydown;
  vm.runInNewContext(preload, {
    module: { exports: {} }, process: { platform, isMainFrame }, document, location, Element, URL,
    require: () => ({ contextBridge: { exposeInMainWorld() {} }, ipcRenderer: { on() {} } }),
    window: {
      addEventListener(name, fn) { if (name === "keydown") keydown = fn; },
      navigation: { currentEntry: entries[1], entries: () => entries },
      history: { go: delta => moves.push(delta) },
    },
  });
  const press = (key, extra, target = document.body) => {
    let prevented = false;
    keydown?.({ key, isTrusted: true, metaKey: platform === "darwin", altKey: platform !== "darwin",
      composedPath: () => [target], preventDefault() { prevented = true; }, ...extra });
    return prevented;
  };
  return { press, document, entries, moves, window };
}

test("Studio maps only the platform history keys in the main frame", t => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const { moves, press } = studio(t, platform);
    const mac = platform === "darwin";
    assert.equal(press(mac ? "[" : "ArrowLeft"), true);
    assert.equal(press(mac ? "]" : "ArrowRight"), true);
    assert.equal(press(mac ? "ArrowLeft" : "["), false);
    assert.equal(press("[", { altKey: false, metaKey: false }), false);
    assert.deepEqual(moves, [-1, 1]);
  }
  assert.equal(studio(t, "darwin", false).press("["), false);
});

test("Studio leaves editing, dialogs and handled keys alone", t => {
  const { document, press, moves } = studio(t);
  for (const selector of ["span", "input"]) assert.equal(press("[", {}, document.querySelector(selector)), false);
  for (const options of [{ isTrusted: false }, { isComposing: true }, { defaultPrevented: true },
    { repeat: true }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }]) assert.equal(press("[", options), false);
  document.body.innerHTML = '<div aria-modal="true"></div>';
  assert.equal(press("]"), false);
  assert.deepEqual(moves, []);
});

test("shortcuts never leave the Studio document or enter an earlier login", t => {
  const { press, moves, entries, window } = studio(t);
  entries[0].sameDocument = false;
  assert.equal(press("["), false);
  entries[2].url = "https://studio.example/login";
  assert.equal(press("]"), false);
  entries.pop();
  assert.equal(press("]"), false);
  window.history.replaceState(null, "", "/login");
  entries[0].sameDocument = true;
  assert.equal(press("["), false);
  assert.deepEqual(moves, []);
});
