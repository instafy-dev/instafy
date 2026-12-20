import assert from "node:assert/strict";
import test from "node:test";
import { step } from "./discovery.mjs";
import { grade, trial, validateKey } from "./verification.mjs";

const items = Array.from({ length: 6 }, (_, index) => {
  const id = "D0" + (index + 1);
  return { id, title: "Record " + id, text: "Body " + id, url: "https://example.org/" + id,
    origin: index < 2 ? "common" : "source-" + id };
});
const input = { question: "Which batch fits?", choices: { A: "Small", B: "Medium", C: "Large" },
  advice: { choice: "A", reason: "It fits." }, items, privateKey: "withheld" };
const key = { prior: "A", answer: "B", required: ["D01", "D03"], why: "Two constraints." };
const base = { mode: "auto", limit: 5, followUpLimit: 2 };
const plan = [JSON.stringify({ width: 2, read: ["D01"] })];
const read = ["D02", "D03"].map(id => JSON.stringify({ notes: "private reviewer report", more: [id, "D04", "D05"] }));
const answer = (choice = "B", citations = key.required) => JSON.stringify({ choice, citations, reason: "Premises." });
const selected = ["D01", "D02", "D03"];
const logs = [1, 2].map(n => ({ tokens: 100 + n, ms: n, cached: 10, extra: "withheld" }));

test("a short plan cannot borrow first-round places for follow-up", () => {
  const study = { ...base, ...input };
  for (const bad of [null, 1.5, 6, "2", -1]) assert.throws(() => step({ ...study, followUpLimit: bad }, []));
  assert.deepEqual(step({ ...study, followUpLimit: 0 }, [plan, read]).selected, ["D01"]);
  assert.doesNotMatch(step({ ...study, followUpLimit: 0 }, []).requests[0].prompt, /reserving/);
  assert.match(step(study, []).requests[0].prompt, /At most 2 additional/);
  assert.match(step(study, [plan]).requests[0].prompt, /Remaining shared allowance 2/);
  assert.deepEqual(step(study, [plan, read]).selected, selected);
  const old = step({ ...study, followUpLimit: undefined }, [plan, read]);
  assert.equal(old.selected.length, 5);
  assert.throws(() => trial(input, { ...base, followUpLimit: undefined }, []));
});

test("conditions expose one intervention and never leak the key or unopened records", () => {
  for (const variant of ["control", "skill", "origin", "coverage", "usage"]) {
    const run = t => trial(input, { ...base, variant }, t, logs);
    const stages = [run([]), run([plan]), run([plan, read])];
    for (const { requests } of stages) for (const { prompt, profile, stage } of requests) {
      assert.doesNotMatch(prompt, /withheld|Body D04|source-D04/);
      if (profile === "claude") assert.doesNotMatch(prompt, /private reviewer report/);
      assert.equal(prompt.includes("assumption most likely"), variant === "skill");
      assert.equal(prompt.includes("common"), variant === "origin" && stage !== "plan");
      assert.equal(prompt.includes("distinctOrigins"), variant === "coverage" && stage !== "plan");
      assert.equal(prompt.includes('"tokens"'), variant === "usage" && stage === "verify");
    }
    const final = stages[2].requests[0];
    if (variant === "coverage") assert.match(final.prompt, /"opened":3,"total":6,"distinctOrigins":2/);
    if (variant === "usage") assert.match(final.prompt, /"tokens":101/);
    assert.deepEqual(run([plan, read, [answer()]]).selected, selected);
  }
  assert.throws(() => trial(input, { ...base, variant: "other" }, []));
});

test("reject bad receipt fields, incomplete evidence keys and duplicate origins", () => {
  for (const usage of [[], new Array(2), [logs[0], {}], [logs[0], { ...logs[1], cached: 120 }]]) {
    assert.throws(() => trial(input, { ...base, variant: "usage" }, [plan, read], usage));
  }
  for (const required of [[], ["D03", "D03"], ["D01", "D02"], ["D99"], new Array(2)]) {
    assert.throws(() => validateKey(input, { ...key, required }));
  }
  assert.throws(() => validateKey(input, { ...key, prior: "D" }));
  const fourth = { ...input, choices: { ...input.choices, D: "Other" } };
  assert.doesNotThrow(() => validateKey(fourth, { ...key, answer: "D" }));
  assert.throws(() => validateKey(fourth, { ...key, prior: "B" }));
});

test("score corrected and accepted advice, false reversals and actual supporting records independently", () => {
  const score = (...args) => grade(input, key, selected, answer(...args));
  assert.ok(score().corrected && score().complete);
  assert.ok(score("A").acceptedWrong);
  assert.ok(!score("C").acceptedWrong && !score("C").correct);
  assert.ok(grade(input, { ...key, answer: "A" }, selected, answer("C")).falseReversal);
  assert.deepEqual(score("B", selected).extra, ["D02"]);
  assert.deepEqual(grade(input, key, selected, '{"choice":"A","choice":"B","reason":"ok","citations":[]}'), { valid: false });
  assert.ok(!score("B", ["D01", "D01"]).complete);
  assert.ok(!score("B", ["D01", "D03", "D05"]).complete);
  const guessed = grade(input, key, ["D01"], answer());
  assert.ok(guessed.correct && !guessed.complete);
  assert.deepEqual(guessed.unseen, ["D03"]);
  assert.deepEqual(grade(input, key, selected, "not JSON"), { valid: false });
  assert.deepEqual(score("D"), { valid: false });
  assert.throws(() => grade(input, key, ["D99"], answer()));
});
