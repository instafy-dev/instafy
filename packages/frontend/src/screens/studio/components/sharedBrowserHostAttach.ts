import type {
  ControllerRuntimeStatusEntry,
  FetchRuntimeStatusParams,
  FetchRuntimeStatusResult,
  SharedBrowserHostPolicy,
} from "../../../services/runtimeController";
import type { SharedBrowserHostSnapshot } from "../../../services/runtimeController/browserSession";
import { hostedLaunchIsOnItsWay, runtimeEntryIsDispatchable } from "../../../runtime/utils/runtimeEntry";
import { runtimeDebugLog } from "../../../runtime/utils/runtimeDebug";
import type { HostedBrowserErrorKind } from "./hostedBrowserViewState";
import {
  isManagedInstafyCloudProvider,
  listBrowserRuntimeCandidates,
  runtimeEntryIsLazyBrowserHost,
  runtimeEntryLooksLikeBrowserSession,
  type BrowserRuntimeCandidate,
  type BrowserRuntimeSelection,
} from "./browserSessionRuntimeEnsure";

/**
 * Opening Instafy's browser on the space's own machine ("attach"). The
 * machine starts its browser on demand: Studio asks for it and waits until it
 * is ready, and never starts, stops or replaces a machine to do it, except
 * for a person's press when the space's machine is not running (the cold
 * path below).
 *
 * The browser view shows one of these sentences at a time (see
 * hostedBrowserViewState): short, plain, and without em dashes.
 */
export const SHARED_BROWSER_HOST_COPY = {
  off: "Instafy's browser is off.",
  opening: "Opening Instafy's browser…",
  stillStartingMachine: "Still starting this space's machine…",
  didNotOpen: "Instafy's browser did not open. Try again.",
  machineDidNotStart: "This space's machine did not start. Try again.",
  askBuilder: "Ask a space builder to open Instafy's browser.",
  poisoned: "Instafy's browser needs this space's machine to restart before it can open again.",
  restarting: "Instafy's browser stopped. Starting it again…",
  stoppedForGood: "Instafy's browser stopped and did not start again. Restart this space's machine to open it.",
  policyOff: "Instafy's browser is turned off for this space.",
} as const;

export const SHARED_BROWSER_HOST_WAIT_TIMEOUT_MS = 120_000;
export const SHARED_BROWSER_HOST_POLL_MS = 500;
/**
 * The wait reads every 500 ms at first, then less often while the browser
 * keeps starting: two reads at each step, doubling up to this. Instafy's
 * browser takes tens of seconds to start, and a wait that read every 500 ms
 * for its whole two minutes made 240 requests for each press of Try again.
 */
export const SHARED_BROWSER_HOST_MAX_POLL_MS = 2_000;

/** The pause after the `reads`-th read of one wait (from 1): 500, 500, 1000, 1000, 2000 ms… */
export function sharedBrowserHostPollDelay(reads: number, pollMs = SHARED_BROWSER_HOST_POLL_MS): number {
  const doublings = Math.max(0, Math.floor((reads - 1) / 2));
  return Math.min(Math.max(pollMs, SHARED_BROWSER_HOST_MAX_POLL_MS), pollMs * 2 ** Math.min(doublings, 16));
}
export const SHARED_BROWSER_HOST_STOPPING_RETRY_MS = 1_000;
/**
 * How long a press waits for the space's machine to start, from the press.
 * A first launch on a fresh node can take minutes while it pulls the image
 * (dogfood, Oct 24: 4 min 44 s). It stays under the controller's 15-minute
 * sweep of a launch that never came up.
 */
export const SPACE_MACHINE_COLD_START_TIMEOUT_MS = 10 * 60_000;
export const SPACE_MACHINE_COLD_START_POLL_MS = 2_000;
/** After this long the view says the machine is still starting, and status is read less often. */
export const SPACE_MACHINE_COLD_START_SLOW_AFTER_MS = 60_000;
export const SPACE_MACHINE_COLD_START_SLOW_POLL_MS = 10_000;
/**
 * How long after a press gave up on the space's machine Studio still attaches
 * by itself once that machine comes up (see hostedBrowserAttachAfterLateMachine).
 */
