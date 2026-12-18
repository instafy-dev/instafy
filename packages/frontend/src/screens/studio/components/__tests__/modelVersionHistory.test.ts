import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triangle } from "../../../../ar/__tests__/triangle";
import { MAX_MODEL_BYTES } from "../../../../ar/modelFile";
import { controllerClient } from "../../../../sdk/instafy";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { readCurrentModelIdentity, readModelVersion, readSavedModelSnapshot, verifiedModelRevision } from "../modelVersionHistory";

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { listAt: vi.fn(), getRawUrl: vi.fn() }, git: { fetchHistory: vi.fn() } } },
}));

const list = vi.mocked(controllerClient.workspace.files.listAt);
const sign = vi.mocked(controllerClient.workspace.files.getRawUrl);
const fetchModel = vi.fn<typeof fetch>();
const scope = { projectId: "space", originId: "origin", path: "models/marker.glb" };
const rev = "a".repeat(40);
const url = "https://example.invalid/raw/marker.glb?token=private";
const model = triangle();

async function listing(bytes = model) {
  return {
    ok: true as const, originId: scope.originId, originMode: "hosted", rev,
    entries: [{
      name: "marker.glb", path: scope.path, kind: "file" as const, size: bytes.length, blobOid: await gitBlobOid(bytes),
    }],
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchModel);
  list.mockResolvedValue(await listing());
  sign.mockResolvedValue(url);
  fetchModel.mockResolvedValue(new Response(model));
});

afterEach(() => vi.unstubAllGlobals());

describe("verifiedModelRevision", () => {
  const { signal } = new AbortController();
  it("compares the rendered bytes to the current file and pinned commit on the authorized origin", async () => {
    const oid = (await listing()).entries[0].blobOid!;
    expect(await verifiedModelRevision(scope, oid, signal)).toEqual(rev);
    expect(list.mock.calls).toEqual([
      [{ ...scope, routing: "default", syncMode: "blocking" }], [{ ...scope, routing: "default", rev }],
    ]);
    expect(sign).not.toHaveBeenCalled();
  });

  it("rejects a stale render, an origin change and a missing saved revision", async () => {
    const live = await listing();
    const oid = live.entries[0].blobOid!;
    await expect(verifiedModelRevision(scope, "c".repeat(40), signal)).rejects.toThrow();
    for (const mismatch of [{ originId: "other" }, { rev: null }, { rev: "e".repeat(40) }]) {
      list.mockResolvedValueOnce(live).mockResolvedValueOnce({ ...live, ...mismatch });
      await expect(verifiedModelRevision(scope, oid, signal)).rejects.toThrow();
    }
    const controller = new AbortController();
    controller.abort();
    await expect(verifiedModelRevision(scope, oid, controller.signal)).rejects.toThrow();
  });

  it("checks a Desktop working copy against its latest saved bytes", async () => {
    const latest = vi.mocked(controllerClient.workspace.git.fetchHistory);
    latest.mockResolvedValue({ supported: true, entries: [{ commit: rev }] } as Awaited<ReturnType<typeof latest>>);
    const live = await listing();
    const working = { ...live, originMode: "desktop", rev: null };
    const oid = live.entries[0].blobOid!;
    list.mockResolvedValueOnce(working);
    expect(await verifiedModelRevision(scope, oid, signal)).toEqual(rev);
    expect(latest).toHaveBeenCalledWith({ projectId: scope.projectId, originId: scope.originId, routing: "default", skip: 0, limit: 1 });
    list.mockResolvedValueOnce(working).mockResolvedValueOnce({
      ...live, entries: [{ ...live.entries[0], blobOid: "f".repeat(40) }],
    });
    await expect(verifiedModelRevision(scope, oid, signal)).rejects.toThrow();
  });
});

