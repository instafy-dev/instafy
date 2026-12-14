import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeFile, CodeWorkspace } from "../../../../types";
import { applyRestoredMap, mapRestoreProblem, restoreMap } from "../mapRestore";
import type { FileVersionMap } from "../mapVersionHistory";

const save = vi.hoisted(() => vi.fn());
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { save: { changes: save } } } }));
const scope = { projectId: "space", originId: "origin", path: "sites/harbor/map.config.json" };
const path = "sites/harbor/data/stops.geojson";
function snapshot(id: string, title = "Harbor", settings = {}): FileVersionMap {
  const rev = id.repeat(40);
  const blobOid = (title === "Harbor" ? "a" : "b").repeat(40);
  return {
    rev, title, blobOid, attribution: [], features: [], notes: [], warnings: [],
    files: [
      { path: scope.path, rev, blobOid, text: JSON.stringify({ title, layers: [{ data: "data/stops.geojson" }], ...settings }) },
      { path, rev, blobOid: rev, text: JSON.stringify({ id }) },
    ],
  };
}
const base = snapshot("3");
const selected = snapshot("2");
const next = "4".repeat(40);
const file: CodeFile = {
  id: "data", path, label: "stops", generated: base.files[1].text, modified: base.files[1].text,
  originId: scope.originId, blobOid: base.files[1].blobOid,
};
const success = { ok: true, via: "apply", originId: scope.originId, committed: true,
  rev: next, saved: [path], rejected: [], conflicted: [] };
const done = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  save.mockResolvedValue(success);
});

describe("restoring maps as a group", () => {
  it("writes only the changed layer while guarding every dependency, even after an unrelated edit", async () => {
    const other = { ...file, path: "notes.md", modified: "draft" };
    expect(await restoreMap(scope, base, selected, [file, other], done)).toBeNull();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      projectId: scope.projectId, originId: scope.originId, baseRev: base.rev,
      expected: { [scope.path]: base.blobOid, [path]: base.files[1].blobOid },
      files: [{ path, encoding: "utf8", content: selected.files[1].text }],
      commitMessage: "Restore map harbor from 22222222",
    });
    expect(done).toHaveBeenCalledExactlyOnceWith(base, selected, next);
  });

  it("restores both changed files in one save and refuses to confirm a partial response", async () => {
    const old = snapshot("1", "Waterfront");
    expect(await restoreMap(scope, base, old, [], done)).toContain("confirm");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].files).toEqual(old.files.map(f => ({ path: f.path, content: f.text, encoding: "utf8" })));
    expect(done).not.toHaveBeenCalled();
    save.mockResolvedValue({ ...success, saved: [scope.path, path] });
    expect(await restoreMap(scope, base, old, [], done)).toBeNull();
    expect(done).toHaveBeenCalledExactlyOnceWith(base, old, next);
  });

  it.each([
    { ...file, modified: "draft" }, { ...file, isNew: true }, { ...file, originId: "other" },
    { ...file, blobOid: "c".repeat(40) }, { ...file, path: scope.path, modified: "draft", blobOid: base.blobOid },
  ])("blocks unsafe buffers %#", async buffer => {
    expect(await restoreMap(scope, base, selected, [buffer], done)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("requires complete data, the same map, matching settings and unchanged sources", async () => {
    for (const unsafe of [
      base, { ...selected, warnings: ["external layer"] }, snapshot("2", "Harbor", { custom: "custom.js" }),
      snapshot("2", "Harbor", { layers: [{ data: "data/other.json" }] }),
      { ...selected, files: [selected.files[0], { ...selected.files[1], rev: base.rev }] },
      { ...selected, files: [selected.files[0], { ...selected.files[1], path: "sites/other/data/stops.geojson" }] },
    ]) {
      expect(await restoreMap(scope, base, unsafe, [], done)).toBeTruthy();
    }
    expect(mapRestoreProblem({ ...scope, path: "sites/other/map.config.json" }, base, selected, [])).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it("does not rebase a stale restore or trust an unconfirmed save", async () => {
    save.mockResolvedValueOnce({ ok: false, error: { code: "head_moved" } });
    expect(await restoreMap(scope, base, selected, [], done)).toContain("changed");
    expect(save).toHaveBeenCalledTimes(1);
    for (const override of [{ via: "sync" }, { originId: "other" }, { rev: null }, { committed: false }, { conflicted: [path] }]) {
      save.mockResolvedValueOnce({ ...success, ...override });
      expect(await restoreMap(scope, base, selected, [], done)).toContain("confirm");
    }
    expect(done).not.toHaveBeenCalled();
  });

  it("updates clean buffers without replacing a late keystroke, new read, other origin or unrelated file", () => {
    const update = applyRestoredMap(scope.originId, base, selected, next);
    const files = [file, { ...file, modified: "draft" }, { ...file, blobOid: "f".repeat(40) },
      { ...file, originId: "other" }, { ...file, path: "notes.md" }];
    const updated = update({ files } as CodeWorkspace);
    expect(updated.files[0]).toMatchObject({ generated: selected.files[1].text, modified: selected.files[1].text,
      blobOid: selected.files[1].blobOid, baseRev: next });
    files.slice(1).forEach((original, i) => expect(updated.files[i + 1]).toBe(original));
    expect(update(updated)).toBe(updated);
  });
});
