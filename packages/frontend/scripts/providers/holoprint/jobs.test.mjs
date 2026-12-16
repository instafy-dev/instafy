import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fixture, prepareJob, request } from "./fixtures.mjs";
import { createStation, prepareDryRun } from "./jobs.mjs";
import { fingerprint, MAX_GLB, readRequest, sha256 } from "./request.mjs";

function open(t, options = {}) {
  const station = createStation({ projectId: "studio", printerId: "bench-01", prepareJob, ...options });
  t.after(() => station.close());
  return station;
}

function delayed(t, now) {
  const tasks = [], events = [];
  const station = open(t, {
    now,
    onChange: event => events.push(event),
    prepareJob: (bytes, _, signal) => new Promise((resolve, reject) => tasks.push({ bytes, signal, resolve, reject })),
  });
  return { station, tasks, events };
}

async function review(station, input = request()) {
  const { jobId, state } = station.start(input);
  assert.equal(state, "preparing");
  await setImmediate();
  const receipt = station.status(jobId);
  assert.equal(receipt.state, "awaiting_approval");
  return receipt;
}

function closed(station, { jobId, digest }, state) {
  const read = () => station.status(jobId);
  assert.equal(read().state, state);
  assert.throws(() => station.decide(jobId, digest, "approve"));
  assert.throws(() => station.finish(jobId, digest, request()));
  assert.throws(() => station.cancel(jobId));
  assert.equal(read().state, state);
}

test("immutable request, events and receipts bind one exact dry run with no re-slice or replay", async t => {
  const events = [];
  let calls = 0;
  const station = open(t, {
    onChange: receipt => events.push(receipt),
    prepareJob: async () => { calls++; return prepareJob(); },
  });
  const input = request();
  const handle = station.start(input);
  const { jobId, expiresAt } = handle;
  handle.state = "approved";
  input.settings.scalePermille = 2000;
  input.source.path = "other.glb";
  assert.throws(() => station.decide(jobId, "", "approve"));
  await setImmediate();
  const { plan } = readRequest(request(), station.projectId, station.printer);
  const { mesh, report } = await prepareJob();
  const manifest = { version: 1, jobId, dryRun: true, expiresAt, ...plan, mesh, slice: report };
  const digest = fingerprint(manifest);
  const receipt = station.status(jobId);
  assert.deepEqual(receipt, { jobId, dryRun: true, expiresAt, state: "awaiting_approval", manifest, digest });
  receipt.manifest.printer.bedMm[0] = 999;
  events.at(-1).manifest.mesh.sizeMm[0] = 777;
  assert.deepEqual(station.status(jobId).manifest, manifest);
  assert.throws(() => station.finish(jobId, digest, request()));
  assert.throws(() => station.decide(jobId, digest, "accept"));
  const approval = station.decide(jobId, digest, "approve");
  approval.manifest.settings.layerMicrons = 150;
  assert.throws(() => station.decide(jobId, digest, "approve"));
  const done = station.finish(jobId, digest, request());
  assert.deepEqual(done, { jobId, dryRun: true, expiresAt, state: "completed", manifest, digest });
  closed(station, done, "completed");
  assert.deepEqual(events.map(e => e.state), ["preparing", "awaiting_approval", "approved", "completed"]);
  assert.equal(calls, 1);
});

test("the deadline still applies while verifying the slice and source", async t => {
  for (const phase of ["approve", "finish"]) {
    let time = 0;
    const station = open(t, { now: () => time++ });
    const job = await review(station);
    const approve = () => station.decide(job.jobId, job.digest, "approve");
    if (phase === "finish") approve();
    time = job.expiresAt - 1;
    assert.throws(phase === "approve" ? approve : () => station.finish(job.jobId, job.digest, request()), /expired/);
    closed(station, job, "expired");
  }
});

test("operator rejection and cancellation before or after approval are terminal", async t => {
  const station = open(t);
  for (const action of ["reject", "cancel", "approve then cancel"]) {
    const job = await review(station);
    if (action === "approve then cancel") station.decide(job.jobId, job.digest, "approve");
    if (action === "reject") station.decide(job.jobId, job.digest, "reject");
    else station.cancel(job.jobId);
    closed(station, job, action === "reject" ? "rejected" : "cancelled");
  }
});

test("operator sessions cannot share decisions, even for the same project and printer", async t => {
  const first = open(t), second = open(t);
  const { jobId, digest } = await review(first);
  first.decide(jobId, digest, "approve");
  assert.throws(() => second.finish(jobId, digest, request()), /unknown/i);
  first.close();
  assert.throws(() => first.finish(jobId, digest, request()), /unknown/i);
  const replacement = await review(second);
  assert.notEqual(replacement.digest, digest);
  assert.throws(() => second.decide(replacement.jobId, digest, "approve"));
  closed(second, replacement, "invalidated");
});

