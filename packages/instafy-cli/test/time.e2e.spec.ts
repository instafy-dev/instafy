import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../bin/instafy.js", import.meta.url));
const asOf = "2028-03-01T00:00:00+02:00";
const absolute = { key: "A", start: "2028-02-29T22:15:00Z", minutes: 0 };

function compare(data: unknown, json = true) {
  return spawnSync(process.execPath, [cli, "time", "compare", ...(json ? ["--json"] : [])], {
    input: typeof data === "string" ? data : JSON.stringify(data),
    encoding: "utf8", env: { TZ: "Pacific/Auckland" },
  });
}

describe("instafy time compare", () => {
  it("uses the supplied instant across offsets and sorts by latest start, then key", () => {
    const result = compare({ asOf, windows: [
      { key: "B", start: "2028-02-29T16:50:00-05:00", minutes: 30, workMinutes: 5 },
      absolute,
      { key: "C", start: asOf, minutes: 25, workMinutes: 20 },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ asOf, feasible: [
      { key: "C", cutoff: "2028-02-29T22:25:00.000Z", startBy: "2028-02-29T22:05:00.000Z", slackMs: 300000, remainingMs: 1500000 },
      { key: "A", cutoff: "2028-02-29T22:15:00.000Z", startBy: "2028-02-29T22:15:00.000Z", slackMs: 900000, remainingMs: 900000 },
      { key: "B", cutoff: "2028-02-29T22:20:00.000Z", startBy: "2028-02-29T22:15:00.000Z", slackMs: 900000, remainingMs: 1200000 },
    ], atRisk: [], elapsed: [] });
  });

  it("returns empty groups when no candidate has a deadline", () => {
    const result = compare({ asOf, windows: [] });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ asOf, feasible: [], atRisk: [], elapsed: [] });
  });

  it("distinguishes starting now, a missed start and a closed window", () => {
    const result = compare({ asOf, windows: [
      { key: "now", start: asOf, minutes: 8, workMinutes: 8 },
      { key: "late", start: asOf, minutes: 8, workMinutes: 9 },
      { key: "closed", start: asOf, minutes: 0 },
      { key: "past", start: "2028-02-29T21:59:59.500Z", minutes: 0 },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      feasible: [{ key: "now", slackMs: 0 }],
      atRisk: [{ key: "late", slackMs: -60000, remainingMs: 480000 }],
      elapsed: [{ key: "past", remainingMs: -500 }, { key: "closed", remainingMs: 0 }],
    });
  });

  it.each([
    ["missing windows", { asOf }],
    ["too many windows", { asOf, windows: Array.from({ length: 257 }, (_, i) => ({ ...absolute, key: String(i) })) }],
    ["no offset", { asOf: "2028-02-29T20:00:00", windows: [absolute] }],
    ["impossible date", { asOf, windows: [{ ...absolute, start: "2027-02-29T20:00:00Z" }] }],
    ["bad offset", { asOf, windows: [{ ...absolute, start: "2028-02-29T20:00:00+03:60" }] }],
    ["duplicate key", { asOf, windows: [absolute, absolute] }],
    ["missing minutes", { asOf, windows: [{ key: "A", start: asOf }] }],
    ["negative work", { asOf, windows: [{ ...absolute, workMinutes: -1 }] }],
    ["fractional duration", { asOf, windows: [{ ...absolute, minutes: 1.5 }] }],
    ["overflow", { asOf, windows: [{ ...absolute, minutes: 2 ** 32 }] }],
    ["misspelled work duration", { asOf, windows: [{ ...absolute, workMins: 3 }] }],
    ["oversize input", " ".repeat(65536) + JSON.stringify({ asOf, windows: [absolute] })],
    ["out-of-range cutoff", { asOf, windows: [{ key: "Z", start: "9999-12-31T23:59:00Z", minutes: 1 }] }],
    ["out-of-range latest start", { asOf, windows: [{ key: "Z", start: "0001-01-01T00:00:00Z", minutes: 0, workMinutes: 1 }] }],
    ["malformed JSON", "{"],
  ])("rejects %s without partial output", (_, data) => {
    const result = compare(data);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/Error:/);
  });

  it("prints readable times without --json", () => {
    const result = compare({ asOf, windows: [absolute] }, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("start by 2028-02-29T22:15:00.000Z");
  });
});
