// @vitest-environment jsdom

import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeFile } from "../../../../types";
import { FilesPanel } from "../FilesPanel";
import { useModelPartFocus } from "../useModelPartFocus";
import * as fileHistory from "../fileVersionHistory";
import * as modelHistory from "../modelVersionHistory";
import { ConversationFileContext } from "../../../../workspace/ConversationFileContext";
import type { ARWorkspaceProps } from "../../../../ar/ARWorkspace";
import { TestCodeProvider, testCodeHandle } from "./filesPanelTestCode";
import { type WorkspaceFileStaleNotice, writeWorkspaceFileStaleNotice } from "../workspaceFileStaleNoticeStore";
import { gitBlobOid } from "../../../../utils/gitBlobOid";
import { resetFilesOwnRevisionsForTests } from "../filesVersioning";
import { useWorkspaceStore } from "../../../../store";

const REV_1 = "1".repeat(40);
const REV_2 = "2".repeat(40);
const REV_3 = "3".repeat(40);
const BLOB_A = "a".repeat(40);

const mocks = vi.hoisted(() => ({
  availability: { issue: null as null | { kind: "connection" }, recoveryVersion: 0, reportFailure: vi.fn() },
  getRawUrl: vi.fn(),
  selectionChanged: vi.fn(),
  selectionDisposed: vi.fn(),
  list: vi.fn(),
  listAt: vi.fn(),
  read: vi.fn(),
  readAt: vi.fn(),
  write: vi.fn(),
  saveChanges: vi.fn(),
  fetchStatus: vi.fn<() => Promise<{ supported: boolean; dirtyPaths: Array<{ path: string }> } | null>>(async () => null),
  syncToRemote: vi.fn(),
  noteSignal: vi.fn(),
  showStatus: vi.fn(),
  versioning: {
    mode: "stateless" as "legacy" | "stateless" | "desktop",
    originId: "origin-1" as string | null,
    recovery: "unknown" as "unknown" | "supported" | "unsupported",
  },
  /** What the panel asked the versioning hook for, render by render. */
  versioningInputs: [] as Array<{ projectId?: string | null; origin?: unknown }>,
  runtime: {
    effectiveRuntimeId: "runtime-1",
    runtimeReady: false,
    waitingForPreferredRuntime: false,
    localWorkspace: null,
    desktopOrigin: { originId: "origin-1", endpoint: "https://origin.test", mode: "hosted" } as unknown,
    desktopOriginProjectId: null as string | null,
  },
  project: { activeProjectId: "space-a", projectCapabilitiesResolved: true, canWriteProject: true },
  tabs: { openFileTab: vi.fn(), openPanelTab: vi.fn(), requestUrlPush: vi.fn() },
  editorCommands: [] as Array<{ keybinding: number; handler: () => void }>,
}));

vi.mock("../../../../workspace/WorkspaceAvailabilityProvider", () => ({ useWorkspaceAvailability: () => mocks.availability }));

vi.mock("../../../../ar/ModelVersionPreview", async () => {
  const { useEffect } = await import("react");
  return { default: function ModelPreview({ onReady }: { onReady: (radius: number) => void }) {
    useEffect(() => { onReady(1); }, [onReady]);
    return null;
  } };
});

vi.mock("../../../../ar/ARWorkspace", () => ({
  default: ({ source, saveCopy, onTransform, onUseSavedCopy, onEditorState, onViewProtectionChange, refresh,
    onPickPart, selectedPart, selectedPartBlobOid, partFocus, fileDetails }: ARWorkspaceProps) => (
    <div data-testid="model-viewer">
      {fileDetails}
      {source?.format ?? "import"} {saveCopy ? "writable" : "read-only"}
      {refresh && <button data-testid="model-update" data-blob={refresh.blobOid} onClick={() => void refresh.getUrl()} />}
      {onTransform && <button data-testid="transform" onClick={() => onTransform({ scalePercent: 120, yaw: 30, blobOid: BLOB_A })} />}
      {onPickPart && <button data-testid="model-part" data-blob={selectedPartBlobOid} data-prompt={partFocus?.prompt}
        onClick={() => onPickPart({ label: "Foot", nodeIndex: 2 }, BLOB_A)}>
        {selectedPart?.label}
      </button>}
      {onUseSavedCopy && <button data-testid="use-copy" onClick={() => onUseSavedCopy("saved.glb")} />}
      {onViewProtectionChange && <>
        <button data-testid="adjust" onClick={() => onViewProtectionChange(true)} />
        <button data-testid="reset" onClick={() => onViewProtectionChange(false)} />
      </>}
      {onEditorState && <>
        <button data-testid="model-loaded" onClick={() => onEditorState({ blobOid: BLOB_A, byteLength: 2048, dirty: false, busy: false })} />
        <button data-testid="model-dirty" onClick={() => onEditorState({ blobOid: BLOB_A, dirty: true, busy: false })} />
        <button data-testid="model-clean" onClick={() => onEditorState({ blobOid: BLOB_A, dirty: false, busy: false })} />
        <button data-testid="model-replaced" onClick={() => onEditorState({ blobOid: "b".repeat(40), dirty: false, busy: false })} />
      </>}
    </div>
  ),
}));

