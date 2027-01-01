// @vitest-environment jsdom

import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ControllerRuntimeStatusEntry } from "../../sdk/instafy";

const mocks = vi.hoisted(() => ({
  activeProjectId: "space",
  start: vi.fn(),
  ensure: vi.fn(),
  fetchStatus: vi.fn(),
  showStatus: vi.fn(),
  hideStatus: vi.fn(),
}));

vi.mock("../../sdk/instafy", async () => {
  const actual = await vi.importActual<typeof import("../../sdk/instafy")>("../../sdk/instafy");
  return {
    ...actual,
    controllerClient: {
      ...actual.controllerClient,
      core: { ...actual.controllerClient.core, enabled: true },
      runtimes: {
        ...actual.controllerClient.runtimes,
        start: mocks.start,
        ensure: mocks.ensure,
        fetchStatus: mocks.fetchStatus,
      },
    },
  };
});
vi.mock("../../projects/useProject", () => ({
  useProject: () => ({ activeProjectId: mocks.activeProjectId, projectInitialized: true, canWriteProject: true }),
}));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.showStatus, hideStatus: mocks.hideStatus }) }));
vi.mock("../hooks/useRuntimeControllerSync", () => ({ useRuntimeControllerSync: () => {} }));

import { useRestoreDesktopWorkspace } from "../desktopSpaceStart";
import { clearRestoredAwaitingIntent, markRestoredAwaitingIntent } from "../idlePauseRegistry";
import { useRuntimeOperations } from "../RuntimeOperationsProvider";
import { RuntimeProvider } from "../RuntimeProvider";
import { useRuntimeState } from "../RuntimeStateProvider";

function machine(runtimeId: string, status: "stopped" | "requested") {
  return {
    runtimeId,
    status,
    provider: "instafy-cloud",
    displayName: runtimeId,
    idleTtlSeconds: 300,
    createdAt: new Date().toISOString(),
    launchRequestedAt: status === "requested" ? new Date().toISOString() : null,
    lastSeenAt: null,
    endpointUrl: null,
    taskRef: null,
    isLocal: false,
    isPrivateSelfHosted: false,
    isPreferred: runtimeId === "picked",
    health: "offline",
  } as ControllerRuntimeStatusEntry;
}

let operations: ReturnType<typeof useRuntimeOperations> | null = null;

function Machines({ desktop }: { desktop: boolean }) {
  operations = useRuntimeOperations();
  useRestoreDesktopWorkspace(desktop ? "space" : null);
  return null;
}

let root: Root;

async function renderMachines(desktop: boolean) {
  await act(async () => {
    root.render(
      <RuntimeProvider>
        <Machines desktop={desktop} />
      </RuntimeProvider>,
    );
  });
}

beforeEach(async () => {
  mocks.activeProjectId = "space";
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let other = machine("other", "stopped");
  mocks.fetchStatus.mockImplementation(async () => ({
    runtimes: [other, machine("picked", "stopped")],
    preferredRuntimeId: "picked",
  }));
  mocks.ensure.mockImplementation(async () => {
    other = machine("other", "requested");
    return { runtimeId: "other" };
  });
  // As in a space that was just opened: nothing starts until the person asks.
  markRestoredAwaitingIntent("space");
  root = createRoot(document.createElement("div"));
  await renderMachines(false);
  await act(async () => {
    await operations!.refreshRuntimeStatuses();
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  clearRestoredAwaitingIntent("space");
  clearRestoredAwaitingIntent("second");
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

it("never pairs a space with the previous space's machine, including the first commit and Back", async () => {
  const seen: Array<Array<string | null>> = [];
  function Observer() {
    const { preferredRuntimeId, sessionRuntimeId } = useRuntimeState();
    const { effectiveRuntimeId } = useRuntimeOperations();
    useLayoutEffect(() => {
      seen.push([preferredRuntimeId, sessionRuntimeId, effectiveRuntimeId]);
    });
    return null;
  }
  await act(async () => operations!.setSessionRuntimeOverride("other"));
  for (const [space, runtimeId] of [["second", "next"], ["space", "picked"]]) {
    seen.length = 0;
    mocks.activeProjectId = space;
    mocks.fetchStatus.mockResolvedValue({ runtimes: [machine(runtimeId, "stopped")], preferredRuntimeId: runtimeId });
    await act(async () => root.render(<RuntimeProvider><Observer /></RuntimeProvider>));
    expect(seen[0]).toEqual([null, null, null]);
    expect(seen.at(-1)).toEqual([runtimeId, null, runtimeId]);
  }
});

it("shows only the ordinary worker Desktop restored while a saved computer is offline", async () => {
  let finishRestore!: (id: string) => void;
  vi.stubGlobal("instafyDesktop", {
    restoreDesktopWorkspace: () => new Promise<string>((resolve) => { finishRestore = resolve; }),
  });
  const picked = {
    ...machine("picked", "stopped"), provider: "self-hosted", displayName: "Desktop",
    isLocal: true, isPrivateSelfHosted: true, isPickedByPerson: true,
  };
  const ready: ControllerRuntimeStatusEntry = {
    ...picked, isPreferred: false, isPickedByPerson: false, runtimeId: "restored",
    status: "ready", health: "online", lastSeenAt: new Date().toISOString(),
  };
  let runtimes: ControllerRuntimeStatusEntry[] = [picked];
  mocks.fetchStatus.mockImplementation(async () => ({ runtimes, preferredRuntimeId: "picked" }));
  await renderMachines(true);
  await act(async () => { await operations!.refreshRuntimeStatuses(); });
  expect(mocks.showStatus).not.toHaveBeenCalled();

  // A cold Desktop launch can take twelve seconds to register. The final
  // status read must have time to answer before we ask about the saved pick.
  vi.useFakeTimers();
  await act(async () => finishRestore("restored"));
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  // The preceding read is still returning the old list when the final check starts.
  mocks.fetchStatus.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 7_500));
    return { runtimes: [picked], preferredRuntimeId: "picked" };
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect(operations!.restoredStandInId).toBeNull();
  expect(mocks.showStatus).not.toHaveBeenCalled();
  runtimes = [picked, ready];
  mocks.fetchStatus.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 750));
    return { runtimes, preferredRuntimeId: "picked" };
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(750); });
  expect(mocks.showStatus).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(750); });
  expect(operations!.restoredStandInId).toBe("restored");
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(mocks.showStatus).not.toHaveBeenCalled();

  // Session placement and a Personal Browser worker with the same label
  // are not evidence of an ordinary workspace restore.
  await act(async () => operations!.setSessionRuntimeOverride("restored"));
  expect(operations!.restoredStandInId).toBeNull();
  expect(mocks.showStatus).toHaveBeenCalledTimes(1);
  await act(async () => operations!.clearSessionRuntimeOverride());
  expect(mocks.hideStatus).toHaveBeenCalledWith("offline-machine-picked");
  runtimes = [picked, { ...ready, runtimeId: "browser" }];
  await act(async () => { await operations!.refreshRuntimeStatuses(); });
  expect(operations!.restoredStandInId).toBeNull();
  runtimes = [picked, ready, {
    ...ready, runtimeId: "cloud", provider: "instafy-cloud", isLocal: false, isPrivateSelfHosted: false,
  }];
  await act(async () => { await operations!.refreshRuntimeStatuses(); });
  expect(operations!.effectiveRuntimeId).toBe("cloud");
  expect(operations!.restoredStandInId).toBeNull();
  expect(mocks.showStatus).toHaveBeenCalledTimes(2);
});

