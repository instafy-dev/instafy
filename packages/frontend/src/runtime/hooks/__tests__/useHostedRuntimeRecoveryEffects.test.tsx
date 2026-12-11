// @vitest-environment jsdom

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import type { StopRuntimeResult } from "../../../services/runtimeController/runtimes";
import type { RunRecord } from "../../../types";
import {
  clearIdlePaused,
  clearManualStop,
  forgetSupersededPersonStopsForTests,
  isIdlePaused,
  isManualStopHeld,
  manualStopHold,
  markIdlePaused,
  markManualStop,
  supersedePersonStops,
} from "../../idlePauseRegistry";
import {
  latestPersonInterruptionAtMs,
  type HostedRuntimeLifecycleEventKind,
} from "../../unexpectedHostedRuntimeRecovery";
import { stopUnderManualHold } from "../manualStopDecisions";
import {
  LOSS_RUNS_READ_TIMEOUT_MS,
  useHostedRuntimeRecoveryEffects,
} from "../useHostedRuntimeRecoveryEffects";

const PROJECT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUNTIME_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_RUNTIME_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_PROJECT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/**
 * A turn a stop put back in the queue, as the controller records it on the
 * run (GET /runs, run.progress): stopped a minute ago, kept for the rest of
 * its fifteen minutes unless `resumeByMs` says otherwise.
 */
function interruptedRun(reason: string, resumeByMs = Date.now() + 14 * 60_000): RunRecord {
  const interruptedAt = new Date(Date.now() - 60_000).toISOString();
  return {
    id: `run-${reason}`,
    projectId: PROJECT_ID,
    sessionId: null,
    conversationId: "conversation-1",
    promptId: null,
    runType: "prompt",
    status: "queued",
    progress: 0,
    progressStage: "requeued",
    previewUrl: null,
    lastMessage: null,
    metadata: {
      interruption: {
        reason,
        jobId: `job-${reason}`,
        interruptedAt,
        resumeBy: new Date(resumeByMs).toISOString(),
      },
    },
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    updatedAt: interruptedAt,
  };
}

function hostedEntry(
  status: "ready" | "stopped" | "requested",
  runtimeId = RUNTIME_ID,
  launchRequestedAtMs = Date.now() - 600_000,
): ControllerRuntimeStatusEntry {
  return {
    runtimeId,
    status,
    provider: "instafy-cloud",
    idleTtlSeconds: 300,
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    lastSeenAt: status === "ready" ? new Date().toISOString() : null,
    // The machine's own launch, ten minutes before unless said otherwise. A
    // stop's release keeps the runtime `requested` on that lease, never seen
    // since.
    launchRequestedAt: new Date(launchRequestedAtMs).toISOString(),
    endpointUrl: null,
    taskRef: null,
    isLocal: false,
    isPrivateSelfHosted: false,
    isPreferred: false,
    health: status === "ready" ? "online" : "offline",
  } as ControllerRuntimeStatusEntry;
}

/** `entry` with the stop the controller reports for it, if any. */
function withLastStop(
  entry: ControllerRuntimeStatusEntry,
  lastStop: { reason: string; atMs: number } | undefined,
): ControllerRuntimeStatusEntry {
  return lastStop
    ? { ...entry, lastStopReason: lastStop.reason, lastStoppedAt: new Date(lastStop.atMs).toISOString() }
    : entry;
}

interface HarnessProps {
  stopped: boolean;
  preferred: boolean;
  hasPendingProjectWork: boolean;
  /** A second hosted machine in the space that stays ready. */
  otherReady?: boolean;
  /**
   * The ready machine as a picked computer reads for some minutes after it
   * went to sleep: the controller no longer counts it as up.
   */
  asleep?: boolean;
  /** The picked machine is a person's own computer. */
  computer?: boolean;
  /**
   * The stopped machine as a stop's provider release leaves it: `requested`,
   * offline and never seen, on the old launch. The ensure hook reads that
   * row as neither ready nor booting.
   */
  releasing?: boolean;
  /**
   * A launch requested at this time instead, as a Start in Machines leaves
   * the runtime: `requested` on the new lease. The row is older than the
   * booting window, so the ensure hook still reads it as no machine.
   */
  launchRequestedAtMs?: number;
  /**
   * The stop the controller reports for the stopped machine
   * (`lastStopReason`, `lastStoppedAt`): its newest stop since it came up.
   */
  lastStop?: { reason: string; atMs: number };
  /** A second hosted machine in the space, stopped, with this reported stop. */
  otherLastStop?: { reason: string; atMs: number };
  /** A request for a machine is under way (hostedRuntimeEnsuring). */
  ensuring?: boolean;
  /** The runs this tab knows. */
  runs?: Record<string, RunRecord> | null;
  /** The controller's runs read for the space (GET /runs). */
  fetchProjectRuns?: (projectId: string) => Promise<readonly RunRecord[]>;
  activeProjectId?: string;
}

