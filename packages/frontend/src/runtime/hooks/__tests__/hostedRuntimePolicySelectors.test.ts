import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import {
  resolveEffectiveRuntimeSelection,
  resolveLastReadyHostedRuntime,
  resolveRuntimeReady,
  resolveShouldPromptCloudFallback,
  sortRuntimeStatuses,
} from "../hostedRuntimePolicySelectors";

function createRuntimeEntry(
  overrides: Partial<ControllerRuntimeStatusEntry> = {},
): ControllerRuntimeStatusEntry {
  return {
    runtimeId: "runtime-1",
    status: "ready",
    provider: "instafy-cloud",
    idleTtlSeconds: 60,
    isLocal: false,
    isPreferred: false,
    health: "online",
    ...overrides,
  };
}

describe("hostedRuntimePolicySelectors", () => {
  it("sorts healthier runtimes first and prefers cloud runtimes when requested", () => {
    const sorted = sortRuntimeStatuses(
      [
        createRuntimeEntry({
          runtimeId: "local-idle",
          isLocal: true,
          provider: "desktop",
          health: "idle",
        }),
        createRuntimeEntry({
          runtimeId: "cloud-online",
          health: "online",
        }),
        createRuntimeEntry({
          runtimeId: "local-online",
          isLocal: true,
          provider: "desktop",
          health: "online",
        }),
      ],
      true,
    );

    expect(sorted.map((entry) => entry.runtimeId)).toEqual([
      "cloud-online",
      "local-online",
      "local-idle",
    ]);
  });

  it("resolves the effective runtime source and readiness consistently", () => {
    const nothingUp = { preferredRuntimeEntry: null, readyRuntimeEntries: [], hostedRuntimeRefused: false };
    const session = resolveEffectiveRuntimeSelection({
      ...nothingUp,
      sessionRuntimeId: "runtime-session",
      preferredRuntimeId: "runtime-pref",
      readyRuntimeEntries: [createRuntimeEntry({ runtimeId: "runtime-other" })],
    });
    const preference = resolveEffectiveRuntimeSelection({
      ...nothingUp,
      sessionRuntimeId: null,
      preferredRuntimeId: "runtime-pref",
    });
    const auto = resolveEffectiveRuntimeSelection({
      ...nothingUp,
      sessionRuntimeId: null,
      preferredRuntimeId: null,
    });

    expect(session).toEqual({
      effectiveRuntimeId: "runtime-session",
      effectiveRuntimeSource: "session",
    });
    expect(preference.effectiveRuntimeSource).toBe("preference");
    expect(auto.effectiveRuntimeSource).toBe("auto");

    expect(
      resolveRuntimeReady({
        waitingForPreferredRuntime: false,
        effectiveRuntimeSource: "session",
        sessionRuntimeEntry: createRuntimeEntry({ runtimeId: "runtime-session" }),
        preferredRuntimeEntry: null,
        readyRuntimeEntries: [],
      }),
    ).toBe(true);

    expect(
      resolveRuntimeReady({
        waitingForPreferredRuntime: true,
        effectiveRuntimeSource: "preference",
        sessionRuntimeEntry: null,
        preferredRuntimeEntry: createRuntimeEntry({ runtimeId: "runtime-pref" }),
        readyRuntimeEntries: [createRuntimeEntry({ runtimeId: "runtime-pref" })],
      }),
    ).toBe(false);
  });

  // The pick stays after a start that was refused and after a Stop, while the
  // controller leaves the space's messages to the machines that are up.
  describe("the machine the page goes by, with one picked", () => {
    const launchRequestedAt = "2026-12-11T10:00:00.000Z";
    const off = createRuntimeEntry({ runtimeId: "picked", status: "stopped", health: "offline" });
    const computer = createRuntimeEntry({
      runtimeId: "computer",
      provider: "self-hosted",
      isLocal: true,
      isPrivateSelfHosted: true,
    });
    const otherHosted = createRuntimeEntry({ runtimeId: "other" });
    const starting = { ...off, status: "requested", launchRequestedAt, lastSeenAt: null };
    const goesBy = (
      picked: ControllerRuntimeStatusEntry | null,
      ready: ControllerRuntimeStatusEntry[],
      hostedRuntimeRefused = false,
    ) => {
      const { effectiveRuntimeId, effectiveRuntimeSource } = resolveEffectiveRuntimeSelection({
        sessionRuntimeId: null,
        preferredRuntimeId: "picked",
        preferredRuntimeEntry: picked,
        readyRuntimeEntries: ready,
        hostedRuntimeRefused,
      });
      // Only the pick reads as the pick: a send names that one (resolveRuntimeTarget).
      expect(effectiveRuntimeSource).toBe(effectiveRuntimeId === "picked" ? "preference" : "auto");
      return effectiveRuntimeId;
    };

    it("is the person's computer once this page's request for the picked one was refused", () => {
      // A refused start leaves the machine stopped, or requested with no launch on record.
      for (const picked of [off, { ...off, status: "offline" }, { ...off, status: "requested" }]) {
        expect(goesBy(picked, [computer], true), picked.status).toBe("computer");
        // Nobody asked yet: it only sleeps, and the person's next message starts it.
        expect(goesBy(picked, [computer], false), picked.status).toBe("picked");
        // Nothing else is up, so the page waits for the picked one again.
        expect(goesBy(picked, [], true), picked.status).toBe("picked");
      }
    });

    it("is another hosted machine that is up without a request, as the page then asks for none", () => {
      expect(goesBy(off, [otherHosted])).toBe("other");
      expect(goesBy(off, [computer, otherHosted])).toBe("other");
      expect(goesBy(off, [computer, otherHosted], true)).toBe("other");
    });

    it("stays the picked one while that is up or starting", () => {
      const up = createRuntimeEntry({ runtimeId: "picked" });
      for (const picked of [up, starting]) {
        expect(goesBy(picked, [computer, otherHosted], true), picked.status).toBe("picked");
      }
      // A person's newer stop ends that start.
      const stopping = { ...starting, stopRequestedAt: "2026-12-11T10:01:00.000Z", stopReason: "user_stop" };
      expect(goesBy(stopping, [computer], true)).toBe("computer");
    });

    it("goes by what the controller says is up or starting, where the rest of the entry reads otherwise", () => {
      // A message is having it started.
      expect(goesBy({ ...off, isUpOrStarting: true }, [computer, otherHosted], true)).toBe("picked");
      // The start failed at its provider, or the machine is being released.
      expect(goesBy({ ...starting, isUpOrStarting: false }, [otherHosted])).toBe("other");
      // A computer whose lid is closed reads idle for a while.
      const asleep = { ...computer, health: "idle" as const, isUpOrStarting: false };
      expect(goesBy(off, [asleep], true)).toBe("picked");
      expect(goesBy({ ...asleep, runtimeId: "picked" }, [{ ...asleep, runtimeId: "picked" }, otherHosted])).toBe(
        "other",
      );
    });

    it("is any machine that is up for a picked computer, which no message starts, and for one the list lost", () => {
      const computerOff = { ...computer, runtimeId: "picked", status: "offline", health: "offline" as const };
      for (const picked of [computerOff, null]) {
        expect(goesBy(picked, [computer])).toBe("computer");
        expect(goesBy(picked, [computer, otherHosted])).toBe("other");
        expect(goesBy(picked, [])).toBe("picked");
      }
    });
  });

  it("prompts cloud fallback only for the unresolved no-runtime cases", () => {
    expect(
      resolveShouldPromptCloudFallback({
        preferredPromptDismissed: false,
        sessionRuntimeId: null,
        waitingForPreferredRuntime: false,
        runtimeReady: false,
        readyRuntimeCount: 0,
        preferredRuntimeId: "runtime-pref",
        hasLocalRuntime: false,
      }),
    ).toBe(true);

    expect(
      resolveShouldPromptCloudFallback({
        preferredPromptDismissed: false,
        sessionRuntimeId: "runtime-session",
        waitingForPreferredRuntime: false,
        runtimeReady: false,
        readyRuntimeCount: 0,
        preferredRuntimeId: "runtime-pref",
        hasLocalRuntime: false,
      }),
    ).toBe(false);

    expect(
      resolveShouldPromptCloudFallback({
        preferredPromptDismissed: false,
        sessionRuntimeId: null,
        waitingForPreferredRuntime: false,
        runtimeReady: true,
        readyRuntimeCount: 1,
        preferredRuntimeId: null,
        hasLocalRuntime: false,
      }),
    ).toBe(false);
  });

  it("tracks the most recent ready hosted runtime for the active project", () => {
    expect(
      resolveLastReadyHostedRuntime({
        activeProjectId: "project-1",
        sessionRuntimeEntry: createRuntimeEntry({
          runtimeId: "runtime-local",
          isLocal: true,
          provider: "desktop",
        }),
        preferredRuntimeEntry: null,
        readyRuntimeEntries: [
          createRuntimeEntry({ runtimeId: "runtime-cloud" }),
          createRuntimeEntry({
            runtimeId: "runtime-local",
            isLocal: true,
            provider: "desktop",
          }),
        ],
      }),
    ).toEqual({
      projectId: "project-1",
      runtimeId: "runtime-cloud",
    });
  });
});
