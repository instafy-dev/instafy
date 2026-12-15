/** Offline paired trials. Never sends a message or runs a participant's code. */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { cases, gradeCase } from "./agent-choice-cases.mjs";
import { jobUsage } from "./agent-team-eval.mjs";
import { artifactsOf, preflightOf, stripSuggestionsBlock } from "./octo-turn-grade.mjs";

const conditions = {
  auto: "",
  solo: " Work alone without delegating. You may run tools concurrently.",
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

const checkpoint = job => job.agentRole === "lead_continuation" || job.agentRole === "synthesis";

function trialJobs(ordered, lead) {
  // A lead checkpoint may use a different handle. Follow its plan parent,
  // never a peer with a matching handle or an unrelated plan's checkpoint.
  const leads = new Set([lead.id]);
  let final = lead;
  const seen = new Map();
  const replaced = new Set();
  for (const job of ordered) {
    if (checkpoint(job) && leads.has(job.parentJobId)) {
      leads.add(job.id);
      if (job.checkpointKind !== "early_failure") final = job;
    }
    // A rate-limit retry of a continuation carries BOTH links. Only the
    // immediate predecessor in this worker's assignment is superseded.
    const prior = seen.get(job.planRateLimitRetry?.of ?? job.planContinuation?.of ?? job.planUserInputContinuation?.of);
    if (job.agentRole === "worker" && prior?.agentRole === "worker" &&
        job.agentHandle && job.agentHandle === prior.agentHandle &&
        job.parentJobId && job.parentJobId === prior.parentJobId && job.planGroupId === prior.planGroupId) {
      replaced.add(prior.id);
    }
    seen.set(job.id, job);
  }
  // Keep attempts in time and usage, but count each assignment once. Labels
  // are per-trial aliases so the report exposes no account or handle names.
  const agents = new Map();
  const attempts = ordered.map(job => {
    if (job.agentHandle && !agents.has(job.agentHandle)) agents.set(job.agentHandle, agents.size + 1);
    return {
      agent: agents.get(job.agentHandle) ?? null,
      role: job === lead ? "lead" : leads.has(job.id) ? "lead_continuation" : job.agentRole === "worker" ? "worker" : "peer",
      status: job.status === "failed" || job.outcome === "failed" ? "failed"
        : job.status === "completed" ? "completed" : "incomplete",
      superseded: replaced.has(job.id),
    };
  });
  // The job that launched the next group is still a plan, even when its
  // summary looks like an answer. Wait for the linked final checkpoint.
  if (ordered.some(j => j.agentRole === "worker" && j.parentJobId === final.id)) final = null;
  return { final, attempts };
}

export function score({ task, condition, jobs, saved, leadJobId }) {
  plan(task, condition);
  if (!Array.isArray(jobs) || !jobs.length) throw new Error("Provide every job in one attempt.");
  const ordered = [...jobs].sort((a, b) => timestamp(a.createdAt) - timestamp(b.createdAt));
  checkIds(ordered);
  const roots = ordered.filter(j => !j.parentJobId && j.agentRole !== "worker" && !checkpoint(j));
  const lead = leadJobId ? roots.find(j => j.id === leadJobId) : roots.length === 1 ? roots[0] : null;
  if (!lead || !lead.agentHandle) throw new Error("Identify the lead job and its handle.");

  const { final, attempts } = trialJobs(ordered, lead);
  const helpers = ordered.flatMap(j => Array.isArray(j.nativeHelpers) ? j.nativeHelpers : []);
  checkIds(helpers);
  const observed = ordered.every(j => Array.isArray(j.nativeHelpers));
  const started = timestamp(ordered[0].createdAt);
  const ended = Math.max(...ordered.map(j => timestamp(j.completedAt)));
  const elapsedMs = ordered.every(j => timestamp(j.createdAt) <= timestamp(j.leasedAt)
    && timestamp(j.leasedAt) <= timestamp(j.completedAt)) ? ended - started : null;
  const routes = ["direct", "multi_agent_candidate", "write_coordination_required", "cross_chat_lookup", "browser", "browser_then_build"];
  const route = preflightOf(lead)?.route;
  const workers = attempts.filter(a => a.role === "worker" && !a.superseded).length;
  const peers = attempts.filter(a => a.role === "peer").length;
  const assisted = !!(helpers.length || workers || peers);
  const mode = assisted ? "assisted" : observed ? "solo" : "unknown";
  const reply = typeof final?.summary === "string" ? stripSuggestionsBlock(final.summary) : "";
  const checks = gradeCase(task, { reply, saved });
  const correct = Object.values(checks).every(Boolean);
  const unresolvedFailures = attempts.filter(a => a.status === "failed" && !a.superseded).length;
  const completed = !!final && !unresolvedFailures && attempts.every(a => a.status !== "incomplete");
  const followed = condition === "auto" || (condition === "solo" ? mode === "solo"
    : observed && helpers.length === 1 && !workers && !peers);
  const runtimes = ordered.map(j => j.runtimeId);
  return {
    task, condition, mode, route: routes.includes(route) ? route : null,
    checks, correct, completed, followed, elapsedMs,
    passed: completed && correct && followed && mode !== "unknown" && elapsedMs !== null,
    jobs: ordered.length, attempts, unresolvedFailures, workers, peers, nativeHelpers: observed ? helpers.length : null,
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
