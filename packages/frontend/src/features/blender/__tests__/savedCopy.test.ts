import { beforeEach, describe, expect, it, vi } from "vitest";
import { controllerClient, type ControllerWorkspaceEntry } from "../../../sdk/instafy";
import { gitBlobOid } from "../../../utils/gitBlobOid";
import { blenderChangeReview } from "../savedCopy";

vi.mock("../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { listAt: vi.fn(), readAt: vi.fn() } } },
}));

const list = vi.mocked(controllerClient.workspace.files.listAt);
const read = vi.mocked(controllerClient.workspace.files.readAt);
const base = "1".repeat(40);
const head = "2".repeat(40);
const scope = { projectId: "space", originId: "origin", base, head };
const origin = { projectId: scope.projectId, originId: scope.originId, routing: "default" };
const group = { label: "teal.glb", primaryPath: "teal.glb", paths: ["teal.glb", "teal.blend", "teal.scene.json"] };
const paths = (names: string[]) => names.map(path => ({ path, changeType: "created" as const }));
const selection = { blob: "a".repeat(40), nodeIndex: 0, name: "Base" };

async function saved(stem: string, rev: string, patch: Record<string, unknown> = {}) {
  const copy = rev === head;
  const glb = { path: stem + ".glb", blob: (copy ? "c" : "a").repeat(40), bytes: 124 };
  const blend = { path: stem + ".blend", blob: (copy ? "d" : "b").repeat(40), bytes: 4096 };
  const path = stem + ".scene.json";
  const record = {
    blender: "4.3.2", glb, blend, parts: [{ name: "Base", nodeIndex: 0 }],
    ...(copy && { parentBlob: "b".repeat(40), selection }), ...patch,
  };
  const text = JSON.stringify(record, null, 2) + "\n";
  const blobOid = await gitBlobOid(text);
  const file = {
    path, rev, originId: origin.originId, blobOid, contentText: null, contentBase64: btoa(text),
    size: text.length, encoding: "base64", mimeType: "application/json", isText: true,
  };
  const entries: ControllerWorkspaceEntry[] = [
    { name: path, path, kind: "file", size: file.size, blobOid },
    ...[glb, blend].map(item => ({
      name: item.path, path: item.path, kind: "file" as const, size: item.bytes, blobOid: item.blob,
    })),
  ];
  return { entries, file };
}

async function setup(copyPatch = {}, parentPatch = {}) {
  const parent = await saved("pedestal", base, parentPatch);
  const copy = await saved("teal", head, copyPatch);
  const before = { ok: true as const, rev: base, originId: origin.originId, originMode: "hosted", entries: parent.entries };
  const after = { ...before, rev: head, entries: [...structuredClone(parent.entries), ...copy.entries] };
  list.mockImplementation(async ({ rev }) => rev === head ? after : before);
  read.mockImplementation(async ({ rev }) => ({ ok: true, file: rev === head ? copy.file : parent.file }));
  return { before, after, copy, parent };
}

function resolve(signal = new AbortController().signal) {
  return blenderChangeReview.findBeforePath!({ ...scope, group, signal });
}

beforeEach(() => vi.resetAllMocks());

