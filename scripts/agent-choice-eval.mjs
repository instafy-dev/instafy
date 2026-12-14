/** Offline paired trials. Never sends a message or runs a participant's code. */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { cases, gradeCase } from "./agent-choice-cases.mjs";
import { jobUsage } from "./agent-team-eval.mjs";
import { artifactsOf, preflightOf } from "./octo-turn-grade.mjs";

const conditions = {
  auto: "",
  solo: " Work alone without delegating. You may run tools in parallel.",
  assisted: " Use one native helper for an independent check. Integrate its findings in your answer.",
};

export function plan(task, condition = "auto") {
  if (!Object.hasOwn(cases, task) || !Object.hasOwn(conditions, condition)) {
    throw new Error("Choose a known task and condition.");
  }
  const { prompt, files } = cases[task];
  return { task, condition, files, prompt: prompt + conditions[condition] };
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const valid = r => r && count(r.input) && count(r.output) && count(r.cachedInput) && r.cachedInput <= r.input;
const timestamp = t => typeof t === "string" ? Date.parse(t) : NaN;

// A native helper shares one controller job. Supply only its incremental
// receipts. Absence of a trace is different from a trace with no helpers.
function usage(jobs, helpers) {
  const roots = jobs.map(jobUsage);
  const complete = jobs.every(j => artifactsOf(j, "ai/task-usage").every(a =>
    Array.isArray(a.calls) && a.calls.length && a.calls.every(c =>
      count(c?.usage?.input_tokens) && count(c?.usage?.output_tokens))));
  const receipts = [...roots, ...helpers.map(h => h?.usage)].filter(valid);
  const reported = receipts.reduce((sum, r) => ({
    input: sum.input + r.input, cachedInput: sum.cachedInput + r.cachedInput, output: sum.output + r.output,
  }), { input: 0, cachedInput: 0, output: 0 });
  return {
    jobsReporting: roots.filter(valid).length,
    helpersReporting: helpers.filter(h => valid(h?.usage)).length,
    reported: receipts.length ? reported : null,
    total: complete && receipts.length === jobs.length + helpers.length && jobs.every(j => Array.isArray(j.nativeHelpers))
      ? reported.input + reported.output : null,
  };
}

function checkIds(records) {
  const keys = new Set();
  for (const record of records) {
    if (typeof record?.id !== "string" || !record.id.trim() || keys.has(record.id)) {
      throw new Error("Provide a distinct verified ID for each job and each helper.");
    }
    keys.add(record.id);
  }
}

export function score({ task, condition, jobs, saved, leadJobId }) {
  plan(task, condition);
  if (!Array.isArray(jobs) || !jobs.length) throw new Error("Provide every job in one attempt.");
  const ordered = [...jobs].sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt));
  checkIds(ordered);
  const roots = ordered.filter(j => !j.parentJobId && j.agentRole !== "worker");
  const lead = leadJobId ? roots.find(j => j.id === leadJobId) : roots.length === 1 ? roots[0] : null;
  if (!lead || !lead.agentHandle) throw new Error("Identify the lead job and its handle.");

  // A peer can finish last without its response ever reaching the lead.
  const final = ordered.findLast(j => j.agentRole !== "worker" && j.agentHandle === lead.agentHandle
    && (j.planContinuation || j.parentJobId || j.id === lead.id));
  const helpers = ordered.flatMap(j => Array.isArray(j.nativeHelpers) ? j.nativeHelpers : []);
  checkIds(helpers);
  const observed = ordered.every(j => Array.isArray(j.nativeHelpers));
  const started = timestamp(ordered[0].createdAt);
  const ended = Math.max(...ordered.map(j => timestamp(j.completedAt)));
  const elapsedMs = ordered.every(j => timestamp(j.createdAt) <= timestamp(j.leasedAt)
    && timestamp(j.leasedAt) <= timestamp(j.completedAt)) ? ended - started : null;
  const routes = ["direct", "multi_agent_candidate", "write_coordination_required", "cross_chat_lookup", "browser", "browser_then_build"];
  const route = preflightOf(lead)?.route;
  const workers = ordered.filter(j => j.agentRole === "worker").length;
  const peers = ordered.filter(j => j !== lead && j.agentRole !== "worker"
    && (j.agentHandle !== lead.agentHandle || (!j.planContinuation && !j.parentJobId))).length;
  const assisted = !!(helpers.length || workers || peers);
  const mode = assisted ? "assisted" : observed ? "solo" : "unknown";
  const checks = gradeCase(task, { reply: final?.summary, saved });
  const correct = Object.values(checks).every(Boolean);
  const completed = ordered.every(j => j.status === "completed");
  const followed = condition === "auto" || (condition === "solo" ? mode === "solo"
    : observed && helpers.length === 1 && !workers && !peers);
  const runtimes = ordered.map(j => j.runtimeId);
  return {
    task, condition, mode, route: routes.includes(route) ? route : null,
    checks, correct, completed, followed, elapsedMs,
    passed: completed && correct && followed && mode !== "unknown" && elapsedMs !== null,
    jobs: ordered.length, workers, peers, nativeHelpers: observed ? helpers.length : null,
    runtimeCount: runtimes.every(Boolean) ? new Set(runtimes).size : null,
    leaseRetries: ordered.every(j => count(j.leaseAttempts)) ?
      ordered.reduce((sum, j) => sum + Math.max(0, j.leaseAttempts - 1), 0) : null,
    usage: usage(ordered, helpers),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, task, condition] = process.argv.slice(2);
  if (command === "plan") console.log(JSON.stringify(plan(task, condition), null, 2));
  else if (command === "grade") {
    const result = score(JSON.parse(readFileSync(0, "utf8")));
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 1;
  } else {
    console.error("Usage: node scripts/agent-choice-eval.mjs plan <task> [auto|solo|assisted] | grade < attempt.json");
    process.exitCode = 2;
  }
}
