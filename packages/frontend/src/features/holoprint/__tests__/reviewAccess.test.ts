import { beforeEach, describe, expect, it, vi } from "vitest";
import { attachment, connect, currentBytes, loadSnapshot, verifyTransfer, type ReviewInput } from "../reviewAccess";
import { findStation, profile } from "../station";

const api = vi.hoisted(() => ({ list: vi.fn(), upsert: vi.fn() }));
vi.mock("../../../sdk/instafy/controllerClient", () => ({
  controllerClient: { integrations: { listForProject: api.list, upsert: api.upsert } },
}));
vi.mock("../station", async importOriginal => ({
  ...await importOriginal<typeof import("../station")>(),
  findStation: vi.fn(),
}));

const bytes = new Uint8Array([7, 23, 10]);
const current = { bytes, revision: "saved" };
const printer = { id: "bench", ...profile };
const record = {
  id: "attachment", updatedAt: "2026-12-15T00:00:00.001001Z", provider: "holoprint", capabilities: ["print_review"],
  connectionType: "local_provider", status: "attached", metadata: {},
};
const key = JSON.stringify([record.id, record.updatedAt]);
const attached = { success: true, integrations: [record] };
const viewer: ReviewInput = {
  printer, projectId: "space", originId: "origin", path: "stone.glb", blobOid: "sha", blockedReason: null,
  verifySaved: vi.fn(), readSaved: vi.fn(),
};
const { signal } = new AbortController();

describe("authorization and freshness of model reviews", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.list.mockResolvedValue(attached);
    vi.mocked(findStation).mockResolvedValue(printer);
    vi.mocked(viewer.readSaved).mockResolvedValue(current);
    vi.mocked(viewer.verifySaved).mockResolvedValue(current.revision);
  });

  it("only requests an attachment when explicitly asked in a space without an existing binding", async () => {
    api.list.mockResolvedValue({ success: true, integrations: [] });
    expect(await attachment("space")).toBeNull();
    expect(api.upsert).not.toHaveBeenCalled();
    api.upsert.mockImplementation(async () => {
      api.list.mockResolvedValue(attached);
      return { success: true, integration: record };
    });
    expect(await connect("space", signal)).toEqual(key);
    expect(await connect("space", signal)).toEqual(key);
    expect(api.upsert).toHaveBeenCalledExactlyOnceWith("space", "holoprint", expect.objectContaining({
      capabilities: ["print_review"], connectionType: "local_provider",
    }));
    expect(viewer.readSaved).not.toHaveBeenCalled();
  });

  it.each([{ updatedAt: "" }, { status: "detached" }, { metadata: { enabled: false } }, { capabilities: ["camera"] }])(
    "does not re-enable or expand restricted bindings %j", async override => {
      api.list.mockResolvedValue({ success: true, integrations: [{ ...record, ...override }] });
      await expect(connect("space", signal)).rejects.toThrow();
      expect(api.upsert).not.toHaveBeenCalled();
    },
  );

  async function checked(saved: Awaited<ReturnType<typeof loadSnapshot>>) {
    const data = await currentBytes(viewer, saved, signal);
    await verifyTransfer(viewer, saved, signal);
    return data;
  }

  it.each(["disconnect", "reconnect", "station change"])("rejects a %s during the model download", async change => {
    const saved = await loadSnapshot(viewer, key, signal);
    let resolve!: (value: typeof current) => void;
    vi.mocked(viewer.readSaved).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const transfer = checked(saved);
    if (change === "station change") {
      vi.mocked(findStation).mockResolvedValue({ ...printer, id: "replacement" });
    } else {
      const newer = { ...record, updatedAt: "2026-12-15T00:00:00.001002Z" };
      api.list.mockResolvedValue({ success: true, integrations: change === "disconnect" ? [] : [newer] });
    }
    resolve(current);
    await expect(transfer).rejects.toThrow();
    expect(api.upsert).not.toHaveBeenCalled();
  });

  it.each(["station", "revision"])("waits for the %s before confirming the connection", async slow => {
    const saved = await loadSnapshot(viewer, key, signal);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    if (slow === "station") vi.mocked(findStation).mockReturnValueOnce(pending.then(() => printer));
    else vi.mocked(viewer.verifySaved).mockReturnValueOnce(pending.then(() => current.revision));
    const checking = verifyTransfer(viewer, saved, signal);
    expect(api.list).not.toHaveBeenCalled();
    api.list.mockResolvedValue({ success: true, integrations: [] });
    release();
    await expect(checking).rejects.toThrow();
    expect(api.list).toHaveBeenCalledOnce();
  });

  it("loads a fresh copy and refuses changed source, access or printer before transfer", async () => {
    const saved = await loadSnapshot(viewer, key, signal);
    const fresh = new Uint8Array(bytes);
    vi.mocked(viewer.readSaved).mockResolvedValueOnce({ ...current, bytes: fresh });
    expect(await currentBytes(viewer, saved, signal)).toBe(fresh);
    const check = () => expect(checked(saved)).rejects.toThrow();
    api.list.mockResolvedValueOnce({ success: false });
    await check();
    api.list.mockResolvedValueOnce({ success: true, integrations: [{ ...record, id: "different" }] });
    await check();
    vi.mocked(findStation).mockResolvedValueOnce({ ...printer, id: "other" });
    await check();
    vi.mocked(viewer.readSaved).mockResolvedValueOnce({ ...current, bytes: new Uint8Array([6]) });
    await check();
    vi.mocked(viewer.readSaved).mockResolvedValueOnce({ ...current, revision: "other" });
    await check();
    vi.mocked(viewer.verifySaved).mockResolvedValueOnce("newer");
    await check();
    await expect(currentBytes(viewer, saved, AbortSignal.abort())).rejects.toThrow();
    expect(api.upsert).not.toHaveBeenCalled();
  });
});