describe("Blender change review", () => {
  it("groups a single complete trio without claiming unrelated changes or reading files", () => {
    const changes = paths(["recipe.json", "teal.scene.json", "other.glb", "teal.blend", "teal.glb"]);
    expect(blenderChangeReview.resolve(changes)).toEqual(group);
    expect(blenderChangeReview.resolve([...changes, ...paths(["teal-change.json", "other-recipe.json"])]))
      .toEqual({ ...group, paths: [...group.paths, "teal-change.json"] });
    expect(blenderChangeReview.resolve([...changes, ...paths(["other.blend", "other.scene.json"])])).toBeNull();
    expect(blenderChangeReview.resolve(changes.slice(1, 4))).toBeNull();
    expect(blenderChangeReview.resolve([...changes.slice(0, 4), { path: "teal.glb", changeType: "deleted" }])).toBeNull();
    for (const stem of ["../private", "files/pedestal", ".hidden", "id_rsa"]) {
      expect(blenderChangeReview.resolve(paths(group.paths.map(path => path.replace("teal", stem))))).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([selection, undefined])("verifies saved source and copy, including optional part selection %o", async selected => {
    await setup({ selection: selected });
    await expect(resolve()).resolves.toBe("pedestal.glb");
    expect(list.mock.calls).toEqual([
      [{ ...origin, path: "", rev: head }], [{ ...origin, path: "", rev: base }],
    ]);
    expect(read.mock.calls).toEqual([
      [{ ...origin, path: "teal.scene.json", rev: head }],
      [{ ...origin, path: "pedestal.scene.json", rev: base }],
    ]);
  });

  it("compares undo with the edit it reversed and checks the exact source record", async () => {
    const pin = (await saved("pedestal", base)).file.blobOid;
    const undo = { undoOf: "b".repeat(40), undoOfRecordBlob: pin, parentBlob: "f".repeat(40), selection: undefined };
    await setup(undo);
    await expect(resolve()).resolves.toBe("pedestal.glb");
    for (const patch of [
      { ...undo, undoOfRecordBlob: undefined }, { ...undo, undoOf: undefined },
      { ...undo, undoOfRecordBlob: "a".repeat(40) }, { parentRecordBlob: "f".repeat(40) },
    ]) {
      await setup(patch);
      await expect(resolve()).resolves.toBeNull();
    }
    const { before, after } = await setup({ parentRecordBlob: pin });
    const duplicate = await saved("previous", base);
    before.entries.push(...duplicate.entries);
    after.entries.push(...duplicate.entries);
    await expect(resolve()).resolves.toBe("pedestal.glb");
  });

  it("rejects a stale, forged or ambiguous source without reading metadata-selected paths", async () => {
    for (const patch of [
      { parentBlob: undefined }, { parentBlob: selection.blob }, { parentBlob: "../secret" },
      { blend: { path: "pedestal.blend", blob: "d".repeat(40), bytes: 4096 } },
      { glb: { path: "../secret.glb", blob: "c".repeat(40), bytes: 124 } },
      { selection: { ...selection, nodeIndex: 1 } }, { selection: { ...selection, blob: "e".repeat(40) } },
      { parts: [{ name: "Other", nodeIndex: 0 }] },
    ]) {
      await setup(patch);
      await expect(resolve()).resolves.toBeNull();
    }
    for (const patch of [
      { blend: { path: "pedestal.blend", blob: "d".repeat(40), bytes: 4096 } },
      { glb: { path: "pedestal.glb", blob: "a".repeat(40), bytes: 125 } },
      { parts: [{ name: "Base", nodeIndex: 0 }, { name: "Base", nodeIndex: 1 }] },
    ]) {
      await setup({}, patch);
      await expect(resolve()).resolves.toBeNull();
    }
    const { before } = await setup();
    before.entries.push({ ...before.entries[2], path: "another.blend" });
    await expect(resolve()).resolves.toBeNull();
    expect(new Set(read.mock.calls.map(([request]) => request.path))).toEqual(new Set(["teal.scene.json", "pedestal.scene.json"]));
  });

  it("declines wrong pins, pre-existing copies, changed sources and mismatched scene records", async () => {
    for (const mutate of [
      ({ after }) => { after.rev = base; },
      ({ before }) => { before.originId = "other"; },
      ({ copy, before }) => { before.entries.push(copy.entries[1]); },
      ({ after }) => { after.entries[1].blobOid = "f".repeat(40); },
      ({ copy }) => { copy.entries[0].size = 65537; },
      ({ copy }) => { copy.entries[0].blobOid = "f".repeat(40); },
      ({ copy }) => { copy.entries[1].kind = "directory"; },
      ({ parent }) => { parent.file.contentBase64 = btoa("x".repeat(parent.file.size)); },
    ] as ((data: Awaited<ReturnType<typeof setup>>) => void)[]) {
      mutate(await setup());
      await expect(resolve()).resolves.toBeNull();
    }
  });

  it("checks cancellation between reads and never falls back to current files", async () => {
    const { after } = await setup();
    const controller = new AbortController();
    list.mockImplementationOnce(async () => { controller.abort(); return after; });
    await expect(resolve(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(read).toHaveBeenCalledTimes(1);
    list.mockRejectedValueOnce(new Error("unavailable"));
    await expect(resolve()).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads just the saved scene record for a new model with no parent", async () => {
    await setup({ parentBlob: undefined });
    await expect(resolve()).resolves.toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
