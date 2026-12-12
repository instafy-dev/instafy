import { useEffect, useState } from "react";
import type { RunRecord } from "../../../types";
import { anotherChatWaitStartsAt } from "./runtimeAlertPresentation";

/**
 * Whether a queued turn's row says it waits for another chat's turn
 * ({@link anotherChatWaitStartsAt}): false for its first few seconds in the
 * queue, so a turn that takes its lease at once reads "Thinking…" throughout,
 * then true for as long as that wait lasts. The row is drawn again when the
 * moment comes.
 */
export function useWaitingForAnotherChat(
  run: RunRecord | null | undefined,
  runs: Readonly<Record<string, RunRecord>> | null | undefined,
): boolean {
  const startsAt = anotherChatWaitStartsAt(run, runs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startsAt === null) {
      return;
    }
    const wait = startsAt - Date.now();
    if (wait <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), wait);
    return () => window.clearTimeout(timer);
  }, [startsAt]);
  return startsAt !== null && now >= startsAt;
}
