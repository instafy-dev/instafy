import { beforeEach, describe, expect, it, vi } from "vitest";
import { controllerClient } from "../../../../sdk/instafy";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { listFileVersions, readFileVersion } from "../fileVersionHistory";

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    workspace: {
      git: { fetchHistory: vi.fn(), fetchHistoryReview: vi.fn() },
      files: { readAt: vi.fn() },
    },
  },
}));

const history = vi.mocked(controllerClient.workspace.git.fetchHistory);
const review = vi.mocked(controllerClient.workspace.git.fetchHistoryReview);
const read = vi.mocked(controllerClient.workspace.files.readAt);
const scope = { projectId: "space", originId: "origin", path: "docs/walk.md" };
const origin = { projectId: scope.projectId, originId: scope.originId, routing: "default" };
const commit = "a".repeat(40);
const changed = { path: scope.path, code: "M" };

function entry(id: string) {
  return {
    commit: id.repeat(40), shortCommit: id.repeat(8), committedAt: "2026-01-03T11:00:00Z",
    authorName: "Ada", authorEmail: "ada@example.test", subject: "Save " + id,
  };
}

async function saved(bytes: Uint8Array) {
  return {
    path: scope.path, originId: scope.originId, rev: commit, blobOid: await gitBlobOid(bytes),
    contentBase64: btoa(String.fromCharCode(...bytes)), size: bytes.length, encoding: "base64",
    isText: true, mimeType: "text/plain", contentText: new TextDecoder().decode(bytes),
  };
}

beforeEach(() => vi.resetAllMocks());

