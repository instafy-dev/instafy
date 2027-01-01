import assert from "node:assert/strict";
import test from "node:test";
import redaction from "../packages/browser-action-policy/redaction.js";
import { checkSnapshot, fixture, paired, usageMs } from "./benchmark-browser-playwright.mjs";

test("the Linux container's total CPU counter includes user and system time, in milliseconds", () => {
  assert.equal(usageMs("usage_usec 121945\nuser_usec 110103\nsystem_usec 11842\n"), 121.945);
  for (const stat of ["user_usec 100", "usage_usec -1", "usage_usec 42junk"]) {
    assert.throws(() => usageMs(stat), /usage_usec/);
  }
});

test("each fresh pair alternates who goes first, and one slow sample does not dominate the median", async () => {
  const order = [];
  const input = { baseline: [2, 10, 4, 800], candidate: [7, 3, 5, 1] };
  const result = await paired(async side => {
    order.push(side[0]);
    const value = input[side].shift();
    return { cpuMs: value, wallMs: value + 1, rssMiB: 100 - value / 10 };
  });
  assert.equal(order.join(""), "bccbbccb");
  assert.deepEqual(result, {
    baseline: { cpuMs: 7, wallMs: 8, rssMiB: 99.3 },
    candidate: { cpuMs: 4, wallMs: 5, rssMiB: 99.6 },
  });
});

test("a missing or invalid measurement fails the comparison", async () => {
  for (const rssMiB of [0, -1, NaN, Infinity, undefined]) {
    await assert.rejects(paired(side => ({ cpuMs: 4, wallMs: 5, rssMiB: side === "candidate" ? rssMiB : 50 })), /rssMiB/);
  }
});

test("the fixture must still exercise real masking and both control list limits", () => {
  for (const kind of ["small", "dense"]) {
    const html = fixture(kind);
    assert.equal(html.match(/<(?:a|button|select)\b/g).length, kind === "small" ? 3 : 535);
    const sample = html.match(/<p>(Sample [^<]+)<\/p>/)[1];
    const result = {
      url: `http://planner.test/${kind}`, ok: true, secretScreen: false,
      visibleText: redaction.redactText(sample).text,
      interactiveElements: Array.from({ length: kind === "small" ? 3 : 200 }, (_, index) => ({
        index, label: index === 2 ? "Plan journey" : "Control " + index,
      })),
      ...(kind === "dense" && { omittedControls: 335, leftOut: { hiddenByPage: 300, listFull: 35 } }),
    };
    checkSnapshot(kind, result);
    assert.throws(() => checkSnapshot(kind, { ...result, stepTimedOut: true }));
    assert.throws(() => checkSnapshot(kind, { ...result, message: sample }), /token/);
    assert.throws(() => checkSnapshot(kind, { ...result, visibleText: "" }));
    assert.throws(() => checkSnapshot(kind, { ...result, interactiveElements: result.interactiveElements.slice(1) }));
    if (kind === "dense") {
      assert.throws(() => checkSnapshot(kind, { ...result, leftOut: { hiddenByPage: 0, listFull: 335 } }));
    }
  }
});
