import { useEffect } from "react";

type DispatchResult = "started" | "refused";
type Listener = (userId: string, result: DispatchResult) => void;
const listeners = new Set<Listener>();

/** A dispatch can change the count, but only the controller knows the new count. */
export function notifyManagedAiDispatch(userId: string | null, result: DispatchResult): void {
  if (userId) for (const listener of listeners) listener(userId, result);
}

type Requirements = {
  hasDefaultCredential: boolean;
  error?: string | null;
  managedAi: { enabled: boolean; dailyPromptLimit: number; nextAvailableAt?: string | null } | null;
};

/** Chat and Connections can both stay mounted while another tab uses the last prompt. */
export function useManagedAiAllowanceRefresh(
  userId: string | null,
  requirements: Requirements | null,
  refresh: (refused?: boolean) => Promise<void>,
  waitForRenewal = true,
) {
  useEffect(() => {
    if (!userId) return;
    const allowance = requirements?.managedAi;
    const hasLimit = allowance?.enabled && allowance.dailyPromptLimit > 0;
    const onDispatch: Listener = (owner, result) => {
      if (owner === userId && (result === "refused" || (hasLimit && !requirements?.hasDefaultCredential))) {
        void refresh(result === "refused");
      }
    };
    let returning = false;
    const onReturn = () => {
      if (document.hidden || returning || (!hasLimit && !requirements?.error)) return;
      returning = true;
      void refresh().finally(() => { returning = false; });
    };
    listeners.add(onDispatch);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      listeners.delete(onDispatch);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [userId, requirements, refresh]);

  // A new answer schedules the next check, even when the browser's clock
  // is ahead of the controller's and the same time is already in the past.
  useEffect(() => {
    const next = requirements?.managedAi?.nextAvailableAt;
    if (!userId || !waitForRenewal || !next) return;
    const untilAt = Date.parse(next) - Date.now();
    if (!Number.isFinite(untilAt)) return;
    const delay = untilAt > 0 ? Math.min(untilAt + 2_000, 2_147_483_647) : 60_000;
    const timer = window.setTimeout(() => void refresh(), delay);
    return () => window.clearTimeout(timer);
  }, [userId, requirements, refresh, waitForRenewal]);
}
