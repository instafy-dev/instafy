import { useEffect, useRef, useState } from "react";
import { NavArrowDown, NavArrowRight } from "iconoir-react";
import { Text } from "../../../components/Text";

// The chat's focus ring, as on the file chips and the run rail before them.
const LINE_FOCUS_CLASS =
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-primary-300/80 dark:focus-visible:ring-offset-slate-950";

/** Screen readers hear a new running label at most this often. */
export const LIVE_ANNOUNCEMENT_INTERVAL_MS = 5_000;

/**
 * The running label as a polite live region hears it: only when it changes,
 * and at most once every {@link LIVE_ANNOUNCEMENT_INTERVAL_MS}. The region
 * starts empty, so the label a turn opens with is not read out on load.
 */
function useThrottledAnnouncement(text: string): string {
  const [announced, setAnnounced] = useState("");
  const lastAnnouncedAt = useRef(0);
  const firstText = useRef(text);
  useEffect(() => {
    if (text === announced || text === firstText.current) {
      return;
    }
    firstText.current = "";
    const wait = Math.max(0, lastAnnouncedAt.current + LIVE_ANNOUNCEMENT_INTERVAL_MS - Date.now());
    const timer = setTimeout(() => {
      lastAnnouncedAt.current = Date.now();
      setAnnounced(text);
    }, wait);
    return () => clearTimeout(timer);
  }, [announced, text]);
  return announced;
}

function LiveAnnouncement({ text }: { text: string }) {
  const announced = useThrottledAnnouncement(text);
  return (
    <span className="sr-only" aria-live="polite" data-testid="turn-activity-announcement">
      {announced}
    </span>
  );
}

export type TurnActivityLineProps = {
  /**
   * "Looking up places…" while the turn runs, "Looked up 14 places" once done,
   * as the line shows it: the caller holds each running label its moment
   * (useSteadyActivityLabel), so it knows when the last one has had it.
   */
  text: string;
  progressNote?: string;
  /** The turn is running: the line sweeps and announces its changes. */
  live: boolean;
  /** A long turn can return to the same label many times. Count completed steps only. */
  completedSteps?: number;
  animate: boolean;
  /**
   * The line opens Details. False before the turn has anything to show, and
   * on a failed turn, whose failure block has the one Details: the line is
   * then plain text, with no arrow and no pointer.
   */
  interactive: boolean;
  detailsOpen: boolean;
  detailsId: string;
  onToggleDetails: () => void;
};

/**
 * One quiet line that says what the turn did, in plain words. Once Details
 * has something to show, the whole line is one button that opens it. It adds
 * no words of its own: on hover it shows a pointer and its words darken and
 * underline, and a small arrow after them (› closed, ⌄ open) is the sign that
 * it opens where nothing hovers, as on a phone.
 */
export function TurnActivityLine({
  text: labelText,
  progressNote,
  live,
  completedSteps = 0,
  animate,
  interactive,
  detailsOpen,
  detailsId,
  onToggleDetails,
}: TurnActivityLineProps) {
  const text = progressNote ?? labelText;
  const sweep = live && animate ? "instafy-status-sweep" : "";
  const height = progressNote ? "min-h-5" : "h-5";
  const words = progressNote ? "chat-working-line [overflow-wrap:anywhere]" : "truncate";
  // On hover the words darken with their arrow and underline. The sweep sets
  // the words' own colour outside Tailwind's layers, so the line's hover
  // colour reaches them only as an important rule.
  const hoverLook = interactive
    ? "underline-offset-2 group-hover/turn-activity:underline group-hover/turn-activity:text-inherit!"
    : "";
  const progress = live && completedSteps >= 3 ? `${completedSteps} steps done` : "";
  const label = (
    <>
      <span
        className={`${sweep} min-w-0 ${words} ${hoverLook}`}
        data-testid={progressNote ? "assistant-progress-note" : undefined}
        data-sweep-text={text}
      >
        {text}
      </span>
      {progress ? (
        <span className="ml-1 shrink-0 tabular-nums" data-testid="turn-activity-progress">· {progress}</span>
      ) : null}
    </>
  );
  const Arrow = detailsOpen ? NavArrowDown : NavArrowRight;
  return (
    <div className="relative min-w-0" data-testid="turn-activity">
      {interactive ? (
        <Text
          as="button"
          type="button"
          variant="caption"
          tone="muted"
          data-testid="turn-activity-line"
          // A screen reader hears the line and what pressing it does. The
          // name is set here, since the sweep repeats the line in a
          // pseudo-element, which would be read into it twice.
          aria-label={`${text}${progress ? `, ${progress}` : ""}, ${detailsOpen ? "hide details" : "show details"}`}
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          title={text}
          onClick={onToggleDetails}
          // The preflight leaves buttons on the default cursor.
          className={`group/turn-activity flex ${height} max-w-full min-w-0 cursor-pointer items-center gap-0.5 rounded-md text-left leading-5 hover:text-slate-800 dark:hover:text-slate-100 pointer-coarse:min-h-11 ${LINE_FOCUS_CLASS}`}
        >
          {label}
          {/* At 12px the icon's own stroke draws fainter than the words beside it. */}
          <Arrow aria-hidden="true" data-testid="turn-activity-line-arrow" strokeWidth={2} className="h-3 w-3 flex-none" />
        </Text>
      ) : (
        <Text
          as="div"
          variant="caption"
          tone="muted"
          data-testid="turn-activity-line"
          title={text}
          className={`flex ${height} max-w-full min-w-0 items-center leading-5`}
        >
          {label}
        </Text>
      )}
      {live ? <LiveAnnouncement text={text} /> : null}
    </div>
  );
}
