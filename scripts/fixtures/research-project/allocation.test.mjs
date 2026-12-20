import assert from "node:assert/strict";
import test from "node:test";
import { allocate } from "./allocation.mjs";

const available = Array.from({ length: 10 }, (_, n) => "D0" + n);
const lead = available.slice(0, 6);
const helper = ["D00", "D06", "D07", "D08", "D03", "D09"];
const input = { available, lead, helper, limit: 6 };

test("alternation skips repeats and counts actual losses against the lead", () => {
  assert.deepEqual(allocate(input), {
    selected: ["D00", "D06", "D01", "D07", "D02", "D08"],
    added: ["D06", "D07", "D08"],
    displaced: ["D03", "D04", "D05"],
  });
});

test("reserving four choices gives the helper two distinct slots", () => {
  assert.deepEqual(allocate({ ...input, reserve: 4 }), {
    selected: ["D00", "D01", "D02", "D03", "D06", "D07"],
    added: ["D06", "D07"],
    displaced: ["D04", "D05"],
  });
  assert.deepEqual(allocate({ ...input, reserve: 6 }).selected, lead);
  assert.deepEqual(allocate({ ...input, reserve: 0 }).selected, helper);
});

test("agreement cannot manufacture discoveries or increase the reading limit", () => {
  for (const reserve of [undefined, 0, 1, 4, 6]) {
    const result = allocate({ ...input, helper: lead.toReversed(), reserve });
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.displaced, []);
    assert.deepEqual(result.selected.toSorted(), lead);
  }
});

test("malformed rankings and allowances fail before opening records", () => {
  for (const patch of [
    { limit: 0 }, { limit: 6.5 }, { limit: 11 }, { reserve: null },
    { reserve: 7 }, { reserve: 1.5 }, { reserve: -1 }, { lead: [] },
    { lead: lead.with(0, "D99") }, { helper: helper.with(2, "D00") },
    { lead: [...lead, "D09"] }, { available: available.with(7, "D00") },
    { available: available.with(9, null) }, { available: undefined },
    { helper: Array(6) }, { helper: helper.with(0, ["D00"]) },
  ]) assert.throws(() => allocate({ ...input, ...patch }), /Invalid follow-up/);
});
