import { describe, expect, it } from "vitest";
import { centered, manualPose, viewerPose } from "../viewerPose";

const neutral = { frameWidth: 640, frameHeight: 480, x: 290, y: 200, width: 60 };

describe("one viewer in display millimeters", () => {
  it("uses the chosen screen center, including a camera mounted above the eyes", () => {
    expect(viewerPose(neutral, neutral, 600)).toEqual(centered(600));
    // The marker is 30 mm right and 40 mm above the camera's optical axis.
    // Halving the distance doubles both offsets in camera pixels.
    expect(viewerPose(neutral, { ...neutral, width: 120, x: 260, y: 160 }, 600)).toEqual(centered(300));
  });

  it("unmirrors the raw horizontal position and converts image-down to screen-up", () => {
    expect(viewerPose(neutral, { ...neutral, x: 170, y: 220 }, 600)).toEqual({ x: 120, y: -20, z: 600 });
    expect(viewerPose(neutral, { ...neutral, width: 30, x: 360, y: 200 }, 600)).toEqual({ x: -110, y: 40, z: 1200 });
  });

  it("rejects invalid samples and poses outside the calibrated range", () => {
    for (const change of [{ width: 0 }, { width: 121 }, { width: 20 }, { frameHeight: 240 }, { x: NaN }, { y: 460 }]) {
      expect(viewerPose(neutral, { ...neutral, ...change }, 600)).toBeNull();
    }
    expect(viewerPose({ ...neutral, x: 60 }, { ...neutral, x: 600 }, 600)).toBeNull();
    expect(viewerPose(neutral, neutral, 1500)).toBeNull();
  });

  it("constrains manual dragging to the same viewing cone", () => {
    expect(manualPose(-900, 600, 600)).toEqual({ x: -360, y: 240, z: 600 });
    expect(manualPose(900, -600, 600)).toEqual({ x: 360, y: -240, z: 600 });
  });
});
