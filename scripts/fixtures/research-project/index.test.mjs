import assert from "node:assert/strict";
import test from "node:test";
import { changedSource, prompt, score, sources, updatedSources, updatePrompt } from "./index.mjs";
import { cases } from "./large.mjs";
import { questions, checkpoints, references } from "./web.mjs";
import "./comparison.test.mjs";
import "./discovery.test.mjs";
import "./verification.test.mjs";
import "./allocation.test.mjs";
import "./catalog.test.mjs";
import "./pages.test.mjs";
import "./follow-up.test.mjs";
import "./record.test.mjs";

const joint = cases.find(c => c.id === "joint-review");

test("manual web questions keep grading checks and source links separate", () => {
  const ids = ["conflict", "feeds", "index", "photo", "simple", "worlds"];
  for (const section of [questions, checkpoints, references]) {
    assert.deepEqual(Object.keys(section).sort(), ids);
  }
  for (const id of ids) {
    assert.ok(questions[id].trim());
    assert.doesNotMatch(questions[id], /@|https?:|\b(agents?|helpers?|delegat\w*|parallel|rubric|\d+ points?|score)\b/i);
    assert.equal(checkpoints[id].length, id === "simple" ? 4 : 12);
    assert.equal(new Set(checkpoints[id]).size, checkpoints[id].length);
    assert.ok(checkpoints[id].every(check => check.trim() && !questions[id].includes(check)));
    assert.ok(new Set(references[id]).size >= (id === "simple" ? 1 : 3));
    assert.ok(references[id].every(link => new URL(link).protocol === "https:"));
  }
  assert.ok(references.simple.some(link => new URL(link).hostname === "www.w3.org"));
  for (const version of ["1.5", "2.0"]) {
    assert.ok(references.conflict.includes(`https://duckdb.org/docs/${version}/core_extensions/full_text_search`));
  }
});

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

test("the larger briefs fit the document limit and make no routing request", () => {
  for (const { question, sources } of [...cases, joint.updated]) {
    assert.doesNotMatch(question, /@|https?:|\b(agents?|helpers?|delegat\w*|team|solo|parallel|alone)\b/i);
    const bytes = Buffer.byteLength(JSON.stringify({ question, sources }));
    assert.ok(bytes > 12_000 && bytes < 48_000);
    assert.ok(Object.keys(sources).length <= 32);
    assert.ok(Object.entries(sources).every(([name, text]) => /^[a-z-]+\.(txt|csv)$/.test(name) && text.trim()));
  }
});

test("each named fact is scored independently with strict types", () => {
  const counts = { "arts-closeout": 40, lookup: 5, "print-launch": 42, "board-packet": 82, "joint-review": 115 };
  assert.deepEqual(cases.map(c => c.id).sort(), Object.keys(counts).sort());
  for (const { id, score, solution } of [...cases, joint.updated]) {
    const total = counts[id];
    const text = JSON.stringify(solution);
    assert.deepEqual(score(text), { passed: true, earned: total, total, failures: [] });
    assert.ok(score("```json\n" + text + "\n```").passed);
    assert.equal(score(text + text).earned, 0);
    for (const [group, row] of Object.entries(solution)) {
      for (const [field, value] of Object.entries(row)) {
        const wrong = { ...row, [field]: typeof value === "number" ? String(value) : value + "?" };
        assert.deepEqual(score({ ...solution, [group]: wrong }), {
          passed: false, earned: total - 1, total, failures: [group + "." + field],
        });
      }
    }
  }
});

