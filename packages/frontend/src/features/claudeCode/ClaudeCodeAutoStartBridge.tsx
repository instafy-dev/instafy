import { useEffect, useMemo, useRef } from "react";
import { useActiveProjectId } from "../../feature-api/runtimeBridge";
import { useAuth } from "../../providers/AuthProvider";
import {
  canStartSpaceOnThisComputer,
  describeDesktopSpaceStartOutcome,
  startSpaceOnThisComputer,
} from "../../runtime/desktopSpaceStart";
import { useOptionalRuntimeState } from "../../runtime/RuntimeStateProvider";
import { controllerClient } from "../../sdk/instafy";
import { useStatus } from "../../status/useStatus";
import type { RunRecord } from "../../types";
import { claudeCodeDesktopHostAvailable, readClaudeCodeDesktopStatus } from "./claudeCodeDesktop";
import { isClaudeCodeControllerStamped } from "./claudeCodeTurnPresentation";

/**
 * Whether a run is a Claude Code turn of this person's that waits in this
 * space: queued, stamped by the controller, and theirs by the controller's
 * own `initiatingUserId` (the turn's job's person).
 */
export function isWaitingClaudeCodeTurnOf(run: RunRecord, projectId: string, userId: string): boolean {
  if (run.status !== "queued" || (run.projectId !== null && run.projectId !== projectId)) {
    return false;
  }
  const metadata = run.metadata;
  if (!metadata || !isClaudeCodeControllerStamped(metadata)) {
    return false;
  }
  const initiator = metadata["initiatingUserId"];
  return typeof initiator === "string" && initiator.trim() === userId;
}

async function resolveControllerUrl(): Promise<string | null> {
  const requestContext = await controllerClient.core.resolveRequestContext(null);
  return requestContext.baseUrl.trim() || null;
}

/**
 * How often, while a turn waits, Studio asks Desktop whether its runtime of
 * the space exited by itself: Desktop says so only when it is asked. Desktop
 * answers on this computer, so Studio also asks while nobody looks at the
 * window, when a turn that waits has nobody else to start the space again.
 */
export const DESKTOP_RUNTIME_EXIT_CHECK_MS = 5_000;

/**
 * How many times one visit to a space starts it again after its runtime
 * exited by itself, so that a runtime that keeps exiting is not started in a
 * loop. After that the waiting row's Start is the person's to press.
 */
export const MAX_STARTS_AFTER_EXIT = 3;

/**
 * The runtime of `projectId` that Desktop says exited by itself, as when it
 * crashed or was killed: its id, or null. Desktop says it of no runtime it
 * stopped itself, such as after the person's Stop, a replaced runtime or a
 * quit, and a Desktop older than the reason never says it.
 */
export function runtimeThatExitedByItself(
  status: InstafyDesktopRuntimeStatus | null | undefined,
  projectId: string,
): string | null {
  if (!status || status.running || status.stoppedReason !== "exited" || status.projectId !== projectId) {
    return null;
  }
  return (typeof status.runtimeId === "string" && status.runtimeId.trim()) || null;
}

/** What Desktop says it runs on this computer, or null when it can't say. */
async function readDesktopRuntime(): Promise<InstafyDesktopRuntimeStatus | null> {
  return (await window.instafyDesktop?.desktopRuntimeStatus?.().catch(() => null)) ?? null;
}

/** Whether Claude Code is set up on this computer, for this account, as Desktop says it. */
async function readClaudeCodeSetUpHere(): Promise<boolean> {
  const desktop = await readClaudeCodeDesktopStatus(await resolveControllerUrl().catch(() => null));
  return Boolean(desktop?.supported && desktop.consented);
}

/** What Studio did by itself for the space the person is in, until they leave it. */
interface SpaceVisit {
  projectId: string;
  /** Studio made its one decision for this visit, whatever it found. */
  decided: boolean;
  /** The exited runtime Studio last answered: each exit is answered once. */
  answeredExit: string | null;
  /** How many times this visit started the space again after an exit. */
  startsAfterExit: number;
}

