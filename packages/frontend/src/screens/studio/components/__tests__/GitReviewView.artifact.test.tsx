// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerArtifactChangeReviews } from "../../../../features/artifactChangeReviewRegistry";
import type { WorkspaceGitReviewEntry, WorkspaceGitReviewSource } from "../../../../workspace/gitReviewTypes";
import { GitReviewView } from "../GitReviewView";
import { historyArtifact } from "../savedArtifactReview";

const api = vi.hoisted(() => ({
  fetchHistoryReview: vi.fn(), fetchDiff: vi.fn(), readModel: vi.fn(), readText: vi.fn(), findSource: vi.fn(),
}));
vi.mock("../../../../projects/useProject", () => ({ useProject: () => ({ activeProjectId: "space" }) }));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => ({ runtimeReady: false }) }));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: vi.fn() }) }));
vi.mock("../../../../hooks/useBreakpoint", () => ({ useBreakpoint: () => true }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: () => ({}) }));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { git: api } } }));
vi.mock("../modelVersionHistory", () => ({ readModelVersion: api.readModel }));
vi.mock("../fileVersionHistory", () => ({ readFileVersion: api.readText, OBJECT_ID: /^[a-f0-9]{40}$/ }));
vi.mock("../../../../features/blender/resolveBlenderSource", () => ({ resolveBlenderSource: api.findSource }));
vi.mock("../../../../ar/ModelVersionPreview", () => ({
  default: ({ label }: { label: string }) => <canvas aria-label={label} />,
}));

const head = "b".repeat(40);
const base = "a".repeat(40);
const saved = {
  kind: "savedVersion", routing: "default", originId: "history", title: "Build a shelf",
  commit: head, shortCommit: head.slice(0, 7), committedAt: "2026-01-03T08:13:00Z", firstParent: base,
} as const;
const created = (path: string) => ({ path, code: "A" });
const shelf = ["shelf.blend", "shelf.glb", "shelf.json", "shelf.scene.json"].map(created);
const location = (path: string) => ({ path, projectId: "space", originId: "history" });

