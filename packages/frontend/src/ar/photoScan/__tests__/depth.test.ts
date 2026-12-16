import { beforeEach, describe, expect, it, vi } from "vitest";
import { scan } from "../../nativeAR";
import { buildModel } from "../build";
import { captureObject, objectScanError } from "../depth";

vi.mock("../../nativeAR", () => ({ scan: vi.fn() }));
vi.mock("../build", () => ({ buildModel: vi.fn() }));

describe("editable depth capture", () => {
  const file = { format: "glb" as const, bytes: Uint8Array.of(1, 2, 3) };
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(scan).mockResolvedValue(file);
  });

  it("describes known capture failures without displaying file URLs or raw platform errors", () => {
    expect(objectScanError({ code: "CAMERA_DENIED" })).toContain("Settings");
    expect(objectScanError({ code: "MODEL_TOO_LARGE" })).toContain("12 MiB");
    expect(objectScanError({ code: "INCOMPLETE_OBJECT" })).toContain("every side");
    expect(objectScanError(new Error("file:///private/model.usdz"))).not.toContain("private");
  });

  it("keeps the original editable GLB if surface grouping fails", async () => {
    vi.mocked(buildModel).mockRejectedValueOnce(new Error("worker unavailable"));
    const { signal } = new AbortController();
    await expect(captureObject(signal)).resolves.toEqual(file);
    expect(scan).toHaveBeenCalledExactlyOnceWith("editableObject");
    expect(buildModel).toHaveBeenCalledExactlyOnceWith({ capture: file.bytes }, signal);
  });

  it("never groups the original USDZ or a cancelled capture", async () => {
    const original = { ...file, format: "usdz" as const };
    vi.mocked(scan).mockResolvedValueOnce(original).mockResolvedValueOnce(null);
    const { signal } = new AbortController();
    await expect(captureObject(signal)).resolves.toBe(original);
    await expect(captureObject(signal)).resolves.toBeNull();
    expect(buildModel).not.toHaveBeenCalled();
  });

  it("skips grouping if the scanner closes while native capture is pending", async () => {
    const controller = new AbortController();
    const result = captureObject(controller.signal);
    controller.abort();
    await expect(result).resolves.toBeNull();
    expect(buildModel).not.toHaveBeenCalled();
  });

  it("does not promote a fallback file when closing cancels grouping", async () => {
    const controller = new AbortController();
    vi.mocked(buildModel).mockImplementationOnce(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(captureObject(controller.signal)).resolves.toBeNull();
  });
});