/**
 * Studio's own start of a space where a Claude Code turn of the person's
 * waits (docs/Local-Engine-Turns.md 11.14, D44). In Instafy Desktop, on a
 * computer where Claude Code is set up, it starts the open space on this
 * computer, as its Start action would, once per visit to the space, and only
 * while Desktop runs no runtime: it never replaces one by itself. The waiting
 * row's Start does that, and Desktop asks first while work runs there. After
 * that it starts the space again only when Desktop says its runtime of the
 * space exited by itself, as when it crashed or was killed, once for each
 * such exit and a few times a visit at most.
 */
export function ClaudeCodeAutoStartBridge() {
  const projectId = useActiveProjectId();
  const userId = useAuth().user?.id ?? null;
  const runs = useOptionalRuntimeState()?.runs ?? null;
  const { showStatus } = useStatus();
  const showStatusRef = useRef(showStatus);
  showStatusRef.current = showStatus;

  const turnWaits = useMemo(
    () =>
      Boolean(projectId && userId && runs) &&
      Object.values(runs ?? {}).some((run) => isWaitingClaudeCodeTurnOf(run, projectId!, userId!)),
    [projectId, runs, userId],
  );

  // The visit to the open space: Studio decides once per visit, whatever it
  // found, so a runtime the person stops later is never started again. A
  // check cut short before it decided (the turn stopped waiting, or the
  // person left the space) decides nothing.
  const visitRef = useRef<SpaceVisit | null>(null);
  useEffect(() => {
    if (visitRef.current !== null && visitRef.current.projectId !== projectId) {
      visitRef.current = null;
    }
    if (!projectId || !turnWaits || !canStartSpaceOnThisComputer() || !claudeCodeDesktopHostAvailable()) {
      return undefined;
    }
    const visit = (visitRef.current ??= { projectId, decided: false, answeredExit: null, startsAfterExit: 0 });
    let cancelled = false;
    const startHere = async () => {
      const outcome = await startSpaceOnThisComputer(projectId);
      const status = describeDesktopSpaceStartOutcome(outcome);
      showStatusRef.current(status.message, status.intent, status.durationMs);
    };
    const check = async () => {
      if (!visit.decided) {
        const setUpHere = await readClaudeCodeSetUpHere();
        if (cancelled) {
          return;
        }
        if (!setUpHere) {
          visit.decided = true;
          return;
        }
        const running = await readDesktopRuntime();
        if (cancelled) {
          return;
        }
        visit.decided = true;
        // This start answers an exit Desktop names, so a start that fails is
        // not made again for the same exit.
        visit.answeredExit = runtimeThatExitedByItself(running, projectId);
        // Only when Desktop says it runs nothing: a runtime of another space,
        // or an answer it could not give, is left as it is.
        if (!running || running.running) {
          return;
        }
        await startHere();
        return;
      }
      // After the visit's decision, only a runtime of this space that exited
      // by itself is started again: Desktop names none after the person's
      // Stop. Each exit is answered once, so a start that fails shows why, as
      // the Start action does, and is left to the person, and a runtime that
      // keeps exiting is started only so many times.
      if (visit.startsAfterExit >= MAX_STARTS_AFTER_EXIT) {
        return;
      }
      const exited = runtimeThatExitedByItself(await readDesktopRuntime(), projectId);
      if (cancelled || !exited || exited === visit.answeredExit) {
        return;
      }
      const setUpHere = await readClaudeCodeSetUpHere();
      if (cancelled) {
        return;
      }
      // Desktop answers that one only once a start or stop under way has
      // finished, so the person may have started or stopped the space since:
      // then the exit is over, and nothing is started for it.
      const still = runtimeThatExitedByItself(await readDesktopRuntime(), projectId);
      if (cancelled || still !== exited) {
        return;
      }
      visit.answeredExit = exited;
      if (!setUpHere) {
        return;
      }
      visit.startsAfterExit += 1;
      await startHere();
    };
    // One check at a time: a start takes longer than the wait between checks.
    let checking = false;
    const checkNow = () => {
      if (checking) {
        return;
      }
      checking = true;
      void check().finally(() => {
        checking = false;
      });
    };
    checkNow();
    // Desktop tells Studio nothing when its runtime exits, so while the turn
    // waits Studio asks again.
    const intervalId = window.setInterval(checkNow, DESKTOP_RUNTIME_EXIT_CHECK_MS);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [projectId, turnWaits]);

  return null;
}

export default ClaudeCodeAutoStartBridge;
