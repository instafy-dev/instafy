import assert from "node:assert/strict";
import test from "node:test";
import { cases } from "./agent-choice-cases.mjs";
import { plan, score } from "./agent-choice-eval.mjs";

const at = seconds => new Date(seconds * 1000).toISOString();
const reply = "Join us at Willow Hall on Sunday at 14:30 for the Seed Swap! Bring envelopes.";
function job(agentHandle = "sky") {
  return {
    id: agentHandle, agentHandle, summary: reply, status: "completed", createdAt: at(0), leasedAt: at(1),
    completedAt: at(14), leaseAttempts: 1, runtimeId: "private runtime", nativeHelpers: [],
    artifacts: [
      { kind: "agent/routing-preflight", route: "direct", reason: "private note" },
      { kind: "ai/task-usage", calls: [{ usage: { input_tokens: 45, cached_input_tokens: 40, output_tokens: 5 } }] },
    ],
  };
}
const attempt = (jobs, condition = "auto") => ({ jobs, saved: cases.writing.files, task: "writing", condition });

test("matched prompts vary only the delegation instruction", () => {
  for (const [task, item] of Object.entries(cases)) {
    assert.equal(plan(task).prompt, item.prompt);
    // “In parallel” is a research-team routing phrase. Keep the solo control stable.
    assert.equal(
      plan(task, "solo").prompt,
      item.prompt + " Work alone without delegating. You may run tools concurrently.",
    );
    for (const condition of ["auto", "solo", "assisted"]) {
      const fixture = plan(task, condition);
      assert.deepEqual(fixture.files, item.files);
      assert.ok(fixture.prompt.startsWith(item.prompt));
    }
  }
  assert.throws(() => plan("constructor"));
  assert.throws(() => plan("design", "unknown"));
  assert.throws(() => score(attempt([])));
});

test("routing is separate from execution and a verified native child shares its parent's job", () => {
  const parent = job();
  const solo = score(attempt([parent]));
  assert.ok(solo.passed && solo.mode === "solo" && solo.route === "direct");
  assert.equal(solo.usage.total, 50);
  assert.equal(score(attempt([parent], "assisted")).passed, false);
  parent.nativeHelpers = [{ id: "child", usage: { input: 20, cachedInput: 18, output: 4 } }];
  const run = score(attempt([parent], "assisted"));
  assert.equal(run.route, "direct");
  assert.equal(run.mode, "assisted");
  assert.equal(run.usage.total, 74);
  assert.equal(run.nativeHelpers, 1);
  assert.equal(run.jobs, 1);
  assert.equal(run.passed, true);
  assert.equal(score(attempt([parent], "solo")).passed, false);
  assert.doesNotMatch(JSON.stringify(run), /private|Seed Swap|sky/);
});

test("absent traces and missing or nonsensical receipts cannot establish solo execution or full usage", () => {
  const parent = job();
  delete parent.nativeHelpers;
  const unknown = score(attempt([parent]));
  assert.equal(unknown.mode, "unknown");
  assert.equal(unknown.passed, false);
  assert.equal(unknown.usage.total, null);
  parent.nativeHelpers = [{ id: "child" }];
  assert.equal(score(attempt([parent])).usage.total, null);
  parent.nativeHelpers = [{ id: "child", usage: { input: 2, cachedInput: 42, output: 1 } }];
  assert.equal(score(attempt([parent])).usage.total, null);
  parent.artifacts = [];
  assert.equal(score(attempt([parent])).usage.reported, null);
});

test("real jobs, placement and retries count, with elapsed time counted once and only the lead graded", () => {
  const parent = job();
  parent.artifacts[0].route = "multi_agent_candidate";
  assert.equal(score(attempt([parent])).mode, "solo");
  const second = { ...job("sun"), parentJobId: "sky", createdAt: at(1), completedAt: at(19), summary: "Not the final answer.",
    runtimeId: "two", leaseAttempts: 2 };
  const pair = score(attempt([second, parent]));
  assert.equal(pair.peers, 1);
  assert.equal(pair.leaseRetries, 1);
  assert.equal(pair.runtimeCount, 2);
  assert.equal(pair.elapsedMs, 19000);
  assert.equal(pair.usage.total, 100);
  assert.equal(pair.passed, true);
  assert.equal(score(attempt([parent, second], "assisted")).followed, false);
  second.agentRole = "worker";
  const worker = score(attempt([parent, second]));
  assert.equal(worker.workers, 1);
  assert.equal(worker.peers, 0);
  parent.summary = "";
  assert.equal(score(attempt([parent, second])).passed, false);
  const resumed = { ...job(), createdAt: at(20), leasedAt: at(21), completedAt: at(27),
    id: "continued", agentRole: "lead_continuation", parentJobId: "sky" };
  assert.equal(score(attempt([parent, second, resumed])).passed, true);
  second.status = "failed";
  assert.equal(score(attempt([parent, second, resumed])).passed, false);
  second.leasedAt = null;
  assert.equal(score(attempt([parent, second, resumed])).elapsedMs, null);
});

