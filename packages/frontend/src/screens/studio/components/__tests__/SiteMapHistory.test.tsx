// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteMapHistory } from "../SiteMapHistory";
import type { MapCheckpoint } from "../LiveMapUpdate";
import { filesOwnRevisions } from "../filesVersioning";
import { followSavedRevision } from "../followSavedRevision";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(), follow: vi.fn(), feedback: vi.fn(), verified: vi.fn(),
  project: { activeProjectId: "space", canWriteProject: true, projectCapabilitiesResolved: true },
  availability: { issue: null as { kind: string } | null, recoveryVersion: 0 },
  versioning: { projectId: "space", originId: "origin", historyReady: true, mode: "stateless" },
  origin: { endpoint: "https://origin.test", presence: { status: "online" } },
}));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: {
  files: { listAt: mocks.list }, git: { revertPaths: mocks.follow },
} } }));
vi.mock("../../../../projects/useProject", () => ({ useProject: () => mocks.project }));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => ({
  desktopOrigin: mocks.origin,
  effectiveRuntimeId: "other",
  runtimeStatuses: ["other", "host"].map(runtimeId => ({
    runtimeId, status: "running", health: "online", origin: { originId: runtimeId + "-folder" },
  })),
}) }));
vi.mock("../../../../workspace/useActiveWorkspaceVersioning", () => ({ useActiveWorkspaceVersioning: () => mocks.versioning }));
vi.mock("../../../../workspace/WorkspaceAvailabilityProvider", () => ({ useWorkspaceAvailability: () => mocks.availability }));
vi.mock("../fileVersionHistory", async original => ({
  ...await original<typeof import("../fileVersionHistory")>(), readFileVersion: mocks.read,
}));
vi.mock("../MapHistory", () => ({
  MapHistory: ({ path, readOnly, compact }: { path: string; readOnly: boolean; compact: boolean }) =>
    <button data-path={path} data-compact={compact} data-readonly={readOnly}>Version history</button>,
}));

const config = "sites/walk/map.config.json";
const first = "0".repeat(40);
const listing = { ok: true, rev: first, originId: "origin", entries: [{ path: config, kind: "file" }] };

