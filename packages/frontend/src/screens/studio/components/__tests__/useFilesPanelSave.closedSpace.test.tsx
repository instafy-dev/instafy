// @vitest-environment jsdom

import { act, useLayoutEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triangle } from "../../../../ar/__tests__/triangle";
import { CodeProvider, useCode } from "../../../../code/useCode";
import { createDefaultCodeWorkspace } from "../../../../code/defaults";
import { useWorkspaceStore } from "../../../../store";
import type { CodeFile, CodeWorkspace } from "../../../../types";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { createOwnRevisions, type OwnRevisions } from "../filesVersioning";
import { useFilesPanelSave, type RestoreFileRequest, type RestoreModelRequest } from "../useFilesPanelSave";

const mocks = vi.hoisted(() => ({ saveChanges: vi.fn(), readAt: vi.fn(), listAt: vi.fn(), fetchStatus: vi.fn() }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: {
    files: { readAt: mocks.readAt, listAt: mocks.listAt }, save: { changes: mocks.saveChanges }, git: { fetchStatus: mocks.fetchStatus },
  } },
}));

const REV_1 = "1".repeat(40);
const REV_2 = "2".repeat(40);
const REV_3 = "3".repeat(40);
const BLOB_A = "a".repeat(40);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const saved = (rev: string, baseRev = REV_1) => ({
  ok: true, originId: "origin-1", originMode: "hosted", rev, baseRev, committed: true,
  saved: ["README.md"], conflicted: [], rejected: [], recoveryRef: null, via: "apply", report: null,
});

function buffer(patch: Partial<CodeFile> = {}): CodeFile {
  return {
    id: "README.md", path: "README.md", label: "README.md", directory: "", kind: "file",
    generated: "saved", modified: "saved", baseRev: REV_1, blobOid: BLOB_A, originId: "origin-1", ...patch,
  };
}

function codeWith(files: CodeFile[]): CodeWorkspace {
  return { ...createDefaultCodeWorkspace(), files, activeFileId: files[0]?.id ?? null };
}

/**
 * The real code provider and store, as in Studio: the Files panel's save
 * hook is the only stand-in.
 */
