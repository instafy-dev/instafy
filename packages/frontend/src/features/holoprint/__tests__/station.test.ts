import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triangle } from "../../../ar/__tests__/triangle";
import {
  cancelReview, findStation, finishReview, getReview, prepareReview, profile, sha256, type Plan,
} from "../station";

const host = vi.hoisted(() => ({ url: "", request: vi.fn() }));
vi.mock("../../../capabilities/localProviderHostClient", () => ({
  get LOCAL_PROVIDER_HOST_BASE_URL() { return host.url; },
  localProviderHostJsonRequest: host.request,
}));

const jobId = "fe47eaa8-542a-4b24-b29c-487c4f294d9b";
const otherId = "f9d8959f-676e-4e51-95ec-3ec75c1756e2";
const projectId = "project-1";
const model = triangle({ extras: { note: "A".repeat(9000) } });
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const envelope = { ok: true, providerId: "holoprint" };
const uri = "instafy://holoprint/profile";
const discovery = {
  id: "holoprint", provider_type: "holoprint", provider_kind: "local", root_uri: "instafy://holoprint",
  capability_ids: ["print_review"], resources: [{ uri }],
  tool_surfaces: ["prepare", "status", "cancel", "finish"].map(tool => ({ id: "instafy.holoprint." + tool })),
};
const base: Plan = {
  printer: { id: "bench-01", ...profile },
  settings: { scalePermille: 1000, orientation: "upright", layerMicrons: 200, infillPercent: 15, supports: false, quantity: 1 },
  source: {
    projectId, originId: "origin-1", path: "models/arch.glb", revision: "a".repeat(40),
    blobOid: createHash("sha1").update("blob " + model.length + "\0").update(model).digest("hex"),
    sha256: hash(model),
  },
};
const handle = () => ({ jobId, dryRun: true as const, expiresAt: Date.now() + 600_000 });
const signed = (manifest: { expiresAt: number }, state = "approved") => ({
  jobId, dryRun: true, expiresAt: manifest.expiresAt, state, manifest, digest: hash(JSON.stringify(manifest)),
});
function reviewed() {
  return {
    version: 1, ...handle(), ...structuredClone(base),
    mesh: { sizeMm: [100, 20, 80], triangles: 12, components: 1, volumeMm3: 160000, stlSha256: hash("mesh") },
    slice: {
      engine: "PrusaSlicer 2.9.2", profileSha256: hash("profile"), sha256: hash("slice"),
      bytes: 30192, layers: 400, estimatedGrams: 55, estimatedTime: "1h 2m",
    },
  };
}

function respond(tool: string, value: unknown) {
  host.request.mockResolvedValueOnce({ ...envelope, name: "instafy.holoprint." + tool, value });
}
const allow = async () => {};
const sent = (index = 0) => JSON.parse(host.request.mock.calls[index][1].body);