vi.mock("../CodeEditor", async () => {
  const React = await import("react");
  function EditorMock(props: { value?: string; onMount?: (editor: unknown, monaco: unknown) => void }) {
    const ref = React.useRef<HTMLDivElement | null>(null);
    const valueRef = React.useRef(props.value);
    valueRef.current = props.value;
    const onMount = props.onMount;
    React.useEffect(() => {
      onMount?.(
        {
          getContainerDomNode: () => ref.current,
          addCommand: (keybinding: number, handler: () => void) => mocks.editorCommands.push({ keybinding, handler }),
          getValue: () => valueRef.current ?? "",
          getSelection: () => null,
          onDidDispose: () => undefined,
          onDidChangeCursorSelection: (listener: unknown) => {
            mocks.selectionChanged(listener);
            return { dispose: mocks.selectionDisposed };
          },
        },
        { KeyMod: { CtrlCmd: 2048, Shift: 1024 }, KeyCode: { KeyS: 49 } },
      );
    }, [onMount]);
    return React.createElement("div", { ref, "data-testid": "monaco-mock" });
  }
  return { CodeEditor: EditorMock };
});
vi.mock("../editorInlineCompletions", () => ({ registerProxyInlineCompletionProviders: () => undefined }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    core: { enabled: true },
    workspace: {
      files: {
        list: mocks.list, listAt: mocks.listAt, read: mocks.read, readAt: mocks.readAt, write: mocks.write,
        delete: vi.fn(), getRawUrl: mocks.getRawUrl,
      },
      git: { fetchStatus: mocks.fetchStatus, syncToRemote: mocks.syncToRemote,
        fetchHistory: async () => ({ supported: true, entries: [], hasMore: false }) },
      save: { changes: mocks.saveChanges },
      versioning: { noteSignal: mocks.noteSignal },
    },
  },
}));
vi.mock("../../../../code/useCode", async () => {
  const harness = await import("./filesPanelTestCode");
  return { useCode: harness.useTestCode };
});
vi.mock("../../../../workspace/useWorkspaceVersioning", () => ({
  useWorkspaceVersioning: (input: { projectId?: string | null; origin?: unknown }) => {
    mocks.versioningInputs.push(input);
    return {
      mode: mocks.versioning.mode,
      resolved: true,
      firstPaintMode: mocks.versioning.mode,
      originId: mocks.versioning.originId,
      originMode: "hosted",
      stateless: mocks.versioning.mode === "stateless",
      recovery: mocks.versioning.recovery,
      checkedAt: 1,
      refresh: async () => null,
    };
  },
}));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => mocks.runtime }));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.showStatus }) }));
vi.mock("../../../../projects/useProject", () => ({ useProject: () => mocks.project }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: () => mocks.tabs }));
vi.mock("../../../../hooks/useTouchLikeInput", () => ({ useTouchLikeInput: () => false }));
vi.mock("../../useStudioDesktopLayout", () => ({ useStudioDesktopLayout: () => true }));
vi.mock("../../../../theme/ThemeProvider", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function buffer(patch: Partial<CodeFile> = {}): CodeFile {
  return {
    id: "README.md", path: "README.md", label: "README.md", directory: "", kind: "file",
    generated: "saved", modified: "edited", baseRev: REV_1, blobOid: BLOB_A, originId: "origin-1", ...patch,
  };
}

function saved(rev: string) {
  return {
    ok: true, originId: "origin-1", originMode: "hosted", rev, baseRev: REV_1, committed: true,
    saved: ["README.md"], conflicted: [], rejected: [], recoveryRef: null, via: "apply", report: null,
  };
}

function failed(error: Record<string, unknown>) {
  return {
    ok: false, stage: "apply", originId: "origin-1", originMode: "hosted", applied: false, appliedRev: null,
    error: { routeUnavailable: false, message: "refused", ...error },
  };
}

describe("FilesPanel one Save", () => {
  let root: Root;
  let container: HTMLDivElement;
  const staleEvents: unknown[] = [];
  const onStale = (event: Event) => staleEvents.push((event as CustomEvent).detail);
  const query = (testId: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  /** Save cannot act: natively disabled, or (clean buffer) aria-disabled and still focusable. */
  const saveUnavailable = () => {
    const button = query("code-save-button");
    return Boolean(button?.disabled || button?.getAttribute("aria-disabled") === "true");
  };
  const file = () => testCodeHandle.current!.workspace.files[0];

  async function render(files: CodeFile[]) {
    await act(async () =>
      root.render(
        <TestCodeProvider initial={{ files, activeFileId: files[0]?.id ?? null }}>
          <FilesPanel previewOwnerId={null} />
        </TestCodeProvider>,
      ),
    );
  }
  /**
   * The WebCrypto digests the panel asked for and has not had back. A save
   * hashes the saved bytes before it sends, and the digest settles on a later
   * task: on a loaded machine, after any number of timer ticks.
   */
  const pendingDigests = new Set<Promise<ArrayBuffer>>();
  // Waits for every digest the panel asked for, so a save has sent its request
  // and handled the answer, and for the ticks the rest of the work takes, until
  // no digest is left.
  async function settle() {
    await act(async () => {
      for (let tick = 0; tick < 10 || pendingDigests.size > 0; tick += 1) {
        await Promise.allSettled([...pendingDigests]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
  }
  async function pressSave(init: KeyboardEventInit = { ctrlKey: true }) {
    const event = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...init });
    await act(async () => { document.body.dispatchEvent(event); });
    await settle();
    return event;
  }
  async function edit(value: string) {
    await act(async () => testCodeHandle.current!.updateFileContent("README.md", value));
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    resetFilesOwnRevisionsForTests();
    // The space the code store holds, as Studio keeps it for the open space.
    useWorkspaceStore.setState({ activeProjectId: "space-a" });
    // A response queued with mockResolvedValueOnce never leaks into the next test.
    mocks.saveChanges.mockReset();
    mocks.fetchStatus.mockReset().mockResolvedValue(null);
    mocks.syncToRemote.mockReset();
    mocks.listAt.mockReset();
    mocks.readAt.mockReset();
    mocks.editorCommands.length = 0;
    staleEvents.length = 0;
    writeWorkspaceFileStaleNotice(null);
    window.addEventListener("instafy:workspace-file-stale", onStale);
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 400, 400)] as unknown as DOMRectList);
    // The real digest, so the blob ids are the real ones; each is tracked
    // until it settles.
    pendingDigests.clear();
    const subtle = globalThis.crypto.subtle;
    const digest = subtle.digest.bind(subtle);
    vi.spyOn(subtle, "digest").mockImplementation((algorithm, data) => {
      const result = digest(algorithm, data);
      pendingDigests.add(result);
      const forget = () => {
        pendingDigests.delete(result);
      };
      result.then(forget, forget);
      return result;
    });
    mocks.availability.issue = null;
    mocks.availability.recoveryVersion = 0;
    mocks.versioning.mode = "stateless";
    mocks.versioning.originId = "origin-1";
    mocks.versioning.recovery = "unknown";
    mocks.project.canWriteProject = true;
    mocks.project.activeProjectId = "space-a";
    mocks.versioningInputs.length = 0;
    mocks.runtime.desktopOrigin = { originId: "origin-1", endpoint: "https://origin.test", mode: "hosted" };
    mocks.runtime.desktopOriginProjectId = null;
    mocks.runtime.runtimeReady = false;
    mocks.listAt.mockImplementation(async ({ path }: { path?: string }) => ({
      ok: true,
      entries: path === "docs"
        ? [{ name: ".instafy.keep", path: "docs/.instafy.keep", kind: "file" }]
        : [{ name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A }],
      rev: REV_1,
      originId: "origin-1",
      originMode: "hosted",
    }));
    mocks.list.mockResolvedValue([]);
    mocks.saveChanges.mockResolvedValue(saved(REV_2));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    // A save still hashing when the test ends finishes here, not in the next test.
    await settle();
    container.remove();
    window.removeEventListener("instafy:workspace-file-stale", onStale);
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    ["deleted", []],
    ["renamed", [{ path: "readme.md", name: "readme.md", kind: "file" }]],
    ["a directory", [{ path: "README.md", name: "README.md", kind: "directory" }]],
  ] as const)("reports only the original conversation path when it is %s", async (_, entries) => {
    const missing = vi.fn();
    const details = vi.fn();
    const files = [buffer({ modified: "saved" }), buffer({ id: "readme.md", path: "readme.md" })];
    mocks.listAt.mockResolvedValue({ ok: true, entries, originId: "origin-1" });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files, activeFileId: "readme.md" }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={{ path: "README.md", projectId: "space-a" }}
          onMissingFile={missing} onArtifactDetails={details} />
      </TestCodeProvider>,
    ));
    await settle();
    expect(missing).toHaveBeenCalledExactlyOnceWith("README.md");
    expect(details.mock.calls.every(([value]) => value === null)).toBe(true);
    expect(query("monaco-mock")).toBeNull();
    expect(mocks.readAt).not.toHaveBeenCalled();
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    expect(testCodeHandle.current!.workspace.activeFileId).toBe("readme.md");
    expect(testCodeHandle.current!.workspace.files).toEqual(files);
  });

  it("keeps a local draft started while the missing path was being checked", async () => {
    const missing = vi.fn();
    const details = vi.fn();
    const listing = deferred<unknown>();
    mocks.listAt.mockReturnValue(listing.promise);
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [buffer({ modified: "saved" })], activeFileId: "README.md" }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={{ path: "README.md", projectId: "space-a" }}
          onMissingFile={missing} onArtifactDetails={details} />
      </TestCodeProvider>,
    ));
    await edit("still editing");
    await act(async () => listing.resolve({ ok: true, entries: [], originId: "origin-1" }));
    await settle();
    expect(missing).not.toHaveBeenCalled();
    expect(mocks.readAt).not.toHaveBeenCalled();
    expect(file().modified).toBe("still editing");
    expect(details).toHaveBeenLastCalledWith({ path: "README.md", dirty: true, unavailable: true });
  });

  it("keeps the conversation on a failed listing and rechecks the exact model path on Retry", async () => {
    const missing = vi.fn();
    mocks.listAt.mockResolvedValue(null);
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={{ path: "model.glb", projectId: "space-a" }}
          onMissingFile={missing} />
      </TestCodeProvider>,
    ));
    await settle();
    expect(missing).not.toHaveBeenCalled();
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    mocks.listAt.mockResolvedValue({ ok: true, originId: "origin-1",
      entries: [{ path: "MODEL.glb", name: "MODEL.glb", kind: "file" }] });
    const retry = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Retry");
    await act(async () => retry!.click());
    await settle();
    expect(missing).toHaveBeenCalledExactlyOnceWith("model.glb");
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["legacy", true, "origin-1", true], ["stateless", true, "origin-1", true],
    ["stateless", true, "another-origin", false], ["stateless", false, "origin-1", false],
  ] as const)("checks the read belongs to the selected file (%s, missing %s, %s)", async (mode, notFound, originId, close) => {
    const missing = vi.fn();
    mocks.versioning.mode = mode;
    mocks.list.mockResolvedValue([{ path: "README.md", name: "README.md", kind: "file" }]);
    mocks.readAt.mockResolvedValue({ ok: false, error: { status: notFound ? 404 : 503 }, notFound, originId });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [buffer({ modified: "saved" })], activeFileId: "README.md" }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={{ path: "README.md", projectId: "space-a" }}
          onMissingFile={missing} />
      </TestCodeProvider>,
    ));
    await settle();
    expect(missing.mock.calls).toEqual(close ? [["README.md"]] : []);
    expect(query("monaco-mock")).toBeNull();
  });

  it("protects only this chat's draft or open comparison during a device handoff", async () => {
    const report = vi.fn();
    const request = { path: "README.md", projectId: "space-a", markdownView: "edit" as const };
    const files = [buffer({ modified: "saved" }), buffer({ id: "other.md", path: "other.md", modified: "other draft" })];
    mocks.readAt.mockResolvedValue({
      ok: true, file: { path: "README.md", isText: true, contentText: "saved", rev: REV_1,
        blobOid: BLOB_A, originId: "origin-1" },
    });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files, activeFileId: "other.md" }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={request} onViewProtectionChange={report} />
      </TestCodeProvider>,
    ));
    await settle();
    expect(report.mock.calls).toEqual([[false]]);
    await act(async () => query("file-version-history")!.click());
    expect(report).toHaveBeenLastCalledWith(true);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
    expect(report).toHaveBeenLastCalledWith(false);
    await edit("private draft");
    expect(report).toHaveBeenLastCalledWith(true);
    await edit("saved");
    expect(report).toHaveBeenLastCalledWith(false);
    await edit("another draft");
    await act(async () => root.render(null));
    expect(report.mock.calls).toEqual([[false], [true], [false], [true], [false], [true], [false]]);
  });

  it("protects a never-saved empty buffer even before its viewer finishes opening", async () => {
    const report = vi.fn();
    const file = buffer({ generated: "", modified: "", isNew: true, baseRev: null, blobOid: null });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [file], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={{ path: file.path, projectId: "space-a" }}
          onViewProtectionChange={report} />
      </TestCodeProvider>,
    ));
    expect(report.mock.calls).toEqual([[true]]);
  });

  it("reports selected saved lines and drops the range on edits or leaving the viewer", async () => {
    const report = vi.fn();
    const request = { path: "README.md", projectId: "space-a", markdownView: "edit" as const };
    const show = async (active: boolean) => {
      await act(async () => root.render(
        <TestCodeProvider initial={{ files: [], activeFileId: null }}>
          <FilesPanel previewOwnerId="chat" embeddedOpenRequest={active ? request : null} onArtifactDetails={report} />
        </TestCodeProvider>,
      ));
      await settle();
    };
    mocks.readAt.mockResolvedValue({
      ok: true, file: { path: "README.md", isText: true, contentText: "private file text", rev: REV_1,
        blobOid: BLOB_A, originId: "origin-1" },
    });
    await show(true);
    const select = mocks.selectionChanged.mock.lastCall![0];
    const event = { selection: { startLineNumber: 2, endLineNumber: 6, endColumn: 1, isEmpty: () => false } };
    await act(async () => select(event));
    expect(report).toHaveBeenLastCalledWith({ path: "README.md", blobOid: BLOB_A, startLine: 2, endLine: 5 });
    const calls = report.mock.calls.length;
    await act(async () => select(event));
    expect(report).toHaveBeenCalledTimes(calls);
    await edit("private local change");
    expect(report).toHaveBeenLastCalledWith({ path: "README.md", blobOid: BLOB_A, dirty: true });
    expect(mocks.selectionDisposed).toHaveBeenCalled();
    await show(false);
    expect(report).toHaveBeenLastCalledWith(null);
    expect(JSON.stringify(report.mock.calls)).not.toContain("private");
  });

  it.each(["changed", "denied", "late"])("rechecks same-model chat links in place and handles a %s response", async result => {
    const path = "table.glb";
    let blobOid = BLOB_A;
    const link = () => ({ path, projectId: "space-a" });
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb");
    mocks.listAt.mockImplementation(async () => ({
      ok: true, entries: [{ path, name: path, kind: "file", blobOid, size: 2048 }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    }));
    function Chat({ request }: { request: ReturnType<typeof link> }) {
      const focus = useModelPartFocus("space-a", "chat", path, new Set());
      return <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" embeddedOpenRequest={request} modelPartViewer={focus.viewer} />
        <output data-testid="target">{focus.target?.details.selection.state}</output>
      </TestCodeProvider>;
    }
    const reopen = async () => {
      await act(async () => root.render(<Chat request={link()} />));
      await settle();
    };
    await reopen();
    await act(async () => query("model-loaded")!.click());
    await act(async () => query("model-part")!.click());
    const viewer = query("model-viewer");
    expect(query("target")?.textContent).toBe("verified");
    mocks.listAt.mockClear();
    await reopen();
    expect(query("model-viewer")).toBe(viewer);
    expect(query("model-part")?.textContent).toBe("Foot");
    expect(query("target")?.textContent).toBe("verified");
    expect(mocks.listAt).toHaveBeenCalledWith(expect.objectContaining({ path, syncMode: "blocking" }));
    expect(mocks.getRawUrl).toHaveBeenCalledTimes(1);

    const pending = deferred<unknown>();
    mocks.listAt.mockReturnValueOnce(pending.promise);
    await reopen();
    expect(query("target")?.textContent).toBe("reselect");
    expect(query("model-part")?.getAttribute("data-prompt")).toBe("checking");
    if (result === "late") {
      // A newer tap wins even if the previous check eventually fails.
      await act(async () => query("model-part")!.click());
      await act(async () => pending.resolve(null));
      await settle();
      expect(query("target")?.textContent).toBe("verified");
      expect(query("model-viewer")).toBe(viewer);
      expect(mocks.getRawUrl).toHaveBeenCalledTimes(1);
      return;
    }
    blobOid = "b".repeat(40);
    if (result === "denied") mocks.listAt.mockResolvedValue(null);
    await act(async () => pending.resolve(result === "denied" ? null : {
      ok: true, entries: [{ path, name: path, kind: "file", blobOid, size: 2048 }],
      rev: REV_2, originId: "origin-1", originMode: "hosted",
    }));
    await settle();
    expect(query("target")?.textContent).toBe("reselect");
    if (result === "denied") {
      expect(query("model-viewer")).toBeNull();
      expect(container.textContent).toContain("Unable to check this file");
      expect(mocks.getRawUrl).toHaveBeenCalledTimes(1);
      return;
    }
    expect(query("model-part")?.textContent).toBe("");
    expect(mocks.getRawUrl).toHaveBeenCalledTimes(2);
  });

  it.each(["model-dirty", "model-replaced"])("uses only the active clean GLB and clears the highlight on %s", async event => {
    const change = vi.fn();
    const request = { path: "table.glb", projectId: "space-a" };
    const pick = { path: request.path, originId: "origin-1", blobOid: BLOB_A, part: { label: "Foot", nodeIndex: 2 } };
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb?private");
    mocks.listAt.mockResolvedValue({
      ok: true, entries: [{ path: request.path, name: request.path, kind: "file", blobOid: BLOB_A }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    });
    const render = (path: string, selected = false, prompt?: "reselect") => act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId={null} embeddedOpenRequest={request}
          modelPartViewer={{ path, change, pick: selected ? pick : undefined, partFocus: { required: false, prompt } }} />
      </TestCodeProvider>,
    ));
    await render("other.glb");
    await settle();
    expect(query("model-part")).toBeNull();
    await act(async () => query("model-clean")!.click());
    await render(request.path);
    await render(request.path, false, "reselect");
    expect(query("model-part")?.getAttribute("data-prompt")).toBe("reselect");
    await act(async () => query("model-part")!.click());
    expect(change).toHaveBeenLastCalledWith(request.path, pick);
    await render(request.path, true);
    expect(query("model-part")?.textContent).toBe("Foot");
    expect(query("model-part")?.getAttribute("data-blob")).toBe(BLOB_A);
    await act(async () => query(event)!.click());
    expect(query("model-part")?.textContent).toBe("");
    expect(change).toHaveBeenLastCalledWith(request.path, "invalidate");
    await act(async () => query("model-part")!.click());
    expect(change).toHaveBeenLastCalledWith(request.path, "reselect");
  });

  it("shares only model transforms and opens the saved copy in the same conversation on request", async () => {
    const report = vi.fn();
    const protect = vi.fn();
    const open = vi.fn();
    const request = { path: "table.glb", projectId: "space-a" };
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb?private");
    mocks.listAt.mockResolvedValue({
      ok: true, entries: [{ path: request.path, name: request.path, kind: "file", blobOid: BLOB_A }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <ConversationFileContext.Provider value={open}>
          <FilesPanel previewOwnerId={null} embeddedOpenRequest={request} onArtifactDetails={report}
            onViewProtectionChange={protect} />
        </ConversationFileContext.Provider>
      </TestCodeProvider>,
    ));
    await settle();
    expect(protect.mock.calls).toEqual([[false]]);
    await act(async () => query("adjust")!.click());
    expect(protect).toHaveBeenLastCalledWith(true);
    await act(async () => query("reset")!.click());
    expect(protect).toHaveBeenLastCalledWith(false);
    await act(async () => query("transform")!.click());
    expect(report).toHaveBeenLastCalledWith({ path: request.path, blobOid: BLOB_A, scalePercent: 120, yaw: 30 });
    expect(JSON.stringify(report.mock.calls)).not.toContain("private");
    expect(open).not.toHaveBeenCalled();
    await act(async () => query("use-copy")!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith({ path: "saved.glb", projectId: "space-a", returnTarget: "assistant" }, "chat");
    await act(async () => root.render(null));
    expect(report).toHaveBeenLastCalledWith(null);
    expect(protect).toHaveBeenLastCalledWith(false);
  });

  it("opens a GLB on the space origin and keeps read-only spaces read-only", async () => {
    mocks.project.canWriteProject = false;
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb");
    mocks.listAt.mockResolvedValue({
      ok: true, entries: [{ path: "table.glb", name: "table.glb", kind: "file" }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    });
    await render([]);
    await settle();
    await act(async () => { query("files-entry-table-glb")!.click(); });
    await settle();
    expect(mocks.getRawUrl).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "space-a", originId: "origin-1", path: "table.glb", routing: "default",
    }));
    expect(query("model-viewer")?.textContent).toBe("glb read-only");
    expect(mocks.saveChanges).not.toHaveBeenCalled();
  });

  it("opens a model from the desktop explorer in the visible workspace instead of its hidden portal", async () => {
    mocks.listAt.mockResolvedValue({
      ok: true, entries: [{ path: "chair.glb", name: "chair.glb", kind: "file", blobOid: BLOB_A }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    });
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" renderMode="portal" showExplorer explorerPortalTarget={container} />
      </TestCodeProvider>,
    ));
    await settle();
    await act(async () => query("files-entry-chair-glb")!.click());
    expect(mocks.tabs.openFileTab).toHaveBeenCalledExactlyOnceWith({
      id: "chair.glb", path: "chair.glb", label: "chair.glb",
    });
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
  });

  it("checks a restored nested model's own directory on a workspace commit", async () => {
    const request = { path: "models/chair.glb", projectId: "space-a" };
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/models/chair.glb");
    mocks.listAt.mockImplementation(async ({ path, rev }: { path?: string; rev?: string }) => ({
      ok: true, rev: rev ?? REV_1, originId: "origin-1", originMode: "hosted",
      entries: path === "models"
        ? [{ path: request.path, name: "chair.glb", kind: "file", blobOid: rev === REV_2 ? "b".repeat(40) : BLOB_A }]
        : [{ path: "models", name: "models", kind: "directory" }],
    }));
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" showExplorer={false} embeddedOpenRequest={request} />
      </TestCodeProvider>,
    ));
    await settle();
    expect(query("model-viewer")).not.toBeNull();
    mocks.getRawUrl.mockClear();
    mocks.listAt.mockClear();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
        detail: { projectId: "space-a", data: { rev: REV_2 } },
      }));
    });
    await settle();
    expect(mocks.listAt).toHaveBeenCalledWith(expect.objectContaining({ path: "models", rev: REV_2 }));
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    await act(async () => query("model-update")!.click());
    expect(mocks.getRawUrl).toHaveBeenCalledExactlyOnceWith({
      projectId: "space-a", originId: "origin-1", path: request.path, routing: "default", rev: REV_2,
    });
  });

  it("keeps local edits and withholds a missing model until a verified recovery", async () => {
    const path = "table.glb";
    const report = vi.fn(), change = vi.fn();
    const listing = (rev: string, blobOid?: string) => ({
      ok: true, entries: blobOid ? [{ path, name: path, kind: "file", blobOid }] : [],
      rev, originId: "origin-1", originMode: "hosted",
    });
    const commit = async (rev: string, oid?: string) => {
      mocks.listAt.mockResolvedValue(listing(rev, oid));
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
      });
      await settle();
    };
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb");
    mocks.listAt.mockResolvedValue(listing(REV_1, BLOB_A));
    await act(async () => root.render(
      <TestCodeProvider initial={{ files: [], activeFileId: null }}>
        <FilesPanel previewOwnerId="chat" showExplorer={false} embeddedOpenRequest={{ path, projectId: "space-a" }}
          onArtifactDetails={report} modelPartViewer={{ path, change, pick: undefined, partFocus: { required: false } }} />
      </TestCodeProvider>,
    ));
    await settle();
    const viewer = query("model-viewer");
    await act(async () => query("model-dirty")!.click());
    mocks.getRawUrl.mockClear();
    await commit(REV_2);
    expect(query("model-refresh-issue")?.textContent).toContain("no longer available");
    expect(query("model-update")).toBeNull();
    expect(query("model-part")).toBeNull();
    expect(query("file-version-history")).not.toBeNull();
    const reportTransform = async () => {
      await act(async () => query("transform")!.click());
      return report.mock.calls.at(-1)?.[0];
    };
    expect(await reportTransform()).toEqual({ path, unavailable: true });
    mocks.listAt.mockResolvedValue(null);
    await act(async () => query("model-refresh-retry")!.click());
    await settle();
    expect(query("model-refresh-issue")?.textContent).toContain("check");
    expect(await reportTransform()).toEqual({ path, unavailable: true });
    mocks.listAt.mockResolvedValue(listing(REV_3, BLOB_A));
    await act(async () => query("model-refresh-retry")!.click());
    await settle();
    expect(query("model-refresh-issue")).toBeNull();
    expect(await reportTransform()).toMatchObject({ path, blobOid: BLOB_A, scalePercent: 120 });
    await commit("4".repeat(40));
    await commit("5".repeat(40), "b".repeat(40));
    expect(query("model-refresh-issue")).toBeNull();
    expect(query("model-update")?.getAttribute("data-blob")).toBe("b".repeat(40));
    expect(await reportTransform()).toEqual({ path, unavailable: true });
    expect(query("model-part")).toBeNull();
    expect(query("model-viewer")).toBe(viewer);
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    await act(async () => query("model-replaced")!.click());
    expect(query("model-part")).not.toBeNull();
  });

  it.each(["glb", "usdz"])("keeps %s file size in the model tools and omits the footer", async extension => {
    const path = "table." + extension;
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/" + path);
    mocks.listAt.mockResolvedValue({
      ok: true, entries: [{ path, name: path, kind: "file", blobOid: BLOB_A, size: 1024 }],
      rev: REV_1, originId: "origin-1", originMode: "hosted",
    });
    await render([]);
    await settle();
    await act(async () => query("files-entry-table-" + extension)!.click());
    await settle();
    if (extension === "glb") await act(async () => query("model-loaded")!.click());
    expect(query("files-viewer-footer")).toBeNull();
    expect(query("files-viewer-size")).toBeNull();
    expect(query("model-viewer")?.contains(query("files-viewer-details")!)).toBe(true);
    await act(async () => query("files-viewer-details")!.click());
    const details = document.querySelector('[role="dialog"][aria-label="File details"]');
    expect(details?.textContent).toContain(extension === "glb" ? "2 KB" : "1 KB");
  });

  it("queues changed model bytes for the same editor and drops the queue on a revert", async () => {
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb");
    const listing = (rev: string, blobOid: string) => ({
      ok: true, entries: [{ path: "table.glb", name: "table.glb", kind: "file", blobOid }],
      rev, originId: "origin-1", originMode: "hosted",
    });
    const commit = async (rev: string, blobOid: string) => {
      mocks.listAt.mockResolvedValue(listing(rev, blobOid));
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
      });
      await settle();
    };
    mocks.listAt.mockResolvedValue(listing(REV_1, BLOB_A));
    await render([]);
    await settle();
    await act(async () => query("files-entry-table-glb")!.click());
    await settle();
    await act(async () => query("model-dirty")!.click());
    expect(query("file-version-history")).not.toBeNull();
    const viewer = query("model-viewer");
    mocks.getRawUrl.mockClear();
    await commit(REV_2, "b".repeat(40));
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    expect(query("model-update")?.getAttribute("data-blob")).toBe("b".repeat(40));
    await act(async () => query("model-clean")!.click());
    expect(query("model-update")).not.toBeNull();
    await commit(REV_3, BLOB_A);
    expect(query("model-update")).toBeNull();
    expect(mocks.getRawUrl).not.toHaveBeenCalled();
    await commit("4".repeat(40), "c".repeat(40));
    expect(query("model-viewer")).toBe(viewer);
    expect(query("model-update")?.getAttribute("data-blob")).toBe("c".repeat(40));
    await act(async () => query("model-update")!.click());
    expect(mocks.getRawUrl).toHaveBeenCalledExactlyOnceWith({
      projectId: "space-a", originId: "origin-1", path: "table.glb", routing: "default", rev: "4".repeat(40),
    });
  });

  it("shows a newer peer edit when its event arrives before the restore response", async () => {
    const path = "table.glb";
    const bytes = Uint8Array.of(1, 2, 3);
    const previous = "0".repeat(40);
    const restored = (await gitBlobOid(bytes))!;
    const latest = "c".repeat(40);
    const listing = (rev: string, blobOid: string) => ({
      ok: true, entries: [{ path, name: path, kind: "file", blobOid, size: bytes.length }],
      rev, originId: "origin-1", originMode: "hosted",
    });
    vi.spyOn(fileHistory, "listFileVersions").mockResolvedValue({
      versions: [REV_1, previous].map(commit => ({
        commit, shortCommit: commit.slice(0, 7), subject: "Save model", committedAt: "2026-01-03T08:13:00Z",
      })), nextSkip: null,
    });
    vi.spyOn(modelHistory, "readModelVersion").mockImplementation(async (_, rev) => ({
      rev, bytes, blobOid: rev === previous ? restored : BLOB_A,
    }));
    mocks.getRawUrl.mockResolvedValue("https://origin.test/raw/table.glb");
    mocks.listAt.mockResolvedValue(listing(REV_1, BLOB_A));
    const save = deferred<unknown>();
    mocks.saveChanges.mockReturnValueOnce(save.promise);
    await render([]);
    await settle();
    await act(async () => query("files-entry-table-glb")!.click());
    await settle();
    await act(async () => query("model-clean")!.click());
    await act(async () => query("file-version-history")!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    const restore = () => document.querySelector<HTMLButtonElement>('[data-testid="file-version-restore"]')!.click();
    await act(async () => restore());
    await act(async () => restore());
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledOnce();

    // The server accepted our restore and then a peer edit. The event precedes
    // our save response, but its directory listing is still in flight.
    const peer = deferred<unknown>();
    mocks.listAt.mockReturnValueOnce(peer.promise).mockResolvedValue(listing(REV_3, latest));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev: REV_3 } } }));
    });
    expect(mocks.listAt).toHaveBeenLastCalledWith(expect.objectContaining({ rev: REV_3 }));
    await act(async () => save.resolve({ ...saved(REV_2), saved: [path] }));
    await act(async () => peer.resolve(listing(REV_3, latest)));
    await settle();
    expect(query("model-update")?.getAttribute("data-blob")).toBe(latest);
    await act(async () => query("model-update")!.click());
    expect(mocks.getRawUrl).toHaveBeenLastCalledWith(expect.objectContaining({ path, rev: REV_3 }));
  });

  it("opens the 3D import tool from Files without starting a write", async () => {
    await render([]);
    await settle();
    await act(async () => { query("files-explorer-actions")!.click(); });
    await act(async () => { query("files-explorer-menu-ar")!.click(); });
    await settle();
    expect(document.querySelector('[data-testid="model-viewer"]')?.textContent).toBe("import writable");
    expect(mocks.saveChanges).not.toHaveBeenCalled();
  });

  it("keeps drafts and loaded files during an outage, blocks Save and refreshes reads after recovery", async () => {
    await render([buffer()]);
    await settle();
    const loaded = mocks.listAt.mock.calls.length;
    mocks.availability.issue = { kind: "connection" };
    await render([buffer()]);
    expect(query("files-stale-notice")).not.toBeNull();
    expect(query("files-entry-README-md")).not.toBeNull();
    expect(saveUnavailable()).toBe(true);
    await edit("offline edit");
    await pressSave();
    expect(file()?.modified).toBe("offline edit");
    expect(mocks.saveChanges).not.toHaveBeenCalled();
    expect(mocks.listAt).toHaveBeenCalledTimes(loaded);

    mocks.availability.issue = null;
    mocks.availability.recoveryVersion = 1;
    await render([buffer()]);
    await settle();
    expect(mocks.listAt.mock.calls.length).toBeGreaterThan(loaded);
    expect(file()?.modified).toBe("offline edit");
    expect(mocks.saveChanges).not.toHaveBeenCalled();
    expect(saveUnavailable()).toBe(false);
  });

  it("keeps one focusable Save through clean, edited, saving and saved states", async () => {
    const request = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(request.promise);
    await render([buffer({ modified: "saved" })]);
    const save = query("code-save-button")!;
    expect(query("code-save-draft-button")).toBeNull();
    expect(save.getAttribute("aria-label")).toBe("Save");
    expect(save.getAttribute("title")).toMatch(/^Save \((⌘S|Ctrl\+S)\)$/);
    expect(saveUnavailable()).toBe(true);
    // Clean, it stays in the tab order rather than being natively disabled.
    expect(save.disabled).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    save.focus();
    await act(async () => save.click());
    expect(document.activeElement).toBe(save);
    expect(mocks.saveChanges).not.toHaveBeenCalled();

    await edit("edited");
    expect(saveUnavailable()).toBe(false);
    await act(async () => save.click());
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    expect(save.getAttribute("aria-label")).toBe("Saving");
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);

    await act(async () => request.resolve(saved(REV_2)));
    await settle();
    expect(query("code-save-button")).toBe(save);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited" });
    expect(save.getAttribute("aria-label")).toBe("Save");
    expect(save.hasAttribute("aria-busy")).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);
  });

  it("dims a clean Save from the first frame it is shown in", async () => {
    // Recorded as each render is committed, before the browser paints it.
    const seen: Array<string | null> = [];
    const record = () => {
      const save = query("code-save-button");
      if (save) {
        seen.push(save.getAttribute("aria-disabled"));
      }
    };
    await act(async () =>
      root.render(
        <TestCodeProvider initial={{ files: [buffer({ modified: "saved" })], activeFileId: "README.md" }}>
          <Profiler id="files" onRender={record}>
            <FilesPanel previewOwnerId={null} />
          </Profiler>
        </TestCodeProvider>,
      ),
    );
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((value) => value === "true")).toBe(true);
  });

  it("keeps preview quiet and names the destination of the markdown action", async () => {
    await render([buffer()]);
    expect(query("file-version-history")).not.toBeNull();
    expect(query("files-viewer-mode")?.getAttribute("aria-label")).toBe("Preview markdown");
    expect(container.querySelector('[aria-label="Undo"]')).not.toBeNull();
    await act(async () => query("files-viewer-mode")?.click());
    expect(query("files-viewer-mode")?.getAttribute("aria-label")).toBe("Edit");
    expect(query("file-version-history")).not.toBeNull();
    expect(container.querySelector('[aria-label="Undo"]')).toBeNull();
    expect(container.querySelector('[aria-label="Redo"]')).toBeNull();
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Unsaved changes");
    await act(async () => query("files-viewer-mode")?.click());
    expect(container.querySelector('[data-testid="monaco-mock"]')).not.toBeNull();
  });

  it("ignores the detached editor after switching to Markdown preview", async () => {
    mocks.saveChanges.mockResolvedValue(saved(REV_2));
    await render([buffer({ modified: "saved" })]);
    await act(async () => query("files-viewer-mode")!.click());
    await edit("new text while in preview");
    await act(async () => query("code-save-button")!.click());
    await settle();
    expect(mocks.saveChanges.mock.calls[0]?.[0].files[0].content).toBe("new text while in preview");
  });

  it("offers source viewing instead of Edit to a read-only member", async () => {
    mocks.project.canWriteProject = false;
    await render([buffer({ modified: "saved" })]);
    await act(async () => query("files-viewer-mode")?.click());
    expect(query("files-viewer-mode")?.getAttribute("aria-label")).toBe("View source");
    expect(query("files-viewer-mode")?.textContent).toBe("Source");
    expect(query("file-version-history")).not.toBeNull();
    expect(container.querySelector('[aria-label="Undo"]')).toBeNull();
    expect(query("code-save-button")).toBeNull();
    await act(async () => query("files-viewer-mode")?.click());
    expect(container.querySelector('[data-testid="monaco-mock"]')).not.toBeNull();
  });

  it("keeps both legacy saves and today's routing in legacy mode", async () => {
    mocks.versioning.mode = "legacy";
    await render([buffer({ baseRev: undefined, blobOid: undefined, originId: undefined })]);
    expect(query("code-save-draft-button")).not.toBeNull();
    expect(query("file-version-history")).toBeNull();
    expect(query("code-save-button")?.getAttribute("aria-label")).toBe("Save version");
    expect(mocks.listAt).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalled();
  });

  it.each(["draft", "version"] as const)("keeps focus and announces a completed legacy %s save", async (kind) => {
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.write.mockResolvedValue({ ok: true, path: "README.md", size: 6, rev: null });
    mocks.syncToRemote.mockResolvedValue({ ok: true });
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: kind === "draft" ? [{ path: "README.md" }] : [] });
    try {
      await render([buffer({ baseRev: undefined, blobOid: undefined, originId: undefined })]);
      const save = query(kind === "draft" ? "code-save-draft-button" : "code-save-button")!;
      save.focus();
      await act(async () => save.click());
      await settle();
      expect(file().generated).toBe("edited");
      expect(save.disabled).toBe(false);
      expect(save.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(save);
      expect(mocks.showStatus).toHaveBeenCalledWith(kind === "draft" ? "Draft saved to workspace" : "Version saved", "success", 3000);
      expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe(kind === "draft" ? "Draft saved · version pending" : "Saved");
    } finally {
      mocks.runtime.runtimeReady = false;
      mocks.fetchStatus.mockResolvedValue(null);
    }
  });

  it("keeps a known-clean legacy version action focusable without saving again", async () => {
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [] });
    await render([buffer({ modified: "saved", baseRev: undefined, blobOid: undefined, originId: undefined })]);
    await settle();
    const save = query("code-save-button")!;
    expect(save.disabled).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    save.focus();
    await act(async () => save.click());
    expect(document.activeElement).toBe(save);
    expect(mocks.syncToRemote).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "unsupported", "failed"] as const)(
    "still allows saving a legacy version when Git status is %s",
    async (status) => {
      mocks.versioning.mode = "legacy";
      mocks.runtime.runtimeReady = true;
      if (status === "unsupported") mocks.fetchStatus.mockResolvedValue({ supported: false, dirtyPaths: [] });
      if (status === "failed") mocks.fetchStatus.mockRejectedValue(new Error("Status unavailable"));
      mocks.syncToRemote.mockResolvedValue({ ok: true });
      await render([buffer({ modified: "saved", baseRev: undefined, blobOid: undefined, originId: undefined })]);
      await settle();
      const save = query("code-save-button")!;
      expect(saveUnavailable()).toBe(false);
      save.focus();
      await act(async () => save.click());
      await settle();
      expect(mocks.syncToRemote).toHaveBeenCalledExactlyOnceWith({
        projectId: "space-a", runtimeId: "runtime-1", message: "Save version: README.md", paths: ["README.md"],
      });
      expect(mocks.write).not.toHaveBeenCalled();
      expect(save.getAttribute("aria-disabled")).toBe("true");
      expect(save.disabled).toBe(false);
      expect(document.activeElement).toBe(save);
    },
  );

  it("saves known workspace changes as a version even when the editor buffer is clean", async () => {
    const request = deferred<{ ok: boolean }>();
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [{ path: "README.md" }] });
    mocks.syncToRemote.mockReturnValueOnce(request.promise);
    await render([buffer({ modified: "saved", baseRev: undefined, blobOid: undefined, originId: undefined })]);
    await settle();
    const save = query("code-save-button")!;
    expect(saveUnavailable()).toBe(false);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Draft saved · version pending");
    save.focus();
    await act(async () => save.click());
    await settle();
    expect(mocks.syncToRemote).toHaveBeenCalledTimes(1);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(save.getAttribute("aria-label")).toBe("Saving version");
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);
    await act(async () => save.click());
    expect(mocks.syncToRemote).toHaveBeenCalledTimes(1);

    await act(async () => request.resolve({ ok: true }));
    await settle();
    expect(save.getAttribute("aria-label")).toBe("Save version");
    expect(save.hasAttribute("aria-busy")).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Saved");
  });

  it("keeps a written draft version-pending and retryable after publication fails", async () => {
    const request = deferred<{ ok: boolean; error: string }>();
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [] });
    mocks.write.mockResolvedValue({ ok: true, path: "README.md", size: 6, rev: null });
    mocks.syncToRemote.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ ok: true });
    await render([buffer({ baseRev: undefined, blobOid: undefined, originId: undefined })]);
    await settle();
    const save = query("code-save-button")!;
    save.focus();
    await act(async () => save.click());
    await settle();
    // The write makes the buffer clean before publication finishes. Save must
    // keep its pending state and focus until the whole operation completes.
    expect(file()).toMatchObject({ generated: "edited", modified: "edited" });
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Saving…");

    await act(async () => request.resolve({ ok: false, error: "Remote unavailable" }));
    await settle();
    expect(save.hasAttribute("aria-busy")).toBe(false);
    expect(saveUnavailable()).toBe(false);
    expect(document.activeElement).toBe(save);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Draft saved · version pending");
    expect(mocks.showStatus).toHaveBeenCalledWith("Unable to save version. Remote unavailable", "error", 6500);

    await act(async () => save.click());
    await settle();
    expect(mocks.syncToRemote).toHaveBeenCalledTimes(2);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(save);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Saved");
  });

  it("keeps a legacy draft pending when the version reply was lost", async () => {
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [] });
    mocks.write.mockResolvedValue({ ok: true, path: "README.md", size: 6, rev: null });
    const message = "Couldn't confirm the change. Check the files and History before trying again.";
    mocks.syncToRemote.mockResolvedValueOnce({ ok: false, error: message, errorInfo: { code: "write_unconfirmed", message } });
    await render([buffer({ baseRev: undefined, blobOid: undefined, originId: undefined })]);
    await settle();
    await act(async () => query("code-save-button")!.click());
    await settle();
    expect(mocks.syncToRemote).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenCalledWith(message, "warning", 6500);
    expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Draft saved · version pending");
  });

  it("reports a legacy Save version conflict to the chat card without opening the source-control drawer", async () => {
    mocks.versioning.mode = "legacy";
    mocks.runtime.runtimeReady = true;
    mocks.fetchStatus.mockResolvedValue({ supported: true, dirtyPaths: [{ path: "README.md" }] });
    mocks.syncToRemote.mockResolvedValueOnce({ ok: false, conflict: true, error: "README.md changed upstream" });
    const syncResults: unknown[] = [];
    const onSyncResult = (event: Event) => syncResults.push((event as CustomEvent).detail);
    const openSourceControl = vi.fn();
    window.addEventListener("instafy:workspace-git-sync-result", onSyncResult);
    window.addEventListener("instafy:open-source-control", openSourceControl);
    try {
      await render([buffer({ modified: "saved", baseRev: undefined, blobOid: undefined, originId: undefined })]);
      await settle();
      const save = query("code-save-button")!;
      save.focus();
      await act(async () => save.click());
      await settle();
      expect(mocks.syncToRemote).toHaveBeenCalledTimes(1);
      // The toast names the conflict and offers no action: the drawer it opened is History, empty in a legacy space.
      expect(openSourceControl).not.toHaveBeenCalled();
      expect(mocks.showStatus.mock.calls).toEqual([["Conflicts detected. README.md changed upstream", "error", 8000]]);
      // The chat's merge-conflict card is raised from this event.
      expect(syncResults).toEqual([
        { projectId: "space-a", ok: false, conflict: true, error: "README.md changed upstream" },
      ]);
      expect(document.activeElement).toBe(save);
    } finally {
      window.removeEventListener("instafy:workspace-git-sync-result", onSyncResult);
      window.removeEventListener("instafy:open-source-control", openSourceControl);
    }
  });

  it("saves once on Cmd/Ctrl+S with the buffer's baseRev and blob, then marks it saved", async () => {
    await render([buffer()]);
    const event = await pressSave({ metaKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
      projectId: "space-a",
      originId: "origin-1",
      files: [{ path: "README.md", content: "edited", encoding: "utf8" }],
      baseRev: REV_1,
      expected: { "README.md": BLOB_A },
      syncMessage: "Update README.md",
    });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.syncToRemote).not.toHaveBeenCalled();
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: REV_2 });
    expect(file().isNew).toBeUndefined();
    expect(saveUnavailable()).toBe(true);
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });

  it("runs Shift+Cmd/Ctrl+S and both editor commands as the same Save", async () => {
    await render([buffer()]);
    expect((await pressSave({ ctrlKey: true, shiftKey: true })).defaultPrevented).toBe(true);
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    expect(mocks.editorCommands).toHaveLength(2);
    for (const [index, command] of mocks.editorCommands.entries()) {
      await edit(`edit ${index}`);
      await act(async () => command.handler());
      await settle();
    }
    expect(mocks.saveChanges).toHaveBeenCalledTimes(3);
    // The second save is based on the first one's commit.
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({ baseRev: REV_2, files: [{ content: "edit 0" }] });
  });

  it("keeps keyboard focus on Save after a save from it", async () => {
    await render([buffer()]);
    const save = query("code-save-button")!;
    save.focus();
    expect(document.activeElement).toBe(save);
    // A virtual click, as assistive technology and Enter on a focused button send.
    await act(async () => { save.click(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited" });
    expect(save.disabled).toBe(false);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(save);
    // Pressed again while clean, it does nothing.
    await act(async () => { save.click(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
  });

  it("queues exactly one trailing save that uses the first save's revision", async () => {
    const first = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved(REV_3));
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    expect(query("code-save-button")?.getAttribute("aria-busy")).toBe("true");
    expect(query("code-save-button")?.getAttribute("aria-label")).toBe("Saving");
    await edit("edited more");
    await pressSave();
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(saved(REV_2)); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
      baseRev: REV_2,
      files: [{ path: "README.md", content: "edited more", encoding: "utf8" }],
    });
    expect(file()).toMatchObject({ generated: "edited more", baseRev: REV_3 });
    expect(query("code-save-button")?.hasAttribute("aria-busy")).toBe(false);
  });

  it("keeps the buffer and raises the stale card when the file changed in the space", async () => {
    mocks.saveChanges.mockResolvedValue(failed({ status: 409, code: "head_moved", head: REV_3, paths: ["README.md"] }));
    await render([buffer()]);
    await pressSave();
    expect(file()).toMatchObject({ generated: "saved", modified: "edited", baseRev: REV_1 });
    expect(staleEvents).toEqual([
      expect.objectContaining({ path: "README.md", baseText: "saved", localText: "edited", originId: "origin-1" }),
    ]);
    expect(mocks.showStatus).toHaveBeenCalledWith(
      '"README.md" changed while you were editing. Your edits are kept.',
      "error",
      8000,
      expect.objectContaining({ actionLabel: "Resolve" }),
    );
    const { onAction } = mocks.showStatus.mock.calls[0][3];
    onAction();
    expect(mocks.tabs.openPanelTab).toHaveBeenCalledWith("chat", { activate: true });
  });

  it("tries the file that failed again, even when another one is open by then", async () => {
    mocks.saveChanges.mockResolvedValueOnce(failed({ status: 409, code: "main_busy" }));
    const other = buffer({ id: "B.md", path: "B.md", label: "B.md", generated: "b", modified: "b edited", blobOid: "f".repeat(40) });
    await render([buffer(), other]);
    await pressSave();
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "The space is busy saving other changes. Try again in a moment.",
      "error",
      8000,
      expect.objectContaining({ actionLabel: "Try again" }),
    );
    await act(async () => testCodeHandle.current!.setActiveFile("B.md"));
    mocks.saveChanges.mockResolvedValueOnce(saved(REV_2));
    await act(async () => { mocks.showStatus.mock.calls[0][3].onAction(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
      files: [{ path: "README.md", content: "edited", encoding: "utf8" }],
      baseRev: REV_1,
    });
    const files = testCodeHandle.current!.workspace.files;
    expect(files.find((entry) => entry.id === "README.md")).toMatchObject({ generated: "edited", modified: "edited" });
    expect(files.find((entry) => entry.id === "B.md")).toMatchObject({ generated: "b", modified: "b edited" });
  });

  it("explains a refused secret file and opens Secrets", async () => {
    mocks.saveChanges.mockResolvedValue(failed({ status: 422, code: "excluded_path", reason: "secret" }));
    await render([buffer({ id: ".env", path: ".env", label: ".env" })]);
    await pressSave();
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "Secret files like .env aren't saved to the space. Add these values in Secrets instead.",
      "error",
      8000,
      expect.objectContaining({ actionLabel: "Open Secrets" }),
    );
    mocks.showStatus.mock.calls[0][3].onAction();
    expect(mocks.tabs.openPanelTab).toHaveBeenCalledWith("secrets", { activate: true });
    expect(file().modified).toBe("edited");
  });

  it("creates a new file on its first Save with expected null on the parent listing's rev", async () => {
    await render([buffer({ generated: "", modified: "", isNew: true, baseRev: null, blobOid: null })]);
    expect(saveUnavailable()).toBe(false);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ baseRev: REV_1, expected: { "README.md": null }, files: [{ path: "README.md", content: "", encoding: "utf8" }] }),
    );
    expect(file().isNew).toBeUndefined();
  });

  it("deletes the folder placeholder in the first save into that folder", async () => {
    mocks.saveChanges.mockResolvedValue({ ...saved(REV_2), saved: ["docs/a.md", "docs/.instafy.keep"] });
    await render([buffer({ id: "docs/a.md", path: "docs/a.md", label: "a.md", directory: "docs", generated: "", modified: "hi", isNew: true, baseRev: null, blobOid: null })]);
    await pressSave();
    expect(mocks.listAt).toHaveBeenCalledWith(expect.objectContaining({ path: "docs" }));
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      files: [{ path: "docs/a.md", content: "hi", encoding: "utf8" }],
      deletes: ["docs/.instafy.keep"],
      expected: { "docs/a.md": null },
      baseRev: REV_1,
    }));
  });

  async function deleteFromExplorer(testId: string) {
    const row = query(testId);
    expect(row).not.toBeNull();
    await act(async () => {
      row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const menuDelete = document.querySelector<HTMLButtonElement>('[data-testid="files-explorer-menu-delete"]');
    expect(menuDelete).not.toBeNull();
    await act(async () => { menuDelete!.click(); });
    await settle();
  }

  it("deletes a file it just saved on top of its own save's revision", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_3), baseRev: REV_2, saved: [] });
    await deleteFromExplorer("files-entry-README-md");
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    // The folder was listed at REV_1; the save moved main to REV_2 with only
    // this edit, so the delete is checked against REV_2 and the saved blob.
    expect(mocks.saveChanges.mock.calls[1][0]).toEqual({
      projectId: "space-a",
      originId: "origin-1",
      deletes: ["README.md"],
      baseRev: REV_2,
      expected: { "README.md": await gitBlobOid("edited") },
    });
  });

  it("deletes a folder with a file it just saved into it on top of that save's revision", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.listAt.mockImplementation(async ({ path }: { path?: string }) => ({
      ok: true,
      entries: path === "docs"
        ? [{ name: ".instafy.keep", path: "docs/.instafy.keep", kind: "file" }]
        : [{ name: "docs", path: "docs", kind: "directory" }],
      rev: REV_1,
      originId: "origin-1",
      originMode: "hosted",
    }));
    mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), saved: ["docs/a.md", "docs/.instafy.keep"] });
    await render([buffer({ id: "docs/a.md", path: "docs/a.md", label: "a.md", directory: "docs", generated: "", modified: "hi", isNew: true, baseRev: null, blobOid: null })]);
    await pressSave();
    mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_3), baseRev: REV_2, saved: [] });
    await deleteFromExplorer("files-entry-docs");
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({ deletes: ["docs"], baseRev: REV_2 });
  });

  describe("two Files panels at once (a chat file surface and the Files drawer)", () => {
    async function renderTwo(files: CodeFile[]) {
      await act(async () =>
        root.render(
          <TestCodeProvider initial={{ files, activeFileId: files[0]?.id ?? null }}>
            <div data-panel="chat"><FilesPanel previewOwnerId={null} /></div>
            <div data-panel="drawer"><FilesPanel previewOwnerId={null} /></div>
          </TestCodeProvider>,
        ),
      );
      await settle();
    }
    const inPanel = (panel: "chat" | "drawer", testId: string) =>
      container.querySelector<HTMLButtonElement>(`[data-panel="${panel}"] [data-testid="${testId}"]`);
    async function deleteFromDrawer(testId: string) {
      const row = inPanel("drawer", testId);
      expect(row).not.toBeNull();
      await act(async () => {
        row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="files-explorer-menu-delete"]')!.click();
      });
      await settle();
    }
    async function ownCommitEvent(rev: string) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
      });
      await settle();
    }

    it("deletes in one panel a file saved from the other on top of that save", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      await renderTwo([buffer()]);
      await act(async () => { inPanel("chat", "code-save-button")?.click(); });
      await settle();
      expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
      mocks.listAt.mockClear();
      await ownCommitEvent(REV_2);
      expect(mocks.listAt).not.toHaveBeenCalled();
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_3), baseRev: REV_2, saved: [] });
      await deleteFromDrawer("files-entry-README-md");
      expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
      expect(mocks.saveChanges.mock.calls[1][0]).toEqual({
        projectId: "space-a",
        originId: "origin-1",
        deletes: ["README.md"],
        baseRev: REV_2,
        expected: { "README.md": await gitBlobOid("edited") },
      });
    });

    it("drops a file deleted in one panel from the other's explorer", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      mocks.listAt.mockImplementation(async () => ({
        ok: true,
        entries: [
          { name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A },
          { name: "notes.md", path: "notes.md", kind: "file", blobOid: "c".repeat(40) },
        ],
        rev: REV_1,
        originId: "origin-1",
        originMode: "hosted",
      }));
      await renderTwo([buffer({ modified: "saved" })]);
      expect(inPanel("chat", "files-entry-notes-md")).not.toBeNull();
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), saved: [] });
      // The drawer lists the folder again after its own delete; the chat
      // panel takes the delete from the commit.
      mocks.listAt.mockImplementation(async () => ({
        ok: true,
        entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A }],
        rev: REV_2,
        originId: "origin-1",
        originMode: "hosted",
      }));
      await deleteFromDrawer("files-entry-notes-md");
      expect(mocks.saveChanges.mock.calls[0][0]).toMatchObject({ deletes: ["notes.md"], baseRev: REV_1 });
      expect(inPanel("drawer", "files-entry-notes-md")).toBeNull();
      expect(inPanel("chat", "files-entry-notes-md")).toBeNull();
    });
  });

  it("keeps a listing's revision when the save built on a newer commit", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    // Main had moved to REV_2 (someone else's change) when this save landed.
    mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_3), baseRev: REV_2 });
    await render([buffer()]);
    await pressSave();
    await deleteFromExplorer("files-entry-README-md");
    expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({ deletes: ["README.md"], baseRev: REV_1 });
  });

  async function closePanel() {
    // The code store stays mounted, as in Studio when a file surface closes.
    await act(async () =>
      root.render(<TestCodeProvider initial={{ files: [], activeFileId: null }}>{null}</TestCodeProvider>),
    );
  }

  it("records a save that finishes after its panel closed", async () => {
    const rev = "6".repeat(40);
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await closePanel();
    await act(async () => { pending.resolve(saved(rev)); });
    await settle();
    expect(file()).toMatchObject({
      generated: "edited",
      modified: "edited",
      baseRev: rev,
      blobOid: await gitBlobOid("edited"),
      originId: "origin-1",
    });
    expect(mocks.showStatus).not.toHaveBeenCalled();

    // Reopened, the panel takes the save's commit event as this tab's own.
    await act(async () =>
      root.render(
        <TestCodeProvider initial={{ files: [], activeFileId: null }}>
          <FilesPanel previewOwnerId={null} />
        </TestCodeProvider>,
      ),
    );
    await settle();
    mocks.listAt.mockClear();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
    });
    await settle();
    expect(mocks.listAt).not.toHaveBeenCalled();
  });

  it("reports a save that fails after its panel closed, without a retry it cannot run", async () => {
    const pending = deferred<ReturnType<typeof failed>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await closePanel();
    await act(async () => { pending.resolve(failed({ status: 409, code: "main_busy" })); });
    await settle();
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "The space is busy saving other changes. Try again in a moment.",
      "error",
      8000,
      undefined,
    );
    expect(file()).toMatchObject({ generated: "saved", modified: "edited", baseRev: REV_1 });
  });

  it.each([
    ["changed in the space", { status: 409, code: "head_moved", head: REV_3, paths: ["README.md"] }, 1],
    ["busy", { status: 409, code: "main_busy" }, 0],
  ] as const)("shows nothing in another space for a save that failed there (%s)", async (_case, error, staleCards) => {
    const pending = deferred<ReturnType<typeof failed>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    // The user opens another space: the Files panel of space A closes.
    await closePanel();
    mocks.project.activeProjectId = "space-b";
    useWorkspaceStore.setState({ activeProjectId: "space-b" });
    await act(async () => { pending.resolve(failed(error)); });
    await settle();
    expect(mocks.showStatus).not.toHaveBeenCalled();
    // A stale card waits in space A's chat.
    expect(staleEvents).toHaveLength(staleCards);
    expect(staleEvents.every((event) => (event as { projectId?: string }).projectId === "space-a")).toBe(true);
  });

  it("starts no save from a Try again pressed after its panel closed", async () => {
    mocks.saveChanges.mockResolvedValueOnce(failed({ status: 409, code: "main_busy" }));
    await render([buffer()]);
    await pressSave();
    const { onAction } = mocks.showStatus.mock.calls[0][3];
    await closePanel();
    await act(async () => { onAction(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
  });

  it("leaves a buffer alone when a newer read replaced it during the save", async () => {
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await act(async () =>
      testCodeHandle.current!.updateWorkspace((current) => ({
        ...current,
        files: current.files.map((entry) => ({ ...entry, generated: "theirs", modified: "theirs", baseRev: REV_3, blobOid: "c".repeat(40) })),
      })),
    );
    await act(async () => { pending.resolve(saved("7".repeat(40))); });
    await settle();
    expect(file()).toMatchObject({ generated: "theirs", modified: "theirs", baseRev: REV_3 });
  });

  describe("a commit event, with React rendering on its own schedule as in the browser", () => {
    const REV_9 = "9".repeat(40);
    const THEIRS = "d".repeat(40);
    // The event's listings are read before React shows them in the explorer.
    async function unbatchedCommitEvent(rev: string) {
      await settle();
      expect(mocks.readAt).not.toHaveBeenCalled();
      mocks.listAt.mockImplementation(async () => ({
        ok: true,
        entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: THEIRS }],
        rev: REV_9,
        originId: "origin-1",
        originMode: "hosted",
      }));
      mocks.readAt.mockResolvedValue({
        ok: true,
        file: { path: "README.md", isText: true, contentText: "theirs", rev: REV_9, blobOid: THEIRS, originId: "origin-1" },
      });
      const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      environment.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
        for (let tick = 0; tick < 20; tick += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        environment.IS_REACT_ACT_ENVIRONMENT = true;
      }
    }

    it("leaves a single document read to the viewer when the explorer portal is open", async () => {
      await act(async () => root.render(
        <TestCodeProvider initial={{ files: [buffer({ modified: "saved" })], activeFileId: "README.md" }}>
          <FilesPanel previewOwnerId={null} renderMode="portal" />
          <FilesPanel previewOwnerId={null} />
        </TestCodeProvider>,
      ));
      await unbatchedCommitEvent(REV_9);
      expect(mocks.readAt).toHaveBeenCalledTimes(1);
      expect(file()).toMatchObject({ generated: "theirs", modified: "theirs" });
    });

    it("reads a clean open file again when the commit changed it", async () => {
      await render([buffer({ modified: "saved" })]);
      await unbatchedCommitEvent(REV_9);
      expect(mocks.readAt).toHaveBeenCalledWith(expect.objectContaining({ path: "README.md", rev: REV_9 }));
      expect(file()).toMatchObject({ generated: "theirs", modified: "theirs", baseRev: REV_9, blobOid: THEIRS });
    });

    it("raises the stale card for unsaved edits when the commit changed the file", async () => {
      await render([buffer()]);
      await unbatchedCommitEvent(REV_9);
      expect(staleEvents).toEqual([expect.objectContaining({ path: "README.md", localText: "edited" })]);
      expect(mocks.readAt).not.toHaveBeenCalled();
    });
  });

  describe("a live document refresh", () => {
    const theirs = "b".repeat(40);
    const response = { ok: true, file: { path: "README.md", isText: true,
      contentText: "incoming", rev: REV_2, blobOid: theirs, originId: "origin-1" } };
    async function startRefresh() {
      await render([buffer({ modified: "saved" })]);
      await settle();
      const editor = query("monaco-mock");
      expect(editor).not.toBeNull();
      const pending = deferred<typeof response | null>();
      mocks.listAt.mockResolvedValue({
        ok: true, rev: REV_2, originId: "origin-1", originMode: "hosted",
        entries: [{ path: "README.md", name: "README.md", kind: "file", blobOid: theirs, size: 8 }],
      });
      mocks.readAt.mockReturnValueOnce(pending.promise);
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
          detail: { projectId: "space-a", data: { rev: REV_2 } },
        }));
      });
      await settle();
      expect(mocks.readAt).toHaveBeenCalledWith(expect.objectContaining({ path: "README.md", rev: REV_2 }));
      return { editor, finish: async (value: typeof response | null = response) => {
        await act(async () => pending.resolve(value));
        await settle();
      } };
    }

    async function peerListing(entries: unknown[], rev = REV_2) {
      mocks.listAt.mockResolvedValue({ ok: true, entries, rev, originId: "origin-1", originMode: "hosted" });
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
          detail: { projectId: "space-a", data: { rev, originId: "origin-1" } },
        }));
      });
      await settle();
    }

    it.each([
      ["deleted", []],
      ["renamed", [{ path: "readme.md", name: "readme.md", kind: "file", blobOid: BLOB_A }]],
      ["replaced by a folder", [{ path: "README.md", name: "README.md", kind: "directory" }]],
    ] as const)("keeps the open text as a local copy when it is %s", async (_, entries) => {
      await render([buffer({ modified: "saved", size: 5 })]);
      await settle();
      const editor = query("monaco-mock");
      expect(query("files-viewer-size")?.textContent).toContain("5 B");
      await peerListing([...entries]);
      expect(query("files-viewer-details")).toBeNull();
      expect(query("files-viewer-size")).toBeNull();
      expect(query("document-refresh-issue")?.textContent).toContain("no longer available at this path");
      expect(query("monaco-mock")).toBe(editor);
      expect(file()).toMatchObject({ generated: "saved", modified: "saved", baseRev: REV_1, blobOid: BLOB_A });
      expect(mocks.readAt).not.toHaveBeenCalled();
      await edit("continued locally");
      await pressSave();
      expect(saveUnavailable()).toBe(true);
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      expect(staleEvents).toHaveLength(0);
    });

    it("keeps a draft at its original base and re-enables save when the same file returns", async () => {
      await render([buffer(), buffer({ id: "other.md", path: "other.md", modified: "other draft" })]);
      await settle();
      await peerListing([]);
      expect(saveUnavailable()).toBe(true);
      expect(query("document-refresh-issue")?.textContent).toContain("Download copy");
      await pressSave();
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      expect(staleEvents).toHaveLength(0);
      expect(file()).toMatchObject({ modified: "edited", baseRev: REV_1, blobOid: BLOB_A });
      expect(testCodeHandle.current!.workspace.files[1].modified).toBe("other draft");
      await peerListing([{ path: "README.md", name: "README.md", kind: "file", blobOid: BLOB_A }], REV_3);
      expect(query("document-refresh-issue")).toBeNull();
      expect(saveUnavailable()).toBe(false);
      expect(file().modified).toBe("edited");
      await pressSave();
      expect(mocks.saveChanges).toHaveBeenCalledWith(expect.objectContaining({
        baseRev: REV_1, expected: { "README.md": BLOB_A },
      }));
    });

    it("distinguishes a failed check from a removal and retries without dropping the editor", async () => {
      const { editor, finish } = await startRefresh();
      await finish(null);
      expect(query("document-refresh-issue")?.textContent).toContain("check");
      expect(query("document-refresh-issue")?.textContent).not.toContain("no longer available");
      expect(query("files-viewer-size")).toBeNull();
      expect(query("files-viewer-details")).toBeNull();
      mocks.readAt.mockResolvedValue(response);
      await act(async () => query("document-refresh-retry")?.click());
      await settle();
      expect(query("document-refresh-issue")).toBeNull();
      expect(query("monaco-mock")).toBe(editor);
      expect(file().modified).toBe("incoming");
      expect(query("files-viewer-size")?.textContent).toContain("8 B");
    });

    it.each(["image", "too_large"])("keeps an edited tab when it reopens over a replacement (%s)", async kind => {
      const request = { path: "README.md", projectId: "space-a", markdownView: "edit" as const };
      mocks.listAt.mockResolvedValue({
        ok: true, rev: REV_2, originId: "origin-1",
        entries: [{ path: "README.md", name: "README.md", kind: "file", blobOid: theirs,
          mimeType: kind === "image" ? "image/png" : "text/plain" }],
      });
      mocks.readAt.mockResolvedValue(kind === "image"
        ? { ...response, file: { ...response.file, isText: false } }
        : { ok: false, error: { code: "too_large" }, originId: "origin-1" });
      await act(async () => root.render(
        <TestCodeProvider initial={{ files: [buffer()], activeFileId: "README.md" }}>
          <FilesPanel previewOwnerId="chat" embeddedOpenRequest={request} />
        </TestCodeProvider>,
      ));
      await settle();
      expect(query("monaco-mock")).not.toBeNull();
      expect(saveUnavailable()).toBe(true);
      expect(file()).toMatchObject({ refreshIssue: "failed", modified: "edited", blobOid: BLOB_A });
      expect(staleEvents).toHaveLength(0);
    });

    it("shows a live conflict only for the matching conversation draft and leaves review to Chat", async () => {
      const request = { path: "README.md", projectId: "space-a", markdownView: "edit" as const };
      const entry = { path: request.path, name: request.path, kind: "file", blobOid: BLOB_A };
      mocks.listAt.mockResolvedValue({ ok: true, entries: [entry], rev: REV_1, originId: "origin-1" });
      mocks.readAt.mockResolvedValue({ ok: true, file: { ...response.file,
        contentText: "saved", rev: REV_1, blobOid: BLOB_A } });
      const review = vi.fn();
      const show = async (notice?: WorkspaceFileStaleNotice) => {
        await act(async () => root.render(
          <TestCodeProvider initial={{ files: [buffer()], activeFileId: request.path }}>
            <FilesPanel previewOwnerId="chat" embeddedOpenRequest={request}
              conflictNotice={notice} onReviewConflict={review} />
          </TestCodeProvider>,
        ));
        await settle();
      };
      await show();
      const editor = query("monaco-mock");
      expect(editor).not.toBeNull();
      await peerListing([{ ...entry, blobOid: theirs }]);
      expect(staleEvents).toHaveLength(1);
      const notice = staleEvents[0] as WorkspaceFileStaleNotice;
      for (const mismatch of [{ projectId: "other" }, { path: "other.md" },
        { originId: "other" }, { baseText: "old base" }]) {
        await show({ ...notice, ...mismatch });
        expect(query("document-conflict")).toBeNull();
      }
      await show(notice);
      expect(query("document-conflict")?.textContent).toContain("A newer version");
      await edit("still editing");
      expect(review).not.toHaveBeenCalled();
      await act(async () => query("review-document-conflict")!.click());
      expect(review).toHaveBeenCalledTimes(1);
      expect(file()).toMatchObject({ modified: "still editing", generated: "saved" });
      expect(query("monaco-mock")).toBe(editor);
      await show();
      expect(query("document-conflict")).toBeNull();
      expect(file().modified).toBe("still editing");
      await edit("saved");
      await show(notice);
      expect(query("document-conflict")).toBeNull();
    });

    it("keeps a reopened draft local until a returned file is verified as text", async () => {
      const request = { path: "README.md", projectId: "space-a", markdownView: "edit" as const };
      mocks.listAt.mockResolvedValue({ ok: true, entries: [], rev: REV_2, originId: "origin-1" });
      await act(async () => root.render(
        <TestCodeProvider initial={{ files: [buffer()], activeFileId: "README.md" }}>
          <FilesPanel previewOwnerId="chat" embeddedOpenRequest={request} />
        </TestCodeProvider>,
      ));
      await settle();
      const editor = query("monaco-mock");
      expect(editor).not.toBeNull();
      expect(file()).toMatchObject({ refreshIssue: "missing", modified: "edited" });
      expect(staleEvents).toHaveLength(0);
      const next = [{ path: "README.md", name: "README.md", kind: "file", blobOid: theirs, mimeType: "image/png" }];
      mocks.readAt.mockResolvedValue({ ...response, file: { ...response.file, isText: false } });
      await peerListing(next);
      expect(query("monaco-mock")).toBe(editor);
      expect(saveUnavailable()).toBe(true);
      expect(file()).toMatchObject({ refreshIssue: "failed", modified: "edited" });
      expect(staleEvents).toHaveLength(0);
      mocks.readAt.mockResolvedValue(response);
      await peerListing(next);
      expect(query("monaco-mock")).toBe(editor);
      expect(file()).toMatchObject({ modified: "edited", baseRev: REV_1, blobOid: BLOB_A });
      expect(query("document-refresh-issue")).toBeNull();
      expect(staleEvents).toEqual([expect.objectContaining({ localText: "edited", baseText: "saved" })]);
    });

    it("ignores an earlier read when the next commit removes the file", async () => {
      const { editor, finish } = await startRefresh();
      await peerListing([], REV_3);
      await edit("continued locally");
      await finish();
      expect(query("monaco-mock")).toBe(editor);
      expect(file()).toMatchObject({ modified: "continued locally", baseRev: REV_1, refreshIssue: "missing" });
      expect(staleEvents).toHaveLength(0);
    });

    it("keeps the editor mounted while applying new text to a clean buffer", async () => {
      const { editor, finish } = await startRefresh();
      expect(query("monaco-mock")).toBe(editor);
      await finish();
      expect(query("monaco-mock")).toBe(editor);
      expect(file()).toMatchObject({ generated: "incoming", modified: "incoming", baseRev: REV_2, blobOid: theirs });
    });

    it("keeps an edit made during the read and reports a conflict with its original base", async () => {
      const { editor, finish } = await startRefresh();
      await edit("typed while waiting");
      await finish();
      expect(file()).toMatchObject({ generated: "saved", modified: "typed while waiting", baseRev: REV_1, blobOid: BLOB_A });
      expect(staleEvents).toEqual([expect.objectContaining({ baseText: "saved", localText: "typed while waiting" })]);
      expect(query("monaco-mock")).toBe(editor);
    });

    it("discards a late read when the next commit reverted the file to its open version", async () => {
      const { finish } = await startRefresh();
      mocks.listAt.mockResolvedValue({
        ok: true, rev: REV_3, originId: "origin-1", originMode: "hosted",
        entries: [{ path: "README.md", name: "README.md", kind: "file", blobOid: BLOB_A }],
      });
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
          detail: { projectId: "space-a", data: { rev: REV_3 } },
        }));
      });
      await settle();
      await finish();
      expect(file()).toMatchObject({ generated: "saved", modified: "saved", blobOid: BLOB_A });
      expect(staleEvents).toHaveLength(0);
    });

    it("ignores an older response after another save has advanced the buffer", async () => {
      const { finish } = await startRefresh();
      await act(async () => testCodeHandle.current!.updateWorkspace(current => ({
        ...current, files: [buffer({ generated: "newer", modified: "newer", baseRev: REV_3, blobOid: "c".repeat(40) })],
      })));
      await finish();
      expect(file()).toMatchObject({ generated: "newer", modified: "newer", baseRev: REV_3 });
      expect(staleEvents).toHaveLength(0);
    });

    it("leaves a readable editor on screen when the update cannot be fetched", async () => {
      const { editor, finish } = await startRefresh();
      await finish(null);
      expect(query("monaco-mock")).toBe(editor);
      expect(file()).toMatchObject({ generated: "saved", modified: "saved", baseRev: REV_1 });
    });
  });

  it("takes its own save's commit event as its own when it arrives before the response", async () => {
    const rev = "8".repeat(40);
    const savedBlob = await gitBlobOid("edited");
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await settle();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    mocks.listAt.mockImplementation(async () => ({
      ok: true,
      entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: savedBlob }],
      rev,
      originId: "origin-1",
      originMode: "hosted",
    }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
    });
    await settle();
    expect(mocks.listAt).toHaveBeenCalledWith(expect.objectContaining({ rev }));
    await act(async () => { pending.resolve(saved(rev)); });
    await settle();
    expect(staleEvents).toEqual([]);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: rev, blobOid: savedBlob });
  });

  it("opens the file again during its save without calling its own new version a change", async () => {
    const rev = "8".repeat(40);
    const savedBlob = await gitBlobOid("edited");
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await settle();
    mocks.listAt.mockImplementation(async () => ({
      ok: true,
      entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: savedBlob }],
      rev,
      originId: "origin-1",
      originMode: "hosted",
    }));
    // The save's commit event lists the folder before the save's response.
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
    });
    await settle();
    await act(async () => { query("files-entry-README-md")?.click(); });
    await settle();
    expect(staleEvents).toEqual([]);
    await act(async () => { pending.resolve(saved(rev)); });
    await settle();
    expect(staleEvents).toEqual([]);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: rev, blobOid: savedBlob });
  });

  it("still reports a change in the space that arrives while a save runs", async () => {
    const rev = "9".repeat(40);
    const pending = deferred<ReturnType<typeof failed>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await settle();
    mocks.listAt.mockImplementation(async () => ({
      ok: true,
      entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: "d".repeat(40) }],
      rev,
      originId: "origin-1",
      originMode: "hosted",
    }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
    });
    await settle();
    expect(staleEvents).toEqual([expect.objectContaining({ path: "README.md" })]);
    await act(async () => { pending.resolve(failed({ status: 409, code: "head_moved", head: rev, paths: ["README.md"] })); });
    await settle();
  });

  describe("a change in the space that brings back a version this tab saved earlier", () => {
    const REV_4 = "4".repeat(40);
    async function saveTwiceThenRevert() {
      await render([buffer()]);
      await pressSave();
      await edit("edited twice");
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_3), baseRev: REV_2 });
      await pressSave();
      expect(file()).toMatchObject({ generated: "edited twice", baseRev: REV_3 });
      // An agent's undo or a History revert puts the first saved version back.
      const firstBlob = await gitBlobOid("edited");
      mocks.listAt.mockImplementation(async () => ({
        ok: true,
        entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: firstBlob }],
        rev: REV_4,
        originId: "origin-1",
        originMode: "hosted",
      }));
      mocks.readAt.mockResolvedValue({
        ok: true,
        file: { path: "README.md", isText: true, contentText: "edited", rev: REV_4, blobOid: firstBlob, originId: "origin-1" },
      });
    }
    async function revertEvent() {
      await act(async () => {
        window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev: REV_4 } } }));
      });
      await settle();
    }

    it("reads a clean file again", async () => {
      await saveTwiceThenRevert();
      await revertEvent();
      expect(mocks.readAt).toHaveBeenCalledWith(expect.objectContaining({ path: "README.md", rev: REV_4 }));
      expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: REV_4 });
      expect(staleEvents).toEqual([]);
    });

    it("raises the stale card for unsaved edits", async () => {
      await saveTwiceThenRevert();
      await edit("edited three times");
      await revertEvent();
      expect(staleEvents).toEqual([expect.objectContaining({ path: "README.md", localText: "edited three times" })]);
      expect(file()).toMatchObject({ generated: "edited twice", modified: "edited three times", baseRev: REV_3 });
    });
  });

  it("takes its own save as its own when the save finishes while the event's listing loads", async () => {
    const rev = "8".repeat(40);
    const savedBlob = await gitBlobOid("edited");
    const pending = deferred<ReturnType<typeof saved>>();
    mocks.saveChanges.mockReturnValueOnce(pending.promise);
    await render([buffer()]);
    await act(async () => { query("code-save-button")?.click(); });
    await settle();
    const listing = deferred<unknown>();
    mocks.listAt.mockImplementation(() => listing.promise);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev } } }));
    });
    // The response settles the save first; the listing arrives before the
    // panel has rendered the saved buffer.
    await act(async () => {
      pending.resolve(saved(rev));
      await new Promise((resolve) => setTimeout(resolve, 0));
      listing.resolve({
        ok: true,
        entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: savedBlob }],
        rev,
        originId: "origin-1",
        originMode: "hosted",
      });
      for (let tick = 0; tick < 5; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    await settle();
    expect(staleEvents).toEqual([]);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: rev, blobOid: savedBlob });
  });

  it("saves a buffer read from the gateway back to it with its revision while the Desktop is the default", async () => {
    mocks.versioning.mode = "desktop";
    mocks.versioning.originId = "desktop-1";
    mocks.saveChanges.mockResolvedValue({ ...saved(REV_2), originId: "gateway-1" });
    await render([buffer({ originId: "gateway-1" })]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
      projectId: "space-a",
      originId: "gateway-1",
      files: [{ path: "README.md", content: "edited", encoding: "utf8" }],
      baseRev: REV_1,
      expected: { "README.md": BLOB_A },
      syncMessage: "Update README.md",
    });
    expect(file()).toMatchObject({ generated: "edited", baseRev: REV_2, originId: "gateway-1" });
  });

  it("explains an offline Desktop folder for a buffer read from it while the gateway is the default", async () => {
    mocks.versioning.originId = "gateway-1";
    mocks.saveChanges.mockResolvedValue(failed({ status: 0, code: "token_unavailable" }));
    await render([buffer({ originId: "desktop-1", baseRev: null })]);
    await pressSave();
    expect(mocks.readAt).not.toHaveBeenCalled();
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
      projectId: "space-a",
      originId: "desktop-1",
      files: [{ path: "README.md", content: "edited", encoding: "utf8" }],
      expected: { "README.md": BLOB_A },
      syncMessage: "Update README.md",
    });
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "The folder on this computer isn't connected. Your edits are kept here.",
      "error",
      8000,
      undefined,
    );
    expect(file()).toMatchObject({ generated: "saved", modified: "edited" });
  });

  describe("a buffer read without a revision (stateless)", () => {
    const readFile = (contentText: string) => ({
      ok: true,
      file: { path: "README.md", isText: true, contentText, rev: REV_3, blobOid: "e".repeat(40), originId: "origin-1" },
    });

    it("saves on the read's revision and blob when the space still holds its base text", async () => {
      mocks.readAt.mockResolvedValue(readFile("saved"));
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(mocks.readAt).toHaveBeenCalledExactlyOnceWith({
        projectId: "space-a", path: "README.md", routing: "default", originId: "origin-1",
      });
      expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ baseRev: REV_3, expected: { "README.md": "e".repeat(40) } }),
      );
    });

    it("raises the stale card and saves nothing when the space holds other text", async () => {
      mocks.readAt.mockResolvedValue(readFile("someone else's text"));
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(mocks.saveChanges).not.toHaveBeenCalled();
      expect(staleEvents).toEqual([expect.objectContaining({ path: "README.md", baseText: "saved", localText: "edited" })]);
      expect(mocks.showStatus).toHaveBeenCalledWith(
        '"README.md" changed while you were editing. Your edits are kept.',
        "error",
        8000,
        expect.objectContaining({ actionLabel: "Resolve" }),
      );
      expect(file()).toMatchObject({ generated: "saved", modified: "edited", baseRev: null });
    });
  });

  describe("on a Desktop origin", () => {
    beforeEach(() => {
      mocks.versioning.mode = "desktop";
    });
    const desktopSaved = (patch: Record<string, unknown> = {}) => ({
      ...saved(REV_2), originMode: "desktop", committed: false, via: "sync", baseRev: null, ...patch,
    });

    it("sends expected without baseRev and the version message for the publish", async () => {
      mocks.saveChanges.mockResolvedValue(desktopSaved());
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith({
        projectId: "space-a",
        originId: "origin-1",
        files: [{ path: "README.md", content: "edited", encoding: "utf8" }],
        expected: { "README.md": BLOB_A },
        syncMessage: "Update README.md",
      });
      expect(file()).toMatchObject({ generated: "edited", baseRev: null, blobOid: await gitBlobOid("edited") });
    });

    it("marks the buffer saved to the folder and raises the Desktop card when the space moved on", async () => {
      mocks.saveChanges.mockResolvedValue(desktopSaved({ conflicted: ["README.md"], saved: [] }));
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(file()).toMatchObject({ generated: "edited", modified: "edited" });
      expect(staleEvents).toEqual([expect.objectContaining({ path: "README.md", variant: "desktop", localText: "edited" })]);
      expect(mocks.showStatus).toHaveBeenCalledWith(
        '"README.md" changed while you were editing. Your edits are kept.',
        "error",
        8000,
        expect.objectContaining({ actionLabel: "Resolve" }),
      );
    });

    it("keeps an edit that reached the folder but was not published unsaved, with the folder's blob", async () => {
      mocks.saveChanges.mockResolvedValue({
        ...failed({ status: 503, code: "not_saved", report: { failure: "the remote refused the push" } }),
        stage: "sync",
        originMode: "desktop",
        applied: true,
      });
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(file()).toMatchObject({ generated: "saved", modified: "edited", blobOid: await gitBlobOid("edited") });
      expect(saveUnavailable()).toBe(false);
      // No History drawer lists Unsaved work here, so the copy does not send the user there.
      expect(mocks.showStatus).toHaveBeenCalledWith(
        "Not saved: the remote refused the push. Your edits are kept here. Try again in a moment.",
        "error",
        8000,
        undefined,
      );
      mocks.saveChanges.mockResolvedValue(desktopSaved());
      await pressSave();
      expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({ expected: { "README.md": await gitBlobOid("edited") } });
    });

    // Typing the text the earlier save wrote must still save, too.
    it.each(["mine", "edited"])(
      "saves on a read made after an earlier save, when the file went back to its old text outside Studio (typed %j)",
      async (typed) => {
        mocks.saveChanges.mockResolvedValue(desktopSaved());
        await render([buffer({ baseRev: null })]);
        await pressSave();
        expect(file()).toMatchObject({ generated: "edited", blobOid: await gitBlobOid("edited") });
        await closePanel();
        // Outside Studio (git checkout, an editor's undo) the file goes back to
        // the bytes the save started from. A Desktop read has no revision.
        mocks.listAt.mockImplementation(async () => ({
          ok: true,
          entries: [{ name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A }],
          rev: null,
          originId: "origin-1",
          originMode: "desktop",
        }));
        mocks.readAt.mockResolvedValue({
          ok: true,
          file: { path: "README.md", isText: true, contentText: "saved", rev: null, blobOid: BLOB_A, originId: "origin-1" },
        });
        await act(async () =>
          root.render(
            <TestCodeProvider initial={{ files: [], activeFileId: null }}>
              <FilesPanel previewOwnerId={null} />
            </TestCodeProvider>,
          ),
        );
        await settle();
        await act(async () => { query("files-entry-README-md")?.click(); });
        await settle();
        expect(mocks.readAt).toHaveBeenCalledWith(expect.objectContaining({ path: "README.md" }));
        expect(file()).toMatchObject({ generated: "saved", modified: "saved", baseRev: null, blobOid: BLOB_A });

        await edit(typed);
        await pressSave();
        expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
        expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
          files: [{ path: "README.md", content: typed, encoding: "utf8" }],
          expected: { "README.md": BLOB_A },
        });
      },
    );

    it("points a publish failure at Unsaved work once History lists it", async () => {
      mocks.versioning.recovery = "supported";
      mocks.saveChanges.mockResolvedValue({
        ...failed({ status: 503, code: "not_saved", report: { failure: "the remote refused the push" } }),
        stage: "sync",
        originMode: "desktop",
        applied: true,
      });
      await render([buffer({ baseRev: null })]);
      await pressSave();
      expect(mocks.showStatus).toHaveBeenCalledWith(
        "Not saved: the remote refused the push. The work is kept under History, in Unsaved work.",
        "error",
        8000,
        undefined,
      );
    });
  });

  describe("an empty new file that reached the Desktop folder but was not published", () => {
    const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
    const newFile = () =>
      buffer({ id: "new.md", path: "new.md", label: "new.md", generated: "", modified: "", isNew: true, baseRev: null, blobOid: null });
    const appliedNotPublished = () => ({
      ...failed({ status: 503, code: "not_saved", report: { failure: "the remote refused the push" } }),
      stage: "sync",
      originMode: "desktop",
      applied: true,
    });

    beforeEach(() => {
      mocks.versioning.mode = "desktop";
      mocks.listAt.mockImplementation(async () => ({
        ok: true,
        entries: [{ name: "new.md", path: "new.md", kind: "file", blobOid: EMPTY_BLOB }],
        rev: null,
        originId: "origin-1",
        originMode: "desktop",
      }));
    });

    it("stays unsaved and is saved again against the folder's blob", async () => {
      mocks.saveChanges.mockResolvedValueOnce(appliedNotPublished());
      await render([newFile()]);
      await pressSave();
      expect(mocks.saveChanges.mock.calls[0][0]).toMatchObject({ expected: { "new.md": null } });
      expect(file()).toMatchObject({ generated: "", modified: "", isNew: true, blobOid: EMPTY_BLOB });
      expect(saveUnavailable()).toBe(false);
      mocks.saveChanges.mockResolvedValueOnce({
        ...saved(REV_2), originMode: "desktop", committed: false, via: "sync", saved: ["new.md"],
      });
      await pressSave();
      expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
      expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
        files: [{ path: "new.md", content: "", encoding: "utf8" }],
        expected: { "new.md": EMPTY_BLOB },
      });
      expect(file().isNew).toBeUndefined();
    });

    it("is deleted from the folder, not only dropped here", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      mocks.saveChanges.mockResolvedValueOnce(appliedNotPublished());
      await render([newFile()]);
      await pressSave();
      mocks.saveChanges.mockResolvedValueOnce({ ...saved(REV_2), originMode: "desktop", via: "sync", saved: [] });
      await deleteFromExplorer("files-entry-new-md");
      expect(mocks.saveChanges.mock.calls[1][0]).toMatchObject({
        deletes: ["new.md"],
        expected: { "new.md": EMPTY_BLOB },
      });
    });
  });

  it("tries a save once more when the space is still loading", async () => {
    mocks.saveChanges
      .mockResolvedValueOnce(failed({ status: 503, code: "fetch_pending", retryAfterMs: 0 }))
      .mockResolvedValueOnce(failed({ status: 503, code: "fetch_pending", retryAfterMs: 0 }));
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toEqual(mocks.saveChanges.mock.calls[0][0]);
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "The space is still loading. Try again in a moment.",
      "error",
      8000,
      undefined,
    );
  });

  // The gateway's other 503 answers on /apply. Whether or not the change
  // landed, a replay is safe: one main already holds is a no-op apply.
  it.each(["writes_busy", "mirror_reset"])("tries a save once more after %s, then saves", async (code) => {
    mocks.saveChanges
      .mockResolvedValueOnce(failed({ status: 503, code, retryAfterMs: 0 }))
      .mockResolvedValueOnce(saved(REV_2));
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toEqual(mocks.saveChanges.mock.calls[0][0]);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: REV_2 });
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["writes_busy", "The server is busy saving other changes. Your edits are kept here. Try again in a moment."],
    ["mirror_reset", "The server is rebuilding its copy of this space. Your edits are kept here. Try again in a moment."],
  ])("keeps the edits when %s answers twice, and offers Try again", async (code, message) => {
    mocks.saveChanges.mockResolvedValue(failed({ status: 503, code, retryAfterMs: 0 }));
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
      message,
      "error",
      8000,
      expect.objectContaining({ actionLabel: "Try again" }),
    );
    // The edit stays in the buffer, unsaved, on the version it was made on.
    expect(file()).toMatchObject({ generated: "saved", modified: "edited", baseRev: REV_1, blobOid: BLOB_A });
    expect(saveUnavailable()).toBe(false);
  });

  it("never tries a save again on its own when the space is out of room", async () => {
    mocks.saveChanges.mockResolvedValue(failed({ status: 503, code: "disk_full", retryAfterMs: 0 }));
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(1);
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
      "The space is out of room right now. Your edits are kept here. Try again later.",
      "error",
      8000,
      undefined,
    );
    expect(file()).toMatchObject({ generated: "saved", modified: "edited", baseRev: REV_1, blobOid: BLOB_A });
    expect(saveUnavailable()).toBe(false);
  });

  // The apply landed (a no-op here: the space already held these bytes) and
  // the sync's fetch of main met a damaged copy. The replay is a no-op apply
  // on the stateless gateway, so the save asks once more and is saved.
  it("tries a save once more when the sync after an apply that landed answers mirror_reset", async () => {
    mocks.saveChanges
      .mockResolvedValueOnce({
        ...failed({ status: 503, code: "mirror_reset", retryAfterMs: 0 }),
        stage: "sync",
        applied: true,
        appliedRev: REV_1,
      })
      .mockResolvedValueOnce({ ...saved(REV_1), committed: false, via: "sync" });
    await render([buffer()]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveChanges.mock.calls[1][0]).toEqual(mocks.saveChanges.mock.calls[0][0]);
    expect(file()).toMatchObject({ generated: "edited", modified: "edited", baseRev: REV_1 });
    expect(mocks.showStatus).not.toHaveBeenCalled();
  });

  it("keeps a new file in a new folder in the explorer after a reload", async () => {
    mocks.listAt.mockImplementation(async ({ path }: { path?: string }) => ({
      ok: true,
      // The folder is not in the space: its listing answers 404, an empty folder.
      entries: path ? [] : [{ name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A }],
      rev: REV_1,
      originId: "origin-1",
      originMode: "hosted",
    }));
    await render([buffer({ modified: "saved" })]);
    await act(async () => { query("files-explorer-new-file")?.click(); });
    const input = container.querySelector<HTMLInputElement>('[data-testid="files-explorer-create-file-input"]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "notes/todo.md");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle();
    expect(query("files-entry-notes")).not.toBeNull();
    expect(query("files-entry-notes-todo-md")).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId: "space-a", data: { rev: "5".repeat(40) } } }));
    });
    await settle();
    expect(mocks.listAt).toHaveBeenCalledWith(expect.objectContaining({ rev: "5".repeat(40) }));
    expect(query("files-entry-notes")).not.toBeNull();
    expect(query("files-entry-notes-todo-md")).not.toBeNull();
    expect(testCodeHandle.current!.workspace.files.find((entry) => entry.path === "notes/todo.md")?.isNew).toBe(true);
  });

  it("saves a new file in a new folder on the nearest listed folder's revision", async () => {
    mocks.listAt.mockImplementation(async ({ path }: { path?: string }) => ({
      ok: true,
      entries: path ? [] : [{ name: "README.md", path: "README.md", kind: "file", blobOid: BLOB_A }],
      // A folder that is not in the space answers without a revision.
      rev: path ? null : REV_1,
      originId: "origin-1",
      originMode: "hosted",
    }));
    await render([
      buffer({ id: "notes/todo.md", path: "notes/todo.md", label: "todo.md", directory: "notes", generated: "", modified: "hi", isNew: true, baseRev: null, blobOid: null }),
    ]);
    await pressSave();
    expect(mocks.saveChanges).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      files: [{ path: "notes/todo.md", content: "hi", encoding: "utf8" }],
      baseRev: REV_1,
      expected: { "notes/todo.md": null },
    }));
  });

  it("names the unsaved dot in search results for screen readers", async () => {
    await render([buffer()]);
    await act(async () => query("files-explorer-search-toggle")!.click());
    const search = container.querySelector<HTMLInputElement>('[data-testid="code-search-input"]');
    expect(search).not.toBeNull();
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(search, "READ");
      search!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const dot = query("files-entry-README-md")?.querySelector('[role="img"]');
    expect(dot?.getAttribute("aria-label")).toBe("Unsaved changes");
  });

  it("allows writes without a ready runtime in the stateless mode, not in legacy", async () => {
    await render([buffer()]);
    expect(query("files-explorer-new-file")?.disabled).toBe(false);
    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.versioning.mode = "legacy";
    await render([buffer()]);
    expect(query("files-explorer-new-file")?.disabled).toBe(true);
  });

  it.each(["stateless", "legacy"] as const)("leaves out an empty Modified row (%s)", async (mode) => {
    mocks.versioning.mode = mode;
    await render([buffer({ modifiedAt: null, size: 12 })]);
    const footer = () => container.querySelector("footer")?.textContent ?? "";
    expect(footer()).toContain("12 B");
    expect(footer()).not.toContain("Modified");
    expect(footer()).not.toContain("\u2014");
    await act(async () => query("files-viewer-details")?.click());
    const details = () => document.querySelector('[role="dialog"][aria-label="File details"]')?.textContent ?? "";
    expect(details()).toContain("Size12 B");
    expect(details()).not.toContain("Modified");
    await act(async () => root.unmount());
    root = createRoot(container);
    await render([buffer({ modifiedAt: "2026-10-04T10:00:00.000Z" })]);
    expect(footer()).not.toContain("Modified");
    await act(async () => query("files-viewer-details")?.click());
    expect(details()).toContain("Modified");
  });

  it("omits save actions for a read-only member", async () => {
    mocks.project.canWriteProject = false;
    await render([buffer()]);
    expect(query("code-save-button")).toBeNull();
    expect(query("code-save-draft-button")).toBeNull();
    await pressSave();
    expect(mocks.saveChanges).not.toHaveBeenCalled();
  });

  it("never writes a buffer from another origin through legacy routing", async () => {
    mocks.versioning.mode = "legacy";
    mocks.versioning.originId = "gateway-1";
    await render([buffer({ originId: "desktop-1" })]);
    await act(async () => { query("code-save-draft-button")?.click(); });
    await settle();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledWith(
      "The folder on this computer isn't connected. Your edits are kept here.",
      "error",
      6500,
    );
  });

  it("never pairs a cloud space with the previous Desktop space's origin", async () => {
    const desk = { originId: "desk-origin", endpoint: "http://desk", mode: "desktop" };
    mocks.project.activeProjectId = "desk-space";
    mocks.runtime.desktopOrigin = desk;
    mocks.runtime.desktopOriginProjectId = "desk-space";
    await render([buffer({ modified: "saved" })]);
    expect(mocks.versioningInputs.at(-1)).toMatchObject({ projectId: "desk-space", origin: desk });

    // The user opens a cloud space; the store still holds the Desktop summary.
    mocks.versioningInputs.length = 0;
    mocks.project.activeProjectId = "space-a";
    await render([buffer({ modified: "saved" })]);
    expect(mocks.versioningInputs.length).toBeGreaterThan(0);
    for (const input of mocks.versioningInputs) {
      expect(input).toMatchObject({ projectId: "space-a", origin: null });
    }
  });

  it("asks the probe to look again after a legacy save", async () => {
    mocks.versioning.mode = "legacy";
    mocks.write.mockResolvedValue({ ok: true, path: "README.md", size: 6, rev: null });
    mocks.runtime.runtimeReady = true;
    try {
      await render([buffer({ baseRev: undefined, blobOid: undefined, originId: undefined })]);
      await act(async () => { query("code-save-draft-button")?.click(); });
      await settle();
      expect(mocks.write).toHaveBeenCalledExactlyOnceWith({
        projectId: "space-a", path: "README.md", content: "edited", runtimeId: "runtime-1",
      });
      expect(mocks.noteSignal).toHaveBeenCalledWith("origin-1", "legacy_saved");
      expect(container.querySelector('[data-testid="files-save-status"]')?.textContent).toBe("Draft saved · version pending");
    } finally {
      mocks.runtime.runtimeReady = false;
    }
  });
});
