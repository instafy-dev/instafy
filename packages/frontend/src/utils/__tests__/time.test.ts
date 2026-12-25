import { describe, expect, it } from "vitest";
import { formatRelativeTimestamp } from "../time";

const NOW = Date.parse("2026-09-02T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("formatRelativeTimestamp", () => {
  it("formats compact relative times", () => {
    expect(formatRelativeTimestamp(NOW - 20 * 1000, NOW)).toBe("just now");
    expect(formatRelativeTimestamp(NOW - 12 * 60 * 1000, NOW)).toBe("12m");
    expect(formatRelativeTimestamp(NOW - 5 * HOUR, NOW)).toBe("5h");
    expect(formatRelativeTimestamp(NOW - 3 * DAY, NOW)).toBe("3d");
    expect(formatRelativeTimestamp(null, NOW)).toBeNull();
  });
});
