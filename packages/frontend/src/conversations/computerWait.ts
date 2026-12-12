import { runtimeEntryIsReady, runtimeEntryIsUpOrStarting } from "../runtime/utils/runtimeEntry";
import type { ControllerRuntimeStatusEntry } from "../services/runtimeController/runtimes";
import type { RunRecord } from "../types";
import { isRunActivelyProgressing } from "./runLiveness";

export type ComputerWait = "asleep" | "back";

/** How often the chat reads its machines while it says the computer is back (useComputerWait). */
export const COMPUTER_BACK_READ_EVERY_MS = 5_000;

/**
 * How long after its return the chat says the computer is back: the four
 * minutes the controller holds the turn for (`waited_for_a_computer_just_back`),
 * the 90 seconds of silence after which the controller counts a computer as
 * away, and one read. By then a computer that went back to sleep before it
 * took the turn reads as away, and one that stayed awake has taken it.
 */
export const COMPUTER_BACK_LINE_MS = 240_000 + 90_000 + COMPUTER_BACK_READ_EVERY_MS;

/**
 * Why the viewer's queued turn on their own AI waits for `computer`, the chat's
 * machine, when that is their own computer: the controller last read it as away
 * (off, or silent for more than 90 seconds), or it came back after the turn was
 * sent and the controller still holds the turn ({@link COMPUTER_BACK_LINE_MS}).
 * Null for any other turn.
 */
export function resolveComputerWait(input: {
  run: Pick<RunRecord, "status" | "metadata" | "createdAt"> | null | undefined;
  computer: ControllerRuntimeStatusEntry | null | undefined;
  viewerUserId: string | null;
  nowMs: number;
}): ComputerWait | null {
  const { computer, nowMs, run, viewerUserId } = input;
  if (
    run?.status !== "queued" ||
    run.metadata?.aiAccessMode !== "byoc" ||
    !computer?.isPrivateSelfHosted ||
    !viewerUserId ||
    (run.metadata?.initiatingUserId ?? viewerUserId) !== viewerUserId
  ) {
    return null;
  }
  if (!runtimeEntryIsReady(computer) || !runtimeEntryIsUpOrStarting(computer)) {
    return "asleep";
  }
  const backMs = Date.parse(computer.backSince ?? "");
  // What was sent up to 45 seconds before the computer was heard from again counts as sent since.
  const sentBefore = Date.parse(run.createdAt ?? "") + 45_000 <= backMs;
  return sentBefore && backMs <= nowMs && nowMs < backMs + COMPUTER_BACK_LINE_MS ? "back" : null;
}

/** When the chat stops saying that `computer` is back, or null when it has no return time. */
export function computerBackLineEndsAt(
  computer: Pick<ControllerRuntimeStatusEntry, "backSince"> | null | undefined,
): number | null {
  const backMs = Date.parse(computer?.backSince ?? "");
  return Number.isFinite(backMs) ? backMs + COMPUTER_BACK_LINE_MS : null;
}

/** Whether the chat shows `run` as live: as runLiveness says, or while it waits for the viewer's computer. */
export function isRunLiveForChat(
  run: RunRecord,
  nowMs: number,
  computer: ControllerRuntimeStatusEntry | null | undefined,
  viewerUserId: string | null,
): boolean {
  return isRunActivelyProgressing(run, nowMs) || resolveComputerWait({ run, computer, viewerUserId, nowMs }) !== null;
}

/**
 * Neither line promises a start, as a computer can go back to sleep minutes
 * after a wake. "Come back" fits a computer that was quit or stopped too.
 */
export function computerWaitLine(wait: ComputerWait): string {
  return wait === "asleep"
    ? "Waiting for your computer to come back."
    : "Your computer just came back. This starts once it has been back for a few minutes.";
}
