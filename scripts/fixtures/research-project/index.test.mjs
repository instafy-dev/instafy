import assert from "node:assert/strict";
import test from "node:test";
import { changedSource, prompt, score, sources, updatedSources, updatePrompt } from "./index.mjs";

function bid(days, goods, freight, inspected, defects) {
  const defectBps = defects * 10_000 / inspected;
  return { days, usd: goods + freight + days * 60, defectBps, eligible: days <= 12 && defectBps <= 100 };
}

function decision(packet) {
  const transit = Object.fromEntries(packet[changedSource].trim().split("\n").slice(1).map(row => row.split(",")));
  const bids = {
    Aster: bid(2 + 1 + Number(transit.Coast), 30 * 315, Math.ceil(1200 / 500) * 150, 2000, 8 + 12),
    Birch: bid(4 + 2 + Number(transit.Lake), 1200 * 8.35, 3 * 90, 1500, 2 + 10),
    Cedar: bid(5 + 1 + Number(transit.Rail), 12 * 750, 375, 1500, 18),
  };
  const eligible = Object.keys(bids).filter(name => bids[name].eligible);
  return { winner: eligible.sort((a, b) => bids[a].usd - bids[b].usd)[0], ...bids };
}

test("the same neutral request can run with any team size and one source correction", () => {
  assert.doesNotMatch(prompt + updatePrompt, /@|https?:|\b(agents?|helpers?|delegat\w*|team|solo|parallel|alone)\b/i);
  assert.ok(updatePrompt.includes(changedSource));
  assert.deepEqual(updatedSources, { ...sources, [changedSource]: sources[changedSource].replace("Coast,5", "Coast,14") });
});

test("the delay changes price, arrival, eligibility and winner while quality stays valid", () => {
  const initial = decision(sources);
  const revised = JSON.stringify(decision(updatedSources));
  assert.equal(score(initial).passed, true);
  assert.equal(score("```json\n" + revised + "\n```", { updated: true }).passed, true);
  const stale = { passed: false, earned: 9, total: 13, failures: ["winner", "Aster.days", "Aster.usd", "Aster.eligible"] };
  assert.deepEqual(score(initial, { updated: true }), stale);
  assert.deepEqual(score(revised), stale);
});

test("a correct winner alone, wrong types, malformed or conflicting answers cannot pass", () => {
  const result = decision(sources);
  assert.equal(score({ winner: result.winner }).earned, 1);
  for (const bad of [null, "", "not JSON", [result], JSON.stringify(result).repeat(2)]) {
    assert.equal(score(bad).earned, 0);
  }
  result.Birch.eligible = "true";
  delete result.Cedar.defectBps;
  assert.deepEqual(score(result).failures, ["Birch.eligible", "Cedar.defectBps"]);
});