beforeEach(() => {
  host.url = "http://127.0.0.1:8797";
  host.request.mockReset();
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Holoprint station identity and transport", () => {
  it("only discovers and reads the fixed dry-run profile, with redirects and credentials disabled", async () => {
    host.request.mockResolvedValueOnce({ ...envelope, provider: discovery })
      .mockResolvedValueOnce({ ...envelope, uri, exists: true, value: { dryRun: true, printer: base.printer } });
    expect(await findStation()).toEqual(base.printer);
    expect(host.request.mock.calls.map(([path]) => path)).toEqual([
      "/providers/holoprint/discover", "/providers/holoprint/resources/read",
    ]);
    for (const [, init] of host.request.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    }
    expect(host.request.mock.calls[0][1].body).toBeUndefined();
    expect(sent(1)).toEqual({ uri });
  });

  it("does not contact remote, credentialed or prefixed hosts, even for direct prepare calls", async () => {
    for (const url of ["https://station.example", "http://127.0.0.1.example", "http://user@localhost", "http://localhost/proxy"]) {
      host.url = url;
      expect(await findStation()).toBeNull();
      await expect(prepareReview(base, model, allow)).rejects.toThrow();
    }
    expect(host.request).not.toHaveBeenCalled();
  });

  it("rejects unexpected tools, provider identity, capability or printer profile", async () => {
    for (const override of [
      { id: "different" }, { provider_kind: "remote" }, { capability_ids: ["print"] },
      { tool_surfaces: [...discovery.tool_surfaces, { id: "instafy.holoprint.approve" }] },
      { tool_surfaces: discovery.tool_surfaces.slice(1) },
    ]) {
      host.request.mockResolvedValueOnce({ ...envelope, provider: { ...discovery, ...override } });
      expect(await findStation()).toBeNull();
    }
    for (const value of [
      { dryRun: false, printer: base.printer },
      { dryRun: true, printer: { ...base.printer, nozzleMicrons: 600 } },
      { dryRun: true, printer: { ...base.printer, bedMm: [300, 210, 220] } },
    ]) {
      host.request.mockResolvedValueOnce({ ...envelope, provider: discovery })
        .mockResolvedValueOnce({ ...envelope, uri, exists: true, value });
      expect(await findStation()).toBeNull();
    }
  });

  it("times out a lost connection and hides transport diagnostics", async () => {
    vi.useFakeTimers();
    host.request.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("private workstation path")));
    }));
    const result = expect(getReview(projectId, jobId, base)).rejects.toThrow(/^Could not reach the local Holoprint station\./);
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("explicit uploads and project-scoped review", () => {
  it.each(["prepare", "finish"])("requires final permission after encoding for %s", async action => {
    const encoded = vi.spyOn(globalThis, "btoa");
    try {
      const transfer = (authorize: () => Promise<void>, signal?: AbortSignal) => action === "prepare"
        ? prepareReview(base, model, authorize, signal)
        : finishReview(base, model, jobId, hash("job"), authorize, signal);
      const reject = vi.fn(async () => {
        expect(encoded).toHaveBeenCalledOnce();
        expect(host.request).not.toHaveBeenCalled();
        throw new Error("detached");
      });
      await expect(transfer(reject)).rejects.toThrow("detached");
      expect(reject).toHaveBeenCalledOnce();
      const controller = new AbortController();
      await expect(transfer(async () => controller.abort(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
      expect(host.request).not.toHaveBeenCalled();
    } finally {
      encoded.mockRestore();
    }
  });

  it("snapshots bytes and the plan before hashing and sends only the protocol fields", async () => {
    expect(await sha256(model)).toBe(hash(model));
    const input = structuredClone(base);
    const bytes = model.slice();
    const first = { ...handle(), state: "preparing" };
    respond("prepare", first);
    const result = prepareReview(input, bytes, allow);
    input.settings.supports = true;
    bytes.fill(0);
    expect(await result).toEqual(first);
    const { originId, path, revision, blobOid } = base.source;
    const request = {
      source: { originId, path, revision, blobOid }, printerId: base.printer.id,
      settings: base.settings, glbBase64: Buffer.from(model).toString("base64"),
    };
    const initialization = { projectId };
    expect(sent()).toEqual({ name: "instafy.holoprint.prepare", arguments: request, initialization });
    const ready = signed(reviewed());
    respond("status", ready);
    expect(await getReview(projectId, jobId, base)).toEqual(ready);
    expect(sent(1)).toEqual({ name: "instafy.holoprint.status", arguments: { jobId }, initialization });
    const completed = { ...ready, state: "completed" };
    respond("finish", completed);
    expect(await finishReview(base, model, jobId, ready.digest, allow)).toEqual(completed);
    expect(sent(2)).toEqual({
      name: "instafy.holoprint.finish", arguments: { jobId, digest: ready.digest, request }, initialization,
    });
    expect(host.request).toHaveBeenCalledTimes(3);
  });

  it("cancels the exact job without model bytes and checks the cancellation receipt", async () => {
    respond("cancel", signed(reviewed(), "cancelled"));
    await cancelReview(projectId, jobId);
    expect(sent()).toEqual({ name: "instafy.holoprint.cancel", arguments: { jobId }, initialization: { projectId } });
    respond("cancel", { ...handle(), jobId: otherId, state: "cancelled" });
    await expect(cancelReview(projectId, jobId)).rejects.toThrow();
  });

  it("blocks changed bytes, missing Web Crypto, invalid paths, wrong projects and extra settings before upload", async () => {
    for (const source of [
      { ...base.source, blobOid: "f".repeat(40) }, { ...base.source, sha256: hash("other") },
      { ...base.source, path: "../other.glb" }, { ...base.source, url: "private" },
    ]) await expect(prepareReview({ ...base, source }, model, allow)).rejects.toThrow();
    const settings = { ...base.settings, command: "unsupported" };
    await expect(prepareReview({ ...base, settings }, model, allow)).rejects.toThrow();
    await expect(finishReview(base, new Uint8Array([0]), jobId, hash("job"), allow)).rejects.toThrow();
    await expect(getReview("different", jobId, base)).rejects.toThrow();
    vi.stubGlobal("crypto", {});
    await expect(prepareReview(base, model, allow)).rejects.toThrow(/Web Crypto/);
    expect(host.request).not.toHaveBeenCalled();
  });

  it("aborts during hashing but preserves an in-flight handle so the original review can be cancelled", async () => {
    const controller = new AbortController();
    const prepare = prepareReview(base, model, allow, controller.signal);
    const finish = finishReview(base, model, jobId, hash("job"), allow, controller.signal);
    controller.abort();
    await Promise.all([prepare, finish].map(promise => expect(promise).rejects.toMatchObject({ name: "AbortError" })));
    expect(host.request).not.toHaveBeenCalled();
    const inflight = new AbortController();
    host.request.mockImplementationOnce(async (_, init) => {
      inflight.abort();
      expect(init.signal.aborted).toBe(false);
      return { ...envelope, name: "instafy.holoprint.prepare", value: { ...handle(), state: "preparing" } };
    });
    expect((await prepareReview(base, model, allow, inflight.signal)).jobId).toBe(jobId);
  });
});

describe("untrusted review receipts", () => {
  it("checks digest, expiry, dry-run status, tool identity, and mandatory manifest before displaying a review", async () => {
    const valid = signed(reviewed());
    for (const receipt of [
      { ...valid, digest: hash("wrong") }, { ...valid, jobId: otherId }, { ...valid, dryRun: false },
      { ...valid, state: "printed" }, { ...handle(), state: "approved" }, { ...valid, path: "/local" },
      { ...handle(), state: "preparing", expiresAt: Date.now() - 1 },
      { ...handle(), state: "preparing", expiresAt: Date.now() + 900_000 },
    ]) {
      respond("status", receipt);
      await expect(getReview(projectId, jobId, base)).rejects.toThrow();
    }
    respond("cancel", valid);
    await expect(getReview(projectId, jobId, base)).rejects.toThrow();
    respond("status", { ...handle(), state: "preparing", expiresAt: Date.now() + 601_000 });
    expect((await getReview(projectId, jobId, base)).state).toBe("preparing");
  });

  it("rejects mismatched and malformed manifests even when their own digest is correct", async () => {
    const m = reviewed();
    for (const changed of [
      { ...m, source: { ...m.source, revision: "b".repeat(40) } },
      { ...m, source: { ...m.source, sha256: hash("other") } },
      { ...m, settings: { ...m.settings, scalePermille: 1200 } },
      { ...m, printer: { ...m.printer, id: "bench-02" } },
      { ...m, jobId: otherId }, { ...m, dryRun: false }, { ...m, version: 2 },
      { ...m, mesh: { ...m.mesh, sizeMm: [100, 201, 80] } },
      { ...m, mesh: { ...m.mesh, components: 2 } },
      { ...m, slice: { ...m.slice, engine: "unknown" } },
      { ...m, slice: { ...m.slice, estimatedTime: "read /tmp/log" } },
      { ...m, slice: { ...m.slice, gcode: "unexpected" } },
    ]) {
      respond("status", signed(changed));
      await expect(getReview(projectId, jobId, base)).rejects.toThrow();
    }
  });

  it("reads the exact receipt once after a lost reply without resending the model", async () => {
    const completed = signed(reviewed(), "completed");
    host.request.mockRejectedValueOnce(new Error("lost reply"));
    respond("status", completed);
    const authorize = vi.fn(allow);
    expect(await finishReview(base, model, jobId, completed.digest, authorize)).toEqual(completed);
    expect(authorize).toHaveBeenCalledOnce();
    expect(host.request).toHaveBeenCalledTimes(2);
    expect(sent().name).toBe("instafy.holoprint.finish");
    expect(sent(1)).toEqual({ name: "instafy.holoprint.status", arguments: { jobId }, initialization: { projectId } });
  });

  it.each(["expired", "invalidated", "cancelled"])("reports a verified %s decision instead of guessing the outcome", async state => {
    const closed = signed(reviewed(), state);
    host.request.mockRejectedValueOnce(new Error("lost reply"));
    respond("status", closed);
    expect(await finishReview(base, model, jobId, closed.digest, allow)).toEqual(closed);
    expect(host.request).toHaveBeenCalledTimes(2);
  });

  it("does not query the station after leaving the review during a failed finish", async () => {
    const controller = new AbortController();
    host.request.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("lost reply");
    });
    await expect(finishReview(base, model, jobId, hash("job"), allow, controller.signal)).rejects.toThrow();
    expect(host.request).toHaveBeenCalledOnce();
  });

  it.each(["digest", "job", "pending", "unavailable"])("refuses an unconfirmed finish after losing the reply (%s)", async issue => {
    const completed = signed(reviewed(), "completed");
    host.request.mockRejectedValueOnce(new Error("lost reply"));
    if (issue === "unavailable") host.request.mockRejectedValueOnce(new Error("private station error"));
    else if (issue === "job") respond("status", { ...completed, jobId: otherId });
    else if (issue === "pending") respond("status", { ...completed, state: "approved" });
    else respond("status", signed({ ...completed.manifest, expiresAt: completed.expiresAt - 1000 }, "completed"));
    await expect(finishReview(base, model, jobId, completed.digest, allow)).rejects.toThrow(/Holoprint/i);
    expect(host.request).toHaveBeenCalledTimes(2);
    expect(sent(1).name).toBe("instafy.holoprint.status");
  });

  it("accepts only a completed receipt for the exact decision on finish", async () => {
    const finished = signed(reviewed(), "completed");
    respond("finish", finished);
    await expect(finishReview(base, model, jobId, hash("other"), allow)).rejects.toThrow();
    respond("finish", { ...finished, state: "approved" });
    await expect(finishReview(base, model, jobId, finished.digest, allow)).rejects.toThrow();
  });

  it("preserves known actionable warnings and redacts other station error text", async () => {
    for (const error of [
      "The slicer reported an unstable print. Try supports or another orientation.",
      "The model exceeds the bed or edge clearance. Reduce the scale or change orientation.",
      "Model surfaces intersect. Repair the mesh before preparing a print.",
      "Too many overlapping face bounds to verify. Simplify the mesh and try again.",
      "Untrusted workstation diagnostics",
    ]) {
      respond("status", { ...handle(), state: "failed", error });
      const receipt = await getReview(projectId, jobId, base);
      expect(receipt.error).toBe(error.startsWith("Untrusted") ? "The dry run stopped. Check the station terminal for details." : error);
    }
  });
});
