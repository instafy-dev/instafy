import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MacComputerUse } from "../dist/macComputerUse.js";
import { PersonalBrowserControlServer } from "../dist/personalBrowserControlServer.js";

function fixture(t, choose = () => 1, { onBind, onInfo } = {}) {
  const owner = Object.assign(new EventEmitter(), { isVisible: () => true, isDestroyed: () => false });
  const calls = [], prompts = [];
  const target = { app: "TextEdit", window: "Example.txt" };
  const helper = {
    close() {},
    async request(request) {
      calls.push(request);
      switch (request.op) {
        case "list": return { ok: true, apps: [{ name: target.app, pid: 42 }] };
        case "bind":
          onBind?.();
          return { ok: true, ...target };
        case "snapshot": return { ok: true, ...target, elements: [
          { index: 1, role: "AXTextArea", actions: ["set_value"], value: "Initial note" },
          { index: 2, role: "AXTextField", actions: ["set_value"], label: "Password" },
        ] };
        case "act": return { ok: true };
        default: throw Error("Unexpected native request.");
      }
    },
  };
  const mac = new MacComputerUse(() => {}, () => helper, async (_, options) => {
    prompts.push(options);
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    return { response: options.type === "info" ? await onInfo?.(options) ?? 0 : await choose(options, prompts.length) };
  });
  t.after(() => mac.stop());
  const snapshot = () => mac.perform("mac_snapshot", {});
  const act = (snapshotId, overrides = {}) => mac.perform("mac_act", {
    snapshotId, index: 1, action: "set_value", text: "Updated note", ...overrides,
  });
  return { mac, target, owner, prompts, calls, snapshot, act, start: () => mac.start(owner) };
}

function assertTimeoutNotice(prompts, message) {
  const notices = prompts.filter((prompt) => prompt.type === "info");
  assert.deepEqual(notices.map((notice) => notice.message), [message]);
  const [notice] = notices;
  assert.deepEqual(notice.buttons, ["OK"]);
  assert.equal(notice.defaultId, 0);
  assert.equal(notice.cancelId, 0);
  assert.ok(notice.signal instanceof AbortSignal);
  assert.match(notice.detail, /Use a Mac App/);
}

test("Mac control needs explicit native approval of the chosen window and every action", async (t) => {
  const denied = fixture(t, (_, step) => step === 1 ? 1 : 0);
  await denied.start();
  assert.equal(denied.mac.state, "off");
  assert.equal(denied.prompts.length, 2);
  assert.match(denied.prompts[1].message, /TextEdit window with your agents/);
  assert.match(denied.prompts[1].detail, /any agent you send a task to in this device’s browser/);
  assert.match(denied.prompts[1].detail, /Example\.txt.*5 minutes.*approve each action/s);
  await assert.rejects(denied.snapshot(), { code: "mac_session_ended" });
  const { mac, start, snapshot, act, calls, prompts } = fixture(t, (_, step) => step === 3 ? 0 : 1);
  await start();
  assert.equal(mac.state, "active");
  const { snapshotId, elements } = await snapshot();
  assert.deepEqual(elements.map((e) => e.index), [1]);
  await assert.rejects(act(snapshotId), { code: "mac_denied" });
  assert.equal(mac.state, "off");
  assert.equal(prompts.length, 3);
  assert.match(prompts.at(-1).detail, /Initial note.*Updated note/s);
  assert.deepEqual(calls.map((entry) => entry.op), ["list", "bind", "snapshot"]);
});

test("Mac actions are bound to one snapshot and the advertised control", async (t) => {
  const { start, snapshot, act, calls, prompts } = fixture(t);
  await start();
  const old = await snapshot();
  await snapshot();
  await assert.rejects(act(old.snapshotId), { code: "mac_stale_snapshot" });
  for (const change of [{ index: 2 }, { index: 1.5 }, { action: "press" }, { text: "password" }, { text: "a".repeat(513) }]) {
    await assert.rejects(act((await snapshot()).snapshotId, change));
  }
  assert.equal(prompts.length, 2);
  const { snapshotId } = await snapshot();
  await act(snapshotId);
  await assert.rejects(act(snapshotId), { code: "mac_stale_snapshot" });
  assert.deepEqual(calls.filter((entry) => entry.op === "act"), [
    { op: "act", index: 1, action: "set_value", text: "Updated note" },
  ]);
});

