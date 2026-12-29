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

  it("keeps each source with its own local times and references after sorting", () => {
    const first = "d17f243f-69cf-41fd-9e1d-501085a8eab9";
    const second = "363feaab-491e-4af3-baf7-78f5ed9b3452";
    // Both names are IANA zones. ICU releases differ on the primary spelling.
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kathmandu" }).resolvedOptions().timeZone;
    expect(["Asia/Kathmandu", "Asia/Katmandu"]).toContain(zone);
    const result = compare({ asOf, timezone: "asia/kathmandu", windows: [
      { ...absolute, conversationId: second },
      { key: "B", start: asOf, minutes: 25, workMinutes: 20, conversationId: first },
    ] });
    expect(result.status, result.stderr).toBe(0);
    const { feasible } = JSON.parse(result.stdout);
    expect(feasible).toMatchObject([
      {
        key: "B", conversationId: first, citation: `[[conversation:${first}]]`,
        startBy: "2028-03-01T03:50:00.000+05:45", cutoff: "2028-03-01T04:10:00.000+05:45",
        timeReference: `[[time:${asOf}|25|${zone}|window=20]]`,
      },
      { key: "A", conversationId: second, citation: `[[conversation:${second}]]` },
    ]);
    expect(feasible[1].cutoff).toBe("2028-03-01T04:00:00.000+05:45");
    expect(feasible[1].timeReference).toBe(`[[time:${absolute.start}|0|${zone}]]`);
    expect(JSON.stringify(feasible).match(/\[\[time:/g)).toHaveLength(2);
  });

  it("adds a labeled window for an absolute cutoff only when work takes time", () => {
    const result = compare({ asOf, timezone: "UTC", windows: [
      { ...absolute, workMinutes: 0 },
      { ...absolute, key: "B", workMinutes: 16 },
    ] });
    expect(result.status, result.stderr).toBe(0);
    const { feasible, atRisk } = JSON.parse(result.stdout);
    expect(feasible[0].timeReference).toBe(`[[time:${absolute.start}|0|UTC]]`);
    expect(atRisk[0].timeReference).toBe(`[[time:${absolute.start}|0|UTC|window=16]]`);
  });

  it("uses the requested clock even for a named zone without a slash", () => {
    const result = compare({ asOf, timezone: "Japan", windows: [absolute] });
    expect(result.status, result.stderr).toBe(0);
    const [row] = JSON.parse(result.stdout).feasible;
    expect(row.cutoff).toBe("2028-03-01T07:15:00.000+09:00");
    expect(Date.parse(row.cutoff)).toBe(Date.parse(absolute.start));
    expect(row.timeReference).toMatch(/\|(?:Japan|Asia\/Tokyo)\]\]$/);
  });

  it("distinguishes the two occurrences of a repeated local time", () => {
    const result = compare({ asOf, timezone: "America/New_York", windows: [
      { key: "fold", start: "2028-11-05T05:30:12.123Z", minutes: 60, workMinutes: 60 },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).feasible[0]).toMatchObject({
      startBy: "2028-11-05T01:30:12.123-04:00",
      cutoff: "2028-11-05T01:30:12.123-05:00",
      timeReference: "[[time:2028-11-05T05:30:12.123Z|60|America/New_York|window=60]]",
    });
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

  const a = { key: "a", action: "Run A", start: asOf, minutes: 14, workMinutes: 12 };
  const b = { key: "b", action: "Run B", start: asOf, minutes: 8, workMinutes: 4 };

  it.each([
    ["keeps the tighter start when either order fits", a, { ...b, minutes: 14, workMinutes: 2 },
      { first: a.action, bothFit: true, overlapRequired: false }],
    ["reverses the order when only the shorter action fits first", a, { ...b, workMinutes: 2 },
      { first: b.action, bothFit: true, overlapRequired: false }],
    ["requires overlap during unattended work", { ...a, handsOnMinutes: 4 }, b,
      { first: a.action, bothFit: true, overlapRequired: true }],
    ["reports a conflict when both actions need full attention", a, b,
      { first: null, bothFit: false }],
    ["requires an immediate action strictly before its cutoff", a, { ...b, minutes: 12, workMinutes: 0 },
      { first: b.action, bothFit: true, overlapRequired: false }],
  ])("%s", (_, first, second, plan) => {
    const result = compare({ asOf, windows: [second, first] });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.plan).toEqual(plan);
    expect(output.feasible).toMatchObject([{ action: a.action }, { action: b.action }]);
  });

  it("keeps the source and cutoff with an unknown duration without assuming two actions fit", () => {
    const conversationId = "d17f243f-69cf-41fd-9e1d-501085a8eab9";
    const result = compare({ asOf, timezone: "UTC", windows: [
      { ...b, conversationId, workMinutes: null }, a,
    ] });
    expect(result.status, result.stderr).toBe(0);
    const { plan, feasible } = JSON.parse(result.stdout);
    expect(plan).toEqual({ first: a.action });
    expect(feasible[1]).toMatchObject({ action: b.action, conversationId, timeReference: `[[time:${asOf}|8|UTC]]` });
  });

  it("keeps named actions in the missed groups without selecting one", () => {
    const result = compare({ asOf, windows: [{ ...a, minutes: 0 }, { ...b, minutes: 3 }] });
    expect(result.status, result.stderr).toBe(0);
    const { plan, elapsed, atRisk } = JSON.parse(result.stdout);
    expect(plan).toEqual({ first: null });
    expect(elapsed[0].action).toBe(a.action);
    expect(atRisk[0].action).toBe(b.action);
  });

  it("reports only the tightest start when more than two actions are feasible", () => {
    const c = { key: "c", action: "Run C", start: asOf, minutes: 5, workMinutes: 5 };
    const result = compare({ asOf, windows: [a, b, c] });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).plan).toEqual({ first: c.action });
  });

  it.each([
    ["missing explicit work", { asOf, windows: [{ ...absolute, action: "Run A" }] }],
    ["duplicate action", { asOf, windows: [a, { ...b, action: a.action }] }],
    ["mixed named and unnamed actions", { asOf, windows: [{ ...absolute, workMinutes: 1 }, b] }],
    ["line separator in action", { asOf, windows: [{ ...a, action: "A\u2028B" }] }],
    ["direction override in action", { asOf, windows: [{ ...a, action: "A\u202eB" }] }],
    ["blank action", { asOf, windows: [{ ...a, action: "  " }] }],
    ["non-string action", { asOf, windows: [{ ...a, action: 1 }] }],
    ["oversize action", { asOf, windows: [{ ...a, action: "x".repeat(161) }] }],
    ["hands-on time with unknown work", { asOf, windows: [{ ...a, workMinutes: null, handsOnMinutes: 0 }] }],
    ["negative hands-on time", { asOf, windows: [{ ...a, handsOnMinutes: -1 }] }],
    ["fractional hands-on time", { asOf, windows: [{ ...a, handsOnMinutes: 1.5 }] }],
    ["hands-on time exceeding work", { asOf, windows: [{ ...a, handsOnMinutes: 13 }] }],
    ["missing windows", { asOf }],
    ["too many windows", { asOf, windows: Array.from({ length: 257 }, (_, i) => ({ ...absolute, key: String(i) })) }],
    ["no offset", { asOf: "2028-02-29T20:00:00", windows: [absolute] }],
    ["impossible date", { asOf, windows: [{ ...absolute, start: "2027-02-29T20:00:00Z" }] }],
    ["bad offset", { asOf, windows: [{ ...absolute, start: "2028-02-29T20:00:00+03:60" }] }],
    ["duplicate key", { asOf, windows: [absolute, absolute] }],
    ["unknown zone", { asOf, timezone: "Unknown/Zone", windows: [] }],
    ["raw offset", { asOf, timezone: "+04:00", windows: [absolute] }],
    ["null zone", { asOf, timezone: null, windows: [absolute] }],
    ["incomplete chat ID", { asOf, windows: [absolute, { ...absolute, key: "B", conversationId: "123..." }] }],
    ["null chat ID", { asOf, windows: [{ ...absolute, conversationId: null }] }],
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

  it("prints just the cutoff for instant or unknown actions without a zone", () => {
    const result = compare({ asOf, windows: [{ ...a, workMinutes: null }, { ...b, workMinutes: 0 }] }, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Run A  cutoff");
    expect(result.stdout).toContain("Run B  cutoff");
    expect(result.stdout).not.toContain("start by");
  });

  it("prints readable times without --json", () => {
    const result = compare({ asOf, windows: [absolute] }, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("start by 2028-02-29T22:15:00.000Z");
  });
});
