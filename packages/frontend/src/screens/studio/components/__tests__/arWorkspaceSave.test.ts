import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveARCopy } from "../arWorkspaceSave";

const mocks = vi.hoisted(() => ({ changes: vi.fn(), applyChanges: vi.fn() }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { save: { changes: mocks.changes }, origin: { applyChanges: mocks.applyChanges } } },
}));
const target = { projectId: "space", runtimeId: "active", directory: "models" };
const bytes = Uint8Array.of(0, 1, 255);
beforeEach(() => vi.resetAllMocks());

describe("AR space files", () => {
  it("adds a binary file through the pinned origin and requires a successful publish", async () => {
    mocks.changes.mockImplementationOnce(({ files }) => ({ ok: true, saved: [files[0].path] }))
      .mockResolvedValueOnce({ ok: true, saved: [] });
    const versioning = { originId: "pinned", mode: "desktop" } as const;
    const path = await saveARCopy({ ...target, versioning }, "glb", bytes);
    expect(path).toMatch(/^models\/ar-[a-f0-9-]+\.glb$/);
    expect(mocks.changes).toHaveBeenCalledWith({
      projectId: target.projectId, originId: "pinned", expected: { [path]: null },
      files: [{ path, bytes, encoding: "binary" }],
    });
    await expect(saveARCopy({ ...target, versioning }, "glb", bytes)).rejects.toThrow();
    expect(mocks.applyChanges).not.toHaveBeenCalled();
  });

  it("uses a separate draft in the selected legacy runtime without publishing", async () => {
    mocks.applyChanges.mockResolvedValue({ ok: true });
    const versioning = { originId: null, mode: "legacy" } as const;
    const path = await saveARCopy({ ...target, versioning }, "usdz", bytes);
    expect(mocks.applyChanges).toHaveBeenCalledWith({
      projectId: target.projectId, runtimeId: "active", preferRuntime: "active", expected: { [path]: null },
      files: [{ path, bytes, encoding: "binary" }],
    });
    await expect(saveARCopy({ ...target, versioning, directory: "../other" }, "json", bytes)).rejects.toThrow();
    expect(mocks.applyChanges).toHaveBeenCalledTimes(1);
    expect(mocks.changes).not.toHaveBeenCalled();
  });
});
