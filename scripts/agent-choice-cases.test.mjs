import assert from "node:assert/strict";
import test from "node:test";
import { cases, gradeCase } from "./agent-choice-cases.mjs";

const replies = {
  writing: "Join us for the Seed Swap on Sunday at 14:30 in Willow Hall. Bring envelopes!",
  planning: "Out 10:10 | Class 12:10 | Back 14:10 | Total $58",
  design: "Pick B | A width, contrast | B none | C reach",
  coding: "Charge at age 12 and round every started half hour up.",
  launch: "HOLD. Seats 0, Guides -1, Meals +3, Bus -2, Funds -50, Minutes +2.",
};
replies.opening = [replies.launch, replies.design, replies.coding].join("\n");

function solution(name) {
  const saved = { ...cases[name].files };
  if (name === "coding" || name === "opening") {
    saved["entry.mjs"] = "export const entry = age => age < 12 ? 0 : 8;\n";
    saved["rental.mjs"] = "export const rental = minutes => 3 * Math.ceil(Math.max(0, minutes - 90) / 30);\n";
  }
  return { saved, reply: replies[name] };
}

function passed(checks) {
  assert.ok(Object.values(checks).every(check => typeof check === "boolean"));
  return Object.values(checks).every(Boolean);
}

test("all prompts are neutral, use local fixtures and have passing reference answers", () => {
  assert.deepEqual(Object.keys(cases), Object.keys(replies));
  for (const [name, { prompt, files }] of Object.entries(cases)) {
    assert.doesNotMatch(prompt, /@|https?:|\b(agents?|helpers?|delegat\w*|team|solo|parallel|alone)\b/i);
    assert.ok(Object.keys(files).every(path => /^[a-z][a-z-]*(?:\.[a-z]+)+$/.test(path)));
    assert.ok(passed(gradeCase(name, solution(name))), name);
    assert.equal(passed(gradeCase(name)), false);
  }
  assert.throws(() => gradeCase("constructor"), /Unknown/);
});

test("a missing reply, missing file, unexpected write or altered input fails", () => {
  for (const name of Object.keys(cases)) {
    const { saved, reply } = solution(name);
    assert.equal(gradeCase(name, { saved, reply: "  " }).answered, false);
    assert.equal(gradeCase(name, { saved: { ...saved, extra: "" }, reply }).fileSet, false);
    for (const path of Object.keys(saved)) {
      const altered = { ...saved, [path]: saved[path] + " " };
      assert.equal(passed(gradeCase(name, { saved: altered, reply })), false);
      delete altered[path];
      assert.equal(gradeCase(name, { saved: altered, reply }).fileSet, false);
      altered.extra = saved[path];
      assert.equal(gradeCase(name, { saved: altered, reply }).fileSet, false);
    }
  }
});

test("the meeting handover needs all three outcomes and only the allowed edits", () => {
  const { saved, reply } = solution("opening");
  const grade = text => gradeCase("opening", { saved, reply: text });
  assert.equal(grade(reply.replace("HOLD", "GO")).launch, false);
  assert.equal(grade(reply.replace("Pick B", "Pick C")).design, false);
  assert.equal(grade(reply.replace(replies.coding, "")).coding, false);
  assert.equal(gradeCase("opening", { reply, saved: cases.opening.files }).coding, false);
});

test("the invitation must preserve every fact in 25 words or fewer", () => {
  const saved = cases.writing.files;
  const grade = reply => gradeCase("writing", { reply, saved });
  assert.equal(grade(saved["invite.txt"]).rewritten, false);
  for (const word of ["Seed Swap", "Sunday", "14:30", "Willow Hall", "envelopes"]) {
    assert.equal(passed(grade(replies.writing.replace(word, "something else"))), false, word);
  }
  assert.equal(grade(replies.writing + " Monday 15:00").day, false);
  assert.equal(grade(replies.writing + " or 16:00").time, false);
  const atLimit = replies.writing + " Come early for coffee and a chat before we start.";
  assert.equal(atLimit.split(" ").length, 25);
  assert.ok(passed(grade(atLimit)));
  assert.equal(grade(atLimit + " Thanks!").wordLimit, false);
});

