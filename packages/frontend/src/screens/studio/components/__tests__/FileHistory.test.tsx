// @vitest-environment jsdom
import { act, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeFile } from "../../../../types";
import { modelChangeReview } from "../../../../features/artifactReviews/modelChangeReview";
import { FileHistory, type UseFileVersion } from "../FileHistory";

const api = vi.hoisted(() => ({
  list: vi.fn(), read: vi.fn(), model: vi.fn(), reload: vi.fn(), restore: vi.fn(), status: vi.fn(),
  map: vi.fn(), save: vi.fn(), snapshot: vi.fn(), camera: vi.fn(),
}));
vi.mock("../fileVersionHistory", () => ({
  listFileVersions: api.list, readFileVersion: api.read, OBJECT_ID: /^[a-f0-9]{40}$/,
  pinnedOrigin: (scope: unknown) => scope,
}));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { save: { changes: api.save } } } }));
vi.mock("../mapVersionHistory", () => ({ readMapVersion: api.map }));
vi.mock("../modelVersionHistory", () => ({ readModelVersion: api.model, readSavedModelSnapshot: api.snapshot }));
vi.mock("../../../../ar/ModelVersionPreview", () => ({
  default: ({ label, onReady, framingRadius, cameraLink }: {
    label: string; onReady: (radius: number) => void; framingRadius: number; cameraLink: unknown;
  }) => {
    api.camera(label, cameraLink);
    return <button data-radius={framingRadius} onClick={() => onReady(label === "Selected version" ? 1 : 2)}>
      {label} ready
    </button>;
  },
}));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: api.status }) }));
vi.mock("../../../../components/aria/StudioModal", () => ({
  StudioDialogModal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));

const newest = "3".repeat(40);
const previous = "2".repeat(40);
const original = "1".repeat(40);
const file: CodeFile = {
  id: "file", path: "walk.md", label: "walk.md", directory: "", kind: "file", originId: "origin",
  generated: "market", modified: "market", baseRev: newest, blobOid: "blob-" + newest,
};
const version = (commit: string) => ({
  commit, shortCommit: commit.slice(0, 7), subject: "Save walk", committedAt: "2026-01-03T08:13:00Z",
});
const content = (rev: string) => ({
  rev, blobOid: "blob-" + rev, text: rev === newest ? "market" : rev === previous ? "lighthouse" : "harbor",
});

describe("File history", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    api.list.mockResolvedValue({ versions: [newest, previous, original].map(version), nextSkip: null });
    api.read.mockImplementation(async (_, rev) => content(rev));
    api.model.mockImplementation(async (_, rev) => ({
      rev, blobOid: "blob-" + rev, bytes: Uint8Array.of(Number(rev[0])),
    }));
    api.snapshot.mockResolvedValue({ rev: newest, blobOid: "copy", bytes: Uint8Array.of(9) });
    api.restore.mockResolvedValue(null);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(current = file, readOnly = false, onUseVersion?: UseFileVersion) {
    await act(async () => root.render(
      <FileHistory kind="document" projectId="space" originId="origin" file={current} compact={false} readOnly={readOnly}
        saving={false} restore={api.restore} onUseVersion={onUseVersion} />,
    ));
  }
  async function renderModel(dirty = false, busy = false, blobOid = "blob-" + newest) {
    await act(async () => root.render(
      <FileHistory kind="model" projectId="space" originId="origin" compact={false} readOnly={false}
        file={{ path: "marker.glb", blobOid, dirty, busy }} saving={false} restore={api.restore} reload={api.reload} />,
    ));
  }
  async function renderCopies(paths: string[], dirty: string[] = [], onUseVersion?: UseFileVersion) {
    const files = ["marker.glb", ...paths].map(path => ({ path }));
    await act(async () => root.render(
      <FileHistory kind="model" projectId="space" originId="origin" compact={false} readOnly={false}
        file={{ path: "marker.glb", blobOid: "blob-" + newest, dirty: false, busy: false }} saving={false}
        modelTabs={{ conversationId: "chat", files, dirtyFiles: new Set(dirty) }}
        restore={api.restore} reload={api.reload} onUseVersion={onUseVersion} />,
    ));
  }
  const action = () => container.querySelector<HTMLButtonElement>('[data-testid="file-version-restore"]');
  const useInChat = () => container.querySelector<HTMLButtonElement>('[data-testid="file-version-use-in-chat"]');
  const previews = () => Array.from(container.querySelectorAll("pre"), element => element.textContent);
  async function settlePreview() {
    // The comparison and its canvas or map are separately lazy.
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { await vi.dynamicImportSettled(); });
  }
  async function click(label: string) {
    const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
    if (label === "History" || label === "Map history") await settlePreview();
  }
  async function choose(label: string, commit: string) {
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
    await act(async () => {
      select.value = commit;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("references the chosen save from a read-only document, leaving the draft alone", async () => {
    const useVersion = vi.fn();
    const draft = { ...file, modified: "private draft" };
    await render(draft, true, useVersion);
    await click("History");
    await choose("Selected version", original);
    await choose("Compare with", previous);
    expect(action()).toBeNull();
    await click("Use in chat");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith(file.path, { revision: original, blobOid: content(original).blobOid });
    expect(draft.modified).toBe("private draft");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(api.restore).not.toHaveBeenCalled();
  });

  it("highlights individual CSV cells and can show both complete saved files without new reads", async () => {
    const csv = (fee: number) => 'Name,Fee\n"Lisbon, PT",' + fee + '\nPorto,6';
    api.read.mockImplementation(async (_, rev) => ({ ...content(rev), text: csv(rev === previous ? 12 : 18) }));
    await render({ ...file, path: "walk.csv" });
    await click("History");
    expect(container.querySelectorAll('ol[aria-label="Cell changes"] li')).toHaveLength(1);
    expect(container.textContent).toContain("Column 2 · Fee");
    expect(container.textContent).toContain("Selected version · Row 2");
    expect(container.textContent).toContain("Compare with · Row 2");
    expect([...container.querySelectorAll("mark")].map(node => node.textContent)).toEqual(["12", "18"]);
    await click("Show full text");
    expect(previews()).toEqual([csv(12), csv(18)]);
    await click("Show changes");
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(api.restore).not.toHaveBeenCalled();
  });

  it("links views and downloads the exact verified history version and copy without reading either again", async () => {
    api.list.mockResolvedValue({ versions: [version(original)], nextSkip: null });
    const downloads: string[] = [];
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(blob: Blob) {
        blobs.push(blob);
        return "blob:local";
      }
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    await renderCopies(["archive/copy.glb"]);
    await click("History");
    const cameras = new Map(api.camera.mock.calls.map(([label, link]) => [label, link]));
    expect(cameras.get("Selected version")).toBeDefined();
    expect(cameras.get("Compare with")).toBe(cameras.get("Selected version"));
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    for (const label of ["Download selected model", "Download comparison model"]) {
      await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    }
    expect(downloads).toEqual(["marker.glb", "copy.glb"]);
    const bytes = await Promise.all(blobs.map(blob => new Promise<number>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer)[0]);
      reader.readAsArrayBuffer(blob);
    })));
    expect(bytes).toEqual([1, 9]);
    expect(api.model).toHaveBeenCalledOnce();
    expect(api.snapshot).toHaveBeenCalledOnce();
    expect(api.restore).not.toHaveBeenCalled();
  });

  it("uses the same linked comparison from a chat turn with its own commit range and labels", async () => {
    const path = "copy.glb";
    const group = { label: path, primaryPath: path, paths: [path] };
    const Review = modelChangeReview.Comparison;
    await act(async () => root.render(<Suspense fallback={null}>
      <Review projectId="space" originId="origin" beforePath="draft.glb" group={group} base={original} head={newest} />
    </Suspense>));
    await settlePreview();
    expect(api.model.mock.calls.map(([scope, rev]) => [scope.path, rev])).toEqual([["draft.glb", original], [path, newest]]);
    expect(container.querySelector('[aria-label="Download before model"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Download after model"]')).not.toBeNull();
    expect(container.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed")).toBe("true");
    const cameras = new Map(api.camera.mock.calls.map(([label, link]) => [label, link]));
    expect(cameras.get("Before · draft.glb")).toBeDefined();
    expect(cameras.get("After · copy.glb")).toBe(cameras.get("Before · draft.glb"));
    expect(api.list).not.toHaveBeenCalled();
    expect(api.snapshot).not.toHaveBeenCalled();
  });

  it("keeps a single saved model downloadable without a second camera", async () => {
    api.list.mockResolvedValue({ versions: [version(original)], nextSkip: null });
    await renderModel();
    await click("History");
    expect(container.querySelectorAll("[data-radius]")).toHaveLength(1);
    expect(container.querySelector('[aria-label="Download selected model"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Link views");
    expect(action()?.disabled).toBe(true);
    await click("Selected version ready");
    expect(action()?.disabled).toBe(false);
  });

  it("waits for the newly selected model even when both previous canvases were ready", async () => {
    await renderModel();
    await click("History");
    await click("Selected version ready");
    await click("Compare with ready");
    expect(action()?.disabled).toBe(false);
    await choose("Selected version", original);
    expect(action()?.disabled).toBe(true);
    await click("Compare with ready");
    expect(action()?.disabled).toBe(true);
    await click("Selected version ready");
    expect(action()?.disabled).toBe(false);
  });

  it("waits for the saved model to render and references it independently of live adjustments", async () => {
    const useVersion = vi.fn();
    await act(async () => root.render(
      <FileHistory kind="model" projectId="space" originId="origin" compact={false} readOnly={false}
        file={{ path: "marker.glb", blobOid: "blob-" + newest, dirty: true, busy: false }} saving={false}
        restore={api.restore} reload={api.reload} onUseVersion={useVersion} />,
    ));
    await click("History");
    await choose("Selected version", original);
    await click("Compare with ready");
    expect(useInChat()?.disabled).toBe(true);
    await click("Selected version ready");
    expect(action()?.disabled).toBe(true);
    await click("Use in chat");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith("marker.glb", { revision: original, blobOid: "blob-" + original });
    expect(api.restore).not.toHaveBeenCalled();
    expect(api.reload).not.toHaveBeenCalled();
  });

  it("compares the only other clean GLB on a first save and keeps chat on the selected file", async () => {
    api.list.mockResolvedValue({ versions: [version(original)], nextSkip: null });
    const useVersion = vi.fn();
    await renderCopies(["old/marker.glb", "notes.md", "thing.usdz", "../bad.glb", "draft.glb"], ["draft.glb"], useVersion);
    await click("History");
    expect(api.snapshot).toHaveBeenCalledExactlyOnceWith(
      { projectId: "space", originId: "origin", path: "old/marker.glb" }, expect.any(AbortSignal),
    );
    expect(action()).toBeNull();
    await click("Compare with ready");
    await click("Selected version ready");
    expect(Array.from(container.querySelectorAll("[data-radius]"), el => el.getAttribute("data-radius"))).toEqual(["2", "2"]);
    await click("Use in chat");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith("marker.glb", { revision: original, blobOid: "blob-" + original });
    expect(api.restore).not.toHaveBeenCalled();
  });

  it("requires a choice for multiple open models and drops a pending read when its file becomes dirty", async () => {
    api.list.mockResolvedValue({ versions: [version(original)], nextSkip: null });
    let finish!: (file: unknown) => void;
    api.snapshot.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await renderCopies(["a.glb", "b.glb"]);
    await click("History");
    expect(api.snapshot).not.toHaveBeenCalled();
    await choose("Compare with", "file:a.glb");
    const signal = api.snapshot.mock.calls[0][1] as AbortSignal;
    await renderCopies(["a.glb", "b.glb"], ["a.glb"]);
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ rev: newest, bytes: Uint8Array.of(1) }));
    await renderCopies(["a.glb", "b.glb"]);
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Compare with ready");
    await choose("Compare with", "file:b.glb");
    expect(container.textContent).toContain("b.glb · " + newest.slice(0, 8));
    await renderCopies([]);
    expect(container.textContent).not.toContain("Compare with ready");
    await renderCopies(["b.glb"]);
    expect(api.snapshot).toHaveBeenCalledTimes(2);
  });

  it("keeps history as the default for revisions and pins a chosen copy across changes to the left side", async () => {
    await renderCopies(["arch.glb"]);
    await click("History");
    expect(api.snapshot).not.toHaveBeenCalled();
    await choose("Compare with", "file:arch.glb");
    await choose("Selected version", original);
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(action()).toBeNull();
    await choose("Compare with", previous);
    expect(container.textContent).not.toContain("arch.glb · ");
    expect(action()).not.toBeNull();
    expect(api.model).toHaveBeenLastCalledWith(expect.objectContaining({ path: "marker.glb" }), previous, expect.any(AbortSignal));
  });

  it("keeps an automatic pair when loading earlier saves and forgets a tab after it closes", async () => {
    api.list.mockResolvedValueOnce({ versions: [version(newest)], nextSkip: 8 });
    await renderCopies(["copy.glb"]);
    await click("History");
    await click("Load older versions");
    const selected = () => container.querySelector<HTMLSelectElement>('select[aria-label="Selected version"]')!.value;
    expect(selected()).toBe(newest);
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(action()).toBeNull();
    await renderCopies([]);
    await renderCopies(["copy.glb"]);
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(selected()).toBe(newest);
    await choose("Compare with", original);
    expect(api.model).toHaveBeenLastCalledWith(expect.objectContaining({ path: "marker.glb" }), original, expect.any(AbortSignal));
  });

  it("keeps the first preview and retries an unavailable copy without exposing its download error", async () => {
    api.list.mockResolvedValue({ versions: [version(original)], nextSkip: null });
    api.snapshot.mockRejectedValueOnce(new Error("private download details"));
    await renderCopies(["copy.glb"]);
    await click("History");
    expect(container.textContent).toContain("Selected version ready");
    expect(container.textContent).not.toContain("private download details");
    expect(container.textContent).toContain("Couldn’t verify this saved model");
    await click("Try again");
    expect(container.textContent).toContain("Compare with ready");
    expect(api.model).toHaveBeenCalledTimes(1);
    expect(api.snapshot).toHaveBeenCalledTimes(2);
  });

  it("only references a complete map and sends the selected configuration blob and revision", async () => {
    const useVersion = vi.fn();
    const path = "sites/walk/map.config.json";
    const blobOid = "a".repeat(40);
    api.map.mockImplementation(async (_, rev) => ({
      rev, blobOid, title: "Walk " + rev[0], features: [], notes: [], attribution: [], files: [],
      warnings: rev === previous ? ["Unsupported layer"] : [],
    }));
    await act(async () => root.render(
      <FileHistory kind="map" projectId="space" originId="origin" compact readOnly={false}
        file={{ path }} saving={false} atomic={false} buffers={[]} onRestored={api.reload} onUseVersion={useVersion} />,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Map history"]')!.click());
    await settlePreview();
    expect(useInChat()?.disabled).toBe(true);
    await choose("Selected version", original);
    await click("Use in chat");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith(path, { revision: original, blobOid });
    expect(api.save).not.toHaveBeenCalled();
    expect(api.reload).not.toHaveBeenCalled();
  });

  it("compares whole maps and guards against the newest map even when neither side shows it", async () => {
    const path = "sites/walk/map.config.json";
    const layer = "sites/walk/data/stops.json";
    const config = JSON.stringify({ layers: [{ data: "data/stops.json" }] });
    const blobOid = "a".repeat(40);
    api.map.mockImplementation(async (_, rev) => ({
      rev, blobOid, title: "Walk " + rev[0], notes: [], warnings: [], attribution: [],
      features: [{ layer, id: "stop", name: "Market", kind: "point", paths: [[[Number(rev[0]), 40]]] }],
      files: [{ path, rev, blobOid, text: config }, { path: layer, rev, blobOid: rev, text: rev }],
    }));
    api.save.mockResolvedValue({ ok: true, originId: "origin", saved: [layer], via: "apply", committed: true,
      rev: "4".repeat(40), rejected: [], conflicted: [] });
    async function renderMap(atomic: boolean, buffers: CodeFile[] = []) {
      await act(async () => root.render(
        <FileHistory kind="map" projectId="space" originId="origin" compact={false} readOnly={false}
          file={{ path }} saving={false} atomic={atomic} buffers={buffers} onRestored={api.reload} />,
      ));
    }
    await renderMap(false);
    await click("Map history");
    expect(api.list.mock.calls[0][0]).toEqual({ projectId: "space", originId: "origin", path, kind: "map" });
    expect(container.textContent).toContain("1 changed");
    expect(container.querySelector('[aria-label="Selected version map details"]')?.textContent).toContain("Δ Market");
    expect(container.querySelector('[aria-label="Compare with map details"]')?.textContent).toContain("Δ Market");
    expect(action()).toBeNull();
    await renderMap(true, [{ ...file, path: layer, modified: "draft" }]);
    expect(action()?.disabled).toBe(true);
    await renderMap(true);
    await choose("Compare with", original);
    expect(container.textContent).toContain("Walk 1");
    expect(container.textContent).toContain("Walk 2");
    await click("Restore selected version");
    expect(container.textContent).toContain(layer);
    expect(api.save).not.toHaveBeenCalled();
    await click("Confirm restore");
    expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      baseRev: newest, expected: { [path]: blobOid, [layer]: newest },
      files: [{ path: layer, content: previous, encoding: "utf8" }],
    }));
    expect(api.reload).toHaveBeenCalledOnce();
    expect(api.reload.mock.calls[0][1].features[0].name).toBe("Market");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("requires both model previews and a clean, idle viewer before restoring just the selected bytes", async () => {
    await renderModel();
    await click("History");
    expect(api.read).not.toHaveBeenCalled();
    await click("Selected version ready");
    expect(action()?.disabled).toBe(true);
    await click("Compare with ready");
    expect(container.querySelectorAll('[data-radius="2"]')).toHaveLength(2);
    await renderModel(true);
    expect(action()?.disabled).toBe(true);
    expect(container.textContent).toContain("Save copy");
    await renderModel(false, true);
    expect(action()?.disabled).toBe(true);
    await renderModel();
    await click("Restore selected version");
    await click("Confirm restore");
    const chosen = { rev: previous, blobOid: "blob-" + previous, bytes: Uint8Array.of(2) };
    expect(api.restore).toHaveBeenCalledExactlyOnceWith({
      projectId: "space", originId: "origin", path: "marker.glb",
      expectedBlobOid: "blob-" + newest, isCurrent: expect.any(Function), ...chosen,
    });
    expect(api.reload).toHaveBeenCalledExactlyOnceWith(chosen);
  });

  it("does not reload over changes made while a model restore is in flight", async () => {
    await renderModel();
    await click("History");
    await click("Selected version ready");
    await click("Compare with ready");
    let finish!: () => void;
    api.restore.mockImplementation(() => new Promise(resolve => { finish = () => resolve(null); }));
    await click("Restore selected version");
    await click("Confirm restore");
    const { isCurrent } = api.restore.mock.calls[0][0];
    expect(isCurrent()).toBe(true);
    await renderModel(true);
    expect(isCurrent()).toBe(false);
    await act(async () => finish());
    expect(api.reload).not.toHaveBeenCalled();
  });

  it("compares the two latest saves and confirms only the selected revision", async () => {
    await render();
    expect(api.list).not.toHaveBeenCalled();
    await click("History");
    expect(useInChat()).toBeNull();
    expect(previews()).toEqual(["lighthouse", "market"]);
    await click("Restore selected version");
    await click("Cancel");
    expect(api.restore).not.toHaveBeenCalled();
    await click("Restore selected version");
    await choose("Selected version", original);
    expect(previews()).toEqual(["harbor", "market"]);
    expect(action()?.textContent).toBe("Restore selected version");
    await choose("Compare with", previous);
    expect(previews()).toEqual(["harbor", "lighthouse"]);
    await click("Restore selected version");
    await click("Confirm restore");
    expect(api.restore).toHaveBeenCalledExactlyOnceWith({ projectId: "space", file, ...content(original) });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps comparison available for drafts, read-only access and changed buffers without a write", async () => {
    await render();
    await click("History");
    await render({ ...file, modified: "private draft" });
    expect(previews()).toEqual(["lighthouse", "market"]);
    expect(container.textContent).not.toContain("private draft");
    expect(action()?.disabled).toBe(true);
    await render(file, true);
    expect(action()).toBeNull();
    await render({ ...file, baseRev: "changed" });
    expect(action()?.disabled).toBe(true);
    expect(api.restore).not.toHaveBeenCalled();
  });

  it("discards late reads and swaps the two sides without offering to restore identical bytes", async () => {
    const useVersion = vi.fn();
    await render(file, false, useVersion);
    await click("History");
    let finish!: () => void;
    api.read.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(content(original)); }));
    await choose("Selected version", original);
    expect(action()).toBeNull();
    expect(useInChat()).toBeNull();
    expect(previews()).toEqual([]);
    await choose("Selected version", newest);
    await act(async () => finish());
    expect(previews()).toEqual(["market", "harbor"]);
    expect(action()?.disabled).toBe(true);
    await click("Use in chat");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith(file.path, { revision: newest, blobOid: content(newest).blobOid });
  });

  it("paginates across unrelated commits, deduplicates results and keeps the dialog on failure", async () => {
    api.list.mockResolvedValueOnce({ versions: [], nextSkip: 8 })
      .mockResolvedValueOnce({ versions: [version(newest)], nextSkip: 16 });
    await render();
    await click("History");
    await click("Load older versions");
    expect(previews()).toEqual(["market"]);
    await click("Load older versions");
    expect(api.list.mock.calls.map(call => call[1])).toEqual([0, 8, 16]);
    expect(container.querySelectorAll("select:first-of-type option")).toHaveLength(6);
    api.restore.mockResolvedValue("The document changed.");
    await click("Restore selected version");
    await click("Confirm restore");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The document changed.");
    expect(previews()).toEqual(["lighthouse", "market"]);
    expect(api.status).not.toHaveBeenCalled();
  });
});
