import { describe, expect, it, vi } from "vitest";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import { resolveHostedMachineToStart, resolveStartRuntimeParams } from "../startRuntimeDecisions";

// The size chosen for each space in the runtime menu.
const sizes = vi.hoisted(() => new Map<string, string>());
vi.mock("../../runtimeSizePreference", () => ({
  getRuntimeSizePreference: (projectId: string) => sizes.get(projectId) ?? "standard",
}));

const REQUESTED_AT = "2026-10-05T12:00:00.000Z";
const MINUTE = 60_000;

function entry(overrides: Partial<ControllerRuntimeStatusEntry> = {}): ControllerRuntimeStatusEntry {
  return {
    runtimeId: "runtime-1",
    status: "requested",
    provider: "instafy-cloud",
    idleTtlSeconds: 600,
    createdAt: "2026-10-01T00:00:00.000Z",
    lastSeenAt: null,
    launchRequestedAt: REQUESTED_AT,
    isLocal: false,
    isPreferred: true,
    health: "offline",
    displayName: "Hosted Runtime",
    origin: { mode: "hosted", protocols: ["http"], metadata: { sizeId: "small" } },
    ...overrides,
  };
}

describe("resolveStartRuntimeParams", () => {
  it("asks for a stalled launch to be replaced, and starts everything else as before", () => {
    const sixMinutesIn = Date.parse(REQUESTED_AT) + 6 * MINUTE;
    const base = {
      projectId: "project-1",
      runtimeId: "runtime-1",
      displayName: "Hosted Runtime",
      originMode: "hosted",
      originProtocols: ["http"],
      originMetadata: { sizeId: "small" },
      metadata: { sizeId: "standard" },
    };

    expect(resolveStartRuntimeParams("project-1", entry(), sixMinutesIn)).toEqual({
      ...base,
      replaceStalledLaunch: true,
    });

    // Under the bound, already seen, stopped, or from a controller that does
    // not say when the launch began: the request is unchanged.
    for (const [overrides, nowMs] of [
      [{}, Date.parse(REQUESTED_AT) + 2 * MINUTE],
      [{ lastSeenAt: REQUESTED_AT }, sixMinutesIn],
      [{ status: "stopped" }, sixMinutesIn],
      [{ launchRequestedAt: undefined }, sixMinutesIn],
    ] as const) {
      const params = resolveStartRuntimeParams("project-1", entry(overrides), nowMs);
      expect(params).toEqual(base);
      expect(params).not.toHaveProperty("replaceStalledLaunch");
    }
  });

  it("starts the machine at the size chosen for the space", () => {
    sizes.set("boosted", "boost");
    const stopped = entry({ status: "stopped" });
    expect(resolveStartRuntimeParams("boosted", stopped, Date.parse(REQUESTED_AT)).metadata).toEqual({
      sizeId: "boost",
    });
    expect(resolveStartRuntimeParams("project-1", stopped, Date.parse(REQUESTED_AT)).metadata).toEqual({
      sizeId: "standard",
    });
  });
});

describe("resolveHostedMachineToStart", () => {
  const sixMinutesIn = Date.parse(REQUESTED_AT) + 6 * MINUTE;
  const named = (
    entries: ControllerRuntimeStatusEntry[],
    options: Partial<Parameters<typeof resolveHostedMachineToStart>[1]> = {},
  ) =>
    resolveHostedMachineToStart(
      entries,
      { replaceStalledLaunch: false, insteadOf: null, ...options },
      sixMinutesIn,
    )?.runtimeId ?? null;
  const other = entry({ runtimeId: "other", status: "stopped", isPreferred: false });
  const picked = entry({ runtimeId: "picked", status: "stopped" });

  it("names the machine picked for the space, and none without a pick", () => {
    expect(named([other, picked])).toBe("picked");
    expect(named([other])).toBeNull();
    // Nothing starts a computer but itself.
    expect(named([other, entry({ runtimeId: "computer", provider: "self-hosted" })])).toBeNull();
  });

  it("names the machine whose start hangs on a person's retry", () => {
    const hanging = entry({ runtimeId: "hanging", isPreferred: false });
    const pickedHangs = entry({ runtimeId: "picked" });
    expect(named([hanging, picked], { replaceStalledLaunch: true })).toBe("hanging");
    expect(named([hanging, pickedHangs], { replaceStalledLaunch: true })).toBe("picked");
    expect(named([other, picked], { replaceStalledLaunch: true })).toBe("picked");
    expect(named([hanging, picked])).toBe("picked");
  });

  it("does not name the machine whose start just failed", () => {
    expect(named([other, picked], { insteadOf: "picked" })).toBeNull();
    expect(named([other, picked], { insteadOf: "other" })).toBe("picked");
  });
});
