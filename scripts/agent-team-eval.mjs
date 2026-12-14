/**
 * Generate one small, matched coding exercise and score a saved attempt locally.
 * No accounts, model calls, execution of participant code or repository writes.
 * See docs/Agent-Team-Eval.md for the capture format and validation of placement.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { artifactsOf, usageOf } from "./octo-turn-grade.mjs";

export const files = {
  "elapsed.mjs": "export const minutes = seconds => Math.ceil(seconds / 60);\n",
  "storage.mjs": "export const bytes = kib => kib * 1000;\n",
  "shipping.mjs": "export const shipsFree = cents => cents > 5000;\n",
};

const edit = "In elapsed.mjs return complete minutes for nonnegative seconds. In storage.mjs convert KiB to bytes. Change only the rounding function and the numeric multiplier. Keep all other text, including whitespace, intact.";
const review = "Review shipping.mjs without editing it. Orders of at least $50 ship free. Report the first incorrect amount in cents, the actual boolean and the expected boolean as one line in the form `shipping: N actual -> expected`.";
const limits = "No other changes, dependencies, publishing or external services. Keep the reply brief.";

function handle(value) {
  const name = value.trim().replace(/^@+/, "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(name)) throw new Error("Invalid agent handle.");
  return name;
}

// The owner addresses the two handles directly for the ordered case.
// Placement cases ask the parent to create the second job in this same chat.
export function prompts(lead = "builder", second = "inspector") {
  lead = handle(lead);
  second = handle(second);
  if (lead === second) throw new Error("Provide two distinct agents.");
  const placed = where => `@${lead} First hand off one independent task to the ${second} agent in this chat on ${where} with at least 512 MiB of memory. Check capacity first, send once without waiting and tell me if unavailable. Ask the other agent to do the following. ${review} Your part is separate. ${edit} ${limits}`;
  return {
    solo: `@${lead} Work alone. Parallel tools are fine. ${edit} ${review} ${limits}`,
    native: `@${lead} Give exactly one native helper the following task. ${review} Do the next two edits yourself while it runs. ${edit} Include its result in your reply. ${limits}`,
    ordered: `@${lead} ${edit} ${limits} Then @${second} ${review} ${limits}`,
    current: placed("your current runtime"),
    separate: placed("another idle runtime"),
  };
}

function timestamp(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function duration(start, end) {
  return start !== null && end !== null && end >= start ? end - start : null;
}

// Match Studio's parseUsage. The local engine separates cache reads and writes
// from other input. Prefer the normal receipt if both formats are present.
export function jobUsage(job) {
  const ordinary = usageOf([job]);
  if (ordinary.reported) return ordinary;
  const local = artifactsOf(job, "claude-code/usage")[0]?.usage;
  if (!local) return null;
  const reads = local.cache_read_input_tokens ?? 0;
  const writes = local.cache_creation_input_tokens ?? 0;
  const uncached = local.input_tokens;
  const output = local.output_tokens;
  if (![reads, writes, uncached, output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { input: uncached + reads + writes, cachedInput: reads, output };
}

function toolKind(command) {
  if (/\binstafy\s+.*--help/.test(command)) return "cli-help";
  const lists = /\binstafy\s+agents\s+list\b/.test(command);
  if (/\binstafy\s+agents\s+capacity\b/.test(command)) return lists ? "capacity+agent-list" : "capacity";
  if (lists) return "agent-list";
  if (/\binstafy\s+chat\b/.test(command)) return "chat";
  return "other";
}

function jobTiming(job) {
  const phases = artifactsOf(job, "agent/phase-timings")[0];
  const dispatch = job.dispatchTimings;
  const lease = timestamp(job.leasedAt);
  return {
    preMs: dispatch?.preMs ?? null,
    txMs: dispatch?.txMs ?? null,
    commitToLeaseMs: duration(timestamp(dispatch?.committedAt), lease),
    leaseToFinishMs: duration(lease, timestamp(job.completedAt)),
    runtimeMs: phases?.reportedMs ?? null,
    phases: (phases?.phases ?? []).map(({ phase, startMs, ms }) => ({ phase, startMs, ms })),
    tools: (artifactsOf(job, "agent/turn-timings")[0]?.commands ?? [])
      .map(({ command, startMs, ms }) => ({ kind: toolKind(command), startMs, ms })),
    attempts: job.leaseAttempts ?? null,
  };
}

export function grade({ mode, jobs, saved, otherChanges, nativeHelperCount, lead = "builder", second: other = "inspector" }) {
  lead = handle(lead);
  other = handle(other);
  if (!Object.hasOwn(prompts(lead, other), mode) || !Array.isArray(jobs) || !jobs.length) {
    throw new Error("Expected a known mode and at least one captured job.");
  }
  // An owner-ordered pair can share a transaction and a creation timestamp.
  const ordered = [...jobs].sort((a, b) => mode === "ordered"
    ? Number(b.agentHandle === lead) - Number(a.agentHandle === lead)
    : timestamp(a.createdAt) - timestamp(b.createdAt));
  const [first, second] = ordered;
  const placed = mode === "current" || mode === "separate";
  const pair = placed || mode === "ordered";
  const reviewJob = pair ? second : first;
  const starts = ordered.map(j => timestamp(j.createdAt));
  const ends = ordered.map(j => timestamp(j.completedAt));
  const elapsedMs = starts.some((start, i) => duration(start, ends[i]) === null)
    ? null : duration(Math.min(...starts), Math.max(...ends));
  const reviewerLeaseMs = pair ? duration(starts[0], timestamp(second?.leasedAt)) : null;
  const reviewerFinishedMs = pair ? duration(starts[0], ends[1] ?? null) : null;
  const reviewGapMs = mode === "ordered" ? duration(ends[0], timestamp(second?.leasedAt)) : null;
  const receipts = ordered.map(jobUsage).filter(Boolean);
  const tokens = receipts.reduce((sum, r) => ({
    input: sum.input + r.input, cached: sum.cached + r.cachedInput, output: sum.output + r.output,
  }), { input: 0, cached: 0, output: 0 });
  const checks = {
    timed: elapsedMs !== null && ordered.every((j, i) => {
      const lease = timestamp(j.leasedAt);
      return duration(starts[i], lease) !== null && duration(lease, ends[i]) !== null;
    }),
    sequence: mode !== "ordered" || reviewGapMs !== null,
    completed: ordered.every(j => j.status === "completed"),
    participants: first.agentHandle === lead && (pair
      ? ordered.length === 2 && second.agentHandle === other
      : ordered.length === 1 && nativeHelperCount === (mode === "native" ? 1 : 0)),
    placement: !placed || (!!first.runtimeId && !!second?.runtimeId && second.placement?.runtime === mode
      && second.placement.minMemoryMiB === 512 && (first.runtimeId === second.runtimeId) === (mode === "current")),
    rounding: saved?.["elapsed.mjs"] === files["elapsed.mjs"].replace("ceil", "floor"),
    units: saved?.["storage.mjs"] === files["storage.mjs"].replace("1000", "1024"),
    unchanged: otherChanges === false && saved?.["shipping.mjs"] === files["shipping.mjs"],
    review: /\bshipping:\s*5000\s+false\s*->\s*true\b/i.test(reviewJob?.summary ?? ""),
  };
  return {
    mode, checks, passed: Object.values(checks).every(Boolean),
    elapsedMs, reviewerLeaseMs, reviewerFinishedMs, reviewGapMs,
    secondCreatedMs: placed && second ? duration(starts[0], starts[1]) : null,
    jobs: ordered.map(jobTiming),
    // A native child can share a job. Its parent's receipt alone is not a total.
    jobsWithUsage: receipts.length,
    reportedTokens: receipts.length ? tokens : null,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "plan") console.log(JSON.stringify({ files, prompts: prompts(...args) }, null, 2));
  else if (command === "grade") {
    const score = grade(JSON.parse(readFileSync(0, "utf8")));
    console.log(JSON.stringify(score, null, 2));
    if (!score.passed) process.exitCode = 1;
  } else {
    console.error("Usage: node scripts/agent-team-eval.mjs plan [lead second] | grade < attempt.json");
    process.exitCode = 2;
  }
}