test("Stop cancels only the pending native sheet and a late approval cannot act on a new session", async (t) => {
  let allow;
  const { mac, start, prompts, snapshot, act, calls } = fixture(t, (_, step) =>
    step === 3 ? new Promise((resolve) => { allow = resolve; }) : 1);
  await start();
  const action = act((await snapshot()).snapshotId);
  await assert.rejects(snapshot(), { code: "mac_busy" });
  mac.stop();
  assert.deepEqual(prompts.map((prompt) => prompt.signal.aborted), [false, false, true]);
  await start();
  allow(1);
  await assert.rejects(action, { code: "mac_session_ended" });
  assert.equal(mac.state, "active");
  assert.ok(!calls.some((entry) => entry.op === "act"));
});

test("A window change, hiding Studio or the five-minute deadline ends the grant", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { mac, target, start, snapshot, owner, prompts } = fixture(t);
  await start();
  target.window = "Other.txt";
  await assert.rejects(snapshot(), { code: "mac_session_ended" });
  assert.equal(mac.identity, undefined);
  await start();
  owner.emit("hide");
  assert.equal(mac.state, "off");
  await start();
  t.mock.timers.tick(299_999);
  assert.ok(mac.identity);
  assert.equal(prompts.length, 6);
  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(mac.state, "off");
  assertTimeoutNotice(prompts, "Mac window access ended");
  assert.equal(owner.listenerCount("minimize"), 0);
});

test("Window review gets a full minute after a slow choice and bind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { mac, start, prompts } = fixture(t, (_, step) => {
    t.mock.timers.tick(step === 1 ? 59_000 : 59_999);
    return 1;
  }, { onBind: () => t.mock.timers.tick(2_000) });
  await start();
  assert.ok(mac.identity);
  assert.equal(prompts.length, 2);
});

test("Cancelling app selection leaves no bind or timeout notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { mac, start, calls, prompts } = fixture(t, () => 0);
  await start();
  t.mock.timers.tick(60_000);
  await nextTurn();
  assert.equal(mac.state, "off");
  assert.deepEqual(calls, [{ op: "list" }]);
  assert.equal(prompts.length, 1);
});

for (const [step, message] of [[1, "App selection timed out"], [2, "Window approval timed out"]]) {
  test(message + " after one minute, ignores late consent and allows a fresh start", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let reply;
    const { mac, start, prompts, calls } = fixture(t, (_, index) =>
      index === step ? new Promise((resolve) => { reply = resolve; }) : 1);
    const pending = start();
    await nextTurn();
    t.mock.timers.tick(59_999);
    assert.equal(mac.state, "choosing");
    const sheet = prompts[step - 1];
    assert.equal(sheet.signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(sheet.signal.aborted, true);
    assert.equal(mac.state, "off");
    reply(1);
    await pending;
    await nextTurn();
    await assertNoGrant(mac);
    assert.deepEqual(calls.map(({ op }) => op), step === 1 ? ["list"] : ["list", "bind"]);
    assertTimeoutNotice(prompts, message);
    await start();
    assert.ok(mac.identity);
  });
}

