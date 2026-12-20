import test from "node:test";
import assert from "node:assert/strict";
import { catalogView, substitute } from "./catalog.mjs";

const fields = { title: "Gate receipts", source: "South desk", date: "2024-02-29" };
const first = { id: "D05", ...fields, text: "hidden", url: "hidden", origin: "hidden", key: "hidden" };
const second = { id: "D02", title: "Gate receipts", date: null };
const items = [first, second];

test("all views preserve ordered IDs without leaking unopened fields", () => {
  assert.deepEqual(catalogView(items, "titles"), [
    { id: "D05", title: fields.title }, { id: "D02", title: fields.title },
  ]);
  assert.deepEqual(catalogView(items, "sources"), [
    { id: "D05", source: fields.source, date: fields.date }, { id: "D02", source: null, date: null },
  ]);
  assert.deepEqual(catalogView(items, "both"), [
    { id: "D05", ...fields }, { id: "D02", title: second.title, source: null, date: null },
  ]);
});

test("reject ambiguous identifiers, invalid dates and nested data in visible fields", () => {
  for (const patch of [
    { id: "D05" }, { id: ["D01"] }, { date: "2025-02-29" }, { date: "Apr 1" },
    { date: "2024-01-01T00:00Z" }, { title: "" }, { source: { key: "hidden" } },
  ]) assert.throws(() => catalogView([first, { ...second, ...patch }], "both"));
  for (const input of [[], Array(2), [null], Array(101).fill(first)]) {
    assert.throws(() => catalogView(input, "titles"));
  }
  assert.throws(() => catalogView(items, "body"));
});

const check = {
  available: ["D03", "D01", "D04", "D02"],
  selected: ["D02", "D04", "D01"], remove: "D04", insert: "D03",
};

test("a replacement preserves the allowance in catalog order", () => {
  assert.deepEqual(substitute(check), ["D03", "D01", "D02"]);
  assert.deepEqual(check.selected, ["D02", "D04", "D01"]);
});

test("closed set and distinct membership are required on both sides", () => {
  for (const patch of [
    { selected: [] }, { selected: ["D04", "D04"] }, { selected: ["D04", "X99"] },
    { remove: "D03" }, { insert: "D02" }, { insert: "D04" }, { insert: "D99" },
    { available: [...check.available, "D02"] }, { available: Array(4) },
  ]) assert.throws(() => substitute({ ...check, ...patch }));
});
