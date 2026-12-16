// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachment, currentBytes, verifyTransfer, type ReviewInput, type Snapshot } from "../reviewAccess";
import { cancelReview, finishReview, getReview, prepareReview, type Plan, type Receipt } from "../station";
import { usePrintReview } from "../usePrintReview";

vi.mock("../reviewAccess", () => ({ attachment: vi.fn(), currentBytes: vi.fn(), verifyTransfer: vi.fn() }));
vi.mock("../station", () => ({
  prepareReview: vi.fn(), getReview: vi.fn(), finishReview: vi.fn(), cancelReview: vi.fn(),
}));

const now = Date.UTC(2026, 0, 1);
const identity = { jobId: "11111111-1111-4111-8111-111111111111", expiresAt: now + 60_000, dryRun: true } as const;
const plan: Plan = {
  printer: {
    id: "bench", profile: "fff-pla-dry-run-v1", bedMm: [250, 210, 220],
    edgeClearanceMm: 5, nozzleMicrons: 400, filamentMicrons: 1750, material: "PLA",
  },
  source: {
    projectId: "space", originId: "workspace", path: "arch.glb",
    revision: "a".repeat(40), blobOid: "b".repeat(40), sha256: "c".repeat(64),
  },
  settings: {
    scalePermille: 1000, orientation: "upright", layerMicrons: 200, infillPercent: 15, supports: false, quantity: 1,
  },
};
const snapshot: Snapshot = { source: plan.source, bytes: new Uint8Array([1, 2]), attachmentKey: "linked" };
const size = [40, 20, 35] as const;
const preparing: Receipt = { ...identity, state: "preparing" };