describe("Artifact review in space History", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.resetAllMocks();
    api.fetchDiff.mockResolvedValue({ supported: true, diff: "" });
    api.readModel.mockImplementation(async (_, rev) => ({ rev, bytes: Uint8Array.of(1), blobOid: rev }));
    api.readText.mockImplementation(async (_, rev) => ({ rev, text: rev === base ? "Old" : "New" }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    registerArtifactChangeReviews([]);
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    vi.unstubAllGlobals();
  });

  async function render(review: WorkspaceGitReviewSource, presentation: "sheet" | "full" = "sheet") {
    await act(async () => root.render(<GitReviewView review={review} presentation={presentation} />));
    await settle();
  }

  async function settle() {
    // Source discovery, the saved renderer and its WebGL view are independently lazy.
    for (let i = 0; i < 4; i++) await act(async () => { await vi.dynamicImportSettled(); });
  }

  async function click(label: string) {
    const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
    await settle();
  }

  it.each(["sheet", "full"] as const)("opens a new saved model before its four technical files in %s", async mode => {
    api.fetchHistoryReview.mockResolvedValue({ commit: head, supported: true, entries: shelf });
    api.findSource.mockResolvedValue(null);
    await render(saved, mode);
    expect(api.findSource).toHaveBeenCalledWith(expect.objectContaining({ base, head, originId: "history" }));
    expect(api.readModel).toHaveBeenCalledExactlyOnceWith(location("shelf.glb"), head, expect.any(AbortSignal));
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
    expect(host.textContent).not.toContain("Before");
    expect(host.textContent).not.toContain("shelf.blend");
    expect(host.textContent).not.toContain("No line-by-line diff available");
    expect(host.textContent).not.toContain(saved.shortCommit);
    expect(api.fetchDiff).not.toHaveBeenCalled();
    await click("4 files");
    expect(api.fetchDiff).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "space", originId: "history", routing: "default", commit: head, path: "shelf.blend",
    }));
    expect(host.textContent).toContain("shelf.scene.json");
    await click("Preview");
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
  });

  it("uses the provider's verified source for a new copy and never guesses a name", async () => {
    api.findSource.mockResolvedValue("old.glb");
    await render({ ...saved, entries: shelf });
    expect(api.readModel).toHaveBeenNthCalledWith(1, location("old.glb"), base, expect.any(AbortSignal));
    expect(api.readModel).toHaveBeenNthCalledWith(2, location("shelf.glb"), head, expect.any(AbortSignal));
    expect(host.querySelectorAll("canvas")).toHaveLength(2);
    expect(host.textContent).toContain("Link views");
    expect(api.fetchDiff).not.toHaveBeenCalled();
  });

  it("uses a single saved file for an invalid source and never exposes raw read errors", async () => {
    api.findSource.mockResolvedValue("tmp/private.glb");
    api.readModel.mockRejectedValueOnce(new Error("sensitive origin detail"));
    await render({ ...saved, entries: shelf });
    expect(api.readModel).toHaveBeenCalledExactlyOnceWith(location("shelf.glb"), head, expect.any(AbortSignal));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t verify");
    expect(host.textContent).not.toContain("sensitive origin detail");
    expect(api.fetchDiff).not.toHaveBeenCalled();
    await click("Try again");
    expect(host.querySelectorAll("canvas")).toHaveLength(1);
  });

  it("renders a document at the exact first parent and head without a running machine", async () => {
    await render({ ...saved, entries: [{ path: "walk.md", code: "M" }] });
    expect(api.readText).toHaveBeenNthCalledWith(1, location("walk.md"), base, expect.any(AbortSignal));
    expect(api.readText).toHaveBeenNthCalledWith(2, location("walk.md"), head, expect.any(AbortSignal));
    expect(host.textContent).toContain("Old");
    expect(host.textContent).toContain("New");
    expect(api.fetchDiff).not.toHaveBeenCalled();
  });

  it("can preview a first map with no preceding revision and never runs the site", async () => {
    const path = "sites/walk/map.config.json";
    api.readText.mockResolvedValue({ rev: head, text: JSON.stringify({ title: "Harbor", version: 2, layers: [] }) });
    await render({ ...saved, firstParent: null, entries: [created(path), created("sites/walk/index.html")] });
    expect(api.readText).toHaveBeenCalledExactlyOnceWith(location(path), head);
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.textContent).toContain("Harbor");
  });

  it("gives a registered provider the pinned review ahead of Studio's built-ins", async () => {
    registerArtifactChangeReviews([{
      id: "feature.poster",
      resolve: ([{ path }]) => ({ primaryPath: path, paths: [path], label: "Poster" }),
      Comparison: props => <p>{props.originId} {props.base} {props.head} {props.beforePath}</p>,
    }]);
    await render({ ...saved, entries: [{ path: "poster.txt", code: "M" }] });
    expect(host.textContent).toContain(`history ${base} ${head} poster.txt`);
    expect(api.readText).not.toHaveBeenCalled();
  });

  it("discards obsolete entry lists when another saved version opens", async () => {
    let finish!: (value: unknown) => void;
    api.fetchHistoryReview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await render(saved);
    await render({ ...saved, commit: "c".repeat(40), entries: [created("new.md")] });
    await act(async () => finish({ commit: head, supported: true, entries: shelf }));
    await settle();
    expect(api.readModel).not.toHaveBeenCalled();
    expect(api.findSource).not.toHaveBeenCalled();
    expect(host.textContent).toContain("New");
  });

  it("aborts pending source checks before switching origins", async () => {
    let finish!: (value: string) => void;
    api.findSource.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await render({ ...saved, entries: shelf });
    const signal = api.findSource.mock.calls[0][0].signal;
    await render({ ...saved, originId: "other", entries: [created("poster.md")] });
    expect(signal.aborted).toBe(true);
    await act(async () => finish("old.glb"));
    await settle();
    expect(api.readModel).not.toHaveBeenCalled();
    expect(host.textContent).toContain("New");
  });

  it("leaves ordinary, unsafe, ambiguous, deleted and technical file reviews alone", () => {
    const ordinary: WorkspaceGitReviewEntry[][] = [
      [created("index.html")], [created("shelf.glb"), created("other.glb")],
      [created("../x.glb")], [created("node_modules/x.glb")], [created(".env.md")],
      [{ path: "old.glb", code: "D" }], [{ path: "unknown.glb", code: "" }],
      [{ ...created("a.glb"), synthetic: true }], [{ ...created("a.glb"), embeddedRepoRoot: "sub" }],
    ];
    for (const entries of ordinary) expect(historyArtifact("space", saved, entries)).toBeNull();
    expect(historyArtifact("space", { ...saved, originId: null }, shelf)).toBeNull();
    expect(historyArtifact("space", { ...saved, routing: undefined }, shelf)).toBeNull();
    expect(historyArtifact("space", { ...saved, firstParent: head }, shelf)).toBeNull();
    expect(historyArtifact("space", { ...saved, initialPath: "shelf.json" }, shelf)).toBeNull();
    expect(historyArtifact("space", { kind: "workingTree", entries: shelf }, shelf)).toBeNull();
  });
});