describe("readSavedModelSnapshot", () => {
  const { signal } = new AbortController();

  describe("when the checkout needs a history lookup", () => {
    const history = vi.mocked(controllerClient.workspace.git.fetchHistory);
    const busy = { supported: true, entries: [], busy: true };
    beforeEach(async () => {
      list.mockResolvedValueOnce({ ...await listing(), originMode: "desktop", rev: null });
      vi.useFakeTimers();
    });
    afterEach(() => vi.useRealTimers());

    it("retries a busy checkout without replacing the original live identity", async () => {
      history.mockResolvedValueOnce(busy).mockResolvedValueOnce({
        supported: true, entries: [{ commit: rev }],
      } as Awaited<ReturnType<typeof history>>);
      const read = readSavedModelSnapshot(scope, signal);
      await vi.runAllTimersAsync();
      await expect(read).resolves.toMatchObject({ rev, bytes: model });
      expect(history).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenCalledTimes(2);
      expect(sign).toHaveBeenCalledOnce();
    });

    it.each([
      { response: busy, count: 3 },
      { response: { supported: true, entries: [], error: "missing" }, count: 1 },
    ])(
      "stops after $count attempts for $response", async ({ response, count }) => {
        history.mockResolvedValue(response);
        const result = expect(readSavedModelSnapshot(scope, signal)).rejects.toThrow("verify");
        await vi.runAllTimersAsync();
        await result;
        expect(history).toHaveBeenCalledTimes(count);
        expect(sign).not.toHaveBeenCalled();
      },
    );

    it("does not send another lookup if the comparison closes during the wait", async () => {
      history.mockResolvedValue(busy);
      const controller = new AbortController();
      const result = expect(readSavedModelSnapshot(scope, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.runAllTimersAsync();
      await result;
      expect(history).toHaveBeenCalledOnce();
    });
  });

  it("checks the live and pinned listings, then downloads just the saved GLB", async () => {
    const request = { ...scope, routing: "default" };
    await expect(readSavedModelSnapshot(scope, signal)).resolves.toEqual({
      rev, blobOid: await gitBlobOid(model), bytes: model,
    });
    expect(list.mock.calls).toEqual([[{ ...request, syncMode: "blocking" }], [{ ...request, rev }]]);
    expect(sign).toHaveBeenCalledExactlyOnceWith({ ...request, rev });
    expect(fetchModel).toHaveBeenCalledExactlyOnceWith(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  });

  it("reuses the bounded Desktop download after verifying its hash against the saved commit", async () => {
    const latest = vi.mocked(controllerClient.workspace.git.fetchHistory);
    latest.mockResolvedValue({ supported: true, entries: [{ commit: rev }] } as Awaited<ReturnType<typeof latest>>);
    const live = await listing();
    live.entries[0].blobOid = null;
    list.mockResolvedValueOnce({ ...live, originMode: "desktop", rev: null });
    await expect(readSavedModelSnapshot(scope, signal)).resolves.toEqual({
      rev, blobOid: await gitBlobOid(model), bytes: model,
    });
    expect(list).toHaveBeenLastCalledWith({ ...scope, routing: "default", rev });
    expect(sign).toHaveBeenCalledExactlyOnceWith({ ...scope, routing: "default" });
    expect(fetchModel).toHaveBeenCalledTimes(1);
  });

  it("refuses a Desktop working copy with unsaved edits even when its listing omits the hash", async () => {
    const live = await listing();
    live.entries[0].blobOid = null;
    list.mockResolvedValueOnce({ ...live, originMode: "desktop" });
    const changed = model.slice();
    changed[changed.length - 1] ^= 1;
    fetchModel.mockResolvedValueOnce(new Response(changed));
    await expect(readSavedModelSnapshot(scope, signal)).rejects.toThrow("verify");
    expect(fetchModel).toHaveBeenCalledTimes(1);
  });

  it("refuses a different saved file, revision, or origin before signing", async () => {
    const live = await listing();
    for (const patch of [
      { entries: [{ ...live.entries[0], blobOid: "b".repeat(40) }] },
      { entries: [{ ...live.entries[0], path: "other.glb" }] },
      { rev: "c".repeat(40) }, { originId: "other" },
    ]) {
      list.mockResolvedValueOnce(live).mockResolvedValueOnce({ ...live, ...patch });
      await expect(readSavedModelSnapshot(scope, signal)).rejects.toThrow("verify");
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it("checks downloaded bytes and keeps the signed URL out of errors", async () => {
    fetchModel.mockResolvedValueOnce(new Response(new Uint8Array(model.length))).mockRejectedValueOnce(new Error(url));
    await expect(readSavedModelSnapshot(scope, signal)).rejects.toThrow("verify");
    await expect(readSavedModelSnapshot(scope, signal)).rejects.toThrow(/^Couldn’t verify this model version\. Refresh and try again\.$/);
  });

  it("rejects unsafe paths and stops when the second tab closes during lookup", async () => {
    for (const path of ["../copy.glb", ".git/copy.glb", "copy.usdz"]) {
      await expect(readSavedModelSnapshot({ ...scope, path }, signal)).rejects.toThrow();
    }
    expect(list).not.toHaveBeenCalled();
    const controller = new AbortController();
    list.mockImplementationOnce(async () => {
      controller.abort();
      return listing();
    });
    await expect(readSavedModelSnapshot(scope, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(list).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe("readModelVersion", () => {
  it("pins metadata and download to one origin and commit, returning verified bytes without a URL", async () => {
    const { signal } = new AbortController();
    const version = await readModelVersion(scope, rev, signal);
    const request = { ...scope, routing: "default", rev };
    expect(list).toHaveBeenCalledExactlyOnceWith(request);
    expect(sign).toHaveBeenCalledExactlyOnceWith(request);
    expect(fetchModel).toHaveBeenCalledExactlyOnceWith(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
    expect(version).toEqual({ rev, bytes: model, blobOid: await gitBlobOid(model) });
  });

  it("rejects unpinned, unsupported and non-canonical paths before looking up a version", async () => {
    const { signal } = new AbortController();
    await expect(readModelVersion(scope, "HEAD", signal)).rejects.toThrow();
    for (const path of ["../marker.glb", "marker.usdz", "marker.gltf"]) {
      await expect(readModelVersion({ ...scope, path }, rev, signal)).rejects.toThrow();
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("never fetches a different revision or falls back to the current file", async () => {
    const entry = await listing();
    for (const patch of [{ rev: "b".repeat(40) }, { rev: null, originMode: "desktop" }, { originId: "other" }, { entries: [] }]) {
      list.mockResolvedValue({ ...entry, ...patch });
      await expect(readModelVersion(scope, rev, new AbortController().signal)).rejects.toThrow();
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([{ path: "marker.glb" }, { kind: "directory" as const }, { size: MAX_MODEL_BYTES + 1 },
    { blobOid: null }, { blobOid: "abbreviated" }])("requires verifiable file metadata %o", async patch => {
    const entry = await listing();
    list.mockResolvedValue({ ...entry, entries: [{ ...entry.entries[0], ...patch }] });
    await expect(readModelVersion(scope, rev, new AbortController().signal)).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
  });

  it("rejects a same-size different blob even when the response is a valid GLB", async () => {
    const changed = model.slice();
    new DataView(changed.buffer).setFloat32(changed.length - 4, 1, true);
    fetchModel.mockResolvedValue(new Response(changed));
    await expect(readModelVersion(scope, rev, new AbortController().signal)).rejects.toThrow("verify");
  });

  it("validates the static GLB before returning bytes even when their hash matches", async () => {
    const linked = triangle({ images: [{ uri: "https://example.invalid/image" }] });
    list.mockResolvedValue(await listing(linked));
    fetchModel.mockResolvedValue(new Response(linked));
    await expect(readModelVersion(scope, rev, new AbortController().signal)).rejects.toThrow("static GLB");
    expect(fetchModel).toHaveBeenCalledTimes(1);
  });

  it("keeps the signed URL out of errors", async () => {
    fetchModel.mockRejectedValue(new Error(url));
    await expect(readModelVersion(scope, rev, new AbortController().signal)).rejects.toThrow(/^Couldn’t verify this model version\. Refresh and try again\.$/);
  });

  it("stops a stale selection before fetching its bytes", async () => {
    const controller = new AbortController();
    sign.mockImplementationOnce(async () => {
      controller.abort();
      return url;
    });
    await expect(readModelVersion(scope, rev, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchModel).not.toHaveBeenCalled();
  });
});

describe("readCurrentModelIdentity", () => {
  it("uses the current origin listing, with no revision pin or download", async () => {
    await expect(readCurrentModelIdentity(scope)).resolves.toEqual({ rev, blobOid: await gitBlobOid(model) });
    expect(list).toHaveBeenCalledExactlyOnceWith({ ...scope, routing: "default" });
    expect(sign).not.toHaveBeenCalled();
  });

  it("requires a valid base revision for hosted models", async () => {
    list.mockResolvedValue({ ...await listing(), rev: null });
    await expect(readCurrentModelIdentity(scope)).rejects.toThrow();
  });

  it("hashes large Desktop working files whose listings omit the blob", async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 1);
    const desktop = await listing(bytes);
    desktop.entries[0].blobOid = null;
    list.mockResolvedValue({ ...desktop, originMode: "desktop", rev: null });
    fetchModel.mockResolvedValue(new Response(bytes));
    await expect(readCurrentModelIdentity(scope)).resolves.toEqual({ rev: null, blobOid: await gitBlobOid(bytes) });
    expect(sign).toHaveBeenCalledExactlyOnceWith({ ...scope, routing: "default" });
  });
});