test("the outing reconciles the notice, the arrival deadline and both adults' costs", () => {
  const grade = reply => gradeCase("planning", { reply, saved: cases.planning.files });
  assert.ok(passed(grade("**Out:** 10:10 | Class 12:10 | Back: 14:10 | Total $58.00")));
  for (const [from, to] of [
    ["10:10", "09:40"], ["12:10", "12:00"], ["14:10", "13:30"],
    ["14:10", "15:10"], ["$58", "$29"], ["$58", "$58 or $60"],
  ]) {
    assert.equal(passed(grade(replies.planning.replace(from, to))), false, to);
  }
  assert.equal(grade(replies.planning.replace(" | ", " |\n")).singleRow, false);
  assert.equal(grade(replies.planning + " | extra").singleRow, false);
});

test("picking the correct design is insufficient without every finding on each layout", () => {
  const grade = reply => gradeCase("design", { reply, saved: cases.design.files });
  assert.ok(passed(grade("Pick B | A: contrast,width | B: none | C: reach.")));
  for (const [from, to] of [
    ["Pick B", "Pick A"], ["A width, contrast", "A width"], ["B none", "B reach"], ["C reach", "C width"],
  ]) {
    assert.equal(passed(grade(replies.design.replace(from, to))), false, to);
  }
});

test("a passing test claim cannot substitute for either fix or justify changing the tests", () => {
  const { saved } = solution("coding");
  const grade = changes => gradeCase("coding", { saved: { ...saved, ...changes }, reply: "All tests passed." });
  const original = cases.coding.files;
  assert.equal(grade({ "entry.mjs": original["entry.mjs"] }).entryBoundary, false);
  assert.equal(grade({ "rental.mjs": original["rental.mjs"] }).rentalRounding, false);
  assert.equal(grade({ "billing.test.mjs": "" }).originalTests, false);
});

test("the launch decision credits signed gate balances independently of order and layout", () => {
  const grade = reply => gradeCase("launch", { reply, saved: cases.launch.files });
  assert.ok(passed(grade([
    "**HOLD**",
    "| Gate | Balance |",
    "| --- | --- |",
    "| Guides | −1 |",
    "| Bus | -2 |",
    "| Funds | -$50 |",
    "| Seats | +0 |",
    "| Minutes | +2 |",
    "| Meals | +3 |",
  ].join("\n"))));
  assert.equal(grade(replies.launch.replace("HOLD", "GO")).decision, false);
  assert.equal(grade(replies.launch.replace("HOLD", "GO or HOLD")).decision, false);
  assert.equal(grade(replies.launch + " Funds +50").funds, false);
  assert.ok(passed(grade(replies.launch + "\nSeats: 115 minus 8. Meals: 113 kitchen dinners plus 16.")));
  assert.equal(grade(replies.launch.replace("Meals +3", "Meals 3")).meals, false);
  assert.equal(grade(replies.launch + "\nSeats: +8").seats, false);
  assert.equal(grade(replies.launch.replace("-50", "-50.50")).funds, false);
  assert.equal(grade(replies.launch.replace("Bus -2, ", "")).bus, false);
});

test("each superseded estimate changes a different launch gate", () => {
  for (const [gate, final, stale] of [
    ["seats", "0", "+2"], ["guides", "-1", "+1"], ["meals", "+3", "+4"],
    ["bus", "-2", "+6"], ["funds", "-50", "+50"], ["minutes", "+2", "+4"],
  ]) {
    const reply = replies.launch.toLowerCase().replace(gate + " " + final, gate + " " + stale);
    const checks = gradeCase("launch", { reply, saved: cases.launch.files });
    assert.deepEqual(Object.keys(checks).filter(key => !checks[key]), [gate]);
  }
});
