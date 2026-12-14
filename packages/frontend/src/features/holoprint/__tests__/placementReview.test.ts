import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewModel } from "../../../ar/nativeAR";
import { gitBlobOid } from "../../../utils/gitBlobOid";
import { placementAsset } from "../placementAsset";
import { createPlacementCode } from "../placementCode";
import { openPlacement, PlacementSourceError, resolvePlacement, scopeFor } from "../placementReview";

vi.mock("../../../ar/nativeAR", () => ({
  previewModel: vi.fn(), previewFormat: () => "usdz",
}));
vi.mock("../placementAsset", () => ({ placementAsset: vi.fn() }));

const now = Date.UTC(2026, 11, 14);
const live = { revision: "a".repeat(40), bytes: new Uint8Array([5, 6, 7]) };
const older = { revision: "b".repeat(40), bytes: new Uint8Array([1, 2, 3]) };
const size = { width: 125, depth: 100, height: 25 };
const file = { format: "usdz" as const, bytes: new Uint8Array([8, 9]) };
const placement = { orientation: "on-back" as const, scalePermille: 1250 };
const output = { file, sizeMm: [125, 100, 25] as const };

function setup() {
  const viewer = {
    projectId: "space", originId: "source", path: "arch.glb", blockedReason: null, blobOid: "c".repeat(40),
    readSaved: vi.fn(async () => live), verifySaved: vi.fn(async () => live.revision),
    history: { liveBlobOid: "c".repeat(40), read: vi.fn(async () => older) },
  };
  return { viewer, signal: new AbortController().signal };
}

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("document", { hidden: false });
  vi.mocked(placementAsset).mockResolvedValue(output);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("placing a signed-in model at its review scale", () => {
  it("uses the chosen saved revision without a station and waits for a separate launch", async () => {
    const { viewer, signal } = setup();
    const current = await resolvePlacement(viewer, null, signal);
    expect(current.code.placement).toEqual({ scalePermille: 1000, orientation: "upright" });
    expect(current.saved).toBe(live);
    const code = await createPlacementCode(scopeFor(viewer), older, placement);
    const review = await resolvePlacement(viewer, code, signal);
    expect(viewer.history.read).toHaveBeenCalledWith(older.revision, signal);
    expect(review.saved).toBe(older);
    expect(placementAsset).not.toHaveBeenCalled();
    expect(previewModel).not.toHaveBeenCalled();
    await openPlacement(viewer, review, size, signal);
    expect(placementAsset).toHaveBeenCalledWith(older.bytes, placement, "usdz", signal);
    expect(viewer.verifySaved).toHaveBeenCalledAfter(vi.mocked(placementAsset));
    expect(previewModel).toHaveBeenCalledAfter(viewer.verifySaved);
    expect(previewModel).toHaveBeenCalledExactlyOnceWith(file);
  });

  it("pins a reviewed snapshot even after unrelated commits, rejecting mismatched review bytes", async () => {
    const { viewer, signal } = setup();
    const input = { ...viewer, blobOid: (await gitBlobOid(older.bytes))!,
      history: { ...viewer.history, selectedRevision: older.revision } };
    const review = await resolvePlacement(input, { saved: older, placement }, signal);
    expect(review.saved).toBe(older);
    expect(viewer.readSaved).not.toHaveBeenCalled();
    await expect(resolvePlacement(input, { saved: live, placement }, signal)).rejects.toThrow();
    await expect(resolvePlacement(input, { saved: { ...older, bytes: live.bytes }, placement }, signal)).rejects.toThrow();
  });

  it("checks the live scope before reading and rejects a different download of the same revision", async () => {
    const { viewer, signal } = setup();
    const code = await createPlacementCode(scopeFor(viewer), older, placement);
    await expect(resolvePlacement({ ...viewer, blockedReason: "Dirty" }, code, signal)).rejects.toThrow();
    await expect(resolvePlacement({ ...viewer, path: "other.glb" }, code, signal)).rejects.toThrow();
    await expect(resolvePlacement(viewer, code, AbortSignal.abort())).rejects.toThrow();
    expect(viewer.history.read).not.toHaveBeenCalled();
    viewer.history.read.mockResolvedValueOnce({ ...older, bytes: live.bytes });
    await expect(resolvePlacement(viewer, code, signal)).rejects.toThrow();
    expect(previewModel).not.toHaveBeenCalled();
  });

  it.each(["access", "conversion", "abort", "mismatch", "expiry", "hidden"])("prevents a late launch on %s", async reason => {
    const { viewer, signal } = setup();
    const text = await createPlacementCode(scopeFor(viewer), older, placement);
    const review = await resolvePlacement(viewer, text, signal);
    const controller = new AbortController();
    if (reason === "conversion") vi.mocked(placementAsset).mockRejectedValueOnce(Error("too large"));
    if (reason === "mismatch") vi.mocked(placementAsset).mockResolvedValueOnce({ file, sizeMm: [125, 25, 100] });
    viewer.verifySaved.mockImplementation(async () => {
      if (reason === "access") throw Error("changed");
      if (reason === "abort") controller.abort();
      if (reason === "expiry") vi.setSystemTime(review.code.expiresAt);
      if (reason === "hidden") vi.stubGlobal("document", { hidden: true });
      return live.revision;
    });
    const launch = openPlacement(viewer, review, size, controller.signal);
    if (reason === "access") await expect(launch).rejects.toThrow(PlacementSourceError);
    else await expect(launch).rejects.toThrow();
    expect(previewModel).not.toHaveBeenCalled();
  });
});
