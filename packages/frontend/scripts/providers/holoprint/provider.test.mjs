import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { createProviderHostClient } from "@instafy/provider-client";
import { fixture, request, prepareJob } from "./fixtures.mjs";
import { createStation } from "./jobs.mjs";
import { startStationHost } from "./provider.mjs";

const projectId = "project-1";
const origin = "http://127.0.0.1:5173";
const scope = { initialization: { projectId } };

async function setup(t, allowedOrigin, config = { prepareJob }) {
  const station = createStation({ projectId, printerId: "bench-01", ...config });
  const server = startStationHost(station, { port: 0, origin: allowedOrigin });
  await once(server, "listening");
  t.after(() => {
    station.close();
    server.close();
    server.closeAllConnections();
  });
  assert.equal(server.address().address, "127.0.0.1");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const client = createProviderHostClient({ baseUrl });
  const call = (tool, args, options = scope) => client.callProviderTool("holoprint", "instafy.holoprint." + tool, args, options);
  return { station, client, call, baseUrl };
}

test("the opt-in host exposes only dry-run tools and a synthetic printer profile", async t => {
  const { client, baseUrl } = await setup(t);
  const { providers } = await client.listProviders();
  assert.deepEqual(providers.map(p => p.id), ["holoprint"]);
  const { provider } = await client.discoverProvider("holoprint");
  assert.deepEqual(provider.tool_surfaces.map(tool => tool.id), ["prepare", "status", "cancel", "finish"].map(t => "instafy.holoprint." + t));
  assert.deepEqual(providers[0].toolIds, provider.tool_surfaces.map(tool => tool.id));
  const { value } = await client.readProviderResource("holoprint", provider.resources[0].uri);
  assert.equal(value.printer.id, "bench-01");
  assert.equal(value.dryRun, true);
  assert.equal(JSON.stringify(value).includes(projectId), false);
  await assert.rejects(client.readProviderResource("holoprint", "instafy://holoprint/jobs"), /Unknown/);
  assert.equal((await fetch(baseUrl + "/providers", { headers: { origin } })).status, 403);
});

test("only the chosen origin and project can initiate a browser review", async t => {
  const { call, baseUrl } = await setup(t, origin);
  const probe = header => fetch(baseUrl + "/providers/holoprint/tools/call", {
    method: "OPTIONS", headers: { origin: header },
  });
  assert.equal((await probe(origin)).headers.get("access-control-allow-origin"), origin);
  assert.equal((await probe("http://localhost:5173")).status, 403);
  await assert.rejects(call("prepare", request(), {}), /project/);
  await assert.rejects(call("prepare", request(), { initialization: { projectId: "other" } }), /project/);
  await assert.rejects(call("prepare", { ...request(), approved: true }), /fields/);
  await assert.rejects(call("prepare", { ...request(), url: "file:///example.glb" }), /fields/);
});

test("HTTP can request and consume a review, only a local decision can approve it", async t => {
  const { call, station } = await setup(t);
  const first = await call("prepare", request());
  const { jobId } = first.value;
  assert.equal(first.value.state, "preparing");
  assert.equal(first.executionContext.artifactRefs[0].metadata.jobId, jobId);
  const review = (await call("status", { jobId })).value;
  assert.equal(review.state, "awaiting_approval");
  assert.equal(review.manifest.source.projectId, projectId);
  assert.equal(JSON.stringify(review).includes(request().glbBase64), false);
  const { digest } = review;
  const args = { jobId, digest, request: request() };
  for (const name of ["approve", "reject", "print", "decide", "send", "constructor"]) {
    await assert.rejects(call(name, args), /Unknown dry-run tool/);
  }
  await assert.rejects(call("status", { jobId }, {}), /project/);
  await assert.rejects(call("finish", args), /operator/);
  station.decide(jobId, digest, "approve");
  const result = await call("finish", args);
  assert.deepEqual(result.value.manifest, review.manifest);
  assert.equal(result.value.state, "completed");
  assert.equal(result.value.dryRun, true);
  assert.equal(JSON.stringify(result).includes("synthetic slice"), false);
  await assert.rejects(call("finish", args), /operator/);
  const second = (await call("prepare", request())).value;
  assert.equal((await call("cancel", { jobId: second.jobId })).value.state, "cancelled");
});

async function withWorker(t, input) {
  const events = new EventEmitter();
  const { station, call } = await setup(t, undefined, {
    onChange: receipt => {
      if (receipt.state !== "preparing") events.emit("checked", receipt);
    },
  });
  const checked = once(events, "checked");
  const { jobId } = (await call("prepare", input)).value;
  const [receipt] = await checked;
  assert.deepEqual((await call("status", { jobId })).value, receipt);
  return { station, call, receipt };
}

test("the worker rejects an out-of-bounds model before invoking a native binary", async t => {
  const input = request(fixture());
  input.settings.scalePermille = 3000;
  const { receipt } = await withWorker(t, input);
  assert.equal(receipt.state, "failed");
  assert.match(receipt.error, /bed or edge clearance/);
  assert.equal(receipt.digest, undefined);
});

test("Linux provider from a binary GLB through the real slicer to a single-use receipt", {
  skip: process.env.INSTAFY_TEST_PRUSA !== "1",
}, async t => {
  const input = request(fixture());
  input.settings.orientation = "on-back";
  input.settings.scalePermille = 300;
  const { station, call, receipt } = await withWorker(t, input);
  assert.equal(receipt.state, "awaiting_approval", receipt.error);
  const { manifest, jobId, digest } = receipt;
  assert.deepEqual(manifest.mesh.sizeMm, [30, 24, 6]);
  assert.equal(manifest.slice.engine, "PrusaSlicer 2.9.2");
  assert.ok(manifest.slice.layers > 0);
  station.decide(jobId, digest, "approve");
  const args = { jobId, digest, request: input };
  const { value } = await call("finish", args);
  assert.equal(value.state, "completed");
  assert.equal(value.digest, digest);
  await assert.rejects(call("finish", args), /operator/);
});
