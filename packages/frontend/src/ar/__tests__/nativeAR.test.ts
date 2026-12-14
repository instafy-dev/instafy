import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: vi.fn(), available: vi.fn(), getStatus: vi.fn(), preview: vi.fn(),
  scanRoom: vi.fn(), scanObject: vi.fn(), measure: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => mocks.platform() !== "web",
    isPluginAvailable: mocks.available,
    getPlatform: mocks.platform,
  },
  registerPlugin: () => mocks,
}));
import { capabilities, NO_AR, previewModel, scan, measure, objectScanError } from "../nativeAR";

import { previewWorkspaceModel } from "../modelPreview";
import { triangle } from "./triangle";

afterEach(() => { vi.unstubAllGlobals(); });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.platform.mockReturnValue("ios");
  mocks.available.mockReturnValue(true);
});

describe("native AR bridge", () => {
  it("handles web, missing plugins and unavailable AR without opening a camera", async () => {
    mocks.platform.mockReturnValueOnce("web");
    expect(await capabilities()).toEqual(NO_AR);
    mocks.available.mockReturnValueOnce(false);
    expect(await capabilities()).toEqual(NO_AR);
    expect(mocks.getStatus).not.toHaveBeenCalled();
    mocks.getStatus.mockRejectedValue(new Error("not available"));
    expect(await capabilities()).toEqual(NO_AR);
    expect(mocks.scanObject).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("round trips native scan bytes and only sends a matching format", async () => {
    mocks.scanRoom.mockResolvedValue({ format: "usdz", dataBase64: "UEsDBA==" });
    const room = await scan("scanRoom");
    expect(room?.bytes).toEqual(Uint8Array.of(80, 75, 3, 4));
    await previewModel(room!);
    expect(mocks.preview).toHaveBeenCalledWith({ format: "usdz", dataBase64: "UEsDBA==" });
    mocks.platform.mockReturnValue("android");
    await expect(previewModel(room!)).rejects.toThrow();
    expect(mocks.preview).toHaveBeenCalledTimes(1);
  });

  it("requests GLB only for an explicitly editable object and accepts the original fallback", async () => {
    const bytes = triangle({ nodes: [{ mesh: 0, extras: { objectCapture: true } }] });
    const editable = { format: "glb", dataBase64: btoa(String.fromCharCode(...bytes)) };
    mocks.scanObject.mockResolvedValue(editable);
    expect(await scan("editableObject")).toEqual({ format: "glb", bytes });
    expect(mocks.scanObject).toHaveBeenCalledExactlyOnceWith({ format: "glb" });
    await expect(scan("scanObject")).rejects.toThrow();
    expect(mocks.scanObject).toHaveBeenLastCalledWith();
    mocks.scanRoom.mockResolvedValue(editable);
    await expect(scan("scanRoom")).rejects.toThrow();
    mocks.scanObject.mockResolvedValueOnce({ format: "usdz", dataBase64: "UEsDBA==" })
      .mockResolvedValueOnce({ cancelled: true })
      .mockResolvedValueOnce({ ...editable, dataBase64: "" });
    expect((await scan("editableObject"))?.format).toBe("usdz");
    expect(await scan("editableObject")).toBeNull();
    await expect(scan("editableObject")).rejects.toThrow();
  });

  it("describes known capture failures without displaying file URLs or raw platform errors", () => {
    expect(objectScanError({ code: "CAMERA_DENIED" })).toContain("Settings");
    expect(objectScanError({ code: "MODEL_TOO_LARGE" })).toContain("12 MiB");
    expect(objectScanError({ code: "INCOMPLETE_OBJECT" })).toContain("every side");
    expect(objectScanError(new Error("file:///private/model.usdz"))).not.toContain("private");
  });

  it("reports cancellation without creating an artifact and validates measurement units", async () => {
    mocks.scanObject.mockResolvedValue({ cancelled: true });
    expect(await scan("scanObject")).toBeNull();
    mocks.measure.mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ metres: 0.1 })
      .mockResolvedValueOnce({ metres: -1 });
    expect(await measure()).toBeNull();
    expect(await measure()).toBe(0.1);
    await expect(measure()).rejects.toThrow();
  });
});

describe("workspace model preview", () => {
  const url = "https://example.invalid/raw?secret=private";

  it("converts GLB locally for Quick Look and passes only bytes to each platform", async () => {
    const bytes = triangle();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
    const { signal } = new AbortController();
    await previewWorkspaceModel(url, "glb", signal);
    expect(mocks.preview).toHaveBeenCalledExactlyOnceWith({
      format: "usdz", dataBase64: expect.stringMatching(/^UEsDB/),
    });
    mocks.platform.mockReturnValue("android");
    await previewWorkspaceModel(url, "glb", signal);
    expect(mocks.preview).toHaveBeenLastCalledWith({
      format: "glb", dataBase64: btoa(String.fromCharCode(...bytes)),
    });
    expect(mocks.preview).toHaveBeenCalledTimes(2);
  });

  it("never launches a preview after the user leaves, even when the response arrives", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      return new Response(triangle());
    }));
    await previewWorkspaceModel(url, "glb", controller.signal);
    await previewWorkspaceModel(url, "glb", controller.signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("rejects malformed or externally linked files before any native call", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(triangle({ images: [{ uri: url }] }))));
    const { signal } = new AbortController();
    await expect(previewWorkspaceModel(url, "glb", signal)).rejects.toThrow();
    await expect(previewWorkspaceModel(url, "usdz", signal)).rejects.toThrow();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
