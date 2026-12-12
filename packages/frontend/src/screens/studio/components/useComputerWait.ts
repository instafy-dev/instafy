import { useEffect, useMemo, useState } from "react";
import {
  COMPUTER_BACK_READ_EVERY_MS,
  computerBackLineEndsAt,
  resolveComputerWait,
  type ComputerWait,
} from "../../../conversations/computerWait";
import { useGatedInterval } from "../../../runtime/pollingGate";
import type { ControllerRuntimeStatusEntry } from "../../../services/runtimeController/runtimes";
import type { RunRecord } from "../../../types";

/**
 * Why the viewer's queued turn waits for their own computer
 * ({@link resolveComputerWait}), for the chat's typing row. While the row says
 * the computer is back, the machines are read every five seconds: a sleeping
 * computer can wake by itself for a minute and sleep again, nothing tells the
 * page, and the machine list is otherwise not read while the computer reads as
 * up. The row is drawn again when that line ends, as nothing else may change
 * then.
 */
export function useComputerWait({
  run,
  computer,
  viewerUserId,
  refreshRuntimeStatuses,
}: {
  run: RunRecord | null | undefined;
  computer: ControllerRuntimeStatusEntry | null | undefined;
  viewerUserId: string | null;
  refreshRuntimeStatuses: () => Promise<unknown>;
}): ComputerWait | null {
  const [, setNow] = useState(() => Date.now());
  const wait = resolveComputerWait({ run, computer, viewerUserId, nowMs: Date.now() });
  const endsAt = wait === "back" ? computerBackLineEndsAt(computer) : null;
  useEffect(() => {
    if (endsAt === null) {
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, endsAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [endsAt]);
  // A new read cancels the one before it, so a slow one is waited for.
  const readOnce = useMemo(() => {
    let reading: Promise<unknown> | null = null;
    return () => {
      reading ??= refreshRuntimeStatuses().finally(() => {
        reading = null;
      });
    };
  }, [refreshRuntimeStatuses]);
  useGatedInterval(readOnce, COMPUTER_BACK_READ_EVERY_MS, {
    // Someone may be watching without touching the page, as on a phone.
    idleMs: COMPUTER_BACK_READ_EVERY_MS,
    enabled: wait === "back",
  });
  return wait;
}
