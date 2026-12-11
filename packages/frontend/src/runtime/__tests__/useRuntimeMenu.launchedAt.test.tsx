// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { ControllerRuntimeStatusEntry } from "../../sdk/instafy";
import { useRuntimeMenuOptions, type RuntimeMenuOption } from "../useRuntimeMenu";

const runtimeStatuses: ControllerRuntimeStatusEntry[] = [];
let preferredRuntimeId: string | null = null;

vi.mock("../useRuntime", () => ({
  useRuntime: () => ({
    runtimeStatuses,
    localWorkspace: null,
    tunnelGrants: {},
    sessionRuntimeId: null,
    effectiveRuntimeId: null,
    effectiveRuntimeSource: null,
    preferredRuntimeId,
    hostedRuntimeStopAtMs: null,
    runtime: { controllerProjectMissing: false, controllerUnavailable: false },
  }),
}));

function renderMenu(): ReturnType<typeof useRuntimeMenuOptions> {
  let menu: ReturnType<typeof useRuntimeMenuOptions> | undefined;
  function Probe() {
    menu = useRuntimeMenuOptions();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(<Probe />);
  });
  act(() => {
    root.unmount();
  });
  return menu!;
}

function renderOption(runtimeId: string): RuntimeMenuOption | undefined {
  return renderMenu().runtimeOptionsById.get(runtimeId);
}

describe("useRuntimeMenuOptions launch time", () => {
  it("counts a hosted machine's uptime from its current launch", () => {
    const runtimeId = "11111111-1111-4111-8111-111111111111";
    runtimeStatuses.splice(0, runtimeStatuses.length, {
      runtimeId,
      status: "ready",
      provider: "instafy-cloud",
      idleTtlSeconds: 300,
      // The space's hosted runtime row, created days before this machine.
      createdAt: "2026-10-07T12:40:54.000Z",
      launchRequestedAt: "2026-10-10T16:22:07.000Z",
      lastSeenAt: "2026-10-10T16:22:25.000Z",
      isLocal: false,
      isPreferred: false,
      health: "online",
    });
    expect(renderOption(runtimeId)?.launchedAt).toBe("2026-10-10T16:22:07.000Z");
  });
});

describe("useRuntimeMenuOptions with a picked machine that is off", () => {
  it("names the machine the page goes by, which is not the picked one, and still lists that", () => {
    // The hosted machine's start was refused, so the person's computer runs
    // the messages: the page goes by no machine in particular.
    const picked = "33333333-3333-4333-8333-333333333333";
    const entry: ControllerRuntimeStatusEntry = {
      runtimeId: picked,
      status: "stopped",
      provider: "instafy-cloud",
      idleTtlSeconds: 300,
      createdAt: "2026-12-11T06:00:00.000Z",
      isLocal: false,
      isPreferred: true,
      health: "offline",
    };
    const computer: ControllerRuntimeStatusEntry = {
      ...entry,
      runtimeId: "44444444-4444-4444-8444-444444444444",
      status: "ready",
      provider: "self-hosted",
      lastSeenAt: "2026-12-11T06:00:00.000Z",
      isPrivateSelfHosted: true,
      isPreferred: false,
      health: "online",
    };
    runtimeStatuses.splice(0, runtimeStatuses.length, entry, computer);
    preferredRuntimeId = picked;
    try {
      const { currentRuntime, runtimeOptions } = renderMenu();
      expect(currentRuntime.isAuto).toBe(true);
      expect(currentRuntime.state).toBe("online");
      expect(runtimeOptions.map((option) => option.id).sort()).toEqual([entry.runtimeId, computer.runtimeId]);
    } finally {
      preferredRuntimeId = null;
    }
  });
});

describe("useRuntimeMenuOptions private computers", () => {
  it("marks a person's own computer, and nothing else, as the controller says", () => {
    const runtimeId = "22222222-2222-4222-8222-222222222222";
    for (const [isPrivateSelfHosted, expected] of [[true, true], [false, false], [undefined, false]] as const) {
      runtimeStatuses.splice(0, runtimeStatuses.length, {
        runtimeId,
        status: "ready",
        provider: "self-hosted",
        idleTtlSeconds: 300,
        createdAt: "2026-12-11T06:00:00.000Z",
        lastSeenAt: "2026-12-11T06:00:00.000Z",
        isLocal: false,
        isPrivateSelfHosted,
        isPreferred: false,
        health: "online",
      });
      expect(renderOption(runtimeId)?.isPrivateSelfHosted).toBe(expected);
    }
  });
});
