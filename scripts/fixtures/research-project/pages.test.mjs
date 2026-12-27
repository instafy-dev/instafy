import assert from "node:assert/strict";
import test from "node:test";
import { searchPages, traceSelection } from "./pages.mjs";

const items = Array.from({ length: 8 }, (_, i) => ({
  id: "D0" + (8 - i), title: "Record " + i, text: "unopened", origin: "private", answer: "B",
}));
const setup = { items, count: 2, budget: 4 };
const sample = {
  ...setup, reads: [["D05", "D06"], ["D01", "D03"]],
  selected: ["D03", "D06"], limit: 3, required: ["D01", "D08", "D06"],
};

test("page count changes neither the ordered index nor the combined allowance", () => {
  for (const count of [1, 2, 4]) {
    const pages = searchPages({ ...setup, count });
    assert.equal(pages.length, count);
    assert.equal(pages.reduce((n, p) => n + p.limit, 0), 4);
    assert.deepEqual(pages.flatMap(p => p.catalog),
      items.map(({ id, title }) => ({ id, title, source: null, date: null })));
  }
});

test("reject uneven pages and budgets instead of changing the experiment", () => {
  for (const change of [{ count: 0 }, { count: 3 }, { count: 2.5 }, { budget: 3 },
    { count: 4, budget: 2 }, { budget: 0 }, { budget: 10 }, { items: items.slice(1) }]) {
    assert.throws(() => searchPages({ ...setup, ...change }));
  }
});

test("separate a missed record from one lost in the handoff, in catalog order", () => {
  assert.deepEqual(traceSelection(sample), {
    opened: ["D06", "D05", "D03", "D01"], selected: ["D06", "D03"],
    missed: ["D08"], lost: ["D01"],
  });
});

test("early stops can spend less than the budget", () => {
  assert.deepEqual(traceSelection({
    ...sample, reads: [["D06"], []], selected: ["D06"], required: ["D06"],
  }), { opened: ["D06"], selected: ["D06"], missed: [], lost: [] });
  assert.deepEqual(traceSelection({ ...sample, reads: [[], []], selected: [] }).missed,
    ["D08", "D06", "D01"]);
});

test("reject borrowing slots, off-page reads, duplicates and unseen selections", () => {
  for (const change of [
    { reads: [["D05", "D06", "D07"], []] }, { reads: [["D01"], ["D06"]] },
    { reads: [["D05", "D05"], []] }, { reads: [[], Array(1)] }, { reads: Array(2) },
    { reads: [[]] }, { reads: [[], [], []] }, { selected: ["D08"] }, { selected: Array(1) },
    { selected: ["D03", "D03"] }, { selected: sample.reads.flat() },
    { limit: 0 }, { limit: 5 }, { limit: "3" }, { required: [] }, { required: ["D00"] },
    { required: ["D06", "D06"] }, { required: items.map(r => r.id) },
  ]) assert.throws(() => traceSelection({ ...sample, ...change }));
});
