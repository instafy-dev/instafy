import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { prepareJob, request } from "./fixtures.mjs";
import { createStation } from "./jobs.mjs";
import { openTerminal } from "./terminal.mjs";

function setup(t, prepare = prepareJob) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  output.columns = 120;
  let transcript = "";
  output.setEncoding("utf8").on("data", text => { transcript += text; });
  let closed = 0;
  const events = [];
  const station = createStation({
    projectId: "studio", printerId: "bench-01", prepareJob: prepare,
    onChange(receipt) {
      events.push(receipt.state);
      terminal.show(receipt);
    },
  });
  const terminal = openTerminal(station, { input, output, onClose: () => { closed++; } });
  t.after(terminal.close);
  return {
    station, input, events, transcript: () => transcript, closed: () => closed,
    async prepare(plan = request()) {
      const { jobId } = station.start(plan);
      await setImmediate();
      const receipt = station.status(jobId);
      assert.equal(receipt.state, "awaiting_approval");
      return receipt;
    },
  };
}

test("the operator sees the exact dry-run plan, hashes, expiry and estimates", async t => {
  const { prepare, input, transcript } = setup(t, async () => {
    const result = await prepareJob();
    result.mesh.sizeMm[0] = 100.123456789;
    return result;
  });
  const plan = request();
  Object.assign(plan.settings, { scalePermille: 1157, orientation: "on-back", supports: true });
  const { jobId, manifest, expiresAt, digest } = await prepare(plan);
  const { source, mesh, slice } = manifest;
  for (const text of [
    "DRY RUN", "cannot start a physical print", jobId, new Date(expiresAt).toISOString(),
    "studio", source.originId, source.path, source.revision, source.blobOid, source.sha256,
    "bench-01", "fff-pla-dry-run-v1", "250 × 210 × 220 mm", "5 mm", "PLA", "1750 µm", "400 µm",
    "115.7%", "1157‰", "on-back", "100.123456789 × 20 × 80 mm", "200 µm", "15%", "Supports  yes",
    "Copies  1", "Synthetic slicer", "400", "55 g", "1h 2m", mesh.stlSha256, slice.profileSha256, slice.sha256, digest,
  ]) assert.ok(transcript().includes(text), text);
  assert.ok(!transcript().includes(plan.glbBase64));
  input.write("review\n");
  assert.equal(transcript().split(digest).length - 1, 2);
});

test("a replacement clears partial commands and only its exact digest can be decided", async t => {
  const { prepare, station, input, transcript } = setup(t);
  const old = await prepare();
  input.write("approve ");
  const edit = request();
  edit.settings.layerMicrons = 150;
  const { jobId, digest } = await prepare(edit);
  assert.match(transcript(), /Unfinished command discarded/);
  assert.match(transcript(), /Review invalidated/);
  assert.match(transcript(), /150 µm/);
  for (const line of [digest, "approve " + old.digest, "reject " + old.digest, "approve", "yes",
    "approve " + digest.slice(1), "approve  " + digest, "approve " + digest + " "]) {
    input.write(line + "\n");
    assert.equal(station.status(jobId).state, "awaiting_approval");
  }
  input.write("approve " + digest + "\n");
  assert.equal(station.status(jobId).state, "approved");
  input.write("cancel\n");
  assert.equal(station.status(jobId).state, "cancelled");
  const next = await prepare();
  input.write("reject " + next.digest + "\n");
  assert.equal(station.status(next.jobId).state, "rejected");
});

test("quit, interrupt and EOF cancel outstanding work and stop accepting commands", async t => {
  for (const stop of ["quit\n", "\u0003", "EOF"]) {
    const { station, input, events, closed } = setup(t);
    station.start(request());
    if (stop === "EOF") input.end();
    else input.write(stop);
    await setImmediate();
    assert.equal(closed(), 1);
    assert.equal(events.at(-1), "cancelled");
    assert.throws(() => station.start(request()));
  }
});

test("closing the input cannot submit a partial or buffered decision", async t => {
  for (const prefix of ["", "quit\n"]) {
    const { prepare, input, events, closed } = setup(t);
    const { digest } = await prepare();
    input.end(prefix + "approve " + digest + (prefix ? "\n" : ""));
    await setImmediate();
    assert.equal(closed(), 1);
    assert.deepEqual(events, ["preparing", "awaiting_approval", "cancelled"]);
  }
});

test("the station refuses piped decisions and invalid options before serving", () => {
  const script = fileURLToPath(new URL("../../holoprint-station.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, "--project", "studio", "--printer", "bench-01", ...args],
    { input: "approve " + "0".repeat(64) + "\n", encoding: "utf8", timeout: 5000 });
  const piped = run();
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /interactive operator terminal/);
  assert.match(run("--port", "65536").stderr, /port from 1 to 65535/);
  assert.match(run("--printer", "other").stderr, /each option once/);
  assert.match(run("--approve").stderr, /Invalid station options/);
});
