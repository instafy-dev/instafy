import assert from "node:assert/strict";
import test from "node:test";
import { followUpReads, planFollowUp } from "./follow-up.mjs";

const items = ["Log", "Map", "Note", "Bill", "Order", "Index"].map((title, i) => ({
  id: "D0" + (i + 1), title, text: "private body", url: "private link", origin: "private",
}));
const decision = (action, focus = ["D01"], targets = ["D04"]) =>
  JSON.stringify({ action, focus, targets });
const read = (...ids) => JSON.stringify({ read: ids });
const input = { items, opened: ["D01"], limit: 3, decision: decision("parallel") };

test("a gap can go to the lead, another reader or both using only known IDs", () => {
  for (const [action, readers] of [
    ["self", ["lead"]], ["delegate", ["helper"]], ["parallel", ["lead", "helper"]],
  ]) {
    const plan = planFollowUp({ ...input, decision: decision(action) });
    assert.deepEqual(plan.readers, readers);
    assert.deepEqual(plan.focus, ["D01"]);
    assert.deepEqual(plan.targets, ["D04"]);
    assert.deepEqual(plan.catalog, items.slice(1).map(({ id, title }) => ({
      id, title, source: null, date: null,
    })));
  }
});

test("stopping issues no requests and accepts no replies", () => {
  const stop = { ...input, decision: decision("stop", [], []) };
  assert.deepEqual(planFollowUp(stop).readers, []);
  assert.deepEqual(followUpReads({ ...stop, limit: 0 }, []), []);
  assert.throws(() => followUpReads(stop, [read()]));
  assert.throws(() => planFollowUp({ ...input, decision: decision("stop") }));
});

test("shared limits count unique reads and allow a shorter search", () => {
  assert.deepEqual(followUpReads(input, [read("D03", "D06"), read("D03", "D02")]),
    ["D03", "D02", "D06"]);
  assert.deepEqual(followUpReads(input, [read(), read("D05")]), ["D05"]);
  assert.deepEqual(followUpReads(input, [read("D02", "D05", "D06"), read("D04", "D03")]),
    ["D02", "D04", "D05"]);
  const solo = { ...input, decision: decision("self", ["D01"], []) };
  assert.deepEqual(followUpReads(solo, [read("D03")]), ["D03"]);
});

test("reject unseen anchors, opened targets, extra instructions and invalid limits", () => {
  for (const bad of [decision("self", ["D02"]), decision("self", [], []),
    decision("delegate", ["D01"], ["D01"]), decision("parallel", ["D01"], ["D99"]),
    decision("self", ["D01"], ["D05", "D05"]), decision("other"),
    '{"action":"self","focus":["D01"],"targets":[],"prompt":"extra"}',
    '{"action":"self","action":"stop","focus":[],"targets":[]}']) {
    assert.throws(() => planFollowUp({ ...input, decision: bad }));
  }
  for (const limit of [-1, 0, 0.5, 6, "1"]) assert.throws(() => planFollowUp({ ...input, limit }));
  for (const opened of [[], ["D01", "D01"], ["D99"]]) {
    assert.throws(() => planFollowUp({ ...input, opened }));
  }
});

test("one remaining slot still requires a valid reply from each reader", () => {
  const last = { ...input, limit: 1 };
  assert.deepEqual(followUpReads(last, [read("D03"), read("D02")]), ["D03"]);
  assert.deepEqual(followUpReads(last, [read(), read("D02")]), ["D02"]);
  assert.throws(() => followUpReads(last, [read("D03"), read("D99")]));
});

test("validate every response before using any part of the shared allowance", () => {
  for (const replies of [[read()], [read(), read(), read()], Array(2),
    [read("D01"), read()], [read("D02", "D02"), read()],
    [read("D02", "D03", "D04"), read("D99")],
    [read("D02", "D03", "D04", "D05"), read()]]) {
    assert.throws(() => followUpReads(input, replies));
  }
});
