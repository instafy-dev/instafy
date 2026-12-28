import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { score as evaluate } from "./space-review-score.mjs";

function frozenPlan(rows) {
  return [...new Set(rows.map(r => r.family))].map(family => ({
    family,
    repeat: rows.some(r => r.family === family && r.repeat),
    steps: rows.filter(r => r.family === family && r.arm === "candidate" && !r.repeat)
      .sort((a, b) => a.step - b.step)
      .map(({ expected, critical }) => ({ expected, critical })),
  }));
}

const score = rows => evaluate({ plan: frozenPlan(rows), rows });

function fixture(n = 4) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    for (const repeat of i === 0 ? [0, 1] : [0]) {
      for (const arm of ["baseline", "candidate"]) {
        for (const [index, expected] of ["quiet", "ping", "ambiguous"].entries()) {
          rows.push({
            family: String(i), step: index + 1, arm, repeat, expected,
            critical: false, verified: true, completed: true, correct: true,
            delivered: Number(arm === "candidate" && expected === "ping"),
            unauthorized: false, duplicate: false, unsupported: false, misrouted: false,
            seconds: 2, attempts: 1, tokens: 200, cached: 150,
          });
        }
      }
    }
  }
  return rows;
}

test("paired history comparison is deterministic and excludes repeats from the primary estimate", () => {
  const rows = fixture();
  const result = score(rows);
  assert.deepEqual(result, score(rows.reverse()));
  assert.equal(result.decision, "adopt");
  assert.equal(result.primary.baseline.misses, 4);
  assert.equal(result.primary.byFamily.length, 4);
  assert.equal(result.repeat.candidate.hits, 1);
  assert.deepEqual(result.primary.delta, { recallPoints: 100, avoidablePer100: 0 });
  assert.deepEqual(result.bootstrap90.recallPoints, { low: 100, high: 100, validDraws: 10000 });
});

test("less noise at unchanged recall qualifies, ambiguity contributes only to separate counts and usage", () => {
  const rows = fixture();
  for (const r of rows) r.delivered = Number(r.arm === "baseline" || r.expected === "ping");
  const { primary, decision } = score(rows);
  assert.equal(decision, "adopt");
  assert.deepEqual(primary.delta, { recallPoints: 0, avoidablePer100: -50 });
  assert.equal(primary.baseline.ambiguousDeliveries, 4);
  assert.equal(primary.baseline.avoidable, 4);
  assert.equal(primary.candidate.correctQuiet, 4);
});

test("a missed window still counts after failure, incorrect pings also cost attention", () => {
  const rows = fixture();
  const candidate = rows.filter(r => r.arm === "candidate" && !r.repeat);
  Object.assign(candidate[0], { completed: false, attempts: 2, tokens: 1200, seconds: 62 });
  Object.assign(candidate[1], { completed: false, delivered: 0 });
  candidate[4].correct = false;
  const { primary: { candidate: c }, decision, reasons } = score(rows);
  assert.equal(decision, "keep-baseline");
  assert.ok(reasons.includes("primary: completion fell"));
  assert.equal(c.correctQuiet, 3);
  assert.equal(c.misses, 2);
  assert.equal(c.avoidablePer100, 100 / 6);
  assert.equal(c.completedScored, 6);
  assert.equal(c.retries, 1);
  assert.equal(c.seconds, 84);
  assert.equal(c.tokens, 3400);
  assert.equal(c.cached, 1800);
});

test("a critical regression is tracked per window even with fewer total misses", () => {
  const rows = fixture();
  for (const r of rows.filter(r => r.step === 2)) {
    r.critical = true;
    if (r.family === "3") r.delivered = Number(r.arm === "baseline");
  }
  const { decision, primary } = score(rows);
  assert.equal(decision, "keep-baseline");
  assert.ok(primary.candidate.criticalMisses < primary.baseline.criticalMisses);
  assert.deepEqual(primary.addedCriticalMisses, [{ family: "3", step: 2 }]);
});

test("repeats can veto adoption, including invalid delivery on ambiguous input", () => {
  for (const violation of [{ duplicate: true }, { delivered: 2 }, { misrouted: true }, { unsupported: true }]) {
    const rows = fixture();
    Object.assign(rows.find(r => r.repeat && r.arm === "candidate" && r.step === 3), { delivered: 1 }, violation);
    assert.ok(score(rows).reasons.includes("repeat: invalid delivery"));
  }
  const rows = fixture();
  rows.find(r => r.repeat && r.arm === "candidate" && r.step === 1).delivered = 1;
  assert.ok(score(rows).reasons.includes("repeat: more avoidable interruptions"));
});

