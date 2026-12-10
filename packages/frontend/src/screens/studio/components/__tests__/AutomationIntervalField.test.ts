import { describe, expect, it } from "vitest";
import { describeDailyPrompts, isWholeHours } from "../AutomationIntervalField";

describe("how often an automation repeats", () => {
  it("takes whole hours from one up", () => {
    expect([1, 2, 48].every(isWholeHours)).toBe(true);
    expect([0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY].some(isWholeHours)).toBe(false);
  });

  it("speaks of the daily prompts once the runs take half of them", () => {
    expect(describeDailyPrompts(1, 20)).toBe("That's 24 runs a day. Instafy AI includes 20 prompts a day, so some won't start.");
    expect(describeDailyPrompts(2, 20)).toBe("That's 12 runs a day. Instafy AI includes 20 prompts a day, and your chats use them too.");
    expect(describeDailyPrompts(3, 20)).toBeNull();
    expect(describeDailyPrompts(24, 20)).toBeNull();
    // Every run starts, and the person's own chats find nothing left.
    expect(describeDailyPrompts(1, 24)).toContain("and your chats use them too.");
  });

  it("says nothing without a daily amount or a whole interval", () => {
    expect(describeDailyPrompts(1, 0)).toBeNull();
    expect(describeDailyPrompts(0.5, 20)).toBeNull();
    expect(describeDailyPrompts(Number.NaN, 20)).toBeNull();
  });
});