it.each(["missing", "stopped", "failed", "unrelated"])("warns once about an offline pick (%s worker)", async (status) => {
  vi.useFakeTimers();
  vi.stubGlobal("instafyDesktop", { restoreDesktopWorkspace: async () => "restored" });
  const picked = { ...machine("picked", "stopped"), provider: "self-hosted", isLocal: true, isPrivateSelfHosted: true };
  const runtimes = [picked];
  if (status === "unrelated") {
    runtimes.push({ ...picked, isPreferred: false, runtimeId: "other", status: "ready", health: "online" });
  } else if (status !== "missing") {
    runtimes.push({ ...picked, status, isPreferred: false, runtimeId: "restored" });
  }
  mocks.fetchStatus.mockResolvedValue({ runtimes, preferredRuntimeId: "picked" });
  await renderMachines(true);
  expect(mocks.showStatus).toHaveBeenCalledTimes(status === "missing" ? 0 : 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
  expect(mocks.showStatus).toHaveBeenCalledTimes(1);
  const reads = mocks.fetchStatus.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(mocks.fetchStatus).toHaveBeenCalledTimes(reads);
});

it("asks for another hosted machine, not again for the picked one, when its start fails", async () => {
  expect(mocks.ensure).not.toHaveBeenCalled();
  mocks.start.mockRejectedValue(new Error("no such service"));

  await act(async () => {
    expect(await operations!.startRuntime("picked")).toBe(true);
  });

  expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ runtimeId: "picked" }));
  expect(mocks.ensure.mock.calls.map(([{ runtimeId, displayName }]) => ({ runtimeId, displayName }))).toEqual([
    { runtimeId: undefined, displayName: "Hosted Runtime" },
  ]);
  expect(mocks.showStatus).toHaveBeenLastCalledWith("Starting a hosted machine…", "info", 3000);
});

it("goes by the list a person's request reads, not the one the page still shows", async () => {
  let picked = {
    ...machine("picked", "stopped"),
    status: "ready",
    health: "online",
    lastSeenAt: new Date().toISOString(),
  } as ControllerRuntimeStatusEntry;
  mocks.fetchStatus.mockImplementation(async () => ({
    runtimes: [machine("other", "stopped"), picked],
    preferredRuntimeId: "picked",
  }));
  await act(async () => {
    await operations!.refreshRuntimeStatuses();
  });

  // The picked machine has stopped since, which the request's own read says.
  picked = machine("picked", "stopped");
  mocks.ensure.mockImplementation(async () => {
    picked = machine("picked", "requested");
    return { runtimeId: "picked" };
  });
  await act(async () => {
    expect(await operations!.ensureHostedRuntime()).toBe(true);
  });

  expect(mocks.showStatus).not.toHaveBeenCalledWith("A hosted machine is already running.", "info", 2500);
  expect(mocks.ensure.mock.calls.map(([{ runtimeId }]) => runtimeId)).toEqual(["picked"]);
});