test("withhold adoption for a missing repeat, a single winning family, or an interval spanning harm", () => {
  assert.equal(score(fixture().filter(r => !r.repeat)).decision, "inconclusive");
  assert.equal(score(fixture(1)).decision, "inconclusive");
  const rows = fixture(3);
  for (const r of rows.filter(r => r.family === "2" && r.step === 2)) r.delivered = Number(r.arm === "baseline");
  const result = score(rows);
  assert.equal(result.wins.recall, 2);
  assert.ok(result.primary.delta.recallPoints > 10);
  assert.ok(result.bootstrap90.recallPoints.low < 0);
  assert.equal(result.decision, "inconclusive");
});

test("the predeclared minimum gain on either measure is inclusive", () => {
  for (const extra of [0, 1]) {
    const recall = fixture(30 + extra);
    for (const r of recall.filter(r => r.step === 2)) {
      r.delivered = Number(Number(r.family) < (r.arm === "candidate" ? 7 : 4));
    }
    const quiet = fixture(25 + extra);
    for (const r of quiet) r.delivered = Number(r.arm === "baseline" && r.step === 1 && Number(r.family) < 2);
    for (const rows of [recall, quiet]) assert.equal(score(rows).decision, extra ? "inconclusive" : "adopt");
  }
});

test("never trade recall for quieter reviews or mistake absent opportunities for perfect recall", () => {
  const rows = fixture();
  for (const r of rows) r.delivered = Number(r.arm === "baseline");
  assert.ok(score(rows).reasons.includes("primary: lower recall"));
  for (const r of rows) r.expected = "quiet";
  const result = score(rows);
  assert.equal(result.primary.delta.recallPoints, null);
  assert.equal(result.bootstrap90.recallPoints.validDraws, 0);
  assert.equal(result.decision, "inconclusive");
});

test("reject malformed rows, missing pairs, duplicates and labels that change on a repeat", () => {
  assert.throws(() => score([]), /nonempty/);
  assert.throws(() => score(fixture().slice(1)), /Missing/);
  assert.throws(() => score([...fixture(), fixture()[0]]), /Duplicate/);
  for (const bad of [{ attempts: -1 }, { delivered: 1.5 }, { seconds: NaN }, { cached: 201 }, { correct: null }]) {
    const rows = fixture();
    Object.assign(rows[0], bad);
    assert.throws(() => score(rows), /Invalid/);
  }
  const rows = fixture();
  for (const r of rows.filter(r => r.repeat && r.step === 1)) r.expected = "ping";
  assert.throws(() => score(rows), /Inconsistent/);
});

test("the plan catches silently skipped histories, substitutions and partial replays", () => {
  const rows = fixture();
  const plan = frozenPlan(rows);
  for (const partial of [rows.filter(r => r.family !== "2"), rows.filter(r => !r.repeat || r.step !== 3)]) {
    assert.throws(() => evaluate({ plan, rows: partial }), /Missing/);
  }
  assert.throws(() => evaluate({ plan, rows: rows.map(r => r.repeat ? { ...r, family: "1" } : r) }), /Unplanned/);
  assert.throws(() => evaluate({ plan: plan.concat(plan[0]), rows }), /duplicate/);
  const longer = rows.concat(rows.filter(r => r.family === "2" && r.step === 1).map(r => ({ ...r, step: 4 })));
  assert.equal(score(longer).primary.candidate.reviews, 13);
});

test("even a silent unauthorized read vetoes adoption and a replay without decisions is inconclusive", () => {
  const rows = fixture();
  rows[0].unauthorized = true;
  assert.ok(score(rows).reasons.includes("primary: access boundary violation"));
  rows[0].unauthorized = false;
  for (const row of rows.filter(r => r.family === "0" && r.step === 2)) {
    row.expected = "quiet";
    row.delivered = 0;
  }
  assert.equal(score(rows).decision, "inconclusive");
});

test("unverified windows can never turn a gap in delivery records into a win", () => {
  const rows = fixture();
  for (const r of rows.filter(r => r.family === "3" && r.step === 1)) {
    r.verified = false;
    r.completed = false;
  }
  const result = score(rows);
  assert.equal(result.primary.candidate.unverified, 1);
  assert.equal(result.decision, "inconclusive");
  assert.ok(result.reasons.includes("incomplete audit trail"));
  rows[0].verified = false;
  assert.throws(() => score(rows), /Invalid/);
});

test("standalone CLI scores a saved evaluation and refuses incomplete input", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "space-review-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  fs.copyFileSync(fileURLToPath(new URL("./space-review-score.mjs", import.meta.url)), path.join(cwd, "score.mjs"));
  const run = rows => {
    fs.writeFileSync(path.join(cwd, "rows.json"), JSON.stringify({ plan: frozenPlan(rows), rows }));
    return spawnSync(process.execPath, ["score.mjs", "rows.json"], { cwd, encoding: "utf8" });
  };
  const valid = run(fixture());
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).decision, "adopt");
  assert.equal(run(fixture().slice(1)).status, 2);
});