describe("useHostedRuntimeRecoveryEffects after a stop", () => {
  let container: HTMLDivElement;
  let root: Root;
  // Like the real request, asking for a machine lifts the space's holds.
  const ensureHostedRuntime = vi.fn(async () => {
    clearManualStop(PROJECT_ID);
    clearIdlePaused(PROJECT_ID);
    return true;
  });
  const refreshRuntimeStatuses = vi.fn(async () => {});

  function Harness({
    stopped,
    preferred,
    hasPendingProjectWork,
    otherReady = false,
    asleep = false,
    computer = false,
    releasing = false,
    launchRequestedAtMs,
    lastStop,
    otherLastStop,
    ensuring = false,
    runs = null,
    fetchProjectRuns,
    activeProjectId = PROJECT_ID,
  }: HarnessProps) {
    const status = stopped ? (releasing || launchRequestedAtMs !== undefined ? "requested" : "stopped") : "ready";
    const entry = {
      ...withLastStop(hostedEntry(status, RUNTIME_ID, launchRequestedAtMs), stopped ? lastStop : undefined),
      ...(asleep ? { isUpOrStarting: false } : {}),
      ...(computer ? { provider: "self-hosted", isPrivateSelfHosted: true } : {}),
    };
    const statuses = otherReady
      ? [entry, hostedEntry("ready", OTHER_RUNTIME_ID)]
      : otherLastStop
        ? [entry, withLastStop(hostedEntry("stopped", OTHER_RUNTIME_ID), otherLastStop)]
        : [entry];
    const readyRuntimeCount = (stopped ? 0 : 1) + (otherReady ? 1 : 0);
    const autoEnsureHostedRef = useRef(false);
    const pendingHostedPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingHostedRuntimeRecoveryRef = useRef<{
      projectId: string;
      runtimeId: string | null;
      kind: HostedRuntimeLifecycleEventKind;
      at: number;
    } | null>(null);
    // The studio had this machine ready before the stop.
    const latestReadyHostedRuntimeRef = useRef<{ projectId: string; runtimeId: string } | null>({
      projectId: PROJECT_ID,
      runtimeId: RUNTIME_ID,
    });
    useHostedRuntimeRecoveryEffects({
      activeProjectId,
      projectInitialized: true,
      projectAccessResolved: true,
      projectReadyForRuntime: true,
      runtimeControllerEnabled: true,
      runtimeStatuses: statuses,
      runtimeReady: readyRuntimeCount > 0,
      readyRuntimeCount,
      runtimeStatusesResolved: true,
      // Another hosted machine that is up stands in for the picked one.
      waitingForPreferredRuntime: preferred && stopped && !otherReady,
      preferredRuntimeEntry: preferred ? entry : null,
      hostedRuntimeEnsuring: ensuring,
      hasHostedRuntimeInProgress: readyRuntimeCount > 0,
      hasLocalRuntime: false,
      hasPendingProjectWork,
      runs,
      fetchProjectRuns,
      disableAutoRuntimeEnsure: false,
      resolvedPreferredRuntimeId: preferred ? RUNTIME_ID : null,
      ensureHostedRuntime,
      refreshRuntimeStatuses,
      debugLog: () => {},
      autoEnsureHostedRef,
      pendingHostedPollTimerRef,
      pendingHostedRuntimeRecoveryRef,
      latestReadyHostedRuntimeRef,
    });
    return null;
  }

  async function render(props: HarnessProps) {
    await act(async () => {
      root.render(<Harness {...props} />);
    });
  }

  /** How often the machines are read in the next `ms`. */
  async function readsIn(ms: number) {
    refreshRuntimeStatuses.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    return refreshRuntimeStatuses.mock.calls.length;
  }

  async function setVisibility(state: "visible" | "hidden") {
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }

  /** The controller event as useRuntimeControllerSync forwards it. */
  async function publishStop(data: Record<string, unknown>) {
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("instafy:runtime-lifecycle-event", {
          detail: {
            projectId: PROJECT_ID,
            kind: "runtime.stopped",
            data: { runtimeId: RUNTIME_ID, status: "stopped", ...data },
          },
        }),
      );
    });
  }

  /** The machine's origin went away, as useRuntimeControllerSync forwards it. */
  async function publishOriginExpired() {
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("instafy:runtime-lifecycle-event", {
          detail: {
            projectId: PROJECT_ID,
            kind: "origin.expired",
            data: { runtimeId: RUNTIME_ID },
          },
        }),
      );
    });
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    ensureHostedRuntime.mockClear();
    refreshRuntimeStatuses.mockClear();
    clearIdlePaused(PROJECT_ID);
    clearManualStop(PROJECT_ID);
    forgetSupersededPersonStopsForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    clearIdlePaused(PROJECT_ID);
    clearManualStop(PROJECT_ID);
    forgetSupersededPersonStopsForTests();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    ["fallback", false],
    ["preferred", true],
  ])(
    "does not take the slot back without work of its own (%s runtime)",
    async (_label, preferred) => {
      const idle = { preferred, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishStop({ reason: "runtime_limit_reclaim", queuedJobCount: 0 });
      // The status refresh that follows the event shows the machine stopped.
      await render({ ...idle, stopped: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isIdlePaused(PROJECT_ID)).toBe(true);

      // The person comes back (StudioLayout clears the pause on input): the
      // ordinary auto-ensure may ask for a machine again.
      await act(async () => {
        clearIdlePaused(PROJECT_ID);
      });
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    },
  );

  // A computer that slept comes back without an event.
  it("reads the machines again and again until the picked one is back, also while another stands in", async () => {
    vi.useFakeTimers();
    try {
      const picked = { preferred: true, hasPendingProjectWork: false };
      const anotherStandsIn = [
        { ...picked, stopped: true, otherReady: true },
        { ...picked, stopped: false, asleep: true, otherReady: true },
      ];
      for (const props of anotherStandsIn) {
        await render(props);
        const reads = await readsIn(60_000);
        expect(reads).toBeGreaterThanOrEqual(4);
        expect(reads).toBeLessThanOrEqual(5);
      }
      await render({ ...picked, stopped: false, otherReady: true });
      expect(await readsIn(60_000)).toBe(0);
      await render({ ...picked, preferred: false, stopped: true, otherReady: true });
      expect(await readsIn(60_000)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["it waits for someone to start it", {}, 1],
    ["this tab asks for it", { ensuring: true }, 12],
    ["it has a start on record", { releasing: true }, 12],
    ["it is a person's own computer", { computer: true }, 12],
  ])("reads the machines as often as the picked one can come up: %s", async (_label, state, readsAMinute) => {
    vi.useFakeTimers();
    try {
      await render({ preferred: true, hasPendingProjectWork: false, stopped: true, ...state });
      expect(await readsIn(60_000)).toBe(readsAMinute);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads nothing while the tab is hidden, and once when the person comes back", async () => {
    vi.useFakeTimers();
    try {
      await render({ preferred: true, hasPendingProjectWork: false, stopped: true, computer: true });
      await setVisibility("hidden");
      expect(await readsIn(600_000)).toBe(0);
      await setVisibility("visible");
      expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
    } finally {
      await setVisibility("visible");
      vi.useRealTimers();
    }
  });

  // A new read cancels the one before it.
  it("waits for a slow answer before it reads the machines again", async () => {
    vi.useFakeTimers();
    refreshRuntimeStatuses.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 12_000)),
    );
    try {
      await render({ preferred: true, hasPendingProjectWork: false, stopped: true, computer: true });
      expect(await readsIn(60_000)).toBe(4);
    } finally {
      refreshRuntimeStatuses.mockImplementation(async () => {});
      vi.useRealTimers();
    }
  });

  it("asks again at once when this tab has a queued message or open turn there", async () => {
    const busy = { preferred: false, hasPendingProjectWork: true };
    await render({ ...busy, stopped: false });
    await publishStop({ reason: "runtime_limit_reclaim", queuedJobCount: 0 });
    await render({ ...busy, stopped: true });

    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    expect(isIdlePaused(PROJECT_ID)).toBe(false);
  });

  it("treats work the controller reports queued there as this space's own", async () => {
    const idle = { preferred: false, hasPendingProjectWork: false };
    await render({ ...idle, stopped: false });
    await publishStop({ reason: "runtime_limit_reclaim", queuedJobCount: 1 });
    await render({ ...idle, stopped: true });

    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    expect(isIdlePaused(PROJECT_ID)).toBe(false);
  });

  it("still recovers an unexpected loss straight away", async () => {
    const idle = { preferred: false, hasPendingProjectWork: false };
    await render({ ...idle, stopped: false });
    await publishStop({ reason: "heartbeat_timeout" });
    await render({ ...idle, stopped: true });

    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    expect(isIdlePaused(PROJECT_ID)).toBe(false);
    expect(isManualStopHeld(PROJECT_ID)).toBe(false);
  });

  it.each([
    ["user_stop", false],
    ["user_remove", false],
    ["runtime_limit_takeover", false],
    ["browser_session_runtime_limit_takeover", false],
    ["user_stop", true],
  ])(
    "does not undo a %s made in another tab once the controller reports it (preferred runtime: %s)",
    async (reason, preferred) => {
      // This tab did not press Stop, so nothing marked a hold before the
      // event; without one it saw no ready machine and started it again.
      // The controller records these stops without publishing runtime.stopped
      // today, so this pins the listener's side for when it does.
      const idle = { preferred, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishStop({ reason });
      await render({ ...idle, stopped: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    },
  );

  it("keeps this tab's Stop, and what it kept, when the controller announces that stop first", async () => {
    // The controller publishes runtime.stopped once the stop commits, before
    // this tab's own stop request answers with what the stop kept. Stamped
    // again, the hold would drop that answer, and the chat would not say
    // where the turn's unsaved work went.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const idle = { preferred: false, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      vi.setSystemTime(Date.now() + 1_000);
      let answer: (result: StopRuntimeResult) => void = () => {};
      let stopping: Promise<StopRuntimeResult | null> = Promise.resolve(null);
      const hold = markManualStop(PROJECT_ID);
      await act(async () => {
        stopping = stopUnderManualHold(PROJECT_ID, hold, () =>
          new Promise<StopRuntimeResult>((resolve) => {
            answer = resolve;
          }),
        );
      });

      vi.setSystemTime(Date.now() + 1_000);
      await publishStop({ reason: "user_stop" });
      expect(manualStopHold(PROJECT_ID)).toBe(hold);

      const saved = { status: "flushed", unpushedRefs: 0, error: null };
      await act(async () => {
        answer({ flush: saved });
        await stopping;
      });
      expect(manualStopHold(PROJECT_ID)).toBe(hold);
      expect(manualStopHold(PROJECT_ID)?.flush).toEqual(saved);

      await render({ ...idle, stopped: true });
      expect(ensureHostedRuntime).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a machine that came back elsewhere for the person's stop the controller reports", async () => {
    // This tab's earlier Stop left a hold; the person then started the
    // machine from another tab and stopped it there. That hold is older than
    // the machine, so it stands for no stop of it: the report holds the space
    // anew, and the machine's origin expiring during its release is that stop.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const busy = { preferred: false, hasPendingProjectWork: true };
      await render({ ...busy, stopped: false });
      vi.setSystemTime(Date.now() + 1_000);
      const earlier = markManualStop(PROJECT_ID);
      await render({ ...busy, stopped: true });

      vi.setSystemTime(Date.now() + 60_000);
      await render({ ...busy, stopped: false });
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await publishStop({ reason: "user_stop" });
      expect(manualStopHold(PROJECT_ID)).not.toBe(earlier);
      await publishOriginExpired();
      await render({ ...busy, stopped: true, releasing: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hold the space when another hosted machine stays live", async () => {
    // Stopping one of two machines elsewhere is not "no machine here", the
    // same rule the tab that pressed Stop follows.
    const busy = { preferred: false, hasPendingProjectWork: false, otherReady: true };
    await render({ ...busy, stopped: false });
    await publishStop({ reason: "user_stop" });
    await render({ ...busy, stopped: true });

    expect(isManualStopHeld(PROJECT_ID)).toBe(false);
    expect(isIdlePaused(PROJECT_ID)).toBe(false);
  });

  it.each(["idle", "oom_killed", "credits_exhausted"])(
    "holds a stop with reason %s like an idle pause",
    async (reason) => {
      const idle = { preferred: false, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishStop({ reason });
      await render({ ...idle, stopped: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isIdlePaused(PROJECT_ID)).toBe(true);
      expect(isManualStopHeld(PROJECT_ID)).toBe(false);

      // Writing in the chat there lifts the pause and the machine starts.
      await act(async () => {
        clearIdlePaused(PROJECT_ID);
      });
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps this tab's Stop when the stopped machine's origin expires during its release", async () => {
    // Production, Oct 10: Machines > Stop in the only open tab. While the
    // provider released the machine the runtime read `requested`, offline,
    // never seen, on its old launch; its origin then expired and the tab
    // started the machine again, lifting the Stop.
    const idle = { preferred: false, hasPendingProjectWork: true };
    await render({ ...idle, stopped: false });
    await act(async () => {
      markManualStop(PROJECT_ID);
    });
    await publishOriginExpired();
    await render({ ...idle, stopped: true, releasing: true });

    expect(ensureHostedRuntime).not.toHaveBeenCalled();
    expect(isManualStopHeld(PROJECT_ID)).toBe(true);

    // The release finishes; the loss is still the stop.
    await render({ ...idle, stopped: true });
    expect(ensureHostedRuntime).not.toHaveBeenCalled();
    expect(isManualStopHeld(PROJECT_ID)).toBe(true);
  });

  it("does not undo an idle pause when the paused machine's origin expires", async () => {
    const idle = { preferred: false, hasPendingProjectWork: false };
    await render({ ...idle, stopped: false });
    await publishStop({ reason: "idle" });
    // The stop notice pauses the space too (useRuntimeStopNotice).
    await act(async () => {
      markIdlePaused(PROJECT_ID);
    });
    await publishOriginExpired();
    await render({ ...idle, stopped: true });

    expect(ensureHostedRuntime).not.toHaveBeenCalled();
    expect(isIdlePaused(PROJECT_ID)).toBe(true);
  });

  it.each([
    ["fallback", false],
    ["preferred", true],
  ])(
    "holds every idle stop of the same machine by itself (%s runtime)",
    async (_label, preferred) => {
      const idle = { preferred, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      for (let stop = 1; stop <= 3; stop += 1) {
        await publishStop({ reason: "idle" });
        await render({ ...idle, stopped: true });
        await publishOriginExpired();
        await render({ ...idle, stopped: true });

        expect(ensureHostedRuntime).toHaveBeenCalledTimes(stop - 1);
        expect(isIdlePaused(PROJECT_ID)).toBe(true);

        // Writing in the chat lifts the pause and the machine starts again.
        await act(async () => {
          clearIdlePaused(PROJECT_ID);
        });
        expect(ensureHostedRuntime).toHaveBeenCalledTimes(stop);
        await render({ ...idle, stopped: false });
      }
    },
  );

  it.each([
    ["Stop", () => markManualStop(PROJECT_ID)],
    ["idle pause", () => markIdlePaused(PROJECT_ID)],
  ])(
    "recovers a machine that came back elsewhere after this tab's %s and was then lost",
    async (_label, hold) => {
      // The person stopped the machine here, then sent from their phone (or
      // a teammate pressed Start): that request lifts only its own tab's
      // hold. Ten minutes later the machine is lost with a turn queued.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const busy = { preferred: false, hasPendingProjectWork: true };
        await render({ ...busy, stopped: false });
        vi.setSystemTime(Date.now() + 1_000);
        await act(async () => {
          hold();
        });
        await render({ ...busy, stopped: true });
        expect(ensureHostedRuntime).not.toHaveBeenCalled();

        vi.setSystemTime(Date.now() + 60_000);
        await render({ ...busy, stopped: false });
        vi.setSystemTime(Date.now() + 10 * 60_000);
        await publishOriginExpired();
        await render({ ...busy, stopped: true });

        expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
        expect(isManualStopHeld(PROJECT_ID)).toBe(false);
        expect(isIdlePaused(PROJECT_ID)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps this tab's Stop when a status read after it still shows the machine ready", async () => {
    // Only the machine coming up dates it, not every status that reads ready.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const busy = { preferred: false, hasPendingProjectWork: true };
      await render({ ...busy, stopped: false });
      vi.setSystemTime(Date.now() + 1_000);
      await act(async () => {
        markManualStop(PROJECT_ID);
      });
      vi.setSystemTime(Date.now() + 1_000);
      await render({ ...busy, stopped: false });
      await publishOriginExpired();
      await render({ ...busy, stopped: true, releasing: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still recovers a machine whose origin expired without a stop", async () => {
    const idle = { preferred: false, hasPendingProjectWork: false };
    await render({ ...idle, stopped: false });
    await publishOriginExpired();
    await render({ ...idle, stopped: true });

    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    expect(isManualStopHeld(PROJECT_ID)).toBe(false);
  });

  describe("when the stop's runtime.stopped never reached this tab", () => {
    // The machine's origin expires about a minute after every stop. Without
    // the stop's own event that expiry reads as an unexpected loss. The
    // status still names the stop (lastStopReason, lastStoppedAt) until the
    // machine comes up again.
    const aMinuteAgo = () => Date.now() - 60_000;

    it.each([
      ["fallback runtime", false, false],
      ["preferred runtime", true, false],
      ["fallback runtime, during the release", false, true],
    ])("holds an idle stop like an idle pause (%s)", async (_label, preferred, releasing) => {
      const idle = { preferred, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishOriginExpired();
      await render({ ...idle, stopped: true, releasing, lastStop: { reason: "idle", atMs: aMinuteAgo() } });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isIdlePaused(PROJECT_ID)).toBe(true);
      expect(isManualStopHeld(PROJECT_ID)).toBe(false);

      // Writing in the chat lifts the pause and the machine starts, though
      // the status still names the stop.
      await act(async () => {
        clearIdlePaused(PROJECT_ID);
      });
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    });

    it("holds a person's stop made elsewhere like Stop, before reading the runs", async () => {
      const fetchProjectRuns = vi.fn(async () => [] as RunRecord[]);
      const busy = { preferred: false, hasPendingProjectWork: true, fetchProjectRuns };
      await render({ ...busy, stopped: false });
      await publishOriginExpired();
      await render({ ...busy, stopped: true, lastStop: { reason: "user_stop", atMs: aMinuteAgo() } });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
      expect(fetchProjectRuns).not.toHaveBeenCalled();
    });

    it.each(["heartbeat_timeout", "launch_timeout", "other"])(
      "still recovers a machine whose last stop was a %s",
      async (reason) => {
        const idle = { preferred: false, hasPendingProjectWork: false };
        await render({ ...idle, stopped: false });
        await publishOriginExpired();
        await render({ ...idle, stopped: true, lastStop: { reason, atMs: aMinuteAgo() } });

        expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
        expect(isIdlePaused(PROJECT_ID)).toBe(false);
        expect(isManualStopHeld(PROJECT_ID)).toBe(false);
      },
    );

    it("still recovers a launch asked for after the stop", async () => {
      const idle = { preferred: false, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishOriginExpired();
      await render({
        ...idle,
        stopped: true,
        launchRequestedAtMs: Date.now() - 30_000,
        lastStop: { reason: "idle", atMs: aMinuteAgo() },
      });

      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
    });

    it("does not hold the space for the stop of another machine", async () => {
      const idle = { preferred: false, hasPendingProjectWork: false };
      const other = { ...idle, otherLastStop: { reason: "idle", atMs: aMinuteAgo() } };
      await render({ ...other, stopped: false });
      await publishOriginExpired();
      await render({ ...other, stopped: true });

      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
    });

    it.each([
      ["fallback runtime", "idle", false],
      ["preferred runtime", "idle", true],
      ["fallback runtime", "user_stop", false],
      ["preferred runtime", "user_stop", true],
    ])(
      "holds the %s when a status names its %s before its origin expires",
      async (_label, reason, preferred) => {
        // A status read (Machines' poll, a refresh on another event) can
        // show the stop before anything else of it reaches this tab. Every
        // automatic start reads that status, not only the loss.
        const idle = { preferred, hasPendingProjectWork: false };
        const lastStop = { reason, atMs: aMinuteAgo() };
        await render({ ...idle, stopped: false });
        await render({ ...idle, stopped: true, lastStop });
        expect(ensureHostedRuntime).not.toHaveBeenCalled();

        await publishOriginExpired();
        await render({ ...idle, stopped: true, lastStop });
        expect(ensureHostedRuntime).not.toHaveBeenCalled();
        expect(isIdlePaused(PROJECT_ID)).toBe(reason === "idle");
        expect(isManualStopHeld(PROJECT_ID)).toBe(reason === "user_stop");

        // The person lifts the hold (writing in the chat, Start): the machine
        // starts, though the status still names the stop.
        await act(async () => {
          clearIdlePaused(PROJECT_ID);
          clearManualStop(PROJECT_ID);
        });
        expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
      },
    );

    it("starts the machine when the person lifts a stop this tab heard before the status named it", async () => {
      // The stop's own runtime.stopped held the space, and the person wrote
      // in the chat before the next status read. That read names the stop it
      // was, and is not a second one.
      const idle = { preferred: false, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      await publishStop({ reason: "idle" });
      expect(isIdlePaused(PROJECT_ID)).toBe(true);
      await act(async () => {
        clearIdlePaused(PROJECT_ID);
      });

      await render({ ...idle, stopped: true, lastStop: { reason: "idle", atMs: aMinuteAgo() } });
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    });

    it("keeps this tab's own Stop when the status names that stop", async () => {
      // Stamped again, the hold would drop what this tab's stop request
      // answers (recordManualStopFlush), as in the listener.
      const idle = { preferred: false, hasPendingProjectWork: false };
      await render({ ...idle, stopped: false });
      const hold = markManualStop(PROJECT_ID);
      await render({ ...idle, stopped: true, lastStop: { reason: "user_stop", atMs: Date.now() } });

      expect(manualStopHold(PROJECT_ID)).toBe(hold);
      expect(ensureHostedRuntime).not.toHaveBeenCalled();
    });

    it("does not hold the space while a request for a machine is under way", async () => {
      // The person pressed Start, or sent, before the status read that names
      // the stop came back: that request has lifted the holds already.
      const idle = { preferred: false, hasPendingProjectWork: false };
      const lastStop = { reason: "idle", atMs: aMinuteAgo() };
      await render({ ...idle, stopped: false });
      await render({ ...idle, stopped: true, ensuring: true, lastStop });
      expect(isIdlePaused(PROJECT_ID)).toBe(false);

      await render({ ...idle, stopped: true, lastStop });
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
      expect(isManualStopHeld(PROJECT_ID)).toBe(false);
    });

    it("does not hold the space for a person's stop while another hosted machine stays live", async () => {
      // As in the tab that pressed Stop: one of two machines stopped is not
      // "no machine here".
      const busy = { preferred: false, hasPendingProjectWork: false, otherReady: true };
      const lastStop = { reason: "user_stop", atMs: aMinuteAgo() };
      await render({ ...busy, stopped: false });
      await render({ ...busy, stopped: true, lastStop });
      await publishOriginExpired();
      await render({ ...busy, stopped: true, lastStop });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(false);
      expect(isIdlePaused(PROJECT_ID)).toBe(false);
    });

    it.each([
      ["holds", "has no work", false],
      ["still recovers", "has work", true],
    ])(
      "%s a reclaim the status names where this tab %s",
      async (_label, _work, hasPendingProjectWork) => {
        // As the listener holds a reclaim's runtime.stopped: the slot went to
        // a space that was waiting, and only work of this tab's own takes it
        // back.
        const props = { preferred: false, hasPendingProjectWork };
        await render({ ...props, stopped: false });
        await publishOriginExpired();
        await render({
          ...props,
          stopped: true,
          lastStop: { reason: "runtime_limit_reclaim", atMs: aMinuteAgo() },
        });

        expect(isIdlePaused(PROJECT_ID)).toBe(!hasPendingProjectWork);
        expect(ensureHostedRuntime).toHaveBeenCalledTimes(hasPendingProjectWork ? 1 : 0);
      },
    );
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "never starts the machine again when a person's runtime.stopped arrives %s origin.expired",
    async (_label, stoppedFirst) => {
      const idle = { preferred: false, hasPendingProjectWork: true };
      await render({ ...idle, stopped: false });
      if (stoppedFirst) {
        await publishStop({ reason: "user_stop" });
        await publishOriginExpired();
      } else {
        await publishOriginExpired();
        await publishStop({ reason: "user_stop" });
      }
      await render({ ...idle, stopped: true, releasing: true });
      await render({ ...idle, stopped: true });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    },
  );
  describe("in a tab that did not press Stop", () => {
    const withWork = { preferred: false, hasPendingProjectWork: true };

    it("holds the space for a person's stop its runs already show", async () => {
      const fetchProjectRuns = vi.fn(async () => [] as RunRecord[]);
      const runs = { "run-user_stop": interruptedRun("user_stop") };
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, releasing: true, runs, fetchProjectRuns });
      await render({ ...withWork, stopped: true, runs, fetchProjectRuns });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
      expect(fetchProjectRuns).not.toHaveBeenCalled();
    });

    it.each(["user_stop", "user_remove", "runtime_limit_takeover"])(
      "reads the runs once and holds the space for a %s found there",
      async (reason) => {
        // The stop's announcement goes out only after the provider release;
        // the record is in the runs from the moment of the stop.
        const fetchProjectRuns = vi.fn(async () => [interruptedRun(reason)]);
        await render({ ...withWork, stopped: false, fetchProjectRuns });
        await publishOriginExpired();
        await render({ ...withWork, stopped: true, releasing: true, fetchProjectRuns });
        await render({ ...withWork, stopped: true, fetchProjectRuns });

        expect(fetchProjectRuns).toHaveBeenCalledTimes(1);
        expect(fetchProjectRuns).toHaveBeenCalledWith(PROJECT_ID);
        expect(ensureHostedRuntime).not.toHaveBeenCalled();
        expect(isManualStopHeld(PROJECT_ID)).toBe(true);
      },
    );

    it("holds the space instead of the fallback start while a person's stop keeps a turn", async () => {
      // No origin.expired: this tab only reads the machine as gone.
      const runs = { "run-user_stop": interruptedRun("user_stop") };
      await render({ preferred: false, hasPendingProjectWork: true, stopped: true, runs });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    });

    it.each([
      ["sends, reconnects or presses Try again", false],
      ["presses Start in Machines", true],
    ])("does not hold the space again once the person %s", async (_label, startedInMachines) => {
      // The turn the Stop put back in the queue stays queued until the new
      // machine takes it. The space has no preferred runtime and its row is
      // older than the booting window, so the new launch does not read as
      // booting and the fallback start runs when the hold lifts.
      const runs = { "run-user_stop": interruptedRun("user_stop") };
      await render({ ...withWork, stopped: true, runs });
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
      expect(ensureHostedRuntime).not.toHaveBeenCalled();

      if (startedInMachines) {
        // Start lifts the hold once the refresh shows the launch it asked for.
        await render({ ...withWork, stopped: true, launchRequestedAtMs: Date.now(), runs });
        await act(async () => {
          clearManualStop(PROJECT_ID);
        });
      } else {
        // The request lifts the hold before it asks the controller, while the
        // runtime still reads stopped, as useHostedRuntimeEnsure does.
        await act(async () => {
          supersedePersonStops(PROJECT_ID, latestPersonInterruptionAtMs(runs, PROJECT_ID, Date.now()));
          clearManualStop(PROJECT_ID);
        });
      }

      expect(isManualStopHeld(PROJECT_ID)).toBe(false);
      // The fallback start joins the person's request.
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    });

    it("holds the space again for a person's stop made after the request", async () => {
      const runs = { "run-user_stop": interruptedRun("user_stop") };
      await act(async () => {
        supersedePersonStops(PROJECT_ID, Date.now() - 5 * 60_000);
      });
      await render({ ...withWork, stopped: true, runs });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    });

    it("still starts a machine that was lost without a person's stop", async () => {
      const fetchProjectRuns = vi.fn(async () => [
        interruptedRun("heartbeat_timeout"),
        // A person's stop the controller no longer keeps a turn for.
        interruptedRun("user_stop", Date.now() - 1_000),
      ]);
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, fetchProjectRuns });

      expect(fetchProjectRuns).toHaveBeenCalledTimes(1);
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
      expect(isManualStopHeld(PROJECT_ID)).toBe(false);
    });

    it("starts a lost machine when the runs cannot be read", async () => {
      const fetchProjectRuns = vi.fn(async (): Promise<RunRecord[]> => {
        throw new Error("controller unavailable");
      });
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, fetchProjectRuns });

      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    });

    it("starts a lost machine when the read of the runs does not answer", async () => {
      vi.useFakeTimers();
      try {
        const fetchProjectRuns = vi.fn(() => new Promise<RunRecord[]>(() => {}));
        await render({ ...withWork, stopped: false, fetchProjectRuns });
        await publishOriginExpired();
        await render({ ...withWork, stopped: true, fetchProjectRuns });
        expect(ensureHostedRuntime).not.toHaveBeenCalled();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(LOSS_RUNS_READ_TIMEOUT_MS);
        });
        expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never starts the machine when a person's runtime.stopped arrives while the runs are read", async () => {
      let answer: (runs: RunRecord[]) => void = () => {};
      const fetchProjectRuns = vi.fn(
        () => new Promise<RunRecord[]>((resolve) => {
          answer = resolve;
        }),
      );
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, releasing: true, fetchProjectRuns });
      await publishStop({ reason: "user_stop" });
      await act(async () => {
        answer([]);
      });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isManualStopHeld(PROJECT_ID)).toBe(true);
    });

    it("asks for no machine when one comes up while the runs are read", async () => {
      let answer: (runs: RunRecord[]) => void = () => {};
      const fetchProjectRuns = vi.fn(
        () => new Promise<RunRecord[]>((resolve) => {
          answer = resolve;
        }),
      );
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, fetchProjectRuns });
      // Someone started it elsewhere.
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await act(async () => {
        answer([]);
      });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
    });

    it("asks for no machine when the space changes while the runs are read", async () => {
      let answer: (runs: RunRecord[]) => void = () => {};
      const fetchProjectRuns = vi.fn(
        () => new Promise<RunRecord[]>((resolve) => {
          answer = resolve;
        }),
      );
      await render({ ...withWork, stopped: false, fetchProjectRuns });
      await publishOriginExpired();
      await render({ ...withWork, stopped: true, fetchProjectRuns });
      await render({ ...withWork, stopped: true, fetchProjectRuns, activeProjectId: OTHER_PROJECT_ID });
      await act(async () => {
        answer([]);
      });

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
    });
  });
});