test("a revised source, model, scale, settings or printer consumes the approval without completing", async t => {
  const station = open(t);
  for (const change of [
    r => r.source.originId = "other",
    r => r.source.path = "models/other.glb",
    r => r.source.revision = "b".repeat(40),
    r => Object.assign(r, request(Buffer.from("different valid blob"))),
    r => r.source.blobOid = "c".repeat(40),
    r => r.settings.scalePermille = 1250,
    r => r.settings.orientation = "on-back",
    r => r.settings.layerMicrons = 150,
    r => r.settings.infillPercent = 25,
    r => r.settings.supports = true,
    r => r.printerId = "bench-02",
  ]) {
    const job = await review(station);
    station.decide(job.jobId, job.digest, "approve");
    const updated = request();
    change(updated);
    assert.throws(() => station.finish(job.jobId, job.digest, updated), String(change));
    closed(station, job, "invalidated");
  }
});

test("a new review supersedes the old one even when it was approved for identical input", async t => {
  const station = open(t);
  const job = await review(station);
  station.decide(job.jobId, job.digest, "approve");
  const next = await review(station);
  closed(station, job, "invalidated");
  assert.throws(() => station.finish(next.jobId, next.digest, request()));
  assert.equal(station.status(next.jobId).state, "awaiting_approval");
});

test("tampering with the slice invalidates the review at decision and at consumption", async t => {
  for (const approved of [false, true]) {
    const result = await prepareJob();
    const station = open(t, { prepareJob: async () => result });
    const job = await review(station);
    const approve = () => station.decide(job.jobId, job.digest, "approve");
    if (approved) approve();
    result.bytes[0] ^= 1;
    assert.throws(approved ? () => station.finish(job.jobId, job.digest, request()) : approve, /slice changed/i);
    closed(station, job, "invalidated");
  }
});

test("expiry is enforced at the exact deadline during review and after approval", async t => {
  let now = 123;
  const station = open(t, { now: () => now });
  for (const approved of [false, true]) {
    const job = await review(station);
    assert.equal(job.expiresAt, now + 600000);
    now = job.expiresAt - 1;
    if (approved) station.decide(job.jobId, job.digest, "approve");
    else assert.equal(station.status(job.jobId).state, "awaiting_approval");
    now++;
    if (approved) assert.throws(() => station.finish(job.jobId, job.digest, request()));
    else assert.throws(() => station.decide(job.jobId, job.digest, "approve"));
    closed(station, job, "expired");
  }
});

test("cancelled, expired and superseded preparation aborts and ignores late success or failure", async t => {
  for (const state of ["cancelled", "expired", "invalidated"]) {
    for (const failed of [false, true]) {
      let now = 0;
      const { station, tasks, events } = delayed(t, () => now);
      const job = station.start(request());
      if (state === "cancelled") station.cancel(job.jobId);
      if (state === "invalidated") station.start(request());
      if (state === "expired") now = job.expiresAt;
      if (failed) tasks[0].reject(new Error("Late failure."));
      else tasks[0].resolve(await prepareJob());
      await setImmediate();
      assert.deepEqual(events.filter(e => e.jobId === job.jobId).map(e => e.state), ["preparing", state]);
      assert.equal(tasks[0].signal.aborted, true);
      assert.equal(station.status(job.jobId).manifest, undefined);
      closed(station, job, state);
    }
  }
});

test("a burst queues only the last replacement, waits for cleanup and drops pending work on close", async t => {
  const { station, tasks, events } = delayed(t);
  const first = station.start(request());
  const burst = Array.from({ length: 36 }, (_, i) => station.start(request(Buffer.from("part " + i))));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].signal.aborted, true);
  assert.throws(() => station.status(first.jobId), /unknown/i);
  assert.equal(station.status(burst.at(-2).jobId).state, "invalidated");
  tasks[0].resolve(await prepareJob());
  await setImmediate();
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].bytes.toString(), "part 35");
  assert.equal(station.status(burst.at(-1).jobId).state, "preparing");
  const waiting = station.start(request());
  station.close();
  assert.equal(tasks[1].signal.aborted, true);
  assert.equal(events.at(-1).jobId, waiting.jobId);
  assert.equal(events.at(-1).state, "cancelled");
  const count = events.length;
  tasks[1].resolve(await prepareJob());
  await setImmediate();
  assert.equal(events.length, count);
  assert.equal(tasks.length, 2);
  assert.throws(() => station.start(request()), /closed/i);
});

