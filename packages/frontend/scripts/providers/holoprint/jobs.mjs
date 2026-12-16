import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { fingerprint, identifier, printerProfile, readRequest, requireThat, sha256 } from "./request.mjs";
import { sliceStl } from "./slicer.mjs";

const TTL = 10 * 60 * 1000;
const active = new Set(["preparing", "awaiting_approval", "approved"]);

function geometry(bytes, settings, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./geometry-worker.mjs", import.meta.url), {
      workerData: { bytes, settings }, resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    const stop = () => void worker.terminate();
    const timeout = setTimeout(stop, 30_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      reject(new Error("Geometry check stopped or exceeded the time limit."));
    });
  });
}

export async function prepareDryRun(bytes, plan, signal) {
  const { stl, sizeMm, components, triangles, volumeMm3 } = await geometry(bytes, plan.settings, signal);
  const { bedMm, edgeClearanceMm } = plan.printer;
  requireThat(sizeMm.every((size, axis) => size <= bedMm[axis] - (axis === 2 ? 0 : 2 * edgeClearanceMm)),
    "The model exceeds the bed or edge clearance. Reduce the scale or change orientation.");
  requireThat(components === 1, "Separate shells require an operator to check the model before slicing.");
  const output = await sliceStl(stl, plan, signal);
  return { ...output, mesh: { sizeMm, triangles, components, volumeMm3, stlSha256: sha256(stl) } };
}

// One operator and one review slot per station. The tool registration has no
// reference to decide(). Nothing in this process can dispatch to a printer.
export function createStation({ projectId, printerId, onChange = () => {}, prepareJob = prepareDryRun, now = Date.now }) {
  requireThat(identifier(projectId), "Choose a project ID.");
  const printer = printerProfile(printerId);
  let current;
  let closed = false;
  let running = false;
  let next;
  const records = new Map();

  function snapshot(job) {
    return structuredClone(job.receipt);
  }

  function transition(job, state, error) {
    job.receipt.state = state;
    if (error) job.receipt.error = error;
    if (!active.has(state)) {
      if (next?.job === job) next = undefined;
      job.controller.abort();
      clearTimeout(job.timer);
      job.bytes = undefined;
    }
    onChange(snapshot(job));
  }

  function stateOf(job) {
    if (active.has(job.receipt.state) && now() >= job.receipt.expiresAt) transition(job, "expired");
    return job.receipt.state;
  }

  function lookup(id) {
    const job = records.get(id);
    requireThat(job, "Unknown or expired review. Prepare a new dry run.");
    stateOf(job);
    return job;
  }

  // Wait for a cancelled worker and its temporary files to be gone before
  // starting its replacement. A burst can retain at most one waiting model.
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (next) {
        const { job, bytes, plan } = next;
        next = undefined;
        if (stateOf(job) !== "preparing") continue;
        const { jobId, expiresAt } = job.receipt;
        try {
          const result = await prepareJob(bytes, plan, job.controller.signal);
          if (stateOf(job) !== "preparing") continue;
          const manifest = { version: 1, jobId, dryRun: true, expiresAt, ...plan, mesh: result.mesh, slice: result.report };
          job.bytes = result.bytes;
          job.receipt.manifest = manifest;
          job.receipt.digest = fingerprint(manifest);
          transition(job, "awaiting_approval");
        } catch (error) {
          if (stateOf(job) !== "preparing") continue;
          const message = error?.message;
          transition(job, "failed", typeof message === "string" && /^[A-Za-z0-9 .,-]{1,160}$/.test(message)
            ? message : "Check the model and local slicing installation.");
        }
      }
    } finally {
      running = false;
    }
  }

  function start(input) {
    requireThat(!closed, "The review station is closed.");
    const { bytes, plan } = readRequest(input, projectId, printer);
    if (current && active.has(current.receipt.state)) transition(current, "invalidated");
    const jobId = randomUUID();
    const expiresAt = now() + TTL;
    const job = {
      controller: new AbortController(),
      receipt: { jobId, dryRun: true, expiresAt, state: "preparing" },
    };
    current = job;
    if (records.size === 32) records.delete(records.keys().next().value);
    records.set(jobId, job);
    job.timer = setTimeout(() => transition(job, "expired"), TTL);
    job.timer.unref();
    onChange(snapshot(job));
    // The browser receives a handle immediately, so it can cancel the
    // geometry check or the slicer. Late completion cannot revive a job.
    next = { job, bytes, plan };
    void drain();
    return snapshot(job);
  }

  function cancel(jobId) {
    const job = lookup(jobId);
    requireThat(active.has(job.receipt.state), "This review is closed.");
    transition(job, "cancelled");
    return snapshot(job);
  }

  function verify(job, digest) {
    const { manifest } = job.receipt;
    if (digest !== fingerprint(manifest) || digest !== job.receipt.digest || sha256(job.bytes) !== manifest.slice.sha256) {
      transition(job, "invalidated");
      throw new Error("The review or slice changed. Prepare a new dry run.");
    }
  }

  function decide(jobId, digest, decision) {
    const job = lookup(jobId);
    requireThat(job.receipt.state === "awaiting_approval", "No pending decision for this job.");
    requireThat(decision === "approve" || decision === "reject", "Choose approve or reject.");
    verify(job, digest);
    requireThat(stateOf(job) === "awaiting_approval", "This review expired during verification.");
    transition(job, decision === "approve" ? "approved" : "rejected");
    return snapshot(job);
  }

  // Consume the operator's single-use decision only when the requesting client
  // has re-read the source and confirmed the whole plan. No re-slice.
  function finish(jobId, digest, request) {
    const job = lookup(jobId);
    requireThat(job.receipt.state === "approved", "An operator must approve this exact dry run first.");
    verify(job, digest);
    const { source, printer: target, settings } = job.receipt.manifest;
    try {
      const { plan } = readRequest(request, projectId, printer);
      requireThat(fingerprint(plan) === fingerprint({ source, printer: target, settings }),
        "The model, printer or settings changed. Prepare a new dry run.");
    } catch (error) {
      transition(job, "invalidated");
      throw error;
    }
    // Hashing a large GLB and the retained slice can straddle the deadline.
    requireThat(stateOf(job) === "approved", "This review expired during verification.");
    transition(job, "completed");
    return snapshot(job);
  }

  return {
    projectId, printer, start, cancel, finish, decide,
    status: jobId => snapshot(lookup(jobId)),
    close() {
      closed = true;
      if (current && active.has(current.receipt.state)) transition(current, "cancelled");
      records.clear();
    },
  };
}
