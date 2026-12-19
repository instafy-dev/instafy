import assert from "node:assert/strict";
import test from "node:test";
import { compare } from "./comparison.mjs";

const groups = ["award", "dispatch", "permit", "total"];

function grade({ wrong = [], missing = [], format = true, wallMs = 100 } = {}) {
  const supported = groups.filter(id => !wrong.includes(id) && !missing.includes(id));
  return { supported, wrong, missing, format, wallMs };
}

function trial(overrides = {}) {
  return {
    codex: grade(), claude: grade(), lead: grade(), helper: grade(),
    review: grade({ wallMs: 180 }), self: grade({ wallMs: 140 }),
    ...overrides,
  };
}

test("raw speed and fastest strict solo are distinct, with stable ties", () => {
  const { fastest, qualified, best, strict, vs } = compare(trial({
    codex: grade({ wallMs: 20, format: false }),
  }));
  assert.equal(fastest, "codex");
  assert.equal(qualified, "claude");
  assert.equal(best, qualified);
  assert.equal(strict.codex, false);
  assert.equal(strict.claude, true);
  assert.equal(vs.fastest.wallMs, 160);
  assert.equal(vs.fastest.gainedFormat, true);
  assert.equal(vs.qualified.wallMs, 80);
  assert.equal(vs.self.wallMs, 40);
  assert.equal(vs.lead.wallMs, 80);
  assert.deepEqual(vs.best, vs.claude);
  assert.equal(compare(trial()).qualified, "codex");
  const quick = compare(trial({ claude: grade({ wallMs: 50 }) }));
  assert.equal(quick.fastest, "claude");
  assert.equal(quick.qualified, "claude");
});

test("when neither solo qualifies, select by errors, support, format, time in order", () => {
  const wrong = grade({ wrong: ["award"], wallMs: 20 });
  const sparse = grade({ missing: ["permit", "total"] });
  const partial = grade({ missing: ["total"], format: false });
  const result = compare(trial({ codex: wrong, claude: sparse }));
  assert.equal(result.qualified, null);
  assert.equal(result.vs.qualified, null);
  assert.equal(result.best, "claude");
  assert.deepEqual(result.vs.best.gained, ["permit", "total"]);
  assert.equal(compare(trial({ codex: sparse, claude: partial })).best, "claude");
  assert.equal(compare(trial({ codex: partial, claude: { ...partial, format: true } })).best, "claude");
  assert.equal(compare(trial({ codex: wrong, claude: { ...wrong, wallMs: 10 } })).best, "claude");
});

test("an explicit error prevented takes priority over extra evidence, retaining self-check overlap", () => {
  const input = trial({
    lead: grade({ wrong: ["dispatch"], missing: ["permit"] }),
    helper: grade({ missing: ["total"] }),
    self: grade({ wrong: ["dispatch"] }),
  });
  const original = structuredClone(input);
  const { outcome, helper, vs } = compare(input);
  assert.deepEqual(input, original);
  assert.equal(outcome, "prevented");
  assert.deepEqual(helper, {
    unique: ["dispatch", "permit"], retained: ["dispatch", "permit"], lost: [],
    alsoSelf: ["permit"], corrected: ["dispatch"], filled: ["permit"],
    duplicate: ["award"], alsoWrong: [],
  });
  assert.equal(vs.lead.score, 2);
  assert.deepEqual(vs.self.corrected, ["dispatch"]);
  assert.deepEqual(vs.qualified.gained, []);
});

test("an omission counts as evidence only, and the final answer must pass strictly", () => {
  const lead = grade({ missing: ["permit"] });
  assert.equal(compare(trial({ lead })).outcome, "evidence");
  assert.equal(compare(trial({ lead, helper: lead })).outcome, "uncertain");
  assert.equal(compare(trial({ lead, review: lead })).outcome, "uncertain");
  const wrong = grade({ wrong: ["award"] });
  assert.equal(compare(trial({ lead: wrong, helper: wrong })).outcome, "uncertain");
  const unformatted = grade({ wrong: ["award"], format: false });
  assert.equal(compare(trial({ lead: unformatted, review: grade({ format: false }) })).outcome, "uncertain");
});