describe("Site map history", () => {
  const checkpoint = { current: null as MapCheckpoint | null };
  let root: Root;
  let container: HTMLDivElement;
  const history = () => container.querySelector<HTMLButtonElement>("button[data-path]");
  const render = async (folder = "sites/walk", runtimeId = "host", supportsMapResume = true) => {
    await act(async () => root.render(<SiteMapHistory projectId="space" pageFolder={folder}
      runtimeId={runtimeId} supportsMapResume={supportsMapResume} checkpoint={checkpoint} onUpdateMessage={mocks.feedback} onMapVerified={mocks.verified} />));
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    checkpoint.current = null;
    mocks.list.mockReset().mockResolvedValue(listing);
    mocks.read.mockReset().mockImplementation((_scope, rev) => ({
      text: '{"version":2,"layers":[]}', blobOid: rev,
    }));
    mocks.follow.mockReset().mockResolvedValue({ ok: true, moved: true, originId: "host-folder" });
    mocks.feedback.mockClear();
    mocks.verified.mockClear();
    mocks.versioning.mode = "stateless";
    mocks.availability.issue = null;
    mocks.availability.recoveryVersion = 0;
    mocks.versioning.historyReady = true;
    mocks.versioning.originId = "origin";
    mocks.project.canWriteProject = true;
    mocks.project.activeProjectId = "space";
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("allows view restoration only for an exact map file while it remains accessible", async () => {
    mocks.list.mockResolvedValueOnce({ ...listing, entries: [{ path: config, kind: "directory" }] });
    await render();
    expect(mocks.verified).toHaveBeenCalledExactlyOnceWith(null);
    mocks.verified.mockClear();
    mocks.availability.recoveryVersion++;
    await render();
    expect(mocks.verified.mock.calls).toEqual([["origin"]]);
    mocks.availability.issue = { kind: "access" };
    await render();
    expect(mocks.verified).toHaveBeenLastCalledWith(null);
  });

  it("reports denial or listing errors when a previously visible map is reopened", async () => {
    mocks.versioning.historyReady = false;
    await render();
    expect(mocks.verified).toHaveBeenCalledExactlyOnceWith(null);
    mocks.verified.mockClear();
    mocks.versioning.historyReady = true;
    mocks.list.mockRejectedValueOnce(new Error("offline"));
    await render();
    expect(mocks.verified).toHaveBeenCalledExactlyOnceWith(null);
  });

  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const target = { projectId: "space", runtimeId: "host", originId: "host-folder", saved: a };
  function push(rev = a, originId = "origin", projectId = "space", source = "git-service-hook") {
    window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
      detail: { projectId, kind: "workspace.commit", data: { originId, projectId, rev, source } },
    }));
  }
  function localSave() {
    filesOwnRevisions().recordCommit({
      projectId: "space", originId: "origin", rev: a, parentRev: b, deletes: [],
      writes: [{ path: config, blobOid: b }],
    });
  }
  function reconnect(projectId = "space") {
    window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId } }));
  }

  it("checks the authorized map head after a gap without refreshing an unchanged map", async () => {
    await render();
    const mounted = history();
    await act(async () => reconnect("other"));
    expect(mocks.list).toHaveBeenCalledOnce();
    await act(async () => reconnect());
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.list).toHaveBeenLastCalledWith({
      projectId: "space", originId: "origin", routing: "default", path: config, syncMode: "blocking",
    });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.follow).not.toHaveBeenCalled();
    expect(history()).toBe(mounted);
  });

  it("recovers a missed layer-only edit once, including a reconnect during initial verification", async () => {
    let finish!: () => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(listing); }));
    await render();
    await act(async () => reconnect());
    expect(mocks.list).toHaveBeenCalledOnce();
    configWithLayers();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a })
      .mockResolvedValueOnce(layers(a, b)).mockResolvedValueOnce(layers(first, first));
    await act(async () => finish());
    await act(async () => { localSave(); push(a); });
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
    expect(checkpoint.current?.rev).toBe(a);
    mocks.list.mockResolvedValueOnce({ ...listing, rev: b }).mockResolvedValueOnce(layers(b, b));
    await act(async () => reconnect());
    expect(checkpoint.current?.rev).toBe(b);
    expect(mocks.follow).toHaveBeenCalledOnce();
  });

  it("discards a delayed reconnect response after a newer receipt, reconnect or access loss", async () => {
    await render();
    let finish!: () => void;
    function delay() {
      mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...listing, rev: b }); }));
    }
    delay();
    await act(async () => reconnect());
    await act(async () => localSave());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
    await act(async () => finish());
    delay();
    await act(async () => reconnect());
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    await act(async () => reconnect());
    await act(async () => finish());
    delay();
    await act(async () => reconnect());
    mocks.availability.issue = { kind: "access" };
    await render();
    await act(async () => finish());
    expect(mocks.follow).toHaveBeenCalledOnce();
    expect(checkpoint.current?.rev).toBe(a);
  });

  it("does not move the checkout to an older head if a receipt arrives during layer verification", async () => {
    await render();
    let finish!: () => void;
    mocks.list.mockResolvedValueOnce({ ...listing, rev: b });
    mocks.read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ text: '{"version":2,"layers":[]}', blobOid: b });
    }));
    await act(async () => reconnect());
    await act(async () => localSave());
    await act(async () => finish());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
  });

  it("keeps local edits and the explicit retry when reconnect repeats a blocked head", async () => {
    await render();
    mocks.follow.mockResolvedValueOnce({ ok: true, moved: false, originId: target.originId });
    mocks.list.mockResolvedValue({ ...listing, rev: a });
    await act(async () => reconnect());
    await act(async () => reconnect());
    expect(mocks.follow).toHaveBeenCalledOnce();
    expect(mocks.feedback).toHaveBeenLastCalledWith(expect.stringMatching(/local changes/));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Retry map update"]')!.click());
    expect(mocks.follow).toHaveBeenCalledTimes(2);
    expect(mocks.feedback).toHaveBeenLastCalledWith(null);
  });

  it.each([
    { ...listing, rev: a, originId: "other" },
    { ...listing, rev: "bad" },
    { ...listing, rev: a, entries: [{ path: "other/map.config.json", kind: "file" }] },
    { ...listing, rev: a, entries: [] },
    null,
  ])("holds the map through an unverified reconnect and retries the latest head", async invalid => {
    await render();
    const mounted = history();
    if (invalid) mocks.list.mockResolvedValueOnce(invalid);
    else mocks.list.mockRejectedValueOnce(new Error("offline"));
    await act(async () => reconnect());
    expect(mocks.feedback).toHaveBeenLastCalledWith(expect.stringMatching(/out of date/));
    expect(mocks.follow).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: b });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Retry map update"]')!.click());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: b }));
    expect(mocks.feedback).toHaveBeenLastCalledWith(null);
    expect(history()).toBe(mounted);
  });

  it("follows a local restore once on the verified serving machine, even with its Git event", async () => {
    await render();
    await act(async () => { localSave(); push(); });
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: "space", runtimeId: "host", originId: "host-folder", paths: [], saved: a, routing: "default",
    }));
    await act(async () => push(b));
    expect(mocks.follow).toHaveBeenLastCalledWith(expect.objectContaining({ saved: b }));
    expect(history()?.dataset.path).toBe(config);
  });

  it("ignores another space, origin, event source, invalid hash and unrelated revisions", async () => {
    await render();
    await act(async () => {
      push(a, "another"); push(a, "origin", "another"); push("bad"); push(a, "origin", "space", "runtime");
    });
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.read.mockResolvedValueOnce({ text: '{"version":2,"layers":[]}', blobOid: first });
    await act(async () => push(b));
    expect(mocks.read).toHaveBeenCalledWith({ projectId: "space", originId: "origin", path: config, kind: "map" }, b);
    expect(mocks.follow).not.toHaveBeenCalled();
  });

  it("never guesses a runtime, writes as a reader, or follows a Desktop origin", async () => {
    await render("sites/walk", "gone");
    await act(async () => push());
    mocks.project.canWriteProject = false;
    await render();
    await act(async () => push());
    mocks.project.canWriteProject = true;
    mocks.versioning.mode = "desktop";
    await render();
    await act(async () => push());
    expect(mocks.follow).not.toHaveBeenCalled();
  });

  it("abandons a delayed read after access changes", async () => {
    let finish!: () => void;
    mocks.read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ text: '{"version":2,"layers":[]}', blobOid: a });
    }));
    await render();
    await act(async () => push());
    mocks.availability.issue = { kind: "access" };
    await render();
    await act(async () => finish());
    expect(mocks.follow).not.toHaveBeenCalled();
  });

  it("keeps a save received during map verification until the exact file is confirmed", async () => {
    let finish!: () => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(listing); }));
    await render();
    await act(async () => push());
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.follow).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: a }));
  });

  it("leaves a failed follow on screen and serializes the next update behind it", async () => {
    let finish!: () => void;
    mocks.follow.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }));
    await render();
    await act(async () => { push(); push(b); });
    expect(mocks.follow).toHaveBeenCalledOnce();
    expect(container.querySelector('[aria-label="Updating map"]')).toBeTruthy();
    await act(async () => finish());
    expect(mocks.feedback).toHaveBeenCalledWith(expect.stringMatching(/couldn’t update/));
    expect(mocks.follow).toHaveBeenLastCalledWith(expect.objectContaining({ saved: b }));
    expect(mocks.feedback).toHaveBeenLastCalledWith(null);
    expect(container.querySelector('[aria-label="Retry map update"]')).toBeNull();
  });

  it("keeps a comparison mounted and offers a retry when a local edit blocks the folder", async () => {
    mocks.follow.mockResolvedValueOnce({ ok: true, moved: false, originId: "host-folder" });
    await render();
    const mounted = history();
    await act(async () => push());
    expect(mocks.feedback).toHaveBeenCalledWith(expect.stringMatching(/local|unsaved/i));
    const retry = container.querySelector<HTMLButtonElement>('[aria-label="Retry map update"]');
    expect(retry).toBeTruthy();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    await act(async () => retry!.click());
    expect(mocks.follow).toHaveBeenCalledTimes(2);
    expect(mocks.feedback).toHaveBeenLastCalledWith(null);
    expect(history()).toBe(mounted);
  });

  function configWithLayers() {
    mocks.read.mockResolvedValue({ blobOid: first, text: JSON.stringify({ version: 2, layers: [
      { data: "data/stops.geojson" }, { data: "./data/shore.json" }, { data: "data/../secret.json" },
    ] }) });
  }
  function layers(rev: string, blobOid: string) {
    return { ...listing, rev, entries: [
      { path: "sites/walk/data/stops.geojson", kind: "file", blobOid },
      { path: "sites/walk/data/shore.json", kind: "file", blobOid: first },
    ] };
  }

  it("compares the recorded layer blobs across a multi-commit push and pins each folder read", async () => {
    await render();
    configWithLayers();
    mocks.list.mockResolvedValueOnce(layers(b, a)).mockResolvedValueOnce(layers(first, first));
    await act(async () => push(b));
    expect(mocks.list).toHaveBeenCalledTimes(3);
    for (const rev of [first, b]) {
      expect(mocks.list).toHaveBeenCalledWith({
        projectId: "space", originId: "origin", routing: "default", rev, path: "sites/walk/data",
      });
    }
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: b }));
    mocks.list.mockResolvedValueOnce(layers(a, a));
    await act(async () => push(a));
    expect(mocks.follow).toHaveBeenCalledOnce();
  });

  it.each([
    { ...listing, rev: a, entries: [] },
    { ...layers(a, b), originId: "other" },
    layers(b, b),
    layers(a, "invalid"),
  ])("holds the current view for a missing or unverified layer and clears a resolved retry", async response => {
    await render();
    configWithLayers();
    mocks.list.mockResolvedValueOnce(response);
    await act(async () => push());
    expect(mocks.follow).not.toHaveBeenCalled();
    expect(mocks.feedback).toHaveBeenCalledWith(expect.stringMatching(/out of date/));
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a })
      .mockResolvedValueOnce(layers(a, b)).mockResolvedValueOnce(layers(first, b));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Retry map update"]')!.click());
    expect(mocks.follow).not.toHaveBeenCalled();
    expect(mocks.feedback).toHaveBeenLastCalledWith(null);
    expect(container.querySelector('[aria-label="Retry map update"]')).toBeNull();
  });

  it("notices a revision saved while the map was hidden only on the same machine", async () => {
    await render();
    await act(async () => root.render(null));
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    await render();
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: a }));
    await act(async () => root.render(null));
    mocks.list.mockResolvedValueOnce({ ...listing, rev: b });
    await render("sites/walk", "other");
    expect(mocks.follow).toHaveBeenCalledOnce();
  });

  it("recognizes the hosted controller receipt and deduplicates the matching hook", async () => {
    await render();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: {
        projectId: "space", kind: "workspace.commit",
        data: { receiptId: "receipt", originMode: "hosted", originId: "origin", rev: a },
      } }));
    });
    expect(mocks.follow).toHaveBeenCalledOnce();
    await act(async () => push());
    expect(mocks.follow).toHaveBeenCalledOnce();
  });

  it("rechecks the serving machine after write access returns without replacing History", async () => {
    await render();
    const mounted = history();
    mocks.project.canWriteProject = false;
    await render();
    await act(async () => push());
    expect(mocks.follow).not.toHaveBeenCalled();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    mocks.project.canWriteProject = true;
    await render();
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: a }));
    expect(history()).toBe(mounted);
  });

  it("can follow a verified repair when the previous layer was missing", async () => {
    await render();
    configWithLayers();
    mocks.list.mockResolvedValueOnce(layers(a, b)).mockResolvedValueOnce({ ...listing, entries: [] });
    await act(async () => push());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: a }));
  });

  it("shares the pending checkout with chat Undo when the map receives the Git event first", async () => {
    let finish!: () => void;
    mocks.follow.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, moved: true, originId: target.originId });
    }));
    await render();
    await act(async () => push());
    const fromChat = followSavedRevision(target);
    expect(mocks.follow).toHaveBeenCalledOnce();
    await act(async () => finish());
    await expect(fromChat).resolves.toBe("current");
    expect(container.querySelector('[aria-label="Updating map"]')).toBeNull();
  });

  it("shares a confirmed Undo with a late map event only on the exact checkout and revision", async () => {
    await render();
    await followSavedRevision(target);
    await act(async () => push());
    expect(mocks.follow).toHaveBeenCalledOnce();
    await followSavedRevision({ ...target, projectId: "other-space" });
    await followSavedRevision({ ...target, runtimeId: "other-runtime" });
    await followSavedRevision({ ...target, originId: "other-origin" });
    await followSavedRevision({ ...target, saved: b });
    expect(mocks.follow).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(5_001);
    await followSavedRevision(target);
    expect(mocks.follow).toHaveBeenCalledTimes(6);
  });

  it("does not reuse a failed or unconfirmed checkout on retry", async () => {
    mocks.follow.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: true, moved: true, originId: "other" })
      .mockResolvedValueOnce({ ok: true, originId: target.originId });
    for (let i = 0; i < 3; i++) await expect(followSavedRevision(target)).resolves.toBe("failed");
    await expect(followSavedRevision(target)).resolves.toBe("current");
    expect(mocks.follow).toHaveBeenCalledTimes(4);
  });

  const retryUpdate = () => container.querySelector<HTMLButtonElement>('[aria-label="Retry map update"]');

  it("retries at the current saved head when a layer was repaired without a receipt", async () => {
    await render();
    const mounted = history();
    configWithLayers();
    mocks.list.mockResolvedValueOnce(layers(a, "invalid"));
    await act(async () => push());
    expect(retryUpdate()).toBeTruthy();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: b })
      .mockResolvedValueOnce(layers(b, b)).mockResolvedValueOnce(layers(first, first));
    await act(async () => retryUpdate()!.click());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...target, saved: b }));
    expect(checkpoint.current?.rev).toBe(b);
    expect(history()).toBe(mounted);
    expect(retryUpdate()).toBeNull();
  });

  it.each([true, false])("retries a receipt that arrived offline on reconnect (initial map present %s)", async present => {
    if (!present) mocks.list.mockResolvedValueOnce(null);
    await render();
    mocks.read.mockRejectedValueOnce(new Error("offline"));
    await act(async () => push());
    expect(retryUpdate()).toBeTruthy();
    expect(mocks.follow).not.toHaveBeenCalled();
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    await act(async () => reconnect());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
    expect(history()?.dataset.path).toBe(config);
    expect(retryUpdate()).toBeNull();
  });

  it("drops a late manual retry when a new save arrives", async () => {
    await render();
    mocks.read.mockRejectedValueOnce(new Error("configuration removed"));
    await act(async () => push());
    let finish!: () => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...listing, rev: a }); }));
    await act(async () => retryUpdate()!.click());
    await act(async () => push(b));
    await act(async () => finish());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: b }));
    expect(retryUpdate()).toBeNull();
  });

  it.each(["receipt", "reconnect", "retry"])("recovers a missing map at startup on %s", async trigger => {
    mocks.list.mockResolvedValueOnce({ ...listing, entries: [] });
    await render();
    expect(mocks.verified).toHaveBeenLastCalledWith(null);
    expect(history()).toBeNull();
    await act(async () => { push(a, "elsewhere"); reconnect("other"); });
    expect(mocks.list).toHaveBeenCalledOnce();
    if (trigger !== "receipt") mocks.list.mockResolvedValueOnce({ ...listing, rev: b });
    await act(async () => {
      if (trigger === "receipt") push(b);
      else if (trigger === "reconnect") reconnect();
      else retryUpdate()!.click();
    });
    if (trigger === "receipt") {
      expect(mocks.list).toHaveBeenCalledOnce();
      expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ path: config, originId: "origin" }), b);
    } else {
      expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ path: config, syncMode: "blocking" }));
    }
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...target, saved: b }));
    expect(checkpoint.current?.rev).toBe(b);
    expect(mocks.verified).toHaveBeenLastCalledWith("origin");
    expect(history()?.dataset.path).toBe(config);
    expect(retryUpdate()).toBeNull();
  });

  it("does not mistake the repaired head for an initially missing map after remount", async () => {
    mocks.list.mockResolvedValueOnce(null);
    await render();
    await act(async () => root.render(null));
    mocks.list.mockResolvedValueOnce({ ...listing, rev: a });
    await render();
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: config }), a);
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
  });

  it("keeps the newest repair when another receipt arrives during layer verification", async () => {
    mocks.list.mockResolvedValueOnce(null);
    await render();
    let finish!: () => void;
    mocks.read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ text: '{"version":2,"layers":[]}', blobOid: a });
    }));
    await act(async () => push(a));
    await act(async () => push(b));
    await act(async () => finish());
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ saved: b }));
    expect(checkpoint.current?.rev).toBe(b);
    expect(history()?.dataset.path).toBe(config);
  });

  it("drops recovery controls and a delayed response when the frame loses map support", async () => {
    mocks.list.mockResolvedValueOnce(null);
    await render();
    let finish!: () => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...listing, rev: a }); }));
    await act(async () => retryUpdate()!.click());
    await render("sites/walk", "host", false);
    await act(async () => finish());
    expect(mocks.follow).not.toHaveBeenCalled();
    expect(retryUpdate()).toBeNull();
    expect(mocks.verified).not.toHaveBeenCalledWith("origin");
  });

  it("rechecks a save received before both a failed listing and the map handshake", async () => {
    let finish!: () => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }));
    await render("sites/walk", "host", false);
    await act(async () => push());
    await act(async () => finish());
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(retryUpdate()).toBeNull();
    await render();
    expect(mocks.follow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
  });

  it("leaves ordinary sites alone and never follows an invalid listing advertised as a map", async () => {
    mocks.list.mockResolvedValue({ ...listing, rev: "bad" });
    await render("sites/walk", "host", false);
    await act(async () => { push(); reconnect(); });
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(history()).toBeNull();
    expect(retryUpdate()).toBeNull();
    await render();
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.verified).not.toHaveBeenCalledWith("origin");
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.follow).not.toHaveBeenCalled();
  });

  it("rechecks the map on workspace recovery if the initial read failed", async () => {
    mocks.list.mockRejectedValueOnce(new Error("offline"));
    await render("sites/walk", "host", false);
    expect(history()).toBeNull();
    mocks.availability.recoveryVersion++;
    await render();
    expect(history()?.dataset.path).toBe(config);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("looks up the exact map configuration, allows read-only comparison and hides on access loss", async () => {
    await render();
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith({
      projectId: "space", originId: "origin", path: config, routing: "default",
    });
    expect(history()?.dataset).toMatchObject({ path: config, compact: "true", readonly: "false" });
    mocks.project.canWriteProject = false;
    await render();
    expect(history()?.dataset.readonly).toBe("true");
    mocks.availability.issue = { kind: "access" };
    await render();
    expect(history()).toBeNull();
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it("does not probe arbitrary paths, legacy origins or another space", async () => {
    await render("sites/../walk");
    await render("https://example.invalid/map");
    mocks.versioning.historyReady = false;
    await render();
    mocks.versioning.historyReady = true;
    mocks.project.activeProjectId = "another-space";
    await render();
    expect(history()).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each([
    { ...listing, entries: [] },
    { ...listing, originId: "another-origin" },
    { ...listing, entries: [{ path: config, kind: "directory" }] },
    { ...listing, entries: [{ path: "sites/other/map.config.json", kind: "file" }] },
    { ok: false },
  ])("ignores a missing or mismatched configuration %o", async result => {
    mocks.list.mockResolvedValueOnce(result);
    await render("sites/walk", "host", false);
    expect(history()).toBeNull();
  });

  it("drops the previous listing when the origin changes", async () => {
    let finish!: (value: typeof listing) => void;
    mocks.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render();
    mocks.versioning.originId = "new-origin";
    mocks.list.mockResolvedValueOnce({ ...listing, entries: [], originId: "new-origin" });
    await render();
    await act(async () => finish(listing));
    expect(history()).toBeNull();
  });
});
