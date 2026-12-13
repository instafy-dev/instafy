import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { capabilities, NO_AR, previewModel, scan, measure } from "../nativeAR";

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