function receipt(state: Receipt["state"], sizeMm: [number, number, number] = [...size]): Receipt {
  return {
    ...identity, state, digest: "d".repeat(64),
    manifest: {
      ...plan, ...identity, version: 1,
      mesh: { sizeMm, components: 1, triangles: 120, volumeMm3: 500, stlSha256: "e".repeat(64) },
      slice: {
        engine: "PrusaSlicer 2.9.2", profileSha256: "f".repeat(64), sha256: "0".repeat(64),
        bytes: 42, layers: 175, estimatedGrams: 10, estimatedTime: "5m",
      },
    },
  };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("usePrintReview", () => {
  let root: Root;
  let review: ReturnType<typeof usePrintReview>;
  const verifySaved = vi.fn<ReviewInput["verifySaved"]>();
  const viewer: ReviewInput = {
    ...plan.source, printer: plan.printer, blockedReason: null, readSaved: vi.fn(), verifySaved,
  };

  function Probe() {
    review = usePrintReview(viewer, snapshot);
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ now });
    vi.resetAllMocks();
    verifySaved.mockResolvedValue(plan.source.revision);
    vi.mocked(attachment).mockResolvedValue(snapshot.attachmentKey);
    vi.mocked(currentBytes).mockResolvedValue(snapshot.bytes.slice());
    vi.mocked(verifyTransfer).mockResolvedValue(undefined);
    vi.mocked(prepareReview).mockImplementation(async (_plan, _bytes, authorize) => {
      await authorize();
      return preparing;
    });
    vi.mocked(finishReview).mockImplementation(async (_plan, _bytes, _id, _digest, authorize) => {
      await authorize();
      return receipt("completed");
    });
    vi.mocked(getReview).mockResolvedValue(receipt("approved"));
    vi.mocked(cancelReview).mockResolvedValue(undefined);
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const prepare = () => act(() => review.prepare(plan.settings, size));
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it.each(["close", "change settings"])("cancels a late upload after %s without replacing another job", async action => {
    const late = pending<Receipt>();
    vi.mocked(prepareReview).mockReturnValueOnce(late.promise);
    await act(async () => { void review.prepare(plan.settings, size); });
    expect(review.progress.phase).toBe("checking");
    const signal = vi.mocked(prepareReview).mock.calls[0][3];
    if (action === "close") {
      await act(async () => root.render(null));
    } else {
      await act(async () => review.stop());
      vi.mocked(prepareReview).mockResolvedValueOnce({ ...preparing, jobId: "22222222-2222-4222-8222-222222222222" });
      await act(() => review.prepare({ ...plan.settings, supports: true }, size));
    }
    expect(signal?.aborted).toBe(true);
    await act(async () => late.resolve(preparing));
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    if (action !== "close") {
      expect(review.progress.phase).toBe("tracking");
      expect(review.progress.receipt?.jobId).toBe("22222222-2222-4222-8222-222222222222");
    }
  });

  it("keeps polling after approval and finishes exactly once with freshly verified bytes and the approved digest", async () => {
    vi.mocked(getReview).mockResolvedValueOnce(receipt("awaiting_approval"));
    await prepare();
    await tick(1000);
    await act(() => review.finish());
    expect(finishReview).not.toHaveBeenCalled();
    await tick(3200);
    expect(getReview).toHaveBeenCalledTimes(3);
    expect(getReview).toHaveBeenLastCalledWith(plan.source.projectId, identity.jobId, plan);
    expect(review.progress.receipt?.state).toBe("approved");
    const fresh = snapshot.bytes.slice();
    vi.mocked(currentBytes).mockResolvedValueOnce(fresh);
    await act(async () => { await Promise.all([review.finish(), review.finish()]); });
    expect(currentBytes).toHaveBeenCalledTimes(2);
    expect(finishReview).toHaveBeenCalledExactlyOnceWith(plan, fresh, identity.jobId, receipt("approved").digest, expect.any(Function), expect.any(AbortSignal));
    expect(vi.mocked(finishReview).mock.calls[0][1]).toBe(fresh);
    expect(review.progress).toEqual({ phase: "idle", receipt: receipt("completed") });
    await tick(5000);
    expect(getReview).toHaveBeenCalledTimes(3);
    expect(cancelReview).not.toHaveBeenCalled();
  });

  it.each(["cancel", "pagehide"])("ignores an in-flight approval after %s", async action => {
    const late = pending<Receipt>();
    vi.mocked(getReview).mockReturnValueOnce(late.promise);
    await prepare();
    await tick(1000);
    await act(async () => {
      if (action === "cancel") review.stop();
      else window.dispatchEvent(new Event("pagehide"));
    });
    await act(async () => late.resolve(receipt("approved")));
    await act(() => review.finish());
    await tick(5000);
    expect(review.progress.phase).toBe("idle");
    expect(review.progress.receipt).toBeUndefined();
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(getReview).toHaveBeenCalledTimes(1);
    expect(finishReview).not.toHaveBeenCalled();
  });

  it.each(["expired", "rejected", "cancelled", "invalidated"] as const)("stops polling when the station reports %s", async state => {
    vi.mocked(getReview).mockResolvedValueOnce(receipt("awaiting_approval")).mockResolvedValueOnce(receipt(state));
    await prepare();
    await tick(5000);
    await act(() => review.finish());
    expect(review.progress).toEqual({ phase: "idle", receipt: receipt(state) });
    expect(getReview).toHaveBeenCalledTimes(2);
    expect(cancelReview).not.toHaveBeenCalled();
    expect(finishReview).not.toHaveBeenCalled();
  });

  it.each(["prepare", "finish"])("stops a %s transfer when the final check fails", async action => {
    if (action === "finish") {
      await prepare();
      await tick(1000);
    }
    vi.mocked(verifyTransfer).mockRejectedValueOnce(new Error("private station"));
    if (action === "finish") await act(() => review.finish());
    else await prepare();
    expect(review.progress.phase).toBe("stale");
    expect(review.progress.message).not.toContain("private station");
    expect(review.progress.receipt).toBeUndefined();
    if (action === "finish") expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    else expect(cancelReview).not.toHaveBeenCalled();
  });

  it("stops an approved job that expires during the final check", async () => {
    await prepare();
    await tick(1000);
    vi.mocked(verifyTransfer).mockImplementationOnce(async () => { vi.setSystemTime(identity.expiresAt); });
    vi.mocked(cancelReview).mockRejectedValueOnce(new Error("not active"));
    await act(() => review.finish());
    expect(review.progress.message).toMatch(/review expired/i);
    expect(review.progress.receipt).toBeUndefined();
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
  });

  it("refuses an expired approval even if the status poll has not fired", async () => {
    await prepare();
    await tick(1000);
    vi.setSystemTime(identity.expiresAt);
    await act(() => review.finish());
    expect(review.progress.phase).toBe("idle");
    expect(finishReview).not.toHaveBeenCalled();
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
  });

  it.each(["digest", "state"])("discards a previously approved job when its %s changes unexpectedly", async field => {
    await prepare();
    await tick(1000);
    vi.mocked(getReview).mockResolvedValueOnce(field === "digest"
      ? { ...receipt("approved"), digest: "5".repeat(64) }
      : receipt("awaiting_approval"));
    await tick(1600);
    await act(() => review.finish());
    expect(review.progress.message).toMatch(/job changed/i);
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(finishReview).not.toHaveBeenCalled();
  });

  it.each(["read", "access", "poll"] as const)("expires a stalled %s without waiting for it to settle", async stage => {
    await prepare();
    await tick(1000);
    const wait = pending<void>();
    if (stage === "read") vi.mocked(currentBytes).mockReturnValueOnce(wait.promise.then(() => snapshot.bytes));
    if (stage === "access") vi.mocked(verifyTransfer).mockReturnValueOnce(wait.promise);
    if (stage === "poll") verifySaved.mockReturnValueOnce(wait.promise.then(() => plan.source.revision));
    else await act(async () => { void review.finish(); });
    await tick(identity.expiresAt - Date.now());
    expect(review.progress.phase).toBe("idle");
    expect(review.progress.message).toMatch(/review expired/i);
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    await act(async () => wait.resolve());
    expect(review.progress.receipt).toBeUndefined();
    expect(review.progress.message).toMatch(/review expired/i);
    expect(cancelReview).toHaveBeenCalledOnce();
  });

  it("lets a user cancel the final check and ignores it when it returns during a new review", async () => {
    await prepare();
    await tick(1000);
    const wait = pending<void>();
    vi.mocked(verifyTransfer).mockReturnValueOnce(wait.promise);
    await act(async () => { void review.finish(); });
    const signal = vi.mocked(verifyTransfer).mock.calls.at(-1)![2];
    expect(review.progress.phase).toBe("checking");
    await act(async () => review.stop());
    expect(signal.aborted).toBe(true);
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    await prepare();
    await act(async () => wait.resolve());
    expect(review.progress).toEqual({ phase: "tracking", receipt: preparing });
  });

  it("locks only for the station request and honors a completion received after local expiry", async () => {
    await prepare();
    await tick(1000);
    const wait = pending<Receipt>();
    vi.mocked(finishReview).mockImplementationOnce(async (_plan, _bytes, _id, _digest, authorize) => {
      await authorize();
      return wait.promise;
    });
    await act(async () => { void review.finish(); });
    expect(review.progress.phase).toBe("finishing");
    await tick(identity.expiresAt - Date.now());
    await act(async () => wait.resolve(receipt("completed")));
    expect(review.progress).toEqual({ phase: "idle", receipt: receipt("completed") });
    expect(cancelReview).not.toHaveBeenCalled();
  });

  it("aborts a finish if the viewer closes during the final verification", async () => {
    await prepare();
    await tick(1000);
    const read = pending<Snapshot["bytes"]>();
    vi.mocked(currentBytes).mockReturnValueOnce(read.promise);
    await act(async () => { void review.finish(); });
    expect(review.progress.phase).toBe("checking");
    await act(async () => root.render(null));
    await act(async () => read.resolve(snapshot.bytes.slice()));
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(finishReview).not.toHaveBeenCalled();
  });

  it("cancels an approved slice that differs from the preview on one axis", async () => {
    vi.mocked(getReview).mockResolvedValueOnce(receipt("approved", [40, 20.03, 35]));
    await prepare();
    await tick(1000);
    await act(() => review.finish());
    expect(review.progress.message).toMatch(/dimensions differ/i);
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(finishReview).not.toHaveBeenCalled();
  });

  it.each(["revision", "attachment", "access"])("rechecks %s on the first poll after four seconds and invalidates approval", async change => {
    await prepare();
    await tick(4000);
    expect(review.progress.receipt?.state).toBe("approved");
    expect(verifySaved).not.toHaveBeenCalled();
    if (change === "revision") verifySaved.mockResolvedValue("9".repeat(40));
    if (change === "attachment") vi.mocked(attachment).mockResolvedValue("replacement");
    if (change === "access") verifySaved.mockRejectedValue(new Error("private path"));
    await tick(200);
    expect(verifySaved).toHaveBeenCalledOnce();
    expect(attachment).toHaveBeenCalledExactlyOnceWith(plan.source.projectId);
    expect(getReview).toHaveBeenCalledTimes(2);
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(review.progress.message).toMatch(/could not be verified/i);
    expect(review.progress.phase).toBe("stale");
    expect(review.progress.message).not.toContain("private path");
    await act(() => review.finish());
    expect(finishReview).not.toHaveBeenCalled();
  });

  it("never falls back to preview bytes when the fresh read fails and keeps private errors out of the dialog", async () => {
    await prepare();
    await tick(1000);
    vi.mocked(currentBytes).mockRejectedValueOnce(new Error("private path"));
    await act(() => review.finish());
    expect(finishReview).not.toHaveBeenCalled();
    expect(cancelReview).toHaveBeenCalledExactlyOnceWith(plan.source.projectId, identity.jobId);
    expect(review.progress.message).toMatch(/could not be verified/i);
    expect(review.progress.message).not.toContain("private path");
  });

  it("redacts station errors when status and cancellation both fail", async () => {
    vi.mocked(getReview).mockRejectedValueOnce(new Error("private station error"));
    vi.mocked(cancelReview).mockRejectedValueOnce(new Error("private cancellation error"));
    await prepare();
    await tick(1000);
    expect(review.progress.phase).toBe("idle");
    expect(review.progress.message).toMatch(/cancellation/i);
    expect(review.progress.message).not.toContain("private");
  });
});
