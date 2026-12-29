import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { JSDOM } from "jsdom";

test("native update window shows activity before bytes arrive, transfer and preparation, then hides", async t => {
  const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
  assert.ok(JSON.parse(read("package.json")).build.files.includes("assets/desktop-update.html"));
  const { window } = new JSDOM(read("assets/desktop-update.html"));
  const { document } = window;
  t.after(() => window.close());
  const ipcRenderer = new EventEmitter();
  vm.runInNewContext(read("dist/desktopUpdatePreload.js"), {
    window, document, require(name) {
      assert.equal(name, "electron");
      return { ipcRenderer };
    },
  });
  await once(window, "DOMContentLoaded");
  const bar = document.querySelector("progress");
  assert.equal(bar.position, -1);
  assert.match(document.body.textContent, /Starting download/);
  ipcRenderer.emit("instafy:updateProgress", {}, { percent: 42, transferredBytes: 42e6, totalBytes: 100e6 });
  assert.equal(bar.value, 42);
  assert.equal(document.querySelector("output").textContent, "42%");
  assert.match(document.body.textContent, /42.0 of 100.0 MB/);
  ipcRenderer.emit("instafy:updateProgress", {}, { percent: 100 });
  assert.equal(bar.position, -1);
  assert.match(document.querySelector("h1").textContent, /Preparing update/);
  assert.equal(document.querySelector("output").textContent, "");
  const close = t.mock.method(window, "close", () => {});
  document.querySelector("button").click();
  assert.equal(close.mock.callCount(), 1);
  close.mock.restore();
});
