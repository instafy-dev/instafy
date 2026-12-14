import test from "node:test";
import assert from "node:assert/strict";
import { files, grade, prompts } from "./agent-team-eval.mjs";

const at = second => new Date(second * 1000).toISOString();
function job(handle, start, end) {
  return {
    status: "completed", agentHandle: handle, runtimeId: "one", leaseAttempts: 1,
    createdAt: at(start), leasedAt: at(start + 2), completedAt: at(end),
    summary: "shipping: 5000 false -> true",
    dispatchTimings: { txMs: 200, committedAt: at(start + 1) },
    artifacts: [{ kind: "ai/task-usage", calls: [{ usage: { input_tokens: 8, cached_input_tokens: 3, output_tokens: 1 } }] }],
  };
}

function attempt() {
  const parent = job("builder", 0, 9);
  const review = job("inspector", 5, 12);
  review.placement = { runtime: "separate", minMemoryMiB: 512 };
  review.runtimeId = "two";
  return {
    jobs: [review, parent], mode: "separate", otherChanges: false,
    saved: { ...files, "elapsed.mjs": "export const minutes = seconds => Math.floor(seconds / 60);\n",
      "storage.mjs": "export const bytes = kib => kib * 1024;\n" },
  };
}

test("all plans use the same exercise and only the owner-ordered request mentions both handles", () => {
  for (const [mode, text] of Object.entries(prompts("alex", "kim"))) {
    assert.deepEqual(text.match(/@\w+/g), mode === "ordered" ? ["@alex", "@kim"] : ["@alex"]);
    for (const filename of Object.keys(files)) assert.ok(text.includes(filename));
    assert.ok(!text.includes("false -> true"));
  }
  assert.equal(prompts("@3Am", "kim").solo, prompts("3am", "kim").solo);
  assert.throws(() => prompts("a".repeat(21), "kim"));
  assert.throws(() => prompts("alex", "Alex"));
  assert.throws(() => prompts("alex @other", "kim"));
});

test("elapsed time counts overlap once, while usage counts both jobs", () => {
  const result = grade(attempt());
  assert.equal(result.passed, true);
  assert.equal(result.elapsedMs, 12000);
  assert.equal(result.secondCreatedMs, 5000);
  assert.equal(result.reviewerLeaseMs, 7000);
  assert.equal(result.reviewerFinishedMs, 12000);
  assert.equal(result.jobs[0].commitToLeaseMs, 1000);
  assert.deepEqual(result.reportedTokens, { input: 16, cached: 6, output: 2 });
  assert.equal(result.jobsWithUsage, 2);
});

test("an absent reviewer, incorrect runtime, task failure or unrelated change cannot pass", () => {
  for (const change of [
    x => x.jobs.shift(), x => x.jobs[0].runtimeId = "one", x => x.jobs[0].placement.minMemoryMiB = 1,
    x => x.jobs[0].agentHandle = "another", x => x.jobs[0].summary = "shipping: 4999 false -> true",
    x => x.jobs[0].status = "failed", x => x.jobs[0].completedAt = null,
    x => x.otherChanges = true, x => x.saved["shipping.mjs"] += " ", x => x.saved["storage.mjs"] = "",
    x => x.saved["elapsed.mjs"] = files["elapsed.mjs"],
  ]) {
    const x = attempt();
    change(x);
    assert.equal(grade(x).passed, false);
  }
});

test("missing receipts and timestamps stay unknown, including on an ordered local-engine follow-up", () => {
  const x = attempt();
  x.mode = "ordered";
  x.jobs[0] = { ...job("inspector", 10, 15), artifacts: [], dispatchTimings: undefined };
  const result = grade(x);
  assert.equal(result.passed, true);
  assert.equal(result.jobsWithUsage, 1);
  assert.equal(result.jobs[1].commitToLeaseMs, null);
  x.jobs[1].artifacts = [];
  assert.equal(grade(x).reportedTokens, null);
});

test("a request for a helper cannot prove that a helper ran", () => {
  const x = attempt();
  x.jobs.shift();
  x.mode = "native";
  assert.equal(grade(x).passed, false);
  x.nativeHelperCount = 2;
  assert.equal(grade(x).passed, false);
  x.nativeHelperCount = 1;
  assert.equal(grade(x).passed, true);
  x.mode = "solo";
  assert.equal(grade(x).passed, false);
  x.nativeHelperCount = 0;
  assert.equal(grade(x).passed, true);
});

test("mixed usage includes cache reads and writes exactly once and tool timings keep no command text", () => {
  const x = attempt();
  x.jobs[0].artifacts = [{ kind: "claude-code/usage", usage: {
    input_tokens: 4, cache_read_input_tokens: 17, cache_creation_input_tokens: 5, output_tokens: 2,
  } }];
  x.jobs[1].artifacts.push({ kind: "agent/turn-timings", commands: [
    { command: "instafy agents capacity --json", startMs: 200, ms: 310 },
    { command: "instafy agents capacity --json && instafy agents list --json", startMs: 760, ms: 460 },
    { command: 'instafy chat "@kim private task" --runtime separate --no-wait', startMs: 2650, ms: 120 },
  ] });
  const result = grade(x);
  assert.deepEqual(result.reportedTokens, { input: 34, cached: 20, output: 3 });
  assert.equal(result.jobsWithUsage, 2);
  assert.deepEqual(result.jobs[0].tools.map(x => x.kind), ["capacity", "capacity+agent-list", "chat"]);
  assert.ok(!JSON.stringify(result).includes("private task"));
});

test("owner-ordered jobs can share a creation time, but the review must wait for success", () => {
  const x = attempt();
  x.mode = "ordered";
  x.jobs[0].createdAt = x.jobs[1].createdAt;
  x.jobs[0].leasedAt = at(10);
  const score = grade(x);
  assert.equal(score.passed, true);
  assert.equal(score.reviewGapMs, 1000);
  assert.equal(score.reviewerLeaseMs, 10000);
  assert.equal(score.reviewerFinishedMs, 12000);
  assert.equal(score.secondCreatedMs, null);
  x.jobs[0].leasedAt = at(7);
  assert.equal(grade(x).passed, false);
  x.jobs[0].leasedAt = at(20);
  assert.equal(grade(x).passed, false);
});

test("an early review has its own completion time and an incomplete local receipt stays unknown", () => {
  const x = attempt();
  x.jobs[0].completedAt = at(8);
  x.jobs[0].artifacts = [{ kind: "claude-code/usage", usage: { cache_read_input_tokens: 17 } }];
  const score = grade(x);
  assert.equal(score.elapsedMs, 9000);
  assert.equal(score.reviewerFinishedMs, 8000);
  assert.equal(score.jobsWithUsage, 1);
  assert.deepEqual(score.reportedTokens, { input: 8, cached: 3, output: 1 });
});
