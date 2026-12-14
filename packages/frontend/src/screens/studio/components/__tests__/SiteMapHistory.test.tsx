// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteMapHistory } from "../SiteMapHistory";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  project: { activeProjectId: "space", canWriteProject: true, projectCapabilitiesResolved: true },
  availability: { issue: null as { kind: string } | null, recoveryVersion: 0 },
  versioning: { projectId: "space", originId: "origin", historyReady: true, mode: "stateless" },
  origin: { endpoint: "https://origin.test", presence: { status: "online" } },
}));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { files: { listAt: mocks.list } } } }));
vi.mock("../../../../projects/useProject", () => ({ useProject: () => mocks.project }));
vi.mock("../../../../runtime/useRuntime", () => ({ useRuntime: () => ({ desktopOrigin: mocks.origin }) }));
vi.mock("../../../../workspace/useActiveWorkspaceVersioning", () => ({ useActiveWorkspaceVersioning: () => mocks.versioning }));
vi.mock("../../../../workspace/WorkspaceAvailabilityProvider", () => ({ useWorkspaceAvailability: () => mocks.availability }));
vi.mock("../MapHistory", () => ({
  MapHistory: ({ path, readOnly, compact }: { path: string; readOnly: boolean; compact: boolean }) =>
    <button data-path={path} data-compact={compact} data-readonly={readOnly}>Version history</button>,
}));

const config = "sites/walk/map.config.json";
const listing = { ok: true, originId: "origin", entries: [{ path: config, kind: "file" }] };

describe("Site map history", () => {
  let root: Root;
  let container: HTMLDivElement;
  const history = () => container.querySelector("button");
  const render = async (folder = "sites/walk") => {
    await act(async () => root.render(<SiteMapHistory projectId="space" pageFolder={folder} />));
  };
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.list.mockReset().mockResolvedValue(listing);
    mocks.availability.issue = null;
    mocks.availability.recoveryVersion = 0;
    mocks.versioning.historyReady = true;
    mocks.versioning.originId = "origin";
    mocks.project.canWriteProject = true;
    mocks.project.activeProjectId = "space";
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("rechecks the map on workspace recovery if the initial read failed", async () => {
    mocks.list.mockRejectedValueOnce(new Error("offline"));
    await render();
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
    await render();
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
