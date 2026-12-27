import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDesktopNotificationPresenter } from "../dist/desktopNotifications.js";

const origin = "https://studio.example.test";
const accountId = "11111111-1111-4111-8111-111111111111";
const eventId = "22222222-2222-4222-8222-222222222222";
const accountSlot = "33333333-3333-4333-8333-333333333333";
const url = `/studio?projectId=${accountId}&conversationControllerId=${eventId}`;
const payload = { accountId, accountSlot, eventId, url, title: "Private", body: "Private" };
const path = `${url}&notificationEventId=${eventId}&notificationAccountId=${accountId}`;

function setup() {
  const calls = [];
  const notifications = [];
  const state = { owner: true, focused: false, failed: false };
  class Native extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; notifications.push(this); }
    show() { this.emit(state.failed ? "failed" : "show"); }
    close() { this.emit("close"); }
  }
  const mainFrame = {
    url: origin + "/studio",
    send: (...args) => calls.push(args),
    executeJavaScript: async script => {
      if (script === "visible") return { userId: state.owner ? accountId : eventId };
      assert.ok(script.includes(JSON.stringify(accountId)));
      return state.owner;
    },
  };
  const sender = { mainFrame };
  const window = {
    webContents: sender, isFocused: () => state.focused, isDestroyed: () => false,
    loadURL: target => calls.push(["load", target]),
  };
  const present = createDesktopNotificationPresenter({
    native: Native, getWindows: () => [window], getStartUrl: () => origin + "/studio",
    focus: target => { assert.equal(target, window); calls.push(["focus"]); },
    openLegacyTarget: () => assert.fail("must use the originating window"), visibleSessionScript: "visible",
  });
  const click = async () => {
    notifications.at(-1).emit("click");
    await new Promise(resolve => setImmediate(resolve));
  };
  return { present, state, calls, notifications, click, event: { sender, senderFrame: mainFrame } };
}

test("a native click sends only a canonical path and login slot to the presenting window once", async () => {
  for (const slot of [accountSlot, "default"]) {
    const { present, event, notifications, calls, click } = setup();
    assert.equal(await present(event, { ...payload, accountSlot: slot }), true);
    assert.deepEqual(notifications[0].options, { title: "Instafy", body: "You have a new notification." });
    await click();
    await click();
    assert.deepEqual(calls, [["instafy:notificationClick", path, slot], ["focus"]]);
  }
});

test("rejects foreign frames, malformed slots, foreground windows and missing owners before showing", async () => {
  const { present, state, event, notifications } = setup();
  for (const slot of [null, 12, "default')", "", [], "wrong"]) {
    assert.equal(await present(event, { ...payload, accountSlot: slot }), false);
  }
  assert.equal(await present({ ...event, senderFrame: { ...event.senderFrame } }, payload), false);
  assert.equal(await present({ ...event, sender: { ...event.sender } }, payload), false);
  state.focused = true;
  assert.equal(await present(event, payload), false);
  state.focused = false;
  state.owner = false;
  assert.equal(await present(event, payload), false);
  assert.equal(notifications.length, 0);
});

test("failed native presentation never reports seen or activates", async () => {
  const { present, state, event, calls, click } = setup();
  state.failed = true;
  assert.equal(await present(event, payload), false);
  await click();
  assert.deepEqual(calls, []);
});

test("rechecks the current main frame and owner after logout or navigation", async () => {
  for (const revoke of ["sign-out", "origin"]) {
    const { present, event, state, click, calls } = setup();
    assert.equal(await present(event, payload), true);
    if (revoke === "sign-out") state.owner = false;
    else event.sender.mainFrame = { ...event.senderFrame, url: "https://other.invalid" };
    await click();
    assert.deepEqual(calls, []);
  }
});

test("legacy Studio still requires the visible session and preserves click metadata", async () => {
  const { present, event, state, click, calls } = setup();
  const legacy = { ...payload, accountSlot: undefined };
  assert.equal(await present(event, legacy), true);
  await click();
  assert.deepEqual(calls, [["load", origin + path], ["focus"]]);
  state.owner = false;
  assert.equal(await present(event, legacy), false);
});