test("malformed helpers and duplicate captures never prove delegation", () => {
  for (const h of [[null], ["I delegated"], [{}], [{ id: "a" }, { id: "a" }]]) {
    assert.throws(() => score(attempt([{ ...job(), nativeHelpers: h }], "assisted")), /distinct/);
  }
  assert.throws(() => score(attempt([job(), job()])), /distinct/);
  const primary = job();
  const peer = { ...job("other"), summary: "A peer's incorrect answer." };
  for (const jobs of [[primary, peer], [peer, primary]]) {
    assert.throws(() => score(attempt(jobs)), /lead job/);
    const result = score({ ...attempt(jobs), leadJobId: primary.id });
    assert.ok(result.passed && result.peers === 1);
  }
});

test("incomplete call receipts don't turn partial usage into a total", () => {
  const primary = job();
  primary.artifacts[1].calls.push({});
  const result = score(attempt([primary]));
  assert.equal(result.usage.total, null);
  assert.equal(result.usage.reported.input, 45);
  primary.artifacts[1].calls.shift();
  assert.equal(score(attempt([primary])).usage.total, null);
});

test("only the user-visible reply counts, excluding trailing suggestion chips", () => {
  const summary = "Out 10:10 | Class 12:10 | Back 14:10 | Total $58";
  const chips = '\n```suggestions\n["Get tickets"]\n```';
  const grade = text => score({ task: "planning", condition: "auto", saved: cases.planning.files,
    jobs: [{ ...job(), summary: text }] });
  assert.equal(grade(summary + chips).passed, true);
  assert.equal(grade(summary + chips + "\nBut actually spend $80.").passed, false);
  assert.equal(grade(chips).checks.answered, false);
});

test("only linked lead checkpoints supersede the opening reply, even when the handle changes", () => {
  const lead = { ...job(), summary: "Planning." };
  const worker = { ...job("sun"), agentRole: "worker", parentJobId: lead.id };
  const report = { ...job("octo"), agentRole: "lead_continuation", parentJobId: lead.id,
    createdAt: at(15), leasedAt: at(16), completedAt: at(20) };
  const result = score(attempt([lead, worker, report]));
  assert.ok(result.passed && result.peers === 0 && result.workers === 1);
  assert.deepEqual(result.attempts.map(a => a.agent), [1, 2, 3]);
  const peer = { ...job(), id: "another", parentJobId: lead.id, createdAt: at(21), leasedAt: at(22), completedAt: at(30) };
  for (const other of [peer, { ...peer, parentJobId: "elsewhere", agentRole: "lead_continuation" }]) {
    assert.equal(score(attempt([lead, worker, other])).correct, false);
    assert.equal(score(attempt([lead, worker, report, { ...other, summary: "Wrong." }])).passed, true);
  }
  const pending = score(attempt([{ ...lead, summary: reply }, worker, { ...report, checkpointKind: "early_failure" }]));
  assert.equal(pending.correct, false);
  assert.equal(pending.completed, false);
  const next = { ...peer, parentJobId: report.id, agentRole: "synthesis", summary: "Wrong." };
  assert.equal(score(attempt([lead, worker, report, next])).correct, false);
});

test("a worker continuation and its retry count once, retaining costs, failures and elapsed time", () => {
  const lead = job();
  const failed = { ...job("sun"), agentRole: "worker", parentJobId: lead.id, planGroupId: "group", status: "failed" };
  const continued = { ...failed, id: "second", planContinuation: { of: failed.id },
    createdAt: at(15), leasedAt: at(16), completedAt: at(22) };
  const retry = { ...continued, id: "third", status: "completed", planRateLimitRetry: { of: continued.id },
    createdAt: at(23), leasedAt: at(25), completedAt: at(31) };
  const report = { ...job("octo"), agentRole: "lead_continuation", parentJobId: lead.id,
    createdAt: at(32), leasedAt: at(34), completedAt: at(42) };
  const grade = last => score(attempt([lead, failed, continued, last, report]));
  const recovered = grade(retry);
  assert.ok(recovered.passed && recovered.completed && recovered.unresolvedFailures === 0);
  assert.equal(recovered.workers, 1);
  assert.equal(recovered.jobs, 5);
  assert.equal(recovered.elapsedMs, 42000);
  assert.equal(recovered.usage.total, 250);
  assert.deepEqual(recovered.attempts.slice(1, 4), [
    { agent: 2, role: "worker", status: "failed", superseded: true },
    { agent: 2, role: "worker", status: "failed", superseded: true },
    { agent: 2, role: "worker", status: "completed", superseded: false },
  ]);
  for (const change of [{ status: "failed" }, { outcome: "failed" }, { agentHandle: "someone-else" },
    { planGroupId: "other" }, { parentJobId: "other" }, { planRateLimitRetry: { of: "missing" } }]) {
    const unresolved = grade({ ...retry, ...change });
    assert.equal(unresolved.unresolvedFailures, 1);
    assert.equal(unresolved.passed, false);
  }
});
