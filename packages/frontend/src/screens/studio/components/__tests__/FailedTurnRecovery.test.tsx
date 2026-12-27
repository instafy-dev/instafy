// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { failedTurnBackup, collectRecoveryRefs } from "../../../../workspace/unsavedWorkSignals";
import { resetUnsavedWorkStoreForTests, refreshUnsavedWork } from "../../../../workspace/unsavedWorkStore";
import { FailedTurnRecovery } from "../FailedTurnRecovery";

const mocks = vi.hoisted(() => ({
  fetchRecovery: vi.fn(),
  restoreRecovery: vi.fn(),
  canWrite: true,
}));

vi.mock("../../../../projects/useProject", () => ({
  useProject: () => ({ activeProjectId: "space", projectCapabilitiesResolved: true, canWriteProject: mocks.canWrite }),
}));
vi.mock("../../../../workspace/useActiveWorkspaceVersioning", () => ({
  useActiveWorkspaceVersioning: () => ({ projectId: "space", originId: "gateway", mode: "stateless", historyReady: true }),
}));
vi.mock("../../../../workspace/WorkspaceAvailabilityProvider", () => ({
  useWorkspaceAvailability: () => ({ issue: null }),
}));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { git: mocks } },
}));

const backup = { projectId: "space", originId: "machine", rev: "a".repeat(40) };
const entry = {
  ref: "refs/instafy/recovery/slot/working", kind: "unsaved", rollingSave: true, rev: backup.rev,
  origin: "machine", paths: ["lamp.blend", "lamp.glb"],
};
let container: HTMLDivElement;
let root: Root;
const find = (key: string) => document.querySelector<HTMLElement>(`[data-testid="failed-turn-${key}"]`);
const press = async (key: string) => {
  const button = find(key);
  expect(button).toBeTruthy();
  await act(async () => button!.click());
};
const mount = async (change = {}) => {
  await act(async () => root.render(<FailedTurnRecovery backup={{ ...backup, ...change }} />));
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.canWrite = true;
  mocks.fetchRecovery.mockReset().mockResolvedValue({ status: "ok", entries: [entry] });
  mocks.restoreRecovery.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetUnsavedWorkStoreForTests();
  vi.unstubAllGlobals();
});

it("only accepts a failed agent's receipt and refreshes the list on a new revision", () => {
  const meta = { source: "agent", outcome: "failed", artifacts: [{ kind: "workspace/unsaved", ...backup }] };
  expect(failedTurnBackup(meta)).toEqual(backup);
  const longer = { ...meta.artifacts[0], rev: "b".repeat(64) };
  expect(failedTurnBackup({ ...meta, artifacts: [longer] })?.rev).toEqual(longer.rev);
  expect(collectRecoveryRefs([{ metadata: meta }])).toEqual([backup.rev]);
  expect(failedTurnBackup({ ...meta, source: "user" })).toBeNull();
  expect(failedTurnBackup({ ...meta, outcome: "succeeded" })).toBeNull();
  expect(failedTurnBackup({ ...meta, artifacts: [{ ...meta.artifacts[0], rev: "main" }] })).toBeNull();
});

it("reviews paths then saves just the listed revision on confirmation and refreshes", async () => {
  await mount();
  expect(find("review")?.textContent).toContain("2 unsaved files");
  await press("review");
  expect(find("save")?.textContent).toContain("lamp.blend");
  expect(find("save")?.textContent).toContain("deletions");
  expect(find("save-confirm")?.textContent).toContain("Save all changes");
  expect(find("save")?.textContent).toContain("lamp.glb");
  await press("save-cancel");
  expect(mocks.restoreRecovery).not.toHaveBeenCalled();
  await press("review");
  mocks.restoreRecovery.mockResolvedValue({ ok: true, originId: "gateway", committed: true, rev: "b".repeat(40), notRestored: [] });
  mocks.fetchRecovery.mockResolvedValue({ status: "ok", entries: [] });
  await press("save-confirm");
  expect(mocks.restoreRecovery.mock.calls).toEqual([[{
    projectId: "space", originId: "gateway", ref: entry.ref, rev: backup.rev,
  }]]);
  expect(container.textContent).toContain("Restored as a new version.");
  expect(find("review")).toBeNull();
});

it("drops a stale confirmation when the slot moves", async () => {
  await mount();
  await press("review");
  mocks.fetchRecovery.mockResolvedValue({ status: "ok", entries: [{...entry, rev: "b".repeat(40) }] });
  await act(async () => { await refreshUnsavedWork({ projectId: "space", originId: "gateway", force: true }); });
  expect(find("save-confirm")).toBeNull();
  expect(mocks.restoreRecovery).not.toHaveBeenCalled();
});

it.each([{ origin: "another" }, { rev: "b".repeat(40) }, { rollingSave: false }, { restoredRev: "b".repeat(40) }])(
  "hides another workspace copy %o", async (change) => {
    mocks.fetchRecovery.mockResolvedValue({ status: "ok", entries: [{ ...entry, ...change }] });
    await mount();
    expect(find("review")).toBeNull();
  },
);

it("does not fetch for a different space or a reader", async () => {
  await mount({ projectId: "other" });
  mocks.canWrite = false;
  await mount();
  expect(mocks.fetchRecovery).not.toHaveBeenCalled();
  expect(find("review")).toBeNull();
});

it("warns about a truncated list and never retries a refused restore on another revision", async () => {
  const paths = Array.from({ length: 200 }, (_, i) => `file-${i}`);
  mocks.fetchRecovery.mockResolvedValue({ status: "ok", entries: [{ ...entry, paths }] });
  await mount();
  await press("review");
  expect(find("save")?.textContent).toContain("first 200");
  mocks.restoreRecovery.mockResolvedValue({ ok: false, error: { code: "recovery_ref_moved" } });
  mocks.fetchRecovery.mockResolvedValue({ status: "ok", entries: [{ ...entry, rev: "b".repeat(40) }] });
  await press("save-confirm");
  expect(container.textContent).toContain("Nothing was restored");
  expect(mocks.restoreRecovery).toHaveBeenCalledTimes(1);
  expect(find("review")).toBeNull();
});
