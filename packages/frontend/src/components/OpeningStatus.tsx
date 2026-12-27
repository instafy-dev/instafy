import { createContext, useContext, useEffect, useState, type ReactNode, type RefCallback } from "react";

export const OPENING_STATUS_DELAY_MS = 300;

/** Only the selected, authenticated Studio destination supplies an observer. */
export const OpeningStatusRef = createContext<RefCallback<HTMLElement> | undefined>(undefined);

/** Delay just the indicator. A fast load never needs to mount or announce it. */
export function useOpeningStatusDue(pending = true, delayMs = OPENING_STATUS_DELAY_MS) {
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (!pending) {
      setDue(false);
      return;
    }
    const timer = window.setTimeout(() => setDue(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [pending, delayMs]);
  return pending && due;
}

/** One quiet cue for a destination opening. Keep any actions outside the live region. */
export function OpeningStatus({ children }: { children: ReactNode }) {
  const ref = useContext(OpeningStatusRef);
  return (
    <span ref={ref} role="status" aria-live="polite" aria-atomic="true"
      className="inline-flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
      <span className="studio-opening-dots" aria-hidden="true"><i /><i /><i /><i /></span>
      {children}
    </span>
  );
}

export function DelayedOpeningStatus({ children }: { children: ReactNode }) {
  return useOpeningStatusDue() ? <OpeningStatus>{children}</OpeningStatus> : null;
}