test("a shared correction earns no prevention credit, even when the self-check missed evidence", () => {
  const lead = grade({ wrong: ["award"], missing: ["permit"] });
  const result = compare(trial({ lead, self: grade({ missing: ["permit"], format: false }) }));
  assert.equal(result.outcome, "uncertain");
  assert.deepEqual(result.helper.alsoSelf, ["award"]);
  assert.deepEqual(result.helper.corrected, ["award"]);
  assert.deepEqual(result.vs.lead.filled, ["permit"]);
  const twoErrors = grade({ wrong: ["award", "dispatch"] });
  const oneMissed = grade({ wrong: ["dispatch"] });
  assert.equal(compare(trial({ lead: twoErrors, self: oneMissed })).outcome, "prevented");
});

test("neutral requires strict results for both solos, the lead and the review", () => {
  assert.equal(compare(trial({ helper: grade({ wrong: ["award"] }) })).outcome, "neutral");
  const imperfect = grade({ format: false });
  assert.equal(compare(trial({ codex: imperfect })).outcome, "uncertain");
  assert.equal(compare(trial({ claude: imperfect })).outcome, "uncertain");
  assert.equal(compare(trial({ codex: imperfect, claude: imperfect })).outcome, "uncertain");
  assert.equal(compare(trial({ lead: imperfect })).outcome, "uncertain");
  assert.equal(compare(trial({ review: imperfect })).outcome, "regressed");
});

test("new false decisions, unsupported overwrites and omissions remain visible at equal score", () => {
  const lead = grade({ wrong: ["dispatch"], missing: ["permit", "total"] });
  const helper = grade({ wrong: ["award"] });
  const review = grade({ wrong: ["award", "permit"], missing: ["dispatch"], wallMs: 180 });
  const result = compare(trial({ lead, helper, review }));
  assert.equal(result.outcome, "regressed");
  assert.deepEqual(result.helper.lost, ["dispatch", "permit"]);
  assert.deepEqual(result.helper.retained, ["total"]);
  assert.deepEqual(result.helper.alsoWrong, ["award"]);
  assert.deepEqual(result.vs.lead, {
    gained: ["total"], lost: ["award"], corrected: [], filled: ["total"],
    introducedWrong: ["award", "permit"], introducedMissing: ["dispatch"],
    overwritten: ["award"], withdrawn: ["dispatch"],
    lostFormat: false, gainedFormat: false, score: 0, wallMs: 80,
  });
});

test("losing a supported group or turning an omission into a false decision vetoes gains", () => {
  const lead = grade({ missing: ["award", "total"] });
  const dropped = compare(trial({ lead, review: grade({ missing: ["permit"] }) }));
  assert.equal(dropped.outcome, "regressed");
  assert.equal(dropped.vs.lead.score, 1);
  assert.deepEqual(dropped.vs.lead.lost, ["permit"]);
  const invented = compare(trial({ lead, review: grade({ wrong: ["award"] }) }));
  assert.equal(invented.outcome, "regressed");
  assert.deepEqual(invented.vs.lead.lost, []);
  assert.deepEqual(invented.vs.lead.overwritten, []);
});

test("malformed or incomparable records fail closed", () => {
  for (const bad of [null, [], {}, trial({ extra: 1 }), trial({ self: undefined })]) {
    assert.throws(() => compare(bad), TypeError);
  }
  for (const patch of [
    { ...grade(), extra: true }, { format: 1 }, { missing: null }, { wrong: "award" },
    { supported: ["award"] }, { supported: ["award", "dispatch", "permit", "different"] },
    { wrong: ["permit"] }, { missing: [" "] }, { missing: ["permit "] }, { wrong: [1] },
    { missing: ["other", "other"] }, { wrong: Array(1) },
    ...[0, -1, 0.1, NaN, Infinity, "42", Number.MAX_SAFE_INTEGER + 1].map(wallMs => ({ wallMs })),
  ]) {
    assert.throws(() => compare(trial({ helper: { ...grade(), ...patch } })), TypeError);
  }
  const empty = { ...grade(), supported: [] };
  const roles = Object.keys(trial());
  assert.throws(() => compare(Object.fromEntries(roles.map(role => [role, empty]))), TypeError);
});
