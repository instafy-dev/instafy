import { describe, expect, it } from "vitest";

import { advanceShakeDetector, INITIAL_SHAKE_DETECTOR_STATE } from "../useShakeToReport";

function triggers(magnitudes: number[], interval = 60, includesGravity = true) {
  let state = INITIAL_SHAKE_DETECTOR_STATE;
  const fired: number[] = [];
  for (const [index, magnitude] of magnitudes.entries()) {
    const sample = { magnitude, timestamp: index * interval, includesGravity };
    const result = advanceShakeDetector(state, sample);
    state = result.nextState;
    if (result.triggered) fired.push(index);
  }
  return fired;
}

describe("advanceShakeDetector", () => {
  it("does not mistake the rise and fall of a single impact for a shake", () => {
    expect(triggers([9.8, 28, 8], 130)).toEqual([]);
    expect(triggers([9.8, 35, 29, 34, 26, 33, 8])).toEqual([]);
    expect(triggers([9.8, 2, 9.8, 12, 8, 11, 12, 9.8])).toEqual([]);
  });

  it("requires separate, deliberate peaks within one gesture", () => {
    const gesture = [9.8, 28, 8, 26, 9, 29, 8];
    expect(triggers(gesture)).toEqual([5]);
    expect(triggers(gesture, 20)).toEqual([]);
    expect(triggers(gesture, 300)).toEqual([]);
    expect(triggers([9.8, 24, 19, 26, 18, 30, 8])).toEqual([]);
    expect(triggers([9.8, 30, 9.8, 29, 9.8])).toEqual([]);
    expect(triggers([9.8, 26, 9.8, Number.NaN, 30, 8, 28])).toEqual([]);
  });

  it("supports motion samples without gravity and ignores repeated shakes during cooldown", () => {
    const gesture = [0, 17, 1, 16, 0, 18, 1];
    expect(triggers([...gesture, ...gesture], 75, false)).toEqual([5]);
    expect(triggers([...gesture, ...Array<number>(110).fill(0), ...gesture], 75, false)).toEqual([5, 122]);
  });
});