export const SPACE_MACHINE_LATE_READY_WINDOW_MS = 5 * 60_000;
/**
 * One read or start of Instafy's browser that has not answered by then is
 * given up and polled again, so a hung request cannot outlast the wait.
 */
export const SHARED_BROWSER_HOST_REQUEST_TIMEOUT_MS = 10_000;
/** Starts asked for in one wait; a browser that keeps failing is not retried forever. */
const SHARED_BROWSER_HOST_MAX_START_REQUESTS = 3;

type SharedBrowserHostRequest = {
  projectId: string;
  runtimeId: string;
  browserSessionId: string;
  signal?: AbortSignal;
};

export interface SharedBrowserHostClient {
  fetchHost: (params: SharedBrowserHostRequest) => Promise<SharedBrowserHostSnapshot | null>;
  startHost: (params: SharedBrowserHostRequest) => Promise<SharedBrowserHostSnapshot | null>;
  isUnavailableError: (error: unknown) => boolean;
  /** A start refused with 409; its `code` says why. */
  isHostRefusedError: (error: unknown) => boolean;
}

/**
 * An error carries the view state it leads to (`errorKind`) and its reason:
 * for `blocked` the sentence the view shows, otherwise a short technical
 * reason that only runtime debug shows.
 */
export type SharedBrowserHostWaitError = {
  kind: "error";
  errorKind: Exclude<HostedBrowserErrorKind, "notice">;
  reason: string;
};

export type SharedBrowserHostWaitResult =
  | { kind: "ready"; snapshot: SharedBrowserHostSnapshot }
  | SharedBrowserHostWaitError
  | { kind: "cancelled" };

function hostWaitError(errorKind: SharedBrowserHostWaitError["errorKind"], reason: string): SharedBrowserHostWaitError {
  return { kind: "error", errorKind, reason };
}

type Sleep = (ms: number, signal?: AbortSignal) => Promise<boolean>;

export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", handleAbort);
      resolve(completed);
    };
    const handleAbort = () => finish(false);
    const timer = globalThis.setTimeout(() => finish(true), ms);
    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}

function isTokenError(error: unknown): boolean {
  return error instanceof Error && error.name === "SharedBrowserHostTokenError";
}

/** The controller's 404 `code` while the space's hosted browser policy is off. */
const POLICY_OFF_CODE = "browser_host_policy_off";

/**
 * A 404 that is not the machine's own "no browser host" answer, with its
 * code (null without one); undefined for any other error.
 */
