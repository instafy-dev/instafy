import { describe, expect, it } from "vitest";

import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import {
  resolveEffectiveRuntimeSelection,
  resolveHonoredPreferredRuntimeId,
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
    const session = resolveEffectiveRuntimeSelection({
      sessionRuntimeId: "runtime-session",
      preferredRuntimeId: "runtime-pref",
    });
    const preference = resolveEffectiveRuntimeSelection({
      sessionRuntimeId: null,
      preferredRuntimeId: "runtime-pref",
    });
    const auto = resolveEffectiveRuntimeSelection({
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
  describe("the picked machine the page goes by", () => {
    const launchRequestedAt = "2026-12-11T10:00:00.000Z";
    const off = createRuntimeEntry({ runtimeId: "picked", status: "stopped", health: "offline" });
    const computer = createRuntimeEntry({
      runtimeId: "computer",
      provider: "self-hosted",
      isLocal: true,
      isPrivateSelfHosted: true,
    });
    const otherHosted = createRuntimeEntry({ runtimeId: "other" });
    const honored = (
      picked: ControllerRuntimeStatusEntry | null,
      ready: ControllerRuntimeStatusEntry[],
      hostedRuntimeRefused: boolean,
    ) =>
      resolveHonoredPreferredRuntimeId({
        preferredRuntimeId: "picked",
        preferredRuntimeEntry: picked,
        readyRuntimeEntries: ready,
        hostedRuntimeRefused,
      });

    it("is another one that is up once this page's request for the picked one was refused", () => {
      // A refused start leaves the machine stopped, or requested with no launch on record.
      for (const picked of [off, { ...off, status: "offline" }, { ...off, status: "requested" }]) {
        expect(honored(picked, [computer], true), picked.status).toBeNull();
        // Nobody asked yet: the person's next message starts the picked one.
        expect(honored(picked, [computer], false), picked.status).toBe("picked");
        // Nothing else is up, so the page still waits for the picked one.
        expect(honored(picked, [], true), picked.status).toBe("picked");
      }
    });

    it("is another hosted machine that is up without a request, as the page then asks for none", () => {
      expect(honored(off, [otherHosted], false)).toBeNull();
      expect(honored(off, [computer, otherHosted], false)).toBeNull();
    });

    it("stays the picked one while that is up or on its way", () => {
      const up = createRuntimeEntry({ runtimeId: "picked" });
      const starting = { ...off, status: "requested", launchRequestedAt, lastSeenAt: null };
      for (const picked of [up, starting]) {
        expect(honored(picked, [computer, otherHosted], true), picked.status).toBe("picked");
      }
      // A person's newer stop ends that start.
      const stopping = { ...starting, stopRequestedAt: "2026-12-11T10:01:00.000Z", stopReason: "user_stop" };
      expect(honored(stopping, [computer], true)).toBeNull();
    });

    it("stays the person's own computer, which no request starts, and a machine the list lost", () => {
      const computerOff = { ...computer, runtimeId: "picked", status: "offline", health: "offline" as const };
      expect(honored(computerOff, [otherHosted], true)).toBe("picked");
      expect(honored(null, [otherHosted], true)).toBe("picked");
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
