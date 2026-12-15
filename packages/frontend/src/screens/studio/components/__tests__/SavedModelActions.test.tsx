// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedModelActionProps } from "../../../../features/frontendFeatureModule";
import { registerModelActions } from "../../../../features/modelActionRegistry";
import { SavedModelActions } from "../SavedModelActions";
import { readModelVersion, verifiedModelRevision } from "../modelVersionHistory";

vi.mock("../modelVersionHistory", () => ({ readModelVersion: vi.fn(), verifiedModelRevision: vi.fn() }));

const scope = { projectId: "space", originId: "origin", path: "scans/stone.glb" };
const editor = { blobOid: "live", busy: false, dirty: false };
const bytes = new Uint8Array([5, 6, 7]);

describe("saved-model viewer actions", () => {
  let root: Root;
  let input: SavedModelActionProps;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.resetAllMocks();
    root = createRoot(document.createElement("div"));
    registerModelActions([{ id: "fixture", Action(props) { input = props; return null; } }]);
    vi.mocked(verifiedModelRevision).mockResolvedValue("latest");
    vi.mocked(readModelVersion).mockResolvedValue({ bytes, blobOid: "live", rev: "latest" });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    registerModelActions([]);
    vi.unstubAllGlobals();
  });

  it("uses only the rendered file and a fresh authorized read", async () => {
    const { signal } = new AbortController();
    await act(async () => root.render(<SavedModelActions {...scope} editor={editor} unavailable={false} changed={false} />));
    expect(Object.keys(input).sort()).toEqual(["blobOid", "blockedReason", "history", "originId", "path", "projectId", "readSaved", "verifySaved"]);
    expect(readModelVersion).not.toHaveBeenCalled();
    await expect(input.readSaved(signal)).resolves.toEqual({ bytes, revision: "latest" });
    expect(verifiedModelRevision).toHaveBeenCalledWith(scope, "live", signal);
    expect(readModelVersion).toHaveBeenCalledWith(scope, "latest", signal);
    vi.mocked(readModelVersion).mockResolvedValueOnce({ bytes, blobOid: "other", rev: "latest" });
    await expect(input.readSaved(signal)).rejects.toThrow();
    await expect(input.readSaved(AbortSignal.abort())).rejects.toThrow();
    expect(readModelVersion).toHaveBeenCalledTimes(2);
  });

  it("pins the selected history version and keeps checking the live editor", async () => {
    const selected = { rev: "original", blobOid: "first" };
    const { signal } = new AbortController();
    await act(async () => root.render(
      <SavedModelActions {...scope} editor={editor} selected={selected} unavailable={false} changed={false} />,
    ));
    vi.mocked(readModelVersion).mockResolvedValueOnce({ ...selected, bytes });
    expect(input.blobOid).toBe("first");
    await expect(input.readSaved(signal)).resolves.toEqual({ bytes, revision: "original" });
    expect(readModelVersion).toHaveBeenCalledWith(scope, "original", signal);
    expect(verifiedModelRevision).toHaveBeenCalledWith(scope, "live", signal);
    vi.mocked(verifiedModelRevision).mockRejectedValueOnce(new Error("live file changed"));
    await expect(input.readSaved(signal)).rejects.toThrow();
    expect(readModelVersion).toHaveBeenCalledTimes(1);
  });

  it("checks the live model before reading a specific revision of the same path", async () => {
    const { signal } = new AbortController();
    const rev = "a".repeat(40);
    await act(async () => root.render(<SavedModelActions {...scope} editor={editor} unavailable={false} changed={false} />));
    expect(input.history?.liveBlobOid).toBe("live");
    await expect(input.history!.read("main", signal)).rejects.toThrow();
    expect(verifiedModelRevision).not.toHaveBeenCalled();
    vi.mocked(readModelVersion).mockResolvedValueOnce({ rev, bytes, blobOid: "earlier" });
    await expect(input.history!.read(rev, signal)).resolves.toEqual({ revision: rev, bytes });
    expect(verifiedModelRevision).toHaveBeenCalledWith(scope, "live", signal);
    expect(readModelVersion).toHaveBeenCalledWith(scope, rev, signal);
    await expect(input.history!.read(rev, signal)).rejects.toThrow();
    await act(async () => root.render(<SavedModelActions {...scope} editor={editor}
      selected={{ rev, blobOid: "earlier" }} unavailable={false} changed={false} />));
    await expect(input.history!.read("b".repeat(40), signal)).rejects.toThrow();
    expect(readModelVersion).toHaveBeenCalledTimes(2);
  });

  it.each(["dirty", "busy", "changed", "unavailable"])("prevents reads while %s", async reason => {
    const model = { ...editor, [reason]: true };
    await act(async () => root.render(
      <SavedModelActions {...scope} editor={model} unavailable={reason === "unavailable"} changed={reason === "changed"} />,
    ));
    expect(input.blockedReason).toBeTruthy();
    await expect(input.readSaved(new AbortController().signal)).rejects.toThrow();
    await expect(input.history!.read("a".repeat(40), new AbortController().signal)).rejects.toThrow();
    expect(verifiedModelRevision).not.toHaveBeenCalled();
    expect(readModelVersion).not.toHaveBeenCalled();
  });
});
