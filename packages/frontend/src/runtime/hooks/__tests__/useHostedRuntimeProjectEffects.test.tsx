// @vitest-environment jsdom

import { act, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerRuntimeStatusEntry } from "../../../sdk/instafy";
import {
  clearIdlePaused,
  clearManualStop,
  clearRestoredAwaitingIntent,
  isRestoredAwaitingIntent,
} from "../../idlePauseRegistry";
import { createInitialRuntimeStoreState } from "../../runtimeStore";
import type { HostedRuntimeLifecycleEventKind } from "../../unexpectedHostedRuntimeRecovery";
import { useHostedRuntimeProjectEffects } from "../useHostedRuntimeProjectEffects";
import { useHostedRuntimeRecoveryEffects } from "../useHostedRuntimeRecoveryEffects";

const SPACE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SPACE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUNTIME_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function hostedEntry(status: "ready" | "stopped"): ControllerRuntimeStatusEntry {
  return {
    runtimeId: RUNTIME_ID,
    status,
    provider: "instafy-cloud",
    idleTtlSeconds: 300,
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    lastSeenAt: status === "ready" ? new Date().toISOString() : null,
    endpointUrl: null,
    taskRef: null,
    isLocal: false,
    isPrivateSelfHosted: false,
    isPreferred: false,
    health: status === "ready" ? "online" : "offline",
  } as ControllerRuntimeStatusEntry;
}

interface HarnessProps {
  projectId: string;
  statuses: ControllerRuntimeStatusEntry[];
  /** Left out: the project effects keep it, as RuntimeOperationsProvider does. */
  statusesResolved?: boolean;
  /**
   * False while the space's access is looked up. The page doesn't know yet
   * whether the person may change the space, so it passes the controller as
   * off as well.
   */
  accessKnown?: boolean;
  preferred?: boolean;
  /** The pick the page's store holds (`state.preferredRuntimeId`). */
  pick?: string | null;
}

