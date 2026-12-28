#!/usr/bin/env node
// Score blinded judgments AFTER delivery and source verification. Pair each step
// against an independently frozen plan, even when jobs finish out of order.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const booleans = ["critical", "verified", "completed", "correct", "unsupported", "misrouted", "duplicate", "unauthorized"];
const counts = ["delivered", "attempts", "tokens", "cached"];

function pairRows({ plan, rows }) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("Expected a nonempty array of review rows");
  const histories = [new Map(), new Map()];
  if (!Array.isArray(plan) || !plan.length) throw new Error("Missing evaluation plan");
  for (const entry of plan) {
    const { family, repeat, steps } = entry ?? {};
    if (typeof family !== "string" || !family.trim() || histories[0].has(family) ||
        typeof repeat !== "boolean" || !Array.isArray(steps) || !steps.length) {
      throw new Error("Invalid or duplicate planned family");
    }
    for (const history of repeat ? histories : [histories[0]]) {
      history.set(family, steps.map(label => ({ label })));
    }
  }
  for (const [i, row] of rows.entries()) {
    if (!row || !["baseline", "candidate"].includes(row.arm) || typeof row.family !== "string" ||
        !row.family.trim() || ![0, 1].includes(row.repeat) || !Number.isSafeInteger(row.step) || row.step < 1 ||
        !["ping", "quiet", "ambiguous"].includes(row.expected) || (row.critical && row.expected !== "ping") ||
        booleans.some(k => typeof row[k] !== "boolean") || !Number.isFinite(row.seconds) || row.seconds < 0 ||
        counts.some(k => !Number.isSafeInteger(row[k]) || row[k] < 0) || row.cached > row.tokens ||
        (row.completed && (!row.attempts || !row.verified))) {
      throw new Error(`Invalid review at row ${i + 1}`);
    }
    const pair = histories[row.repeat].get(row.family)?.[row.step - 1];
    if (!pair) throw new Error(`Unplanned review at row ${i + 1}`);
    if (pair[row.arm]) throw new Error(`Duplicate review at row ${i + 1}`);
    pair[row.arm] = row;
  }
  return histories.map(history => [...history.keys()].sort().map(family => {
    const pairs = history.get(family);
    for (const [index, { baseline, candidate, label }] of pairs.entries()) {
      if (!label || !candidate || !baseline) throw new Error(`Missing paired review for ${family} step ${index + 1}`);
      if ([baseline, candidate].some(r => r.expected !== label.expected || r.critical !== label.critical)) {
        throw new Error(`Inconsistent labels for ${family} step ${index + 1}`);
      }
    }
    return { family, pairs };
  }));
}

const percent = (n, d) => d ? 100 * n / d : null;
const hit = r => r.expected === "ping" && r.completed && r.delivered === 1 && r.correct &&
  !r.unsupported && !r.misrouted && !r.duplicate && !r.unauthorized;

function summarize(rows) {
  const count = predicate => rows.filter(predicate).length;
  const sum = value => rows.reduce((total, r) => total + value(r), 0);
  const opportunities = count(r => r.expected === "ping");
  const hits = count(hit);
  const completedScored = count(r => r.completed && r.expected !== "ambiguous");
  // A wrong-topic ping both misses the decision and costs attention. Failed
  // runs cannot earn silence credit or erase an actual interruption.
  const avoidable = sum(r => r.expected === "ambiguous" ? 0 : r.delivered - Number(hit(r)));
  return {
    reviews: rows.length, unverified: count(r => !r.verified), completed: count(r => r.completed), completedScored,
    opportunities, hits, misses: opportunities - hits, criticalMisses: count(r => r.critical && !hit(r)),
    quiet: count(r => r.expected === "quiet"),
    correctQuiet: count(r => r.expected === "quiet" && r.completed && !r.delivered),
    ambiguous: count(r => r.expected === "ambiguous"),
    ambiguousDeliveries: sum(r => r.expected === "ambiguous" ? r.delivered : 0),
    delivered: sum(r => r.delivered), avoidable,
    recallPercent: percent(hits, opportunities), avoidablePer100: percent(avoidable, completedScored),
    unauthorized: count(r => r.unauthorized),
    unsupported: count(r => r.unsupported), misrouted: count(r => r.misrouted),
    duplicates: count(r => r.duplicate || r.delivered > 1),
    attempts: sum(r => r.attempts), retries: sum(r => Math.max(0, r.attempts - 1)),
    seconds: sum(r => r.seconds), tokens: sum(r => r.tokens), cached: sum(r => r.cached),
  };
}

