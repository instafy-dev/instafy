import { runtimeEntryIsReady, runtimeEntryIsUpOrStarting } from "../runtime/utils/runtimeEntry";
import type { ControllerRuntimeStatusEntry } from "../services/runtimeController/runtimes";
import type { RunRecord } from "../types";
import { isRunActivelyProgressing } from "./runLiveness";

export type ComputerWait = "asleep" | "back";

/**
 * Why the viewer's queued turn on their own AI waits for `computer`, the chat's
 * machine, when that is their own computer: the controller last read it as away
 * (off, or silent for more than 90 seconds), or it came back after the turn was
 * sent and the controller holds the turn for its first four minutes back
 * (`waited_for_a_computer_just_back`). Null for any other turn.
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
  return sentBefore && backMs <= nowMs && nowMs - backMs < 240_000 ? "back" : null;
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

export function computerWaitLine(wait: ComputerWait): string {
  return wait === "asleep"
    ? "Waiting for your computer to wake up."
    : "Your computer just came back. This starts in a few minutes.";
}