describe("listFileVersions", () => {
  it("counts workspace commits for paging, listing only versions that wrote the exact file", async () => {
    history.mockResolvedValue({ supported: true, entries: ["a", "b", "c", "d"].map(entry), hasMore: true });
    const files = [
      [changed, { path: "neighbor.md", code: "A" }],
      [{ path: "walk.md", code: "M" }],
      [{ ...changed, code: "D" }],
      [{ ...changed, code: "R" }],
    ];
    review.mockImplementation(async ({ commit }) => ({ supported: true, commit, entries: files.shift()! }));

    const page = await listFileVersions(scope, 8);
    expect(history).toHaveBeenCalledExactlyOnceWith({ ...origin, skip: 8, limit: 8 });
    expect(review).toHaveBeenNthCalledWith(1, { ...origin, commit });
    expect(page.nextSkip).toBe(12);
    expect(page.versions.map(row => row.commit)).toEqual([commit, entry("d").commit]);
    expect(page.versions[0]).not.toHaveProperty("authorEmail");
    expect(read).not.toHaveBeenCalled();
  });

  it("can page past unrelated commits and stops on an empty response", async () => {
    history.mockResolvedValueOnce({ supported: true, entries: [entry("a")], hasMore: true })
      .mockResolvedValueOnce({ supported: true, entries: [], hasMore: true });
    review.mockResolvedValue({ supported: true, commit, entries: [] });
    expect(await listFileVersions(scope)).toEqual({ versions: [], nextSkip: 1 });
    expect(await listFileVersions(scope, 1)).toEqual({ versions: [], nextSkip: null });
  });

  it("does not take the Desktop lock for a discarded History effect", async () => {
    const controller = new AbortController();
    history.mockResolvedValue({ supported: true, entries: [entry("a")] });
    review.mockResolvedValue({ supported: true, commit, entries: [changed] });
    const discarded = listFileVersions(scope, 0, controller.signal);
    controller.abort();
    const active = listFileVersions(scope, 0, new AbortController().signal);
    await expect(discarded).rejects.toMatchObject({ name: "AbortError" });
    expect((await active).versions).toHaveLength(1);
    expect(history).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("stops scheduling reviews after the viewer closes", async () => {
    const controller = new AbortController();
    history.mockResolvedValue({ supported: true, entries: [entry("a"), entry("b")] });
    review.mockImplementationOnce(async () => {
      controller.abort();
      return { supported: true, commit, entries: [changed] };
    });
    await expect(listFileVersions(scope, 0, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it.each([{ busy: true }, { error: "rev_not_found" }, { commit: entry("b").commit }])(
    "does not report missing versions on a failed or stale review %o",
    async patch => {
      history.mockResolvedValue({ supported: true, entries: [entry("a")] });
      review.mockResolvedValue({ supported: true, commit, entries: [], ...patch });
      await expect(listFileVersions(scope)).rejects.toThrow("history");
    },
  );
});

describe("map history", () => {
  const map = { ...scope, path: "sites/walk/map.config.json", kind: "map" as const };
  const layer = { path: "sites/walk/data/stops.geojson", code: "M" };

  it("counts config changes and layer-only saves using each commit’s own configuration", async () => {
    history.mockResolvedValue({ supported: true, entries: ["a", "b", "c", "d", "e", "f"].map(entry), hasMore: true });
    const files = [
      [{ path: map.path, code: "M" }, layer],
      [layer, { path: "sites/walk/data/version.json", code: "M" }],
      [{ ...layer, code: "R" }],
      [layer], // A spare layer at this revision.
      [{ path: map.path, code: "D" }, layer],
      [{ path: "sites/walk/data/version.json", code: "M" }, { path: "sites/walk-2/data/stops.geojson", code: "M" }],
    ];
    review.mockImplementation(async ({ commit }) => ({ supported: true, commit, entries: files.shift()! }));
    read.mockImplementation(async ({ rev }) => {
      const data = rev === entry("d").commit ? "data/places.geojson" : "./data/stops.geojson";
      const config = JSON.stringify({ version: 2, layers: [{ type: "points", id: "pins", data }] });
      return { ok: true, file: { ...await saved(new TextEncoder().encode(config)), rev, path: map.path } };
    });

    const page = await listFileVersions(map);
    expect(page.versions.map(row => row.commit)).toEqual(["a", "b", "c"].map(id => entry(id).commit));
    expect(page.nextSkip).toBe(6);
    expect(read.mock.calls.map(([request]) => request)).toEqual(["b", "c", "d"].map(id => ({
      ...origin, path: map.path, rev: entry(id).commit,
    })));
  });

  it("skips a dataset saved before the map existed, but reports an unverifiable read", async () => {
    history.mockResolvedValue({ supported: true, entries: [entry("a")] });
    review.mockResolvedValue({ supported: true, commit, entries: [layer] });
    read.mockResolvedValueOnce({
      ok: false, notFound: true, originId: map.originId, originMode: "hosted",
      error: { status: 404, code: "not_found", message: "Missing", routeUnavailable: false },
    }).mockResolvedValueOnce(null);
    await expect(listFileVersions(map)).resolves.toEqual({ versions: [], nextSkip: null });
    await expect(listFileVersions(map)).rejects.toThrow("verify");
  });

  it("requires a canonical map path and leaves ordinary config file history unchanged", async () => {
    await expect(listFileVersions({ ...map, path: "sites/map.config.json" })).rejects.toThrow();
    expect(history).not.toHaveBeenCalled();
    history.mockResolvedValue({ supported: true, entries: [entry("a")] });
    review.mockResolvedValue({ supported: true, commit, entries: [layer] });
    expect(await listFileVersions({ ...scope, path: map.path })).toEqual({ versions: [], nextSkip: null });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("readFileVersion", () => {
  it.each(["", "\uFEFFLisboa · café\r\n  \n"])("preserves the original UTF-8 bytes of %j", async text => {
    const file = await saved(new TextEncoder().encode(text));
    read.mockResolvedValue({ ok: true, file });
    await expect(readFileVersion(scope, commit)).resolves.toEqual({ text, rev: commit, blobOid: file.blobOid });
    expect(read).toHaveBeenCalledExactlyOnceWith({ ...origin, path: scope.path, rev: commit });
  });

  it.each([
    { rev: null }, { rev: entry("b").commit }, { path: "other.md" }, { originId: "other" },
    { blobOid: entry("b").commit }, { size: 2_000_000 }, { isText: false },
  ])("rejects unsafe reads %o", async patch => {
    read.mockResolvedValue({ ok: true, file: { ...await saved(new Uint8Array()), ...patch } });
    await expect(readFileVersion(scope, commit)).rejects.toThrow();
  });

  it.each([0, 0xff])("refuses binary or malformed UTF-8 even for a Markdown file (%i)", async byte => {
    read.mockResolvedValue({ ok: true, file: await saved(new Uint8Array([byte])) });
    await expect(readFileVersion(scope, commit)).rejects.toThrow("UTF-8");
  });

  it("never falls back to current contents or an unpinned origin", async () => {
    await expect(readFileVersion(scope, "HEAD")).rejects.toThrow();
    await expect(readFileVersion({ ...scope, originId: "" }, commit)).rejects.toThrow();
    await expect(readFileVersion({ ...scope, path: "../walk.md" }, commit)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