for (const [elapsed, remaining, message] of [
  [0, 30_000, "Action approval timed out"],
  [295_000, 5_000, "Mac window access ended"],
]) {
  test("An unanswered action stops after " + remaining / 1000 + " seconds with one notice", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let allow;
    const { mac, start, prompts, snapshot, act, calls } = fixture(t, (_, step) =>
      step === 3 ? new Promise((resolve) => { allow = resolve; }) : 1);
    await start();
    t.mock.timers.tick(elapsed);
    const pending = act((await snapshot()).snapshotId);
    t.mock.timers.tick(remaining - 1);
    assert.ok(mac.identity);
    assert.equal(prompts[2].signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(prompts[2].signal.aborted, true);
    assert.equal(mac.state, "off");
    allow(1);
    await assert.rejects(pending, { code: "mac_session_ended" });
    t.mock.timers.tick(30_000);
    await nextTurn();
    assertTimeoutNotice(prompts, message);
    assert.match(prompts.at(-1).detail, /did not run the action|pending action was not run/i);
    assert.ok(!calls.some(({ op }) => op === "act"));
    await start();
    assert.ok(mac.identity);
  });
}

test("A queued approval cannot beat a delayed timer or keep a retry waiting on the notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { mac, start, snapshot, act, calls, prompts } = fixture(t, (_, step) => {
    // Advance the clock without delivering timer callbacks.
    if (step === 3) t.mock.timers.setTime(Date.now() + 30_000);
    return 1;
  }, {
    onInfo: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(0))),
  });
  await start();
  await assert.rejects(act((await snapshot()).snapshotId), { code: "mac_session_ended" });
  assertTimeoutNotice(prompts, "Action approval timed out");
  assert.ok(!calls.some(({ op }) => op === "act"));
  const notice = prompts.at(-1);
  assert.equal(notice.signal.aborted, false);
  await start();
  assert.equal(notice.signal.aborted, true);
  assert.ok(mac.identity);
});

const missingAccess = { ok: false, code: "accessibility_required" };
const allowedWindow = { ok: true, app: "TextEdit", window: "Example.txt" };

function accessFixture(t, setup, {
  binds = [missingAccess, allowedWindow], trust = [], tests = [], approve = () => 1,
} = {}) {
  const owner = Object.assign(new EventEmitter(), { isVisible: () => true, isDestroyed: () => false });
  const calls = [], prompts = [], closed = [];
  let launches = 0;
  const mac = new MacComputerUse(() => {}, (onExit) => {
    const id = ++launches;
    return {
      close() {
        closed.push(id);
        onExit();
      },
      async request({ op, pid }) {
        assert.ok(!closed.includes(id), "Cannot reuse a closed helper");
        calls.push([id, op]);
        switch (op) {
          case "list": return { ok: true, apps: [{ name: "Preview", pid: 7 }, { name: "TextEdit", pid: 42 }] };
          case "bind":
            assert.equal(pid, 42);
            assert.ok(binds.length, "Unexpected bind");
            return binds.shift();
          case "accessibility": return { ok: true, trusted: trust.shift() ?? true };
          case "test": return tests.shift() ?? { ok: true };
          default: throw Error("Unexpected native request: " + op);
        }
      },
    };
  }, async (_, options) => {
    prompts.push(options);
    if (options.type === "info") return { response: 0 };
    return { response: prompts.length === 1 ? 2 : await approve(options) };
  }, setup);
  t.after(() => mac.stop());
  return { mac, owner, calls, prompts, closed, start: () => mac.start(owner) };
}

async function assertNoGrant(mac) {
  assert.equal(mac.identity, undefined);
  await assert.rejects(mac.perform("mac_snapshot", {}), { code: "mac_session_ended" });
  await assert.rejects(mac.perform("mac_act", {}), { code: "mac_session_ended" });
}

