import { useEffect, useRef, useState } from "react";

/** One clock per transcript for local-calendar labels such as Today/Yesterday. */
export function useChatTimelineClock(): number {
  const [now, setNow] = useState(() => Date.now());
  const initialNow = useRef(now);

  useEffect(() => {
    let timer: number | undefined;
    const scheduleNextMidnight = (current: number) => {
      window.clearTimeout(timer);
      const nextMidnight = new Date(current);
      // Calendar arithmetic, not a fixed 24 hours: daylight saving changes
      // the elapsed time until the next local day.
      nextMidnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(refresh, Math.max(1, nextMidnight.getTime() - current));
    };
    // Focus and visibility often fire together on resume. The labels only
    // change at a day boundary or when local time or language settings change.
    const calendar = (timestamp: number) => {
      const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
      return [new Date(timestamp).toDateString(), locale, timeZone].join("/");
    };
    let previous = calendar(initialNow.current);
    const refresh = () => {
      const current = Date.now();
      const next = calendar(current);
      if (next !== previous) setNow(current);
      previous = next;
      scheduleNextMidnight(current);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };

    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return now;
}
