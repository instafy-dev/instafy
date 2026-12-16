import { useLayoutEffect, useRef, useState } from "react";
import { attachment, currentBytes, verifyTransfer, type ReviewInput, type Snapshot } from "./reviewAccess";
import {
  cancelReview, finishReview, getReview, prepareReview,
  type Plan, type Receipt, type Settings,
} from "./station";

export type Dimensions = readonly [number, number, number];
type Run = {
  controller: AbortController;
  plan: Plan;
  size: Dimensions;
  job?: Receipt;
  timer?: number;
  expiry?: number;
  finishing?: boolean;
  verifiedAt: number;
};
type Progress = { phase: "checking" | "finishing" | "tracking" | "idle" | "stale"; receipt?: Receipt; message?: string };

const live = (r: Receipt) => ["preparing", "awaiting_approval", "approved"].includes(r.state);
const stale = "The saved version, station or space access could not be verified. Close this review and check the file and extension.";
const expired = "Review expired. Check the station before preparing another dry run.";
const lost = "Couldn’t confirm the job. Check the station before trying again.";

function discard(run: Run) {
  window.clearTimeout(run.timer);
  window.clearTimeout(run.expiry);
  run.controller.abort();
  if (run.job && live(run.job)) return cancelReview(run.plan.source.projectId, run.job.jobId);
  return Promise.resolve();
}

// Each attempt owns its controller and receipt. Late approval, cancellation or
// a slow upload from another version must never update the current dialog.
export function usePrintReview(viewer: ReviewInput, snapshot: Snapshot) {
  const active = useRef<Run | null>(null);
  const [progress, set] = useState<Progress>({ phase: "idle" });

  useLayoutEffect(() => {
    function release() {
      const current = active.current;
      active.current = null;
      if (current) void discard(current).catch(() => undefined);
    }
    function leave() {
      release();
      set({ phase: "idle" });
    }
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      release();
    };
  }, []);

  function stop(message?: string) {
    const run = active.current;
    active.current = null;
    set({ phase: message === stale ? "stale" : "idle", message });
    if (run) void discard(run).catch(() => {
      // An expired or completed job cannot be cancelled at the station.
      if (message === expired || (run.finishing && message === lost)) return;
      set(current => current.phase !== "idle" || current.receipt ? current : {
        phase: "idle", message: "Cancellation couldn’t be confirmed. Check the local station.",
      });
    });
  }

  function accept(run: Run, receipt: Receipt) {
    if (active.current !== run) return;
    if (receipt.manifest && !receipt.manifest.mesh.sizeMm.every((value, i) => Math.abs(run.size[i] - value) < 0.02)) {
      stop("The slice dimensions differ from the preview. Check the model before preparing again.");
      return;
    }
    const previous = run.job;
    if (previous && (previous.expiresAt !== receipt.expiresAt ||
        (previous.digest && previous.digest !== receipt.digest) ||
        (previous.state === "approved" && live(receipt) && receipt.state !== "approved"))) {
      stop("The job changed. Prepare it again.");
      return;
    }
    run.job = receipt;
    if (!live(receipt)) {
      window.clearTimeout(run.expiry);
      active.current = null;
      set({ phase: "idle", receipt });
      return;
    }
    // A workspace read or a status poll may never settle. The first receipt
    // fixes the deadline for the whole review, including the final checks.
    if (!previous) {
      run.expiry = window.setTimeout(() => {
        if (active.current === run) stop(expired);
      }, Math.max(0, receipt.expiresAt - Date.now()));
    }
    set({ phase: "tracking", receipt });
    run.timer = window.setTimeout(() => void poll(run), receipt.state === "preparing" ? 1000 : 1600);
  }

  async function poll(run: Run) {
    if (!run.job || active.current !== run || run.finishing) return;
    let message = lost;
    try {
      if (Date.now() - run.verifiedAt > 4000) {
        message = stale;
        const [revision, key] = await Promise.all([
          viewer.verifySaved(run.controller.signal), attachment(viewer.projectId),
        ]);
        if (revision !== snapshot.source.revision || key !== snapshot.attachmentKey) throw new Error();
        run.verifiedAt = Date.now();
      }
      if (active.current !== run || run.finishing) return;
      message = lost;
      const result = await getReview(viewer.projectId, run.job.jobId, run.plan);
      if (!run.finishing) accept(run, result);
    } catch {
      if (active.current === run && !run.finishing) stop(message);
    }
  }

  async function prepare(settings: Settings, size: Dimensions) {
    if (active.current) return;
    const run: Run = {
      controller: new AbortController(), plan: { printer: viewer.printer, source: snapshot.source, settings },
      size, verifiedAt: 0,
    };
    active.current = run;
    set({ phase: "checking" });
    let message = stale;
    try {
      const bytes = await currentBytes(viewer, snapshot, run.controller.signal);
      run.controller.signal.throwIfAborted();
      const job = await prepareReview(run.plan, bytes, async () => {
        await verifyTransfer(viewer, snapshot, run.controller.signal);
        run.verifiedAt = Date.now();
        message = lost;
      }, run.controller.signal);
      if (active.current !== run) {
        await cancelReview(viewer.projectId, job.jobId);
        return;
      }
      accept(run, job);
    } catch {
      if (active.current === run) stop(message);
    }
  }

  async function finish() {
    const run = active.current;
    const job = run?.job;
    if (!run || run.finishing || !job?.digest || job.state !== "approved") return;
    run.finishing = true;
    window.clearTimeout(run.timer);
    set({ phase: "checking" });
    if (Date.now() >= job.expiresAt) return stop(expired);
    let message = stale;
    try {
      const bytes = await currentBytes(viewer, snapshot, run.controller.signal);
      run.controller.signal.throwIfAborted();
      if (Date.now() >= job.expiresAt) return stop(expired);
      const completed = await finishReview(run.plan, bytes, job.jobId, job.digest, async () => {
        await verifyTransfer(viewer, snapshot, run.controller.signal);
        run.controller.signal.throwIfAborted();
        if (Date.now() >= job.expiresAt) {
          message = expired;
          throw new Error();
        }
        // From here the station can consume the decision. Its receipt is
        // authoritative even if the response arrives after local expiry.
        window.clearTimeout(run.expiry);
        set({ phase: "finishing", receipt: job });
        message = lost;
      }, run.controller.signal);
      accept(run, completed);
    } catch {
      if (active.current === run) stop(message);
    }
  }

  return { progress, prepare, finish, stop };
}