test("Accessibility setup retries on a fresh helper and leaves time for separate window consent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let approve;
  const { mac, owner, calls, prompts, closed, start } = accessFixture(t, async (parent, signal, check) => {
    assert.equal(parent, owner);
    assert.deepEqual(calls, [[1, "list"], [1, "bind"]]);
    assert.equal(await check(false), "missing");
    t.mock.timers.tick(290_000);
    assert.equal(signal.aborted, false);
    await assertNoGrant(mac);
    assert.equal(await check(true), "failed");
    assert.equal(await check(true), "missing");
    assert.equal(await check(true), "ready");
    return true;
  }, {
    trust: [false, true, true, true],
    tests: [{ ok: false, code: "test_failed" }, missingAccess, { ok: true }],
    approve: () => new Promise((resolve) => { approve = resolve; }),
  });
  const pending = start();
  await nextTurn();
  assert.deepEqual(closed, [1, 2, 3]);
  assert.deepEqual(calls, [
    [1, "list"], [1, "bind"], [1, "accessibility"],
    [2, "accessibility"], [2, "test"], [3, "accessibility"], [3, "test"],
    [4, "accessibility"], [4, "test"], [4, "bind"],
  ]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].detail, /Example\.txt/);
  t.mock.timers.tick(59_000);
  assert.equal(mac.state, "choosing");
  await assertNoGrant(mac);
  approve(1);
  await pending;
  assert.ok(mac.identity);
  assert.equal(mac.state, "active");
});

test("Cancelling Accessibility setup ends the session without retrying the bind", async (t) => {
  const { mac, calls, prompts, start } = accessFixture(t, async () => false);
  await start();
  assert.equal(mac.state, "off");
  await assertNoGrant(mac);
  assert.deepEqual(calls, [[1, "list"], [1, "bind"]]);
  assert.equal(prompts.length, 1);
});

test("Access revoked before rebinding reopens setup, and denying the window still ends the session", async (t) => {
  let attempts = 0;
  const { mac, prompts, start } = accessFixture(t, async (_, signal, check) => {
    attempts++;
    await assertNoGrant(mac);
    return await check(true) === "ready";
  }, { binds: [missingAccess, missingAccess, allowedWindow], approve: () => 0 });
  await start();
  assert.equal(attempts, 2);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].detail, /Example\.txt/);
  assert.equal(mac.state, "off");
  await assertNoGrant(mac);
});

test("A different app at the selected PID after setup cannot be shared", async (t) => {
  const { mac, prompts, start } = accessFixture(t, async (_, signal, check) => await check(true) === "ready", {
    binds: [missingAccess, { ...allowedWindow, app: "Preview" }],
  });
  await start();
  assert.deepEqual(prompts[1].buttons, ["OK"]);
  assert.equal(mac.state, "off");
  await assertNoGrant(mac);
});

for (const reason of ["Stop", "Five-minute timeout"]) {
  test(reason + " aborts Accessibility setup and ignores late success", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let finish, signal, check;
    const { mac, calls, prompts, start } = accessFixture(t, (_, abortSignal, checkAccess) => {
      signal = abortSignal;
      check = checkAccess;
      return new Promise((resolve) => { finish = resolve; });
    });
    const pending = start();
    await nextTurn();
    t.mock.timers.tick(299_999);
    assert.equal(signal.aborted, false);
    if (reason === "Stop") mac.stop();
    else t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    await assert.rejects(check(true), { code: "mac_session_ended" });
    finish(true);
    await pending;
    await nextTurn();
    assert.equal(mac.state, "off");
    await assertNoGrant(mac);
    assert.deepEqual(calls, [[1, "list"], [1, "bind"]]);
    if (reason === "Stop") assert.equal(prompts.length, 1);
    else assertTimeoutNotice(prompts, "Accessibility setup timed out");
  });
}