function hostNotFoundCode(error: unknown): string | null | undefined {
  if (!(error instanceof Error) || error.name !== "SharedBrowserHostNotFoundError") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/** A read or start of Instafy's browser that did not answer in time; polled like a gateway error. */
export class SharedBrowserHostRequestTimeoutError extends Error {
  constructor() {
    super("Instafy's browser did not answer in time.");
    this.name = "SharedBrowserHostRequestTimeoutError";
  }
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof SharedBrowserHostRequestTimeoutError;
}

/**
 * Runs one request with its own signal, aborted with the caller's and after
 * `timeoutMs`; a request that ignores its signal still ends then.
 */
async function requestWithTimeout<T>(
  call: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const abortWithParent = () => controller.abort();
  if (parent?.aborted) controller.abort();
  parent?.addEventListener("abort", abortWithParent, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SharedBrowserHostRequestTimeoutError());
    }, Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([call(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", abortWithParent);
  }
}

/**
 * Waits until Instafy's browser on the space's machine is ready, starting it
 * when it is idle or has failed and the person may control the browser.
 * With `mayStart: false` (an automatic reconnect) it never starts it: an idle
 * browser is off, a failed one did not open.
 *
 * | state                            | action                                   |
 * |----------------------------------|------------------------------------------|
 * | ready                            | done                                     |
 * | idle, failed                     | start (control) or ask a builder (view)  |
 * | starting, stopping, unknown      | poll again                               |
 * | poisoned                         | blocked: the machine must restart        |
 * | no host (the machine's own 404)  | off                                      |
 * | policy off (`browser_host_policy_off`) | blocked: turned off for this space |
 *
 * A start refused with `browser_host_stopping` or `machine_stopping` is asked
 * again after a second, within the start budget.
 * Gateway errors (502, 503, 504), any other 404 (the controller or something
 * in front of it, logged as `browser-session:host-404`), token failures and a
 * read or start that has not answered in ten seconds are polled through; the
 * whole wait is capped, and no request outlasts it.
 */
export async function waitForSharedBrowserHostReady(params: {
  projectId: string;
  runtimeId: string;
  browserSessionId: string;
  canControl: boolean;
  /** False for an automatic reconnect: it never starts the browser. */
  mayStart?: boolean;
  client: SharedBrowserHostClient;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  stoppingRetryMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  sleep?: Sleep;
}): Promise<SharedBrowserHostWaitResult> {
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? sleepUnlessAborted;
  const pollMs = params.pollMs ?? SHARED_BROWSER_HOST_POLL_MS;
  const stoppingRetryMs = params.stoppingRetryMs ?? SHARED_BROWSER_HOST_STOPPING_RETRY_MS;
  const deadline = now() + (params.timeoutMs ?? SHARED_BROWSER_HOST_WAIT_TIMEOUT_MS);
  const requestTimeoutMs = params.requestTimeoutMs ?? SHARED_BROWSER_HOST_REQUEST_TIMEOUT_MS;
  const request = (signal: AbortSignal): SharedBrowserHostRequest => ({
    projectId: params.projectId,
    runtimeId: params.runtimeId,
    browserSessionId: params.browserSessionId,
    signal,
  });
  // Each request ends at its own bound or at the end of the wait, whichever
  // comes first.
  const bounded = <T>(call: (request: SharedBrowserHostRequest) => Promise<T>): Promise<T> =>
    requestWithTimeout(
      (signal) => call(request(signal)),
      params.signal,
      Math.min(requestTimeoutMs, Math.max(0, deadline - now())),
    );
  let startRequests = 0;
  // Reads since the wait began or last asked the browser to start.
  let reads = 0;
  let regularPollAt: number | null = null;
  const nextPollMs = (starting = false) => {
    if (regularPollAt !== null) {
      // The extra request's round trip counts toward the original pause.
      const remaining = regularPollAt - now();
      regularPollAt = null;
      return Math.max(0, Math.min(remaining, pollMs));
    }
    const delay = sharedBrowserHostPollDelay(++reads, pollMs);
    // Many warm hosts become ready between the one and two second reads.
    // Split just this gap, and only while a responsive host is starting.
    if (starting && reads === 3 && delay === 2 * pollMs) {
      regularPollAt = now() + delay;
      return pollMs;
    }
    return delay;
  };
  const cancelled = () => params.signal?.aborted === true;
  const pause = async (ms: number): Promise<boolean> => {
    const remaining = deadline - now();
    if (remaining <= 0) return true;
    return sleep(Math.min(ms, remaining), params.signal);
  };

  // A 404 that is not the machine's own answer: the policy-off code ends the
  // wait; any other is polled through (the controller restarting, a proxy).
  const notFoundOutcome = (error: unknown): SharedBrowserHostWaitResult | "poll" | null => {
    const code = hostNotFoundCode(error);
    if (code === undefined) return null;
    if (code === POLICY_OFF_CODE) {
      return hostWaitError("blocked", SHARED_BROWSER_HOST_COPY.policyOff);
    }
    runtimeDebugLog("browser-session:host-404", { status: 404, code });
    return "poll";
  };

  while (!cancelled() && now() < deadline) {
    const readStartedAt = now();
    let snapshot: SharedBrowserHostSnapshot | null;
    try {
      snapshot = await bounded((value) => params.client.fetchHost(value));
    } catch (error) {
      if (cancelled()) break;
      const notFound = notFoundOutcome(error);
      if (notFound && notFound !== "poll") return notFound;
      if (notFound === "poll" || params.client.isUnavailableError(error) || isTokenError(error) || isRequestTimeout(error)) {
        if (!(await pause(nextPollMs()))) break;
        continue;
      }
      return hostWaitError("failed", error instanceof Error ? error.message : String(error));
    }
    if (cancelled()) break;
    if (!snapshot) {
      return hostWaitError("off", "no browser host on this machine");
    }
    if (snapshot.state === "ready") {
      return { kind: "ready", snapshot };
    }
    if (snapshot.state === "poisoned") {
      return hostWaitError("blocked", SHARED_BROWSER_HOST_COPY.poisoned);
    }
    if (snapshot.state === "idle" || snapshot.state === "failed") {
      if (!params.canControl) {
        return hostWaitError("blocked", SHARED_BROWSER_HOST_COPY.askBuilder);
      }
      if (params.mayStart === false) {
        return snapshot.state === "idle"
          ? hostWaitError("off", "browser host idle; a reconnect does not start it")
          : hostWaitError("failed", `browser host failed${snapshot.failure ? ` (${snapshot.failure})` : ""}`);
      }
      // A failure after a start asked for here is this wait's answer.
      if (snapshot.state === "failed" && startRequests > 0) {
        return hostWaitError("failed", `browser host failed after a start${snapshot.failure ? ` (${snapshot.failure})` : ""}`);
      }
      if (startRequests >= SHARED_BROWSER_HOST_MAX_START_REQUESTS) {
        return hostWaitError("failed", "browser host start budget used");
      }
      startRequests += 1;
      // A browser just asked to start is read quickly again.
      reads = 0;
      regularPollAt = null;
      try {
        const started = await bounded((value) => params.client.startHost(value));
        if (cancelled()) break;
        if (started?.state === "ready") {
          return { kind: "ready", snapshot: started };
        }
      } catch (error) {
        if (cancelled()) break;
        if (params.client.isHostRefusedError(error)) {
          const code = (error as { code?: unknown }).code;
          // A browser or machine that is stopping is still opening: asked
          // again shortly, within the start budget.
          if (code === "browser_host_stopping" || code === "machine_stopping") {
            if (!(await pause(stoppingRetryMs))) break;
            continue;
          }
          if (code === "browser_host_poisoned") {
            return hostWaitError("blocked", SHARED_BROWSER_HOST_COPY.poisoned);
          }
          return hostWaitError("failed", `browser host start refused (${typeof code === "string" ? code : "no code"})`);
        }
        const notFound = notFoundOutcome(error);
        if (notFound && notFound !== "poll") return notFound;
        if (!notFound && !params.client.isUnavailableError(error) && !isTokenError(error) && !isRequestTimeout(error)) {
          return hostWaitError("failed", error instanceof Error ? error.message : String(error));
        }
      }
    }
    const fastStart = snapshot.state === "starting" && now() - readStartedAt < pollMs;
    if (!(await pause(nextPollMs(fastStart)))) break;
  }
  if (cancelled()) {
    return { kind: "cancelled" };
  }
  return hostWaitError("failed", "browser host wait timed out");
}

/**
 * Whether a press should start this space's machine and open its browser:
 * the space is covered, and either nothing is open to resume (`new`), or the
 * exact pin names the space's own (non-session) managed machine while it is
 * not running or no longer listed. It runs before the `missing` error.
 */
export function shouldStartSpaceMachineForBrowser(input: {
  policy: SharedBrowserHostPolicy | null;
  selection: BrowserRuntimeSelection;
  exactRuntimeId: string | null;
  entries: readonly ControllerRuntimeStatusEntry[];
}): boolean {
  if (input.policy !== "covered") return false;
  if (input.selection.kind === "new") return true;
  if (input.selection.kind !== "missing" || !input.exactRuntimeId) return false;
  const pinned = input.entries.find((entry) => entry.runtimeId === input.exactRuntimeId);
  if (!pinned) return true;
  return runtimeEntryIsSpaceMachine(pinned) && !runtimeEntryIsDispatchable(pinned);
}

/**
 * The space's own Instafy Cloud machine: managed, not private, and not a
 * separate browser session. The person's Desktop or self-hosted machine is
 * never one, even when the conversation runs on it.
 */
export function runtimeEntryIsSpaceMachine(
  entry: ControllerRuntimeStatusEntry | null | undefined,
): entry is ControllerRuntimeStatusEntry {
  return Boolean(entry) &&
    isManagedInstafyCloudProvider(entry!.provider) &&
    entry!.isPrivateSelfHosted !== true &&
    !runtimeEntryLooksLikeBrowserSession(entry);
}

/**
 * The machine picked for the space when it is not the space's own kind, such
 * as a separate browser session. Instafy's browser never opens on it, so the
 * request for the browser's machine does not name it.
 */
export function pickedMachineWithoutBrowser(
  entries: readonly ControllerRuntimeStatusEntry[],
): string | undefined {
  return entries.find(
    (entry): boolean => entry.isPreferred && !runtimeEntryIsSpaceMachine(entry),
  )?.runtimeId;
}

/** The space's own machine has a launch on its way (hostedLaunchIsOnItsWay). */
export function spaceMachineLaunchOnItsWay(
  entry: ControllerRuntimeStatusEntry | null | undefined,
): boolean {
  return runtimeEntryIsSpaceMachine(entry) && hostedLaunchIsOnItsWay(entry);
}

/** A live lazy host to resume in place of a stale pin, when there is one. */
export function liveSharedBrowserHostCandidate(
  entries: readonly ControllerRuntimeStatusEntry[],
): BrowserRuntimeCandidate | null {
  return listBrowserRuntimeCandidates([...entries]).find((candidate) => candidate.mode === "lazy") ?? null;
}

export type SpaceMachineColdStartResult =
  | { kind: "attach"; candidate: BrowserRuntimeCandidate }
  | { kind: "legacy" }
  | { kind: "error"; errorKind: "machine"; reason: string }
  | { kind: "cancelled" };

/**
 * The cold path for a press: start the space's machine, then wait until it
 * is dispatchable. The target is the pinned machine, else the conversation's
 * machine, each only when it is the space's own machine (never a Desktop,
 * self-hosted or browser session machine) and is up or has a launch on its
 * way: one that is off says nothing of the machine that was asked for, which
 * is the one picked for the space. Otherwise it is the first live lazy host.
 * A target that comes up without `sharedBrowserHost`
 * (an image or lease that is not attested for it) goes back to the legacy
 * path at once; registration writes status and capabilities together, so
 * there is nothing to wait for.
 *
 * It waits while the target's launch is on its way
 * (spaceMachineLaunchOnItsWay; with no listed target, a launch of any of the
 * space's machines). It reads status every 2 s for the first minute after the
 * press, then every 10 s, for at most ten minutes, and calls `onSlow` once
 * when that first minute has passed: by a timer while the ensure has not
 * answered (it can take 90 s), then by the loop's own clock.
 *
 * - An ensure that did not answer still waits when one status read shows the
 *   launch on its way: both of its 45 s attempts can time out behind the
 *   controller's launch lock while the launch goes on. A refusal (credits,
 *   capacity) leaves no launch, so it fails at once.
 * - Once a launch is known, two reads in a row that show none on its way
 *   (stopped or offline without one, a person's stop, or the machine gone)
 *   end the wait. Two ride out the brief stop of a launch the controller
 *   replaces. A status read that fails counts as neither.
 *
 * Every controller that reports `sharedBrowserHostPolicy`, which the cold
 * path needs, also reports `launchRequestedAt`.
 */
export async function startSpaceMachineForBrowser(params: {
  projectId: string;
  pinnedRuntimeId: string | null;
  conversationRuntimeId: string | null;
  ensureSpaceMachine: () => Promise<boolean>;
  fetchStatus: (params: FetchRuntimeStatusParams) => Promise<FetchRuntimeStatusResult | null>;
  /** Called once when the machine has not come up within the first minute. */
  onSlow?: () => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: Sleep;
}): Promise<SpaceMachineColdStartResult> {
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? sleepUnlessAborted;
  const pollMs = params.pollMs ?? SPACE_MACHINE_COLD_START_POLL_MS;
  const pressedAtMs = now();
  const deadline = pressedAtMs + (params.timeoutMs ?? SPACE_MACHINE_COLD_START_TIMEOUT_MS);
  const cancelled = () => params.signal?.aborted === true;
  let slowReported = false;
  const reportSlow = () => {
    if (slowReported || cancelled()) return;
    slowReported = true;
    params.onSlow?.();
  };
  const slowTimer = globalThis.setTimeout(reportSlow, SPACE_MACHINE_COLD_START_SLOW_AFTER_MS);
  let ensured = false;
  try {
    ensured = await params.ensureSpaceMachine();
  } catch {
    ensured = false;
  } finally {
    globalThis.clearTimeout(slowTimer);
  }
  if (cancelled()) return { kind: "cancelled" };

  // Whether a launch is known: the ensure answered, or a read showed one.
  let launchKnown = ensured;
  let endedReads = 0;
  while (!cancelled()) {
    const status = await params.fetchStatus({
      projectId: params.projectId,
      signal: params.signal,
      quietOnAbort: true,
    }).catch(() => null);
    if (cancelled()) break;
    const read = Array.isArray(status?.runtimes);
    const entries = read ? status!.runtimes : [];
    const liveSpaceMachine = (runtimeId: string | null) => {
      const entry = runtimeId ? entries.find((item) => item.runtimeId === runtimeId) : undefined;
      return runtimeEntryIsSpaceMachine(entry) &&
        (runtimeEntryIsDispatchable(entry) || hostedLaunchIsOnItsWay(entry))
        ? entry
        : null;
    };
    const named = liveSpaceMachine(params.pinnedRuntimeId) ?? liveSpaceMachine(params.conversationRuntimeId);
    const target =
      named ??
      entries.find((entry) =>
        runtimeEntryIsSpaceMachine(entry) &&
        runtimeEntryIsLazyBrowserHost(entry) &&
        runtimeEntryIsDispatchable(entry)) ??
      null;
    // Dispatchable but without an origin yet: it is still coming up.
    let comingUp = false;
    if (target && runtimeEntryIsDispatchable(target)) {
      if (!runtimeEntryIsLazyBrowserHost(target)) {
        return { kind: "legacy" };
      }
      const candidate = listBrowserRuntimeCandidates([target])[0];
      if (candidate?.mode === "lazy") {
        return { kind: "attach", candidate };
      }
      comingUp = true;
    }
    if (comingUp || (named ? spaceMachineLaunchOnItsWay(named) : entries.some(spaceMachineLaunchOnItsWay))) {
      launchKnown = true;
      endedReads = 0;
    } else if (!launchKnown) {
      // The ensure did not answer and nothing is launching.
      return { kind: "error", errorKind: "machine", reason: "space machine ensure failed" };
    } else if (read) {
      endedReads += 1;
      if (endedReads >= 2) {
        return { kind: "error", errorKind: "machine", reason: "space machine start ended" };
      }
    }
    const elapsed = now() - pressedAtMs;
    const slow = elapsed >= SPACE_MACHINE_COLD_START_SLOW_AFTER_MS;
    if (slow) reportSlow();
    const remaining = deadline - now();
    if (remaining <= 0) break;
    if (!(await sleep(Math.min(slow ? SPACE_MACHINE_COLD_START_SLOW_POLL_MS : pollMs, remaining), params.signal))) break;
  }
  if (cancelled()) return { kind: "cancelled" };
  return { kind: "error", errorKind: "machine", reason: "space machine did not come up in time" };
}
