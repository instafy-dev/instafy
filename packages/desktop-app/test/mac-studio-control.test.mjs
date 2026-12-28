import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { MacComputerUse } from "../dist/macComputerUse.js";

// Drive both ends of the native grant without starting Electron or macOS AX.
// The separate Electron smoke exercises the real isolated preload and DOM.
function fixture(t, url = "https://studio.example/studio") {
  const handlers = new Map();
  const ipc = Object.assign(new EventEmitter(), {
    handle: (name, handler) => handlers.set(name, handler),
    removeHandler: (name) => handlers.delete(name),
  });
  const commands = [];
  const mainFrame = { isDestroyed: () => false, detached: false };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame, ipc, isDestroyed: () => false, getURL: () => url,
    send(channel, id, previous, key) {
      assert.equal(channel, "instafy:mac-studio-controls");
      commands.push({ id, previous, key, claim: handlers.get(id + ":claim") });
    },
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isVisible: () => true,
  });
  const prompts = [];
  const mac = new MacComputerUse(() => {}, (onExit) => ({
    close: onExit,
    request: async command => {
      assert.equal(command.op, "list");
      return { ok: true, apps: [{ name: "TextEdit", pid: 31 }] };
    },
  }), async (_, options) => {
    prompts.push(options);
    if (prompts.length > 1) return { response: 1 };
    return { response: Math.max(0, options.buttons.indexOf("Instafy")) };
  }, undefined, () => "https://studio.example");
  t.after(() => mac.stop());
  const event = { sender: contents, senderFrame: mainFrame };
  const snapshot = (keys = [0]) => {
    const pending = mac.perform("mac_snapshot", {});
    const { id } = commands.at(-1);
    ipc.emit(id, { ...event, senderFrame: {} }, [4]); // An unrelated frame.
    ipc.emit(id, event, keys);
    return pending;
  };
  return { mac, owner, contents, prompts, snapshot, event, commands, handlers };
}

test("Studio is offered only for the configured Studio origin and route", async (t) => {
  for (const url of ["https://other.example/studio", "https://studio.example/login", "about:blank", "invalid"]) {
    const { mac, owner, prompts } = fixture(t, url);
    await mac.start(owner);
    assert.deepEqual(prompts[0].buttons, ["Cancel", "TextEdit"]);
    assert.equal(mac.state, "off");
  }
});

test("Studio returns only known button labels and requires a one-use claim from the original frame", async (t) => {
  const { mac, owner, prompts, snapshot, event, commands, contents, handlers } = fixture(t);
  await mac.start(owner);
  assert.deepEqual(prompts[0].buttons, ["Cancel", "TextEdit", "Instafy"]);
  assert.match(prompts[1].detail, /excludes chat text/);
  const first = await snapshot();
  assert.deepEqual(first.elements, [{ index: 1, role: "AXButton", label: "Collapse sidebar", actions: ["press"] }]);
  await assert.rejects(mac.perform("mac_act", { snapshotId: first.snapshotId, index: 1, action: "set_value", text: "Draft" }),
    { code: "mac_invalid_action" });
  assert.equal(prompts.length, 2);
  const { snapshotId } = await snapshot();
  const action = mac.perform("mac_act", { snapshotId, index: 1, action: "press" });
  await new Promise(resolve => setImmediate(resolve));
  const { id, previous, key, claim } = commands.at(-1);
  assert.equal(previous, commands.at(-2).id);
  assert.equal(key, 0);
  assert.equal(claim({ ...event, senderFrame: {} }), false);
  assert.ok(claim(event) > Date.now());
  assert.equal(claim(event), false);
  contents.ipc.emit(id, event, true);
  assert.deepEqual(await action, { applied: true });
  assert.equal(handlers.size, 0);
  await assert.rejects(snapshot(["Send message"]), { code: "mac_session_ended" });
  assert.equal(mac.state, "off");
});

test("a stopped Studio request cannot claim an approval after the renderer resumes", async (t) => {
  const { mac, owner, snapshot, commands, event, handlers, contents } = fixture(t);
  await mac.start(owner);
  const { snapshotId } = await snapshot();
  const action = mac.perform("mac_act", { snapshotId, index: 1, action: "press" });
  await new Promise(resolve => setImmediate(resolve));
  const { id, claim } = commands.at(-1);
  mac.stop();
  assert.equal(claim(event), false);
  assert.equal(handlers.size, 0);
  assert.equal(contents.ipc.listenerCount(id), 0);
  assert.equal(contents.listenerCount("did-start-navigation"), 0);
  await assert.rejects(action, { code: "mac_session_ended" });
});

test("a Studio press cannot outlive the five-minute grant or its pending request", async (t) => {
  const started = Date.now();
  let now = started;
  t.mock.method(Date, "now", () => now);
  for (const [offset, elapsed, deadline] of [[0, 2850, 3000], [299900, 0, 300000]]) {
    const { mac, owner, snapshot, commands, event } = fixture(t);
    now = started;
    await mac.start(owner);
    now = started + offset;
    const { snapshotId } = await snapshot();
    const action = mac.perform("mac_act", { snapshotId, index: 1, action: "press" });
    await new Promise(resolve => setImmediate(resolve));
    const { claim } = commands.at(-1);
    now += elapsed;
    assert.equal(claim(event), started + deadline);
    mac.stop();
    await assert.rejects(action, { code: "mac_session_ended" });
  }
});