test("Only the current Mac grant can receive native MCP results, and page tools are excluded", async (t) => {
  let grant, complete;
  const server = new PersonalBrowserControlServer({
    macSession: () => grant,
    handle: () => new Promise((resolve) => { complete = resolve; }),
  });
  t.after(() => server.stop());
  const { controlUrl, token, projectId } = await server.bindProject("test");
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-Instafy-Project-Id": projectId };
  const call = async (name, args = {}) => (await fetch(controlUrl + "/mcp", {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  })).json();
  assert.ok((await call("mac_snapshot")).error);
  grant = {};
  assert.equal((await fetch(controlUrl + "/v1/snapshot", { headers })).status, 403);
  assert.ok((await call("snapshot")).error);
  assert.equal((await call("mac_snapshot", { pid: 123 })).result.isError, true);
  const pending = call("mac_snapshot");
  for (let i = 0; !complete && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(complete, "The native operation did not start.");
  grant = {};
  complete({ window: "Hidden document" });
  const reply = await pending;
  assert.equal(reply.result.isError, true);
  assert.ok(!JSON.stringify(reply).includes("Hidden document"));
});

test("A cancelled Mac call dismisses its pending approval without acting", async (t) => {
  const request = new AbortController();
  let onStop;
  const stopped = new Promise((resolve) => { onStop = resolve; });
  const { mac, owner, start, snapshot, calls } = fixture(t, (options, step) => {
    if (step < 3) return 1;
    request.abort();
    return new Promise((resolve) => options.signal.addEventListener("abort", () => resolve(0)));
  });
  const server = new PersonalBrowserControlServer({
    macSession: () => mac.identity,
    stopMacSession: () => { mac.stop(); onStop(); },
    handle: (name, args) => mac.perform(name, args),
  });
  t.after(() => server.stop());
  const { controlUrl, token, projectId } = await server.bindProject("test");
  await start();
  const { snapshotId } = await snapshot();
  const args = { snapshotId, index: 1, action: "set_value", text: "Cancelled edit" };
  await assert.rejects(fetch(controlUrl + "/mcp", {
    method: "POST", signal: request.signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-Instafy-Project-Id": projectId },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mac_act", arguments: args } }),
  }), { name: "AbortError" });
  const timer = setTimeout(onStop, 2000);
  await stopped;
  clearTimeout(timer);
  assert.equal(mac.state, "off");
  assert.ok(!calls.some((entry) => entry.op === "act"));
  assert.equal(owner.listenerCount("hide"), 0);
});

test("MCP cancellation revokes only the matching Mac call while its HTTP request stays open", async (t) => {
  let opened;
  const approval = new Promise((resolve) => { opened = resolve; });
  const { mac, start, calls } = fixture(t, (options, step) => {
    if (step !== 3) return 1;
    opened(options.signal);
    // Even if a queued approval wins the race with dismissal, it must not act.
    return new Promise((resolve) => options.signal.addEventListener("abort", () => resolve(1)));
  });
  const server = new PersonalBrowserControlServer({
    macSession: () => mac.identity,
    stopMacSession: () => mac.stop(),
    handle: (name, args) => mac.perform(name, args),
  });
  t.after(() => server.stop());
  const { controlUrl, token, projectId } = await server.bindProject("test");
  const post = (request) => fetch(controlUrl + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-Instafy-Project-Id": projectId },
    body: JSON.stringify({ jsonrpc: "2.0", ...request }),
  });
  const cancel = async (requestId) => {
    const response = await post({ method: "notifications/cancelled", params: { requestId } });
    assert.equal(response.status, 202);
  };
  await start();
  const snapshot = await (await post({ id: 1, method: "tools/call", params: { name: "mac_snapshot" } })).json();
  await cancel(1); // The completed snapshot no longer holds a cancellation slot.
  assert.equal(mac.state, "active");
  const pending = post({
    id: "2", method: "tools/call", params: {
      name: "mac_act",
      arguments: { snapshotId: snapshot.result.structuredContent.snapshotId, index: 1, action: "set_value", text: "Test" },
    },
  });
  const signal = await Promise.race([approval, pending.then(() => assert.fail("Approval did not open."))]);
  await cancel(2); // Numeric and string request IDs are distinct.
  assert.equal(signal.aborted, false);
  await cancel("2");
  assert.equal(signal.aborted, true);
  const { result } = await (await pending).json();
  assert.equal(result.isError, true);
  assert.equal(mac.state, "off");
  assert.ok(!calls.some(({ op }) => op === "act"));
  await start();
  await cancel("2");
  assert.equal(mac.state, "active");
});