describe("a save that outlives its space or Studio", () => {
  let root: Root;
  let container: HTMLDivElement;
  let own: OwnRevisions;
  let save: () => Promise<void>;
  let restore: ReturnType<typeof useFilesPanelSave>["restore"];
  let restoreModel: ReturnType<typeof useFilesPanelSave>["restoreModel"];
  let mode: "desktop" | "stateless";
  let pendingText: string | null;
  let code: ReturnType<typeof useCode>;
  const presentFailure = vi.fn();

  function Panel() {
    code = useCode();
    const workspaceRef = useRef(code.workspace);
    workspaceRef.current = code.workspace;
    const directoryRevsRef = useRef<Record<string, string | null>>({ "": REV_1 });
    const keepFoldersRef = useRef(new Set<string>());
    const activeProjectId = useWorkspaceStore((store) => store.activeProjectId) || null;
    const panel = useFilesPanelSave({
      enabled: true,
      versioning: { mode, originId: "origin-1" },
      activeProjectId,
      readOnly: false,
      originAvailable: true,
      getActiveFile: () =>
        workspaceRef.current.files.find((file) => file.id === workspaceRef.current.activeFileId) ?? null,
      getFile: (fileId) => workspaceRef.current.files.find((file) => file.id === fileId) ?? null,
      getPendingContent: (file) => pendingText ?? file.modified,
      updateWorkspace: code.updateWorkspace,
      directoryRevsRef,
      keepFoldersRef,
      loadDirectory: async () => [],
      ownRevisions: own,
      presentFailure,
    });
    save = panel.save;
    restore = panel.restore;
    restoreModel = panel.restoreModel;
    return null;
  }

  function openSpaces(spaces: Record<string, CodeWorkspace>, active: string) {
    const base = useWorkspaceStore.getState().state;
    const projects = Object.fromEntries(Object.entries(spaces).map(([id, workspace]) => [id, { ...base, code: workspace }]));
    useWorkspaceStore.setState({ projects, activeProjectId: active, state: projects[active] });
  }
  async function renderStudio(panelKey: string | null = null) {
    await act(async () =>
      root.render(<CodeProvider>{panelKey === null ? <Panel /> : <Panel key={panelKey} />}</CodeProvider>),
    );
  }
  async function settle() {
    await act(async () => {
      for (let tick = 0; tick < 10; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
  }
  async function startSave() {
    // The user types, then saves.
    await act(async () => code.updateFileContent("README.md", "edited"));
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await act(async () => { void save(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    return pending;
  }
  async function saveAgainOnTopOfIt() {
    await act(async () => code.updateFileContent("README.md", "edited more"));
    mocks.saveChanges.mockResolvedValueOnce(saved(REV_3, REV_2));
    await act(async () => { await save(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
      baseRev: REV_2,
      expected: { "README.md": await gitBlobOid("edited") },
      files: [{ path: "README.md", content: "edited more", encoding: "utf8" }],
    });
  }

  async function saveOnceMoreOnTopOfThat() {
    await act(async () => code.updateFileContent("README.md", "edited once more"));
    mocks.saveChanges.mockResolvedValueOnce(saved("4".repeat(40), REV_3));
    await act(async () => { await save(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(3);
    expect(mocks.saveChanges.mock.calls[2][0]).toMatchObject({
      baseRev: REV_3,
      expected: { "README.md": await gitBlobOid("edited more") },
    });
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.saveChanges.mockReset();
    mocks.readAt.mockReset();
    mocks.listAt.mockReset();
    mocks.fetchStatus.mockReset();
    mode = "stateless";
    pendingText = null;
    own = createOwnRevisions();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  describe("restoring a single file from History", () => {
    const text = "earlier text\n";
    const neighbor = buffer({ id: "other.md", path: "other.md", modified: "unrelated draft" });
    let request: RestoreFileRequest;
    beforeEach(async () => {
      request = { file: buffer(), projectId: "space-a", text, blobOid: (await gitBlobOid(text))!, rev: REV_3 };
    });
    async function open() {
      if (mode === "desktop") request.file = buffer({ baseRev: null });
      openSpaces({ "space-a": codeWith([request.file, neighbor]) }, "space-a");
      await renderStudio();
    }
    async function confirm() {
      let result: string | null = null;
      await act(async () => { result = await restore(request); });
      return result;
    }

    it("writes only the selected file on the original base and advances the next save", async () => {
      await open();
      const onCommit = vi.fn();
      own.subscribe(onCommit);
      mocks.saveChanges.mockResolvedValueOnce(saved(REV_2));
      expect(await confirm()).toBeNull();
      expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
        projectId: "space-a", originId: "origin-1", baseRev: REV_1, expected: { "README.md": BLOB_A },
        files: [{ path: "README.md", encoding: "utf8", content: text }], commitMessage: "Restore README.md from 33333333",
      });
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        parentRev: REV_1, rev: REV_2, deletes: [], writes: [expect.objectContaining({ path: "README.md", blobOid: request.blobOid })],
      }));
      expect(code.workspace.files[0]).toMatchObject({ generated: text, modified: text, baseRev: REV_2, blobOid: request.blobOid });
      expect(code.workspace.files[1]).toEqual(neighbor);
      expect(await confirm()).toMatch(/changed/);
      await act(async () => code.updateFileContent("README.md", "after restore"));
      mocks.saveChanges.mockResolvedValueOnce(saved(REV_3, REV_2));
      await act(async () => save());
      expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
        baseRev: REV_2, expected: { "README.md": request.blobOid },
      });
    });

    it("blocks mismatched snapshots, unsaved editor text and dirty buffers without writing", async () => {
      await open();
      const original = request;
      request = { ...original, projectId: "another-space" };
      expect(await confirm()).toMatch(/changed/);
      request = { ...original, file: buffer({ originId: "another-origin" }) };
      expect(await confirm()).toMatch(/changed/);
      request = { ...original, text: "lossy decode" };
      expect(await confirm()).toMatch(/verify/);
      request = original;
      pendingText = "just typed";
      expect(await confirm()).toMatch(/Save your edits/);
      pendingText = null;
      await act(async () => code.updateFileContent("README.md", "local draft"));
      expect(await confirm()).toMatch(/Save your edits/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      expect(code.workspace.files[0].modified).toBe("local draft");
    });

    it("preserves typing during a restore and does not enqueue a second write", async () => {
      await open();
      const started = deferred<void>();
      const result = deferred<ReturnType<typeof saved>>();
      mocks.saveChanges.mockImplementationOnce(() => { started.resolve(); return result.promise; });
      let pending!: Promise<string | null>;
      await act(async () => { pending = restore(request); await started.promise; });
      expect(own.hasWrite("README.md", request.blobOid)).toBe(true);
      await act(async () => code.updateFileContent("README.md", "new draft"));
      await act(async () => save());
      expect(await confirm()).toMatch(/Wait/);
      await act(async () => { result.resolve(saved(REV_2)); expect(await pending).toBeNull(); });
      expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
      expect(own.hasWrite("README.md", request.blobOid)).toBe(false);
      expect(code.workspace.files[0]).toMatchObject({ generated: text, modified: "new draft", baseRev: REV_2 });
    });

    it("leaves both buffers alone on a stale write, with no silent retry", async () => {
      await open();
      mocks.saveChanges.mockResolvedValueOnce({ ok: false, error: { code: "head_moved" } });
      expect(await confirm()).toMatch(/changed in the space/);
      expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
      expect(own.hasWrite("README.md", request.blobOid)).toBe(false);
      expect(code.workspace.files).toEqual([request.file, neighbor]);
    });

    it("does not claim a new version after an unconfirmed publish", async () => {
      await open();
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), committed: null, via: "sync" });
      expect(await confirm()).toMatch(/confirm the restore/);
      expect(code.workspace.files).toEqual([request.file, neighbor]);
    });

    it("checks the exact desktop copy and reports a partial save without replaying it", async () => {
      mode = "desktop";
      await open();
      mocks.readAt.mockResolvedValueOnce({ ok: true, file: { blobOid: "b".repeat(40) } })
        .mockResolvedValue({ ok: true, file: { blobOid: BLOB_A } });
      mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [] });
      expect(await confirm()).toMatch(/changed/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      mocks.saveChanges.mockResolvedValueOnce({ ok: false, applied: true, error: { code: "fetch_pending" } });
      expect(await confirm()).toMatch(/folder on this computer was updated/);
      expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
      expect(code.workspace.files).toEqual([request.file, neighbor]);
    });

    it("protects desktop folder edits and checks again after the folder read", async () => {
      mode = "desktop";
      await open();
      mocks.readAt.mockResolvedValue({ ok: true, file: { blobOid: BLOB_A } });
      mocks.fetchStatus.mockResolvedValueOnce({ supported: true, dirtyPaths: [{ path: "README.md" }] });
      expect(await confirm()).toMatch(/Save them first/);
      mocks.fetchStatus.mockImplementationOnce(async () => {
        pendingText = "just typed";
        return { supported: true, dirtyPaths: [] };
      });
      expect(await confirm()).toMatch(/Save your edits/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      pendingText = null;
      mocks.fetchStatus.mockResolvedValueOnce({ supported: true, dirtyPaths: [] });
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), saved: [], conflicted: ["README.md"] });
      expect(await confirm()).toMatch(/changed in the space/);
      expect(mocks.saveChanges.mock.calls[0][0]).toMatchObject({ expected: { "README.md": BLOB_A } });
      expect(mocks.saveChanges.mock.calls[0][0]).not.toHaveProperty("baseRev");
      expect(code.workspace.files).toEqual([request.file, neighbor]);
    });
  });

  describe("restoring a GLB from History", () => {
    const path = "models/marker.glb";
    const scope = { projectId: "space-a", originId: "origin-1", path };
    const neighbor = buffer({ modified: "unrelated draft" });
    const listing = (blobOid = BLOB_A) => ({
      ok: true, originId: scope.originId, rev: mode === "desktop" ? null : REV_1,
      originMode: mode === "desktop" ? "desktop" : "hosted",
      entries: [{ path, kind: "file", size: 540, blobOid }],
    });
    let request: RestoreModelRequest;
    async function open(files = [neighbor]) {
      const bytes = triangle();
      request = {
        ...scope, bytes, blobOid: (await gitBlobOid(bytes))!, rev: REV_3,
        expectedBlobOid: BLOB_A, isCurrent: () => true,
      };
      openSpaces({ "space-a": codeWith(files) }, "space-a");
      await renderStudio();
    }
    async function confirm(patch: Partial<RestoreModelRequest> = {}) {
      let result: string | null = null;
      await act(async () => { result = await restoreModel({ ...request, ...patch }); });
      return result;
    }

    it("writes exactly the verified bytes using the live base without creating a text buffer", async () => {
      await open();
      const onCommit = vi.fn();
      own.subscribe(onCommit);
      mocks.listAt.mockImplementationOnce(async () => {
        // The viewer's copy can be released or reused while checking the live model.
        request.bytes.fill(0);
        return listing();
      });
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), saved: [path] });
      expect(await confirm()).toBeNull();
      expect(mocks.listAt).toHaveBeenCalledExactlyOnceWith({ ...scope, routing: "default" });
      expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
        projectId: scope.projectId, originId: scope.originId, baseRev: REV_1, expected: { [path]: BLOB_A },
        files: [{ path, encoding: "binary", bytes: triangle() }], commitMessage: "Restore models/marker.glb from 33333333",
      });
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        parentRev: REV_1, rev: REV_2, deletes: [],
        writes: [expect.objectContaining({ path, blobOid: request.blobOid, size: triangle().length })],
      }));
      expect(own.hasWrite(path, request.blobOid)).toBe(false);
      expect(code.workspace.files).toEqual([neighbor]);
    });

    it("refuses a stale, mismatched or dirty model before sending the write", async () => {
      await open();
      expect(await confirm({ path: "other.md" })).toMatch(/GLB/);
      expect(await confirm({ originId: "other-origin" })).toMatch(/changed/);
      expect(await confirm({ blobOid: "b".repeat(40) })).toMatch(/verify/);
      expect(await confirm({ isCurrent: () => false })).toMatch(/model changed/);
      expect(mocks.listAt).not.toHaveBeenCalled();
      mocks.listAt.mockResolvedValueOnce(listing("b".repeat(40)));
      expect(await confirm()).toMatch(/changed/);
      let stillClean = true;
      mocks.listAt.mockImplementationOnce(async () => {
        stillClean = false;
        return listing();
      });
      expect(await confirm({ isCurrent: () => stillClean })).toMatch(/model changed/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
    });

    it("leaves an existing draft at the same path untouched", async () => {
      const draft = buffer({ id: path, path, modified: "work in progress" });
      await open([neighbor, draft]);
      expect(await confirm()).toMatch(/Save your edits/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      expect(code.workspace.files).toEqual([neighbor, draft]);
    });

    it("checks desktop folder edits and rejects a raced write without touching other buffers", async () => {
      mode = "desktop";
      await open();
      mocks.listAt.mockResolvedValue(listing());
      mocks.readAt.mockResolvedValue({ ok: true, file: { blobOid: BLOB_A } });
      mocks.fetchStatus.mockResolvedValueOnce({ supported: true, dirtyPaths: [{ path }] });
      expect(await confirm()).toMatch(/Save them first/);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      mocks.fetchStatus.mockResolvedValueOnce({ supported: true, dirtyPaths: [] });
      mocks.saveChanges.mockResolvedValueOnce({ ok: false, error: { code: "head_moved" } });
      expect(await confirm()).toMatch(/changed in the space/);
      expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
      expect(mocks.saveChanges.mock.calls[0][0]).not.toHaveProperty("baseRev");
      expect(own.hasWrite(path, request.blobOid)).toBe(false);
      expect(code.workspace.files).toEqual([neighbor]);
    });
  });

  it("keeps the result when Studio closed first, so the next save builds on it", async () => {
    openSpaces({ "space-a": codeWith([buffer()]) }, "space-a");
    await renderStudio();
    const pending = await startSave();
    // Leave Studio: the code provider unmounts with the panel.
    await act(async () => root.unmount());
    await act(async () => { pending.resolve(saved(REV_2)); });
    await settle();
    const savedBlob = await gitBlobOid("edited");
    expect(useWorkspaceStore.getState().state.code.files[0]).toMatchObject({
      generated: "edited", modified: "edited", baseRev: REV_2, blobOid: savedBlob,
    });
    expect(useWorkspaceStore.getState().projects["space-a"].code.files[0]).toMatchObject({ baseRev: REV_2 });

    root = createRoot(container);
    await renderStudio();
    expect(code.workspace.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2, blobOid: savedBlob });
    await saveAgainOnTopOfIt();
  });

  it.each([
    ["without typing", false],
    ["after typing", true],
  ] as const)("keeps the result when Studio is left and opened again before the save finishes (%s)", async (_case, types) => {
    openSpaces({ "space-a": codeWith([buffer()]) }, "space-a");
    await renderStudio();
    const pending = await startSave();
    await act(async () => root.unmount());
    // Back in Studio before the save's response: a new code provider starts
    // from the store, which still holds the edit and its old revision.
    root = createRoot(container);
    await renderStudio();
    expect(code.workspace.files[0]).toMatchObject({ generated: "saved", modified: "edited", baseRev: REV_1 });
    if (types) {
      await act(async () => code.updateFileContent("README.md", "edited more"));
    }
    await act(async () => { pending.resolve(saved(REV_2)); });
    await settle();
    const savedBlob = await gitBlobOid("edited");
    expect(code.workspace.files[0]).toMatchObject({
      generated: "edited", modified: types ? "edited more" : "edited", baseRev: REV_2, blobOid: savedBlob,
    });
    expect(useWorkspaceStore.getState().state.code.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2 });

    await saveAgainOnTopOfIt();
    expect(code.workspace.files[0]).toMatchObject({ generated: "edited more", baseRev: REV_3 });
    // And the save after that builds on the second one, not on the first read.
    await saveOnceMoreOnTopOfThat();
  });

  describe("when the save finishes in the moment Studio is left or opened", () => {
    // React renders on its own schedule here, as in the browser: the save's
    // response lands after the commit that leaves or opens Studio and before
    // the effects that follow it.
    async function onReactSchedule(run: () => void) {
      const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      environment.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        run();
        for (let tick = 0; tick < 30; tick += 1) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      } finally {
        environment.IS_REACT_ACT_ENVIRONMENT = true;
      }
      await settle();
    }
    function OnCommit({ run }: { run: () => void }) {
      useLayoutEffect(() => run(), [run]);
      return null;
    }

    it("keeps the result when it arrives as Studio is left", async () => {
      openSpaces({ "space-a": codeWith([buffer()]) }, "space-a");
      let showStudio!: (studio: boolean) => void;
      let onLeft: () => void = () => undefined;
      function App() {
        const [studio, setStudio] = useState(true);
        showStudio = setStudio;
        return studio ? <CodeProvider><Panel /></CodeProvider> : <OnCommit run={onLeft} />;
      }
      await act(async () => root.render(<App />));
      const pending = await startSave();
      onLeft = () => pending.resolve(saved(REV_2));
      await onReactSchedule(() => showStudio(false));
      expect(useWorkspaceStore.getState().state.code.files[0]).toMatchObject({
        generated: "edited", modified: "edited", baseRev: REV_2, blobOid: await gitBlobOid("edited"),
      });

      await act(async () => showStudio(true));
      expect(code.workspace.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2 });
      await saveAgainOnTopOfIt();
      await saveOnceMoreOnTopOfThat();
    });

    it("keeps the result when it arrives as Studio opens again", async () => {
      openSpaces({ "space-a": codeWith([buffer()]) }, "space-a");
      await renderStudio();
      const pending = await startSave();
      await act(async () => root.unmount());
      root = createRoot(container);
      const resolveSave = () => pending.resolve(saved(REV_2));
      await onReactSchedule(() =>
        root.render(<CodeProvider><Panel /><OnCommit run={resolveSave} /></CodeProvider>),
      );
      const savedBlob = await gitBlobOid("edited");
      expect(code.workspace.files[0]).toMatchObject({ generated: "edited", modified: "edited", baseRev: REV_2, blobOid: savedBlob });
      expect(useWorkspaceStore.getState().state.code.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2 });
      await saveAgainOnTopOfIt();
      await saveOnceMoreOnTopOfThat();
    });
  });

  it("keeps the result on its space when the user switched spaces first", async () => {
    openSpaces({ "space-a": codeWith([buffer()]), "space-b": codeWith([]) }, "space-a");
    // The Files panel is keyed by the space, as in Studio.
    await renderStudio("space-a");
    const pending = await startSave();
    await act(async () => useWorkspaceStore.getState().switchProject("space-b"));
    await renderStudio("space-b");
    await act(async () => { pending.resolve(saved(REV_2)); });
    await settle();
    expect(useWorkspaceStore.getState().projects["space-a"].code.files[0]).toMatchObject({
      generated: "edited", modified: "edited", baseRev: REV_2, blobOid: await gitBlobOid("edited"),
    });
    expect(code.workspace.files).toEqual([]);
    expect(useWorkspaceStore.getState().state.code.files).toEqual([]);

    await act(async () => useWorkspaceStore.getState().switchProject("space-a"));
    await renderStudio("space-a");
    expect(code.workspace.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2 });
    await saveAgainOnTopOfIt();
  });

  it("keeps the result on its space when a panel that stays open moved to another space", async () => {
    openSpaces({ "space-a": codeWith([buffer()]), "space-b": codeWith([buffer({ generated: "b", modified: "b" })]) }, "space-a");
    await renderStudio();
    const pending = await startSave();
    await act(async () => useWorkspaceStore.getState().switchProject("space-b"));
    await act(async () => { pending.resolve(saved(REV_2)); });
    await settle();
    expect(useWorkspaceStore.getState().projects["space-a"].code.files[0]).toMatchObject({ generated: "edited", baseRev: REV_2 });
    // Space B's file at the same path is left alone.
    expect(code.workspace.files[0]).toMatchObject({ generated: "b", modified: "b", baseRev: REV_1 });
    expect(presentFailure).not.toHaveBeenCalled();
  });
});