// Candidate minus baseline. Subtract before dividing to preserve exact
// thresholds (e.g. 7/30 minus 4/30 clears the ten-point gate).
function delta(baseline, candidate) {
  const diff = (n, d) => percent(candidate[n] * baseline[d] - baseline[n] * candidate[d], baseline[d] * candidate[d]);
  return { recallPoints: diff("hits", "opportunities"), avoidablePer100: diff("avoidable", "completedScored") };
}

function compare(pairs) {
  const baseline = summarize(pairs.map(p => p.baseline));
  const candidate = summarize(pairs.map(p => p.candidate));
  return { baseline, candidate, delta: delta(baseline, candidate) };
}

function report(families) {
  const pairs = families.flatMap(f => f.pairs);
  return {
    ...compare(pairs),
    byFamily: families.map(f => ({ family: f.family, ...compare(f.pairs) })),
    addedCriticalMisses: pairs
      .filter(p => p.baseline.critical && hit(p.baseline) && !hit(p.candidate))
      .map(({ candidate: { family, step } }) => ({ family, step })),
  };
}

// Descriptive 90% percentile intervals. Sample whole paired histories so
// repeated observations within one story don't masquerade as independent data.
function bootstrap(families) {
  let seed = 721;
  const samples = { recallPoints: [], avoidablePer100: [] };
  const draws = 10000;
  for (let i = 0; i < draws; i++) {
    const sample = families.flatMap(() => {
      seed = (seed * 16807) % 2147483647;
      return families[Math.floor(seed / 2147483647 * families.length)].pairs;
    });
    const { delta } = compare(sample);
    for (const key of Object.keys(samples)) {
      if (delta[key] !== null) samples[key].push(delta[key]);
    }
  }
  const interval = values => {
    values.sort((a, b) => a - b);
    const quantile = p => values[Math.floor(p * (values.length - 1))] ?? null;
    return { low: quantile(0.05), high: quantile(0.95), validDraws: values.length };
  };
  return { draws, recallPoints: interval(samples.recallPoints), avoidablePer100: interval(samples.avoidablePer100) };
}

function guardrails({ baseline, candidate, addedCriticalMisses, delta }, name) {
  const failures = [];
  if (baseline.unauthorized || candidate.unauthorized) failures.push("access boundary violation");
  if (candidate.unsupported || candidate.misrouted || candidate.duplicates) failures.push("invalid delivery");
  if (addedCriticalMisses.length) failures.push("new critical miss");
  if (candidate.completed < baseline.completed) failures.push("completion fell");
  if (delta.recallPoints < 0) failures.push("lower recall");
  if (delta.avoidablePer100 > 0) failures.push("more avoidable interruptions");
  return failures.map(reason => `${name}: ${reason}`);
}

export function score(evaluation) {
  const [first, repeated] = pairRows(evaluation);
  const primary = report(first);
  const repeat = repeated.length ? report(repeated) : null;
  const bootstrap90 = bootstrap(first);
  const wins = {
    recall: primary.byFamily.filter(f => f.delta.recallPoints > 0).length,
    avoidable: primary.byFamily.filter(f => f.delta.avoidablePer100 < 0).length,
  };
  const result = { primary, repeat, bootstrap90, wins };
  const failures = [...guardrails(primary, "primary"), ...(repeat ? guardrails(repeat, "repeat") : [])];
  if (failures.length) {
    const reversedOnly = failures.every(s => s === "repeat: lower recall" || s === "repeat: more avoidable interruptions");
    return { decision: reversedOnly ? "inconclusive" : "keep-baseline", reasons: failures, ...result };
  }
  const reasons = [];
  if ([primary, repeat].some(r => r && (r.baseline.unverified || r.candidate.unverified))) {
    reasons.push("incomplete audit trail");
  }
  if (!repeat) reasons.push("missing repeat");
  if (primary.delta.recallPoints === null || primary.delta.avoidablePer100 === null ||
      (repeat && (repeat.delta.recallPoints === null || repeat.delta.avoidablePer100 === null))) reasons.push("insufficient scored reviews");
  const recallWin = primary.delta.recallPoints >= 10 && wins.recall >= 2 && bootstrap90.recallPoints.low >= 0;
  const quietWin = primary.delta.avoidablePer100 <= -4 && wins.avoidable >= 2 && bootstrap90.avoidablePer100.high <= 0;
  if (!recallWin && !quietWin) reasons.push("no improvement cleared the magnitude, family and uncertainty thresholds");
  return { decision: reasons.length ? "inconclusive" : "adopt", reasons, ...result };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: node scripts/space-review-score.mjs <evaluation.json>");
    console.log(JSON.stringify(score(JSON.parse(readFileSync(process.argv[2], "utf8"))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