describe("opening a space does not start its machine", () => {
  let container: HTMLDivElement;
  let root: Root;
  const ensureHostedRuntime = vi.fn(async () => true);
  const dispatch = vi.fn();
  const showStatus = vi.fn();
  const setPreferredRuntime = vi.fn<(runtimeId: string | null) => Promise<boolean>>(async () => true);
  const setRuntimeEnsureError = vi.fn();
  const setRuntimeEnsureLimit = vi.fn();
  const refreshRuntimeStatuses = vi.fn(async () => {});
  const noop = () => {};
  // The end of the read the project effects asked for.
  let markListRead: () => void = noop;

  // The two hooks useHostedRuntimePolicy composes, in the same order, so the
  // project-change layout effect and the auto-start effects share a commit.
  function Harness({
    projectId,
    statuses,
    statusesResolved,
    accessKnown = true,
    preferred = false,
    pick = null,
  }: HarnessProps) {
    const [listRead, setListRead] = useState(false);
    markListRead = () => setListRead(true);
    const resolved = statusesResolved ?? listRead;
    const state = useMemo(
      () => ({ ...createInitialRuntimeStoreState(), runtimeStatuses: statuses, preferredRuntimeId: pick }),
      [pick, statuses],
    );
    const readyRuntimeCount = statuses.filter((entry) => entry.status === "ready").length;
    const preferredEntry = preferred ? statuses[0] ?? null : null;
    const autoEnsureHostedRef = useRef(false);
    const pendingHostedPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingHostedRuntimeRecoveryRef = useRef<{
      projectId: string;
      runtimeId: string | null;
      kind: HostedRuntimeLifecycleEventKind;
      at: number;
    } | null>(null);
    const latestReadyHostedRuntimeRef = useRef<{ projectId: string; runtimeId: string } | null>(null);
    const previousPreferredRuntimeIdRef = useRef<string | null>(null);
    const runtimeOfflineAlertRef = useRef<string | null>(null);
    const previousRuntimeProjectIdRef = useRef<string | null>(null);
    const lastPreferredRuntimeIdRef = useRef<string | null>(null);
    const preferenceClearRequestedRef = useRef(false);

    useHostedRuntimeRecoveryEffects({
      activeProjectId: projectId,
      projectInitialized: true,
      projectAccessResolved: accessKnown,
      // A switch commits the new space while access still reads ready from
      // the space being left.
      projectReadyForRuntime: accessKnown,
      runtimeControllerEnabled: accessKnown,
      runtimeStatuses: statuses,
      runtimeReady: readyRuntimeCount > 0,
      readyRuntimeCount,
      runtimeStatusesResolved: resolved,
      waitingForPreferredRuntime: Boolean(preferredEntry) && readyRuntimeCount === 0,
      preferredRuntimeEntry: preferredEntry,
      hostedRuntimeEnsuring: false,
      hasHostedRuntimeInProgress: readyRuntimeCount > 0,
      hasLocalRuntime: false,
      disableAutoRuntimeEnsure: false,
      resolvedPreferredRuntimeId: preferredEntry?.runtimeId ?? null,
      ensureHostedRuntime,
      refreshRuntimeStatuses: async () => {},
      debugLog: noop,
      autoEnsureHostedRef,
      pendingHostedPollTimerRef,
      pendingHostedRuntimeRecoveryRef,
      latestReadyHostedRuntimeRef,
    });
    useHostedRuntimeProjectEffects({
      activeProjectId: projectId,
      projectAccessResolved: accessKnown,
      projectReadyForRuntime: accessKnown,
      runtimeControllerEnabled: accessKnown,
      state,
      dispatch,
      runtimeReady: readyRuntimeCount > 0,
      preferredPromptDismissed: false,
      setPreferredPromptDismissed: noop,
      shouldPromptCloudFallback: false,
      resolvedPreferredRuntimeId: preferredEntry?.runtimeId ?? null,
      preferredRuntimeEntry: preferredEntry,
      refreshRuntimeStatuses,
      setPreferredRuntime,
      showStatus,
      previousPreferredRuntimeIdRef,
      runtimeOfflineAlertRef,
      autoEnsureHostedRef,
      previousRuntimeProjectIdRef,
      lastPreferredRuntimeIdRef,
      preferenceClearRequestedRef,
      latestReadyHostedRuntimeRef,
      pendingHostedRuntimeRecoveryRef,
      setRuntimeEnsureError,
      setRuntimeEnsureLimit,
      setRuntimeStatusesResolved: statusesResolved === undefined ? setListRead : noop,
    });
    return null;
  }

  async function render(props: HarnessProps) {
    await act(async () => {
      root.render(<Harness {...props} />);
    });
  }

  function clearHolds() {
    for (const projectId of [SPACE_A, SPACE_B]) {
      clearRestoredAwaitingIntent(projectId);
      clearIdlePaused(projectId);
      clearManualStop(projectId);
    }
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    ensureHostedRuntime.mockClear();
    dispatch.mockClear();
    showStatus.mockClear();
    setPreferredRuntime.mockClear();
    setRuntimeEnsureError.mockClear();
    setRuntimeEnsureLimit.mockClear();
    refreshRuntimeStatuses.mockClear();
    markListRead = noop;
    clearHolds();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    clearHolds();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it.each([
    ["no machine yet (empty state)", [], false],
    ["a stopped machine and no preference (fallback)", [hostedEntry("stopped")], false],
    ["a stopped preferred machine", [hostedEntry("stopped")], true],
  ] as const)(
    "waits for intent with %s",
    async (_label, statuses, preferred) => {
      const props = { projectId: SPACE_A, statuses: [...statuses], statusesResolved: true, preferred };
      await render(props);

      expect(ensureHostedRuntime).not.toHaveBeenCalled();
      expect(isRestoredAwaitingIntent(SPACE_A)).toBe(true);

      // A later status refresh is not intent either.
      await render({ ...props, statuses: [...statuses] });
      expect(ensureHostedRuntime).not.toHaveBeenCalled();

      // The person requests a machine: the machine starts, once.
      await act(async () => {
        clearRestoredAwaitingIntent(SPACE_A);
      });
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["no machine", [], 1],
    ["a machine that is off", [hostedEntry("stopped")], 1],
    ["a machine that is up", [hostedEntry("ready")], 0],
  ] as const)(
    "asks for no machine before it knows the space's, which then shows %s",
    async (_label, statuses, requests) => {
      await render({ projectId: SPACE_A, statuses: [], statusesResolved: false });
      await act(async () => {
        clearRestoredAwaitingIntent(SPACE_A);
      });
      expect(ensureHostedRuntime).not.toHaveBeenCalled();

      await render({ projectId: SPACE_A, statuses: [...statuses], statusesResolved: true });
      expect(ensureHostedRuntime).toHaveBeenCalledTimes(requests);
    },
  );

  it("asks for no machine until the list of a space whose access was looked up is read", async () => {
    // The person requests a machine while the space's access is looked up.
    await render({ projectId: SPACE_A, statuses: [], accessKnown: false });
    await act(async () => {
      clearRestoredAwaitingIntent(SPACE_A);
    });
    expect(refreshRuntimeStatuses).not.toHaveBeenCalled();

    // Access is known: the list is asked for, and nothing starts before it
    // is there. It used to go out by the name of the space's own machine.
    await render({ projectId: SPACE_A, statuses: [], accessKnown: true });
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
    expect(ensureHostedRuntime).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<Harness projectId={SPACE_A} statuses={[hostedEntry("stopped")]} />);
      markListRead();
    });
    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
  });

  it("does not start the machine of the space switched to", async () => {
    await render({ projectId: SPACE_A, statuses: [hostedEntry("ready")], statusesResolved: true });
    expect(ensureHostedRuntime).not.toHaveBeenCalled();

    // The switcher, a link or `?projectId=B&panel=machines`: B commits with
    // its statuses not yet loaded.
    await render({ projectId: SPACE_B, statuses: [], statusesResolved: false });
    expect(ensureHostedRuntime).not.toHaveBeenCalled();
    expect(isRestoredAwaitingIntent(SPACE_B)).toBe(true);

    // Its statuses arrive: a stopped machine, still not started.
    await render({ projectId: SPACE_B, statuses: [hostedEntry("stopped")], statusesResolved: true });
    expect(ensureHostedRuntime).not.toHaveBeenCalled();
  });

  it("holds a space again each time it is opened", async () => {
    await render({ projectId: SPACE_A, statuses: [], statusesResolved: true });
    await act(async () => {
      clearRestoredAwaitingIntent(SPACE_A);
    });
    expect(ensureHostedRuntime).toHaveBeenCalledTimes(1);
    ensureHostedRuntime.mockClear();

    await render({ projectId: SPACE_B, statuses: [], statusesResolved: true });
    await render({ projectId: SPACE_A, statuses: [], statusesResolved: true });

    expect(ensureHostedRuntime).not.toHaveBeenCalled();
    expect(isRestoredAwaitingIntent(SPACE_A)).toBe(true);
  });

  it("forgets what the last request came to when another machine is picked, not when the pick ends", async () => {
    const answers = () => [setRuntimeEnsureError.mock.calls.length, setRuntimeEnsureLimit.mock.calls.length];
    const props = { projectId: SPACE_A, statuses: [hostedEntry("stopped")], statusesResolved: true };
    await render(props);
    setRuntimeEnsureError.mockClear();
    setRuntimeEnsureLimit.mockClear();

    await render({ ...props, pick: RUNTIME_ID });
    expect(setRuntimeEnsureError.mock.calls).toEqual([[null]]);
    expect(setRuntimeEnsureLimit.mock.calls).toEqual([[null]]);

    // A status answer that names the same pick, or none, is no new pick.
    await render({ ...props, pick: RUNTIME_ID, statuses: [hostedEntry("stopped")] });
    await render({ ...props, pick: null });
    expect(answers()).toEqual([1, 1]);
  });

  it("offers the best available machine once when the selected computer is offline", async () => {
    const computerOff = () => ({
      ...hostedEntry("stopped"),
      provider: "self-hosted",
      isLocal: true,
      isPrivateSelfHosted: true,
    });
    const props = { projectId: SPACE_A, statuses: [computerOff()], statusesResolved: true, preferred: true };
    await render(props);
    await render({ ...props, statuses: [computerOff()] });

    const offers = showStatus.mock.calls.filter(
      ([, , , options]) => (options as { actionLabel?: string } | undefined)?.actionLabel === "Use best available",
    );
    expect(offers).toHaveLength(1);
    const [message, intent, , options] = offers[0]!;
    expect(message).toBe("The selected machine is offline. Use the best available one instead?");
    expect(message).not.toMatch(/runtime/i);
    expect(intent).toBe("warning");

    // The answer clears the space's selection, as "Use best available" does in Machines.
    await act(async () => {
      (options as { onAction?: () => void }).onAction?.();
    });
    expect(setPreferredRuntime).toHaveBeenCalledWith(null);
  });

  it("asks nothing about a computer that is off and that nobody picked: it had only connected", async () => {
    const computerOff = (isPickedByPerson: boolean) => ({
      ...hostedEntry("stopped"),
      provider: "self-hosted",
      isLocal: true,
      isPrivateSelfHosted: true,
      isPickedByPerson,
    });
    const props = { projectId: SPACE_A, statusesResolved: true, preferred: true };
    await render({ ...props, statuses: [computerOff(false)] });
    expect(showStatus).not.toHaveBeenCalled();
    // Once the person picks it, they hear that it is off.
    await render({ ...props, statuses: [computerOff(true)] });
    expect(showStatus).toHaveBeenCalledTimes(1);
  });

  it("says nothing of a selected hosted machine that is off, which the next message starts", async () => {
    await render({ projectId: SPACE_A, statuses: [hostedEntry("stopped")], statusesResolved: true, preferred: true });
    expect(showStatus).not.toHaveBeenCalled();
  });
});