test("a queued replacement that expired before cleanup never starts work", async t => {
  let now = 0;
  const { station, tasks } = delayed(t, () => now);
  station.start(request());
  const waiting = station.start(request());
  now = waiting.expiresAt;
  tasks[0].resolve(await prepareJob());
  await setImmediate();
  assert.equal(tasks.length, 1);
  closed(station, waiting, "expired");
});

test("a local inspection can refuse the prepared slice before any decision", {
  skip: process.env.INSTAFY_TEST_PRUSA !== "1" && "Requires Linux with PrusaSlicer 2.9.2 and prlimit",
}, async t => {
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  const station = open(t, {
    async prepareJob(bytes, plan, signal) {
      const result = await prepareDryRun(bytes, plan, signal);
      assert.equal(sha256(result.bytes), result.report.sha256);
      assert.deepEqual(result.mesh.sizeMm, [30, 24, 6]);
      throw new Error("Local inspection failed.");
    },
    onChange(receipt) {
      if (receipt.state !== "preparing") settle(receipt);
    },
  });
  const input = request(fixture());
  Object.assign(input.settings, { orientation: "on-back", scalePermille: 300 });
  const job = station.start(input);
  const failure = await settled;
  assert.equal(failure.error, "Local inspection failed.");
  assert.equal(failure.digest, undefined);
  assert.equal(failure.manifest, undefined);
  closed(station, job, "failed");
});

test("a corner through the opposite wall fails in the real worker before review", { timeout: 10_000 }, async t => {
  // A closed, consistently wound box with positive volume. PrusaSlicer 2.9.2
  // can slice it without warnings even with corner 6 through the bottom.
  const box = fixture({
    points: [
      [0, 0, 0], [0.1, 0, 0], [0.1, 0.08, 0], [0, 0.08, 0],
      [0, 0, 0.02], [0.1, 0, 0.02], [0.065, 0.03, -0.005], [0, 0.08, 0.02],
    ],
    triangles: [
      [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
      [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
    ],
  });
  const events = [];
  let done;
  const settled = new Promise(resolve => { done = resolve; });
  const station = open(t, { prepareJob: undefined, onChange(receipt) {
    events.push(receipt.state);
    if (receipt.state !== "preparing") done(receipt);
  } });
  const input = request(box);
  input.settings.supports = true;
  const job = station.start(input);
  const failure = await settled;
  assert.deepEqual(events, ["preparing", "failed"]);
  assert.equal(failure.error, "Model surfaces intersect. Repair the mesh before preparing a print.");
  assert.equal(failure.digest, undefined);
  assert.equal(failure.manifest, undefined);
  closed(station, job, "failed");
});

test("slicing failures close the review without exposing local file paths", async t => {
  const station = open(t, { prepareJob: async () => { throw new Error("Cannot read /tmp/private/profile.ini"); } });
  const job = station.start(request());
  await setImmediate();
  const failed = station.status(job.jobId);
  assert.ok(failed.error && !failed.error.includes("private"));
  assert.equal(failed.manifest, undefined);
  closed(station, job, "failed");
});

test("invalid inputs and a mismatched Git blob never reach the slicer or displace a valid review", async t => {
  let calls = 0;
  const station = open(t, { prepareJob: () => { calls++; return prepareJob(); } });
  const job = await review(station);
  for (const change of [
    r => r.command = "custom",
    r => r.printerId = "bench-02",
    r => r.settings.profile = "custom",
    r => delete r.settings.quantity,
    r => r.settings.quantity = 2,
    r => r.settings.scalePermille = 99,
    r => r.settings.scalePermille = 3001,
    r => r.settings.scalePermille = 100.5,
    r => r.settings.orientation = "sideways",
    r => r.settings.layerMicrons = 123,
    r => r.settings.infillPercent = 90,
    r => r.settings.supports = "true",
    r => r.source.path = "../arch.glb",
    r => r.source.path = "/arch.glb",
    r => r.source.path = "models/arch.stl",
    r => r.source.revision = "main",
    r => r.source.blobOid = "0".repeat(40),
    r => r.glbBase64 += "\n",
    r => r.glbBase64 = "A".repeat(MAX_GLB / 3 * 4 + 4),
  ]) {
    const input = request();
    change(input);
    assert.throws(() => station.start(input), String(change));
  }
  assert.deepEqual(station.status(job.jobId), job);
  assert.equal(calls, 1);
});