test("one signature changes the awards, the workshop supplier and the fallback decision", () => {
  const revised = joint.updated;
  assert.equal(joint.question, revised.question);
  assert.deepEqual(revised.sources, {
    ...joint.sources,
    "radio.csv": joint.sources["radio.csv"].replace(/^(R06,.*,)draft$/m, "$1signed"),
  });
  assert.notEqual(joint.sources["radio.csv"], revised.sources["radio.csv"]);
  const stale = revised.score(joint.solution);
  assert.equal(stale.earned, 72);
  for (const field of ["radio.action", "portfolio.transfer", "broadcast.active", "decision.chosen",
    "fallback.action", "outreach.first", "outreach.second"]) {
    assert.ok(stale.failures.includes(field), field);
  }
  for (const { solution } of [joint, revised]) {
    const { portfolio, outreach, decision } = solution;
    assert.equal(portfolio.surplus, portfolio.credits - portfolio.debits - portfolio.due - 200);
    assert.equal(outreach.cash, 420 + portfolio.surplus - portfolio.transfer);
    assert.equal(decision.funds, 4620 + portfolio.transfer);
  }
});

test("both outreach slates beat the other affordable combinations under the signed tie breakers", () => {
  for (const { solution, sources } of [joint, joint.updated]) {
    const { outreach } = solution;
    const entries = sources["applications.csv"].trim().split("\n").slice(1).map(row => row.split(","))
      .filter(([, host, , , , , status]) => status === "accepted" && solution[host].action !== "HOLD")
      .map(([id, host, district, cost, hours, visitors]) => ({ id, host, district, cost: +cost, hours: +hours, visitors: +visitors }));
    assert.equal(entries.length, outreach.eligible);
    const choices = entries.map(e => [e]);
    for (const a of entries) for (const b of entries) {
      if (a.id < b.id && a.host !== b.host && a.district !== b.district) choices.push([a, b]);
    }
    const [best] = choices.map(group => {
      const sum = key => group.reduce((n, item) => n + item[key], 0);
      return { ids: group.map(e => e.id), spend: sum("cost"), usedHours: sum("hours"), visitors: sum("visitors") };
    }).filter(row => row.spend <= outreach.cash && row.usedHours <= outreach.hours)
      .sort((a, b) => b.visitors - a.visitors || a.spend - b.spend || a.usedHours - b.usedHours);
    const { first, second, spend, usedHours, visitors } = outreach;
    assert.deepEqual(best, { ids: [first, second], spend, usedHours, visitors });
  }
});

test("the steering register preserves every document and answer from both agenda items", () => {
  const board = cases.find(c => c.id === "board-packet");
  for (const id of ["arts-closeout", "print-launch"]) {
    const item = cases.find(c => c.id === id);
    for (const text of Object.values(item.sources)) {
      assert.ok(Object.values(board.sources).some(doc => doc.includes(text)));
    }
    assert.ok(item.score(board.solution).passed);
    assert.equal(board.score(item.solution).earned, item.score(item.solution).total);
  }
});

test("the narrow lookup uses the same packet and the corrected archive count", () => {
  const arts = cases.find(c => c.id === "arts-closeout");
  const lookup = cases.find(c => c.id === "lookup");
  assert.deepEqual(lookup.sources, arts.sources);
  const { A10 } = lookup.solution;
  assert.match(arts.sources[A10.source], /A10 has 23/);
  assert.equal(A10.rider, arts.solution.archive.rider);
  assert.equal(A10.units, Math.floor((174 - A10.duplicates - 6) / 20));
});

test("the cheapest print offer misses opening and the timely one fits the grant", () => {
  const { packing, stock, common, Sunrise, Quay, decision } = cases.find(c => c.id === "print-launch").solution;
  assert.equal(stock.sheets, packing.kits * 6 + packing.batches * 10);
  assert.equal(packing.kg, packing.cartons * 9 + 3 * 18);
  assert.equal(Sunrise.spend, common.total + Sunrise.materials + 188);
  assert.ok(Quay.spend < Sunrise.spend && Quay.slack < 0 && Sunrise.slack >= 0);
  assert.equal(decision.chosen, "Sunrise");
  assert.equal(decision.balance, decision.funds - Sunrise.spend);
  assert.ok(decision.balance >= 0);
});
