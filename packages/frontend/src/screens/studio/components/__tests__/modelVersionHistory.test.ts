import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triangle } from "../../../../ar/__tests__/triangle";
import { MAX_MODEL_BYTES } from "../../../../ar/modelFile";
import { controllerClient } from "../../../../sdk/instafy";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { readCurrentModelIdentity, readModelVersion } from "../modelVersionHistory";

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { listAt: vi.fn(), getRawUrl: vi.fn() } } },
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
